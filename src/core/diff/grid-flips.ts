import type { GridDecl } from '../ast.ts';
import { forEachTuple, MAX_PRODUCT_DOMAIN } from '../decision/common.ts';
import { lookupCallable, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  formatCanonValue,
  matchPattern,
  type CanonValue,
} from '../evaluator.ts';
import { isFiniteType, typeEquals, type SemType } from '../types.ts';
import type { GridCellFlip } from './types.ts';

function evalGridCell(
  gridDecl: GridDecl,
  argVals: readonly CanonValue[],
  area: AreaEnv,
  program: ProgramEnv,
  expectedReturnType?: SemType,
): string | null {
  try {
    const env = new Map<string, CanonValue>();
    for (let i = 0; i < gridDecl.params.length; i++) {
      env.set(gridDecl.params[i]!.name.name, argVals[i]!);
    }
    for (const sk of gridDecl.skips) {
      const skVal = evalPureExpr(sk.condition, env, area, program);
      if (skVal.kind === 'bool' && skVal.value) return '<skipped>';
    }
    for (const row of gridDecl.rows) {
      if (row.patterns.every((p, i) => matchPattern(p, argVals[i]!, area, program) !== null)) {
        if (row.outcome.kind === 'hole') return '?';
        const outVal = evalPureExpr(
          row.outcome.expr,
          env,
          area,
          program,
          undefined,
          0,
          expectedReturnType,
        );
        return formatCanonValue(outVal);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Evaluates shared finite domain cells of a modified grid across `baseProgram` and
 * `headProgram`, returning every input tuple whose outcome changed.
 */
export function computeGridFlips(
  baseGrid: GridDecl,
  headGrid: GridDecl,
  baseArea: AreaEnv,
  headArea: AreaEnv,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
): readonly GridCellFlip[] {
  const baseEntry = lookupCallable(baseArea, baseProgram, {
    segments: [{ name: baseGrid.name.name, span: baseGrid.name.span }],
    span: baseGrid.name.span,
  }).entry;
  const headEntry = lookupCallable(headArea, headProgram, {
    segments: [{ name: headGrid.name.name, span: headGrid.name.span }],
    span: headGrid.name.span,
  }).entry;
  if (baseEntry?.kind !== 'grid' || headEntry?.kind !== 'grid') return [];
  if (baseEntry.params.length !== headEntry.params.length) return [];
  for (let i = 0; i < baseEntry.params.length; i++) {
    if (!typeEquals(baseEntry.params[i]!.type, headEntry.params[i]!.type)) return [];
    if (!isFiniteType(headEntry.params[i]!.type)) return [];
  }

  // Intersect enumerated domains between base and head per parameter so newly added
  // enum/lattice variants never produce phantom flips against base wildcard `_` rows.
  const domains: (readonly { readonly baseVal: CanonValue; readonly headVal: CanonValue }[])[] = [];
  for (let i = 0; i < headEntry.params.length; i++) {
    const baseVals = enumerateFiniteValues(baseEntry.params[i]!.type, baseArea, baseProgram, {
      allowOpaqueLeaf: false,
      maxSize: MAX_PRODUCT_DOMAIN,
    });
    const headVals = enumerateFiniteValues(headEntry.params[i]!.type, headArea, headProgram, {
      allowOpaqueLeaf: false,
      maxSize: MAX_PRODUCT_DOMAIN,
    });
    if (baseVals === null || headVals === null) return [];
    const baseByKey = new Map<string, CanonValue>();
    for (const bv of baseVals) baseByKey.set(formatCanonValue(bv), bv);
    const shared: { baseVal: CanonValue; headVal: CanonValue }[] = [];
    for (const hv of headVals) {
      const bv = baseByKey.get(formatCanonValue(hv));
      if (bv !== undefined) shared.push({ baseVal: bv, headVal: hv });
    }
    if (shared.length === 0) return [];
    domains.push(shared);
  }

  const flips: GridCellFlip[] = [];
  forEachTuple(domains, (tuple) => {
    const baseArgs = tuple.map((pair) => pair.baseVal);
    const headArgs = tuple.map((pair) => pair.headVal);
    const oldOut = evalGridCell(baseGrid, baseArgs, baseArea, baseProgram, baseEntry.returnType);
    const newOut = evalGridCell(headGrid, headArgs, headArea, headProgram, headEntry.returnType);
    if (oldOut !== null && newOut !== null && oldOut !== newOut) {
      flips.push({
        inputs: headArgs.map(formatCanonValue),
        old_outcome: oldOut,
        new_outcome: newOut,
      });
    }
  });
  return flips;
}
