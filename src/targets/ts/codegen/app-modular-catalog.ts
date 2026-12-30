import { disambiguateAppContractTypeNames } from '../../../core/app-codec.ts';
import type { EnumCompanionNames } from './enum-companion-names.ts';
import {
  DEFAULT_TS_APP_FILE_SUFFIX,
  resolveTsAppRuntimeDir,
  toCamelFunctionName,
  type TsFamilyCodegenConfig,
} from '../../../core/config-codegen.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { lowerProgram } from '../../../core/ir/lower.ts';
import { stripGhostIr } from '../../../core/ir/strip-ghost.ts';
import { callableKey } from '../../../core/ir/name-tables.ts';
import { resolveAreaAppCodec } from './app-codec.ts';
import { pascalAreaName } from './app-contracts.ts';
import { withEnumCompanionReservations } from './app-enum-companions.ts';
import { isMappedExternalType, isPrivateOfMappedExternalArea, type ExternalDepExportTable } from './dep-external.ts';
import { isLocallyEmittedModularType, type AreaModularEntry } from './app-modular-imports.ts';
import { collectAreaPubSurface } from './app-modular-pub.ts';
import { APP_CONTRACT_RESERVED_NAMES } from './app-rewrite.ts';
import { analyzeRowLevelAction } from './app-row-analysis.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './app-shared-runtime.ts';
import type { CompileContext } from './context.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './names.ts';
import { buildTypeDeclItems, collectLocalHandles } from './types-state.ts';

export function buildReservedPublicNamesWithCompanions(
  areaName: string,
  tables: ReturnType<typeof buildNameTables>,
): { readonly reserved: Set<string>; readonly companions: Map<string, EnumCompanionNames> } {
  const areaPascal = pascalAreaName(areaName);
  const base = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    ...SHARED_RUNTIME_TYPES,
    ...SHARED_RUNTIME_VALUES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
    'decodeActionInput',
    'decodeQueryInput',
    `dispatch${areaPascal}Action`,
    `createInitial${areaPascal}State`,
    `canRun${areaPascal}Action`,
    `step${areaPascal}Action`,
    `run${areaPascal}Query`,
    `check${areaPascal}Invariants`,
    ...tables.orderedTypes.map(td => td.tsName),
    ...tables.orderedTypes.filter(td => td.areaName === areaName).flatMap(td => [`decode${td.tsName}`, `assert${td.tsName}`]),
  ]);
  return withEnumCompanionReservations(base, tables.orderedTypes);
}

export function buildReservedPublicNames(areaName: string, tables: ReturnType<typeof buildNameTables>): Set<string> {
  return buildReservedPublicNamesWithCompanions(areaName, tables).reserved;
}

export function buildCatalogEntry(
  area: AreaEnv,
  program: ProgramEnv,
  manifestCodec: CodecOptions | undefined,
  tsAppCfg: TsFamilyCodegenConfig | undefined,
  hasRulesSplit: boolean,
  fallbackOutDir = '',
  externalDepExports?: ExternalDepExportTable,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): AreaModularEntry {
  const areaPascal = pascalAreaName(area.areaName);
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(area.areaName)!;
  const tables = buildNameTables(area, program, irArea);
  const reserved = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    ...SHARED_RUNTIME_TYPES,
    ...SHARED_RUNTIME_VALUES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
  ]);
  const wireRes = disambiguateAppContractTypeNames(tables.orderedTypes, reserved);
  const wireTsNameByKey = new Map(wireRes.nameByKey);
  const oracleTsNameByKey = new Map<string, string>();
  for (const [k, v] of tables.tsNameByKey) oracleTsNameByKey.set(k, `_O_${v}`);

  for (const depName of area.transitiveReadsAreas) {
    const dep = program.areas.get(depName);
    if (dep === undefined) continue;
    for (const [tName] of dep.types) {
      const k = typeKey(depName, tName);
      if (!oracleTsNameByKey.has(k)) oracleTsNameByKey.set(k, `_O_${sanitizeIdent(depName)}__${sanitizeIdent(tName)}`);
      if (!wireTsNameByKey.has(k)) wireTsNameByKey.set(k, `${sanitizeIdent(depName)}__${sanitizeIdent(tName)}`);
    }
  }

  const baseShape = {
    area,
    program,
    ctxVar: 'ctx',
    vars: new Map<string, string>(),
    varTypes: new Map(),
    temporalSlots: new Map(),
    ruleFnByKey: tables.ruleFnByKey,
    isReaderByKey: tables.isReaderByKey,
    tmpCounter: { value: 0 },
    decimalRuntime: tsAppCfg?.decimal_runtime ?? 'builtin',
    stripGhost: true,
  };
  const meta = resolveAreaAppCodec(area, manifestCodec, targetFlavor, program, tsAppCfg);
  const wireCtx: CompileContext = { ...baseShape, tsNameByKey: wireTsNameByKey };
  const oracleCtx: CompileContext = { ...baseShape, tsNameByKey: oracleTsNameByKey, externCodecMeta: meta };
  const { localAtoms, localEntities } = collectLocalHandles(oracleCtx);

  const isStateful =
    irArea.stateFields.length > 0 ||
    localEntities.length > 0 ||
    localAtoms.length > 0 ||
    irArea.actions.length > 0 ||
    irArea.queries.length > 0 ||
    irArea.invariants.length > 0 ||
    area.transitiveReadsAreas.size > 0;

  const hasPureLocalRule = tables.rulesToEmit.some(r => {
    const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    return !isReader && r.irRule.area === area.areaName && r.exportedName !== null;
  });

  const rowActions = irArea.actions
    .map(action => ({ action, analysis: analyzeRowLevelAction(action, area, program) }))
    .filter(ra => ra.analysis.eligible);

  const isLocalOrExtHelper = (td: (typeof wireRes.orderedTypes)[number]): boolean =>
    isLocallyEmittedModularType(td, area.areaName, program, tsAppCfg?.imports) ||
    isMappedExternalType(td, externalDepExports) ||
    isPrivateOfMappedExternalArea(td, program, tsAppCfg?.imports, externalDepExports);
  const ownedOracleOrdered = wireRes.orderedTypes
    .filter(isLocalOrExtHelper)
    .map(td => ({ ...td, exported: true, tsName: oracleTsNameByKey.get(typeKey(td.areaName, td.origName)) ?? `_O_${td.tsName}` }));
  const { companions } = buildReservedPublicNamesWithCompanions(area.areaName, { ...tables, orderedTypes: wireRes.orderedTypes });
  const ownedTypeExports = new Map<string, boolean>();
  for (const td of wireRes.orderedTypes) {
    const isExtMapped = isMappedExternalType(td, externalDepExports);
    const isExtPrivate = isPrivateOfMappedExternalArea(td, program, tsAppCfg?.imports, externalDepExports);
    if (!isLocallyEmittedModularType(td, area.areaName, program, tsAppCfg?.imports) && !isExtMapped && !isExtPrivate) continue;
    if (!isExtMapped && !isExtPrivate) {
      ownedTypeExports.set(td.tsName, true);
      const comp = companions.get(typeKey(td.areaName, td.origName));
      if (comp !== undefined) {
        ownedTypeExports.set(comp.members, false);
        if (comp.ordinal !== undefined) ownedTypeExports.set(comp.ordinal, false);
        if (comp.bottom !== undefined) ownedTypeExports.set(comp.bottom, false);
        if (comp.top !== undefined) ownedTypeExports.set(comp.top, false);
        if (comp.join !== undefined) ownedTypeExports.set(comp.join, false);
        if (comp.meet !== undefined) ownedTypeExports.set(comp.meet, false);
        if (comp.leq !== undefined) ownedTypeExports.set(comp.leq, false);
      }
    }
    if (td.areaName === area.areaName) {
      ownedTypeExports.set(`decode${td.tsName}`, false);
      ownedTypeExports.set(`assert${td.tsName}`, false);
    }
    ownedTypeExports.set(`_dec_${td.tsName}`, false);
    ownedTypeExports.set(`_toI_${td.tsName}`, false);
    ownedTypeExports.set(`_fromI_${td.tsName}`, false);
  }
  for (const v of irArea.views ?? []) {
    const vName = sanitizeIdent(v.name);
    ownedTypeExports.set(vName, true);
    ownedTypeExports.set(`_O_${vName}`, true);
    ownedTypeExports.set(`encode_${vName}_wire`, false);
    ownedTypeExports.set(`fn_project_${vName}`, false);
    ownedTypeExports.set(`project_${vName}`, false);
    const camelProj = toCamelFunctionName(`project_${vName}`);
    if (camelProj !== `project_${vName}`) ownedTypeExports.set(camelProj, false);
  }
  for (const item of buildTypeDeclItems(ownedOracleOrdered, oracleCtx)) {
    const first = item.lines[0] ?? '';
    const isType = first.startsWith('export type ') || first.startsWith('export interface ');
    ownedTypeExports.set(item.name, isType);
  }

  const outDir = tsAppCfg?.areas?.[area.areaName] ?? tsAppCfg?.out_dir ?? fallbackOutDir;
  const runtimeDir = resolveTsAppRuntimeDir(outDir, tsAppCfg?.runtime_roots ?? []);
  const fileSuffix = tsAppCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
  const pubSurface = collectAreaPubSurface(area);

  return {
    areaName: area.areaName,
    area,
    program,
    irArea,
    tables: { ...tables, orderedTypes: wireRes.orderedTypes },
    wireCtx,
    oracleCtx,
    wireTsNameByKey,
    oracleTsNameByKey,
    localAtoms,
    localEntities,
    meta,
    outDir,
    runtimeDir,
    fileSuffix,
    isStateful,
    hasTypesFile: true,
    hasRulesFile: hasRulesSplit && hasPureLocalRule,
    hasTransitionsFile: rowActions.length > 0,
    hasMachineFile: isStateful,
    rowActions,
    ownedTypeExports,
    pubSurface,
    filtered: false,
    allowedContractActions: irArea.actions,
    allowedContractQueries: irArea.queries,
    exportedRuleFnNames: new Set<string>(),
    enumCompanionNames: companions,
    ...(tsAppCfg?.imports !== undefined ? { importsCfg: tsAppCfg.imports } : {}),
    ...(externalDepExports !== undefined ? { externalDepExports } : {}),
  };
}
