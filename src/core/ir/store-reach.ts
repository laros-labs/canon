/**
 * Shared transitive call-graph walker for StorePort emitters (TS, Python, Rust).
 * Collects reachable non-ghost `rule`/`grid` helpers across local and imported areas
 * and assigns collision-free helper stems when a cross-area rule shares a local name.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { AreaEnv } from '../env-state.ts';
import { unwrapType } from '../types.ts';
import type { IrAction, IrArea, IrExpr, IrPreEffect, IrProgram, IrQuery, IrRule } from './types.ts';
import { visitIrEffectTree, visitIrExpr } from './visit.ts';

export interface StoreReachableRule {
  readonly key: string;
  readonly stem: string;
  readonly rule: IrRule;
}

export interface StoreReachableCallables {
  readonly rules: readonly StoreReachableRule[];
  readonly queries: readonly IrQuery[];
  readonly stemByKey: ReadonlyMap<string, string>;
}

/** Returns `true` when `area` declares at least one local keyed `entity` (making it a StorePort area). */
export function areaHasKeyedEntity(area: AreaEnv): boolean {
  for (const t of area.types.values()) {
    if (t.area !== area.areaName) continue;
    const u = unwrapType(t.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) return true;
  }
  return false;
}

/** Returns the collision-free StorePort helper stem for `rule` inside `ownerAreaName`. */
export function storeRuleHelperStem(ownerAreaName: string, rule: Pick<IrRule, 'area' | 'name'>): string {
  return rule.area === ownerAreaName ? rule.name : `${rule.area}__${rule.name}`;
}

/**
 * Walks transitive non-ghost `rule`/`grid` calls and local helper `query` calls reachable
 * from `rootActions`/`rootQueries` (defaulting to all actions/queries on `irArea`).
 */
export function collectStoreReachableCallables(
  irArea: IrArea,
  irProgram: IrProgram,
  options?: {
    readonly rootActions?: readonly IrAction[];
    readonly rootQueries?: readonly IrQuery[];
  },
): StoreReachableCallables {
  const rootActions = options?.rootActions ?? irArea.actions;
  const rootQueries = options?.rootQueries ?? irArea.queries;

  const seenRules = new Set<string>();
  const seenQueries = new Set<string>();
  const rules: StoreReachableRule[] = [];
  const stemByKey = new Map<string, string>();
  const pendingRules: IrRule[] = [];
  const pendingQueries: IrQuery[] = [...rootQueries];
  const queries: IrQuery[] = [...rootQueries];
  for (const q of rootQueries) seenQueries.add(q.name);

  const record = (node: IrExpr): void => {
    if (node.kind !== 'call') return;
    const nm = node.target.name;
    if (node.target.kind === 'rule' || node.target.kind === 'grid') {
      const targetAreaName = node.target.area ?? irArea.areaName;
      const targetArea = irProgram.areas.get(targetAreaName);
      const found = targetArea?.rulesByName.get(nm);
      if (found === undefined || found.isGhost) return;
      const key = `${found.area}::${found.name}`;
      if (seenRules.has(key)) return;
      seenRules.add(key);
      const stem = storeRuleHelperStem(irArea.areaName, found);
      stemByKey.set(key, stem);
      rules.push({ key, stem, rule: found });
      pendingRules.push(found);
      return;
    }
    if (node.target.kind === 'query' && (node.target.area === undefined || node.target.area === irArea.areaName)) {
      const q = irArea.queriesByName.get(nm);
      if (q === undefined || seenQueries.has(nm)) return;
      seenQueries.add(nm);
      queries.push(q);
      pendingQueries.push(q);
    }
  };

  const walkPreEffects = (pes: readonly IrPreEffect[]): void => {
    for (const pe of pes) {
      switch (pe.kind) {
        case 'let_expr':
          visitIrExpr(pe.value, record);
          break;
        case 'refuse':
          visitIrExpr(pe.condition, record);
          visitIrExpr(pe.errorExpr, record);
          break;
        case 'create':
          if (pe.when !== undefined) visitIrExpr(pe.when, record);
          for (const f of pe.fields) visitIrExpr(f.value, record);
          break;
        case 'create_each':
          visitIrExpr(pe.iter, record);
          for (const f of pe.fields) visitIrExpr(f.value, record);
          break;
        case 'choose':
          if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, record);
          if (pe.where !== undefined) visitIrExpr(pe.where, record);
          break;
      }
    }
  };

  for (const act of rootActions) {
    for (const req of act.requires) visitIrExpr(req, record);
    walkPreEffects(act.preEffects);
    visitIrEffectTree(act.effects, eff => {
      if (eff.kind === 'assign_state' || eff.kind === 'assign_entity') visitIrExpr(eff.value, record);
      else if (eff.kind === 'block') {
        for (const b of eff.bindings) visitIrExpr(b.value, record);
      } else if (eff.kind === 'if') visitIrExpr(eff.condition, record);
      else if (eff.kind === 'for_each' && eff.where !== undefined) visitIrExpr(eff.where, record);
      else if (eff.kind === 'for_each_in') visitIrExpr(eff.iter, record);
    });
    if (act.returnExpr !== undefined) visitIrExpr(act.returnExpr, record);
  }

  while (pendingQueries.length > 0 || pendingRules.length > 0) {
    while (pendingQueries.length > 0) {
      const q = pendingQueries.pop()!;
      for (const req of q.requires) visitIrExpr(req, record);
      walkPreEffects(q.preEffects);
      if (q.returnExpr !== undefined) visitIrExpr(q.returnExpr, record);
    }
    while (pendingRules.length > 0) {
      const r = pendingRules.pop()!;
      if (r.body.kind === 'expr') {
        visitIrExpr(r.body.expr, record);
      } else {
        for (const sk of r.body.skips) visitIrExpr(sk.condition, record);
        for (const br of r.body.branches) {
          if (br.condition !== undefined) visitIrExpr(br.condition, record);
          if (br.outcome.kind === 'expr') visitIrExpr(br.outcome.expr, record);
        }
        if (r.body.otherwise !== undefined && r.body.otherwise.kind === 'expr') {
          visitIrExpr(r.body.otherwise.expr, record);
        }
      }
    }
  }

  return { rules, queries, stemByKey };
}
