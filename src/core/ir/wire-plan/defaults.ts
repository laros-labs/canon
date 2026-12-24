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
import type { CodecFieldOptionMode, CodecOptions } from '../../config-codec.ts';
import { unwrapType, type SemType } from '../../types.ts';

export type MapKeyModeSpec =
  'default' | 'decimal' | 'timestamp' | { readonly tuple: readonly MapKeyModeSpec[] } | { readonly list: MapKeyModeSpec };

/** Recursively derives a JSON-serializable map-key normalization descriptor (unwrapping `Option`, `Tuple`, `List`/`Set`). */
export function mapKeyModeSpec(t: SemType, meta: AppCodecMeta, opts: CodecOptions): MapKeyModeSpec {
  const u = unwrapType(t);
  if (u.kind === 'option') return mapKeyModeSpec(u.elem, meta, opts);
  if (u.kind === 'decimal') return 'decimal';
  if (u.kind === 'timestamp') {
    const tOpts = codecForType(u, meta, opts);
    return tOpts.temporal === 'iso_string' || tOpts.temporal === 'temporal_api' ? 'timestamp' : 'default';
  }
  if (u.kind === 'tuple') {
    const elems = u.elems.map(el => mapKeyModeSpec(el, meta, codecForType(el, meta, opts)));
    return elems.some(m => m !== 'default') ? { tuple: elems } : 'default';
  }
  if (u.kind === 'list' || u.kind === 'set') {
    const inner = mapKeyModeSpec(u.elem, meta, codecForType(u.elem, meta, opts));
    return inner !== 'default' ? { list: inner } : 'default';
  }
  return 'default';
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
      return val.value === null ? 'opt:none' : `opt:some(${canonicalSemanticKey(val.value)})`;
    case 'result':
      return `res:${val.ok ? 'ok' : 'err'}(${canonicalSemanticKey(val.value)})`;
    case 'interval':
      return `iv:[${canonicalSemanticKey(val.start)},${canonicalSemanticKey(val.end)}]`;
    case 'list':
    case 'set':
    case 'tuple':
      return `${val.kind}:[${val.elements.map(el => canonicalSemanticKey(el, normalizeDecimal)).join(',')}]`;
    case 'map':
      return `map:[${val.entries.map(e => `${canonicalSemanticKey(e.key)}=>${canonicalSemanticKey(e.value)}`).join(',')}]`;
    case 'record':
      return `rec:{${val.fields.map(f => `${JSON.stringify(f.name)}:${canonicalSemanticKey(f.value)}`).join(',')}}`;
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
