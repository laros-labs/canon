/**
 * Lean TypeScript wire helper module consuming Core `WirePlan` rules (T4 / F15 / F16).
 * Independent AST default evaluation has been deleted in favor of `default-value.ts`.
 */

import type { Expr } from '../../../core/ast-expr.ts';
import { codecForType, resolveUnionTagMeta, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { wireKeyRequired } from '../../../core/canon_core.rules.canon.ts';
import {
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveIntervalCompareStrategyForType, toWireOptionMode } from '../../../core/ir/wire-plan/shape.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { compileUntaggedShapeCheckExpr as compileShapeGuard, wireVariantTagLiteral } from './app-codec-shapes.ts';
import { tsTypePropKey } from './app-rewrite.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export { resolveUnionTagMeta, wireVariantTagLiteral };

/** Shared TS codec node resolution helper avoiding parallel preamble logic across app & zod emitters. */
export function resolveTsBytesCodecPlan(
  u: Extract<SemType, { kind: 'bytes' }>,
  meta: AppCodecMeta,
  opts: CodecOptions,
): { readonly encoding: ReturnType<typeof resolveCodecBytesEncoding>; readonly minB: number | undefined; readonly maxB: number | undefined } {
  return {
    encoding: resolveCodecBytesEncoding(codecForType(u, meta, opts)),
    minB: u.lenBounds !== undefined && u.lenBounds.min > 0 ? u.lenBounds.min : undefined,
    maxB: u.lenBounds !== undefined && u.lenBounds.max < Number.MAX_SAFE_INTEGER ? u.lenBounds.max : undefined,
  };
}

export function resolveTsCodecElemOpts(elem: SemType, meta: AppCodecMeta, opts: CodecOptions): CodecOptions {
  const fallback = 'area' in elem && typeof elem.area === 'string' ? (meta.byAreaName?.get(elem.area) ?? opts) : opts;
  return codecForType(elem, meta, fallback);
}

export function resolveTsNamedCodecRef(
  t: SemType,
  tsNameByKey: ReadonlyMap<string, string>,
  skipNamedRef: boolean,
): string | undefined {
  if (skipNamedRef) return undefined;
  if (t.kind === 'refined_alias') return tsNameByKey.get(typeKey(t.area, t.name));
  const u = unwrapType(t);
  if ((u.kind === 'record' || u.kind === 'union') && u.area !== undefined && u.name !== undefined) {
    return tsNameByKey.get(typeKey(u.area, u.name));
  }
  return undefined;
}

export function wireOptionSuffix(mode: string): string {
  if (mode === 'undefined' || mode === 'omit') return ' | undefined';
  if (mode === 'nullish') return ' | null | undefined';
  return ' | null';
}

/** Returns `true` when an AST default expression is the literal `none`. */
export function isNoneDefaultExpr(expr: Expr | undefined): boolean {
  if (expr === undefined) return false;
  let cur = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur.kind === 'none';
}

/** Delegates wire field requiredness directly to the Core `wire_key_required` spec grid. */
export function isWireFieldRequired(isOpt: boolean, fMode: string, hasDefault: boolean, wireRequireDefaults: boolean): boolean {
  return wireKeyRequired(isOpt, toWireOptionMode(fMode as CodecFieldOptionMode), hasDefault, wireRequireDefaults);
}

/** Emits a wire-level runtime type guard expression for dispatching untagged union branches in `_toI_`. */
export function compileUntaggedShapeCheckExpr(
  valExpr: string,
  argTs: readonly SemType[],
  namedFields: readonly NamedVariantField[] | undefined,
  wireTag: string | boolean,
  meta: Parameters<typeof compileShapeGuard>[4],
  opts: CodecOptions,
  variantName?: string,
): string {
  return compileShapeGuard(valExpr, argTs, namedFields, wireTag, meta, opts, isWireFieldRequired, variantName);
}

export interface ResolvedVariantField {
  readonly nf: NamedVariantField;
  readonly wk: string;
  readonly isOpt: boolean;
  readonly fMode: string;
  readonly fOpts: CodecOptions;
}

/** Resolves wire key, optionality, and option mode for each named field of a union variant. */
export function resolveNamedVariantKeys(
  vn: string,
  namedFields: readonly NamedVariantField[],
  opts: CodecOptions,
): readonly ResolvedVariantField[] {
  const vOpts = resolveVariantCodecOptions(
    opts,
    vn,
    namedFields.map(f => f.name),
  );
  return namedFields.map(nf => {
    const wk = resolveWireFieldName(nf.name, vOpts);
    const uf = unwrapType(nf.type);
    const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, vOpts) : (vOpts.option ?? 'null');
    const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode } : vOpts;
    return { nf, wk, isOpt, fMode, fOpts };
  });
}

/** Formats one named union variant field for wire TS types, respecting defaults and `wire_require_defaults`. */
export function formatWireVariantField(
  fn: string,
  wk: string,
  ft: SemType,
  hasDefault: boolean,
  wireCtx: CompileContext,
  opts: CodecOptions,
  meta?: AppCodecMeta,
): string {
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
  const fMode = isOpt ? resolveFieldOptionMode(fn, wk, opts) : (opts.option ?? 'null');
  const optMark = isWireFieldRequired(isOpt, fMode, hasDefault, opts.wire_require_defaults === true) ? '' : '?';
  if (isOpt) {
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, meta !== undefined ? codecForType(uf.elem, meta, opts) : opts, false, meta)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}${optMark}: ${wireTypeTS(ft, wireCtx, meta !== undefined ? codecForType(ft, meta, opts) : opts, false, meta)}`;
}

/** Returns the wire-level TypeScript type expression for `t`. */
export function wireTypeTS(
  t: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
  forReturn = false,
  meta?: AppCodecMeta,
): string {
  const subOpts = (st: SemType): CodecOptions => (meta !== undefined ? codecForType(st, meta, opts) : opts);
  if (t.kind === 'refined_alias') {
    return wireCtx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return forReturn ? 'void' : 'undefined';
    case 'bool':
      return 'boolean';
    case 'string':
      return 'string';
    case 'bytes':
      return resolveCodecBytesEncoding(subOpts(u)) === 'raw' ? 'Uint8Array' : 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'decimal':
      return (opts.decimal ?? 'string') === 'number' ? 'number' : 'string';
    case 'interval':
      return `Readonly<{ start: ${wireTypeTS(u.elem, wireCtx, subOpts(u.elem), false, meta)}; end: ${wireTypeTS(u.elem, wireCtx, subOpts(u.elem), false, meta)} }>`;
    case 'duration':
      if (opts.temporal === 'temporal_api') return 'Temporal.Duration';
      if (opts.temporal === 'iso_string') return 'string';
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'timestamp':
      if (opts.temporal === 'temporal_api') return 'Temporal.Instant';
      if (opts.temporal === 'iso_string') return 'string';
      if (opts.wire === 'bytes') return 'Uint8Array';
      if (opts.wire === 'string') return 'string';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'refined':
      return u.base === 'int' ? (opts.int === 'bigint' ? 'bigint' : 'number') : 'string';
    case 'opaque':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? (opts.wire === 'bytes' ? 'Uint8Array' : 'string');
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    case 'record': {
      if (u.area !== undefined && u.name !== undefined) {
        return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      }
      const rest = u.restField;
      const entries = [...u.fields.entries()].filter(([fn]) => rest === undefined || fn !== rest.name);
      if (rest !== undefined) {
        const restSig = `{ readonly [key: string]: ${wireTypeTS(rest.valueType, wireCtx, subOpts(rest.valueType), false, meta)} }`;
        if (entries.length === 0) return restSig;
        const fixedObj = `{ ${entries.map(([fn, ft]) => formatWireRecordField(fn, ft, wireCtx, opts, meta)).join('; ')} }`;
        return `${fixedObj} & ${restSig}`;
      }
      return `{ ${entries.map(([fn, ft]) => formatWireRecordField(fn, ft, wireCtx, opts, meta)).join('; ')} }`;
    }
    case 'option':
      if (needsBoxedOption(u.elem)) {
        return `({ readonly tag: 'none' } | { readonly tag: 'some'; readonly value: ${wireTypeTS(u.elem, wireCtx, subOpts(u.elem), false, meta)} })`;
      }
      return `(${wireTypeTS(u.elem, wireCtx, subOpts(u.elem), false, meta)}${wireOptionSuffix(opts.option ?? 'null')})`;
    case 'result':
      return `CanonResult<${wireTypeTS(u.ok, wireCtx, subOpts(u.ok), false, meta)}, ${wireTypeTS(u.err, wireCtx, subOpts(u.err), false, meta)}>`;
    case 'list':
    case 'set':
      return `readonly (${wireTypeTS(u.elem, wireCtx, subOpts(u.elem), false, meta)})[]`;
    case 'tuple':
      return `readonly [${u.elems.map(e => wireTypeTS(e, wireCtx, subOpts(e), false, meta)).join(', ')}]`;
    case 'map':
      return `readonly (readonly [${wireTypeTS(u.key, wireCtx, subOpts(u.key), false, meta)}, ${wireTypeTS(u.value, wireCtx, subOpts(u.value), false, meta)}])[]`;
    case 'never':
      return 'never';
    default:
      return 'unknown';
  }
}

/**
 * Returns runtime comparator expression for `ts-app` wire interval ordering validation.
 * Consumes Core `WirePlan`'s `resolveIntervalCompareStrategyForType` (F16).
 */
export function tsAppIntervalWireCmpExpr(elem: SemType, opts: CodecOptions): string {
  const u = unwrapType(elem);
  const strategy = resolveIntervalCompareStrategyForType(elem, opts);
  if (u.kind === 'decimal') {
    return (opts.decimal ?? 'string') === 'number'
      ? `((a: number, b: number) => cmpCanonDecimal(parseCanonDecimalNumber(a, ${u.precision}, ${u.scale}), parseCanonDecimalNumber(b, ${u.precision}, ${u.scale})))`
      : `((a: string, b: string) => cmpCanonDecimal(parseCanonDecimalFixed(a, ${u.precision}, ${u.scale}), parseCanonDecimalFixed(b, ${u.precision}, ${u.scale})))`;
  }
  if (strategy === 'cmp_duration_ms') {
    return opts.temporal === 'temporal_api'
      ? '((a: { toString(): string }, b: { toString(): string }) => { const pa = _canonParseIsoDurationMs(a.toString()); const pb = _canonParseIsoDurationMs(b.toString()); if (pa === null || pb === null) return 0; return pa < pb ? -1 : pa > pb ? 1 : 0; })'
      : '((a: string, b: string) => { const pa = _canonParseIsoDurationMs(a); const pb = _canonParseIsoDurationMs(b); if (pa === null || pb === null) return 0; return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (strategy === 'cmp_timestamp_instant') {
    if (opts.temporal === 'iso_string') {
      return '((a: string, b: string) => Date.parse(a) - Date.parse(b))';
    }
    if (opts.temporal === 'temporal_api') {
      return '((a: { epochNanoseconds: bigint }, b: { epochNanoseconds: bigint }) => a.epochNanoseconds < b.epochNanoseconds ? -1 : a.epochNanoseconds > b.epochNanoseconds ? 1 : 0)';
    }
    // wire === 'bytes': decode ASCII integer instant bytes to BigInt before comparing.
    return '((a: Uint8Array, b: Uint8Array) => { const _d = (x: Uint8Array): bigint => BigInt(String.fromCharCode(...x)); const pa = _d(a); const pb = _d(b); return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (u.kind === 'timestamp' && opts.wire === 'string') {
    return '((a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)';
  }
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration' || (u.kind === 'refined' && u.base === 'int')) {
    return '((a: bigint | number, b: bigint | number) => a < b ? -1 : a > b ? 1 : 0)';
  }
  if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    return 'compareCodePoints';
  }
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    if (u.intValues !== undefined) {
      return '((a: number, b: number) => a - b)';
    }
    const members = wireEnumMembers(u, opts);
    return `((a: string, b: string) => ${JSON.stringify(members)}.indexOf(a) - ${JSON.stringify(members)}.indexOf(b))`;
  }
  return 'canonCompare';
}

/** Formats one record field for wire TS types. */
export function formatWireRecordField(
  fn: string,
  ft: SemType,
  wireCtx: CompileContext,
  opts: CodecOptions,
  meta?: AppCodecMeta,
): string {
  const wk = resolveWireFieldName(fn, opts);
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  const subOpts = (st: SemType): CodecOptions => (meta !== undefined ? codecForType(st, meta, opts) : opts);
  if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
    const fMode = resolveFieldOptionMode(fn, wk, opts);
    const optMark = fMode === 'undefined' || fMode === 'omit' || fMode === 'nullish' ? '?' : '';
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, subOpts(uf.elem), false, meta)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}: ${wireTypeTS(ft, wireCtx, subOpts(ft), false, meta)}`;
}
