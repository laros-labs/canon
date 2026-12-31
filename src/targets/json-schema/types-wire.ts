/**
 * Wire-codec, decimal, temporal, boxed-option, and enum helpers for the
 * direct Draft 2020-12 JSON Schema emitter.
 */

import { codecForType, codecForTypeEntry, type AppCodecMeta } from '../../core/app-codec.ts';
import {
  mergeCodecOptions,
  resolveCodecBytesEncoding,
  resolveFieldOptionMode,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import type { WirePlan } from '../../core/ir/plan-types.ts';
import type { ResolvedWireEdge } from '../../core/ir/wire-plan/types.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import type { JsonSchemaStrictMode } from '../canon_targets.types.canon.ts';
import type { JsonSchemaObj } from './predicates.ts';

export interface JsonSchemaEmitContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly areaCodec: CodecOptions;
  readonly codec: CodecOptions;
  readonly wirePlan: WirePlan;
  readonly wireEdges: ReadonlyMap<string, ResolvedWireEdge>;
  readonly meta: AppCodecMeta;
  readonly mode: JsonSchemaStrictMode;
  readonly explicitCyclic: boolean;
  readonly defs: Record<string, JsonSchemaObj>;
  readonly emittedDefs: Set<string>;
  readonly visiting: Set<string>;
  readonly defNameByKey?: Map<string, string>;
  readonly defOwnerByName?: Map<string, string>;
}

/** Resolves a collision-safe `$defs` key for a named type (unprefixed for local area types). */
export function resolveJsonSchemaDefName(origName: string, ownerArea: string | undefined, ctx: JsonSchemaEmitContext): string {
  const area = ownerArea ?? ctx.area.areaName;
  if (area === ctx.area.areaName) return origName;
  const key = `${area}::${origName}`;
  const existing = ctx.defNameByKey?.get(key);
  if (existing !== undefined) return existing;
  let candidate = origName;
  const claimedBy = ctx.defOwnerByName?.get(candidate);
  if (claimedBy !== undefined && claimedBy !== area) {
    candidate = `${area.replace(/[^A-Za-z0-9_]/g, '_')}__${origName}`;
    while (ctx.defOwnerByName?.has(candidate) && ctx.defOwnerByName.get(candidate) !== area) {
      candidate += '_';
    }
  }
  ctx.defOwnerByName?.set(candidate, area);
  ctx.defNameByKey?.set(key, candidate);
  return candidate;
}

/** Returns a child context with `codec` updated for propagating record/variant codec options. */
export function withCodec(ctx: JsonSchemaEmitContext, codec: CodecOptions): JsonSchemaEmitContext {
  return codec === ctx.codec ? ctx : { ...ctx, codec };
}

/** Resolves effective codec options for a named type using Core `WirePlan` first, then `AppCodecMeta`. */
export function resolveTypeCodec(t: SemType, ctx: JsonSchemaEmitContext): CodecOptions {
  if ('area' in t && 'name' in t && typeof t.area === 'string' && typeof t.name === 'string') {
    if (t.area === ctx.area.areaName) {
      const edge = ctx.wireEdges.get(t.name);
      if (edge !== undefined) return edge.effectiveCodec;
    }
    return codecForType(t, ctx.meta, ctx.areaCodec);
  }
  return ctx.codec;
}

/** Resolves effective codec options for a `refined_alias`, inheriting base type codec options through alias chains. */
export function resolveRefinedAliasCodec(t: Extract<SemType, { kind: 'refined_alias' }>, ctx: JsonSchemaEmitContext): CodecOptions {
  const baseOpts = t.base.kind === 'refined_alias' ? resolveRefinedAliasCodec(t.base, ctx) : resolveTypeCodec(unwrapType(t.base), ctx);
  const ownOpts = ctx.meta.byTypeName.get(`${t.area}::${t.name}`);
  return ownOpts !== undefined ? mergeCodecOptions(baseOpts, ownOpts) : baseOpts;
}

/** Determines whether a record or variant field is required on the wire. */
export function isFieldRequired(name: string, wireName: string, type: SemType, opts: CodecOptions, hasDefault = false): boolean {
  if (hasDefault) return false;
  const uf = unwrapType(type);
  if (uf.kind !== 'option' || needsBoxedOption(uf.elem)) return true;
  const optMode = resolveFieldOptionMode(name, wireName, opts);
  return optMode !== 'omit' && optMode !== 'undefined';
}

/** Returns JSON Schema `additionalProperties` boolean for `extra_keys` (`"reject"` -> `false`, `"strip" | "passthrough"` -> `true`). */
export function additionalPropertiesForCodec(opts: CodecOptions): boolean {
  return opts.extra_keys === 'strip' || opts.extra_keys === 'passthrough';
}

/** Builds the exact fixed-scale decimal regex matching Canon `Decimal(precision, scale)`. */
export function decimalRegex(precision: number, scale: number): string {
  if (scale === 0) return `^-?[0-9]{1,${precision}}$`;
  if (precision === scale) return `^-?0\\.[0-9]{${scale}}$`;
  const intDigits = precision - scale;
  return `^-?(?:0|[1-9][0-9]{0,${intDigits - 1}}|0{1,${intDigits}})\\.[0-9]{${scale}}$`;
}

/** Lowers `Decimal(P, S)` honoring `codec.decimal` (`"number"` vs fixed-scale `"string"`). */
export function decimalSchemaForCodec(precision: number, scale: number, opts: CodecOptions): JsonSchemaObj {
  if (opts.decimal === 'number') return { type: 'number' };
  return { type: 'string', pattern: decimalRegex(precision, scale) };
}

/** Lowers `Bytes` / `Bytes(len: ...)` honoring `codec.bytes_encoding` and `codec.wire`. */
export function bytesSchemaForCodec(
  lenBounds: { readonly min: number; readonly max: number } | undefined,
  opts: CodecOptions,
): JsonSchemaObj {
  const enc = resolveCodecBytesEncoding(opts);
  if (enc === 'base64') {
    const schema: JsonSchemaObj = { type: 'string', contentEncoding: 'base64' };
    if (lenBounds !== undefined) {
      if (lenBounds.min > 0) schema.minLength = Math.ceil(lenBounds.min / 3) * 4;
      if (lenBounds.max < Number.MAX_SAFE_INTEGER) schema.maxLength = Math.ceil(lenBounds.max / 3) * 4;
    }
    return schema;
  }
  if (enc === 'base64url') {
    const schema: JsonSchemaObj = { type: 'string', contentEncoding: 'base64url' };
    if (lenBounds !== undefined) {
      if (lenBounds.min > 0) schema.minLength = Math.ceil((lenBounds.min * 4) / 3);
      if (lenBounds.max < Number.MAX_SAFE_INTEGER) schema.maxLength = Math.ceil((lenBounds.max * 4) / 3);
    }
    return schema;
  }
  if (enc === 'raw') return { type: 'string', contentEncoding: 'binary' };
  const schema: JsonSchemaObj = { type: 'string', pattern: '^[0-9a-fA-F]*$' };
  if (lenBounds !== undefined) {
    if (lenBounds.min > 0) schema.minLength = lenBounds.min * 2;
    if (lenBounds.max < Number.MAX_SAFE_INTEGER) schema.maxLength = lenBounds.max * 2;
  }
  return schema;
}

/** Lowers `Timestamp` / `Duration` honoring `codec.temporal` and `codec.wire`. */
export function temporalSchemaForCodec(kind: 'timestamp' | 'duration', opts: CodecOptions): JsonSchemaObj {
  const isIso = opts.temporal === 'iso_string' || opts.temporal === 'temporal_api';
  if (isIso) return { type: 'string', format: kind === 'timestamp' ? 'date-time' : 'duration' };
  return opts.wire === 'string' ? { type: 'string' } : { type: 'integer' };
}

/** Lowers `Option<T>`, emitting boxed `{ tag: "none" } | { tag: "some", value }` whenever `needsBoxedOption(elem)` is `true`. */
export function optionSchemaForType(elem: SemType, inner: JsonSchemaObj, isDepthZeroEmpty: boolean): JsonSchemaObj {
  if (needsBoxedOption(elem)) {
    const noneBranch: JsonSchemaObj = {
      type: 'object',
      properties: { tag: { const: 'none' } },
      required: ['tag'],
      additionalProperties: false,
    };
    if (isDepthZeroEmpty) return noneBranch;
    const someBranch: JsonSchemaObj = {
      type: 'object',
      properties: { tag: { const: 'some' }, value: inner },
      required: ['tag', 'value'],
      additionalProperties: false,
    };
    return { oneOf: [noneBranch, someBranch] };
  }
  return isDepthZeroEmpty ? { type: 'null' } : { anyOf: [inner, { type: 'null' }] };
}

export function addPatternConstraint(s: JsonSchemaObj, pat: string): void {
  if (s.pattern === undefined) s.pattern = pat;
  else if (s.pattern !== pat) {
    const prev = Array.isArray(s.allOf) ? (s.allOf as JsonSchemaObj[]) : [];
    s.allOf = [...prev, { pattern: pat }];
  }
}

export function alphabetPattern(alphabet: string): string | undefined {
  switch (alphabet) {
    case 'digits':
      return '^[0-9]*$';
    case 'hex':
      return '^[0-9a-fA-F]*$';
    case 'ascii_printable':
      return '^[\\x20-\\x7e]*$';
    default:
      return undefined;
  }
}

export function formatToJsonSchema(format: string): JsonSchemaObj {
  switch (format) {
    case 'email':
      return { format: 'email' };
    case 'uuid':
      return { format: 'uuid' };
    case 'iso_date':
      return { format: 'date' };
    case 'slug':
      return { pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' };
    case 'https_url':
      return {
        format: 'uri',
        pattern: '^https://(\\[[0-9A-Fa-f:.]+\\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(:[1-9][0-9]{0,4})?([/?#][^\\s\\x00-\\x1f\\x7f]*)?$',
      };
    default:
      return {};
  }
}

export function makeFieldWireFn(opts: CodecOptions): (field: string) => string {
  return (field: string) => resolveWireFieldName(field, opts);
}

export function makeEnumWireFn(ctx: JsonSchemaEmitContext): (enumArea: string, enumName: string, member: string) => string | number {
  return (enumArea: string, enumName: string, member: string) => {
    const area = ctx.program.areas.get(enumArea);
    if (area !== undefined) {
      if (enumName.length > 0) {
        const td = area.types.get(enumName);
        if (td !== undefined) {
          const u = unwrapType(td.semType);
          if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.intValues !== undefined && u.intValues.has(member)) {
            return u.intValues.get(member)!;
          }
          return resolveWireMemberName(member, codecForTypeEntry(enumArea, enumName, ctx.meta, ctx.areaCodec));
        }
      } else {
        for (const td of area.types.values()) {
          const u = unwrapType(td.semType);
          if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.includes(member)) {
            if (u.intValues !== undefined && u.intValues.has(member)) return u.intValues.get(member)!;
            return resolveWireMemberName(member, codecForTypeEntry(u.area, u.name, ctx.meta, ctx.areaCodec));
          }
        }
      }
    }
    return resolveWireMemberName(member, ctx.areaCodec);
  };
}
