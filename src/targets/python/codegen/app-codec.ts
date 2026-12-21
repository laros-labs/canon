import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { pyCompareFnExprForType, pyFieldForType, pyFieldIdent, pyIdent, pyTypeKey, type PyCompileContext } from './context.ts';

const PY_ORACLE_RENAME_SYMBOLS = new Set([
  'AreaOracleState',
  'ImportedStates',
  'ActionCall',
  'ActionOutcome',
  'QueryCall',
  'QueryOutcome',
  'StepResult',
  'ACTION_META',
  'create_initial_state',
  'create_imported_states',
  'can_run_action',
  'step_action',
  'can_run_query',
  'run_query',
  'createInitialState',
  'canRunAction',
  'stepAction',
]);

export { pyFieldIdent as pyWireIdent };

/** Emits a Python literal for string or boolean variant tags. */
export function pyLit(val: string | boolean): string {
  return typeof val === 'boolean' ? (val ? 'True' : 'False') : JSON.stringify(val);
}

/** Rewrites non-string, non-comment internal Python oracle symbols to `_O_*`. */
export function rewritePyOracleLinesSafe(lines: readonly string[]): string[] {
  let quote: string | null = null;
  return lines.map(ln => {
    let out = '';
    let i = 0;
    while (i < ln.length) {
      if (quote !== null) {
        if (ln.startsWith(quote, i)) {
          out += quote;
          i += quote.length;
          quote = null;
          continue;
        }
        if (ln[i] === '\\' && quote.length === 1 && i + 1 < ln.length) {
          out += ln.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += ln[i]!;
        i += 1;
        continue;
      }
      const ch = ln[i]!;
      if (ch === '#') {
        const nl = ln.indexOf('\n', i);
        if (nl < 0) {
          out += ln.slice(i);
          break;
        }
        out += ln.slice(i, nl);
        i = nl;
        continue;
      }
      if (ln.startsWith("'''", i) || ln.startsWith('"""', i)) {
        quote = ln.slice(i, i + 3);
        out += quote;
        i += 3;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i += 1;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < ln.length && /[A-Za-z0-9_]/.test(ln[j]!)) j += 1;
        const id = ln.slice(i, j);
        const afterDot = i > 0 && ln[i - 1] === '.';
        let k = j;
        while (k < ln.length && (ln[k] === ' ' || ln[k] === '\t')) k += 1;
        const nextCh = ln[k];
        const isLowerFieldOrKwarg = /^[a-z_]/.test(id) && (nextCh === ':' || (nextCh === '=' && ln[k + 1] !== '='));
        out += !afterDot && !isLowerFieldOrKwarg && PY_ORACLE_RENAME_SYMBOLS.has(id) ? `_O_${id}` : id;
        i = j;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  });
}

/** Maps a Canon SemType to its Python wire type annotation. */
export function wireTypePy(t: SemType, wireCtx: PyCompileContext, opts: CodecOptions): string {
  if (t.kind === 'refined_alias') {
    const known = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (known !== undefined) return known;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return 'bool';
    case 'string':
      return 'str';
    case 'int':
    case 'duration':
      return 'int';
    case 'timestamp':
      return opts.wire === 'bytes' ? 'bytes' : opts.wire === 'string' ? 'str' : 'int';
    case 'refined':
      return u.base === 'int' ? 'int' : 'str';
    case 'opaque':
      return (
        (u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined) ??
        (opts.wire === 'bytes' ? 'bytes' : 'str')
      );
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return (
        (u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined) ??
        pyIdent(u.name ?? 'Any')
      );
    case 'record':
      return u.area !== undefined && u.name !== undefined
        ? (wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) ?? 'dict[str, Any]')
        : 'dict[str, Any]';
    case 'option':
      return needsBoxedOption(u.elem) ? 'dict[str, Any]' : `${wireTypePy(u.elem, wireCtx, opts)} | None`;
    case 'result':
      return `CanonResult[${wireTypePy(u.ok, wireCtx, opts)}, ${wireTypePy(u.err, wireCtx, opts)}]`;
    case 'list':
    case 'set':
      return `list[${wireTypePy(u.elem, wireCtx, opts)}]`;
    case 'tuple':
      return u.elems.length === 0 ? 'tuple[()]' : `tuple[${u.elems.map(et => wireTypePy(et, wireCtx, opts)).join(', ')}]`;
    case 'map':
      return `list[tuple[${wireTypePy(u.key, wireCtx, opts)}, ${wireTypePy(u.value, wireCtx, opts)}]]`;
    default:
      return 'Any';
  }
}

/** Compiles a Python expression converting `expr` of type `t` between wire and internal oracle shapes. */
export function compilePyCodecConvertExpr(
  expr: string,
  t: SemType,
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  oracleCtx?: PyCompileContext,
  skipNamedRef = false,
): string {
  const prefix = dir === 'to' ? '_to_i_' : '_from_i_';
  const oCtx = oracleCtx ?? wireCtx;
  const recur = (e: string, st: SemType, subOpts = codecForType(st, meta, opts)) =>
    compilePyCodecConvertExpr(e, st, wireCtx, meta, subOpts, dir, oCtx, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (fn !== undefined) return `${prefix}${fn}(${expr})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'string':
    case 'int':
    case 'duration':
    case 'refined':
      return expr;
    case 'timestamp':
      if (opts.wire === 'bytes') return dir === 'to' ? `int(bytes(${expr}).decode('utf-8'))` : `str(${expr}).encode('utf-8')`;
      if (opts.wire === 'string') return dir === 'to' ? `int(${expr})` : `str(${expr})`;
      return expr;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'opaque') {
        return opts.wire !== 'bytes'
          ? expr
          : dir === 'to'
            ? `(${expr}.decode('utf-8') if isinstance(${expr}, (bytes, bytearray)) else ${expr})`
            : `${expr}.encode('utf-8')`;
      }
      return expr;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `${prefix}${fn}(${expr})`;
      if (u.kind === 'record') {
        const fs = [...u.fields.entries()];
        if (dir === 'to') {
          const items = fs.map(([fn2, ft]) => {
            const wk = resolveWireFieldName(fn2, opts);
            const read = `(_rv.get(${JSON.stringify(wk)}) if isinstance(_rv, dict) else getattr(_rv, ${JSON.stringify(pyFieldIdent(wk))}))`;
            return `${JSON.stringify(pyFieldForType(fn2, u))}: ${recur(read, ft, codecForType(ft, meta, opts))}`;
          });
          return `(lambda _rv: canon_record_make({${items.join(', ')}}))(${expr})`;
        }
        const dictItems = fs.map(([fn2, ft]) => {
          const wk = resolveWireFieldName(fn2, opts);
          const conv = recur(`getattr(_rv, ${JSON.stringify(pyFieldForType(fn2, u))})`, ft, codecForType(ft, meta, opts));
          const omitNone =
            unwrapType(ft).kind === 'option' &&
            !needsBoxedOption((unwrapType(ft) as Extract<SemType, { kind: 'option' }>).elem) &&
            resolveFieldOptionMode(fn2, wk, opts) === 'omit';
          return `(${JSON.stringify(wk)}, ${conv}, ${omitNone ? 'True' : 'False'})`;
        });
        return `(lambda _rv: {_k: _v for _k, _v, _om in (${dictItems.join(', ')}${dictItems.length === 1 ? ',' : ''}) if not (_om and _v is None)})(${expr})`;
      }
      return expr;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      const inner = recur('_ov', u.elem, elemOpts);
      const boxed = needsBoxedOption(u.elem);
      if (dir === 'to') {
        return boxed
          ? `(lambda _cv: CANON_NONE if ((isinstance(_cv, dict) and _cv.get('tag') == 'none') or _cv is None) else canon_some((lambda _ov: ${inner})(_cv['value'] if isinstance(_cv, dict) else _cv)))(${expr})`
          : `(lambda _cv: None if _cv is None else (lambda _ov: ${inner})(_cv))(${expr})`;
      }
      return boxed
        ? `(lambda _cv: {'tag': 'none'} if isinstance(_cv, CanonNone) else {'tag': 'some', 'value': (lambda _ov: ${inner})(_cv.value)})(${expr})`
        : `(lambda _cv: None if _cv is None else (lambda _ov: ${inner})(_cv))(${expr})`;
    }
    case 'result':
      return `(lambda _rw: ok((lambda _rv: ${recur('_rv', u.ok)})(_rw.value)) if _rw.ok else err((lambda _rv: ${recur('_rv', u.err)})(_rw.value)))(${expr})`;
    case 'list':
      return dir === 'to'
        ? `tuple((lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr}))`
        : `[(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})]`;
    case 'set':
      return dir === 'to'
        ? `canon_sort([(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})], ${pyCompareFnExprForType(u.elem, oCtx)})`
        : `[(lambda _el: ${recur('_el', u.elem)})(_el) for _el in (${expr})]`;
    case 'tuple':
      return `(lambda _cv: (${u.elems.map((et, i) => recur(`_cv[${i}]`, et)).join(', ')}${u.elems.length === 1 ? ',' : ''}))(${expr})`;
    case 'map':
      return dir === 'to'
        ? `(lambda _cv: canon_sort_entries([((lambda _mk: ${recur('_mk', u.key)})(_pair[0]), (lambda _mv: ${recur('_mv', u.value)})(_pair[1])) for _pair in (_cv.items() if isinstance(_cv, dict) else _cv)], ${pyCompareFnExprForType(u.key, oCtx)}))(${expr})`
        : `[((lambda _mk: ${recur('_mk', u.key)})(_mk), (lambda _mv: ${recur('_mv', u.value)})(_mv)) for _mk, _mv in (${expr})]`;
    default:
      return expr;
  }
}

/** Compiles a Python wire decoder expression validating `rawExpr` of type `t`. */
export function compilePyDecodeValueExpr(
  rawExpr: string,
  t: SemType,
  pathExpr: string,
  errsVar: string,
  wireCtx: PyCompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  skipNamedRef = false,
): string {
  const subDec = (r: string, st: SemType, p: string, subOpts = codecForType(st, meta, opts)) =>
    compilePyDecodeValueExpr(r, st, p, errsVar, wireCtx, meta, subOpts, false);
  if (!skipNamedRef && t.kind === 'refined_alias') {
    const fn = wireCtx.pyNameByKey.get(pyTypeKey(t.area, t.name));
    if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return `_d_unit(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'bool':
      return `_d_bool(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'string':
      return `_d_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'int':
    case 'duration':
      return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'timestamp':
      if (opts.wire === 'bytes') return `_d_ts_bytes(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (opts.wire === 'string') return `_d_ts_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return `_d_int(${rawExpr}, ${pathExpr}, ${errsVar})`;
    case 'atom':
    case 'entity':
    case 'opaque': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'opaque')
        return opts.wire === 'bytes' ? `_d_bytes(${rawExpr}, ${pathExpr}, ${errsVar})` : `_d_str(${rawExpr}, ${pathExpr}, ${errsVar})`;
      return `_d_handle(${rawExpr}, ${pathExpr}, ${errsVar})`;
    }
    case 'refined': {
      const rx =
        u.alphabet === 'digits'
          ? JSON.stringify('^[0-9]*$')
          : u.alphabet === 'hex'
            ? JSON.stringify('^[0-9a-fA-F]*$')
            : u.alphabet === 'ascii_printable'
              ? JSON.stringify('^[\\x20-\\x7e]*$')
              : 'None';
      return u.base === 'int'
        ? `_d_ref_int(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max})`
        : `_d_ref_str(${rawExpr}, ${pathExpr}, ${errsVar}, ${u.min}, ${u.max}, ${rx}${u.format !== undefined ? `, ${JSON.stringify(u.format)}` : ''})`;
    }
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'record':
    case 'union': {
      const fn =
        !skipNamedRef && u.area !== undefined && u.name !== undefined ? wireCtx.pyNameByKey.get(pyTypeKey(u.area, u.name)) : undefined;
      if (fn !== undefined) return `_dec_${fn}(${rawExpr}, ${pathExpr}, ${errsVar})`;
      if (u.kind === 'record') {
        const specs = [...u.fields.entries()].map(([fn2, ft]) => {
          const wk = resolveWireFieldName(fn2, opts);
          const uf = unwrapType(ft);
          const isUnboxedOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
          const fMode = isUnboxedOpt ? resolveFieldOptionMode(fn2, wk, opts) : undefined;
          const fDec = isUnboxedOpt
            ? `_d_opt(_rv, _rp, ${errsVar}, ${JSON.stringify(fMode)}, lambda _iv, _ip: ${subDec('_iv', uf.elem, '_ip', codecForType(uf.elem, meta, opts))})`
            : subDec('_rv', ft, '_rp', codecForType(ft, meta, opts));
          return `(${JSON.stringify(wk)}, lambda _rv, _rp: ${fDec}, ${fMode === 'omit' ? 'True' : 'False'})`;
        });
        return `_d_rec_fields(${rawExpr}, ${pathExpr}, ${errsVar}, (${specs.join(', ')}${specs.length === 1 ? ',' : ''}))`;
      }
      return rawExpr;
    }
    case 'option': {
      const elemOpts = codecForType(u.elem, meta, opts);
      return needsBoxedOption(u.elem)
        ? `_d_box_opt(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp', elemOpts)})`
        : `_d_opt(${rawExpr}, ${pathExpr}, ${errsVar}, ${JSON.stringify(opts.option ?? 'null')}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp', elemOpts)})`;
    }
    case 'result':
      return `_d_res(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rv, _rp: ${subDec('_rv', u.ok, '_rp')}, lambda _rv, _rp: ${subDec('_rv', u.err, '_rp')})`;
    case 'list':
    case 'set': {
      const minL = u.kind === 'list' && u.lenBounds !== undefined ? u.lenBounds.min : 0;
      const maxL = u.kind === 'list' && u.lenBounds !== undefined ? String(u.lenBounds.max) : 'None';
      return `_d_arr(${rawExpr}, ${pathExpr}, ${errsVar}, ${minL}, ${maxL}, lambda _rv, _rp: ${subDec('_rv', u.elem, '_rp')})`;
    }
    case 'tuple': {
      const decs = u.elems.map((et, i) => `lambda _rv, _rp: ${subDec('_rv', et, `_jpi(_rp, ${i})`)}`).join(', ');
      return `_d_tup(${rawExpr}, ${pathExpr}, ${errsVar}, (${decs}${u.elems.length === 1 ? ',' : ''}))`;
    }
    case 'map':
      return `_d_map(${rawExpr}, ${pathExpr}, ${errsVar}, lambda _rk, _rp: ${subDec('_rk', u.key, '_rp')}, lambda _rv, _rp: ${subDec('_rv', u.value, '_rp')})`;
    default:
      return rawExpr;
  }
}

export { resolveWireFieldName };
