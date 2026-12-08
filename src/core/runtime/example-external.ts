import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExample, IrExpr, IrOutcome } from '../ir/types.ts';
import { visitIrExpr, visitIrOutcome } from '../ir/visit.ts';

/** Returns `true` if a Core IR expression transitively references an external `binds fn` (optionally matching `targetKeys`). */
export function irExprUsesExternalBindsFn(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
  targetKeys?: ReadonlySet<string>,
): boolean {
  let found = false;
  const visitNode = (node: IrExpr, areaIr: IrArea): boolean | void => {
    if (found) return false;
    if (node.kind !== 'call') return;
    if (node.target.kind === 'binds_fn') {
      const targetArea = node.target.area ?? areaIr.areaName;
      if (targetKeys === undefined || targetKeys.has(`${targetArea}::${node.target.name}`)) {
        found = true;
        return false;
      }
    }
    if (node.target.kind === 'rule' || node.target.kind === 'grid') {
      const owner = node.target.area !== undefined ? program.areas.get(node.target.area) : undefined;
      const ownerIr = owner !== undefined ? getOrLowerArea(owner, program) : areaIr;
      const key = `${ownerIr.areaName}::${node.target.name}`;
      if (!visited.has(key)) {
        visited.add(key);
        const rule = ownerIr.rulesByName.get(node.target.name);
        if (rule !== undefined) {
          if (rule.body.kind === 'expr') {
            checkExpr(rule.body.expr, ownerIr);
          } else {
            for (const sk of rule.body.skips) checkExpr(sk.condition, ownerIr);
            for (const br of rule.body.branches) {
              if (br.condition !== undefined) checkExpr(br.condition, ownerIr);
              checkOutcome(br.outcome, ownerIr);
            }
            if (rule.body.otherwise !== undefined) checkOutcome(rule.body.otherwise, ownerIr);
          }
        }
      }
    }
    if (found) return false;
  };
  const checkExpr = (e: IrExpr, areaIr: IrArea): void => {
    if (!found) visitIrExpr(e, (node) => visitNode(node, areaIr));
  };
  const checkOutcome = (o: IrOutcome, areaIr: IrArea): void => {
    if (!found) visitIrOutcome(o, (node) => visitNode(node, areaIr));
  };
  checkExpr(expr, irArea);
  return found;
}

/** Returns `true` if an AST `Expr` transitively references an external `binds fn`. */
export function exprUsesExternalBindsFn(expr: Expr, area: AreaEnv, program: ProgramEnv): boolean {
  const irArea = getOrLowerArea(area, program);
  const irExpr = lowerExpr(expr, { area, program, vars: new Map() });
  return irExprUsesExternalBindsFn(irExpr, irArea, program);
}

/** Returns `true` if an `IrExample` block invokes any external `binds fn` (optionally filtered by `"area::fn"`). */
export function exampleUsesExternalBindsFn(
  ex: IrExample,
  irArea: IrArea,
  program: ProgramEnv,
  targetKeys?: ReadonlySet<string>,
): boolean {
  const uses = (e: IrExpr): boolean => irExprUsesExternalBindsFn(e, irArea, program, new Set(), targetKeys);
  for (const g of ex.givens) {
    if (g.kind === 'assigned' && uses(g.value)) return true;
    if ((g.kind === 'create' || g.kind === 'typed') && g.fields?.some((f) => uses(f.value))) return true;
  }
  for (const s of ex.stmts) {
    if (s.kind === 'let' && uses(s.value)) return true;
    if (s.kind === 'expect' && uses(s.expr)) return true;
    if (s.kind === 'step' && s.args.some((a) => uses(a))) return true;
  }
  return false;
}
