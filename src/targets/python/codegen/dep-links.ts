/**
 * One-way read-only `[dependencies]` codegen link resolution for Python (`app` and `pydantic`).
 *
 * Uses Core's `resolveDepCodegenLinkMode` decision grid:
 * - `dep_link_local_area`: normal intra-package peer behavior
 * - `dep_link_external_import`: external dep mapped in `[codegen.python.imports]` -> `from <mod> import ...`
 * - `dep_link_inline_standalone`: external dep unmapped -> inline transitively inside consumer module
 */

import { createDepAreaExportLookup } from '../../../core/app-codec.ts';
import type { DepCodegenLinkMode } from '../../../core/canon_core.types.canon.ts';
import { DEFAULT_PY_PYDANTIC_FILE_SUFFIX } from '../../../core/config-codegen.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { buildMappedDepPlan, computeDepExportNames, resolveAreaDepLink } from '../../../core/ir/dep-link-plan.ts';
import {
  buildNameTables,
  callableKey,
  type OrderedTypeEntry,
  type QueryToEmit,
  type RuleToEmit,
} from '../../../core/ir/name-tables.ts';
import { unwrapType } from '../../../core/types.ts';
import { PY_KEYWORDS, pyTypeKey } from './context.ts';
import { collectPubTypeNames, PYDANTIC_RESERVED_NAMES } from './pydantic-modular.ts';
import { topoSortPydanticTypes } from './pydantic-types.ts';

const PY_APP_RESERVED = [
  'DecodeError',
  'DecodeOk',
  'DecodeErr',
  'DecodeResult',
  'ActionInput',
  'ActionOutcome',
  'QueryInput',
  'QueryOutcome',
  'StepOk',
  'StepDisabled',
  'StepOutcome',
  'ImportedStates',
] as const;

export interface PyAreaLinkInfo {
  readonly mode: DepCodegenLinkMode;
  readonly importPath?: string;
}

function safePyAreaStem(areaName: string): string {
  const stem = areaName.replace(/[^A-Za-z0-9_]/g, '_');
  return /^[0-9]/.test(stem) ? `_${stem}` : stem;
}

/**
 * Resolves the target Python module path for a mapped external dependency area.
 *
 * Treats `[codegen.python.imports]` consistently as a package prefix
 * (e.g. `protocol_l1 = "proto_pkg.gen_py"` -> `proto_pkg.gen_py.protocol_l1_contract`
 * for `app`, `proto_pkg.gen_py.protocol_l1_pydantic_canon` for `pydantic`), while
 * gracefully remapping explicit `*_contract` / `*_pydantic_canon` suffixes to the
 * sibling feature module so Pydantic never imports plain `@dataclass` app models.
 */
export function resolvePyExternalModulePath(
  rawImport: string,
  areaName: string,
  feature: 'app' | 'pydantic',
  pydanticFileSuffix: string = DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
): string {
  const trimmed = rawImport.trim().replace(/\.+$/, '');
  const pydStem = pydanticFileSuffix.replace(/\.py$/, '');
  const appStem = '_contract';
  if (trimmed.endsWith(appStem)) {
    return feature === 'app' ? trimmed : `${trimmed.slice(0, -appStem.length)}${pydStem}`;
  }
  if (trimmed.endsWith(pydStem)) {
    return feature === 'pydantic' ? trimmed : `${trimmed.slice(0, -pydStem.length)}${appStem}`;
  }
  if (pydStem !== '_pydantic_canon' && trimmed.endsWith('_pydantic_canon')) {
    return feature === 'pydantic' ? trimmed : `${trimmed.slice(0, -'_pydantic_canon'.length)}${appStem}`;
  }
  const areaStem = safePyAreaStem(areaName);
  return feature === 'app' ? `${trimmed}.${areaStem}${appStem}` : `${trimmed}.${areaStem}${pydStem}`;
}

/** Resolves how `depAreaName` should be linked from a consumer Python module. */
export function resolvePyAreaLink(
  depAreaName: string,
  program: ProgramEnv,
  imports: Readonly<Record<string, string>> | undefined,
  feature: 'app' | 'pydantic' = 'app',
  pydanticFileSuffix: string = DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
): PyAreaLinkInfo {
  const resolved = resolveAreaDepLink(depAreaName, program, imports, {
    normalizeRaw: raw => raw.trim().replace(/\.+$/, ''),
    resolveExternalPath: (trimmed, name) => resolvePyExternalModulePath(trimmed, name, feature, pydanticFileSuffix),
  });
  return resolved.importPath !== undefined ? { mode: resolved.mode, importPath: resolved.importPath } : { mode: resolved.mode };
}

export interface PyMappedAppDepPlan {
  readonly externalTypeKeys: ReadonlySet<string>;
  readonly externalRuleKeys: ReadonlySet<string>;
  readonly externalQueryKeys: ReadonlySet<string>;
  readonly importLines: readonly string[];
}

interface PyDepAppExportNames {
  readonly wireNameByKey: ReadonlyMap<string, string>;
  readonly oracleNameByKey: ReadonlyMap<string, string>;
  readonly ruleFnByKey: ReadonlyMap<string, string>;
}

function computeDepAppExportNames(depArea: AreaEnv, program: ProgramEnv): PyDepAppExportNames {
  return computeDepExportNames(
    depArea,
    program,
    ctx => buildNameTables(ctx.depArea, ctx.program, ctx.irArea, PY_KEYWORDS),
    (ctx, tables, disambiguate) => {
      const reserved = new Set<string>([...PY_APP_RESERVED, `${ctx.areaPascal}State`, `${ctx.areaPascal}Handlers`]);
      const wireDisambig = disambiguate(tables.orderedTypes, reserved);
      const oracleNameByKey = new Map<string, string>();
      for (const [k, v] of tables.tsNameByKey) oracleNameByKey.set(k, `_O_${v}`);
      return {
        wireNameByKey: wireDisambig.nameByKey,
        oracleNameByKey,
        ruleFnByKey: tables.ruleFnByKey,
      };
    },
  );
}

function formatPyImportBlock(modPath: string, items: readonly { readonly orig: string; readonly alias: string }[]): readonly string[] {
  if (items.length === 0) return [];
  const seen = new Set<string>();
  const unique = items
    .filter(it => {
      const k = `${it.orig}=>${it.alias}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => a.orig.localeCompare(b.orig) || a.alias.localeCompare(b.alias));
  const specs = unique.map(it => (it.orig === it.alias ? it.orig : `${it.orig} as ${it.alias}`));
  if (specs.length <= 2) return [`from ${modPath} import ${specs.join(', ')}`];
  return [`from ${modPath} import (`, ...specs.map(s => `    ${s},`), ')'];
}

/**
 * Builds the external-import plan for Python `app` contracts.
 *
 * External areas mapped in `[codegen.python.imports]` are skipped from local
 * declaration emission and imported directly from their configured module path,
 * preserving nominal class identity. Unmapped external areas are omitted from
 * the skip sets so they remain inlined standalone in the consumer module.
 */
export function buildPyMappedAppDepPlan(
  localArea: AreaEnv,
  program: ProgramEnv,
  orderedTypes: readonly OrderedTypeEntry[],
  wirePyNameByKey: ReadonlyMap<string, string>,
  oraclePyNameByKey: ReadonlyMap<string, string>,
  rulesToEmit: readonly RuleToEmit[],
  queriesToEmit: readonly QueryToEmit[],
  imports: Readonly<Record<string, string>> | undefined,
): PyMappedAppDepPlan {
  if (imports === undefined) {
    return { externalTypeKeys: new Set(), externalRuleKeys: new Set(), externalQueryKeys: new Set(), importLines: [] };
  }

  const getDepExports = createDepAreaExportLookup(program, computeDepAppExportNames);
  const importsByMod = new Map<string, { orig: string; alias: string }[]>();
  const addImport = (modPath: string, orig: string, alias: string): void => {
    let list = importsByMod.get(modPath);
    if (list === undefined) {
      list = [];
      importsByMod.set(modPath, list);
    }
    list.push({ orig, alias });
  };

  const addCallableImport = (
    areaName: string,
    name: string,
    fnName: string,
    modPath: string,
    depExp: PyDepAppExportNames,
    keys: Set<string>,
  ): void => {
    const key = callableKey(areaName, name);
    const extFn = depExp.ruleFnByKey.get(key);
    if (extFn === undefined) return;
    keys.add(key);
    addImport(modPath, extFn, fnName);
  };

  const sets = buildMappedDepPlan(localArea, program, orderedTypes, rulesToEmit, queriesToEmit, imports, {
    resolveLink: areaName => resolvePyAreaLink(areaName, program, imports),
    getDepExports,
    onExternalType: (td, link, depExp, externalTypeKeys) => {
      const extWire = depExp.wireNameByKey.get(td.key);
      const localWire = wirePyNameByKey.get(td.key);
      const extOracle = depExp.oracleNameByKey.get(td.key);
      const localOracle = oraclePyNameByKey.get(td.key);
      if (extWire === undefined || localWire === undefined || extOracle === undefined || localOracle === undefined) return;

      externalTypeKeys.add(td.key);
      const mod = link.importPath!;
      addImport(mod, extWire, localWire);
      addImport(mod, `_to_i_${extWire}`, `_to_i_${localWire}`);
      addImport(mod, `_from_i_${extWire}`, `_from_i_${localWire}`);
      addImport(mod, `_dec_${extWire}`, `_dec_${localWire}`);
      addImport(mod, extOracle, localOracle);

      const u = unwrapType(td.semType);
      if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
        addImport(mod, `wf_${extOracle}`, `wf_${localOracle}`);
      } else if (!td.isAlias && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
        addImport(mod, `MEMBERS_${extOracle}`, `MEMBERS_${localOracle}`);
        addImport(mod, `ORDINAL_${extOracle}`, `ORDINAL_${localOracle}`);
        addImport(mod, `is_${extOracle}`, `is_${localOracle}`);
        if (u.kind === 'lattice') {
          addImport(mod, `BOTTOM_${extOracle}`, `BOTTOM_${localOracle}`);
          addImport(mod, `TOP_${extOracle}`, `TOP_${localOracle}`);
          if (u.leqMatrix !== undefined) addImport(mod, `LATTICE_LEQ_${extOracle}`, `LATTICE_LEQ_${localOracle}`);
          if (u.joinMatrix !== undefined) addImport(mod, `LATTICE_JOIN_${extOracle}`, `LATTICE_JOIN_${localOracle}`);
          if (u.meetMatrix !== undefined) addImport(mod, `LATTICE_MEET_${extOracle}`, `LATTICE_MEET_${localOracle}`);
        }
      } else if (!td.isAlias && u.kind === 'union') {
        addImport(mod, `ORDINAL_${extOracle}`, `ORDINAL_${localOracle}`);
        addImport(mod, `_cmp_union_${extOracle}`, `_cmp_union_${localOracle}`);
      }
    },
    onExternalRule: (r, link, depExp, externalRuleKeys) => {
      addCallableImport(r.irRule.area, r.irRule.name, r.fnName, link.importPath!, depExp, externalRuleKeys);
    },
    onExternalQuery: (q, link, depExp, externalQueryKeys) => {
      addCallableImport(q.irQuery.area, q.irQuery.name, q.fnName, link.importPath!, depExp, externalQueryKeys);
    },
  });

  const importLines: string[] = [];
  for (const modPath of [...importsByMod.keys()].sort()) {
    importLines.push(...formatPyImportBlock(modPath, importsByMod.get(modPath)!));
  }
  return { ...sets, importLines };
}

/** Computes the exported Pydantic Python symbol names for an external dependency area. */
export function buildPyExternalPydanticExportMap(
  depArea: AreaEnv,
  program: ProgramEnv,
  pubOnly?: boolean,
): ReadonlyMap<string, string> {
  return computeDepExportNames(
    depArea,
    program,
    ctx => buildNameTables(ctx.depArea, ctx.program, ctx.irArea, PY_KEYWORDS),
    (ctx, tables) => {
      const ordered = topoSortPydanticTypes(tables.orderedTypes);
      const pubNames = collectPubTypeNames(ctx.depArea);
      const enforcePubOnly = pubOnly === true || (pubOnly === undefined && pubNames.size > 0);
      const usedNames = new Set<string>(PYDANTIC_RESERVED_NAMES);
      const out = new Map<string, string>();
      for (const td of ordered) {
        if (td.areaName !== ctx.depArea.areaName) continue;
        if (enforcePubOnly && !pubNames.has(td.origName)) continue;
        let finalName = td.tsName;
        while (usedNames.has(finalName)) finalName = `${finalName}_`;
        usedNames.add(finalName);
        out.set(pyTypeKey(td.areaName, td.origName), finalName);
      }
      return out;
    },
  );
}

/** Emits direct `from <modPath> import <OwnerSym> as <LocalAlias>` lines for mapped external dep Pydantic types. */
export function emitPyMappedPydanticImports(
  usedExternalKeys: ReadonlySet<string>,
  nameByKey: ReadonlyMap<string, string>,
  externalDepOwnerByKey: ReadonlyMap<string, { readonly modPath: string; readonly ownerSym: string }>,
): readonly string[] {
  const grouped = new Map<string, { orig: string; alias: string }[]>();
  for (const key of usedExternalKeys) {
    const info = externalDepOwnerByKey.get(key);
    const localAlias = nameByKey.get(key);
    if (info === undefined || localAlias === undefined) continue;
    let list = grouped.get(info.modPath);
    if (list === undefined) {
      list = [];
      grouped.set(info.modPath, list);
    }
    list.push({ orig: info.ownerSym, alias: localAlias });
  }
  const lines: string[] = [];
  for (const modPath of [...grouped.keys()].sort()) {
    lines.push(...formatPyImportBlock(modPath, grouped.get(modPath)!));
  }
  return lines;
}
