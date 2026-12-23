import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrAction, IrEffect, IrExpr } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import { unwrapType } from '../../../core/types.ts';
import { tsAppRowEligible } from '../canon_typescript.rules.canon.ts';

export interface RowEntityParamInfo {
  readonly paramName: string;
  readonly entityName: string;
  readonly entityArea: string;
  readonly handleId: string;
}

export interface RowCreatedVarInfo {
  readonly varName: string;
  readonly entityName: string;
  readonly entityArea: string;
  readonly conditional: boolean;
}

export interface RowActionAnalysis {
  readonly eligible: boolean;
  readonly entityParams: readonly RowEntityParamInfo[];
  readonly mutatedParams: readonly string[];
  readonly destroyedParams: readonly string[];
  readonly createdVars: readonly RowCreatedVarInfo[];
}

function unwrapParens(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
}

function checkBuiltinNode(
  name: string,
  args: readonly IrExpr[],
  allowedLocals: ReadonlySet<string>,
  flags: { usesTableScan: boolean; hopsForeign: boolean },
): void {
  if (name === 'instances' || name === 'all_instances') {
    flags.usesTableScan = true;
  } else if (name === 'live') {
    const arg = args[0] !== undefined ? unwrapParens(args[0]) : undefined;
    if (arg === undefined || arg.kind !== 'local' || !allowedLocals.has(arg.name)) flags.hopsForeign = true;
  }
}

function checkPureRuleSingleHop(
  ruleAreaName: string,
  ruleName: string,
  program: ProgramEnv,
  visited: Set<string>,
  flags: { usesStateField: boolean; usesTableScan: boolean; usesStateReader: boolean; hopsForeign: boolean; hasHole: boolean },
): void {
  const key = `${ruleAreaName}::${ruleName}`;
  if (visited.has(key)) return;
  visited.add(key);
  const owner = program.areas.get(ruleAreaName);
  if (owner === undefined) return;
  const ir = getOrLowerArea(owner, program);
  const rule = ir.rules.find(r => r.name === ruleName);
  if (rule === undefined) return;
  if (rule.purity === 'state_reader') {
    flags.usesStateReader = true;
    return;
  }
  const paramSet = new Set(rule.params.map(p => p.name));
  const checkExpr = (expr: IrExpr): void => {
    visitIrExpr(expr, node => {
      if (node.kind === 'state_field') flags.usesStateField = true;
      else if (node.kind === 'type_ref') flags.usesTableScan = true;
      else if (node.kind === 'builtin') checkBuiltinNode(node.name, node.args, paramSet, flags);
      else if (node.kind === 'hole') flags.hasHole = true;
      else if (node.kind === 'field' && (node.targetKind === 'entity' || node.targetKind === 'atom')) {
        const inner = unwrapParens(node.target);
        if (node.targetKind === 'atom' || inner.kind !== 'local' || !paramSet.has(inner.name)) flags.hopsForeign = true;
      } else if (node.kind === 'call') {
        if (node.target.kind === 'builtin') checkBuiltinNode(node.target.name, node.args, paramSet, flags);
        else if (node.target.isStateReader || node.target.kind === 'query' || node.target.kind === 'binds_fn') flags.usesStateReader = true;
        else if ((node.target.kind === 'rule' || node.target.kind === 'grid') && node.target.area !== undefined) {
          checkPureRuleSingleHop(node.target.area, node.target.name, program, visited, flags);
        }
      }
    });
  };
  if (rule.body.kind === 'expr') checkExpr(rule.body.expr);
  else {
    for (const s of rule.body.skips) checkExpr(s.condition);
    for (const b of rule.body.branches) {
      if (b.condition !== undefined) checkExpr(b.condition);
      if (b.outcome.kind === 'expr') checkExpr(b.outcome.expr);
      else flags.hasHole = true;
    }
    if (rule.body.otherwise !== undefined) {
      if (rule.body.otherwise.kind === 'expr') checkExpr(rule.body.otherwise.expr);
      else flags.hasHole = true;
    }
  }
}

/**
 * Determines whether `act` touches only passed parameter entity rows or locally created rows
 * (no `state.*` fields, whole-table scans, `choose`, state-readers, or multi-hop pointer reads).
 */
export function analyzeRowLevelAction(act: IrAction, area: AreaEnv, program: ProgramEnv): RowActionAnalysis {
  const countsByEntity = new Map<string, number>();
  const entityParams: RowEntityParamInfo[] = [];
  const entityParamMap = new Map<string, RowEntityParamInfo>();
  for (const p of act.params) {
    const u = unwrapType(p.type);
    if (u.kind !== 'entity') continue;
    const nextN = (countsByEntity.get(`${u.area}::${u.name}`) ?? 0) + 1;
    countsByEntity.set(`${u.area}::${u.name}`, nextN);
    const info: RowEntityParamInfo = { paramName: p.name, entityName: u.name, entityArea: u.area, handleId: `${u.name}#${nextN}` };
    entityParams.push(info);
    entityParamMap.set(p.name, info);
  }

  const createdVars: RowCreatedVarInfo[] = [];
  const createdVarSet = new Set<string>();
  const flags = {
    usesStateField: false,
    usesTableScan: false,
    usesChoose: act.hasChoose,
    usesStateReader: false,
    hopsForeign: false,
    hasHole: false,
  };
  const visitedRules = new Set<string>();
  const allowedTargets = (): Set<string> => new Set([...entityParamMap.keys(), ...createdVarSet]);

  const scanExpr = (expr: IrExpr): void => {
    const targets = allowedTargets();
    visitIrExpr(expr, node => {
      if (node.kind === 'state_field') flags.usesStateField = true;
      else if (node.kind === 'type_ref') flags.usesTableScan = true;
      else if (node.kind === 'builtin') checkBuiltinNode(node.name, node.args, targets, flags);
      else if (node.kind === 'hole') {
        flags.hasHole = true;
      } else if (node.kind === 'field' && (node.targetKind === 'entity' || node.targetKind === 'atom')) {
        const inner = unwrapParens(node.target);
        if (node.targetKind === 'atom' || inner.kind !== 'local' || !targets.has(inner.name)) {
          flags.hopsForeign = true;
        }
      } else if (node.kind === 'call') {
        if (node.target.kind === 'builtin') checkBuiltinNode(node.target.name, node.args, targets, flags);
        else if (node.target.isStateReader || node.target.kind === 'query' || node.target.kind === 'binds_fn') {
          flags.usesStateReader = true;
        } else if (node.target.kind === 'rule' || node.target.kind === 'grid') {
          checkPureRuleSingleHop(node.target.area ?? area.areaName, node.target.name, program, visitedRules, flags);
        }
      }
    });
  };

  for (const r of act.requires) scanExpr(r);
  for (const pe of act.preEffects) {
    if (pe.kind === 'let_expr') {
      scanExpr(pe.value);
    } else if (pe.kind === 'create') {
      if (pe.when !== undefined) scanExpr(pe.when);
      for (const f of pe.fields) scanExpr(f.value);
      createdVarSet.add(pe.name);
      createdVars.push({ varName: pe.name, entityName: pe.entityName, entityArea: pe.entityArea, conditional: pe.when !== undefined });
    } else if (pe.kind === 'create_each') {
      flags.usesTableScan = true;
    } else if (pe.kind === 'choose') {
      flags.usesChoose = true;
    } else if (pe.kind === 'refuse') {
      scanExpr(pe.condition);
      scanExpr(pe.errorExpr);
    }
  }

  const mutatedSet = new Set<string>();
  const destroyedSet = new Set<string>();
  const scanEffects = (effs: readonly IrEffect[]): void => {
    for (const eff of effs) {
      switch (eff.kind) {
        case 'assign_state':
          flags.usesStateField = true;
          break;
        case 'for_each':
        case 'for_each_in':
          flags.usesTableScan = true;
          break;
        case 'hole':
          flags.hasHole = true;
          break;
        case 'assign_entity':
          scanExpr(eff.value);
          if (!entityParamMap.has(eff.targetVar)) flags.hopsForeign = true;
          else mutatedSet.add(eff.targetVar);
          break;
        case 'destroy':
          if (!entityParamMap.has(eff.targetVar)) flags.hopsForeign = true;
          else destroyedSet.add(eff.targetVar);
          break;
        case 'block':
          for (const b of eff.bindings) scanExpr(b.value);
          scanEffects(eff.effects);
          break;
        case 'ghost_block':
          scanEffects(eff.effects);
          break;
        case 'if':
          scanExpr(eff.condition);
          scanEffects(eff.thenEffects);
          if (eff.elseEffects !== undefined) scanEffects(eff.elseEffects);
          break;
      }
    }
  };
  scanEffects(act.effects);
  if (act.returnExpr !== undefined) scanExpr(act.returnExpr);

  const eligible =
    tsAppRowEligible(flags.usesStateField, flags.usesTableScan, flags.usesChoose, flags.usesStateReader, flags.hopsForeign) &&
    !flags.hasHole &&
    (entityParams.length > 0 || createdVars.length > 0);
  return { eligible, entityParams, mutatedParams: [...mutatedSet], destroyedParams: [...destroyedSet], createdVars };
}
