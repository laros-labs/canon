import { CanonConfigError, type CanonConfig } from '../../core/config.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, resolveTsAppRuntimeDir, type TsFamilyCodegenConfig } from '../../core/config-codegen.ts';
import { isExternalArea, type ProgramEnv } from '../../core/env.ts';
import { typeKey } from '../../core/ir/name-tables.ts';
import { matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';
import { getSpanFile } from '../../core/span-files.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { tsContractVisibility } from './canon_typescript.rules.canon.ts';
import { resolveAreaAppCodec, type AppCodecMeta } from './codegen/app-codec.ts';
import { resolveEnumWireMembers } from './codegen/app-enum-companions.ts';
import { resolveInlineAreaSurface, resolveInlineEmittedAreas } from './codegen/app-inline-surface.ts';
import { resolveCrossAreaImport } from './codegen/app-modular-imports.ts';
import { isModularLocalEmittedType, resolveTsAppCatalog } from './codegen/app-modular.ts';
import { buildAllExternalDepTypeExports, hasImportMappingForArea } from './codegen/dep-external.ts';
import { sanitizeIdent } from './codegen/names.ts';
import {
  buildContractAllowlist,
  buildGeneratedContractIndex,
  membershipKey,
  orderedKey,
  parseContractAllowlistEntry,
  type GeneratedContractEmission,
  type GeneratedContractIndex,
  type GeneratedFiniteContract,
} from './contract-index.ts';

interface ContractAcc {
  readonly typeKey: string;
  readonly area: string;
  readonly semanticName: string;
  generatedName: string;
  readonly kind: 'enum' | 'subset' | 'lattice';
  readonly parentTypeKey?: string;
  readonly members: readonly string[];
  readonly sourceFile: string;
  readonly emissions: GeneratedContractEmission[];
}

function joinDirFile(dir: string, fileName: string): string {
  return dir.length > 0 ? `${dir}/${fileName}` : fileName;
}

/**
 * Builds the shared index of application-facing generated TypeScript enum, subset,
 * and lattice contracts from the checked `program` and `config` without reading generated files.
 */
export function buildTsGeneratedContractIndex(program: ProgramEnv, config: CanonConfig): GeneratedContractIndex {
  const tsCfg = config.codegen.ts;
  const tsAppCfg = tsCfg?.features?.includes('app') ? tsCfg : undefined;
  if (tsAppCfg === undefined) {
    return buildGeneratedContractIndex([]);
  }

  const accMap = new Map<string, ContractAcc>();
  const ensureAcc = (
    td: { readonly areaName: string; readonly origName: string; readonly tsName?: string; readonly semType: SemType },
    members: readonly string[],
    isOwner: boolean,
  ): ContractAcc | undefined => {
    const u = unwrapType(td.semType);
    if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') return undefined;
    const key = typeKey(td.areaName, td.origName);
    const existing = accMap.get(key);
    if (existing !== undefined) {
      if (isOwner && td.tsName !== undefined) existing.generatedName = td.tsName;
      return existing;
    }
    const ownerArea = program.areas.get(td.areaName);
    const declEntry = ownerArea?.types.get(td.origName);
    const sourceFile = declEntry !== undefined ? (getSpanFile(declEntry.span) ?? ownerArea?.file ?? '') : (ownerArea?.file ?? '');
    const parentTypeKey = u.kind === 'subset' ? typeKey(u.parentEnum.area, u.parentEnum.name) : undefined;
    const created: ContractAcc = {
      typeKey: key,
      area: td.areaName,
      semanticName: td.origName,
      generatedName: isOwner && td.tsName !== undefined ? td.tsName : sanitizeIdent(td.origName),
      kind: u.kind,
      ...(parentTypeKey !== undefined ? { parentTypeKey } : {}),
      members,
      sourceFile,
      emissions: [],
    };
    accMap.set(key, created);
    return created;
  };

  const fallbackOutDir = toPosixPath(config.project.gen_dir);
  if (tsAppCfg.runtime !== 'inline') {
    const { catalog, splitSet } = resolveTsAppCatalog(program, config.codec, tsAppCfg, fallbackOutDir);
    if (splitSet.has('types')) {
      for (const entry of catalog.values()) {
        if (!entry.hasTypesFile) continue;
        const fileName = `${entry.areaName}.types${entry.fileSuffix}`;
        const file = joinDirFile(entry.outDir, fileName);
        for (const td of entry.tables.orderedTypes) {
          if (td.isAlias || !isModularLocalEmittedType(td, entry)) continue;
          const u = unwrapType(td.semType);
          if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
          const members = resolveEnumWireMembers(td, entry.meta);
          const isOwner = td.areaName === entry.areaName;
          const acc = ensureAcc(td, members, isOwner);
          if (acc === undefined) continue;
          const companions = entry.enumCompanionNames?.get(typeKey(td.areaName, td.origName));
          acc.emissions.push({
            file,
            typeExport: td.tsName,
            ...(companions !== undefined ? { membersExport: companions.members, companions } : {}),
            isOwner,
            outDir: entry.outDir,
            areaOfFile: entry.areaName,
            fileName,
          });
        }
      }
    }
  } else {
    const defaultDir = tsAppCfg.out_dir ?? fallbackOutDir;
    const suffix = tsAppCfg.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
    for (const area of resolveInlineEmittedAreas(program, tsAppCfg)) {
      const surface = resolveInlineAreaSurface(area, program, config.codec, tsAppCfg);
      const outDir = tsAppCfg.areas?.[area.areaName] ?? defaultDir;
      const fileName = `${area.areaName}.contract${suffix}`;
      const file = joinDirFile(outDir, fileName);
      for (const td of surface.orderedTypes) {
        if (td.isAlias || !surface.shouldEmitType(td)) continue;
        const u = unwrapType(td.semType);
        if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
        const members = resolveEnumWireMembers(td, surface.meta);
        const isOwner = td.areaName === area.areaName;
        const acc = ensureAcc(td, members, isOwner);
        if (acc === undefined) continue;
        const companions = surface.companions.get(typeKey(td.areaName, td.origName));
        acc.emissions.push({
          file,
          typeExport: td.tsName,
          ...(companions !== undefined ? { membersExport: companions.members, companions } : {}),
          isOwner,
          outDir,
          areaOfFile: area.areaName,
          fileName,
        });
      }
    }
  }

  const suffix = tsAppCfg.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
  const extDepTypes = buildAllExternalDepTypeExports(program, suffix, tsAppCfg.exports === 'pub_only');
  const ownerMetaCache = new Map<string, AppCodecMeta>();
  for (const area of program.areaOrder) {
    const isExt = isExternalArea(area);
    for (const td of area.types.values()) {
      if (td.isAlias === true) continue;
      const u = unwrapType(td.semType);
      if (u.kind !== 'enum' && u.kind !== 'subset' && u.kind !== 'lattice') continue;
      const key = typeKey(td.area, td.name);
      if (!isExt && accMap.has(key)) continue;
      let ownerMeta = ownerMetaCache.get(area.areaName);
      if (ownerMeta === undefined) {
        ownerMeta = resolveAreaAppCodec(area, config.codec, 'typescript', program, tsAppCfg);
        ownerMetaCache.set(area.areaName, ownerMeta);
      }
      const members = resolveEnumWireMembers({ areaName: td.area, origName: td.name, semType: td.semType }, ownerMeta);
      const extExp = isExt ? extDepTypes.get(key) : undefined;
      const acc = ensureAcc({ areaName: td.area, origName: td.name, tsName: extExp?.wireTsName, semType: td.semType }, members, true);
      if (isExt && acc !== undefined && extExp !== undefined && !acc.emissions.some(e => e.isOwner)) {
        const alias = hasImportMappingForArea(tsAppCfg.imports, area.areaName)
          ? tsAppCfg.imports![area.areaName]!.replace(/\/+$/, '')
          : '';
        const fileName = tsAppCfg.runtime === 'inline' ? `${area.areaName}.contract${suffix}` : extExp.depFile;
        const outDir = alias.length > 0 ? alias : (tsAppCfg.areas?.[area.areaName] ?? fallbackOutDir);
        acc.emissions.push({
          file: joinDirFile(outDir, fileName),
          typeExport: extExp.wireTsName,
          ...(extExp.companions !== undefined ? { membersExport: extExp.companions.members, companions: extExp.companions } : {}),
          isOwner: true,
          outDir,
          areaOfFile: area.areaName,
          fileName,
        });
      }
    }
  }

  const contracts: GeneratedFiniteContract[] = [];
  for (const acc of accMap.values()) {
    contracts.push({
      typeKey: acc.typeKey,
      area: acc.area,
      semanticName: acc.semanticName,
      generatedName: acc.generatedName,
      kind: acc.kind,
      ...(acc.parentTypeKey !== undefined ? { parentTypeKey: acc.parentTypeKey } : {}),
      members: acc.members,
      membershipKey: membershipKey(acc.members),
      orderedKey: orderedKey(acc.members),
      visibility: tsContractVisibility(acc.emissions.length > 0),
      emissions: acc.emissions,
      sourceFile: acc.sourceFile,
    });
  }
  return buildGeneratedContractIndex(contracts);
}

/** Suggests an import specifier from `importerRel` to `emission`, respecting output roots and `[codegen.ts.imports]`. */
export function suggestContractImport(emission: GeneratedContractEmission, importerRel: string, tsAppCfg: TsFamilyCodegenConfig): string {
  const cleanImporter = toPosixPath(importerRel);
  const slash = cleanImporter.lastIndexOf('/');
  const importerDir = slash >= 0 ? cleanImporter.slice(0, slash) : '';
  const runtimeRoots = tsAppCfg.runtime_roots ?? [];
  const sameRoot =
    importerDir === emission.outDir ||
    (emission.outDir !== '' && matchesFolderPrefix(cleanImporter, emission.outDir)) ||
    (runtimeRoots.length > 0 &&
      resolveTsAppRuntimeDir(importerDir, runtimeRoots) === resolveTsAppRuntimeDir(emission.outDir, runtimeRoots));
  return resolveCrossAreaImport(importerDir, emission.outDir, emission.areaOfFile, emission.fileName, tsAppCfg.imports ?? {}, sameRoot);
}

/** Validates all `[hygiene].contract_allowlist` entries via `ts_contract_allowlist_entry_valid`. */
export function validateTsContractAllowlist(config: CanonConfig): void {
  for (const raw of config.hygiene.contract_allowlist ?? []) {
    const parsed = parseContractAllowlistEntry(raw);
    if ('error' in parsed) {
      throw new CanonConfigError(parsed.error);
    }
  }
}

/** Builds the validated symbol-scoped contract allowlist set from `config`. */
export function buildTsContractAllowlist(config: CanonConfig): ReadonlySet<string> {
  return buildContractAllowlist(config.hygiene.contract_allowlist ?? []);
}
