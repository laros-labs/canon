import type { CanonConfig } from '../config.ts';
import { diffPrograms } from '../diff.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExpr } from '../ir/types.ts';
import type { TargetReuseSuggestion } from '../target.ts';
import { compareCodePoints } from '../tokens.ts';
import { formatSemType, type SemType } from '../types.ts';
import { collectTaskReferencedAreas } from './resolve.ts';
import { collectDomainTypeKeys, collectTaskDomainTypes, isAreaImportLegalForAny, typeMentionsAnyDomainKey } from './reuse.ts';
import { collectCalledTargetsFromIr } from './reuse-ir.ts';
import type { TaskContractFile } from './types.ts';
import { expandAllowCodeMatchers } from './verify-diff.ts';

export interface ReuseBriefSpecItem {
  readonly kind: 'rule' | 'grid' | 'check' | 'query' | 'binds_fn' | 'type';
  readonly area: string;
  readonly symbol: string;
  readonly signature: string;
  readonly useHint: string;
  readonly importHint?: string;
}

export interface TaskReuseBrief {
  readonly targetAreas: readonly string[];
  readonly domainTypes: readonly string[];
  readonly specItems: readonly ReuseBriefSpecItem[];
  readonly targetItems: readonly TargetReuseSuggestion[];
  readonly text: string;
}

export interface TaskContextBriefOptions {
  /** Include all referenced areas (including `verify.areas`) and disable focused caps. */
  readonly all?: boolean;
  /** Optional base program so changed declarations contribute to focused types/symbols. */
  readonly baseProgram?: ProgramEnv;
  /** Optional HEAD manifest config for ownership selector matching. */
  readonly config?: CanonConfig;
  /** Optional baseline manifest config so selectors evaluate against locked baseline `[code_areas]`. */
  readonly baseConfig?: CanonConfig;
  /** Maximum spec items shown in focused mode (defaults to 40). */
  readonly maxSpecItems?: number;
  /** Maximum target code items shown in focused mode (defaults to 25). */
  readonly maxTargetItems?: number;
}

const DEFAULT_MAX_SPEC_ITEMS = 40;
const DEFAULT_MAX_TARGET_ITEMS = 25;

function addSymbolTypes(area: AreaEnv, symbol: string, keys: Set<string>, names: Set<string>): void {
  if (symbol === 'state') {
    for (const sf of area.stateFields.values()) collectDomainTypeKeys(sf.type, keys, names);
    return;
  }
  const c = area.callables.get(symbol);
  if (c !== undefined) {
    for (const p of c.params) collectDomainTypeKeys(p.type, keys, names);
    if ('returnType' in c) collectDomainTypeKeys(c.returnType, keys, names);
    if ('errorType' in c && c.errorType.kind !== 'never') collectDomainTypeKeys(c.errorType, keys, names);
  }
  const te = area.types.get(symbol);
  if (te !== undefined) collectDomainTypeKeys(te.semType, keys, names);
}

function collectFocusContext(
  contract: TaskContractFile,
  program: ProgramEnv,
  editAreas: readonly AreaEnv[],
  baseProgram?: ProgramEnv,
): {
  readonly explicitRefs: Set<string>;
  readonly mustReuseRefs: Set<string>;
  readonly focusKeys: Set<string>;
  readonly focusNames: Set<string>;
} {
  const explicitRefs = new Set<string>();
  const mustReuseRefs = new Set<string>();
  const focusKeys = new Set<string>();
  const focusNames = new Set<string>();

  for (const item of contract.scope.allowSpec) {
    if (item.kind === 'symbol') explicitRefs.add(`${item.area}::${item.symbol}`);
  }
  for (const ref of contract.expectDiff.mustReuse) {
    const k = `${ref.area}::${ref.symbol}`;
    explicitRefs.add(k);
    mustReuseRefs.add(k);
  }
  for (const ref of [...contract.expectDiff.mustModify, ...contract.expectDiff.mustAdd, ...contract.expectDiff.allowWeaken]) {
    explicitRefs.add(`${ref.area}::${ref.symbol}`);
  }

  for (const entry of contract.repro) {
    if (entry.kind === 'law') {
      explicitRefs.add(`${entry.area}::${entry.lawName}`);
      continue;
    }
    const area = program.areas.get(entry.area);
    if (area === undefined) continue;
    const ir = getOrLowerArea(area, program);
    const irEx = ir.examples.find(e => e.name === entry.exampleName);
    if (irEx === undefined) continue;
    for (const g of irEx.givens) {
      if (g.kind === 'given_fn') continue;
      if (g.kind === 'create') {
        explicitRefs.add(`${g.entityArea}::${g.entityName}`);
        collectDomainTypeKeys(g.entityType, focusKeys, focusNames);
      } else {
        collectDomainTypeKeys(g.type, focusKeys, focusNames);
        if (g.kind === 'assigned' || g.kind === 'state') collectCalledTargetsFromIr(entry.area, explicitRefs, { exprs: [g.value] });
      }
    }
    const exprs: IrExpr[] = [];
    for (const st of irEx.stmts) {
      if (st.kind === 'step') {
        explicitRefs.add(`${st.actionArea ?? entry.area}::${st.actionName}`);
        exprs.push(...st.args);
      } else if (st.kind === 'let') {
        collectDomainTypeKeys(st.type, focusKeys, focusNames);
        exprs.push(st.value);
      } else {
        exprs.push(st.expr);
      }
    }
    collectCalledTargetsFromIr(entry.area, explicitRefs, { exprs });
  }

  if (baseProgram !== undefined) {
    const diff = diffPrograms(baseProgram, program);
    for (const sym of diff.changed_symbols) {
      if (sym.change !== 'removed' && sym.kind !== 'area_header') {
        explicitRefs.add(`${sym.area}::${sym.name}`);
      }
    }
  }

  for (const key of explicitRefs) {
    const sep = key.indexOf('::');
    if (sep <= 0) continue;
    const area = program.areas.get(key.slice(0, sep));
    if (area !== undefined) addSymbolTypes(area, key.slice(sep + 2), focusKeys, focusNames);
  }

  if (focusKeys.size === 0) {
    const explicitAreas = new Set<string>();
    for (const ref of explicitRefs) {
      const sep = ref.indexOf('::');
      if (sep > 0) explicitAreas.add(ref.slice(0, sep));
    }
    for (const item of contract.scope.allowSpec) explicitAreas.add(item.area);
    for (const r of contract.repro) explicitAreas.add(r.area);
    const filtered = explicitAreas.size > 0 ? editAreas.filter(a => explicitAreas.has(a.areaName)) : editAreas;
    const fallbackAreas = filtered.length > 0 ? filtered : editAreas;
    for (const area of fallbackAreas) {
      for (const te of area.types.values()) collectDomainTypeKeys(te.semType, focusKeys, focusNames);
      for (const sf of area.stateFields.values()) collectDomainTypeKeys(sf.type, focusKeys, focusNames);
    }
  }

  return { explicitRefs, mustReuseRefs, focusKeys, focusNames };
}

function collectSpecCandidateItems(
  program: ProgramEnv,
  targetAreas: readonly AreaEnv[],
  keys: ReadonlySet<string>,
  options: {
    readonly includeAll: boolean;
    readonly editAreaSet: ReadonlySet<string>;
    readonly explicitRefs: ReadonlySet<string>;
    readonly mustReuseRefs: ReadonlySet<string>;
  },
): { readonly item: ReuseBriefSpecItem; readonly score: number }[] {
  const out: { readonly item: ReuseBriefSpecItem; readonly score: number }[] = [];
  const seen = new Set<string>();

  for (const area of program.areaOrder) {
    for (const te of area.types.values()) {
      if (!isAreaImportLegalForAny(area.areaName, targetAreas, false)) continue;
      const k = `${area.areaName}::${te.name}`;
      const relevant = options.explicitRefs.has(k) || keys.has(k) || typeMentionsAnyDomainKey(te.semType, keys);
      if (!relevant && !(options.includeAll && keys.size === 0)) continue;
      if (seen.has(`type:${k}`)) continue;
      seen.add(`type:${k}`);
      const score = options.mustReuseRefs.has(k) || options.explicitRefs.has(k) ? 3 : 2;
      out.push({
        score,
        item: {
          kind: 'type',
          area: area.areaName,
          symbol: te.name,
          signature: `${te.semType.kind} ${te.name}`,
          useHint: `use ${area.areaName}::${te.name}`,
        },
      });
    }

    const bindsByFn = new Map<string, { readonly module: string; readonly exportName: string }>();
    for (const cl of area.header.clauses) {
      if (cl.kind === 'binds_fn') {
        bindsByFn.set(cl.name.name, { module: cl.endpoint.module.value, exportName: cl.endpoint.exportName.name });
      }
    }

    for (const c of area.callables.values()) {
      if (c.kind === 'action' || c.kind === 'effect') continue;
      const isStateReader = c.kind === 'query' || c.purity === 'state_reader';
      if (!isAreaImportLegalForAny(area.areaName, targetAreas, isStateReader)) continue;
      const retType: SemType = 'returnType' in c ? c.returnType : { kind: 'result', ok: { kind: 'unit' }, err: c.errorType };
      const key = `${area.areaName}::${c.name}`;
      const mentions =
        keys.size === 0 || c.params.some(p => typeMentionsAnyDomainKey(p.type, keys)) || typeMentionsAnyDomainKey(retType, keys);
      const isExplicit = options.mustReuseRefs.has(key) || options.explicitRefs.has(key);
      const isEditBinds = c.kind === 'binds_fn' && options.editAreaSet.has(area.areaName);
      if (!isExplicit && !isEditBinds && !mentions) continue;
      if (seen.has(`call:${key}`)) continue;
      seen.add(`call:${key}`);
      const sigParams = c.params.map(p => `${p.name}: ${formatSemType(p.type)}`).join(', ');
      const sig = `${c.name}(${sigParams}) -> ${formatSemType(retType)}`;
      const bound = bindsByFn.get(c.name);
      const score = isExplicit || isEditBinds ? 3 : mentions ? 2 : 1;
      out.push({
        score,
        item: {
          kind: c.kind === 'binds_fn' ? 'binds_fn' : c.kind,
          area: area.areaName,
          symbol: c.name,
          signature: sig,
          useHint: `use ${area.areaName}::${c.name}`,
          ...(bound !== undefined ? { importHint: `import { ${bound.exportName} } from "${bound.module}"` } : {}),
        },
      });
    }
  }
  return out;
}

/** Builds a type-directed Hoogle-style Reuse Brief (focused by default, full catalog with `all: true`). */
export function buildTaskReuseBrief(
  contract: TaskContractFile,
  program: ProgramEnv,
  targetItems: readonly TargetReuseSuggestion[] = [],
  options?: TaskContextBriefOptions,
): TaskReuseBrief {
  const showAll = options?.all === true;
  const fullDomain = collectTaskDomainTypes(contract, program);
  const rawEditAreaNames = collectTaskReferencedAreas(contract, false);
  const editAreaNames = rawEditAreaNames.length > 0 ? rawEditAreaNames : collectTaskReferencedAreas(contract);
  const editAreas = editAreaNames.map(n => program.areas.get(n)).filter((a): a is AreaEnv => a !== undefined);
  const effectiveTargets = showAll || editAreas.length === 0 ? fullDomain.targetAreas : editAreas;
  const focus = collectFocusContext(contract, program, effectiveTargets, options?.baseProgram);
  const activeKeys = showAll ? fullDomain.keys : focus.focusKeys;
  const activeNames = showAll ? fullDomain.names : focus.focusNames;
  const editAreaSet = new Set(effectiveTargets.map(a => a.areaName));

  const rankedSpecs = collectSpecCandidateItems(program, effectiveTargets, activeKeys, {
    includeAll: showAll,
    editAreaSet,
    explicitRefs: focus.explicitRefs,
    mustReuseRefs: focus.mustReuseRefs,
  });

  if (showAll) {
    rankedSpecs.sort((a, b) => compareCodePoints(a.item.area, b.item.area) || compareCodePoints(a.item.symbol, b.item.symbol));
  } else {
    rankedSpecs.sort(
      (a, b) => b.score - a.score || compareCodePoints(a.item.area, b.item.area) || compareCodePoints(a.item.symbol, b.item.symbol),
    );
  }

  const maxSpecs = showAll ? Number.POSITIVE_INFINITY : (options?.maxSpecItems ?? DEFAULT_MAX_SPEC_ITEMS);
  const keptSpecs = rankedSpecs.slice(0, maxSpecs).map(e => e.item);
  const allSpecCount = showAll
    ? keptSpecs.length
    : collectSpecCandidateItems(program, fullDomain.targetAreas, fullDomain.keys, {
        includeAll: true,
        editAreaSet,
        explicitRefs: focus.explicitRefs,
        mustReuseRefs: focus.mustReuseRefs,
      }).length;
  const omittedSpecs = Math.max(0, allSpecCount - keptSpecs.length);

  const allowCodeMatchers = expandAllowCodeMatchers(contract, program, options?.config, options?.baseProgram, options?.baseConfig);
  const rankedTarget = targetItems.map(item => {
    const inAllowCode = allowCodeMatchers.some(m => m(item.file));
    const matchesFocusType = item.matchedTypes.some(t => activeNames.has(t));
    const score = inAllowCode ? 3 : matchesFocusType ? 2 : 1;
    return { item, score };
  });
  const filteredTarget = !showAll && activeNames.size > 0 ? rankedTarget.filter(entry => entry.score >= 2) : rankedTarget;
  if (!showAll) {
    filteredTarget.sort(
      (a, b) => b.score - a.score || compareCodePoints(a.item.file, b.item.file) || compareCodePoints(a.item.exportName, b.item.exportName),
    );
  }
  const maxTarget = showAll ? Number.POSITIVE_INFINITY : (options?.maxTargetItems ?? DEFAULT_MAX_TARGET_ITEMS);
  const keptTarget = filteredTarget.slice(0, maxTarget).map(e => e.item);
  const omittedTarget = Math.max(0, targetItems.length - keptTarget.length);

  const domainTypes = [...activeNames].sort(compareCodePoints);
  const lines: string[] = [`Reuse Brief for "${contract.title}" (${contract.mode}${showAll ? ', all' : ''}):`];
  lines.push(`  Target areas: ${effectiveTargets.map(a => a.areaName).join(', ') || '(none)'}`);
  lines.push(`  Domain types: ${domainTypes.join(', ') || '(none)'}`);
  if (keptSpecs.length > 0) {
    lines.push('  Spec symbols:');
    for (const item of keptSpecs) {
      const imp = item.importHint !== undefined ? ` | ${item.importHint}` : '';
      lines.push(`    - ${item.useHint}: ${item.signature}${imp}`);
    }
  }
  if (omittedSpecs > 0) {
    lines.push(`  ... (${omittedSpecs} other workspace declaration(s) omitted; run \`canon task context --all\` for full catalog)`);
  }
  if (keptTarget.length > 0) {
    lines.push('  Target code exports:');
    for (const item of keptTarget) {
      const imp = item.importHint ?? `import { ${item.exportName} } from "${item.file}"`;
      lines.push(`    - ${imp}: ${item.signature}`);
    }
  }
  if (omittedTarget > 0) {
    lines.push(`  ... (${omittedTarget} other target export(s) omitted; run \`canon task context --all\` for full catalog)`);
  }

  return {
    targetAreas: effectiveTargets.map(a => a.areaName),
    domainTypes,
    specItems: keptSpecs,
    targetItems: keptTarget,
    text: lines.join('\n'),
  };
}
