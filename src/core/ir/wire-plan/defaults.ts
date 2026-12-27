/**
 * Core `ClosedDefaultEntry` evaluation/lookup and semantic map-key duplicate detection
 * for `WirePlan` (T4 / F14 / F15 / G7).
 */

import type { Expr } from '../../ast-expr.ts';
import { codecForType, type AppCodecMeta } from '../../app-codec.ts';
import { mapKeyInsertDecision, resolveWireDefault } from '../../canon_core.rules.canon.ts';
import type { DefaultPresence, DefaultResolution, MapKeyInsertVerdict } from '../../canon_core.types.canon.ts';
import { formatDecimal } from '../../eval/decimal.ts';
import { evalIrExpr } from '../../eval/ir-exec.ts';
import type { CanonValue } from '../../eval/values.ts';
import type { AreaEnv, ProgramEnv } from '../../env.ts';
import { getOrLowerArea } from '../lower.ts';
import { lowerExpr, type LowerContext } from '../lower-expr.ts';
import type { ClosedDefaultEntry } from '../plan-types.ts';
import { toWireOptionMode } from './shape.ts';
import {
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../../config-codec.ts';
import { compareCodePoints } from '../../tokens.ts';
import { unwrapType, type SemType } from '../../types.ts';

export type MapKeyModeSpec =
  | 'default'
  | 'decimal'
  | 'timestamp'
  | { readonly tuple: readonly MapKeyModeSpec[] }
  | { readonly list: MapKeyModeSpec }
  | { readonly set: MapKeyModeSpec }
  | { readonly record: Readonly<Record<string, MapKeyModeSpec>> }
  | { readonly interval: MapKeyModeSpec }
  | { readonly result: { readonly ok: MapKeyModeSpec; readonly err: MapKeyModeSpec } }
  | { readonly union: Readonly<Record<string, MapKeyModeSpec>> };

function mapRecordFieldsKeyMode(
  entries: readonly (readonly [string, SemType])[],
  meta: AppCodecMeta,
  opts: CodecOptions,
  visited: Set<string>,
): MapKeyModeSpec {
  const mapped: Array<readonly [string, MapKeyModeSpec]> = [];
  for (const [name, ft] of entries) {
    const fm = mapKeyModeSpecInner(ft, meta, codecForType(ft, meta, opts), visited);
    if (fm !== 'default') {
      mapped.push([resolveWireFieldName(name, opts), fm]);
    }
  }
  if (mapped.length === 0) return 'default';
  mapped.sort((a, b) => compareCodePoints(a[0], b[0]));
  const fields: Record<string, MapKeyModeSpec> = {};
  for (const [k, v] of mapped) fields[k] = v;
  return { record: fields };
}

function mapKeyModeSpecInner(t: SemType, meta: AppCodecMeta, opts: CodecOptions, visited: Set<string>): MapKeyModeSpec {
  const u = unwrapType(t);
  if (u.kind === 'option') return mapKeyModeSpecInner(u.elem, meta, opts, visited);
  if (u.kind === 'decimal') return 'decimal';
  if (u.kind === 'timestamp') {
    const tOpts = codecForType(u, meta, opts);
    return tOpts.temporal === 'iso_string' || tOpts.temporal === 'temporal_api' ? 'timestamp' : 'default';
  }
  if (u.kind === 'tuple') {
    const elems = u.elems.map(el => mapKeyModeSpecInner(el, meta, codecForType(el, meta, opts), visited));
    return elems.some(m => m !== 'default') ? { tuple: elems } : 'default';
  }
  if (u.kind === 'list') {
    const inner = mapKeyModeSpecInner(u.elem, meta, codecForType(u.elem, meta, opts), visited);
    return inner !== 'default' ? { list: inner } : 'default';
  }
  if (u.kind === 'set') {
    const inner = mapKeyModeSpecInner(u.elem, meta, codecForType(u.elem, meta, opts), visited);
    return { set: inner };
  }
  if (u.kind === 'interval') {
    const inner = mapKeyModeSpecInner(u.elem, meta, codecForType(u.elem, meta, opts), visited);
    return inner !== 'default' ? { interval: inner } : 'default';
  }
  if (u.kind === 'result') {
    const ok = mapKeyModeSpecInner(u.ok, meta, codecForType(u.ok, meta, opts), visited);
    const err = mapKeyModeSpecInner(u.err, meta, codecForType(u.err, meta, opts), visited);
    return ok !== 'default' || err !== 'default' ? { result: { ok, err } } : 'default';
  }
  if (u.kind === 'record') {
    const recKey = u.name !== undefined ? `rec:${u.area ?? ''}::${u.name}` : undefined;
    if (recKey !== undefined) {
      if (visited.has(recKey)) return 'default';
      visited.add(recKey);
    }
    const rOpts = u.name === undefined ? opts : codecForType(u, meta, opts);
    const res = mapRecordFieldsKeyMode([...u.fields.entries()], meta, rOpts, visited);
    if (recKey !== undefined) visited.delete(recKey);
    return res;
  }
  if (u.kind === 'union') {
    const unionKey = `union:${u.area}::${u.name}`;
    if (visited.has(unionKey)) return 'default';
    visited.add(unionKey);
    const uOpts = codecForType(u, meta, opts);
    const entries: Array<readonly [string, MapKeyModeSpec]> = [];
    for (const [vn, argTs] of u.variants) {
      const nf = u.namedVariants?.get(vn);
      const vCfg = uOpts.variants?.[vn];
      const wireTag = String(vCfg?.tag ?? resolveUnionVariantWireTag(vn, uOpts));
      const vOpts =
        nf !== undefined
          ? resolveVariantCodecOptions(
              uOpts,
              vn,
              nf.map(f => f.name),
            )
          : vCfg?.fields !== undefined
            ? resolveVariantCodecOptions(uOpts, vn, vCfg.fields)
            : resolveVariantCodecOptions(uOpts, vn);
      let vMode: MapKeyModeSpec = 'default';
      if (nf !== undefined) {
        vMode = mapRecordFieldsKeyMode(
          nf.map(f => [f.name, f.type] as const),
          meta,
          vOpts,
          visited,
        );
      } else if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTs.length > 0) {
        vMode = mapRecordFieldsKeyMode(
          argTs.map((at, i) => [vCfg.fields![i] ?? `arg${i}`, at] as const),
          meta,
          vOpts,
          visited,
        );
      } else if (argTs.length === 1) {
        vMode = mapKeyModeSpecInner(argTs[0]!, meta, codecForType(argTs[0]!, meta, vOpts), visited);
      } else if (argTs.length > 1) {
        const elems = argTs.map(at => mapKeyModeSpecInner(at, meta, codecForType(at, meta, vOpts), visited));
        if (elems.some(m => m !== 'default')) vMode = { tuple: elems };
      }
      if (vMode !== 'default') entries.push([wireTag, vMode]);
    }
    visited.delete(unionKey);
    if (entries.length === 0) return 'default';
    entries.sort((a, b) => compareCodePoints(a[0], b[0]));
    const unionSpec: Record<string, MapKeyModeSpec> = {};
    for (const [k, v] of entries) unionSpec[k] = v;
    return { union: unionSpec };
  }
  return 'default';
}

/** Recursively derives a JSON-serializable map-key normalization descriptor across compound types. */
export function mapKeyModeSpec(t: SemType, meta: AppCodecMeta, opts: CodecOptions): MapKeyModeSpec {
  return mapKeyModeSpecInner(t, meta, opts, new Set());
}

/** Evaluates a default expression via Core `evalClosedDefaultExpr` using `AppCodecMeta` context. */
export function evalDefaultEntryFromMeta(expr: Expr, expectedType: SemType, meta: AppCodecMeta, ownerLabel: string): ClosedDefaultEntry {
  if (meta.area === undefined || meta.program === undefined) {
    throw new Error(`Missing Core area/program context for evaluating closed default on ${ownerLabel}`);
  }
  return evalClosedDefaultExpr(expr, expectedType, meta.area, meta.program, {
    ownerKind: 'union_variant',
    ownerName: ownerLabel,
    fieldName: 'value',
  });
}

/** Evaluates a single AST default expression through Core IR lowering + `evalIrExpr`. */
export function evalClosedDefaultExpr(
  expr: Expr,
  expectedType: ClosedDefaultEntry['expectedType'],
  area: AreaEnv,
  program: ProgramEnv,
  meta: { readonly ownerKind: ClosedDefaultEntry['ownerKind']; readonly ownerName: string; readonly fieldName: string },
): ClosedDefaultEntry {
  const id = `${area.areaName}:${meta.ownerKind}:${meta.ownerName}.${meta.fieldName}`;
  const source = { area: area.areaName, symbol: `${meta.ownerName}.${meta.fieldName}`, span: expr.span };
  try {
    const irArea = getOrLowerArea(area, program);
    const baseCtx: LowerContext = { area, program, vars: new Map(), pureCache: new WeakMap() };
    const irExpr = lowerExpr(expr, baseCtx, expectedType);
    const value = evalIrExpr(irExpr, new Map(), irArea, area, program, undefined, 0, undefined, expectedType);
    return {
      id,
      ownerKind: meta.ownerKind,
      ownerName: meta.ownerName,
      fieldName: meta.fieldName,
      expectedType,
      status: 'ok',
      value,
      source,
    };
  } catch (err) {
    return {
      id,
      ownerKind: meta.ownerKind,
      ownerName: meta.ownerName,
      fieldName: meta.fieldName,
      expectedType,
      status: 'non_closed',
      error: err instanceof Error ? err.message : String(err),
      source,
    };
  }
}

/** Resolves default/omission/nullability disposition via the Core spec rule (F15). */
export function resolveFieldDefaultDisposition(params: {
  readonly presence: DefaultPresence;
  readonly hasDefault: boolean;
  readonly isClosed: boolean;
  readonly isOptional: boolean;
  readonly optMode: CodecFieldOptionMode;
  readonly wireRequireDefaults: boolean;
}): DefaultResolution {
  return resolveWireDefault(
    params.presence,
    params.hasDefault,
    params.isClosed,
    params.isOptional,
    toWireOptionMode(params.optMode),
    params.wireRequireDefaults,
  );
}

/** Looks up a pre-evaluated `ClosedDefaultEntry` by owner and field name. */
export function findClosedDefault(
  defaults: readonly ClosedDefaultEntry[],
  ownerKind: ClosedDefaultEntry['ownerKind'],
  ownerName: string,
  fieldName: string,
): ClosedDefaultEntry | undefined {
  return defaults.find(d => d.ownerKind === ownerKind && d.ownerName === ownerName && d.fieldName === fieldName);
}

/** Produces a canonical semantic equality key for a `CanonValue` (normalizing decimal scale & instants). */
export function canonicalSemanticKey(val: CanonValue, normalizeDecimal = true): string {
  switch (val.kind) {
    case 'unit':
      return 'u';
    case 'bool':
      return `b:${val.value ? '1' : '0'}`;
    case 'int':
      return `i:${val.value.toString()}`;
    case 'string':
      return `s:${JSON.stringify(val.value)}`;
    case 'bytes':
      return `b:${Array.from(val.value, x => x.toString(16).padStart(2, '0')).join('')}`;
    case 'decimal': {
      // Strip trailing fractional zeros and normalize -0 so 1.0 == 1.00 and -0.0 == 0.
      if (val.mantissa === 0n) return 'd:0';
      const txt = formatDecimal(val);
      const norm = normalizeDecimal && txt.includes('.') ? txt.replace(/\.?0+$/, '') : txt;
      return `d:${norm}`;
    }
    case 'timestamp':
      return `ts:${val.ticks.toString()}`;
    case 'duration':
      return `dur:${val.ticks.toString()}`;
    case 'enum':
      return `e:${val.area}.${val.name}:${val.member}`;
    case 'lattice':
      return `l:${val.area}.${val.name}:${val.member}`;
    case 'handle':
      return `h:${val.entityKind}#${val.id}`;
    case 'opaque_val':
      return `ov:${val.area}.${val.typeName}:${val.id}`;
    case 'opaque':
      return `op:${val.typeLabel}`;
    case 'option':
      return val.value === null ? 'opt:none' : `opt:some(${canonicalSemanticKey(val.value, normalizeDecimal)})`;
    case 'result':
      return `res:${val.ok ? 'ok' : 'err'}(${canonicalSemanticKey(val.value, normalizeDecimal)})`;
    case 'interval':
      return `iv:[${canonicalSemanticKey(val.start, normalizeDecimal)},${canonicalSemanticKey(val.end, normalizeDecimal)}]`;
    case 'list':
    case 'tuple':
      return `${val.kind}:[${val.elements.map(el => canonicalSemanticKey(el, normalizeDecimal)).join(',')}]`;
    case 'set': {
      const sorted = val.elements.map(el => canonicalSemanticKey(el, normalizeDecimal)).sort(compareCodePoints);
      return `set:[${sorted.join(',')}]`;
    }
    case 'map': {
      const sorted = val.entries
        .map(e => [canonicalSemanticKey(e.key, normalizeDecimal), canonicalSemanticKey(e.value, normalizeDecimal)] as const)
        .sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]))
        .map(([k, v]) => `${k}=>${v}`);
      return `map:[${sorted.join(',')}]`;
    }
    case 'record': {
      const sorted = [...val.fields]
        .sort((a, b) => compareCodePoints(a.name, b.name))
        .map(f => `${JSON.stringify(f.name)}:${canonicalSemanticKey(f.value, normalizeDecimal)}`);
      return `rec:{${sorted.join(',')}}`;
    }
    case 'union':
      return `un:${val.variant}(${val.args.map(a => canonicalSemanticKey(a, normalizeDecimal)).join(',')})`;
  }
}

export interface DuplicateMapKeyDiagnostic {
  readonly verdict: MapKeyInsertVerdict;
  readonly firstIndex: number;
  readonly duplicateIndex: number;
  readonly semanticKey: string;
  readonly message: string;
}

/**
 * Checks a sequence of decoded `(key, value)` map entries for duplicate semantic keys
 * before native map construction — rejecting even when values agree (F14).
 */
export function checkUniqueSemanticMapKeys(
  entries: readonly (readonly [CanonValue, CanonValue])[],
):
  | { readonly ok: true; readonly verdict: 'map_insert_ok' }
  | { readonly ok: false; readonly verdict: 'map_reject_duplicate'; readonly conflict: DuplicateMapKeyDiagnostic } {
  const seen = new Map<string, { readonly index: number; readonly valueKey: string }>();
  for (let i = 0; i < entries.length; i++) {
    const [k, v] = entries[i]!;
    const sk = canonicalSemanticKey(k);
    const vk = canonicalSemanticKey(v);
    const prior = seen.get(sk);
    const alreadySeen = prior !== undefined;
    const valuesEqual = prior !== undefined && prior.valueKey === vk;
    const verdict = mapKeyInsertDecision(alreadySeen, valuesEqual);
    if (verdict === 'map_reject_duplicate') {
      return {
        ok: false,
        verdict,
        conflict: {
          verdict,
          firstIndex: prior!.index,
          duplicateIndex: i,
          semanticKey: sk,
          message: `Duplicate semantic map key ${sk} at entries [${prior!.index}] and [${i}]${valuesEqual ? ' (values equal)' : ''}`,
        },
      };
    }
    seen.set(sk, { index: i, valueKey: vk });
  }
  return { ok: true, verdict: 'map_insert_ok' };
}
