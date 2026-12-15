import type { AreaEnv, ProgramEnv } from '../env.ts';
import { canonValueEquals, enumerateFiniteValues, evalIrRule, type CanonValue } from '../evaluator.ts';
import { alphaNormalizeIrActionOrQuery, alphaNormalizeIrRule, type AlphaResult } from '../ir/skeleton.ts';
import type { IrArea, IrEffect, IrExpr, IrOutcome, IrPreEffect, IrRule } from '../ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../ir/visit.ts';

export { alphaNormalizeIrActionOrQuery, alphaNormalizeIrRule, type AlphaResult };

/** Checks finite-domain truth-table equivalence (2..64 tuples) between two pure `IrRule`s. */
export function areFiniteRulesTruthTableEquivalent(
  a: IrRule,
  aArea: AreaEnv,
  aIr: IrArea,
  b: IrRule,
  bArea: AreaEnv,
  bIr: IrArea,
  program: ProgramEnv,
): boolean {
  if (a.purity !== 'pure' || b.purity !== 'pure') return false;
  if (a.params.length !== b.params.length || a.params.length === 0) return false;
  const domainLists: (readonly CanonValue[])[] = [];
  let total = 1;
  for (const p of a.params) {
    const vals = enumerateFiniteValues(p.type, aArea, program, { maxSize: 64 });
    if (vals === null || vals.length === 0) return false;
    total *= vals.length;
    if (total > 64) return false;
    domainLists.push(vals);
  }
  if (total < 2 || total > 64) return false;

  let tuples: CanonValue[][] = [[]];
  for (const list of domainLists) {
    const next: CanonValue[][] = [];
    for (const prefix of tuples) {
      for (const v of list) next.push([...prefix, v]);
    }
    tuples = next;
  }

  try {
    for (const tuple of tuples) {
      const va = evalIrRule(a, tuple, aIr, aArea, program, 0);
      const vb = evalIrRule(b, tuple, bIr, bArea, program, 0);
      if (!canonValueEquals(va, vb)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Collects all `area::symbol` call targets reached inside an `IrExpr` / `IrEffect` / `IrPreEffect`. */
export function collectCalledTargetsFromIr(
  ownerArea: string,
  out: Set<string>,
  opts: {
    readonly exprs?: readonly IrExpr[];
    readonly outcomes?: readonly IrOutcome[];
    readonly preEffects?: readonly IrPreEffect[];
    readonly effects?: readonly IrEffect[];
  },
): void {
  const onExpr = (node: IrExpr): void => {
    if (node.kind === 'call' && node.target.kind !== 'builtin') {
      out.add(`${node.target.area ?? ownerArea}::${node.target.name}`);
    }
  };
  if (opts.exprs !== undefined) {
    for (const e of opts.exprs) visitIrExpr(e, onExpr);
  }
  if (opts.outcomes !== undefined) {
    for (const o of opts.outcomes) visitIrOutcome(o, onExpr);
  }
  if (opts.preEffects !== undefined) {
    for (const pe of opts.preEffects) {
      if (pe.kind === 'let_expr') visitIrExpr(pe.value, onExpr);
      else if (pe.kind === 'create') {
        for (const f of pe.fields) visitIrExpr(f.value, onExpr);
        if (pe.when !== undefined) visitIrExpr(pe.when, onExpr);
      } else if (pe.kind === 'create_each') {
        visitIrExpr(pe.iter, onExpr);
        for (const f of pe.fields) visitIrExpr(f.value, onExpr);
      } else if (pe.kind === 'choose') {
        if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, onExpr);
        if (pe.where !== undefined) visitIrExpr(pe.where, onExpr);
      } else if (pe.kind === 'refuse') {
        visitIrExpr(pe.condition, onExpr);
        visitIrExpr(pe.errorExpr, onExpr);
      }
    }
  }
  if (opts.effects !== undefined) {
    for (const eff of opts.effects) visitIrEffect(eff, onExpr);
  }
}
