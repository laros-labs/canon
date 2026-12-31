/**
 * Target-agnostic workflow rule dependency planner shared across TS/JS, Python, and Rust.
 *
 * Pure module (zero `node:*`, `bun:*`, or `typescript` imports).
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrRule, IrWorkflowStmt } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { collectWorkflowExprDeps, type WorkflowDepsPlan, type WorkflowRuleRef, type WorkflowStateFieldRef } from './types.ts';

export interface ResolvedWorkflowRuleCall {
  readonly ident: string;
  readonly needsState: boolean;
  readonly stateKeys: readonly string[];
}

export interface InlinedWorkflowRule {
  readonly irRule: IrRule;
  readonly ident: string;
  readonly stateFields: Map<string, WorkflowStateFieldRef>;
  readonly needsState: boolean;
}

export interface WorkflowRulePlanOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly targetLabel: string;
  readonly formatAliasIdent: (ownerArea: string, name: string) => string;
  readonly formatExportName: (name: string) => string;
  readonly resolveModulePath?: (ownerArea: string) => string | undefined;
  readonly isExportedFromRules?: (ownerArea: string, exportName: string) => boolean;
  readonly throwOnMissing?: boolean;
}

export interface ResolvedWorkflowRulePlan {
  readonly ruleCalls: Map<string, ResolvedWorkflowRuleCall>;
  readonly importsByModule: Map<string, string[]>;
  readonly inlineRules: InlinedWorkflowRule[];
  readonly extraTypes: SemType[];
  readonly stateByRuleKey: Map<string, Map<string, WorkflowStateFieldRef>>;
}

/** Collects referenced rule calls and `state_field` reads from an `IrRule` body. */
export function collectRuleBodyDeps(irRule: IrRule, out: Pick<WorkflowDepsPlan, 'rules' | 'stateFields'>): void {
  if (irRule.body.kind === 'expr') {
    collectWorkflowExprDeps(irRule.body.expr, out, irRule.area);
    return;
  }
  for (const br of irRule.body.branches) {
    if (br.condition !== undefined) collectWorkflowExprDeps(br.condition, out, irRule.area);
    if (br.outcome.kind === 'expr') collectWorkflowExprDeps(br.outcome.expr, out, irRule.area);
  }
  if (irRule.body.otherwise?.kind === 'expr') collectWorkflowExprDeps(irRule.body.otherwise.expr, out, irRule.area);
}

function sortedStateKeys(stateFields: ReadonlyMap<string, WorkflowStateFieldRef>): string[] {
  return [...stateFields.values()].sort((a, b) => a.key.localeCompare(b.key)).map(sf => sf.key);
}

/** Collects `Result` error types from unbound `wf_step_action` statements (including nested `wf_if`). */
export function collectUnboundResultActionErrors(stmts: readonly IrWorkflowStmt[], out: SemType[]): void {
  for (const s of stmts) {
    if (s.kind === 'wf_step_action' && s.bind === undefined) {
      const u = unwrapType(s.resultType);
      if (u.kind === 'result') out.push(u.err);
    } else if (s.kind === 'wf_if') {
      collectUnboundResultActionErrors(s.thenStmts, out);
      collectUnboundResultActionErrors(s.elseStmts, out);
    } else if (s.kind === 'wf_match') {
      for (const arm of s.arms) collectUnboundResultActionErrors(arm.stmts, out);
    } else if (s.kind === 'wf_for') {
      collectUnboundResultActionErrors(s.body, out);
    }
  }
}

/** Builds a target rule-module path resolver covering both local and cross-area rules. */
export function makeWorkflowModulePathResolver(
  areaName: string,
  importRulesFrom?: string,
  resolveCrossAreaRulesFrom?: (ownerArea: string) => string | undefined,
): (ownerArea: string) => string | undefined {
  return ownerArea =>
    ownerArea === areaName && importRulesFrom !== undefined ? importRulesFrom : resolveCrossAreaRulesFrom?.(ownerArea);
}

function mergeRuleStateFields(
  target: Map<string, WorkflowStateFieldRef>,
  rules: Iterable<WorkflowRuleRef>,
  defaultArea: string,
  stateByRuleKey: ReadonlyMap<string, ReadonlyMap<string, WorkflowStateFieldRef>>,
): boolean {
  let added = false;
  for (const ref of rules) {
    const childState = stateByRuleKey.get(`${ref.area || defaultArea}::${ref.name}`);
    if (childState === undefined) continue;
    for (const [sfKey, sf] of childState) {
      if (!target.has(sfKey)) {
        target.set(sfKey, sf);
        added = true;
      }
    }
  }
  return added;
}

/**
 * Resolves all workflow rule calls (local and cross-area) to target-module imports
 * or inlined private/`state_reader` helpers, propagating transitive `state_field`
 * reads back onto both caller rules and each workflow's `WorkflowDepsPlan`.
 */
export function resolveWorkflowRulePlan(
  areaName: string,
  allDeps: readonly WorkflowDepsPlan[],
  options: WorkflowRulePlanOptions,
): ResolvedWorkflowRulePlan {
  const ruleCalls = new Map<string, ResolvedWorkflowRuleCall>();
  const importsByModule = new Map<string, string[]>();
  const inlineRules: {
    irRule: IrRule;
    ident: string;
    stateFields: Map<string, WorkflowStateFieldRef>;
    needsState: boolean;
  }[] = [];
  const extraTypes: SemType[] = [];
  const stateByRuleKey = new Map<string, Map<string, WorkflowStateFieldRef>>();
  const visited = new Set<string>();
  const queue = allDeps.flatMap(d => [...d.rules.values()]);

  while (queue.length > 0) {
    const ref = queue.shift()!;
    const ownerArea = ref.area || areaName;
    const key = `${ownerArea}::${ref.name}`;
    if (visited.has(key)) continue;
    visited.add(key);

    const exportName = options.formatExportName(ref.name);
    const modPath = options.resolveModulePath?.(ownerArea);
    const canImport =
      modPath !== undefined &&
      !ref.isStateReader &&
      (options.isExportedFromRules === undefined || options.isExportedFromRules(ownerArea, exportName));

    if (canImport) {
      const ident = options.formatAliasIdent(ownerArea, ref.name);
      ruleCalls.set(key, { ident, needsState: false, stateKeys: [] });
      const list = importsByModule.get(modPath) ?? [];
      const spec = exportName === ident ? exportName : `${exportName} as ${ident}`;
      if (!list.includes(spec)) list.push(spec);
      importsByModule.set(modPath, list);
      continue;
    }

    const ownerEnv = options.program?.areas.get(ownerArea) ?? (ownerArea === areaName ? options.area : undefined);
    if (ownerEnv !== undefined && options.program !== undefined) {
      const irOwner = getOrLowerArea(ownerEnv, options.program);
      const irRule = irOwner.rules.find(r => r.name === ref.name);
      if (irRule !== undefined) {
        const ident = options.formatAliasIdent(ownerArea, ref.name);
        const subDeps: Pick<WorkflowDepsPlan, 'rules' | 'stateFields'> = { rules: new Map(), stateFields: new Map() };
        collectRuleBodyDeps(irRule, subDeps);
        const needsState = irRule.purity === 'state_reader' || subDeps.stateFields.size > 0;
        ruleCalls.set(key, { ident, needsState, stateKeys: sortedStateKeys(subDeps.stateFields) });
        for (const p of irRule.params) extraTypes.push(p.type);
        extraTypes.push(irRule.returnType);
        stateByRuleKey.set(key, subDeps.stateFields);
        inlineRules.push({ irRule, ident, stateFields: subDeps.stateFields, needsState });
        for (const sub of subDeps.rules.values()) queue.push(sub);
        continue;
      }
      if (options.isExportedFromRules !== undefined || ref.kind === 'binds_fn' || options.throwOnMissing === true) {
        throw new Error(`Cannot resolve workflow rule call "${key}" (${ref.kind}) in ${options.targetLabel}.`);
      }
    } else if (options.throwOnMissing === true) {
      throw new Error(`Cannot resolve workflow rule call "${key}" (${ref.kind}) in ${options.targetLabel}.`);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const ir of inlineRules) {
      const sub: Pick<WorkflowDepsPlan, 'rules' | 'stateFields'> = { rules: new Map(), stateFields: new Map() };
      collectRuleBodyDeps(ir.irRule, sub);
      if (mergeRuleStateFields(ir.stateFields, sub.rules.values(), ir.irRule.area, stateByRuleKey)) changed = true;
      if (ir.stateFields.size > 0) {
        const sfKeys = sortedStateKeys(ir.stateFields);
        const rKey = `${ir.irRule.area}::${ir.irRule.name}`;
        const prev = ruleCalls.get(rKey);
        if (!ir.needsState || prev?.stateKeys.join(',') !== sfKeys.join(',')) {
          ir.needsState = true;
          ruleCalls.set(rKey, { ident: ir.ident, needsState: true, stateKeys: sfKeys });
          changed = true;
        }
      }
    }
  }

  for (const wfDeps of allDeps) {
    mergeRuleStateFields(wfDeps.stateFields, wfDeps.rules.values(), areaName, stateByRuleKey);
  }

  return { ruleCalls, importsByModule, inlineRules, extraTypes, stateByRuleKey };
}
