import { toCamelFunctionName } from '../../../core/config-codegen.ts';
import type { EnumCompanionNames } from './enum-companion-names.ts';
import { resolveDepCodegenLinkMode } from '../../../core/canon_core.rules.canon.ts';
import { relativePosixPath } from '../../../core/paths.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from '../../../core/env.ts';
import type { IrAction, IrArea, IrQuery } from '../../../core/ir/types.ts';
import { callableKey, type NameTables, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType } from '../../../core/types.ts';
import { SHARED_RUNTIME_TYPES, SHARED_RUNTIME_VALUES } from './app-shared-runtime.ts';
import { tsAppImportPathPolicy } from '../canon_typescript.rules.canon.ts';
import type { AppCodecMeta } from './app-codec.ts';
import type { AreaPubSurface } from './app-modular-pub.ts';
import { hasImportMappingForArea, isExternalImportArea, type ExternalDepExportTable } from './dep-external.ts';
import type { RowActionAnalysis } from './app-row-analysis.ts';
import { type CompileContext, type LocalAtomInfo, type LocalEntityInfo } from './context.ts';
import { typeKey } from './names.ts';

export interface RowActionSpec {
  readonly action: IrAction;
  readonly analysis: RowActionAnalysis;
}

export interface AreaModularEntry {
  readonly areaName: string;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly irArea: IrArea;
  readonly tables: NameTables;
  readonly wireCtx: CompileContext;
  readonly oracleCtx: CompileContext;
  readonly wireTsNameByKey: ReadonlyMap<string, string>;
  readonly oracleTsNameByKey: ReadonlyMap<string, string>;
  readonly localAtoms: readonly LocalAtomInfo[];
  readonly localEntities: readonly LocalEntityInfo[];
  readonly meta: AppCodecMeta;
  readonly outDir: string;
  readonly runtimeDir: string;
  readonly fileSuffix: string;
  readonly isStateful: boolean;
  readonly hasTypesFile: boolean;
  readonly hasRulesFile: boolean;
  readonly hasTransitionsFile: boolean;
  readonly hasMachineFile: boolean;
  readonly rowActions: readonly RowActionSpec[];
  readonly ownedTypeExports: ReadonlyMap<string, boolean>; // exportName -> isTypeOnly
  readonly pubSurface: AreaPubSurface;
  readonly filtered: boolean;
  readonly allowedPublicRules?: ReadonlySet<string>;
  readonly allowedContractActions: readonly IrAction[];
  readonly allowedContractQueries: readonly IrQuery[];
  readonly exportedRuleFnNames: ReadonlySet<string>;
  readonly emittedTypeKeys?: ReadonlySet<string>;
  readonly enumCompanionNames?: ReadonlyMap<string, EnumCompanionNames>;
  readonly importsCfg?: Readonly<Record<string, string>>;
  readonly externalDepExports?: ExternalDepExportTable;
}

export function isLocallyEmittedModularType(
  td: OrderedTypeEntry,
  areaName: string,
  program: ProgramEnv,
  importsCfg?: Readonly<Record<string, string>>,
): boolean {
  if (td.areaName === areaName) return true;
  const owner = program.areas.get(td.areaName);
  if (owner === undefined || !owner.types.has(td.origName)) return true;
  if (isExternalArea(owner)) {
    return (
      resolveDepCodegenLinkMode(owner.origin ?? 'area_local', hasImportMappingForArea(importsCfg, td.areaName)) ===
      'dep_link_inline_standalone'
    );
  }
  return false;
}

export function resolveCrossAreaImport(
  fromDir: string,
  targetOutDir: string,
  targetAreaName: string,
  fileName: string,
  importsCfg: Readonly<Record<string, string>>,
  sameRuntimeRoot = fromDir === targetOutDir,
): string {
  const alias = Object.hasOwn(importsCfg, targetAreaName) ? importsCfg[targetAreaName] : undefined;
  const mode = tsAppImportPathPolicy(alias !== undefined && alias.length > 0, sameRuntimeRoot);
  if (mode === 'alias_prefix') return `${alias!.replace(/\/+$/, '')}/${fileName}`;
  if (mode === 'same_root_relative' && fromDir === targetOutDir) return `./${fileName}`;
  const fullTarget = targetOutDir ? `${targetOutDir}/${fileName}` : fileName;
  return relativePosixPath(fromDir, fullTarget);
}

interface ImportedBinding {
  readonly localName: string;
  readonly ownerName: string;
  readonly isTypeOnly: boolean;
}

export function collectAreaExternalBindings(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  currentKind: 'types' | 'rules' | 'transitions' | 'machine',
): ReadonlyMap<
  string,
  { readonly targetArea: string; readonly targetFile: string; readonly ownerName: string; readonly isTypeOnly: boolean }
> {
  const out = new Map<
    string,
    { readonly targetArea: string; readonly targetFile: string; readonly ownerName: string; readonly isTypeOnly: boolean }
  >();

  const extExports = entry.externalDepExports;
  for (const td of entry.tables.orderedTypes) {
    const key = typeKey(td.areaName, td.origName);
    const extType = extExports?.types.get(key);
    const lw = entry.wireTsNameByKey.get(key);
    const lo = entry.oracleTsNameByKey.get(key);
    if (extType !== undefined && lw !== undefined && lo !== undefined) {
      out.set(lw, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: extType.wireTsName, isTypeOnly: true });
      out.set(`_ext_decode_${lw}`, {
        targetArea: extType.areaName,
        targetFile: extType.depFile,
        ownerName: extType.decodeFnName,
        isTypeOnly: false,
      });
      const localComp = entry.enumCompanionNames?.get(key);
      if (localComp !== undefined && extType.companions !== undefined) {
        const ec = extType.companions;
        out.set(localComp.members, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.members, isTypeOnly: false });
        if (localComp.ordinal !== undefined && ec.ordinal !== undefined) {
          out.set(localComp.ordinal, {
            targetArea: extType.areaName,
            targetFile: extType.depFile,
            ownerName: ec.ordinal,
            isTypeOnly: false,
          });
        }
        if (localComp.bottom !== undefined && ec.bottom !== undefined) {
          out.set(localComp.bottom, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.bottom, isTypeOnly: false });
        }
        if (localComp.top !== undefined && ec.top !== undefined) {
          out.set(localComp.top, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.top, isTypeOnly: false });
        }
        if (localComp.join !== undefined && ec.join !== undefined) {
          out.set(localComp.join, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.join, isTypeOnly: false });
        }
        if (localComp.meet !== undefined && ec.meet !== undefined) {
          out.set(localComp.meet, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.meet, isTypeOnly: false });
        }
        if (localComp.leq !== undefined && ec.leq !== undefined) {
          out.set(localComp.leq, { targetArea: extType.areaName, targetFile: extType.depFile, ownerName: ec.leq, isTypeOnly: false });
        }
      }
      if (currentKind !== 'types' && entry.hasTypesFile) {
        const ownFile = `${entry.areaName}.types${entry.fileSuffix}`;
        const addOwnSym = (sym: string, isTypeOnly: boolean): void => {
          if (entry.ownedTypeExports.has(sym))
            out.set(sym, { targetArea: entry.areaName, targetFile: ownFile, ownerName: sym, isTypeOnly });
        };
        addOwnSym(lo, true);
        addOwnSym(`${lo}_Fields`, true);
        for (const prefix of ['wf_', 'MEMBERS_', 'ORDINAL_', 'BOTTOM_', 'TOP_', 'LATTICE_LEQ_', 'LATTICE_JOIN_', 'LATTICE_MEET_', 'is_']) {
          addOwnSym(`${prefix}${lo}`, false);
        }
        for (const prefix of ['_dec_', '_toI_', '_fromI_']) addOwnSym(`${prefix}${lw}`, false);
      }
      continue;
    }

    const isLocal = isLocallyEmittedModularType(td, entry.areaName, entry.program, entry.importsCfg);
    if (isLocal && currentKind === 'types') continue;
    const owner = isLocal ? entry : catalog.get(td.areaName);
    if (owner === undefined || !owner.hasTypesFile) continue;

    if (owner.emittedTypeKeys !== undefined && !owner.emittedTypeKeys.has(key)) continue;
    const ow = owner.wireTsNameByKey.get(key);
    const oo = owner.oracleTsNameByKey.get(key);
    if (lw === undefined || ow === undefined || lo === undefined || oo === undefined) continue;

    const targetFile = `${owner.areaName}.types${owner.fileSuffix}`;
    const addTypeSym = (localName: string, ownerName: string, isTypeOnly: boolean): void => {
      if (owner.ownedTypeExports.has(ownerName)) {
        out.set(localName, { targetArea: owner.areaName, targetFile, ownerName, isTypeOnly });
      }
    };
    addTypeSym(lw, ow, true);
    addTypeSym(lo, oo, true);
    addTypeSym(`${lo}_Fields`, `${oo}_Fields`, true);
    const u = unwrapType(td.semType);
    if (u.kind === 'atom' || u.kind === 'entity') {
      addTypeSym(`${lo}_Fields`, `${oo}_Fields`, true);
    }
    for (const prefix of ['wf_', 'MEMBERS_', 'ORDINAL_', 'BOTTOM_', 'TOP_', 'LATTICE_LEQ_', 'LATTICE_JOIN_', 'LATTICE_MEET_', 'is_']) {
      addTypeSym(`${prefix}${lo}`, `${prefix}${oo}`, false);
    }
    for (const prefix of ['_dec_', '_toI_', '_fromI_', 'decode', 'assert']) {
      addTypeSym(`${prefix}${lw}`, `${prefix}${ow}`, false);
    }
    if (owner.area.views?.has(td.origName)) {
      addTypeSym(`encode_${lw}_wire`, `encode_${ow}_wire`, false);
      addTypeSym(`fn_project_${lw}`, `fn_project_${ow}`, false);
      addTypeSym(`project_${lw}`, `project_${ow}`, false);
      const camelLw = toCamelFunctionName(`project_${lw}`);
      const camelOw = toCamelFunctionName(`project_${ow}`);
      if (camelLw !== `project_${lw}` || camelOw !== `project_${ow}`) addTypeSym(camelLw, camelOw, false);
    }
  }

  if (currentKind !== 'types' && entry.hasTypesFile) {
    const areaPascal = entry.areaName
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map(p => p[0]!.toUpperCase() + p.slice(1))
      .join('');
    const ownFile = `${entry.areaName}.types${entry.fileSuffix}`;
    if (entry.allowedContractActions.length > 0) {
      for (const s of ['ActionInput', 'ActionOutcome', `${areaPascal}Handlers`]) {
        out.set(s, { targetArea: entry.areaName, targetFile: ownFile, ownerName: s, isTypeOnly: true });
      }
    }
    if (entry.allowedContractQueries.length > 0) {
      for (const s of ['QueryInput', 'QueryOutcome']) {
        out.set(s, { targetArea: entry.areaName, targetFile: ownFile, ownerName: s, isTypeOnly: true });
      }
    }
  }

  for (const r of entry.tables.rulesToEmit) {
    const isReader = entry.tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader) continue;
    const isOwn = r.irRule.area === entry.areaName;
    if (isOwn && (currentKind === 'rules' || currentKind === 'types')) continue;
    const extRule = extExports?.rules.get(callableKey(r.irRule.area, r.irRule.name));
    if (extRule !== undefined) {
      out.set(`_ext_rule_${r.fnName}`, {
        targetArea: extRule.areaName,
        targetFile: extRule.depFile,
        ownerName: extRule.exportedRuleName,
        isTypeOnly: false,
      });
      continue;
    }
    const owner = catalog.get(r.irRule.area);
    if (owner === undefined || !owner.hasRulesFile) continue;
    const ownerFn = owner.tables.ruleFnByKey.get(callableKey(r.irRule.area, r.irRule.name));
    if (ownerFn === undefined || !owner.exportedRuleFnNames.has(ownerFn)) continue;
    out.set(r.fnName, {
      targetArea: owner.areaName,
      targetFile: `${owner.areaName}.rules${owner.fileSuffix}`,
      ownerName: ownerFn,
      isTypeOnly: false,
    });
  }

  return out;
}

function scanCodeIdents(text: string): { readonly values: ReadonlySet<string>; readonly typePositions: ReadonlySet<string> } {
  const values = new Set<string>();
  const typePositions = new Set<string>();
  let quote: "'" | '"' | '`' | null = null;
  let lineComment = false;
  let blockComment = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const nxt = text[i + 1] ?? '';
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      i++;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && nxt === '/') {
        blockComment = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (quote !== null) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && nxt === '/') {
      lineComment = true;
      i += 2;
      continue;
    }
    if (ch === '/' && nxt === '*') {
      blockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++;
      const id = text.slice(i, j);
      let prev = i - 1;
      while (prev >= 0 && text[prev] === ' ') prev--;
      let next = j;
      while (next < text.length && text[next] === ' ') next++;
      const isMemberProp = prev >= 0 && text[prev] === '.';
      const isKeyDef = text[next] === ':' || (text[next] === '?' && text[next + 1] === ':');
      if (!isMemberProp && !isKeyDef) {
        values.add(id);
        typePositions.add(id);
      }
      i = j;
      continue;
    }
    i++;
  }
  return { values, typePositions };
}

/** Emits deterministic `import type` and `import` statements for all referenced symbols in `bodyText`. */
export function buildModularImportLines(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  importsCfg: Readonly<Record<string, string>>,
  bodyText: string,
  currentKind: 'types' | 'rules' | 'transitions' | 'machine',
): readonly string[] {
  const { values: used, typePositions } = scanCodeIdents(bodyText);
  const rtTypes = [...SHARED_RUNTIME_TYPES].filter(s => typePositions.has(s)).sort();
  const rtVals = [...SHARED_RUNTIME_VALUES]
    .filter(s => {
      if (!used.has(s)) return false;
      if (s === 'ok' || s === 'err') return new RegExp(`(?<![.\\w])\\b${s}\\s*(?:<[^>]*>)?\\s*\\(`).test(bodyText);
      return true;
    })
    .sort();

  const bindings = collectAreaExternalBindings(entry, catalog, currentKind);
  const byModule = new Map<string, ImportedBinding[]>();

  for (const [localName, spec] of bindings) {
    if (spec.isTypeOnly ? !typePositions.has(localName) : !used.has(localName)) continue;
    const targetOwner = catalog.get(spec.targetArea);
    const modPath =
      targetOwner !== undefined
        ? resolveCrossAreaImport(
            entry.outDir,
            targetOwner.outDir,
            spec.targetArea,
            spec.targetFile,
            importsCfg,
            entry.runtimeDir === targetOwner.runtimeDir,
          )
        : isExternalImportArea(entry.program, spec.targetArea, importsCfg)
          ? resolveCrossAreaImport(entry.outDir, '', spec.targetArea, spec.targetFile, importsCfg, false)
          : `./${spec.targetFile}`;
    const list = byModule.get(modPath) ?? [];
    list.push({ localName, ownerName: spec.ownerName, isTypeOnly: spec.isTypeOnly });
    byModule.set(modPath, list);
  }

  const runtimeFile = `_runtime${entry.fileSuffix}`;
  const runtimeImport =
    entry.outDir === entry.runtimeDir
      ? `./${runtimeFile}`
      : relativePosixPath(entry.outDir, entry.runtimeDir ? `${entry.runtimeDir}/${runtimeFile}` : runtimeFile);

  const lines: string[] = [];
  if (entry.wireCtx.decimalRuntime === 'metior' && typePositions.has('Dec')) {
    lines.push("import type { Dec } from '@laros/metior/decimal';");
  }
  if (rtTypes.length > 0) {
    lines.push(`import type { ${rtTypes.join(', ')} } from ${JSON.stringify(runtimeImport)};`);
  }
  if (rtVals.length > 0) {
    lines.push(`import { ${rtVals.join(', ')} } from ${JSON.stringify(runtimeImport)};`);
  }

  emitGroupedImportLines(lines, byModule);
  if (lines.length > 0) lines.push('');
  return lines;
}

/** Emits deterministic deduplicated `import type` / `import` lines grouped by module path. */
export function emitGroupedImportLines(
  lines: string[],
  byModule: ReadonlyMap<string, readonly { readonly ownerName: string; readonly localName: string; readonly isTypeOnly: boolean }[]>,
): void {
  for (const modPath of [...byModule.keys()].sort()) {
    const dedup = new Map<string, { readonly ownerName: string; readonly localName: string; readonly isTypeOnly: boolean }>();
    for (const it of byModule.get(modPath)!) {
      dedup.set(`${it.isTypeOnly ? 'T' : 'V'}:${it.ownerName}:${it.localName}`, it);
    }
    const all = [...dedup.values()].sort((a, b) => a.localName.localeCompare(b.localName));
    const fmt = (b: { readonly ownerName: string; readonly localName: string }) =>
      b.ownerName === b.localName ? b.localName : `${b.ownerName} as ${b.localName}`;
    const typeItems = all.filter(b => b.isTypeOnly);
    const valItems = all.filter(b => !b.isTypeOnly);
    if (typeItems.length > 0) {
      lines.push(`import type { ${typeItems.map(fmt).join(', ')} } from ${JSON.stringify(modPath)};`);
    }
    if (valItems.length > 0) {
      lines.push(`import { ${valItems.map(fmt).join(', ')} } from ${JSON.stringify(modPath)};`);
    }
  }
}
