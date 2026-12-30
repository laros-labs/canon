import type { TsFamilyCodegenConfig, TsAppSplitKind } from '../../../core/config-codegen.ts';
import { DEFAULT_TS_APP_FILE_SUFFIX, DEFAULT_TS_APP_SPLITS } from '../../../core/config-codegen.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import type { EmittedFile } from '../../../core/emitter.ts';
import { isExternalArea, type ProgramEnv } from '../../../core/env.ts';
import { getAreaExternDepPlan } from '../../../core/glue/extern-deps.ts';
import { callableKey, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { tsAppRuntimeShakePolicy } from '../canon_typescript.rules.canon.ts';
import { emitAppCodecDecls } from './app-codec-decls.ts';
import { type NamedHelperBlock, emitAppContracts } from './app-contracts.ts';
import { buildCatalogEntry, buildReservedPublicNames } from './app-modular-catalog.ts';
import {
  buildExternalDepExportTable,
  emitExternalDepRuleShim,
  isMappedExternalType,
  isPrivateOfMappedExternalArea,
} from './dep-external.ts';
import { buildModularImportLines, isLocallyEmittedModularType, type AreaModularEntry } from './app-modular-imports.ts';
import {
  finalizePendingRulesFile,
  finalizePendingTypesFile,
  recordModularImports,
  treeShakeNamedBlocks,
  type PendingRulesFile,
  type PendingTypesFile,
  type StructuredTypeBlock,
} from './app-modular-prune.ts';
import { applyCatalogPubVisibility } from './app-modular-pub.ts';
import { rewriteOracleLinesSafe, splitOracleStatefulBlocksSafe } from './app-rewrite.ts';
import { emitRowTransitionBody } from './app-row-transitions.ts';
import { buildTsAppRuntime, emitPublicPureRules, emitPublicStatefulApi } from './app-runtime.ts';
import { emitTsAppSharedRuntime } from './app-shared-runtime.ts';
import { collectReferencedIdents, type CompileContext } from './context.ts';
import { emitTsConstDecls, emitTsViewDecls } from './const-view-emit.ts';
import { typeKey } from './names.ts';
import { compileRuleLines } from './rules.ts';
import { buildTypeDeclItems } from './types-state.ts';

function joinDirFile(dir: string, fileName: string): string {
  return dir.length > 0 ? `${dir}/${fileName}` : fileName;
}

/** Transitively retains helper blocks referenced from `rootText`. */
export function treeShakeInternalBlocks(rootText: string, blocks: readonly NamedHelperBlock[]): readonly string[] {
  const referenced = collectReferencedIdents(rootText);
  const kept = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const blk of blocks) {
      if (kept.has(blk.name) || !referenced.has(blk.name)) continue;
      kept.add(blk.name);
      changed = true;
      for (const id of collectReferencedIdents(blk.lines.join('\n'))) referenced.add(id);
    }
  }
  const out: string[] = [];
  for (const blk of blocks) if (kept.has(blk.name)) out.push(...blk.lines);
  return out;
}

/** Returns `true` when `td` is emitted in `entry`'s `.types` module under modular `pub` filtering. */
export function isModularLocalEmittedType(
  td: OrderedTypeEntry,
  entry: Pick<AreaModularEntry, 'areaName' | 'program' | 'emittedTypeKeys' | 'importsCfg' | 'externalDepExports'>,
): boolean {
  const localOrExt =
    isLocallyEmittedModularType(td, entry.areaName, entry.program, entry.importsCfg) ||
    isMappedExternalType(td, entry.externalDepExports) ||
    isPrivateOfMappedExternalArea(td, entry.program, entry.importsCfg, entry.externalDepExports);
  return localOrExt && (entry.emittedTypeKeys === undefined || entry.emittedTypeKeys.has(typeKey(td.areaName, td.origName)));
}

/** Resolves the visible per-area modular `ts-app` catalog and active split set. */
export function resolveTsAppCatalog(
  program: ProgramEnv,
  manifestCodec?: CodecOptions,
  tsAppCfg?: TsFamilyCodegenConfig,
  fallbackOutDir = '',
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): { readonly catalog: Map<string, AreaModularEntry>; readonly splitSet: Set<TsAppSplitKind> } {
  const splitSet = new Set(tsAppCfg?.split ?? DEFAULT_TS_APP_SPLITS);
  if (splitSet.has('rules') || splitSet.has('transitions') || splitSet.has('machine')) {
    splitSet.add('types');
  }
  const fileSuffix = tsAppCfg?.file_suffix ?? DEFAULT_TS_APP_FILE_SUFFIX;
  const fnCase = tsAppCfg?.function_case ?? 'snake';
  const externalDepExports = buildExternalDepExportTable(program, tsAppCfg?.imports, fileSuffix, fnCase);
  const rawEntries = program.areaOrder
    .filter(area => !isExternalArea(area))
    .map(area =>
      buildCatalogEntry(area, program, manifestCodec, tsAppCfg, splitSet.has('rules'), fallbackOutDir, externalDepExports, targetFlavor),
    );
  const visibleEntries = applyCatalogPubVisibility(rawEntries, splitSet, tsAppCfg);
  const catalog = new Map<string, AreaModularEntry>();
  for (const entry of visibleEntries) catalog.set(entry.areaName, entry);
  return { catalog, splitSet };
}

function buildPendingTypesFile(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  path: string,
  fnCase: 'snake' | 'camel',
  includeAllOracleTypes = false,
): PendingTypesFile {
  const isLocal = (td: OrderedTypeEntry) => isModularLocalEmittedType(td, entry);
  const isOracleLocal = (td: (typeof entry.tables.orderedTypes)[number]) =>
    includeAllOracleTypes
      ? isLocallyEmittedModularType(td, entry.areaName, entry.program, entry.importsCfg) ||
        isMappedExternalType(td, entry.externalDepExports) ||
        isPrivateOfMappedExternalArea(td, entry.program, entry.importsCfg, entry.externalDepExports)
      : isLocal(td);
  const allowedViewNames = entry.filtered ? entry.pubSurface.pubTypes : undefined;
  const emittedPublicViewKeys = new Set(
    (entry.irArea.views ?? [])
      .filter(v => allowedViewNames === undefined || allowedViewNames.has(v.name))
      .map(v => typeKey(entry.areaName, v.name)),
  );
  const ownedOracle = entry.tables.orderedTypes
    .filter(td => isOracleLocal(td) && !emittedPublicViewKeys.has(typeKey(td.areaName, td.origName)))
    .map(td => ({ ...td, exported: false, tsName: entry.oracleTsNameByKey.get(typeKey(td.areaName, td.origName)) ?? `_O_${td.tsName}` }));
  const internalBlocks: StructuredTypeBlock[] = [];
  for (const item of buildTypeDeclItems(ownedOracle, entry.oracleCtx)) {
    internalBlocks.push({ name: item.name, lines: rewriteOracleLinesSafe(item.lines) });
  }

  const codecOut = emitAppCodecDecls(
    entry.tables.orderedTypes,
    entry.wireCtx,
    entry.oracleCtx,
    entry.oracleTsNameByKey,
    entry.meta,
    entry.areaName,
    {
      skipDecodeResultTypes: true,
      shouldEmitType: isLocal,
      skipWireDeclForType: td => isMappedExternalType(td, entry.externalDepExports),
      internalOnlyWireType: td => isPrivateOfMappedExternalArea(td, entry.program, entry.importsCfg, entry.externalDepExports),
      externalDecodeAliasForType: td => (isMappedExternalType(td, entry.externalDepExports) ? `_ext_decode_${td.tsName}` : undefined),
      companionNames: entry.enumCompanionNames,
    },
  );
  const contractLines: string[] = [];
  emitAppContracts(
    contractLines,
    entry.areaName,
    entry.allowedContractActions,
    entry.allowedContractQueries,
    entry.wireCtx,
    entry.meta,
    true,
  );
  for (const blk of codecOut.internalCodecBlocks) internalBlocks.push(blk);
  for (const blk of collectInlineRuleBlocksForMissingRules(entry, catalog)) internalBlocks.push(blk);
  const constLines = emitTsConstDecls(
    entry.irArea.consts,
    entry.wireCtx,
    entry.filtered ? entry.pubSurface.pubRules : undefined,
    entry.meta,
    entry.meta.areaCodec,
  );
  const extDepPlan = getAreaExternDepPlan(entry.area, entry.program);
  const viewOracleCtx = extDepPlan.hasAnyExtern ? { ...entry.oracleCtx, externDepPlan: extDepPlan } : entry.oracleCtx;
  const viewLines = emitTsViewDecls(entry.irArea.views, entry.wireCtx, fnCase, allowedViewNames, {
    oracleCtx: viewOracleCtx,
    meta: entry.meta,
    baseOpts: entry.meta.areaCodec,
  });
  const publicLines = [...codecOut.publicLines, ...contractLines, ...constLines, ...viewLines];
  const ownRuleBlocks = compileOwnPureRuleBlocks(entry, viewOracleCtx, new Set(internalBlocks.map(b => b.name)));
  if (ownRuleBlocks.length > 0) {
    const rootText = [...publicLines, ...internalBlocks.flatMap(b => b.lines)].join('\n');
    for (const blk of treeShakeNamedBlocks(rootText, ownRuleBlocks)) internalBlocks.push(blk);
  }
  return { entry, path, publicLines, internalBlocks };
}

function compileOwnPureRuleBlocks(
  entry: AreaModularEntry,
  baseOracleCtx: CompileContext,
  skipNames?: ReadonlySet<string>,
): readonly NamedHelperBlock[] {
  const localBlocks: NamedHelperBlock[] = [];
  const ruleRefHelpers = new Map<string, { readonly name: string; readonly lines: readonly string[] }>();
  const rulesOracleCtx = { ...baseOracleCtx, refinementHelpers: ruleRefHelpers };
  for (const r of entry.tables.rulesToEmit) {
    const isReader = entry.tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader || r.irRule.area !== entry.areaName) continue;
    if (skipNames?.has(r.fnName)) continue;
    const raw = compileRuleLines({ ...r, exportedName: `_o_pure_${r.exportedName ?? r.fnName}` }, rulesOracleCtx);
    const cleaned = raw.filter(l => !l.startsWith('export function _o_pure_')).map(l => rewriteOracleLinesSafe([l])[0]!);
    localBlocks.push({ name: r.fnName, lines: cleaned });
  }
  for (const h of ruleRefHelpers.values()) {
    if (!skipNames?.has(h.name)) localBlocks.push(h);
  }
  return localBlocks;
}

function buildPendingRulesFile(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  path: string,
  fnCase: 'snake' | 'camel',
): PendingRulesFile {
  const pubLines: string[] = [];
  const reserved = buildReservedPublicNames(entry.areaName, entry.tables);
  const extDepPlan = getAreaExternDepPlan(entry.area, entry.program);
  const ruleBaseOracleCtx = extDepPlan.hasAnyExtern ? { ...entry.oracleCtx, externDepPlan: extDepPlan } : entry.oracleCtx;
  emitPublicPureRules(
    pubLines,
    entry.tables,
    entry.wireCtx,
    ruleBaseOracleCtx,
    entry.meta,
    reserved,
    fnCase,
    entry.areaName,
    entry.allowedPublicRules,
  );
  const localBlocks = compileOwnPureRuleBlocks(entry, ruleBaseOracleCtx);
  return { entry, path, pubLines, localBlocks, inlineBlocks: collectInlineRuleBlocksForMissingRules(entry, catalog) };
}

function emitAreaMachineFile(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
  importsCfg: Readonly<Record<string, string>>,
  splitHasTypes: boolean,
): string {
  const reserved = buildReservedPublicNames(entry.areaName, entry.tables);
  const machineRefHelpers = new Map<string, { readonly name: string; readonly lines: readonly string[] }>();
  const machineOracleCtx = { ...entry.oracleCtx, refinementHelpers: machineRefHelpers };
  const rtOut = buildTsAppRuntime(
    entry.area,
    entry.program,
    entry.irArea,
    entry.tables,
    entry.wireCtx,
    machineOracleCtx,
    entry.localAtoms,
    entry.localEntities,
    entry.meta,
    reserved,
  );
  const stateSplit = splitOracleStatefulBlocksSafe(rtOut.statefulInternalLines);
  const publicMachineLines: string[] = [];
  emitPublicStatefulApi(publicMachineLines, entry.area, entry.irArea, entry.tables, entry.wireCtx, machineOracleCtx, entry.meta, true);
  // Include internal queries, state_reader rules, and pure rules whose owning area has no `.rules.gen.ts`
  const localBlocks: NamedHelperBlock[] = [...machineRefHelpers.values()];
  for (const blk of rtOut.internalFnBlocks) {
    if (blk.name.startsWith('wf_') && splitHasTypes) continue;
    const isQuery = entry.tables.queriesToEmit.some(q => q.fnName === blk.name);
    const rMatch = entry.tables.rulesToEmit.find(r => r.fnName === blk.name);
    const isReader =
      rMatch !== undefined
        ? (entry.tables.isReaderByKey.get(callableKey(rMatch.irRule.area, rMatch.irRule.name)) ?? rMatch.irRule.purity === 'state_reader')
        : false;
    const owner = rMatch !== undefined ? catalog.get(rMatch.irRule.area) : undefined;
    const ownerFn =
      rMatch !== undefined && owner !== undefined
        ? owner.tables.ruleFnByKey.get(callableKey(rMatch.irRule.area, rMatch.irRule.name))
        : undefined;
    const ownerHasRules = owner !== undefined && owner.hasRulesFile && ownerFn !== undefined && owner.exportedRuleFnNames.has(ownerFn);
    if (isQuery || isReader || !ownerHasRules) {
      if (rMatch !== undefined && entry.externalDepExports?.rules.has(callableKey(rMatch.irRule.area, rMatch.irRule.name))) {
        localBlocks.push(emitExternalDepRuleShim(rMatch, `_ext_rule_${rMatch.fnName}`, entry.wireCtx, entry.oracleCtx, entry.meta));
      } else {
        localBlocks.push(blk);
      }
    }
  }
  const rootText = [...stateSplit.keepLines, ...publicMachineLines].join('\n');
  const keptFns = [...treeShakeInternalBlocks(rootText, [...localBlocks, ...stateSplit.fnBlocks])];
  const bodyNoHelpers = [...stateSplit.keepLines, ...publicMachineLines, ...keptFns];
  const usedForStateful = collectReferencedIdents(bodyNoHelpers.join('\n'));
  usedForStateful.delete('checkRefinement');
  const stateHelpers = rtOut.emitStatefulHelpersForIdents(usedForStateful);
  const bodyLines = [...bodyNoHelpers, ...stateHelpers];
  const importLines = buildModularImportLines(entry, catalog, importsCfg, bodyLines.join('\n'), 'machine');
  return [`// Generated by Canon — ${entry.areaName} State Machine (do not edit).`, '', ...importLines, ...bodyLines].join('\n');
}

function collectInlineRuleBlocksForMissingRules(
  entry: AreaModularEntry,
  catalog: ReadonlyMap<string, AreaModularEntry>,
): readonly NamedHelperBlock[] {
  const blocks: NamedHelperBlock[] = [];
  for (const r of entry.tables.rulesToEmit) {
    const isReader = entry.tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader) continue;
    const owner = catalog.get(r.irRule.area);
    const ownerFn = owner?.tables.ruleFnByKey.get(callableKey(r.irRule.area, r.irRule.name));
    if (owner !== undefined && owner.hasRulesFile && ownerFn !== undefined && owner.exportedRuleFnNames.has(ownerFn)) continue;
    if (entry.externalDepExports?.rules.has(callableKey(r.irRule.area, r.irRule.name))) {
      blocks.push(emitExternalDepRuleShim(r, `_ext_rule_${r.fnName}`, entry.wireCtx, entry.oracleCtx, entry.meta));
      continue;
    }
    const raw = compileRuleLines({ ...r, exportedName: `_o_pure_${r.exportedName ?? r.irRule.name}` }, entry.oracleCtx);
    const cleaned = raw.filter(l => !l.startsWith('export function _o_pure_')).map(l => rewriteOracleLinesSafe([l])[0]!);
    blocks.push({ name: r.fnName, lines: cleaned });
  }
  return blocks;
}

/** Emits modular per-root `_runtime.gen.ts` + split per-area TypeScript files. */
export function emitTsAppProgram(
  program: ProgramEnv,
  manifestCodec?: CodecOptions,
  tsAppCfg?: TsFamilyCodegenConfig,
  fallbackOutDir = '',
  skipRuntimeShake = false,
  ensureCanonResultForRoots?: ReadonlySet<string>,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): readonly EmittedFile[] {
  const orderedLocal = new Set(program.areaOrder.filter(a => !isExternalArea(a)).map(a => a.areaName));
  const hasUnselectedLocalAreas = [...program.areas.values()].some(a => !isExternalArea(a) && !orderedLocal.has(a.areaName));
  if (hasUnselectedLocalAreas) {
    const fullProgram: ProgramEnv = { ...program, areaOrder: [...program.areas.values()] };
    const fullFiles = emitTsAppProgram(fullProgram, manifestCodec, tsAppCfg, fallbackOutDir, skipRuntimeShake, ensureCanonResultForRoots, targetFlavor);
    const { catalog: fullCatalog } = resolveTsAppCatalog(fullProgram, manifestCodec, tsAppCfg, fallbackOutDir, targetFlavor);
    const keepPaths = new Set<string>();
    for (const entry of fullCatalog.values()) {
      if (!orderedLocal.has(entry.areaName)) continue;
      let hasAny = false;
      for (const [enabled, kind] of [
        [entry.hasTypesFile, 'types'],
        [entry.hasRulesFile, 'rules'],
        [entry.hasTransitionsFile, 'transitions'],
        [entry.hasMachineFile, 'machine'],
      ] as const) {
        if (!enabled) continue;
        keepPaths.add(joinDirFile(entry.outDir, `${entry.areaName}.${kind}${entry.fileSuffix}`));
        hasAny = true;
      }
      if (hasAny) keepPaths.add(joinDirFile(entry.runtimeDir, `_runtime${entry.fileSuffix}`));
    }
    return fullFiles.filter(f => keepPaths.has(f.path));
  }

  const { catalog } = resolveTsAppCatalog(program, manifestCodec, tsAppCfg, fallbackOutDir, targetFlavor);
  const fnCase = tsAppCfg?.function_case ?? 'snake';
  const importsCfg = tsAppCfg?.imports ?? {};

  const pendingTypes: PendingTypesFile[] = [];
  const pendingRules: PendingRulesFile[] = [];
  const immediateFiles: EmittedFile[] = [];
  const runtimeRoots = new Map<string, string>();
  const filePathByBasename = new Map<string, string>();

  for (const entry of catalog.values()) {
    let anyForArea = false;
    if (entry.hasTypesFile) {
      const p = joinDirFile(entry.outDir, `${entry.areaName}.types${entry.fileSuffix}`);
      filePathByBasename.set(`${entry.areaName}.types${entry.fileSuffix}`, p);
      pendingTypes.push(buildPendingTypesFile(entry, catalog, p, fnCase, skipRuntimeShake));
      anyForArea = true;
    }
    if (entry.hasRulesFile) {
      const p = joinDirFile(entry.outDir, `${entry.areaName}.rules${entry.fileSuffix}`);
      filePathByBasename.set(`${entry.areaName}.rules${entry.fileSuffix}`, p);
      pendingRules.push(buildPendingRulesFile(entry, catalog, p, fnCase));
      anyForArea = true;
    }
    if (entry.hasTransitionsFile) {
      const p = joinDirFile(entry.outDir, `${entry.areaName}.transitions${entry.fileSuffix}`);
      const trRaw = emitRowTransitionBody(
        entry.rowActions,
        entry.area,
        entry.program,
        entry.localEntities,
        entry.wireCtx,
        entry.oracleCtx,
        entry.meta,
        fnCase,
      );
      const inlineRules = treeShakeInternalBlocks(trRaw.join('\n'), collectInlineRuleBlocksForMissingRules(entry, catalog));
      const trBody = inlineRules.length > 0 ? [...trRaw, ...inlineRules] : trRaw;
      const importLines = buildModularImportLines(entry, catalog, importsCfg, trBody.join('\n'), 'transitions');
      immediateFiles.push({
        path: p,
        content: [`// Generated by Canon — ${entry.areaName} Pure Row Transitions (do not edit).`, '', ...importLines, ...trBody].join(
          '\n',
        ),
      });
      anyForArea = true;
    }
    if (entry.hasMachineFile) {
      const p = joinDirFile(entry.outDir, `${entry.areaName}.machine${entry.fileSuffix}`);
      immediateFiles.push({ path: p, content: emitAreaMachineFile(entry, catalog, importsCfg, entry.hasTypesFile) });
      anyForArea = true;
    }
    if (anyForArea && !runtimeRoots.has(entry.runtimeDir)) {
      runtimeRoots.set(entry.runtimeDir, joinDirFile(entry.runtimeDir, `_runtime${entry.fileSuffix}`));
    }
  }

  const importedByFile = new Map<string, Set<string>>();
  for (const f of immediateFiles) recordModularImports(f.path, f.content, importedByFile, filePathByBasename);

  // Two-pass finalization for rules + preliminary types pass so cross-area rule & type->rule imports prevent premature fn_* inlining/unexporting.
  const prelimRules = pendingRules.map(pr =>
    finalizePendingRulesFile(pr, catalog, importsCfg, importedByFile.get(pr.path) ?? new Set(), skipRuntimeShake),
  );
  for (const f of prelimRules) recordModularImports(f.path, f.content, importedByFile, filePathByBasename);
  for (let pass = 0; pass <= pendingTypes.length; pass++) {
    const preTypes = pendingTypes.map(pt =>
      finalizePendingTypesFile(pt, catalog, importsCfg, importedByFile.get(pt.path) ?? new Set(), skipRuntimeShake),
    );
    let added = false;
    for (const f of preTypes) {
      if (recordModularImports(f.path, f.content, importedByFile, filePathByBasename)) added = true;
    }
    if (!added) break;
  }
  const finalRules = pendingRules.map(pr =>
    finalizePendingRulesFile(pr, catalog, importsCfg, importedByFile.get(pr.path) ?? new Set(), skipRuntimeShake),
  );

  // Rebuild non-type cross-imports cleanly from finalRules + immediateFiles, then iterate types to fixed point.
  importedByFile.clear();
  for (const f of [...immediateFiles, ...finalRules]) {
    recordModularImports(f.path, f.content, importedByFile, filePathByBasename);
  }
  let finalTypes: EmittedFile[] = [];
  for (let pass = 0; pass <= pendingTypes.length; pass++) {
    finalTypes = pendingTypes.map(pt =>
      finalizePendingTypesFile(pt, catalog, importsCfg, importedByFile.get(pt.path) ?? new Set(), skipRuntimeShake),
    );
    let added = false;
    for (const f of finalTypes) {
      if (recordModularImports(f.path, f.content, importedByFile, filePathByBasename)) added = true;
    }
    if (!added) break;
  }

  const shakeMode = tsAppRuntimeShakePolicy(skipRuntimeShake);
  const decimalRuntime = tsAppCfg?.decimal_runtime ?? 'builtin';
  const runtimeFiles: EmittedFile[] = [...runtimeRoots.entries()].map(([rtDir, rtPath]) => {
    const used = importedByFile.get(rtPath) ?? new Set<string>();
    if (ensureCanonResultForRoots?.has(rtDir)) used.add('CanonResult');
    return { path: rtPath, content: emitTsAppSharedRuntime(shakeMode === 'emit_full_runtime' ? undefined : used, decimalRuntime) };
  });

  const emittedMap = new Map<string, EmittedFile>();
  for (const f of [...runtimeFiles, ...finalTypes, ...finalRules, ...immediateFiles]) emittedMap.set(f.path, f);

  const ordered: EmittedFile[] = [];
  const emittedRt = new Set<string>();
  for (const entry of catalog.values()) {
    const rtPath = runtimeRoots.get(entry.runtimeDir);
    if (rtPath !== undefined && !emittedRt.has(entry.runtimeDir) && emittedMap.has(rtPath)) {
      emittedRt.add(entry.runtimeDir);
      ordered.push(emittedMap.get(rtPath)!);
    }
    for (const suffix of ['types', 'rules', 'transitions', 'machine']) {
      const p = joinDirFile(entry.outDir, `${entry.areaName}.${suffix}${entry.fileSuffix}`);
      const f = emittedMap.get(p);
      if (f !== undefined) ordered.push(f);
    }
  }
  return ordered;
}
