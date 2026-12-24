import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { Expr } from '../../../core/ast.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { pow10 } from '../../../core/eval/decimal.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { evalPyClosedConstScalar, formatPyConstDecimalForField } from './pydantic-refinements.ts';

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

/** Compiles a Canon constant default expression into a Python wire literal expression. */
export function compilePyDefaultWireExpr(
  expr: Expr,
  t: SemType,
  ctx: { readonly opts: CodecOptions; readonly meta: AppCodecMeta },
): string {
  const { opts, meta } = ctx;
  const u = unwrapType(t);
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  if (e.kind === 'if') {
    const cv = evalPyClosedConstScalar(e.cond);
    if (cv === null || cv.kind !== 'bool') throw new Error('Default if-expression condition must evaluate to Bool');
    return compilePyDefaultWireExpr(cv.value ? e.thenExpr : e.elseExpr, t, ctx);
  }
  const scalar = evalPyClosedConstScalar(e);
  if (scalar !== null) {
    switch (scalar.kind) {
      case 'unit': return 'None';
      case 'none': return u.kind === 'option' && needsBoxedOption(u.elem) ? '{"tag": "none"}' : 'None';
      case 'bool': return scalar.value ? 'True' : 'False';
      case 'int':
        return u.kind === 'decimal'
          ? formatPyConstDecimalForField({ kind: 'decimal', mantissa: scalar.value * pow10(u.scale), scale: u.scale }, u, opts)
          : String(scalar.value);
      case 'decimal': return formatPyConstDecimalForField(scalar.val, u, opts);
      case 'string': return JSON.stringify(scalar.value);
    }
  }
  switch (e.kind) {
    case 'ref': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      if (leaf === 'none' && e.name.segments.length === 1) {
        return u.kind === 'option' && needsBoxedOption(u.elem) ? '{"tag": "none"}' : 'None';
      }
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'enum' || target.kind === 'subset' || target.kind === 'lattice') {
        return JSON.stringify(resolveWireMemberName(leaf, codecForType(target, meta, opts)));
      }
      if (target.kind === 'union') {
        const uOpts = codecForType(target, meta, opts);
        const vCfg = uOpts.variants?.[leaf];
        const hasNamed = (target.namedVariants?.size ?? 0) > 0;
        const tag = vCfg?.tag ?? resolveUnionVariantWireTag(leaf, uOpts);
        if (uOpts.union_style === 'untagged_exclusive') return pyLit(tag);
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? (hasNamed ? 'tag' : 'kind');
        return `{${JSON.stringify(tagField)}: ${pyLit(tag)}}`;
      }
      return JSON.stringify(leaf);
    }
    case 'call':
    case 'builtin': {
      const callee = e.kind === 'builtin' ? e.name : e.callee.kind === 'ref' ? e.callee.name.segments[e.callee.name.segments.length - 1]?.name : undefined;
      if (callee === 'some' && e.args.length === 1 && u.kind === 'option') {
        const inner = compilePyDefaultWireExpr(e.args[0]!, u.elem, { opts: codecForType(u.elem, meta, opts), meta });
        return needsBoxedOption(u.elem) ? `{"tag": "some", "value": ${inner}}` : inner;
      }
      if (callee === 'none' && e.args.length === 0) {
        return u.kind === 'option' && needsBoxedOption(u.elem) ? '{"tag": "none"}' : 'None';
      }
      throw new Error(`Unsupported default call expression "${callee ?? e.kind}"`);
    }
    case 'list_lit':
    case 'set_lit': {
      const elemT = u.kind === 'list' || u.kind === 'set' ? u.elem : ({ kind: 'never' } as const);
      const elemOpts = codecForType(elemT, meta, opts);
      return `[${e.elements.map(el => compilePyDefaultWireExpr(el, elemT, { opts: elemOpts, meta })).join(', ')}]`;
    }
    case 'tuple_lit': {
      const items = e.elements.map((el, i) => {
        const et = u.kind === 'tuple' && i < u.elems.length ? u.elems[i]! : ({ kind: 'never' } as const);
        return compilePyDefaultWireExpr(el, et, { opts: codecForType(et, meta, opts), meta });
      });
      return items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`;
    }
    case 'record_lit': {
      const rFallback = u.kind === 'record' && u.area !== undefined ? (meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const rOpts = codecForType(u, meta, rFallback);
      const pairs = e.fields.map(f => {
        const ft = u.kind === 'record' ? (u.fields.get(f.name.name) ?? ({ kind: 'never' } as const)) : ({ kind: 'never' } as const);
        const wk = resolveWireFieldName(f.name.name, rOpts);
        return `${JSON.stringify(wk)}: ${compilePyDefaultWireExpr(f.value, ft, { opts: codecForType(ft, meta, rOpts), meta })}`;
      });
      return `{${pairs.join(', ')}}`;
    }
    case 'named_variant_lit': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const uFallback = u.kind === 'union' ? (meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const uOpts = codecForType(u, meta, uFallback);
      const nfList = u.kind === 'union' ? u.namedVariants?.get(leaf) : undefined;
      const initMap = new Map(e.fields.map(f => [f.name.name, f.value] as const));
      const pairs: string[] = [];
      if (uOpts.union_style !== 'untagged_exclusive') {
        const vCfg = uOpts.variants?.[leaf];
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? 'tag';
        const tagVal = vCfg?.tag ?? resolveUnionVariantWireTag(leaf, uOpts);
        pairs.push(`${JSON.stringify(tagField)}: ${pyLit(tagVal)}`);
      }
      if (nfList !== undefined) {
        const vOpts = resolveVariantCodecOptions(uOpts, leaf, nfList.map(f => f.name));
        for (const nf of nfList) {
          const valExpr = initMap.get(nf.name) ?? nf.defaultValue;
          if (valExpr === undefined) continue;
          const wk = resolveWireFieldName(nf.name, vOpts);
          const fOpts = codecForType(nf.type, meta, vOpts);
          const dv = compilePyDefaultWireExpr(valExpr, nf.type, { opts: fOpts, meta });
          const uf = unwrapType(nf.type);
          const fMode = resolveFieldOptionMode(nf.name, wk, vOpts);
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (fMode === 'omit' || fMode === 'undefined') && dv === 'None') continue;
          pairs.push(`${JSON.stringify(wk)}: ${dv}`);
        }
      } else {
        for (const f of e.fields) {
          pairs.push(`${JSON.stringify(resolveWireFieldName(f.name.name, uOpts))}: ${compilePyDefaultWireExpr(f.value, { kind: 'never' }, { opts: uOpts, meta })}`);
        }
      }
      return `{${pairs.join(', ')}}`;
    }
    case 'map_of': {
      const kt = u.kind === 'map' ? u.key : ({ kind: 'never' } as const);
      const vt = u.kind === 'map' ? u.value : ({ kind: 'never' } as const);
      const kOpts = codecForType(kt, meta, opts);
      const vOpts = codecForType(vt, meta, opts);
      return `[${e.entries
        .map(en => `(${compilePyDefaultWireExpr(en.key, kt, { opts: kOpts, meta })}, ${compilePyDefaultWireExpr(en.value, vt, { opts: vOpts, meta })})`)
        .join(', ')}]`;
    }
    default:
      throw new Error(`Unsupported closed default expression kind "${e.kind}"`);
  }
}
