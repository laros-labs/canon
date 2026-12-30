/**
 * Shared TypeScript emitter helpers unified across `<area>.externs.canon.ts` and
 * `<area>.ports.canon.ts`. Delegates codec type tables, named-type import planning,
 * and enum wire-member resolution to pure `src/core/glue/` helpers so both modules
 * stay aligned with `<area>.types.canon.ts`, `_runtime.canon.ts`, and `[codec]`.
 */

import { resolveCodecBytesEncoding, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { resolveAreaAppCodec, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { ContractModeOptions } from '../../../core/glue/contract-expr-emit.ts';
import { formatExternTargetType, type ExternTypeTable } from '../../../core/glue/contracts.ts';
import { createGlueCodecContext, resolveGlueTypeCodec, type FieldNameResolver } from '../../../core/glue/glue-codec-context.ts';
import { planExternNamedTypeImports, resolveExternTsCodecTable, type CollectedNamedTypes } from '../../../core/glue/extern-types.ts';
import type { SemType } from '../../../core/types.ts';

export interface TsGlueEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly areaMeta?: AppCodecMeta;
  readonly codec?: CodecOptions;
  readonly importTypesFrom?: string;
  readonly runtimeImportFrom?: string;
  readonly resolveCrossAreaTypesFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromTypes?: (ownerArea: string, typeName: string) => boolean;
  readonly enumStripPrefix?: boolean;
  readonly enumPrefixes?: Readonly<Record<string, string>>;
}

export interface TsGlueSetup {
  readonly typeTable: ExternTypeTable;
  readonly intMode: 'bigint' | 'number';
  readonly optionMode: 'null' | 'undefined' | 'omit' | 'nullish';
  readonly resolveEnumMember: ((enumName: string, member: string) => string) | undefined;
  readonly resolveFieldName: FieldNameResolver;
  readonly guardModeOpts: ContractModeOptions;
  readonly tsTypeFor: (t: SemType) => string;
}

const DEFAULT_TS_TYPE_TABLE: ExternTypeTable = resolveExternTsCodecTable();

/** Shared `AppCodecMeta` / `CodecOptions`-aware setup consumed by both `glue-externs.ts` and `glue-ports.ts`. */
export function resolveTsGlueSetup(options?: TsGlueEmitOptions): TsGlueSetup {
  const effectiveAreaMeta =
    options?.areaMeta ??
    (options?.area !== undefined ? resolveAreaAppCodec(options.area, options.codec ?? {}, 'typescript', options.program) : undefined);
  const gctx = createGlueCodecContext({
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
    ...(effectiveAreaMeta !== undefined ? { areaMeta: effectiveAreaMeta } : {}),
    ...(options?.codec !== undefined ? { codec: options.codec } : {}),
    ...(options?.importTypesFrom !== undefined ? { unionTagKey: 'kind' as const } : {}),
    resultErrKey: 'value',
    ...(options?.enumStripPrefix !== undefined ? { enumStripPrefix: options.enumStripPrefix } : {}),
    ...(options?.enumPrefixes !== undefined ? { enumPrefixes: options.enumPrefixes } : {}),
  });
  const resolveBytesEncoding = (t: SemType): 'raw' | 'hex' | 'base64' | 'base64url' =>
    resolveCodecBytesEncoding(resolveGlueTypeCodec(t, gctx.areaMeta, gctx.codec));
  const baseTypeTable = resolveExternTsCodecTable(gctx.codec, {
    useCanonResult: true,
    useRefinedAliases: true,
    useOpaques: true,
    bytesEncoding: gctx.bytesEncoding,
  });
  const typeTable: ExternTypeTable = { ...baseTypeTable, bytesForType: t => (resolveBytesEncoding(t) === 'raw' ? 'Uint8Array' : 'string') };
  const guardModeOpts: ContractModeOptions = {
    resultErrKey: gctx.resultErrKey,
    intMode: gctx.intMode,
    optionMode: gctx.optionMode,
    bytesEncoding: gctx.bytesEncoding,
    resolveBytesEncoding,
    ...(options?.importTypesFrom !== undefined ? { unionTagKey: 'kind' as const } : {}),
    ...(gctx.resolveEnumMember !== undefined ? { resolveEnumMember: gctx.resolveEnumMember } : {}),
    resolveFieldName: gctx.resolveFieldName,
  };
  const tsTypeFor = (t: SemType): string => formatExternTargetType(t, typeTable);
  return {
    typeTable,
    intMode: gctx.intMode,
    optionMode: gctx.optionMode,
    resolveEnumMember: gctx.resolveEnumMember,
    resolveFieldName: gctx.resolveFieldName,
    guardModeOpts,
    tsTypeFor,
  };
}

function formatEnumLikeUnion(
  name: string,
  members: readonly string[],
  intValues: ReadonlyMap<string, number> | undefined,
  resolveEnumMember?: (enumName: string, member: string) => string,
): string {
  if (intValues !== undefined) {
    return members.map(m => intValues.get(m)!).join(' | ') || 'never';
  }
  return members.map(m => JSON.stringify(resolveEnumMember ? resolveEnumMember(name, m) : m)).join(' | ') || 'never';
}

/** Emits standalone TypeScript declarations for collected named types (enums, subsets, lattices, refined aliases, records, unions). */
export function emitTsNamedTypeDefs(
  named: CollectedNamedTypes,
  typeTable: ExternTypeTable = DEFAULT_TS_TYPE_TABLE,
  resolveEnumMember?: (enumName: string, member: string) => string,
  codec?: CodecOptions,
  areaMeta?: AppCodecMeta,
): readonly string[] {
  const fmt = (t: SemType): string => formatExternTargetType(t, typeTable);
  const out: string[] = [];
  for (const e of named.enums) {
    out.push(`export type ${e.name} = ${formatEnumLikeUnion(e.name, e.members, e.intValues, resolveEnumMember)};`);
  }
  for (const s of named.subsets) {
    out.push(`export type ${s.name} = ${formatEnumLikeUnion(s.name, s.members, s.intValues, resolveEnumMember)};`);
  }
  for (const l of named.lattices) {
    out.push(`export type ${l.name} = ${formatEnumLikeUnion(l.name, l.members, l.intValues, resolveEnumMember)};`);
  }
  for (const ra of named.refinedAliases) {
    out.push(`export type ${ra.name} = ${fmt(ra.base)};`);
  }
  for (const op of named.opaques ?? []) {
    out.push(`export type ${op.name} = unknown;`);
  }
  for (const r of named.records) {
    if (r.name === undefined) continue;
    const rCodec = resolveGlueTypeCodec(r, areaMeta, codec);
    const rest = r.restField;
    const fixed = [...r.fields.entries()].filter(([k]) => rest === undefined || k !== rest.name);
    const fields = fixed.map(([k, ft]) => {
      const optMark = rCodec?.option === 'omit' && ft.kind === 'option' ? '?' : '';
      return `  readonly ${rCodec !== undefined ? resolveWireFieldName(k, rCodec) : k}${optMark}: ${fmt(ft)};`;
    });
    if (rest !== undefined) {
      fields.push(`  readonly [key: string]: ${fmt(rest.valueType)};`);
    }
    out.push(`export interface ${r.name} {`, ...fields, '}');
  }
  for (const u of named.unions) {
    const uCodec = resolveGlueTypeCodec(u, areaMeta, codec);
    const parts: string[] = [];
    const tagKey = uCodec?.tag_field ?? 'tag';
    for (const [vName, args] of u.variants.entries()) {
      const namedF = u.namedVariants?.get(vName);
      if (namedF !== undefined && namedF.length > 0) {
        parts.push(
          `{ readonly ${tagKey}: ${JSON.stringify(vName)}; ${namedF
            .map(f => {
              const wf = uCodec !== undefined ? resolveWireFieldName(f.name, uCodec) : f.name;
              const optMark = uCodec?.option === 'omit' && f.type.kind === 'option' ? '?' : '';
              return `readonly ${wf}${optMark}: ${fmt(f.type)}`;
            })
            .join('; ')} }`,
        );
      } else if (args.length === 0) {
        parts.push(`{ readonly ${tagKey}: ${JSON.stringify(vName)} }`);
      } else if (args.length === 1) {
        parts.push(`{ readonly ${tagKey}: ${JSON.stringify(vName)}; readonly value: ${fmt(args[0]!)} }`);
      } else {
        parts.push(`{ readonly ${tagKey}: ${JSON.stringify(vName)}; readonly values: readonly [${args.map(fmt).join(', ')}] }`);
      }
    }
    out.push(`export type ${u.name} = ${parts.join(' | ') || 'never'};`);
  }
  if (out.length > 0) out.push('');
  return out;
}

/**
 * Emits `CanonResult` import/declaration plus grouped named-type imports/re-exports
 * from `<area>.types.canon.ts` (and cross-area `[codegen.ts.imports]`), emitting standalone
 * declarations only for types not owned by an imported module.
 */
export function emitTsGlueTypeAndResultLines(params: {
  readonly named: CollectedNamedTypes;
  readonly typeTable: ExternTypeTable;
  readonly usesResult: boolean;
  readonly options?: TsGlueEmitOptions;
  readonly resolveEnumMember?: (enumName: string, member: string) => string;
}): readonly string[] {
  const { named, typeTable, usesResult, options, resolveEnumMember } = params;
  const out: string[] = [];
  if (usesResult) {
    if (options?.runtimeImportFrom !== undefined) {
      out.push(`import type { CanonResult } from ${JSON.stringify(options.runtimeImportFrom)};`);
    } else {
      out.push('export type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };');
    }
    out.push('');
  }
  const { importsByModule, standalone } = planExternNamedTypeImports(
    named,
    options?.area,
    options?.importTypesFrom,
    options?.resolveCrossAreaTypesFrom,
    options?.isExportedFromTypes,
  );
  if (importsByModule.length > 0) {
    for (const grp of importsByModule) {
      out.push(`import type { ${grp.names.join(', ')} } from ${JSON.stringify(grp.from)};`);
      out.push(`export type { ${grp.names.join(', ')} };`);
    }
    out.push('');
  }
  out.push(...emitTsNamedTypeDefs(standalone, typeTable, resolveEnumMember, options?.codec, options?.areaMeta));
  return out;
}

export const TS_DEEP_COPY_BYTES_LINES: readonly string[] = [
  'function _deepCopyBytesVal(v: unknown): unknown {',
  '  if (v instanceof Uint8Array) return new Uint8Array(v);',
  '  if (Array.isArray(v)) return v.map(_deepCopyBytesVal);',
  '  if (v instanceof Set) return new Set([...v].map(_deepCopyBytesVal));',
  '  if (v instanceof Map) return new Map([...v.entries()].map(([k, val]) => [_deepCopyBytesVal(k), _deepCopyBytesVal(val)]));',
  '  if (v !== null && typeof v === "object") {',
  '    const out: Record<string, unknown> = {};',
  '    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = _deepCopyBytesVal(val);',
  '    return out;',
  '  }',
  '  return v;',
  '}',
  'function _deepCopyBytes<T>(v: T): T { return _deepCopyBytesVal(v) as T; }',
];

export const TS_CANON_EQ_LINES: readonly string[] = [
  'function _canonEq(a: unknown, b: unknown): boolean {',
  '  if (Object.is(a, b)) return true;',
  '  if (a instanceof Uint8Array && b instanceof Uint8Array) {',
  '    if (a.byteLength !== b.byteLength) return false;',
  '    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;',
  '    return true;',
  '  }',
  '  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => _canonEq(v, b[i]));',
  '  if (a instanceof Set && b instanceof Set) {',
  '    if (a.size !== b.size) return false;',
  '    const bs = [...b];',
  '    for (const x of a) if (!bs.some(y => _canonEq(x, y))) return false;',
  '    return true;',
  '  }',
  '  if (a instanceof Map && b instanceof Map) {',
  '    if (a.size !== b.size) return false;',
  '    const be = [...b.entries()];',
  '    for (const [ka, va] of a.entries()) if (!be.some(([kb, vb]) => _canonEq(ka, kb) && _canonEq(va, vb))) return false;',
  '    return true;',
  '  }',
  '  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {',
  '    const ka = Object.keys(a as Record<string, unknown>);',
  '    const kb = Object.keys(b as Record<string, unknown>);',
  '    return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && _canonEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));',
  '  }',
  '  return false;',
  '}',
];
