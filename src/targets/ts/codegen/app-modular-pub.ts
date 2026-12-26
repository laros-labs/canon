import { getDeclName } from '../../../core/ast.ts';
import type { TsFamilyCodegenConfig, TsAppExportMode, TsAppSplitKind } from '../../../core/config-codegen.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { lowerExpr } from '../../../core/ir/lower-expr.ts';
import { callableKey, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { createIrWalker } from '../../../core/ir/name-walk.ts';
import type { IrAction, IrArea } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { tsAppExportFilterActive } from '../canon_typescript.rules.canon.ts';
import { isMappedExternalType, isPrivateOfMappedExternalArea } from './dep-external.ts';
import { isLocallyEmittedModularType, type AreaModularEntry } from './app-modular-imports.ts';
import { typeKey } from './names.ts';

export interface AreaPubSurface {
  readonly areaHasPub: boolean;
  readonly pubRules: ReadonlySet<string>;
  readonly pubActions: ReadonlySet<string>;
  readonly pubQueries: ReadonlySet<string>;
  readonly pubTypes: ReadonlySet<string>;
}

/** Collects `pub`-annotated declarations for a single Canon area. */
export function collectAreaPubSurface(area: AreaEnv): AreaPubSurface {
  const pubRules = new Set<string>();
  const pubActions = new Set<string>();
  const pubQueries = new Set<string>();
  const pubTypes = new Set<string>();

  for (const decl of area.spec.decls) {
    if (!('isPub' in decl) || decl.isPub !== true) continue;
    const name = getDeclName(decl);
    switch (decl.kind) {
      case 'RuleDecl':
      case 'GridDecl':
        if (name !== undefined) pubRules.add(name);
        break;
      case 'ActionDecl':
        pubActions.add(decl.name.name);
        break;
      case 'QueryDecl':
        pubQueries.add(decl.name.name);
        break;
      case 'EnumDecl':
        pubTypes.add(decl.name.name);
        for (const sub of decl.subDecls) {
          if (sub.kind === 'subset') pubTypes.add(sub.name.name);
          else for (const arm of sub.arms) pubTypes.add(arm.name.name);
        }
        break;
      case 'LatticeDecl':
      case 'RecordDecl':
      case 'TypeDecl':
      case 'AtomDecl':
      case 'EntityDecl':
        if (name !== undefined) pubTypes.add(name);
        break;
    }
  }

  return {
    areaHasPub: pubRules.size > 0 || pubActions.size > 0 || pubQueries.size > 0 || pubTypes.size > 0,
    pubRules,
    pubActions,
    pubQueries,
    pubTypes,
  };
}

/** Evaluates whether `pub` visibility filtering is active for an area (`ts_app_export_filter_active`). */
export function resolveTsAppExportFilter(exportsMode: TsAppExportMode | undefined, areaHasPub: boolean): boolean {
  return tsAppExportFilterActive(exportsMode === 'pub_only', areaHasPub);
}

function walkActionSurface(
  act: IrAction,
  areaName: string,
  ensureType: (t: SemType) => void,
  walkExpr: (e: Parameters<ReturnType<typeof createIrWalker>['walkExpr']>[0], defArea: string) => void,
  walkEffect: (eff: Parameters<ReturnType<typeof createIrWalker>['walkEffect']>[0], defArea: string) => void,
): void {
  for (const p of act.params) ensureType(p.type);
  ensureType(act.returnType);
  ensureType(act.errorType);
  for (const req of act.requires) walkExpr(req, areaName);
  for (const pe of act.preEffects) {
    if (pe.kind === 'create' || pe.kind === 'create_each') {
      ensureType(pe.entityType);
      if (pe.kind === 'create_each') {
        ensureType(pe.itemType);
        walkExpr(pe.iter, areaName);
      } else if (pe.when !== undefined) {
        walkExpr(pe.when, areaName);
      }
      for (const f of pe.fields) {
        ensureType(f.fieldType);
        walkExpr(f.value, areaName);
      }
    } else if (pe.kind === 'let_expr') {
      ensureType(pe.type);
      if (pe.declaredType !== undefined) ensureType(pe.declaredType);
      walkExpr(pe.value, areaName);
    } else if (pe.kind === 'choose') {
      ensureType(pe.itemType);
      if (pe.declaredType !== undefined) ensureType(pe.declaredType);
      if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
      else walkExpr(pe.domain.iter, areaName);
      if (pe.where !== undefined) walkExpr(pe.where, areaName);
    } else {
      walkExpr(pe.condition, areaName);
      walkExpr(pe.errorExpr, areaName);
    }
  }
  for (const eff of act.effects) walkEffect(eff, areaName);
  if (act.returnExpr !== undefined) walkExpr(act.returnExpr, areaName);
}

function collectLocalExportedRuleFns(entry: AreaModularEntry, allowedRules: ReadonlySet<string> | undefined): ReadonlySet<string> {
  const out = new Set<string>();
  const queued = new Set<string>();
  const queue: string[] = [];
  const enqueueLocal = (aName: string, rName: string): void => {
    if (aName !== entry.areaName) return;
    const isReader = entry.tables.isReaderByKey.get(callableKey(aName, rName));
    if (isReader === true) return;
    const fn = entry.tables.ruleFnByKey.get(callableKey(aName, rName));
    if (fn === undefined || queued.has(rName)) return;
    queued.add(rName);
    out.add(fn);
    queue.push(rName);
  };

  for (const r of entry.tables.rulesToEmit) {
    const isReader = entry.tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
    if (isReader || r.irRule.area !== entry.areaName || r.exportedName === null) continue;
    if (allowedRules === undefined || allowedRules.has(r.irRule.name)) {
      enqueueLocal(r.irRule.area, r.irRule.name);
    }
  }

  const walker = createIrWalker({
    program: entry.program,
    ensureType: () => undefined,
    enqueueRule: enqueueLocal,
    enqueueQuery: () => undefined,
  });
  while (queue.length > 0) {
    const name = queue.shift()!;
    const irRule = entry.irArea.rulesByName.get(name);
    if (irRule !== undefined) walker.walkRule(irRule);
  }
  return out;
}

function createTypeClosureTracker(program: ProgramEnv) {
  const requiredTypeKeys = new Set<string>();
  const visitedTypes = new Set<SemType>();
  const ruleQueue: Array<{ readonly area: string; readonly name: string }> = [];
  const queuedRules = new Set<string>();
  const enqueueRule = (areaName: string, fnName: string): void => {
    const k = callableKey(areaName, fnName);
    if (queuedRules.has(k)) return;
    queuedRules.add(k);
    ruleQueue.push({ area: areaName, name: fnName });
  };

  let walkerRef: ReturnType<typeof createIrWalker>;
  const ensureType = (t: SemType): void => {
    if (visitedTypes.has(t)) return;
    visitedTypes.add(t);
    switch (t.kind) {
      case 'refined_alias': {
        requiredTypeKeys.add(typeKey(t.area, t.name));
        ensureType(t.base);
        const ownerArea = program.areas.get(t.area);
        const te = ownerArea?.types.get(t.name);
        if (ownerArea !== undefined && te?.aliasWhere !== undefined) {
          const whereIr = lowerExpr(te.aliasWhere, { area: ownerArea, program, vars: new Map(), selfType: t.base }, { kind: 'bool' });
          walkerRef.walkExpr(whereIr, t.area);
        }
        return;
      }
      case 'enum':
      case 'lattice':
      case 'opaque':
      case 'subset':
        requiredTypeKeys.add(typeKey(t.area, t.name));
        return;
      case 'tuple':
        for (const el of t.elems) ensureType(el);
        return;
      case 'record':
        if (t.name !== undefined && t.area !== undefined) requiredTypeKeys.add(typeKey(t.area, t.name));
        for (const ft of t.fields.values()) ensureType(ft);
        return;
      case 'union':
        requiredTypeKeys.add(typeKey(t.area, t.name));
        for (const argTs of t.variants.values()) for (const at of argTs) ensureType(at);
        return;
      case 'atom':
        requiredTypeKeys.add(typeKey(t.area, t.name));
        for (const ft of t.fields.values()) ensureType(ft);
        return;
      case 'entity':
        requiredTypeKeys.add(typeKey(t.area, t.name));
        for (const fi of t.fields.values()) ensureType(fi.type);
        return;
      case 'option':
      case 'list':
      case 'set':
        ensureType(t.elem);
        return;
      case 'map':
        ensureType(t.key);
        ensureType(t.value);
        return;
      case 'result':
        ensureType(t.ok);
        ensureType(t.err);
        return;
    }
  };
  walkerRef = createIrWalker({ program, ensureType, enqueueRule, enqueueQuery: () => undefined });
  const drainRules = (): void => {
    while (ruleQueue.length > 0) {
      const item = ruleQueue.shift()!;
      const owner = program.areas.get(item.area);
      const irRule = owner !== undefined ? getOrLowerArea(owner, program).rulesByName.get(item.name) : undefined;
      if (irRule !== undefined) walkerRef.walkRule(irRule);
    }
  };
  return { requiredTypeKeys, ensureType, enqueueRule, walkerRef, drainRules };
}

/** Collects transitively required type keys for standalone (`runtime = "inline"`) `pub`-filtered areas. */
export function collectInlineRequiredTypeKeys(
  area: AreaEnv,
  program: ProgramEnv,
  irArea: IrArea,
  tables: AreaModularEntry['tables'],
  pubSurface: AreaPubSurface,
  includeStateful: boolean,
): ReadonlySet<string> {
  const { requiredTypeKeys, ensureType, enqueueRule, walkerRef, drainRules } = createTypeClosureTracker(program);
  for (const tn of pubSurface.pubTypes) {
    requiredTypeKeys.add(typeKey(area.areaName, tn));
    const te = area.types.get(tn);
    if (te !== undefined) ensureType(te.semType);
  }
  if (includeStateful) {
    for (const td of tables.orderedTypes) {
      requiredTypeKeys.add(typeKey(td.areaName, td.origName));
      ensureType(td.semType);
    }
    walkerRef.walkLocalArea(irArea, area);
    for (const r of tables.rulesToEmit) enqueueRule(r.irRule.area, r.irRule.name);
  } else {
    for (const rName of pubSurface.pubRules) enqueueRule(area.areaName, rName);
  }
  drainRules();
  return requiredTypeKeys;
}

/** Applies `pub` export filtering and computes transitive `types` visibility across the catalog. */
export function applyCatalogPubVisibility(
  entries: readonly AreaModularEntry[],
  splitSet: ReadonlySet<TsAppSplitKind>,
  tsAppCfg?: TsFamilyCodegenConfig,
): readonly AreaModularEntry[] {
  const program = entries[0]?.program;
  if (program === undefined) return entries;
  const { requiredTypeKeys, ensureType, enqueueRule, walkerRef, drainRules } = createTypeClosureTracker(program);

  const prelim = entries.map(entry => {
    const filtered = resolveTsAppExportFilter(tsAppCfg?.exports, entry.pubSurface.areaHasPub);
    const localPureRules = new Set<string>();
    for (const r of entry.tables.rulesToEmit) {
      const isReader = entry.tables.isReaderByKey.get(callableKey(r.irRule.area, r.irRule.name)) ?? r.irRule.purity === 'state_reader';
      if (!isReader && r.irRule.area === entry.areaName && r.exportedName !== null) {
        if (!filtered || entry.pubSurface.pubRules.has(r.irRule.name)) localPureRules.add(r.irRule.name);
      }
    }
    const allowedPublicRules = filtered ? localPureRules : undefined;
    const allowedRowActions = filtered ? entry.rowActions.filter(ra => entry.pubSurface.pubActions.has(ra.action.name)) : entry.rowActions;
    const hasRulesFile = splitSet.has('rules') && localPureRules.size > 0;
    const hasTransitionsFile = splitSet.has('transitions') && allowedRowActions.length > 0;
    const hasMachineFile =
      splitSet.has('machine') &&
      entry.isStateful &&
      (!filtered || entry.pubSurface.pubActions.size > 0 || entry.pubSurface.pubQueries.size > 0);
    const allowedContractActions =
      !filtered || hasMachineFile ? entry.irArea.actions : entry.irArea.actions.filter(a => entry.pubSurface.pubActions.has(a.name));
    const allowedContractQueries =
      !filtered || hasMachineFile ? entry.irArea.queries : entry.irArea.queries.filter(q => entry.pubSurface.pubQueries.has(q.name));
    const exportedRuleFnNames = hasRulesFile ? collectLocalExportedRuleFns(entry, allowedPublicRules) : new Set<string>();

    for (const tn of entry.pubSurface.pubTypes) {
      requiredTypeKeys.add(typeKey(entry.areaName, tn));
      const te = entry.area.types.get(tn);
      if (te !== undefined) ensureType(te.semType);
    }
    if (!filtered || hasMachineFile) {
      for (const td of entry.tables.orderedTypes) {
        requiredTypeKeys.add(typeKey(td.areaName, td.origName));
        ensureType(td.semType);
      }
      walkerRef.walkLocalArea(entry.irArea, entry.area);
      for (const r of entry.tables.rulesToEmit) enqueueRule(r.irRule.area, r.irRule.name);
    } else {
      for (const rName of localPureRules) enqueueRule(entry.areaName, rName);
      const walkedAct = new Set<string>();
      for (const act of [...allowedContractActions, ...allowedRowActions.map(ra => ra.action)]) {
        if (walkedAct.has(act.name)) continue;
        walkedAct.add(act.name);
        walkActionSurface(act, entry.areaName, ensureType, walkerRef.walkExpr, walkerRef.walkEffect);
      }
      for (const q of allowedContractQueries) walkerRef.walkQuery(q);
    }

    return {
      entry,
      filtered,
      allowedPublicRules,
      allowedRowActions,
      hasRulesFile,
      hasTransitionsFile,
      hasMachineFile,
      allowedContractActions,
      allowedContractQueries,
      exportedRuleFnNames,
    };
  });

  drainRules();

  return prelim.map(p => {
    const e = p.entry;
    const isEmittedLocal = (td: OrderedTypeEntry): boolean =>
      (isLocallyEmittedModularType(td, e.areaName, program, tsAppCfg?.imports) ||
        isMappedExternalType(td, e.externalDepExports) ||
        isPrivateOfMappedExternalArea(td, program, tsAppCfg?.imports, e.externalDepExports)) &&
      (!p.filtered || requiredTypeKeys.has(typeKey(td.areaName, td.origName)));
    const emittedLocalCount = e.tables.orderedTypes.filter(isEmittedLocal).length;
    const emittedTypeKeys = p.filtered
      ? new Set(e.tables.orderedTypes.filter(isEmittedLocal).map(td => typeKey(td.areaName, td.origName)))
      : undefined;
    const hasTypesFile =
      splitSet.has('types') &&
      (!p.filtered || emittedLocalCount > 0 || p.allowedContractActions.length > 0 || p.allowedContractQueries.length > 0);
    return {
      ...e,
      filtered: p.filtered,
      allowedPublicRules: p.allowedPublicRules,
      allowedContractActions: p.allowedContractActions,
      allowedContractQueries: p.allowedContractQueries,
      exportedRuleFnNames: p.exportedRuleFnNames,
      emittedTypeKeys,
      hasTypesFile,
      hasRulesFile: p.hasRulesFile,
      hasTransitionsFile: p.hasTransitionsFile,
      hasMachineFile: p.hasMachineFile,
      rowActions: p.allowedRowActions,
    };
  });
}
