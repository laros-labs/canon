/**
 * Cross-area catalog, import resolution, and helper filtering for modular Zod 4
 * codegen (`.zod.canon.ts` + optional split `.zod-codec.canon.ts`).
 */

import { codecForType, codecForTypeEntry, resolveAreaAppCodec } from '../../../core/app-codec.ts';
import { resolveDepCodegenLinkMode } from '../../../core/canon_core.rules.canon.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import type { TsFamilyCodegenConfig, TsZodCodecsMode } from '../../../core/config-codegen-family.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../../core/env.ts';
import type { IrProgram } from '../../../core/ir/types.ts';
import type { OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { resolveCrossAreaImport } from './app-modular-imports.ts';
import { collectAreaPubSurface } from './app-modular-pub.ts';
import { hasImportMappingForArea } from './dep-external.ts';
import { buildNameTables, typeKey } from './names.ts';
import { wireDiffersFromDomain } from './zod-codec.ts';
import { toposortZodTypes } from './zod-types.ts';
import { appendZodV09Helpers } from './zod-v09.ts';

export interface ZodPeerEntry {
  readonly areaName: string;
  readonly outDir: string;
  readonly wireFileName: string;
  readonly codecFileName: string;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly exportedKeys: ReadonlySet<string>;
  readonly recursiveKeys: ReadonlySet<string>;
  readonly domainKeys: ReadonlySet<string>;
  readonly isExternal?: boolean;
}

export type ZodPeerCatalog = ReadonlyMap<string, ZodPeerEntry>;

export interface ExternalZodOwner {
  readonly owner: ZodPeerEntry;
  readonly ownerTsName: string;
  readonly localTsName: string;
}

export interface ZodOwnWireImport {
  readonly wireFileName: string;
  readonly localKeys: ReadonlySet<string>;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly recursiveKeys: ReadonlySet<string>;
}

interface ImportSpec {
  readonly ownerName: string;
  readonly localName: string;
  readonly isTypeOnly: boolean;
}

function normalizeDir(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/g, '');
}

/** Builds a cross-area catalog describing each emitted area's exported Zod symbols and file paths. */
export function buildZodPeerCatalog(
  program: ProgramEnv,
  strippedIr: IrProgram,
  areas: readonly AreaEnv[],
  opts: {
    readonly wireSuffix: string;
    readonly codecSuffix: string;
    readonly codecsMode: TsZodCodecsMode;
    readonly defaultOut: string;
    readonly pubOnly: boolean;
    readonly areaDirs?: Readonly<Record<string, string>>;
    readonly importsCfg?: Readonly<Record<string, string>>;
    readonly manifestCodec?: CodecOptions;
    readonly compatCfg?: TsFamilyCodegenConfig;
  },
): ZodPeerCatalog {
  const catalog = new Map<string, ZodPeerEntry>();
  const catalogAreas: AreaEnv[] = [...areas];
  const seen = new Set(areas.map(a => a.areaName));
  for (const area of program.areas.values()) {
    if (seen.has(area.areaName) || !isExternalArea(area)) continue;
    const mode = resolveDepCodegenLinkMode(area.origin ?? 'area_local', hasImportMappingForArea(opts.importsCfg, area.areaName));
    if (mode === 'dep_link_external_import') {
      catalogAreas.push(area);
      seen.add(area.areaName);
    }
  }
  for (const area of catalogAreas) {
    const irArea = strippedIr.areas.get(area.areaName)!;
    const tables = buildNameTables(area, program, irArea);
    const meta = resolveAreaAppCodec(area, opts.manifestCodec, 'typescript', program, opts.compatCfg);
    const { sorted, recursiveKeys } = toposortZodTypes(tables.orderedTypes);
    const pub = collectAreaPubSurface(area);
    const pubNames = pub.pubTypes;
    const isExt = isExternalArea(area);
    const filterByPub = opts.pubOnly || (isExt && pub.areaHasPub);
    const exportedKeys = new Set<string>();
    const domainKeys = new Set<string>();
    for (const td of sorted) {
      const k = typeKey(td.areaName, td.origName);
      if (td.areaName === area.areaName && (!filterByPub || pubNames.has(td.origName))) {
        exportedKeys.add(k);
      }
      const tOpts = td.semType.kind === 'subset' ? codecForType(td.semType, meta) : codecForTypeEntry(td.areaName, td.origName, meta);
      if (wireDiffersFromDomain(td.semType, meta, tOpts)) domainKeys.add(k);
    }
    const wireFileName = `${area.areaName}${opts.wireSuffix}`;
    const codecFileName = opts.codecsMode === 'split' ? `${area.areaName}${opts.codecSuffix}` : wireFileName;
    catalog.set(area.areaName, {
      areaName: area.areaName,
      outDir: normalizeDir(opts.areaDirs?.[area.areaName] ?? opts.defaultOut),
      wireFileName,
      codecFileName,
      tsNameByKey: tables.tsNameByKey,
      exportedKeys,
      recursiveKeys,
      domainKeys,
      ...(isExt ? { isExternal: true } : {}),
    });
  }
  return catalog;
}

/**
 * Resolves externally owned types against `peerCatalog` and assigns clean local names
 * (preferring the owning area's unprefixed name when collision-free).
 */
export function resolveZodExternalOwners(
  areaName: string,
  sorted: readonly OrderedTypeEntry[],
  baseTsNameByKey: ReadonlyMap<string, string>,
  peerCatalog?: ZodPeerCatalog,
): { readonly tsNameByKey: ReadonlyMap<string, string>; readonly externalOwners: ReadonlyMap<string, ExternalZodOwner> } {
  if (peerCatalog === undefined) {
    return { tsNameByKey: baseTsNameByKey, externalOwners: new Map() };
  }
  const tsNameByKey = new Map(baseTsNameByKey);
  const externalOwners = new Map<string, ExternalZodOwner>();
  const usedNames = new Set<string>();

  for (const td of sorted) {
    const k = typeKey(td.areaName, td.origName);
    const owner = td.areaName !== areaName ? peerCatalog.get(td.areaName) : undefined;
    if (owner === undefined || !owner.exportedKeys.has(k)) {
      const n = baseTsNameByKey.get(k);
      if (n !== undefined) usedNames.add(n);
    }
  }

  for (const td of sorted) {
    const k = typeKey(td.areaName, td.origName);
    if (td.areaName === areaName) continue;
    const owner = peerCatalog.get(td.areaName);
    if (owner === undefined || !owner.exportedKeys.has(k)) continue;
    const ownerTsName = owner.tsNameByKey.get(k);
    if (ownerTsName === undefined) continue;
    const localTsName = !usedNames.has(ownerTsName) ? ownerTsName : (baseTsNameByKey.get(k) ?? ownerTsName);
    usedNames.add(localTsName);
    tsNameByKey.set(k, localTsName);
    externalOwners.set(k, { owner, ownerTsName, localTsName });
  }

  return { tsNameByKey, externalOwners };
}

/** Extracts identifiers referenced in emitted TypeScript code (outside comments, strings, and `.prop` accesses). */
export function scanZodUsedIdents(bodyText: string): ReadonlySet<string> {
  const stripped = bodyText.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, ' ');
  const out = new Set<string>();
  const re = /(?<![.\w$])([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (let m = re.exec(stripped); m !== null; m = re.exec(stripped)) {
    out.add(m[1]!);
  }
  return out;
}

/** Emits deterministic `import` / `import type` lines for a Zod wire, inline, or split codec module. */
export function buildZodImportLines(params: {
  readonly currentOutDir: string;
  readonly importsCfg: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly externalOwners: ReadonlyMap<string, ExternalZodOwner>;
  readonly ownWireImport?: ZodOwnWireImport;
  readonly fileKind: 'wire' | 'codec' | 'inline';
  readonly usesDecimalMetior: boolean;
}): string[] {
  const used = scanZodUsedIdents(params.bodyText);
  const lines: string[] = [];

  if (params.fileKind !== 'codec' || used.has('z')) {
    lines.push('import { z } from "zod";');
  }
  if (params.usesDecimalMetior) {
    if (used.has('Dec')) lines.push('import type { Dec } from "@laros/metior/decimal";');
    const valImports = ['toDec', 'formatDec'].filter(s => used.has(s));
    if (valImports.length > 0) lines.push(`import { ${valImports.join(', ')} } from "@laros/metior/decimal";`);
  }

  const byModule = new Map<string, ImportSpec[]>();
  const addImport = (modPath: string, spec: ImportSpec): void => {
    if (!used.has(spec.localName)) return;
    const list = byModule.get(modPath) ?? [];
    list.push(spec);
    byModule.set(modPath, list);
  };

  if (params.ownWireImport !== undefined) {
    const ownPath = `./${params.ownWireImport.wireFileName}`;
    for (const k of params.ownWireImport.localKeys) {
      const n = params.ownWireImport.tsNameByKey.get(k);
      if (n === undefined) continue;
      addImport(ownPath, { ownerName: `${n}WireSchema`, localName: `${n}WireSchema`, isTypeOnly: false });
      if (params.ownWireImport.recursiveKeys.has(k)) {
        addImport(ownPath, { ownerName: `${n}Wire`, localName: `${n}Wire`, isTypeOnly: true });
      }
    }
  }

  const fromDir = normalizeDir(params.currentOutDir);
  for (const [k, ext] of params.externalOwners) {
    const sameRoot = ext.owner.isExternal === true ? false : fromDir === ext.owner.outDir;
    const wirePath = resolveCrossAreaImport(fromDir, ext.owner.outDir, ext.owner.areaName, ext.owner.wireFileName, params.importsCfg, sameRoot);
    addImport(wirePath, { ownerName: `${ext.ownerTsName}WireSchema`, localName: `${ext.localTsName}WireSchema`, isTypeOnly: false });
    if (ext.owner.recursiveKeys.has(k)) {
      addImport(wirePath, { ownerName: `${ext.ownerTsName}Wire`, localName: `${ext.localTsName}Wire`, isTypeOnly: true });
    }
    if (params.fileKind !== 'wire' && ext.owner.domainKeys.has(k)) {
      const codecPath = resolveCrossAreaImport(fromDir, ext.owner.outDir, ext.owner.areaName, ext.owner.codecFileName, params.importsCfg, sameRoot);
      addImport(codecPath, { ownerName: `${ext.ownerTsName}Domain`, localName: `${ext.localTsName}Domain`, isTypeOnly: true });
      addImport(codecPath, { ownerName: `${ext.ownerTsName}Codec`, localName: `${ext.localTsName}Codec`, isTypeOnly: false });
    }
  }

  for (const modPath of [...byModule.keys()].sort()) {
    const dedup = new Map<string, ImportSpec>();
    for (const it of byModule.get(modPath)!) {
      dedup.set(`${it.isTypeOnly ? 'T' : 'V'}:${it.ownerName}:${it.localName}`, it);
    }
    const all = [...dedup.values()].sort((a, b) => a.localName.localeCompare(b.localName));
    const fmt = (b: ImportSpec) => (b.ownerName === b.localName ? b.localName : `${b.ownerName} as ${b.localName}`);
    const typeItems = all.filter(b => b.isTypeOnly);
    const valItems = all.filter(b => !b.isTypeOnly);
    if (typeItems.length > 0) lines.push(`import type { ${typeItems.map(fmt).join(', ')} } from ${JSON.stringify(modPath)};`);
    if (valItems.length > 0) lines.push(`import { ${valItems.map(fmt).join(', ')} } from ${JSON.stringify(modPath)};`);
  }

  lines.push('');
  return lines;
}

function stripUnusedTopLevelFn(rawLines: readonly string[], fnName: string): string[] {
  const out: string[] = [];
  const prefix = `function ${fnName}`;
  let skipping = false;
  for (const line of rawLines) {
    if (!skipping && line.startsWith(prefix)) {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line === '}') skipping = false;
      continue;
    }
    out.push(line);
  }
  return out;
}

/** Appends v0.9 runtime helpers while stripping unused map helper functions for `--noUnusedLocals`. */
export function appendFilteredZodV09Helpers(lines: string[], flags: Parameters<typeof appendZodV09Helpers>[1], bodyText: string): void {
  const used = scanZodUsedIdents(bodyText);
  const needUniqueMap = flags.usesMapDupCheck === true && used.has('_canonUniqueMapKeys');
  const needBuildMap = flags.usesMapDupCheck === true && used.has('_canonBuildMap');
  const raw: string[] = [];
  appendZodV09Helpers(raw, { ...flags, usesMapDupCheck: needUniqueMap || needBuildMap });
  let filtered: readonly string[] = raw;
  if (!needUniqueMap) filtered = stripUnusedTopLevelFn(filtered, '_canonUniqueMapKeys');
  if (!needBuildMap) filtered = stripUnusedTopLevelFn(filtered, '_canonBuildMap');
  lines.push(...filtered);
}
