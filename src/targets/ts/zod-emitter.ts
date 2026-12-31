import { codecForType, codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers } from '../../core/app-codec.ts';
import { DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX, type TsZodCodecsMode } from '../../core/config-codegen-family.ts';
import type { TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import { resolveWireMemberName, type CodecOptions } from '../../core/config-codec.ts';
import type { EmitContext, EmittedFile } from '../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { lowerProgram } from '../../core/ir/lower.ts';
import { stripGhostIr } from '../../core/ir/strip-ghost.ts';
import type { IrProgram } from '../../core/ir/types.ts';
import { unwrapType } from '../../core/types.ts';
import { collectAreaPubSurface, resolveTsAppExportFilter } from './codegen/app-modular-pub.ts';
import { buildNameTables, typeKey } from './codegen/names.ts';
import { emitCodecConvertExpr, emitTypeDepthHelper, wireDiffersFromDomain } from './codegen/zod-codec.ts';
import { buildBytesHelperBlocks } from './codegen/bytes-runtime.ts';
import { TS_IS_HTTPS_URL_LINES } from './codegen/string-formats.ts';
import { emitTsViewZodSchemaLines } from './codegen/const-view-emit.ts';
import { buildJsonSchemaIdMetaExpr, buildWhereJsonSchemaMetaExpr } from './codegen/zod-json-schema-meta.ts';
import {
  appendFilteredZodV09Helpers,
  buildZodImportLines,
  buildZodPeerCatalog,
  resolveZodExternalOwners,
  type ZodPeerCatalog,
} from './codegen/zod-modular.ts';
import { lowerWhereToZodChains, tryExtractScalarLiteralZod } from './codegen/zod-refinements.ts';
import {
  assertZodWireSchemaPure,
  buildZodMemberConstNames,
  collectDirectTypeDeps,
  emitZodTypeExpr,
  emitZodTypeTS,
  toposortZodTypes,
  type ZodEmitState,
} from './codegen/zod-types.ts';
import type { TsZodDecimalRuntime } from './codegen/zod-v09.ts';

export const DEFAULT_TS_ZOD_FILE_SUFFIX = '.zod.canon.ts';
export { DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX };

export interface TsZodCodegenOptions {
  readonly out_dir?: string;
  readonly exports?: 'auto' | 'pub_only';
  readonly file_suffix?: string;
  readonly zod_codecs?: TsZodCodecsMode;
  readonly zod_codec_file_suffix?: string;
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

function resolveZodCfg(options?: Readonly<Record<string, unknown>>): TsZodCodegenOptions | undefined {
  return options?.codegen as TsZodCodegenOptions | undefined;
}

function resolveCodecsMode(cfg?: TsZodCodegenOptions): TsZodCodecsMode {
  return cfg?.wire_only === true ? 'none' : (cfg?.zod_codecs ?? 'inline');
}

function appendRuntimeHelpers(lines: string[], state: ZodEmitState, depthHelpers: readonly string[], bodyText: string): void {
  if (state.usesUniqueItems) {
    lines.push(
      'function _canonKey(v: unknown): string {',
      '  if (typeof v === "bigint") return `b:${v.toString()}`;',
      '  if (v instanceof Uint8Array) { let h = ""; for (let i = 0; i < v.byteLength; i++) h += (v[i] ?? 0).toString(16).padStart(2, "0"); return `bytes:${h}`; }',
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
  if (state.usesHttpsUrl) {
    lines.push(...TS_IS_HTTPS_URL_LINES, '');
  }
  if (state.usesBytesCodec) {
    const candidates = buildBytesHelperBlocks().filter(
      blk =>
        blk.name === 'cmpBytes' ||
        blk.name === 'bytesToHex' ||
        blk.name === 'bytesHex' ||
        blk.name === 'encodeBytesWire' ||
        blk.name === 'decodeBytesWire',
    );
    const needed = new Set<string>();
    let scanText = `${bodyText}\n${depthHelpers.join('\n')}`;
    let changed = true;
    while (changed) {
      changed = false;
      for (const blk of candidates) {
        if (needed.has(blk.name)) continue;
        if (new RegExp(`\\b${blk.name}\\b`).test(scanText)) {
          needed.add(blk.name);
          scanText += `\n${blk.lines.join('\n')}`;
          changed = true;
        }
      }
    }
    for (const blk of candidates) {
      if (!needed.has(blk.name)) continue;
      lines.push(...blk.lines.map(l => l.replace(/^export function /, 'function ')), '');
    }
  }
  if (depthHelpers.length > 0) lines.push(...depthHelpers, '');
}

function makeFreshState(
  base: Pick<
    ZodEmitState,
    | 'tsNameByKey'
    | 'membersByKey'
    | 'recursiveKeys'
    | 'domainKeys'
    | 'availableSchemaKeys'
    | 'meta'
    | 'decimalRuntime'
    | 'enumMemberMap'
    | 'jsonSchemaIds'
    | 'oneOf'
  >,
): ZodEmitState {
  return { ...base, usesUniqueItems: false, usesIanaTz: false, usesMaxDepth: false };
}

function assembleModule(
  header: string,
  state: ZodEmitState,
  depthHelpers: readonly string[],
  typeLines: readonly string[],
  declLines: readonly string[],
  importParams: Omit<Parameters<typeof buildZodImportLines>[0], 'bodyText' | 'usesDecimalMetior'>,
): string {
  const bodyLines: string[] = [];
  if (typeLines.length > 0) bodyLines.push(...typeLines, '');
  bodyLines.push(...declLines);
  const bodyText = bodyLines.join('\n');

  const lines: string[] = [
    header,
    ...buildZodImportLines({ ...importParams, bodyText, usesDecimalMetior: state.usesDecimalMetior === true }),
  ];
  appendFilteredZodV09Helpers(
    lines,
    {
      usesDecimalBuiltin: state.usesDecimalBuiltin === true,
      usesDecimalMetior: state.usesDecimalMetior === true,
      usesDecimalCmpStr: state.usesDecimalCmpStr === true,
      usesDecimalNumConv: state.usesDecimalNumConv === true,
      usesCodePointCmp: state.usesCodePointCmp === true,
      usesIsoDurationParse: state.usesIsoDurationParse === true,
      usesMapDupCheck: state.usesMapDupCheck === true,
    },
    bodyText,
  );
  appendRuntimeHelpers(lines, state, depthHelpers, bodyText);
  lines.push(...bodyLines);
  return lines.join('\n').trimEnd() + '\n';
}

function generateTsZodFiles(
  ctx: EmitContext,
  peerCatalog?: ZodPeerCatalog,
  preLoweredIr?: IrProgram,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): { readonly wireContent: string; readonly codecContent?: string } {
  const { area, program } = ctx;
  const manifestCodec = ctx.options?.codec as CodecOptions | undefined;
  const cfg = resolveZodCfg(ctx.options);
  const codecsMode = resolveCodecsMode(cfg);
  const irArea = (preLoweredIr ?? stripGhostIr(lowerProgram(program))).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea);
  const meta = resolveAreaAppCodec(area, manifestCodec, targetFlavor, program, cfg as TsFamilyCodegenConfig | undefined);
  const { sorted, recursiveKeys } = toposortZodTypes(tables.orderedTypes);
  const { tsNameByKey, externalOwners } = resolveZodExternalOwners(area.areaName, sorted, tables.tsNameByKey, peerCatalog);

  const localSorted = sorted.filter(td => !externalOwners.has(typeKey(td.areaName, td.origName)));
  const membersByKey = buildZodMemberConstNames(localSorted);
  const enumMemberMap = new Map<string, string>();
  for (const td of sorted) {
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
    const eOpts = codecForTypeEntry(td.areaName, td.origName, meta, meta.byAreaName?.get(td.areaName) ?? meta.areaCodec);
    for (const m of u.members) {
      enumMemberMap.set(m, u.intValues !== undefined ? String(u.intValues.get(m)!) : resolveWireMemberName(m, eOpts));
    }
  }
  const domainKeys = new Set<string>();
  for (const td of sorted) {
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    if (wireDiffersFromDomain(td.semType, meta, opts)) domainKeys.add(typeKey(td.areaName, td.origName));
  }

  const pubSurface = collectAreaPubSurface(area);
  const pubOnly = resolveTsAppExportFilter(cfg?.exports, pubSurface.areaHasPub);
  const pubNames = pubSurface.pubTypes;
  const isPrivateOfMappedExt = (td: (typeof localSorted)[number]): boolean => {
    if (td.areaName === area.areaName || peerCatalog === undefined) return false;
    const depArea = program.areas.get(td.areaName);
    return depArea !== undefined && isExternalArea(depArea) && peerCatalog.has(td.areaName);
  };
  const exportedKeys = new Set(
    localSorted
      .filter(td => (pubOnly ? td.areaName === area.areaName && pubNames.has(td.origName) : !isPrivateOfMappedExt(td)))
      .map(td => typeKey(td.areaName, td.origName)),
  );
  const emittedKeys = new Set<string>(exportedKeys);
  if (pubOnly || localSorted.some(isPrivateOfMappedExt)) {
    const byKey = new Map(localSorted.map(td => [typeKey(td.areaName, td.origName), td] as const));
    const queue = [...exportedKeys];
    while (queue.length > 0) {
      const k = queue.shift()!;
      const td = byKey.get(k);
      if (td === undefined) continue;
      for (const dep of collectDirectTypeDeps(td.semType, new Set(), k)) {
        if (externalOwners.has(dep)) continue;
        if (byKey.has(dep) && !emittedKeys.has(dep)) {
          emittedKeys.add(dep);
          queue.push(dep);
        }
      }
    }
  }

  const wireExportedKeys = new Set<string>();
  for (const k of emittedKeys) {
    if (exportedKeys.has(k) || (codecsMode === 'split' && (domainKeys.has(k) || recursiveKeys.has(k)))) wireExportedKeys.add(k);
  }
  const availableSchemaKeys = new Set<string>([...wireExportedKeys, ...externalOwners.keys()]);

  const baseState = {
    tsNameByKey,
    membersByKey,
    recursiveKeys,
    domainKeys,
    availableSchemaKeys,
    meta,
    decimalRuntime: (cfg?.decimal_runtime ?? 'builtin') as TsZodDecimalRuntime,
    enumMemberMap,
    jsonSchemaIds: cfg?.json_schema_ids === true,
    oneOf: cfg?.one_of === true,
  };
  const wireState = makeFreshState(baseState);
  const codecState = codecsMode === 'split' ? makeFreshState(baseState) : wireState;

  const wireDeclLines: string[] = [];
  const wireTypeLines: string[] = [];
  const depthHelpers: string[] = [];
  const codecDeclLines: string[] = [];
  const codecTypeLines: string[] = [];

  for (const td of localSorted) {
    const k = typeKey(td.areaName, td.origName);
    if (!emittedKeys.has(k)) continue;
    if (irArea.views?.some(v => v.name === td.origName && v.area === td.areaName)) continue;
    const tsName = tsNameByKey.get(k) ?? td.tsName;
    const isExp = exportedKeys.has(k);
    const exp = isExp ? 'export ' : '';
    const wireExp = wireExportedKeys.has(k) ? 'export ' : '';
    const opts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
    const u = unwrapType(td.semType);
    const isRec = recursiveKeys.has(k);

    if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
      if (u.intValues !== undefined) {
        const vals = u.members.map(m => u.intValues!.get(m)!);
        wireDeclLines.push(`${exp}const ${membersByKey.get(k)!} = [${vals.join(', ')}] as const;`);
      } else {
        const wireMems = wireEnumMembers(u, opts);
        wireDeclLines.push(`${exp}const ${membersByKey.get(k)!} = [${wireMems.map(m => JSON.stringify(m)).join(', ')}] as const;`);
      }
    }

    let schemaExpr: string;
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      const litSchema = tryExtractScalarLiteralZod(td.aliasWhere, td.semType.base, opts, meta, enumMemberMap);
      if (litSchema !== null) {
        schemaExpr = `${litSchema}${buildWhereJsonSchemaMetaExpr(td.aliasWhere, td.semType.base, opts, meta, enumMemberMap)}`;
      } else {
        const lowered = lowerWhereToZodChains(td.aliasWhere, td.semType.base, opts, meta, tsName, enumMemberMap);
        if (lowered.usesIanaTz) wireState.usesIanaTz = true;
        if (lowered.usesDecimalCmpStr) wireState.usesDecimalCmpStr = true;
        if (lowered.omittedCount > 0)
          wireDeclLines.push(`// Note: ${lowered.omittedCount} unsupported residual refinement clause(s) omitted for ${tsName}.`);
        schemaExpr = `${emitZodTypeExpr(td.semType.base, wireState, opts, false)}${lowered.chains.join('')}${buildWhereJsonSchemaMetaExpr(td.aliasWhere, td.semType.base, opts, meta, enumMemberMap)}`;
      }
    } else {
      schemaExpr = emitZodTypeExpr(td.semType, wireState, opts, !td.isAlias);
    }

    if ((u.kind === 'union' || u.kind === 'record') && u.isRec === true && u.maxDepth !== undefined) {
      depthHelpers.push(...emitTypeDepthHelper(tsName, k, u, opts, meta));
      schemaExpr += `.check((ctx) => { if (_depth_${tsName}(ctx.value) > ${u.maxDepth}) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Exceeds maximum recursion depth ${u.maxDepth}`)}, input: ctx.value }); })`;
    }

    assertZodWireSchemaPure(schemaExpr, `${tsName}WireSchema`);

    const idMeta = buildJsonSchemaIdMetaExpr(wireState.jsonSchemaIds === true, td.origName);
    wireDeclLines.push(`/** Wire-shape Zod schema for ${td.origName} — validates JSON/wire inputs before passing to pure app rules. */`);
    if (isRec) {
      wireTypeLines.push(
        `${pubOnly || codecsMode === 'split' ? 'export ' : exp}type ${tsName}Wire = ${emitZodTypeTS(td.semType, wireState, opts, 'wire', true)};`,
      );
      wireDeclLines.push(
        `${wireExp}const ${tsName}WireSchema: z.ZodType<${tsName}Wire> = /* @__PURE__ */ (() => z.lazy(() => ${schemaExpr})${idMeta})();`,
      );
    } else {
      wireDeclLines.push(`${wireExp}const ${tsName}WireSchema = /* @__PURE__ */ (() => ${schemaExpr}${idMeta})();`);
    }

    if (codecsMode !== 'none') {
      const targetDecls = codecsMode === 'split' ? codecDeclLines : wireDeclLines;
      const targetTypes = codecsMode === 'split' ? codecTypeLines : wireTypeLines;
      if (domainKeys.has(k)) {
        const dTypeName = `${tsName}Domain`;
        const wTypeRef = isRec ? `${tsName}Wire` : `z.infer<typeof ${tsName}WireSchema>`;
        targetTypes.push(`${pubOnly ? 'export ' : exp}type ${dTypeName} = ${emitZodTypeTS(td.semType, codecState, opts, 'domain', true)};`);
        const decExpr = emitCodecConvertExpr('_w', td.semType, codecState, opts, 'decode', true);
        const encExpr = emitCodecConvertExpr('_d', td.semType, codecState, opts, 'encode', true);
        targetDecls.push(
          `/** Wire <-> domain Zod codec for ${td.origName} — decodes wire inputs into domain shapes for store/domain functions. */`,
        );
        targetDecls.push(
          `${exp}const ${tsName}Codec = /* @__PURE__ */ (() => z.codec(${tsName}WireSchema, z.custom<${dTypeName}>(), { decode: (_w: ${wTypeRef}): ${dTypeName} => ${decExpr} as ${dTypeName}, encode: (_d: ${dTypeName}): ${wTypeRef} => ${encExpr} as ${wTypeRef} }))();`,
        );
        if (codecsMode === 'split') targetDecls.push('');
      } else if (isExp) {
        targetDecls.push(`${exp}const ${tsName}Schema = ${tsName}WireSchema;`);
        if (codecsMode === 'split') targetDecls.push('');
      }
    }
    wireDeclLines.push('');
  }

  const viewSchemaLines = emitTsViewZodSchemaLines(irArea.views, wireState, meta.areaCodec, pubOnly, area, program);
  if (viewSchemaLines.length > 0) wireDeclLines.push(...viewSchemaLines, '');

  const defaultOut = cfg?.out_dir ?? (typeof ctx.options?.defaultOutDir === 'string' ? ctx.options.defaultOutDir : '');
  const currentOutDir = cfg?.areas?.[area.areaName] ?? defaultOut;
  const importsCfg = cfg?.imports ?? {};
  const wireSuffix = cfg?.file_suffix ?? DEFAULT_TS_ZOD_FILE_SUFFIX;

  const wireHeader =
    codecsMode === 'inline'
      ? `// Generated by Canon — ${area.areaName} Zod 4 Wire Schemas & Codecs (do not edit).`
      : `// Generated by Canon — ${area.areaName} Zod 4 Wire Schemas (do not edit).`;
  const wireContent = assembleModule(wireHeader, wireState, depthHelpers, wireTypeLines, wireDeclLines, {
    currentOutDir,
    importsCfg,
    externalOwners,
    fileKind: codecsMode === 'inline' ? 'inline' : 'wire',
  });

  if (codecsMode !== 'split') return { wireContent };
  if (codecDeclLines.length === 0 && codecTypeLines.length === 0) return { wireContent };

  const codecHeader = `// Generated by Canon — ${area.areaName} Zod 4 Domain Codecs (do not edit).`;
  const codecContent = assembleModule(codecHeader, codecState, [], codecTypeLines, codecDeclLines, {
    currentOutDir,
    importsCfg,
    externalOwners,
    ownWireImport: { wireFileName: `${area.areaName}${wireSuffix}`, localKeys: wireExportedKeys, tsNameByKey, recursiveKeys },
    fileKind: 'codec',
  });

  return { wireContent, codecContent };
}

/** Generates a Zod 4 companion module (`*.zod.canon.ts`) for a single Canon area. */
export function generateTsZodCode(ctx: EmitContext): string {
  return generateTsZodFiles(ctx).wireContent;
}

/** Generates Zod 4 wire schemas and domain codecs across a Canon `ProgramEnv`. */
export function generateTsZodProgram(
  program: ProgramEnv,
  options?: Readonly<Record<string, unknown>>,
  irProgram?: IrProgram,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): readonly EmittedFile[] {
  const cfg = resolveZodCfg(options);
  const wireSuffix = cfg?.file_suffix ?? DEFAULT_TS_ZOD_FILE_SUFFIX;
  const codecSuffix = cfg?.zod_codec_file_suffix ?? DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX;
  const codecsMode = resolveCodecsMode(cfg);
  const defaultOut = cfg?.out_dir ?? (typeof options?.defaultOutDir === 'string' ? options.defaultOutDir : '');
  const localAreas = program.areaOrder.filter(a => !isExternalArea(a));
  const areas = localAreas.filter(a => {
    const pub = collectAreaPubSurface(a);
    return !resolveTsAppExportFilter(cfg?.exports, pub.areaHasPub) || pub.pubTypes.size > 0;
  });
  const strippedIr = stripGhostIr(irProgram ?? lowerProgram(program));
  const peerCatalog = buildZodPeerCatalog(program, strippedIr, areas, {
    wireSuffix,
    codecSuffix,
    codecsMode,
    defaultOut,
    pubOnly: cfg?.exports === 'pub_only',
    targetFlavor,
    ...(cfg?.areas !== undefined ? { areaDirs: cfg.areas } : {}),
    ...(cfg?.imports !== undefined ? { importsCfg: cfg.imports } : {}),
    ...(options?.codec !== undefined ? { manifestCodec: options.codec as CodecOptions } : {}),
    ...(cfg !== undefined ? { compatCfg: cfg as TsFamilyCodegenConfig } : {}),
  });

  const files: EmittedFile[] = [];
  for (const area of areas) {
    const dir = (cfg?.areas?.[area.areaName] ?? defaultOut).replace(/\\/g, '/').replace(/\/+$/g, '');
    const wireFile = `${area.areaName}${wireSuffix}`;
    const { wireContent, codecContent } = generateTsZodFiles(
      { area, program, ...(options !== undefined ? { options } : {}) },
      peerCatalog,
      strippedIr,
      targetFlavor,
    );
    files.push({ path: dir.length > 0 ? `${dir}/${wireFile}` : wireFile, content: wireContent });
    if (codecsMode === 'split' && codecContent !== undefined) {
      const codecFile = `${area.areaName}${codecSuffix}`;
      files.push({ path: dir.length > 0 ? `${dir}/${codecFile}` : codecFile, content: codecContent });
    }
  }
  return files;
}
