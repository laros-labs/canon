import type { ProgramEnv } from '../env.ts';
import { getOrLowerArea } from './lower.ts';
import type { IrArea, IrExpr, IrOutcome, IrRule } from './types.ts';
import { visitIrExpr, visitIrOutcome } from './visit.ts';

export function irExprHasDependency(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  matches: (node: IrExpr, owner: IrArea) => boolean,
  visited: Set<string> = new Set(),
  extraRulesByArea?: ReadonlyMap<string, ReadonlyMap<string, IrRule>>,
): boolean {
  let found = false;
  const visitNode = (node: IrExpr, owner: IrArea): boolean | void => {
    if (found) return false;
    if (matches(node, owner)) {
      found = true;
      return false;
    }
    if (node.kind !== 'call' || (node.target.kind !== 'rule' && node.target.kind !== 'grid')) return;
    const area = node.target.area !== undefined ? program.areas.get(node.target.area) : undefined;
    const ownerIr = area !== undefined ? getOrLowerArea(area, program) : owner;
    const key = `${ownerIr.areaName}::${node.target.name}`;
    if (visited.has(key)) return;
    visited.add(key);
    const rule = ownerIr.rulesByName.get(node.target.name) ?? extraRulesByArea?.get(ownerIr.areaName)?.get(node.target.name);
    if (rule === undefined) return;
    if (rule.body.kind === 'expr') checkExpr(rule.body.expr, ownerIr);
    else {
      for (const skip of rule.body.skips) checkExpr(skip.condition, ownerIr);
      for (const branch of rule.body.branches) {
        if (branch.condition !== undefined) checkExpr(branch.condition, ownerIr);
        checkOutcome(branch.outcome, ownerIr);
      }
      if (rule.body.otherwise !== undefined) checkOutcome(rule.body.otherwise, ownerIr);
    }
  };
  const checkExpr = (e: IrExpr, owner: IrArea): void => {
    if (!found) visitIrExpr(e, node => visitNode(node, owner));
  };
  const checkOutcome = (o: IrOutcome, owner: IrArea): void => {
    if (!found) visitIrOutcome(o, node => visitNode(node, owner));
  };
  checkExpr(expr, irArea);
  return found;
}
