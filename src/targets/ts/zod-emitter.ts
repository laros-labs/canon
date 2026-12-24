import { codecForType, codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers } from '../../core/app-codec.ts';
import type { TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import { resolveWireMemberName, type CodecOptions } from '../../core/config-codec.ts';
import type { CanonEmitter, EmitContext, EmittedFile } from '../../core/emitter.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import { unwrapType } from '../../core/types.ts';
import { appendZodV09Helpers, type TsZodDecimalRuntime } from './codegen/zod-v09.ts';
import { emitCodecConvertExpr, emitTypeDepthHelper, wireDiffersFromDomain } from './codegen/zod-codec.ts';
import { collectAreaPubSurface } from './codegen/app-modular-pub.ts';
import { buildNameTables, typeKey } from './codegen/names.ts';
import { buildJsonSchemaIdMetaExpr, buildWhereJsonSchemaMetaExpr } from './codegen/zod-json-schema-meta.ts';
import { lowerWhereToZodChains } from './codegen/zod-refinements.ts';
import {
  assertZodWireSchemaPure,
  buildZodMemberConstNames,
  collectDirectTypeDeps,
  emitZodTypeExpr,
  emitZodTypeTS,
  toposortZodTypes,
  type ZodEmitState,
} from './codegen/zod-types.ts';

export const DEFAULT_TS_ZOD_FILE_SUFFIX = '.zod.canon.ts';

export interface TsZodCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly types_import_suffix?: string;
  readonly wire_only?: boolean;
  readonly decimal_runtime?: TsZodDecimalRuntime;
  readonly json_schema_ids?: boolean;
  readonly one_of?: boolean;
}

function toCompatAppCfg(cfg?: TsZodCodegenOptions): TsFamilyCodegenConfig | undefined {
  if (cfg === undefined) return undefined;
  return {
    runtime_roots: [],
    areas: cfg.areas ?? {},
    imports: cfg.imports ?? {},
    ...(cfg.int !== undefined ? { int: cfg.int } : {}),
    ...(cfg.bigint_types !== undefined ? { bigint_types: cfg.bigint_types } : {}),
    ...(cfg.bigint_areas !== undefined ? { bigint_areas: cfg.bigint_areas } : {}),
    ...(cfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: cfg.enum_strip_prefix } : {}),
    ...(cfg.enum_prefixes !== undefined ? { enum_prefixes: cfg.enum_prefixes } : {}),
    ...(cfg.decimal_runtime !== undefined ? { decimal_runtime: cfg.decimal_runtime } : {}),
  };
}

function resolveZodCfg(options?: Readonly<Record<string, unknown>>): TsZodCodegenOptions | undefined {
  return options?.codegen as TsZodCodegenOptions | undefined;
}

function appendRuntimeHelpers(lines: string[], state: ZodEmitState, depthHelpers: readonly string[]): void {
  if (state.usesUniqueItems) {
    lines.push(
      'function _canonKey(v: unknown): string {',
      '  if (typeof v === "bigint") return `b:${v.toString()}`;',
      '  if (Array.isArray(v)) return `[${v.map(_canonKey).join(",")}]`;',
      '  if (typeof v === "object" && v !== null) {',
      '    const ks = Object.keys(v as Record<string, unknown>).sort();',
      '    return `{${ks.map((k) => `${JSON.stringify(k)}:${_canonKey((v as Record<string, unknown>)[k])}`).join(",")}}`;',
      '  }',
      '  return JSON.stringify(v);',
      '}',
      'function _canonUniqueItems(ctx: { value: readonly unknown[]; issues: { push(issue: { code: "custom"; message: string; input: unknown }): number } }): void {',
      '  const seen = new Set<string>();',
      '  for (const item of ctx.value) {',
      '    const k = _canonKey(item);',
      '    if (seen.has(k)) { ctx.issues.push({ code: "custom", message: "Set contains duplicate items", input: ctx.value }); return; }',
      '    seen.add(k);',
      '  }',
      '}',
      '',
    );
  }
  if (state.usesIanaTz) {
    lines.push(
      'function _canonIsIanaTimezone(v: string): boolean {',
      '  if (!/^[A-Za-z_][A-Za-z0-9_+\\-/]*$/.test(v)) return false;',
      '  try { new Intl.DateTimeFormat("en-US", { timeZone: v }); return true; } catch { return false; }',
      '}',
      '',
    );
  }
  if (depthHelpers.length > 0) lines.push(...depthHelpers, '');
}

/** Generates a Zod 4 companion module (`*.zod.canon.ts`) for a single Canon area. */
export function generateTsZodCode(ctx: EmitContext): string {
  const { area, program } = ctx;
  const manifestCodec = ctx.options?.codec as CodecOptions | undefined;
  const cfg = resolveZodCfg(ctx.options);
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea);
  const meta = resolveAreaAppCodec(area, manifestCodec, 'typescript', program, toCompatAppCfg(cfg));
  const { sorted, recursiveKeys } = toposortZodTypes(tables.orderedTypes);
  const membersByKey = buildZodMemberConstNames(sorted);
  const enumMemberMap = new Map<string, string>();
  for (const td of sorted) {
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
    const eOpts = codecForTypeEntry(td.areaName, td.origName, meta, meta.byAreaName?.get(td.areaName) ?? meta.areaCodec);
    for (const m of u.members) enumMemberMap.set(m, resolveWireMemberName(m, eOpts));
  }
  const domainKeys = new Set<string>();
  for (const td of sorted) {
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    if (wireDiffersFromDomain(td.semType, meta, opts)) domainKeys.add(typeKey(td.areaName, td.origName));
  }
  const decimalRuntime: TsZodDecimalRuntime = cfg?.decimal_runtime ?? 'builtin';
  const state: ZodEmitState = {
    tsNameByKey: tables.tsNameByKey,
    membersByKey,
    recursiveKeys,
    domainKeys,
    meta,
    decimalRuntime,
    enumMemberMap,
    jsonSchemaIds: cfg?.json_schema_ids === true,
    oneOf: cfg?.one_of === true,
    usesUniqueItems: false,
    usesIanaTz: false,
    usesMaxDepth: false,
  };

  const pubOnly = cfg?.pub_only === true;
  const pubNames = collectAreaPubSurface(area).pubTypes;
  const exportedKeys = new Set(
    sorted
      .filter(td => !pubOnly || (td.areaName === area.areaName && pubNames.has(td.origName)))
      .map(td => typeKey(td.areaName, td.origName)),
  );
  const emittedKeys = new Set<string>(exportedKeys);
  if (pubOnly) {
    const byKey = new Map(sorted.map(td => [typeKey(td.areaName, td.origName), td] as const));
    const queue = [...exportedKeys];
    while (queue.length > 0) {
      const k = queue.shift()!;
      const td = byKey.get(k);
      if (td === undefined) continue;
      for (const dep of collectDirectTypeDeps(td.semType, new Set(), k)) {
        if (byKey.has(dep) && !emittedKeys.has(dep)) {
          emittedKeys.add(dep);
          queue.push(dep);
        }
      }
    }
  }

  const declLines: string[] = [];
  const typeLines: string[] = [];
  const depthHelpers: string[] = [];
  const wireOnly = cfg?.wire_only === true;

  for (const td of sorted) {
    const k = typeKey(td.areaName, td.origName);
    if (!emittedKeys.has(k)) continue;
    const isExp = exportedKeys.has(k);
    const exp = isExp ? 'export ' : '';
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    const u = unwrapType(td.semType);
    const isRec = recursiveKeys.has(k);

    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      if (u.intValues !== undefined) {
        const vals = u.members.map(m => u.intValues!.get(m)!);
        declLines.push(`${exp}const ${membersByKey.get(k)!} = [${vals.join(', ')}] as const;`);
      } else {
        const wireMems = wireEnumMembers(u, opts);
        declLines.push(`${exp}const ${membersByKey.get(k)!} = [${wireMems.map(m => JSON.stringify(m)).join(', ')}] as const;`);
      }
    }

    let schemaExpr: string;
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      const lowered = lowerWhereToZodChains(td.aliasWhere, td.semType.base, opts, meta, td.tsName, enumMemberMap);
      if (lowered.usesIanaTz) state.usesIanaTz = true;
      if (lowered.usesDecimalCmpStr) state.usesDecimalCmpStr = true;
      if (lowered.omittedCount > 0)
        declLines.push(`// Note: ${lowered.omittedCount} unsupported residual refinement clause(s) omitted for ${td.tsName}.`);
      schemaExpr = `${emitZodTypeExpr(td.semType.base, state, opts, false)}${lowered.chains.join('')}${buildWhereJsonSchemaMetaExpr(td.aliasWhere, td.semType.base, opts, meta, enumMemberMap)}`;
    } else {
      schemaExpr = emitZodTypeExpr(td.semType, state, opts, !td.isAlias);
    }

    if ((u.kind === 'union' || u.kind === 'record') && u.isRec === true && u.maxDepth !== undefined) {
      depthHelpers.push(...emitTypeDepthHelper(td.tsName, k, u, opts, meta));
      schemaExpr += `.check((ctx) => { if (_depth_${td.tsName}(ctx.value) > ${u.maxDepth}) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Exceeds maximum recursion depth ${u.maxDepth}`)}, input: ctx.value }); })`;
    }

    assertZodWireSchemaPure(schemaExpr, `${td.tsName}WireSchema`);

    const idMeta = buildJsonSchemaIdMetaExpr(state.jsonSchemaIds === true, td.origName);
    declLines.push(`/** Wire-shape Zod schema for ${td.origName} — validates JSON/wire inputs before passing to pure app rules. */`);
    if (isRec) {
      typeLines.push(`${pubOnly ? 'export ' : exp}type ${td.tsName}Wire = ${emitZodTypeTS(td.semType, state, opts, 'wire', true)};`);
      declLines.push(`${exp}const ${td.tsName}WireSchema: z.ZodType<${td.tsName}Wire> = z.lazy(() => ${schemaExpr})${idMeta};`);
    } else {
      declLines.push(`${exp}const ${td.tsName}WireSchema = ${schemaExpr}${idMeta};`);
    }

    if (!wireOnly) {
      if (domainKeys.has(k)) {
        const dTypeName = `${td.tsName}Domain`;
        const wTypeRef = isRec ? `${td.tsName}Wire` : `z.infer<typeof ${td.tsName}WireSchema>`;
        typeLines.push(`${pubOnly ? 'export ' : exp}type ${dTypeName} = ${emitZodTypeTS(td.semType, state, opts, 'domain', true)};`);
        const decExpr = emitCodecConvertExpr('_w', td.semType, state, opts, 'decode', true);
        const encExpr = emitCodecConvertExpr('_d', td.semType, state, opts, 'encode', true);
        declLines.push(
          `/** Wire <-> domain Zod codec for ${td.origName} — decodes wire inputs into domain shapes for store/domain functions. */`,
        );
        declLines.push(
          `${exp}const ${td.tsName}Codec = z.codec(${td.tsName}WireSchema, z.custom<${dTypeName}>(), { decode: (_w: ${wTypeRef}): ${dTypeName} => ${decExpr} as ${dTypeName}, encode: (_d: ${dTypeName}): ${wTypeRef} => ${encExpr} as ${wTypeRef} });`,
        );
      } else if (isExp) {
        declLines.push(`${exp}const ${td.tsName}Schema = ${td.tsName}WireSchema;`);
      }
    }
    declLines.push('');
  }

  const lines: string[] = [
    `// Generated by Canon — ${area.areaName} Zod 4 Wire Schemas & Codecs (do not edit).`,
    'import { z } from "zod";',
  ];
  if (state.usesDecimalMetior) {
    lines.push('import type { Dec } from "@laros/metior/decimal";');
    lines.push('import { toDec, formatDec } from "@laros/metior/decimal";');
  }
  lines.push('');
  appendZodV09Helpers(lines, {
    usesDecimalBuiltin: state.usesDecimalBuiltin === true,
    usesDecimalMetior: state.usesDecimalMetior === true,
    usesDecimalCmpStr: state.usesDecimalCmpStr === true,
    usesDecimalNumConv: state.usesDecimalNumConv === true,
    usesCodePointCmp: state.usesCodePointCmp === true,
    usesIsoDurationParse: state.usesIsoDurationParse === true,
    usesMapDupCheck: state.usesMapDupCheck === true,
  });
  appendRuntimeHelpers(lines, state, depthHelpers);
  lines.push(...typeLines);
  if (typeLines.length > 0) lines.push('');
  lines.push(...declLines);
  return lines.join('\n').trimEnd() + '\n';
}

/** Built-in Canon emitter producing Zod 4 wire schemas and domain codecs (`ts-zod`). */
export const tsZodEmitter: CanonEmitter = {
  id: 'ts-zod',
  aliases: ['zod', 'ts-zod4'],
  description: 'Zod 4 wire schemas and domain codecs',
  emitProgram(program: ProgramEnv, options?: Readonly<Record<string, unknown>>): readonly EmittedFile[] {
    const cfg = resolveZodCfg(options);
    const suffix = cfg?.file_suffix ?? DEFAULT_TS_ZOD_FILE_SUFFIX;
    const defaultOut = cfg?.out_dir ?? (typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '');
    const areas = cfg?.pub_only === true ? program.areaOrder.filter(a => collectAreaPubSurface(a).pubTypes.size > 0) : program.areaOrder;
    return areas.map(area => {
      const dir = cfg?.areas?.[area.areaName] ?? defaultOut;
      const file = `${area.areaName}${suffix}`;
      return {
        path: dir.length > 0 ? `${dir}/${file}` : file,
        content: generateTsZodCode({ area, program, ...(options !== undefined ? { options } : {}) }),
      };
    });
  },
};
