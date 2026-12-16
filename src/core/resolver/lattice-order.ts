import type { LatticeDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv } from '../env-state.ts';
import type { LatticeSemType } from '../types-core.ts';

export type LatticeOrderMatrices = {
  readonly members: readonly string[];
  readonly isPartial: boolean;
  readonly bottomOrdinal: number;
  readonly topOrdinal: number;
  readonly leqMatrix: readonly (readonly boolean[])[];
  readonly joinMatrix: readonly (readonly number[])[];
  readonly meetMatrix: readonly (readonly number[])[];
};

/**
 * Validates a partial-order `lattice Name { a < b, ... }` declaration in O(|L|^3):
 * checks acyclicity, unique bottom/top, and unique join/meet for every pair (`E226`),
 * and computes normalized ordinal lookup tables for both partial and linear lattices.
 */
export function buildAndValidateLatticeOrder(
  decl: LatticeDecl,
  members: readonly string[],
  area: AreaEnv,
  diags: Diagnostic[],
): LatticeOrderMatrices | null {
  const n = members.length;
  if (n === 0) return null;

  if (decl.chains === undefined) {
    const leqMatrix = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => i <= j),
    );
    const joinMatrix = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => Math.max(i, j)),
    );
    const meetMatrix = Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (__, j) => Math.min(i, j)),
    );
    return {
      members,
      isPartial: false,
      bottomOrdinal: 0,
      topOrdinal: n - 1,
      leqMatrix,
      joinMatrix,
      meetMatrix,
    };
  }

  const ordByName = new Map<string, number>();
  members.forEach((m, i) => ordByName.set(m, i));

  // Strict transitive closure matrix lt[i][j]
  const lt = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  for (const chain of decl.chains) {
    for (let k = 0; k + 1 < chain.length; k++) {
      const u = ordByName.get(chain[k]!.name);
      const v = ordByName.get(chain[k + 1]!.name);
      if (u !== undefined && v !== undefined) {
        lt[u]![v] = true;
      }
    }
  }

  for (let k = 0; k < n; k++) {
    for (let i = 0; i < n; i++) {
      if (!lt[i]![k]) continue;
      for (let j = 0; j < n; j++) {
        if (lt[k]![j]) lt[i]![j] = true;
      }
    }
  }

  for (let i = 0; i < n; i++) {
    if (lt[i]![i]) {
      addDiag(
        diags,
        'E226',
        fileForSpan(area, decl.name.span),
        decl.name.span,
        `Lattice "${decl.name.name}" contains an ordering cycle involving "${members[i]}".`,
        { area: area.areaName },
      );
      return null;
    }
  }

  const leq = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => i === j || lt[i]![j]!),
  );

  const bottoms: number[] = [];
  const tops: number[] = [];
  for (let i = 0; i < n; i++) {
    let isBot = true;
    let isTop = true;
    for (let j = 0; j < n; j++) {
      if (!leq[i]![j]) isBot = false;
      if (!leq[j]![i]) isTop = false;
    }
    if (isBot) bottoms.push(i);
    if (isTop) tops.push(i);
  }

  if (bottoms.length !== 1) {
    addDiag(
      diags,
      'E226',
      fileForSpan(area, decl.name.span),
      decl.name.span,
      `Partial-order lattice "${decl.name.name}" must have a unique bottom element (found ${bottoms.length}).`,
      { area: area.areaName },
    );
    return null;
  }
  if (tops.length !== 1) {
    addDiag(
      diags,
      'E226',
      fileForSpan(area, decl.name.span),
      decl.name.span,
      `Partial-order lattice "${decl.name.name}" must have a unique top element (found ${tops.length}).`,
      { area: area.areaName },
    );
    return null;
  }

  const joinMatrix = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const meetMatrix = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  let isPartial = false;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (!leq[i]![j] && !leq[j]![i]) isPartial = true;

      const ubs: number[] = [];
      const lbs: number[] = [];
      for (let k = 0; k < n; k++) {
        if (leq[i]![k] && leq[j]![k]) ubs.push(k);
        if (leq[k]![i] && leq[k]![j]) lbs.push(k);
      }

      const lubs = ubs.filter((u) => ubs.every((other) => leq[u]![other]!));
      if (lubs.length !== 1) {
        addDiag(
          diags,
          'E226',
          fileForSpan(area, decl.name.span),
          decl.name.span,
          `Pair (${members[i]}, ${members[j]}) in lattice "${decl.name.name}" has no unique least upper bound (join).`,
          { area: area.areaName },
        );
        return null;
      }
      joinMatrix[i]![j] = lubs[0]!;

      const glbs = lbs.filter((l) => lbs.every((other) => leq[other]![l]!));
      if (glbs.length !== 1) {
        addDiag(
          diags,
          'E226',
          fileForSpan(area, decl.name.span),
          decl.name.span,
          `Pair (${members[i]}, ${members[j]}) in lattice "${decl.name.name}" has no unique greatest lower bound (meet).`,
          { area: area.areaName },
        );
        return null;
      }
      meetMatrix[i]![j] = glbs[0]!;
    }
  }

  return {
    members,
    isPartial,
    bottomOrdinal: bottoms[0]!,
    topOrdinal: tops[0]!,
    leqMatrix: leq,
    joinMatrix,
    meetMatrix,
  };
}

/** Attaches computed partial/total-order metadata to a `lattice` `SemType`. */
export function applyLatticeMatrices(
  semType: LatticeSemType,
  matrices: LatticeOrderMatrices,
): LatticeSemType {
  return {
    ...semType,
    isPartial: matrices.isPartial,
    bottomOrdinal: matrices.bottomOrdinal,
    topOrdinal: matrices.topOrdinal,
    leqMatrix: matrices.leqMatrix,
    joinMatrix: matrices.joinMatrix,
    meetMatrix: matrices.meetMatrix,
  };
}
