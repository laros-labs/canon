/**
 * Recursive `WireShape` builder and scalar/interval classification over Core specs (T4 / F11 / F16).
 */

import { codecForType, type AppCodecMeta } from '../../app-codec.ts';
import {
  decimalWireKind,
  intervalBoundVerdict,
  nestedOverrideEffectiveIsString,
  temporalWireKind,
  wireIntervalCompareStrategy,
  wireKeyRequired,
  wireScalarDomain,
  wireScalarsOverlap,
} from '../../canon_core.rules.canon.ts';
import {
  WIRE_SCALAR_DOMAIN_MEMBERS,
  type DecimalWireMode,
  type IntervalBoundRelation,
  type IntervalBoundVerdict,
  type IntervalCompareStrategy,
  type IntervalOrderKind,
  type TemporalWireMode,
  type WireOptionMode,
  type WirePrimitiveKind,
  type WireScalarKind,
  type WireShapeOverlap,
} from '../../canon_core.types.canon.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecFieldOptionMode,
  type CodecOptions,
} from '../../config-codec.ts';
import { needsBoxedOption } from '../canonical.ts';
import { extractRefinedIntRange, unwrapType, type NamedVariantField, type SemType } from '../../types.ts';
import type { IntInterval, WireShape } from './types.ts';

export const MAX_WIRE_SHAPE_DEPTH = 8;

export function toWireOptionMode(mode: CodecFieldOptionMode): WireOptionMode {
  switch (mode) {
    case 'null':
      return 'opt_null';
    case 'omit':
      return 'opt_omit';
    case 'undefined':
      return 'opt_undefined';
    case 'nullish':
      return 'opt_nullish';
  }
}

export function toTemporalWireMode(mode: CodecOptions['temporal']): TemporalWireMode {
  switch (mode) {
    case 'iso_string':
      return 'temporal_iso_string';
    case 'temporal_api':
      return 'temporal_temporal_api';
    case 'epoch_ms':
      return 'temporal_epoch_ms';
    default:
      return 'temporal_omitted';
  }
}

export function toDecimalWireMode(mode: CodecOptions['decimal']): DecimalWireMode {
  return mode === 'number' ? 'dec_wire_number' : 'dec_wire_string';
}

/** Builds a regex source matching canonical fixed-scale `Decimal(P, S)` wire strings (exact precision). */
export function decimalFixedWireRegexSource(precision: number, scale: number, allowOptionalFraction = false): string {
  if (scale === 0) {
    return precision === 1 ? '^-?[0-9]$' : `^-?(?:0|[1-9][0-9]{0,${precision - 1}})$`;
  }
  const intDigits = precision - scale;
  if (intDigits <= 0) {
    return allowOptionalFraction ? `^-?0(?:\\.[0-9]{1,${scale}})?$` : `^-?0\\.[0-9]{${scale}}$`;
  }
  const intPart = intDigits === 1 ? '[0-9]' : `(?:0|[1-9][0-9]{0,${intDigits - 1}})`;
  return allowOptionalFraction ? `^-?${intPart}(?:\\.[0-9]{1,${scale}})?$` : `^-?${intPart}\\.[0-9]{${scale}}$`;
}

/** Resolves effective scalar wire kind respecting owner-level and variant/field-level overrides (F11). */
export function resolveScalarWireKind(
  u: SemType,
  meta: AppCodecMeta,
  ownerOpts: CodecOptions,
  variantOpts?: CodecOptions,
): WireScalarKind | null {
  switch (u.kind) {
    case 'unit':
      return 'ws_unit';
    case 'bool':
      return 'ws_bool';
    case 'int':
      return 'ws_int';
    case 'string':
    case 'atom':
    case 'entity':
      return 'ws_string';
    case 'opaque':
      return ownerOpts.wire === 'bytes' ? 'ws_bytes' : 'ws_string';
    case 'refined':
      return u.base === 'int' ? 'ws_int' : 'ws_string';
    case 'decimal': {
      const ownerPrim: WirePrimitiveKind = decimalWireKind(toDecimalWireMode(ownerOpts.decimal));
      const ownCodec = codecForType(u, meta, ownerOpts);
      const effectiveCodec = variantOpts ?? ownCodec;
      const hasOverride = effectiveCodec.decimal !== undefined && effectiveCodec.decimal !== ownerOpts.decimal;
      const variantIsStr = decimalWireKind(toDecimalWireMode(effectiveCodec.decimal)) === 'wpk_string';
      return nestedOverrideEffectiveIsString(ownerPrim === 'wpk_string', hasOverride, variantIsStr) ? 'ws_decimal_str' : 'ws_decimal_num';
    }
    case 'timestamp':
    case 'duration': {
      if (
        u.kind === 'timestamp' &&
        (variantOpts?.wire ?? ownerOpts.wire) === 'bytes' &&
        (variantOpts?.temporal ?? ownerOpts.temporal) === undefined
      ) {
        return 'ws_bytes';
      }
      const ownerPrim: WirePrimitiveKind = temporalWireKind(
        u.kind === 'timestamp',
        toTemporalWireMode(ownerOpts.temporal),
        ownerOpts.temporal === undefined && ownerOpts.wire === 'string',
      );
      const ownCodec = codecForType(u, meta, ownerOpts);
      const effectiveCodec = variantOpts ?? ownCodec;
      const hasOverride =
        (effectiveCodec.temporal !== undefined && effectiveCodec.temporal !== ownerOpts.temporal) ||
        (effectiveCodec.temporal === undefined && ownerOpts.temporal === undefined && effectiveCodec.wire !== ownerOpts.wire);
      const varPrim: WirePrimitiveKind = temporalWireKind(
        u.kind === 'timestamp',
        toTemporalWireMode(effectiveCodec.temporal),
        effectiveCodec.temporal === undefined && effectiveCodec.wire === 'string',
      );
      const isStr = nestedOverrideEffectiveIsString(ownerPrim === 'wpk_string', hasOverride, varPrim === 'wpk_string');
      if (u.kind === 'timestamp') return isStr ? 'ws_ts_iso' : 'ws_ts_epoch';
      return isStr ? 'ws_dur_iso' : 'ws_dur_ms';
    }
    default:
      return null;
  }
}

/** Classifies overlap between two resolved scalar wire kinds via the Core spec rule. */
export function checkScalarWireOverlap(a: WireScalarKind, b: WireScalarKind): WireShapeOverlap {
  return wireScalarsOverlap(a, b);
}

/** Returns a `WireShape` reflecting the resolved wire domain of a scalar kind. */
export function shapeFromScalarKind(sk: WireScalarKind, intRange?: IntInterval): WireShape {
  const dom = wireScalarDomain(sk);
  void WIRE_SCALAR_DOMAIN_MEMBERS;
  switch (dom) {
    case 'wsd_unit':
      return { kind: 'null', nullable: true };
    case 'wsd_bool':
      return { kind: 'bool', scalarKind: sk };
    case 'wsd_number':
      return intRange !== undefined ? { kind: 'number', scalarKind: sk, intRange } : { kind: 'number', scalarKind: sk };
    case 'wsd_bytes':
      return { kind: 'bytes', scalarKind: sk };
    case 'wsd_string':
      return { kind: 'string', scalarKind: sk };
  }
}

/** Classifies the canonical interval ordering strategy for an element type (F16). */
export function resolveIntervalCompareStrategyForType(elem: SemType, opts: CodecOptions): IntervalCompareStrategy {
  const u = unwrapType(elem);
  let orderKind: IntervalOrderKind = 'io_numeric';
  if (u.kind === 'duration' && (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api')) {
    orderKind = 'io_duration_iso';
  } else if (u.kind === 'timestamp' && (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api')) {
    orderKind = 'io_timestamp_instant';
  } else if (u.kind === 'timestamp' && opts.wire === 'bytes') {
    orderKind = 'io_timestamp_bytes';
  }
  return wireIntervalCompareStrategy(orderKind);
}

/** Evaluates interval endpoint ordering verdict via the Core spec grid (F16). */
export function checkIntervalBounds(cmpResult: number): IntervalBoundVerdict {
  const rel: IntervalBoundRelation = cmpResult < 0 ? 'ib_lt' : cmpResult === 0 ? 'ib_eq' : 'ib_gt';
  return intervalBoundVerdict(rel);
}

function buildObjectShape(
  fields: readonly { readonly name: string; readonly type: SemType; readonly hasDefault: boolean }[],
  meta: AppCodecMeta,
  opts: CodecOptions,
  depth: number,
): Extract<WireShape, { kind: 'object' }> {
  const reqKeys = new Set<string>();
  const allKeys = new Set<string>();
  const fieldShapes = new Map<string, WireShape>();
  const keyCollisions: string[] = [];
  const wireRequireDefaults = opts.wire_require_defaults === true;

  for (const f of fields) {
    const wk = resolveWireFieldName(f.name, opts);
    if (allKeys.has(wk)) keyCollisions.push(`"${f.name}" collides on wire key "${wk}"`);
    allKeys.add(wk);
    const uf = unwrapType(f.type);
    const isOpt = uf.kind === 'option';
    const isBoxed = isOpt && needsBoxedOption(uf.elem);
    const optMode = resolveFieldOptionMode(f.name, wk, opts);
    if (wireKeyRequired(isOpt && !isBoxed, toWireOptionMode(optMode), f.hasDefault, wireRequireDefaults)) {
      reqKeys.add(wk);
    }
    const baseShape = buildWireShape(isOpt && !isBoxed ? uf.elem : f.type, meta, opts, depth + 1, false);
    const shape: WireShape =
      isOpt && !isBoxed && (optMode === 'null' || optMode === 'nullish') ? { ...baseShape, nullable: true } : baseShape;
    fieldShapes.set(wk, shape);
  }

  return { kind: 'object', reqKeys, allKeys, fields: fieldShapes, extraStrict: (opts.extra_keys ?? 'reject') === 'reject', keyCollisions };
}

/** Recursively computes the effective `WireShape` of `t`, preserving enclosing owner codec overrides (F11). */
export function buildWireShape(t: SemType, meta: AppCodecMeta, ownerOpts: CodecOptions, depth: number, isVariantRoot: boolean): WireShape {
  if (depth > MAX_WIRE_SHAPE_DEPTH) return { kind: 'unknown' };
  const intRangeRaw = extractRefinedIntRange(t);
  const intRange = intRangeRaw !== null ? { min: intRangeRaw.min, max: intRangeRaw.max } : undefined;
  const u = unwrapType(t);

  if (u.kind === 'timestamp' || u.kind === 'duration' || u.kind === 'decimal') {
    // Inherit enclosing ownerOpts (union/variant/record codec) unless type itself has an explicit override.
    const effectiveOpts = isVariantRoot ? ownerOpts : codecForType(u, meta, ownerOpts);
    const sk = resolveScalarWireKind(u, meta, ownerOpts, effectiveOpts);
    if (sk !== null) {
      return shapeFromScalarKind(sk, u.kind === 'duration' ? intRange : undefined);
    }
  }

  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'refined':
    case 'string':
    case 'atom':
    case 'entity':
    case 'opaque': {
      const sk = resolveScalarWireKind(u, meta, ownerOpts);
      if (sk !== null) {
        return shapeFromScalarKind(
          sk,
          u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')
            ? intRange
            : u.kind === 'refined'
              ? { min: u.min, max: u.max }
              : undefined,
        );
      }
      return { kind: 'unknown' };
    }
    case 'interval': {
      const elemShape = buildWireShape(u.elem, meta, ownerOpts, depth + 1, false);
      return {
        kind: 'object',
        reqKeys: new Set(['start', 'end']),
        allKeys: new Set(['start', 'end']),
        fields: new Map([
          ['start', elemShape],
          ['end', elemShape],
        ]),
        extraStrict: (ownerOpts.extra_keys ?? 'reject') === 'reject',
        keyCollisions: [],
      };
    }
    case 'enum':
    case 'subset':
    case 'lattice': {
      if (u.intValues !== undefined) {
        const vals = u.members.flatMap(m => (u.intValues!.has(m) ? [u.intValues!.get(m)!] : []));
        if (vals.length > 0) {
          return {
            kind: 'number',
            scalarKind: 'ws_int',
            closedValues: new Set(vals),
            intRange: { min: Math.min(...vals), max: Math.max(...vals) },
          };
        }
      }
      const ownFallback = meta.byAreaName?.get(u.area) ?? meta.areaCodec;
      const mOpts = codecForType(u, meta, ownFallback);
      return { kind: 'string', scalarKind: 'ws_string', closedLiterals: new Set(u.members.map(m => resolveWireMemberName(m, mOpts))) };
    }
    case 'list':
    case 'set':
    case 'map':
      return { kind: 'array' };
    case 'tuple':
      return { kind: 'array', fixedLen: u.elems.length };
    case 'record': {
      const rOpts = u.name === undefined ? ownerOpts : codecForType(u, meta, meta.byAreaName?.get(u.area ?? '') ?? meta.areaCodec);
      const restName = u.restField?.name;
      const list = [...u.fields.entries()].filter(([name]) => name !== restName).map(([name, type]) => ({ name, type, hasDefault: false }));
      const base = buildObjectShape(list, meta, rOpts, depth);
      if (u.restField === undefined) return base;
      const restKeyU = unwrapType(u.restField.keyType);
      const restKeyPattern = restKeyU.kind === 'refined' && restKeyU.base === 'string' ? restKeyU.pattern : undefined;
      return { ...base, extraStrict: false, ...(restKeyPattern !== undefined ? { restKeyPattern } : {}) };
    }
    case 'union': {
      const uOpts = codecForType(u, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec);
      const alternatives: WireShape[] = [];
      for (const [vn, argTs] of u.variants) {
        const alt = wireShapeOfVariant(vn, argTs, u.namedVariants?.get(vn), meta, uOpts, depth + 1);
        if (alt.kind === 'union' && !alt.nullable) {
          alternatives.push(...alt.alternatives);
        } else {
          alternatives.push(alt);
        }
      }
      return alternatives.length === 1 ? alternatives[0]! : { kind: 'union', alternatives };
    }
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        return {
          kind: 'object',
          reqKeys: new Set(['tag']),
          allKeys: new Set(['tag', 'value']),
          fields: new Map([['tag', { kind: 'string', scalarKind: 'ws_string', closedLiterals: new Set(['none', 'some']) }]]),
          extraStrict: true,
          keyCollisions: [],
        };
      }
      const inner = buildWireShape(u.elem, meta, ownerOpts, depth + 1, false);
      return { ...inner, nullable: true };
    }
    default:
      return { kind: 'unknown' };
  }
}

/** Resolves the effective `WireShape` of a single union variant (named, unit, or positional). */
export function wireShapeOfVariant(
  variantName: string,
  argTypes: readonly SemType[],
  namedFields: readonly NamedVariantField[] | undefined,
  meta: AppCodecMeta,
  opts: CodecOptions,
  depth = 0,
): WireShape {
  if (depth > MAX_WIRE_SHAPE_DEPTH) return { kind: 'unknown' };
  if (namedFields !== undefined) {
    const vOpts = resolveVariantCodecOptions(
      opts,
      variantName,
      namedFields.map(f => f.name),
    );
    return buildObjectShape(
      namedFields.map(f => ({ name: f.name, type: f.type, hasDefault: f.defaultValue !== undefined })),
      meta,
      vOpts,
      depth,
    );
  }
  const vCfg = opts.variants?.[variantName];
  if (vCfg?.fields !== undefined && vCfg.fields.length > 0 && argTypes.length > 0) {
    const vOpts = resolveVariantCodecOptions(opts, variantName, vCfg.fields);
    return buildObjectShape(
      argTypes.map((type, i) => ({ name: vCfg.fields![i] ?? `arg${i}`, type, hasDefault: false })),
      meta,
      vOpts,
      depth,
    );
  }
  if (argTypes.length === 0) {
    const tagVal = resolveUnionVariantWireTag(variantName, opts);
    if (typeof tagVal === 'boolean') return { kind: 'bool', closedValues: new Set([tagVal]) };
    return { kind: 'string', scalarKind: 'ws_string', closedLiterals: new Set([tagVal]) };
  }
  if (argTypes.length === 1) {
    const vOpts = resolveVariantCodecOptions(opts, variantName);
    return buildWireShape(argTypes[0]!, meta, vOpts, depth + 1, true);
  }
  return { kind: 'array', fixedLen: argTypes.length };
}
