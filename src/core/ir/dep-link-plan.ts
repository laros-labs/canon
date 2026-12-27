import { disambiguateAppContractTypeNames, pascalAreaName } from '../app-codec.ts';
import { resolveDepCodegenLinkMode } from '../canon_core.rules.canon.ts';
import type { AreaOrigin, DepCodegenLinkMode } from '../canon_core.types.canon.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea, lowerProgram } from './lower.ts';
import type { IrArea } from './types.ts';
import type { OrderedTypeEntry, QueryToEmit, RuleToEmit } from './name-tables.ts';
import { stripGhostIr } from './strip-ghost.ts';

export interface ResolvedAreaDepLink {
  readonly mode: DepCodegenLinkMode;
  readonly rawMapping?: string;
  readonly importPath?: string;
}

/**
 * Resolves the Core `DepCodegenLinkMode` and optional transformed import path
 * for `depAreaName` under a target's `[codegen.<target>.imports]` mapping.
 */
export function resolveAreaDepLink(
  depAreaName: string,
  program: ProgramEnv,
  imports: Readonly<Record<string, string>> | undefined,
  options?: {
    readonly normalizeRaw?: (raw: string) => string;
    readonly resolveExternalPath?: (normalized: string, depAreaName: string) => string;
  },
): ResolvedAreaDepLink {
  const depArea = program.areas.get(depAreaName);
  const origin: AreaOrigin = depArea?.origin ?? 'area_local';
  const raw = imports !== undefined && Object.hasOwn(imports, depAreaName) ? imports[depAreaName] : undefined;
  const trimmed = raw !== undefined ? (options?.normalizeRaw ? options.normalizeRaw(raw) : raw.trim()) : '';
  const hasMapping = trimmed.length > 0;
  const mode = resolveDepCodegenLinkMode(origin, hasMapping);
  if (!hasMapping) return { mode };
  const importPath =
    mode === 'dep_link_external_import' && options?.resolveExternalPath !== undefined
      ? options.resolveExternalPath(trimmed, depAreaName)
      : trimmed;
  return { mode, rawMapping: trimmed, importPath };
}

export interface DepExportNameContext {
  readonly depArea: AreaEnv;
  readonly program: ProgramEnv;
  readonly irArea: IrArea;
  readonly areaPascal: string;
}

/**
 * Computes canonical export names for an external dependency area by lowering
 * and ghost-stripping the program IR, then invoking target-supplied name-table
 * and reserved-set callbacks.
 */
export function computeDepExportNames<TTables, TResult>(
  depArea: AreaEnv,
  program: ProgramEnv,
  buildTables: (ctx: DepExportNameContext) => TTables,
  finalize: (ctx: DepExportNameContext, tables: TTables, disambiguate: typeof disambiguateAppContractTypeNames) => TResult,
): TResult {
  const irArea = stripGhostIr(lowerProgram(program)).areas.get(depArea.areaName) ?? getOrLowerArea(depArea, program);
  const ctx: DepExportNameContext = {
    depArea,
    program,
    irArea,
    areaPascal: pascalAreaName(depArea.areaName),
  };
  const tables = buildTables(ctx);
  return finalize(ctx, tables, disambiguateAppContractTypeNames);
}

export interface MappedDepPlanSets {
  readonly externalTypeKeys: Set<string>;
  readonly externalRuleKeys: Set<string>;
  readonly externalQueryKeys: Set<string>;
}

/**
 * Shared skeleton for collecting mapped external dependency types, rules, and
 * queries in a target codegen pass. Unmapped external areas are skipped from
 * the returned sets so targets continue inlining them standalone.
 */
export function buildMappedDepPlan<TDepExports>(
  localArea: AreaEnv,
  program: ProgramEnv,
  orderedTypes: readonly OrderedTypeEntry[],
  rulesToEmit: readonly RuleToEmit[],
  queriesToEmit: readonly QueryToEmit[],
  imports: Readonly<Record<string, string>> | undefined,
  callbacks: {
    readonly resolveLink: (depAreaName: string) => ResolvedAreaDepLink;
    readonly getDepExports: (depAreaName: string) => TDepExports | undefined;
    readonly onExternalType: (
      td: OrderedTypeEntry,
      link: ResolvedAreaDepLink,
      depExports: TDepExports,
      externalTypeKeys: Set<string>,
    ) => void;
    readonly onExternalRule?: (
      rule: RuleToEmit,
      link: ResolvedAreaDepLink,
      depExports: TDepExports,
      externalRuleKeys: Set<string>,
    ) => void;
    readonly onExternalQuery?: (
      query: QueryToEmit,
      link: ResolvedAreaDepLink,
      depExports: TDepExports,
      externalQueryKeys: Set<string>,
    ) => void;
  },
): MappedDepPlanSets {
  const externalTypeKeys = new Set<string>();
  const externalRuleKeys = new Set<string>();
  const externalQueryKeys = new Set<string>();
  if (imports === undefined) {
    return { externalTypeKeys, externalRuleKeys, externalQueryKeys };
  }

  const resolveExternal = (areaName: string): { link: ResolvedAreaDepLink; depExports: TDepExports } | undefined => {
    if (areaName === localArea.areaName) return undefined;
    const link = callbacks.resolveLink(areaName);
    if (link.mode !== 'dep_link_external_import' || link.importPath === undefined) return undefined;
    const depExports = callbacks.getDepExports(areaName);
    if (depExports === undefined) return undefined;
    return { link, depExports };
  };

  for (const td of orderedTypes) {
    const ext = resolveExternal(td.areaName);
    if (ext === undefined) continue;
    callbacks.onExternalType(td, ext.link, ext.depExports, externalTypeKeys);
  }

  if (callbacks.onExternalRule !== undefined) {
    for (const rule of rulesToEmit) {
      const ext = resolveExternal(rule.irRule.area);
      if (ext === undefined) continue;
      callbacks.onExternalRule(rule, ext.link, ext.depExports, externalRuleKeys);
    }
  }

  if (callbacks.onExternalQuery !== undefined) {
    for (const query of queriesToEmit) {
      const ext = resolveExternal(query.irQuery.area);
      if (ext === undefined) continue;
      callbacks.onExternalQuery(query, ext.link, ext.depExports, externalQueryKeys);
    }
  }

  return { externalTypeKeys, externalRuleKeys, externalQueryKeys };
}
