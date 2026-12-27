/**
 * Record wire-object codec helpers for TS pure `app`, including flat wire objects
 * for mixed fixed-keys + `..rest: Map<K, V>` records (Gate G5 decoder closure).
 * Split from `app-codec.ts` to keep files ≤ 400 lines.
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveFieldOptionMode, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { wireTypeTS } from './app-codec-wire.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { tsObjPropKey } from './app-rewrite.ts';

type ConvertFn = (
  expr: string,
  t: SemType,
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  dir: 'to' | 'from',
  oracleCtx: CompileContext,
) => string;

type DecodeFn = (
  rawExpr: string,
  t: SemType,
  pathExpr: string,
  errsVar: string,
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
) => string;

/** Shared converter from internal oracle record value to wire object respecting `field_options`, `omit`, and `..rest`. */
export function compileTsRecordFromInternalExpr(
  valExpr: string,
  u: Extract<SemType, { kind: 'record' }>,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  compileConvert: ConvertFn,
): string {
  const rest = u.restField;
  const entries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
  const props: string[] = [];
  const omitStmts: string[] = [];
  for (const [fn, ft] of entries) {
    const wk = resolveWireFieldName(fn, opts);
    const uf = unwrapType(ft);
    if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
      const fMode = resolveFieldOptionMode(fn, wk, opts);
      const elemOpts = codecForType(uf.elem, meta, opts);
      const fieldOpts: CodecOptions = { ...elemOpts, option: fMode };
      if (fMode === 'omit') {
        const elemExpr = compileConvert('_fo', uf.elem, wireCtx, meta, elemOpts, 'from', oracleCtx);
        omitStmts.push(`{ const _fo = ${valExpr}.${fn}; if (_fo !== null) _out[${JSON.stringify(wk)}] = ${elemExpr}; }`);
        continue;
      }
      props.push(`${tsObjPropKey(wk)}: ${compileConvert(`${valExpr}.${fn}`, ft, wireCtx, meta, fieldOpts, 'from', oracleCtx)}`);
      continue;
    }
    props.push(`${tsObjPropKey(wk)}: ${compileConvert(`${valExpr}.${fn}`, ft, wireCtx, meta, codecForType(ft, meta, opts), 'from', oracleCtx)}`);
  }
  const wType = wireTypeTS(u, wireCtx, opts, false, meta);
  if (rest !== undefined) {
    return compileRestRecordFromInternalExpr(valExpr, rest, props, wType, wireCtx, oracleCtx, meta, opts, compileConvert, omitStmts);
  }
  if (omitStmts.length > 0) {
    return `(() => { const _out: Record<string, unknown> = { ${props.join(', ')} }; ${omitStmts.join(' ')} return _out as unknown as ${wType}; })()`;
  }
  return `{ ${props.join(', ')} }`;
}

/** Emits a flat wire-to-internal conversion expression collecting extra keys into `rest.name`. */
export function compileRestRecordToInternalExpr(
  valExpr: string,
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  fixedWireKeys: readonly string[],
  fixedToProps: readonly string[],
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  compileConvert: ConvertFn,
): string {
  const kOpts = codecForType(rest.keyType, meta, opts);
  const vOpts = codecForType(rest.valueType, meta, opts);
  const kExpr = compileConvert('_ek', rest.keyType, wireCtx, meta, kOpts, 'to', oracleCtx);
  const vType = wireTypeTS(rest.valueType, wireCtx, vOpts, false, meta);
  const vExpr = compileConvert(`(_ev as ${vType})`, rest.valueType, wireCtx, meta, vOpts, 'to', oracleCtx);
  const cmpK = compareFnExprForType(rest.keyType, oracleCtx);
  const fixedSet = JSON.stringify(fixedWireKeys);
  return `(() => { const _src = (${valExpr}) as unknown as Record<string, unknown>; const _fx = new Set<string>(${fixedSet}); const _re: (readonly [string, any])[] = []; for (const [_ek, _ev] of Object.entries(_src)) { if (!_fx.has(_ek)) _re.push([${kExpr}, ${vExpr}] as const); } return { ${[...fixedToProps, `${tsObjPropKey(rest.name)}: canonSortEntries(_re, ${cmpK})`].join(', ')} }; })()`;
}

/** Emits a flat internal-to-wire conversion expression spreading `rest.name` entries as top-level keys. */
export function compileRestRecordFromInternalExpr(
  valExpr: string,
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  fixedFromProps: readonly string[],
  wType: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  compileConvert: ConvertFn,
  extraStmts: readonly string[] = [],
): string {
  const kOpts = codecForType(rest.keyType, meta, opts);
  const vOpts = codecForType(rest.valueType, meta, opts);
  const kExpr = compileConvert('_ek', rest.keyType, wireCtx, meta, kOpts, 'from', oracleCtx);
  const vExpr = compileConvert('_ev', rest.valueType, wireCtx, meta, vOpts, 'from', oracleCtx);
  const extra = extraStmts.length > 0 ? ` ${extraStmts.join(' ')}` : '';
  return `(() => { const _out: Record<string, unknown> = { ${fixedFromProps.join(', ')} };${extra} for (const [_ek, _ev] of (${valExpr}).${rest.name}) { Object.defineProperty(_out, ${kExpr}, { value: ${vExpr}, enumerable: true, configurable: true, writable: true }); } return _out as unknown as ${wType}; })()`;
}

/** Emits a flat wire decoder body validating fixed keys and every extra key/value pair against `rest`. */
export function compileRestRecordDecodeBody(
  objVar: string,
  pathVar: string,
  errsVar: string,
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  fixedWireKeys: readonly string[],
  fixedDecFields: readonly string[],
  wireCtx: CompileContext,
  meta: AppCodecMeta,
  opts: CodecOptions,
  compileDecode: DecodeFn,
): string {
  const kOpts = codecForType(rest.keyType, meta, opts);
  const vOpts = codecForType(rest.valueType, meta, opts);
  const fixedSet = JSON.stringify(fixedWireKeys);
  const decK = compileDecode('_rk', rest.keyType, `_jp(${pathVar}, _rk)`, errsVar, wireCtx, meta, kOpts);
  const decV = compileDecode(`${objVar}[_rk]`, rest.valueType, `_jp(${pathVar}, _rk)`, errsVar, wireCtx, meta, vOpts);
  const lb = rest.lenBounds;
  const minChk =
    lb !== undefined && lb.min > 0
      ? ` if (_rc < ${lb.min}) ${errsVar}.push({ path: ${pathVar}, message: \`Catchall entry count \${_rc} below minimum ${lb.min}\` });`
      : '';
  const maxChk =
    lb !== undefined && lb.max < Number.MAX_SAFE_INTEGER
      ? ` if (_rc > ${lb.max}) ${errsVar}.push({ path: ${pathVar}, message: \`Catchall entry count \${_rc} exceeds maximum ${lb.max}\` });`
      : '';
  const hasBounds = minChk.length > 0 || maxChk.length > 0;
  return `const _out: Record<string, unknown> = { ${fixedDecFields.join(', ')} }; const _fx = new Set<string>(${fixedSet});${hasBounds ? ' let _rc = 0;' : ''} for (const _rk of Object.keys(${objVar})) { if (_fx.has(_rk)) continue;${hasBounds ? ' _rc++;' : ''} const _dk = ${decK}; const _dv = ${decV}; Object.defineProperty(_out, _dk, { value: _dv, enumerable: true, configurable: true, writable: true }); }${minChk}${maxChk}`;
}
