/**
 * Single Core `GlueCodecContext` unifying `[codec]` options across extern fn and port
 * codegen, contract guards, extern-dependent rules, `tsEqShapeLiteral`, and test descriptors.
 *
 * Replaces ad-hoc optional callbacks (`resolveFieldName`, `resolveEnumMember`, `intMode`,
 * `optionMode`, `bytesEncoding`, `unionTagKey`, `resultErrKey`) with one `AppCodecMeta`-backed
 * source of truth so per-record/per-enum `codec` overrides never silently fall back to snake_case.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { codecForType, type AppCodecMeta } from '../app-codec.ts';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { resolveExternBytesEncoding } from './extern-codec-plan.ts';
import { buildExternEnumMemberResolver } from './extern-types.ts';

export type FieldNameResolver = (canonField: string, ownerType?: SemType) => string;
export type EnumMemberResolver = (enumName: string, member: string) => string;

export interface GlueCodecContext {
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
  readonly intMode: 'bigint' | 'number';
  readonly optionMode: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly bytesEncoding: 'raw' | 'hex' | 'base64' | 'base64url';
  readonly unionTagKey: 'kind' | 'tag';
  readonly resultErrKey: 'value' | 'error';
  readonly resolveFieldName: FieldNameResolver;
  readonly resolveEnumMember?: EnumMemberResolver;
}

export interface CreateGlueCodecContextOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
  readonly unionTagKey?: 'kind' | 'tag';
  readonly resultErrKey?: 'value' | 'error';
  readonly enumStripPrefix?: boolean;
  readonly enumPrefixes?: Readonly<Record<string, string>>;
}

/**
 * Resolves the effective `CodecOptions` for a specific `SemType` (honoring per-record/per-enum
 * overrides in `areaMeta` before falling back to `codec`).
 */
export function resolveGlueTypeCodec(
  type: SemType | undefined,
  areaMeta: AppCodecMeta | undefined,
  fallback?: CodecOptions,
): CodecOptions | undefined {
  if (areaMeta !== undefined && type !== undefined) {
    return codecForType(type, areaMeta, fallback ?? areaMeta.areaCodec);
  }
  return fallback ?? areaMeta?.areaCodec;
}

/** Constructs a unified `GlueCodecContext` from `AppCodecMeta` and/or raw `CodecOptions`. */
export function createGlueCodecContext(options?: CreateGlueCodecContextOptions): GlueCodecContext {
  const areaMeta = options?.areaMeta;
  const baseCodec = options?.codec ?? areaMeta?.areaCodec;
  const intMode: 'bigint' | 'number' = baseCodec?.int === 'number' ? 'number' : 'bigint';
  const optionMode: 'null' | 'undefined' | 'omit' | 'nullish' = baseCodec?.option ?? 'null';
  const bytesEncoding = resolveExternBytesEncoding(baseCodec);
  const unionTagKey: 'kind' | 'tag' = options?.unionTagKey ?? 'tag';
  const resultErrKey: 'value' | 'error' = options?.resultErrKey ?? 'value';

  const resolveFieldName: FieldNameResolver = (canonField, ownerType) => {
    const effCodec = resolveGlueTypeCodec(ownerType, areaMeta, baseCodec);
    return effCodec !== undefined ? resolveWireFieldName(canonField, effCodec) : canonField;
  };

  const fallbackEnumResolver = buildExternEnumMemberResolver(options?.area, {
    ...(options?.program !== undefined ? { program: options.program } : {}),
    ...(options?.enumStripPrefix !== undefined ? { enumStripPrefix: options.enumStripPrefix } : {}),
    ...(options?.enumPrefixes !== undefined ? { enumPrefixes: options.enumPrefixes } : {}),
    ...(baseCodec?.enum_variants !== undefined ? { enumVariants: baseCodec.enum_variants } : {}),
  });

  const resolveEnumMember: EnumMemberResolver | undefined =
    areaMeta !== undefined
      ? (enumName, member) => {
          const areaName =
            options?.area?.types.has(enumName) === true
              ? options.area.areaName
              : (options?.area?.importedTypes.get(enumName)?.area ?? options?.area?.areaName ?? areaMeta.localAreaName ?? '');
          const byKey = areaMeta.byTypeName.get(`${areaName}::${enumName}`);
          if (byKey !== undefined) return resolveWireMemberName(member, byKey);
          return fallbackEnumResolver !== undefined ? fallbackEnumResolver(enumName, member) : resolveWireMemberName(member, baseCodec);
        }
      : fallbackEnumResolver;

  return {
    ...(areaMeta !== undefined ? { areaMeta } : {}),
    ...(baseCodec !== undefined ? { codec: baseCodec } : {}),
    intMode,
    optionMode,
    bytesEncoding,
    unionTagKey,
    resultErrKey,
    resolveFieldName,
    ...(resolveEnumMember !== undefined ? { resolveEnumMember } : {}),
  };
}
