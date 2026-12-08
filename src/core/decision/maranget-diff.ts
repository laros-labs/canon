import type { GridDecl } from '../ast.ts';
import type { GridCellFlip } from '../diff/types.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { formatCanonValue, type CanonValue } from '../evaluator.ts';
import type { SemType } from '../types.ts';
import { compileMPat, compileMType, type MPat, type MType } from './maranget.ts';
import { findUsefulWitness, intersectMPat } from './maranget-witness.ts';

function intersectMTypes(baseMt: MType, headMt: MType): MType | null {
  if (baseMt.kind !== headMt.kind) return null;
  if (baseMt.kind === 'enum' && headMt.kind === 'enum') {
    const baseSet = new Set(baseMt.members);
    const shared = headMt.members.filter((m) => baseSet.has(m));
    return shared.length === 0 ? null : { ...headMt, members: shared };
  }
  if (baseMt.kind === 'set_bits' && headMt.kind === 'set_bits') {
    const baseLabels = new Set(baseMt.labels);
    const elemValues: CanonValue[] = [];
    const labels: string[] = [];
    for (let i = 0; i < headMt.labels.length; i++) {
      if (baseLabels.has(headMt.labels[i]!)) {
        elemValues.push(headMt.elemValues[i]!);
        labels.push(headMt.labels[i]!);
      }
    }
    return { kind: 'set_bits', elemValues, labels };
  }
  return headMt;
}

/**
 * Computes changed outcome cells between `baseGrid` and `headGrid` symbolically
 * by intersecting their Maranget pattern matrices without full product materialization.
 */
export function computeSymbolicGridFlips(
  baseGrid: GridDecl,
  headGrid: GridDecl,
  paramTypes: readonly SemType[],
  baseArea: AreaEnv,
  headArea: AreaEnv,
  baseProgram: ProgramEnv,
  headProgram: ProgramEnv,
  evalCell: (grid: GridDecl, args: readonly CanonValue[], area: AreaEnv, program: ProgramEnv) => string | null,
  maxSetElem: number,
  baseParamTypes: readonly SemType[] = paramTypes,
): readonly GridCellFlip[] {
  const mTypes: MType[] = [];
  for (let i = 0; i < paramTypes.length; i++) {
    const bmt = compileMType(baseParamTypes[i]!, baseArea, baseProgram, { allowOpaqueLeaf: false, maxSetElem });
    const hmt = compileMType(paramTypes[i]!, headArea, headProgram, { allowOpaqueLeaf: false, maxSetElem });
    if (bmt === null || hmt === null) return [];
    const shared = intersectMTypes(bmt, hmt);
    if (shared === null) return [];
    mTypes.push(shared);
  }
  const baseRows = baseGrid.rows.map((r) => r.patterns.map((p, i) => compileMPat(p, mTypes[i]!, baseParamTypes[i]!, baseArea, baseProgram)));
  const headRows = headGrid.rows.map((r) => r.patterns.map((p, i) => compileMPat(p, mTypes[i]!, paramTypes[i]!, headArea, headProgram)));

  const flips: GridCellFlip[] = [];
  const seen = new Set<string>();
  for (let bi = 0; bi < baseRows.length; bi++) {
    for (let hi = 0; hi < headRows.length; hi++) {
      const inter: MPat[] = [];
      let ok = true;
      for (let c = 0; c < mTypes.length; c++) {
        const p = intersectMPat(baseRows[bi]![c]!, headRows[hi]![c]!, mTypes[c]!);
        if (p === null) {
          ok = false;
          break;
        }
        inter.push(p);
      }
      if (!ok) continue;
      const w = findUsefulWitness([], inter, mTypes);
      if (w === null) continue;
      const oldOut = evalCell(baseGrid, w, baseArea, baseProgram);
      const newOut = evalCell(headGrid, w, headArea, headProgram);
      if (oldOut !== null && newOut !== null && oldOut !== newOut) {
        const inputs = w.map(formatCanonValue);
        const key = inputs.join('\0');
        if (!seen.has(key)) {
          seen.add(key);
          flips.push({ inputs, old_outcome: oldOut, new_outcome: newOut });
        }
      }
    }
  }
  return flips;
}
