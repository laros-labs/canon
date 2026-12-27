import type { Expr } from '../../../core/ast.ts';
import { visitExpr } from '../../../core/ast-visit.ts';
import { extractConstInt } from '../../../core/env.ts';
import { roundBigIntRatio } from '../../../core/eval/decimal.ts';
import { extractLinearIntBounds, extractRecordFieldLinearIntBounds, hasRefinement, needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrArea } from '../../../core/ir/types.ts';
import { getAreaAssumes } from '../../../core/runtime/assumes.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  clonePyCtx,
  pyCompareFnExprForType,
  pyFieldForType,
  pyIdent,
  pyTypeKey,
  type PyCompileContext,
  type PyLocalHandleInfo,
} from './context.ts';
import { compilePyExpr } from './expr.ts';
import { compilePyRefinementExpr } from './types-state.ts';
import { canReachPyType } from './types-state-pred.ts';

const pyTupleLit = (els: readonly string[]): string =>
  els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`;

function collectStrHints(where: Expr | undefined): { min: number; max: number; seeds: string[] } {
  let min = 0,
    max = 64;
  const seeds = new Set<string>(['', 'a', '0', 'ab']);
  if (where !== undefined) {
    visitExpr(where, n => {
      if (n.kind === 'string') {
        seeds.add(n.value);
        seeds.add(`${n.value}a`);
        seeds.add(`a${n.value}`);
      }
      if (n.kind === 'binary' && n.left.kind === 'builtin' && n.left.name === 'len' && n.left.args[0]?.kind === 'self') {
        const k = extractConstInt(n.right);
        if (k !== null) {
          if (n.op === '>=') min = Math.max(min, k);
          else if (n.op === '>') min = Math.max(min, k + 1);
          else if (n.op === '<=') max = Math.min(max, k);
          else if (n.op === '<') max = Math.min(max, k - 1);
          else if (n.op === '==') {
            min = Math.max(min, k);
            max = Math.min(max, k);
          }
        }
      }
    });
    seeds.add('a'.repeat(Math.max(0, min)));
  }
  return { min: Math.max(0, min), max: Math.max(-1, max), seeds: [...seeds].slice(0, 24) };
}

function extractDecimalBoundsForStrat(where: Expr, scale: number, absLo: bigint, absHi: bigint): { min: bigint; max: bigint } {
  const scaleFactor = 10n ** BigInt(scale);
  const parseDec = (e: Expr): { readonly value: bigint; readonly exact: boolean } | null => {
    let cur = e;
    while (cur.kind === 'paren') cur = cur.inner;
    let neg = false;
    if (cur.kind === 'unary' && cur.op === '-') {
      neg = true;
      cur = cur.operand;
      while (cur.kind === 'paren') cur = cur.inner;
    }
    if (cur.kind === 'int') return { value: (neg ? -BigInt(cur.value) : BigInt(cur.value)) * scaleFactor, exact: true };
    if (cur.kind === 'decimal') {
      const m = neg ? -BigInt(cur.unscaled) : BigInt(cur.unscaled);
      const diff = scale - cur.scale;
      if (diff >= 0) return { value: m * 10n ** BigInt(diff), exact: true };
      const den = 10n ** BigInt(-diff);
      return { value: m, exact: m % den === 0n };
    }
    return null;
  };
  const scaleBound = (e: Expr, roundDir: 'floor' | 'ceil'): { readonly value: bigint; readonly exact: boolean } | null => {
    let cur = e;
    while (cur.kind === 'paren') cur = cur.inner;
    let neg = false;
    if (cur.kind === 'unary' && cur.op === '-') {
      neg = true;
      cur = cur.operand;
      while (cur.kind === 'paren') cur = cur.inner;
    }
    if (cur.kind === 'decimal' && scale - cur.scale < 0) {
      const m = neg ? -BigInt(cur.unscaled) : BigInt(cur.unscaled);
      const den = 10n ** BigInt(cur.scale - scale);
      return { value: roundBigIntRatio(m, den, roundDir), exact: m % den === 0n };
    }
    return parseDec(e);
  };
  let min = absLo;
  let max = absHi;
  const applyOp = (op: '<' | '<=' | '>' | '>=' | '==', rhs: Expr): void => {
    if (op === '>=' || op === '>') {
      const b = scaleBound(rhs, 'ceil');
      if (b === null) return;
      const eff = op === '>' && b.exact ? b.value + 1n : b.value;
      if (eff > min) min = eff;
    } else if (op === '<=' || op === '<') {
      const b = scaleBound(rhs, 'floor');
      if (b === null) return;
      const eff = op === '<' && b.exact ? b.value - 1n : b.value;
      if (eff < max) max = eff;
    } else {
      const b = scaleBound(rhs, 'floor');
      if (b === null) return;
      if (!b.exact) {
        min = 1n;
        max = 0n;
        return;
      }
      if (b.value > min) min = b.value;
      if (b.value < max) max = b.value;
    }
  };
  const walk = (e: Expr): void => {
    if (e.kind === 'paren') return walk(e.inner);
    if (e.kind === 'binary' && e.op === 'and') {
      walk(e.left);
      walk(e.right);
      return;
    }
    if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
      const isLeftSelf = e.left.kind === 'self' || (e.left.kind === 'paren' && e.left.inner.kind === 'self');
      const isRightSelf = e.right.kind === 'self' || (e.right.kind === 'paren' && e.right.inner.kind === 'self');
      if (isLeftSelf) applyOp(e.op, e.right);
      else if (isRightSelf) {
        const flipped = e.op === '<' ? '>' : e.op === '<=' ? '>=' : e.op === '>' ? '<' : e.op === '>=' ? '<=' : '==';
        applyOp(flipped, e.left);
      }
    }
  };
  walk(where);
  return { min, max };
}

/** Serializes a Canon `SemType` into a compact Python sampler/strategy descriptor tuple. */
export function typeToPyDesc(t: SemType, ctx: PyCompileContext, recKeys = new Set<string>()): string {
  switch (t.kind) {
    case 'unit':
      return "('unit',)";
    case 'bool':
      return "('bool',)";
    case 'int':
    case 'duration':
      return "('int', -1000000, 1000000)";
    case 'decimal': {
      const mag = (10n ** BigInt(t.precision) - 1n).toString();
      return `('decimal', ${t.precision}, ${t.scale}, '-${mag}', '${mag}')`;
    }
    case 'interval':
      return `('interval', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${pyCompareFnExprForType(t.elem, ctx)})`;
    case 'timestamp':
      return "('int', 0, 1000000)";
    case 'string':
      return "('str', 0, 64, 'utf8', ())";
    case 'bytes': {
      const lo = Math.max(0, t.lenBounds?.min ?? 0);
      const hi = Math.max(lo, t.lenBounds?.max ?? 64);
      return `('bytes', ${lo}, ${hi})`;
    }
    case 'opaque':
      return `('opaque', ${JSON.stringify(t.name)})`;
    case 'enum':
    case 'lattice':
    case 'subset':
      return `('enum', ${pyTupleLit(t.members.map(m => JSON.stringify(m)))})`;
    case 'atom':
    case 'entity':
      return `(${JSON.stringify(t.kind)}, ${JSON.stringify(t.area)}, ${JSON.stringify(t.name)})`;
    case 'refined': {
      if (t.base === 'int') return `('int', ${t.min}, ${t.max})`;
      const pool = resolveStringSamplePool(t);
      if (pool !== undefined && pool.length > 0) {
        return `('str_pool', ${pyTupleLit(pool.map(s => JSON.stringify(s)))})`;
      }
      return `('str', ${Math.max(0, t.min)}, ${Math.max(0, t.min, t.max)}, ${JSON.stringify(t.alphabet ?? 'utf8')}, ())`;
    }
    case 'refined_alias': {
      const aliasKey = `alias:${pyTypeKey(t.area, t.name)}`;
      if (recKeys.has(aliasKey)) return `('rec', ${JSON.stringify(aliasKey)})`;
      const isCyclicAlias = canReachPyType(t, t);
      const nextRec = isCyclicAlias ? new Set([...recKeys, aliasKey]) : recKeys;
      const pyName = ctx.pyNameByKey.get(pyTypeKey(t.area, t.name)) ?? pyIdent(t.name),
        bu = unwrapType(t.base);
      if (bu.kind === 'decimal') {
        const mag = 10n ** BigInt(bu.precision) - 1n;
        const { min: decMin, max: decMax } = extractDecimalBoundsForStrat(t.where, bu.scale, -mag, mag);
        if (decMin > decMax) return "('unsat', 'Decimal refinement domain')";
        return `('refined_alias', ('decimal', ${bu.precision}, ${bu.scale}, '${decMin}', '${decMax}'), wf_${pyName}, ())`;
      }
      if (bu.kind === 'int' || bu.kind === 'timestamp' || bu.kind === 'duration') {
        const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
        return min > max ? "('unsat', 'Int refinement domain')" : `('refined_alias', ('int', ${min}, ${max}), wf_${pyName}, ())`;
      }
      if (bu.kind === 'string' || (bu.kind === 'refined' && bu.base === 'string')) {
        const bMin = bu.kind === 'refined' ? Math.max(0, bu.min) : 0,
          bMax = bu.kind === 'refined' ? Math.max(bMin, bu.max) : 64;
        const alpha = bu.kind === 'refined' ? (bu.alphabet ?? 'utf8') : 'utf8',
          fmt = bu.kind === 'refined' ? bu.format : undefined,
          h = collectStrHints(t.where);
        const lo = Math.max(bMin, h.min),
          hi = Math.min(bMax, h.max);
        if (lo > hi) return "('unsat', 'String refinement domain')";
        const baseChecks: string[] = [];
        if (lo > 0) baseChecks.push(`len(_v) >= ${lo}`);
        if (hi < Number.MAX_SAFE_INTEGER) baseChecks.push(`len(_v) <= ${hi}`);
        if (alpha === 'digits') baseChecks.push("re.fullmatch(r'[0-9]*', _v) is not None");
        else if (alpha === 'hex') baseChecks.push("re.fullmatch(r'[0-9a-fA-F]*', _v) is not None");
        else if (alpha === 'ascii_printable') baseChecks.push("re.fullmatch(r'[\\x20-\\x7e]*', _v) is not None");
        if (fmt !== undefined) baseChecks.push(`_check_string_format(_v, ${JSON.stringify(fmt)})`);
        const predPy = baseChecks.length > 0 ? `(lambda _v: ${baseChecks.join(' and ')} and wf_${pyName}(_v))` : `wf_${pyName}`;
        const basePool = bu.kind === 'refined' ? resolveStringSamplePool(bu) : undefined;
        if (basePool !== undefined && basePool.length > 0) {
          const filtered = basePool.filter(s => [...s].length >= lo && [...s].length <= hi);
          if (filtered.length > 0) {
            const poolPy = pyTupleLit(filtered.map(s => JSON.stringify(s)));
            return `('refined_alias', ('str_pool', ${poolPy}), ${predPy}, ${poolPy})`;
          }
          if (fmt === undefined) return "('unsat', 'String refinement domain')";
        }
        const seedsPy = pyTupleLit(h.seeds.map(s => JSON.stringify(s)));
        return `('refined_alias', ('str', ${lo}, ${hi}, ${JSON.stringify(alpha)}, ${seedsPy}), ${predPy}, ${seedsPy})`;
      }
      const desc = `('refined_alias', ${typeToPyDesc(t.base, ctx, nextRec)}, wf_${pyName}, ())`;
      return isCyclicAlias ? `('rec_def', ${JSON.stringify(aliasKey)}, 4, ${desc})` : desc;
    }
    case 'option':
      return `('option', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${needsBoxedOption(t.elem) ? 'True' : 'False'})`;
    case 'result':
      return `('result', ${typeToPyDesc(t.ok, ctx, recKeys)}, ${typeToPyDesc(t.err, ctx, recKeys)})`;
    case 'list':
      return `('list', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${t.lenBounds?.min ?? 0}, ${t.lenBounds?.max ?? Math.max(12, t.lenBounds?.min ?? 0)})`;
    case 'set':
      return `('set', ${typeToPyDesc(t.elem, ctx, recKeys)}, ${pyCompareFnExprForType(t.elem, ctx)})`;
    case 'map':
      return `('map', ${typeToPyDesc(t.key, ctx, recKeys)}, ${typeToPyDesc(t.value, ctx, recKeys)}, ${pyCompareFnExprForType(t.key, ctx)})`;
    case 'tuple':
      return `('tuple', ${pyTupleLit(t.elems.map(e => typeToPyDesc(e, ctx, recKeys)))})`;
    case 'record': {
      const key = t.name !== undefined ? pyTypeKey(t.area ?? ctx.area.areaName, t.name) : undefined;
      if (key !== undefined && recKeys.has(key)) return `('rec', ${JSON.stringify(key)})`;
      const isCyclic = t.isRec || (key !== undefined && canReachPyType(t, t));
      const nr = key !== undefined && isCyclic ? new Set([...recKeys, key]) : recKeys;
      const ctor = t.name !== undefined ? (ctx.pyNameByKey.get(key!) ?? pyIdent(t.name)) : 'None';
      const fieldBounds = t.where !== undefined ? extractRecordFieldLinearIntBounds(t.where, ctx.area, ctx.program) : undefined;
      const d = `('record', ${ctor}, ${pyTupleLit(
        [...t.fields.entries()].map(([fn, ft]) => {
          const b = fieldBounds?.get(fn);
          const desc =
            b !== undefined && unwrapType(ft).kind === 'int'
              ? b.min > b.max
                ? "('unsat', 'Unsatisfiable record field refinement')"
                : `('int', ${Number(b.min)}, ${Number(b.max)})`
              : typeToPyDesc(ft, ctx, nr);
          return `(${JSON.stringify(pyFieldForType(fn, t))}, ${desc})`;
        }),
      )})`;
      return key !== undefined && isCyclic ? `('rec_def', ${JSON.stringify(key)}, ${t.maxDepth ?? 4}, ${d})` : d;
    }
    case 'union': {
      const key = pyTypeKey(t.area, t.name);
      if (recKeys.has(key)) return `('rec', ${JSON.stringify(key)})`;
      const isCyclic = t.isRec || canReachPyType(t, t);
      const nr = isCyclic ? new Set([...recKeys, key]) : recKeys;
      const d = `('union', ${pyTupleLit([...t.variants.entries()].map(([vn, ats]) => `(${JSON.stringify(vn)}, ${pyTupleLit(ats.map(a => typeToPyDesc(a, ctx, nr)))})`))})`;
      return isCyclic ? `('rec_def', ${JSON.stringify(key)}, ${t.maxDepth ?? 4}, ${d})` : d;
    }
    default:
      return "('unit',)";
  }
}

const PY_SAMPLER_AND_STRAT_BODY = [
  'class _LcgRng:\n    def __init__(self, seed: int = 42) -> None: self._s = (int(seed) & 0xFFFFFFFFFFFFFFFF) or 0x9E3779B97F4A7C15\n    def next_u64(self) -> int:\n        self._s = (self._s + 0x9E3779B97F4A7C15) & 0xFFFFFFFFFFFFFFFF; z = self._s\n        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & 0xFFFFFFFFFFFFFFFF\n        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & 0xFFFFFFFFFFFFFFFF\n        return z ^ (z >> 31)\n    def next_u32(self) -> int: return self.next_u64() >> 32\n    def int_range(self, lo: int, hi: int) -> int:\n        if lo >= hi: return lo\n        span = hi - lo + 1; lim = (1 << 64) - ((1 << 64) % span)\n        while True:\n            if (r := self.next_u64()) < lim: return lo + (r % span)\n    def bool(self) -> bool: return (self.next_u64() >> 63) == 1\n    def choice(self, seq: Any) -> Any: return seq[self.int_range(0, len(seq) - 1)]',
  "_REJECT = object()\ndef _try_mk_rec(mk: Any, kw: dict[str, Any]) -> Any:\n    try: return mk(kw)\n    except (ValueError, SpecRefinementError): return _REJECT\ndef _enum_small_desc(desc: Any, max_card: int = 64) -> tuple[Any, ...] | None:\n    d = _NAMED_TYPE_DESCS[desc] if isinstance(desc, str) else desc; k = d[0]\n    if k == 'unit': return (None,)\n    if k == 'bool': return (False, True)\n    if k == 'enum': return tuple(d[1]) if len(d[1]) <= max_card else None\n    if k == 'int': return tuple(range(d[1], d[2] + 1)) if 0 <= d[2] - d[1] < max_card else None\n    if k == 'refined_alias': return None if (sub := _enum_small_desc(d[1], max_card)) is None else tuple(v for v in sub if d[2](v))\n    if k == 'option': return None if (sub := _enum_small_desc(d[1], max_card - 1)) is None else ((CANON_NONE if d[2] else None),) + tuple(canon_some(v) if d[2] else v for v in sub)\n    if k == 'tuple':\n        if (ds := [_enum_small_desc(e, max_card) for e in d[1]]) and any(x is None for x in ds): return None\n        p = 1\n        for x in ds:\n            p *= len(x)\n            if p > max_card: return None\n        return tuple(itertools.product(*ds)) if ds else ((),)\n    if k == 'record':\n        ds = [_enum_small_desc(fd, max_card) for _, fd in d[2]]\n        if any(x is None for x in ds): return None\n        p = 1\n        for x in ds:\n            p *= len(x)\n            if p > max_card: return None\n        fns = [fn for fn, _ in d[2]]; mk = canon_record_make if d[1] is None else (lambda kw, cls=d[1]: cls(**kw))\n        return tuple(v for row in itertools.product(*ds) if (v := _try_mk_rec(mk, dict(zip(fns, row)))) is not _REJECT)\n    return None\ndef sample_joint_tuples(descs: tuple[Any, ...], num_runs: int, seed: int, state: AreaOracleState | None = None) -> list[tuple[Any, ...]]:\n    doms = [_enum_small_desc(d) for d in descs]\n    if all(dom is not None for dom in doms):\n        prod = 1\n        for dom in doms: prod *= len(dom)  # type: ignore[arg-type]\n        if 1 <= prod <= max(16, int(num_runs)):\n            rows = list(itertools.product(*doms))  # type: ignore[arg-type]\n            if prod > int(num_runs):\n                rng = _LcgRng(seed)\n                for i in range(len(rows) - 1, 0, -1): j = rng.int_range(0, i); rows[i], rows[j] = rows[j], rows[i]\n            return rows\n    rng = _LcgRng(seed); out: list[tuple[Any, ...]] = []; _goal = int(num_runs); _max_tries = max(64, _goal * 20)\n    for _ in range(_max_tries):\n        if len(out) >= _goal: break\n        try: out.append(tuple(sample_value(d, rng, state) for d in descs))\n        except (ValueError, SpecRefinementError): pass\n    return out",
  'def _canon_permutations(xs: Any, seed: int = 42) -> list[tuple[Any, ...]]:\n    arr = list(xs)\n    if len(arr) <= 1: return [tuple(arr)]\n    out: list[tuple[Any, ...]] = []; rng = _LcgRng(seed)\n    push = lambda c: out.append(c) if len(out) < 24 and not any(canon_eq(p, c) for p in out) else None\n    push(tuple(arr)); push(tuple(reversed(arr)))\n    for _ in range(48):\n        if len(out) >= 24: break\n        cp = list(arr)\n        for i in range(len(cp) - 1, 0, -1): j = rng.int_range(0, i); cp[i], cp[j] = cp[j], cp[i]\n        push(tuple(cp))\n    return out',
  "def _sample_str(lo: int, hi: int, alpha: str, seeds: tuple[str, ...], rng: _LcgRng) -> str:\n    if seeds and rng.int_range(0, 3) == 0:\n        valid = [s for s in seeds if lo <= len(s) <= hi]\n        if valid: return rng.choice(valid)\n    ch = '0123456789' if alpha == 'digits' else ('0123456789abcdef' if alpha == 'hex' else 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- ')\n    return ''.join(rng.choice(ch) for _ in range(rng.int_range(max(0, lo), max(0, lo, min(hi, 32)))))",
  "def sample_value(desc_or_name: Any, rng: _LcgRng, state: AreaOracleState | None = None, _rec_env: dict[str, Any] | None = None, _depth: int = 4) -> Any:\n    d = _NAMED_TYPE_DESCS[desc_or_name] if isinstance(desc_or_name, str) else desc_or_name; k = d[0]\n    if k == 'unit': return None\n    if k == 'bool': return rng.bool()\n    if k == 'int': return rng.int_range(d[1], d[2])\n    if k == 'decimal': _lo, _hi = int(d[3]), int(d[4]); _cl, _ch = max(_lo, -1000000), min(_hi, 1000000); _m = rng.int_range(_cl, _ch) if _cl <= _ch else rng.int_range(_lo, _hi); return _canon_dec_from_mantissa(_m, d[2])\n    if k == 'interval': _a = sample_value(d[1], rng, state, _rec_env, _depth); _b = _a if rng.int_range(0, 4) == 0 else sample_value(d[1], rng, state, _rec_env, _depth); return interval_of(_a, _b, d[2]) if d[2](_a, _b) <= 0 else interval_of(_b, _a, d[2])\n    if k == 'str': return _sample_str(d[1], d[2], d[3], d[4], rng)\n    if k == 'bytes': return bytes(rng.int_range(0, 255) for _ in range(rng.int_range(d[1], min(d[2], max(d[1], 32)))))\n    if k == 'str_pool': return rng.choice(d[1])\n    if k == 'opaque': return f'{d[1]}#{rng.int_range(1, 32)}'\n    if k == 'enum': return rng.choice(d[1])\n    if k in ('atom', 'entity'):\n        if state is None: raise ValueError(f'State required to sample {d[2]}')\n        src = state if d[1] == _LOCAL_AREA else (state.imported[d[1]] if isinstance(state.imported, dict) else getattr(state.imported, d[1]))\n        pool = src.atoms[d[2]] if k == 'atom' else list(src.entities[d[2]].keys())\n        if not pool: raise ValueError(f'Empty {k} pool {d[2]}')\n        return rng.choice(pool)\n    if k == 'unsat': raise SpecRefinementError(d[1])",
  "    if k == 'refined_alias':\n        for _ in range(128):\n            v = sample_value(d[1], rng, state, _rec_env, _depth)\n            if d[2](v): return v\n        for sv in d[3]:\n            if d[2](sv): return sv\n        raise SpecRefinementError('Refinement filter exhausted')\n    if k == 'option':\n        if rng.int_range(0, 3) == 0: return CANON_NONE if d[2] else None\n        try: v = sample_value(d[1], rng, state, _rec_env, _depth); return canon_some(v) if d[2] else v\n        except ValueError: return CANON_NONE if d[2] else None\n    if k == 'result': return ok(sample_value(d[1], rng, state, _rec_env, _depth)) if rng.bool() else err(sample_value(d[2], rng, state, _rec_env, _depth))\n    if k == 'list': return () if (_depth <= 0 and d[2] == 0) else tuple(sample_value(d[1], rng, state, _rec_env, _depth) for _ in range(rng.int_range(d[2], min(d[3], max(d[2], 6)))))\n    if k == 'set': return () if _depth <= 0 else canon_sort([sample_value(d[1], rng, state, _rec_env, _depth) for _ in range(rng.int_range(0, 4))], d[2])\n    if k == 'map': return () if _depth <= 0 else canon_sort_entries([(sample_value(d[1], rng, state, _rec_env, _depth), sample_value(d[2], rng, state, _rec_env, _depth)) for _ in range(rng.int_range(0, 4))], d[3])\n    if k == 'tuple': return tuple(sample_value(e, rng, state, _rec_env, _depth) for e in d[1])\n    if k == 'record': kw = {fn: sample_value(fd, rng, state, _rec_env, _depth) for fn, fd in d[2]}; return canon_record_make(kw) if d[1] is None else d[1](**kw)\n    if k == 'rec_def': env = dict(_rec_env) if _rec_env else {}; env[d[1]] = d[3]; return sample_value(d[3], rng, state, env, d[2])\n    if k == 'rec': raise ValueError('Recursion depth exhausted') if _depth <= 0 else None; return sample_value(_rec_env[d[1]], rng, state, _rec_env, _depth - 1)\n    if k == 'union':\n        cands = ([v for v in d[1] if not any(isinstance(a, tuple) and a[0] == 'rec' for a in v[1])] or d[1]) if _depth <= 0 else d[1]\n        vn, ats = rng.choice(cands); return CanonVariant(vn, tuple(sample_value(a, rng, state, _rec_env, _depth) for a in ats))\n    return None",
  "def _desc_to_strategy(desc: Any, state: AreaOracleState | None = None, rec_env: dict[str, Any] | None = None, depth: int = 4) -> Any:\n    if st is None: return None\n    d = _NAMED_TYPE_DESCS[desc] if isinstance(desc, str) else desc; k = d[0]\n    if k == 'unit': return st.none()\n    if k == 'bool': return st.booleans()\n    if k == 'int': return st.integers(min_value=d[1], max_value=d[2])\n    if k == 'decimal': return st.decimals(min_value=_canon_dec_from_mantissa(int(d[3]), d[2]), max_value=_canon_dec_from_mantissa(int(d[4]), d[2]), places=d[2], allow_nan=False, allow_infinity=False).map(_canon_norm_dec)\n    if k == 'interval': _es = _desc_to_strategy(d[1], state, rec_env, depth); return st.one_of(_es.map(lambda _x, _c=d[2]: interval_of(_x, _x, _c)), st.tuples(_es, _es).map(lambda _ab, _c=d[2]: interval_of(_ab[0], _ab[1], _c) if _c(_ab[0], _ab[1]) <= 0 else interval_of(_ab[1], _ab[0], _c)))\n    if k == 'str': return st.text(alphabet=('0123456789' if d[3] == 'digits' else ('0123456789abcdef' if d[3] == 'hex' else (st.characters(min_codepoint=32, max_codepoint=126) if d[3] == 'ascii_printable' else st.characters()))), min_size=d[1], max_size=min(d[2], 64))\n    if k == 'bytes': return st.binary(min_size=d[1], max_size=min(d[2], 64))\n    if k == 'str_pool': return st.sampled_from(d[1])\n    if k == 'opaque': return st.integers(min_value=1, max_value=32).map(lambda n, t=d[1]: f'{t}#{n}')\n    if k == 'enum': return st.sampled_from(d[1])\n    if k == 'atom': pool = () if state is None else (state if d[1] == _LOCAL_AREA else getattr(state.imported, d[1])).atoms[d[2]]; return st.sampled_from(pool) if pool else st.nothing()\n    if k == 'entity': pool = () if state is None else tuple(canon_sort(list((state if d[1] == _LOCAL_AREA else getattr(state.imported, d[1])).entities[d[2]].keys()), compare_handles)); return st.sampled_from(pool) if pool else st.nothing()\n    if k == 'unsat': return st.nothing()",
  "    if k == 'refined_alias': bs = _desc_to_strategy(d[1], state, rec_env, depth).filter(d[2]); sds = tuple(sv for sv in d[3] if d[2](sv)); return st.one_of(st.sampled_from(sds), bs) if sds else bs\n    if k == 'option': sub = _desc_to_strategy(d[1], state, rec_env, depth); return st.one_of(st.just(CANON_NONE), sub.map(canon_some)) if d[2] else st.one_of(st.none(), sub)\n    if k == 'result': return st.one_of(_desc_to_strategy(d[1], state, rec_env, depth).map(ok), _desc_to_strategy(d[2], state, rec_env, depth).map(err))\n    if k == 'list': return st.lists(_desc_to_strategy(d[1], state, rec_env, depth), min_size=d[2], max_size=d[3]).map(tuple)\n    if k == 'set': return st.lists(_desc_to_strategy(d[1], state, rec_env, depth), max_size=8).map(lambda xs, c=d[2]: canon_sort(xs, c))\n    if k == 'map': return st.lists(st.tuples(_desc_to_strategy(d[1], state, rec_env, depth), _desc_to_strategy(d[2], state, rec_env, depth)), max_size=8).map(lambda xs, c=d[3]: canon_sort_entries(xs, c))\n    if k == 'tuple': return st.tuples(*(_desc_to_strategy(e, state, rec_env, depth) for e in d[1]))\n    if k == 'record': fs = {fn: _desc_to_strategy(fd, state, rec_env, depth) for fn, fd in d[2]}; _mk = canon_record_make if d[1] is None else (lambda kw, cls=d[1]: cls(**kw)); return st.fixed_dictionaries(fs).map(lambda kw, m=_mk: _try_mk_rec(m, kw)).filter(lambda v: v is not _REJECT)\n    if k == 'rec_def': env = dict(rec_env) if rec_env else {}; env[d[1]] = d[3]; return st.deferred(lambda: _desc_to_strategy(d[3], state, env, d[2]))\n    if k == 'rec': return st.nothing() if depth <= 0 else st.deferred(lambda: _desc_to_strategy(rec_env[d[1]], state, rec_env, depth - 1))\n    if k == 'union':\n        cands = ([v for v in d[1] if not any(isinstance(a, tuple) and a[0] == 'rec' for a in v[1])] or d[1]) if depth <= 0 else d[1]\n        bs = [st.just(CanonVariant(vn)) if not ats else st.tuples(*(_desc_to_strategy(a, state, rec_env, depth) for a in ats)).map(lambda xs, t=vn: CanonVariant(t, xs)) for vn, ats in cands]\n        return st.one_of(*bs) if bs else st.nothing()\n    return st.nothing()",
  "def build_strategies(state: AreaOracleState | None = None) -> dict[str, Any]:\n    if st is None: return {}\n    s = state if state is not None else create_initial_state()\n    out: dict[str, Any] = {k: _desc_to_strategy(d, s) for k, d in _NAMED_TYPE_DESCS.items()}\n    _calls = lambda specs, cls: (lambda bs: st.one_of(*bs) if bs else st.nothing())([st.fixed_dictionaries({pn: _desc_to_strategy(pd, s) for pn, pd in ps}).map(lambda kw, n=nm, c=cls: c(n, kw)) for nm, ps in specs])\n    if _ACTION_SPECS: out['ActionCall'] = _calls(_ACTION_SPECS, ActionCall)\n    if _QUERY_SPECS: out['QueryCall'] = _calls(_QUERY_SPECS, QueryCall)\n    return out",
].join('\n');

/** Emits Python type descriptors, Hypothesis strategy builders, valid world samplers, and enabled action/query samplers. */
export function emitPyWorldSamplers(
  lines: string[],
  irArea: IrArea,
  typeDescs: readonly string[],
  localAtoms: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'atom' }> })[],
  localEntities: readonly (PyLocalHandleInfo & { readonly sem: Extract<SemType, { kind: 'entity' }> })[],
  hasAssumes: boolean,
  baseCtx: PyCompileContext,
): void {
  lines.push(
    `_NAMED_TYPE_DESCS: dict[str, Any] = {'Unit': ('unit',), 'Bool': ('bool',), 'Int': ('int', -1000000, 1000000), 'Timestamp': ('int', 0, 1000000), 'Duration': ('int', -1000000, 1000000), 'String': ('str', 0, 64, 'utf8', ()), ${typeDescs.join(', ')}}`,
    PY_SAMPLER_AND_STRAT_BODY,
    `_ACTION_SPECS = ${pyTupleLit(irArea.actions.map(a => `(${JSON.stringify(a.name)}, ${pyTupleLit(a.params.map(p => `(${JSON.stringify(p.name)}, ${typeToPyDesc(p.type, baseCtx)})`))})`))}`,
    `_QUERY_SPECS = ${pyTupleLit(irArea.queries.map(q => `(${JSON.stringify(q.name)}, ${pyTupleLit(q.params.map(p => `(${JSON.stringify(p.name)}, ${typeToPyDesc(p.type, baseCtx)})`))})`))}`,
  );
  if (hasAssumes) {
    const ac = clonePyCtx(baseCtx, { ctxVar: '_ac' });
    lines.push(
      'def _check_assumes(state: AreaOracleState) -> bool:',
      '    _ac = EvalCtx(state=state)',
      ...getAreaAssumes(irArea, baseCtx.area, baseCtx.program).map(a => `    if not (${compilePyExpr(a.expr, ac)}): return False`),
      '    return True',
    );
  }
  const atomSpecs = localAtoms
    .filter(a => a.sem.fields.size > 0)
    .map(
      a =>
        `(${JSON.stringify(a.name)}, ${a.pyName}_Fields, ${pyTupleLit([...a.sem.fields.entries()].map(([fn, ft]) => `(${JSON.stringify(pyFieldForType(fn, a.sem))}, ${typeToPyDesc(ft, baseCtx)})`))})`,
    );
  const entSpecs = localEntities.map(
    e =>
      `(${JSON.stringify(e.name)}, ${e.pyName}_Fields, ${pyTupleLit([...e.sem.fields.entries()].map(([fn, fi]) => `(${JSON.stringify(pyFieldForType(fn, e.sem))}, ${typeToPyDesc(fi.type, baseCtx)})`))})`,
  );
  const stSpecs = irArea.stateFields.map(sf => `(${JSON.stringify(sf.name)}, ${typeToPyDesc(sf.type, baseCtx)})`);

  const wfLines: string[] = ['def _check_world_wf(cand: AreaOracleState) -> bool:'];
  if (hasAssumes) wfLines.push('    if not _check_assumes(cand): return False');
  for (const sf of irArea.stateFields) {
    if (!sf.needsRefinement) continue;
    const rf = compilePyRefinementExpr(`cand.state[${JSON.stringify(sf.name)}]`, sf.type, `state.${sf.name}`, baseCtx);
    if (rf !== null) wfLines.push(`    try: ${rf}\n    except SpecRefinementError: return False`);
  }
  for (const e of localEntities) {
    const rfs = [...e.sem.fields.entries()]
      .filter(([, fi]) => hasRefinement(fi.type))
      .map(([fn, fi]) => compilePyRefinementExpr(`_row.${pyFieldForType(fn, e.sem)}`, fi.type, `${e.name}.${fn}`, baseCtx))
      .filter((x): x is string => x !== null);
    if (rfs.length > 0) {
      wfLines.push(`    for _row in cand.entities[${JSON.stringify(e.name)}].values():`);
      for (const rc of rfs) wfLines.push(`        try: ${rc}\n        except SpecRefinementError: return False`);
    }
    const uniqueGroups: readonly (readonly string[])[] = [
      ...(e.sem.keyField !== undefined ? [[e.sem.keyField]] : []),
      ...(e.sem.indexes ?? []).filter(i => i.kind === 'unique').map(i => i.fields),
    ];
    if (uniqueGroups.length > 0) {
      wfLines.push(`    _urows = list(cand.entities[${JSON.stringify(e.name)}].values())`);
      for (const grp of uniqueGroups) {
        const cmp = grp
          .map(fn => `canon_eq(_urows[_i].${pyFieldForType(fn, e.sem)}, _urows[_j].${pyFieldForType(fn, e.sem)})`)
          .join(' and ');
        wfLines.push(
          `    for _i in range(len(_urows)):\n        for _j in range(_i + 1, len(_urows)):\n            if ${cmp}: return False`,
        );
      }
    }
    for (const ac of e.sem.acyclics ?? []) {
      const pyF = pyFieldForType(ac.field, e.sem);
      wfLines.push(
        `    _apool = cand.entities[${JSON.stringify(e.name)}]`,
        `    for _sh, _srow in _apool.items():`,
        `        _vis = {_sh}; _cur = getattr(_srow, ${JSON.stringify(pyF)}, None); _hops = 0`,
        `        while _cur is not None and getattr(_cur, 'tag', None) != 'none':`,
        `            _nxt = _cur.value if getattr(_cur, 'tag', None) == 'some' else _cur`,
        `            if not isinstance(_nxt, str): break`,
        `            _hops += 1`,
        `            if _nxt in _vis or _hops > ${ac.maxHops}: return False`,
        `            _vis.add(_nxt); _nrow = _apool.get(_nxt)`,
        `            _cur = getattr(_nrow, ${JSON.stringify(pyF)}, None) if _nrow is not None else None`,
      );
    }
  }
  if (irArea.invariants.length > 0) {
    const invCtx = clonePyCtx(baseCtx, { ctxVar: '_wf_ctx' });
    wfLines.push('    _wf_ctx = EvalCtx(state=cand)');
    for (const inv of irArea.invariants) {
      wfLines.push(`    try:\n        if not (${compilePyExpr(inv.expr, invCtx)}): return False\n    except Exception: return False`);
    }
  }
  wfLines.push('    return True');

  lines.push(
    `_ATOM_FIELD_SPECS = ${pyTupleLit(atomSpecs)}`,
    `_ENTITY_WORLD_SPECS = ${pyTupleLit(entSpecs)}`,
    `_STATE_WORLD_SPECS = ${pyTupleLit(stSpecs)}`,
    ...wfLines,
    `def sample_initial_state(rng: _LcgRng | None = None) -> AreaOracleState:\n    r = rng if rng is not None else _LcgRng(42)\n    try: base = create_initial_state()\n    except SpecRefinementError: base = None\n    if base is not None and not _ATOM_FIELD_SPECS: return base\n    if base is not None:\n        for _ in range(64):\n            af = dict(base.atom_fields)\n            for aname, cls, fspecs in _ATOM_FIELD_SPECS: af[aname] = {h: cls(**{fn: sample_value(fd, r, base) for fn, fd in fspecs}) for h in base.atoms[aname]}\n            cand = AreaOracleState(atoms=base.atoms, atom_fields=af, entities=base.entities, next_id=base.next_id, state=base.state, imported=base.imported, bounds=base.bounds)\n            if ${hasAssumes ? '_check_assumes(cand)' : 'True'}: return cand\n        return base\n    return create_initial_state()`,
    `def sample_valid_world(rng: _LcgRng | None = None) -> AreaOracleState:\n    r = rng if rng is not None else _LcgRng(42)\n    for _attempt in range(32):\n        base = sample_initial_state(r)\n        if not _ENTITY_WORLD_SPECS and not _STATE_WORLD_SPECS:\n            if _check_world_wf(base): return base\n            continue\n        ents = {k: dict(v) for k, v in base.entities.items()}; nxt = dict(base.next_id)\n        for ename, _cls, _fs in _ENTITY_WORLD_SPECS:\n            bnd = max(0, int(base.bounds.get(ename, 3))); cnt = r.int_range(0, bnd)\n            ents[ename] = {f'{ename}#{i}': None for i in range(1, cnt + 1)}; nxt[ename] = cnt + 1\n        partial = AreaOracleState(atoms=base.atoms, atom_fields=base.atom_fields, entities=ents, next_id=nxt, state=dict(base.state), imported=base.imported, bounds=base.bounds)\n        ok_w = True\n        for ename, cls, fspecs in _ENTITY_WORLD_SPECS:\n            pool = {}; cur_hs = tuple(ents[ename].keys())\n            for h in cur_hs:\n                try: pool[h] = cls(**{fn: sample_value(fd, r, partial) for fn, fd in fspecs})\n                except (ValueError, SpecRefinementError): ok_w = False; break\n            if not ok_w: break\n            ents[ename] = pool; partial = AreaOracleState(atoms=partial.atoms, atom_fields=partial.atom_fields, entities=ents, next_id=nxt, state=partial.state, imported=partial.imported, bounds=partial.bounds)\n        if not ok_w: continue\n        st_dict = dict(base.state)\n        for sfn, sfd in _STATE_WORLD_SPECS:\n            try: st_dict[sfn] = sample_value(sfd, r, partial)\n            except (ValueError, SpecRefinementError): pass\n        cand = AreaOracleState(atoms=partial.atoms, atom_fields=partial.atom_fields, entities=ents, next_id=nxt, state=st_dict, imported=partial.imported, bounds=partial.bounds)\n        if _check_world_wf(cand): return cand\n    return sample_initial_state(r)`,
    `def arb_valid_world() -> Any:\n    return None if st is None else st.integers(min_value=1, max_value=(1 << 30) - 1).map(lambda s: sample_valid_world(_LcgRng(s)))`,
    `def sample_action_call(state: AreaOracleState, rng: _LcgRng | None = None, allow_env: bool = True) -> ActionCall | None:\n    r = rng if rng is not None else _LcgRng(42); cands: list[ActionCall] = []\n    for aname, pspecs in _ACTION_SPECS:\n        if not allow_env and ACTION_META.get(aname, {}).get('is_env', False): continue\n        for _ in range(6):\n            try:\n                cand = ActionCall(aname, {pn: sample_value(pd, r, state) for pn, pd in pspecs})\n                if can_run_action(state, cand): cands.append(cand); break\n            except (ValueError, SpecRefinementError): pass\n    return r.choice(cands) if cands else None`,
    `def sample_query_call(state: AreaOracleState, rng: _LcgRng | None = None) -> QueryCall | None:\n    if not _QUERY_SPECS: return None\n    r = rng if rng is not None else _LcgRng(42); cands: list[QueryCall] = []\n    for qname, pspecs in _QUERY_SPECS:\n        for _ in range(6):\n            try:\n                cand = QueryCall(qname, {pn: sample_value(pd, r, state) for pn, pd in pspecs})\n                if can_run_query(state, cand): cands.append(cand); break\n            except (ValueError, SpecRefinementError): pass\n    return r.choice(cands) if cands else None`,
  );
}
