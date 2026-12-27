/**
 * One-way external `[dependencies]` link-mode helpers for TypeScript codegen.
 *
 * Delegates link-mode selection to Core's `resolveDepCodegenLinkMode`:
 * - `dep_link_local_area`: normal local workspace area
 * - `dep_link_external_import`: external dependency mapped in `[codegen.ts.imports]`
 * - `dep_link_inline_standalone`: unmapped external dependency inlined locally
 */

import { disambiguateAppContractTypeNames, pascalAreaName } from '../../../core/app-codec.ts';
import { resolveDepCodegenLinkMode } from '../../../core/canon_core.rules.canon.ts';
import type { DepCodegenLinkMode } from '../../../core/canon_core.types.canon.ts';
import { toCamelFunctionName, type TsFamilyCodegenConfig } from '../../../core/config-codegen.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../../core/env.ts';
import { lowerProgram } from '../../../core/ir/lower.ts';
import { callableKey, type OrderedTypeEntry, type RuleToEmit } from '../../../core/ir/name-tables.ts';
import { stripGhostIr } from '../../../core/ir/strip-ghost.ts';
import { codecForType, type AppCodecMeta } from './app-codec.ts';
import { type NamedHelperBlock } from './app-contracts.ts';
import { withEnumCompanionReservations } from './app-enum-companions.ts';
import { collectAreaPubSurface } from './app-modular-pub.ts';
import { APP_CONTRACT_RESERVED_NAMES, allocateUniqueTsParamIdents } from './app-rewrite.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './app-shared-runtime.ts';
import type { CompileContext } from './context.ts';
import type { EnumCompanionNames } from './enum-companion-names.ts';
import { buildNameTables, resolveTypeNameTS, typeKey } from './names.ts';
import { compileCodecConvertExpr } from './app-codec.ts';

/** Returns `true` when `importsCfg` defines a non-empty own-property alias for `areaName`. */
export function hasImportMappingForArea(importsCfg: Readonly<Record<string, string>> | undefined, areaName: string): boolean {
  return importsCfg !== undefined && Object.hasOwn(importsCfg, areaName) && importsCfg[areaName]!.length > 0;
}

/** Resolves the Core `DepCodegenLinkMode` for `area` under `importsCfg`. */
export function getDepLinkMode(area: AreaEnv | undefined, importsCfg: Readonly<Record<string, string>> | undefined): DepCodegenLinkMode {
  return resolveDepCodegenLinkMode(area?.origin ?? 'area_local', area !== undefined && hasImportMappingForArea(importsCfg, area.areaName));
}

/** Returns `true` when `areaName` is an external dependency mapped in `importsCfg`. */
export function isExternalImportArea(
  program: ProgramEnv,
  areaName: string,
  importsCfg: Readonly<Record<string, string>> | undefined,
): boolean {
  const area = program.areas.get(areaName);
  return area !== undefined && getDepLinkMode(area, importsCfg) === 'dep_link_external_import';
}

/** Returns `true` when `areaName` is an unmapped external dependency that must be inlined locally. */
export function isExternalInlineArea(
  program: ProgramEnv,
  areaName: string,
  importsCfg: Readonly<Record<string, string>> | undefined,
): boolean {
  const area = program.areas.get(areaName);
  return area !== undefined && getDepLinkMode(area, importsCfg) === 'dep_link_inline_standalone';
}

export interface ExternalDepTypeExport {
  readonly areaName: string;
  readonly depFile: string;
  readonly wireTsName: string;
  readonly decodeFnName: string;
  readonly companions?: EnumCompanionNames;
}

export interface ExternalDepRuleExport {
  readonly areaName: string;
  readonly depFile: string;
  readonly exportedRuleName: string;
}

export interface ExternalDepExportTable {
  readonly types: ReadonlyMap<string, ExternalDepTypeExport>;
  readonly rules: ReadonlyMap<string, ExternalDepRuleExport>;
}

function populateDepAreaExports(
  depArea: AreaEnv,
  program: ProgramEnv,
  strippedIr: ReturnType<typeof lowerProgram>,
  fileSuffix: string,
  fnCase: 'snake' | 'camel',
  pubOnly: boolean,
  typesOut: Map<string, ExternalDepTypeExport>,
  rulesOut?: Map<string, ExternalDepRuleExport>,
): void {
  const irArea = strippedIr.areas.get(depArea.areaName);
  if (irArea === undefined) return;
  const pub = collectAreaPubSurface(depArea);
  const tables = buildNameTables(depArea, program, irArea);
  const areaPascal = pascalAreaName(depArea.areaName);
  const baseReserved = new Set<string>([
    ...APP_CONTRACT_RESERVED_NAMES,
    ...SHARED_RUNTIME_TYPES,
    ...SHARED_RUNTIME_VALUES,
    `${areaPascal}State`,
    `${areaPascal}Handlers`,
    `${areaPascal}StepOutcome`,
  ]);
  const wireRes = disambiguateAppContractTypeNames(tables.orderedTypes, baseReserved);
  const depTypeReserved = new Set<string>([
    ...baseReserved,
    'decodeActionInput',
    'decodeQueryInput',
    `dispatch${areaPascal}Action`,
    `createInitial${areaPascal}State`,
    `canRun${areaPascal}Action`,
    `step${areaPascal}Action`,
    `run${areaPascal}Query`,
    `check${areaPascal}Invariants`,
    ...wireRes.orderedTypes.map(td => td.tsName),
    ...wireRes.orderedTypes.filter(td => td.areaName === depArea.areaName).flatMap(td => [`decode${td.tsName}`, `assert${td.tsName}`]),
  ]);
  const { reserved: usedRuleNames, companions } = withEnumCompanionReservations(depTypeReserved, wireRes.orderedTypes);
  const typesFile = `${depArea.areaName}.types${fileSuffix}`;
  const rulesFile = `${depArea.areaName}.rules${fileSuffix}`;

  for (const td of wireRes.orderedTypes) {
    if (td.areaName !== depArea.areaName) continue;
    if ((pub.areaHasPub || pubOnly) && !pub.pubTypes.has(td.origName)) continue;
    const k = typeKey(td.areaName, td.origName);
    const comp = companions.get(k);
    typesOut.set(k, {
      areaName: depArea.areaName,
      depFile: typesFile,
      wireTsName: td.tsName,
      decodeFnName: `decode${td.tsName}`,
      ...(comp !== undefined ? { companions: comp } : {}),
    });
  }

  if (rulesOut === undefined) return;
  const pubRuleNames = assignExportedRuleNames(
    tables,
    depArea.areaName,
    usedRuleNames,
    fnCase,
    ruleName => !((pub.areaHasPub || pubOnly) && !pub.pubRules.has(ruleName)),
  );
  for (const [ruleName, pubName] of pubRuleNames) {
    rulesOut.set(callableKey(depArea.areaName, ruleName), {
      areaName: depArea.areaName,
      depFile: rulesFile,
      exportedRuleName: pubName,
    });
  }
}

/** Assigns collision-free exported TypeScript names for pure rules in `areaName`. */
export function assignExportedRuleNames(
  tables: ReturnType<typeof buildNameTables>,
  areaName: string,
  usedRuleNames: Set<string>,
  fnCase: 'snake' | 'camel',
  shouldInclude: (ruleName: string) => boolean,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of tables.rulesToEmit) {
    const isReader = tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader || r.irRule.area !== areaName || r.exportedName === null) continue;
    if (!shouldInclude(r.irRule.name)) continue;
    let pubName = fnCase === 'camel' ? toCamelFunctionName(r.exportedName) : r.exportedName;
    if (usedRuleNames.has(pubName)) {
      pubName = `${pubName}_rule`;
      while (usedRuleNames.has(pubName)) pubName += '_';
    }
    usedRuleNames.add(pubName);
    out.set(r.irRule.name, pubName);
  }
  return out;
}

/** Builds a lookup table of public type exports for all external dependency areas (mapped or unmapped). */
export function buildAllExternalDepTypeExports(
  program: ProgramEnv,
  fileSuffix: string,
  pubOnly = false,
): ReadonlyMap<string, ExternalDepTypeExport> {
  const types = new Map<string, ExternalDepTypeExport>();
  const extDeps = program.areaOrder.filter(a => isExternalArea(a));
  if (extDeps.length === 0) return types;
  const strippedIr = stripGhostIr(lowerProgram(program));
  for (const depArea of extDeps) {
    populateDepAreaExports(depArea, program, strippedIr, fileSuffix, 'snake', pubOnly, types);
  }
  return types;
}

/** Builds a lookup table of the public exports emitted by mapped external dependency areas. */
export function buildExternalDepExportTable(
  program: ProgramEnv,
  importsCfg: Readonly<Record<string, string>> | undefined,
  fileSuffix: string,
  fnCase: 'snake' | 'camel',
): ExternalDepExportTable {
  const types = new Map<string, ExternalDepTypeExport>();
  const rules = new Map<string, ExternalDepRuleExport>();
  if (importsCfg === undefined) return { types, rules };

  const mappedDeps = [...program.areas.values()].filter(
    a => isExternalArea(a) && getDepLinkMode(a, importsCfg) === 'dep_link_external_import',
  );
  if (mappedDeps.length === 0) return { types, rules };

  const strippedIr = stripGhostIr(lowerProgram(program));
  for (const depArea of mappedDeps) {
    populateDepAreaExports(depArea, program, strippedIr, fileSuffix, fnCase, false, types, rules);
  }
  return { types, rules };
}

/** Returns `true` when `td` is a wire type exported by a mapped external dependency area. */
export function isMappedExternalType(
  td: Pick<OrderedTypeEntry, 'areaName' | 'origName'>,
  extExports: ExternalDepExportTable | undefined,
): boolean {
  return extExports !== undefined && extExports.types.has(typeKey(td.areaName, td.origName));
}

/** Returns `true` when `td` is a private helper type nested inside a mapped external dependency area. */
export function isPrivateOfMappedExternalArea(
  td: Pick<OrderedTypeEntry, 'areaName' | 'origName'>,
  program: ProgramEnv,
  importsCfg: Readonly<Record<string, string>> | undefined,
  extExports: ExternalDepExportTable | undefined,
): boolean {
  return isExternalImportArea(program, td.areaName, importsCfg) && !isMappedExternalType(td, extExports);
}

/** Emits a local `fn_<dep>__<rule>` shim delegating to an imported public rule honoring `function_case`. */
export function emitExternalDepRuleShim(
  r: RuleToEmit,
  extRuleAlias: string,
  wireCtx: CompileContext,
  oracleCtx: CompileContext,
  meta: AppCodecMeta,
  tsAppCfg?: TsFamilyCodegenConfig,
): NamedHelperBlock {
  void tsAppCfg;
  const depCodec = meta.byAreaName?.get(r.irRule.area) ?? meta.areaCodec;
  const paramNames = allocateUniqueTsParamIdents(
    r.irRule.params.map(p => p.name),
    new Set(['_fromSafeNum', '_toSafeNum', extRuleAlias, r.fnName]),
  );
  const params = r.irRule.params.map((p, i) => `${paramNames[i]}: ${resolveTypeNameTS(p.type, oracleCtx)}`);
  const args = r.irRule.params.map((p, i) =>
    compileCodecConvertExpr(paramNames[i]!, p.type, wireCtx, meta, codecForType(p.type, meta, depCodec), 'from', oracleCtx),
  );
  const call = `${extRuleAlias}(${args.join(', ')})`;
  const retOracle = resolveTypeNameTS(r.irRule.returnType, oracleCtx);
  if (retOracle === 'undefined') {
    return {
      name: r.fnName,
      lines: [`function ${r.fnName}(${params.join(', ')}): void { ${call}; }`],
    };
  }
  const retOpts = codecForType(r.irRule.returnType, meta, depCodec);
  const retExpr = compileCodecConvertExpr(call, r.irRule.returnType, wireCtx, meta, retOpts, 'to', oracleCtx);
  return {
    name: r.fnName,
    lines: [`function ${r.fnName}(${params.join(', ')}): ${retOracle} { return ${retExpr}; }`],
  };
}
