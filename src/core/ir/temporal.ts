import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from './lower.ts';
import type { IrExpr } from './types.ts';
import { visitIrExpr, visitIrOutcome } from './visit.ts';

export interface TemporalEntry {
  readonly slot: number;
  readonly op: 'once' | 'historically';
  readonly arg: IrExpr;
}

/** Extracts the antecedent and consequent of a top-level `A implies B` expression (unwrapping parens/labels). */
export function unwrapTopImplies(expr: IrExpr): { readonly antecedent: IrExpr; readonly consequent: IrExpr } | null {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  if (cur.kind === 'binary' && cur.op === 'implies') {
    return { antecedent: cur.left, consequent: cur.right };
  }
  return null;
}

/** Returns `true` if any rule, grid, invariant, or law in `area` contains an unresolved `?` hole. */
export function areaContainsHole(areaEnv: AreaEnv, program: ProgramEnv): boolean {
  const irArea = getOrLowerArea(areaEnv, program);
  let found = false;
  const checkE = (e: IrExpr): void => {
    if (!found)
      visitIrExpr(e, n => {
        if (n.kind === 'hole') {
          found = true;
          return false;
        }
      });
  };
  const checkO = (o: Parameters<typeof visitIrOutcome>[0]): void => {
    if (o.kind === 'hole') {
      found = true;
      return;
    }
    if (!found)
      visitIrOutcome(o, n => {
        if (n.kind === 'hole') {
          found = true;
          return false;
        }
      });
  };
  for (const r of irArea.rules) {
    if (r.body.kind === 'expr') checkE(r.body.expr);
    else {
      for (const sk of r.body.skips) checkE(sk.condition);
      for (const br of r.body.branches) {
        if (br.condition !== undefined) checkE(br.condition);
        checkO(br.outcome);
      }
      if (r.body.otherwise !== undefined) checkO(r.body.otherwise);
    }
    if (found) return true;
  }
  for (const inv of irArea.invariants) checkE(inv.expr);
  for (const l of irArea.laws) {
    if (l.where !== undefined) checkE(l.where);
    checkE(l.body);
  }
  return found;
}

/** Checks whether `expr` contains `next(...)`, `at(...)`, or `unchanged*` nodes. */
export function irExprUsesTemporalOrStateRefs(expr: IrExpr | undefined): boolean {
  if (expr === undefined) return false;
  let found = false;
  visitIrExpr(expr, node => {
    if (node.kind === 'unchanged_all') {
      found = true;
      return false;
    }
    if (node.kind === 'builtin' && (node.name === 'next' || node.name === 'at' || node.name === 'unchanged')) {
      found = true;
      return false;
    }
    if (
      node.kind === 'call' &&
      node.target.kind === 'builtin' &&
      (node.target.name === 'next' || node.target.name === 'at' || node.target.name === 'unchanged')
    ) {
      found = true;
      return false;
    }
  });
  return found;
}

/** Collects `once`/`historically` temporal sub-expressions and assigns slot indices. */
export function collectTemporalNodes(expr: IrExpr, entries: TemporalEntry[], argSlotMap: Map<IrExpr, number>): void {
  visitIrExpr(expr, node => {
    if (node.kind !== 'builtin' && node.kind !== 'call') return;
    const name = node.kind === 'builtin' ? node.name : node.target.kind === 'builtin' ? node.target.name : '';
    if ((name === 'once' || name === 'historically') && node.args.length === 1) {
      const arg = node.args[0]!;
      collectTemporalNodes(arg, entries, argSlotMap);
      const slot = entries.length;
      entries.push({ slot, op: name, arg });
      argSlotMap.set(arg, slot);
      return false;
    }
  });
}
