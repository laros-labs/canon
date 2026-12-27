import type { GridDecl, Pattern } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatCanonValue, type CanonValue } from '../evaluator.ts';
import type { SemType } from '../types.ts';
import {
  emitGroupedOverlapDiagnostics,
  formatTupleWitness,
  formatUncoveredSuffix,
  MAX_OVERLAP_DIAGNOSTICS,
  MAX_WITNESS_SAMPLES,
  type GroupedOverlap,
} from './common.ts';
import { buildMWitness, compileMPat, compileMType, defaultMWitness, mTypeCtors, type MPat, type MType } from './maranget.ts';

function expandCol0(pat: MPat): readonly MPat[] {
  if (pat.kind !== 'or') return [pat];
  const out: MPat[] = [];
  for (const item of pat.items) out.push(...expandCol0(item));
  return out;
}

function specializeMatrix(matrix: readonly (readonly MPat[])[], tag: string, arity: number): MPat[][] {
  const out: MPat[][] = [];
  const wilds: MPat[] = Array.from({ length: arity }, () => ({ kind: 'wild' as const }));
  for (const row of matrix) {
    const rest = row.slice(1);
    for (const head of expandCol0(row[0]!)) {
      if (head.kind === 'wild') {
        out.push([...wilds, ...rest]);
      } else if (head.kind === 'ctor' && head.tag === tag) {
        out.push([...head.args, ...rest]);
      }
    }
  }
  return out;
}

function defaultMatrix(matrix: readonly (readonly MPat[])[]): MPat[][] {
  const out: MPat[][] = [];
  for (const row of matrix) {
    const rest = row.slice(1);
    for (const head of expandCol0(row[0]!)) {
      if (head.kind === 'wild') {
        out.push([...rest]);
      }
    }
  }
  return out;
}

function isWildPat(pat: MPat): boolean {
  return pat.kind === 'wild' || (pat.kind === 'or' && pat.items.some(isWildPat));
}

function swapCol<T>(arr: readonly T[], idx: number): T[] {
  const out = [...arr];
  const tmp = out[0]!;
  out[0] = out[idx]!;
  out[idx] = tmp;
  return out;
}

function chooseBestCol(matrix: readonly (readonly MPat[])[], colCount: number, vec?: readonly MPat[]): number {
  if (colCount <= 1) return 0;
  let bestIdx = 0;
  let bestVecRank = vec !== undefined ? (vec[0]!.kind === 'ctor' ? 0 : vec[0]!.kind === 'or' ? 1 : 2) : 0;
  let bestWilds = 0;
  for (let r = 0; r < matrix.length; r++) {
    if (isWildPat(matrix[r]![0]!)) bestWilds += 1;
  }
  for (let c = 1; c < colCount; c++) {
    const vecRank = vec !== undefined ? (vec[c]!.kind === 'ctor' ? 0 : vec[c]!.kind === 'or' ? 1 : 2) : 0;
    if (vecRank > bestVecRank) continue;
    let wilds = 0;
    for (let r = 0; r < matrix.length; r++) {
      if (isWildPat(matrix[r]![c]!)) wilds += 1;
    }
    if (vecRank < bestVecRank || wilds < bestWilds) {
      bestIdx = c;
      bestVecRank = vecRank;
      bestWilds = wilds;
    }
  }
  return bestIdx;
}

export function findUsefulWitness(
  matrix: readonly (readonly MPat[])[],
  vec: readonly MPat[],
  colTypes: readonly MType[],
): CanonValue[] | null {
  if (colTypes.length === 0) return matrix.length === 0 ? [] : null;
  if (matrix.some(row => row.every(isWildPat))) return null;

  const bestColIdx = chooseBestCol(matrix, colTypes.length, vec);
  const workMatrix = bestColIdx === 0 ? matrix : matrix.map(row => swapCol(row, bestColIdx));
  const workVec = bestColIdx === 0 ? vec : swapCol(vec, bestColIdx);
  const workCols = bestColIdx === 0 ? colTypes : swapCol(colTypes, bestColIdx);
  const restore = (w: CanonValue[] | null): CanonValue[] | null => (w === null || bestColIdx === 0 ? w : swapCol(w, bestColIdx));

  const col0Type = workCols[0]!;
  const head = workVec[0]!;
  const restVec = workVec.slice(1);
  const restCols = workCols.slice(1);

  if (head.kind === 'or') {
    for (const item of head.items) {
      const w = findUsefulWitness(workMatrix, [item, ...restVec], workCols);
      if (w !== null) return restore(w);
    }
    return null;
  }

  const ctors = mTypeCtors(col0Type);
  if (head.kind === 'ctor') {
    const spec = ctors.find(c => c.tag === head.tag);
    if (spec === undefined) return null;
    const subMat = specializeMatrix(workMatrix, head.tag, spec.argTypes.length);
    const w = findUsefulWitness(subMat, [...head.args, ...restVec], [...spec.argTypes, ...restCols]);
    if (w === null) return null;
    const headVal = buildMWitness(col0Type, spec.tag, w.slice(0, spec.argTypes.length));
    return restore([headVal, ...w.slice(spec.argTypes.length)]);
  }

  // head is wild
  const present = new Set<string>();
  for (const row of workMatrix) {
    for (const h of expandCol0(row[0]!)) {
      if (h.kind === 'ctor') present.add(h.tag);
    }
  }

  if (ctors.length > 0 && ctors.every(c => present.has(c.tag))) {
    for (const spec of ctors) {
      const wilds: MPat[] = Array.from({ length: spec.argTypes.length }, () => ({ kind: 'wild' as const }));
      const subMat = specializeMatrix(workMatrix, spec.tag, spec.argTypes.length);
      const w = findUsefulWitness(subMat, [...wilds, ...restVec], [...spec.argTypes, ...restCols]);
      if (w !== null) {
        const headVal = buildMWitness(col0Type, spec.tag, w.slice(0, spec.argTypes.length));
        return restore([headVal, ...w.slice(spec.argTypes.length)]);
      }
    }
    return null;
  }

  const defMat = defaultMatrix(workMatrix);
  const restW = findUsefulWitness(defMat, restVec, restCols);
  if (restW === null) return null;
  const missing = ctors.find(c => !present.has(c.tag));
  const headVal =
    missing !== undefined ? buildMWitness(col0Type, missing.tag, missing.argTypes.map(defaultMWitness)) : defaultMWitness(col0Type);
  return restore([headVal, ...restW]);
}

function collectUncoveredSymbolic(
  matrix: readonly (readonly MPat[])[],
  colTypes: readonly MType[],
  maxSamples: number,
  isCtorArg: readonly boolean[],
  hasFixedPrefix: boolean,
): (CanonValue | null)[][] {
  if (colTypes.length === 0) return matrix.length === 0 ? [[]] : [];
  if (matrix.some(row => row.every(isWildPat))) return [];
  if (hasFixedPrefix && matrix.length === 0) {
    return [colTypes.map((mt, idx) => (isCtorArg[idx] ? defaultMWitness(mt) : null))];
  }

  const col0Type = colTypes[0]!;
  const ctors = mTypeCtors(col0Type);
  const restCols = colTypes.slice(1);
  const restIsCtorArg = isCtorArg.slice(1);
  const present = new Set<string>();
  for (const row of matrix) {
    for (const h of expandCol0(row[0]!)) {
      if (h.kind === 'ctor') present.add(h.tag);
    }
  }

  const results: (CanonValue | null)[][] = [];
  if (ctors.length > 0 && ctors.every(c => present.has(c.tag))) {
    for (const spec of ctors) {
      if (results.length >= maxSamples) break;
      const subMat = specializeMatrix(matrix, spec.tag, spec.argTypes.length);
      const subCols = [...spec.argTypes, ...restCols];
      const subIsCtorArg = [...spec.argTypes.map(() => true), ...restIsCtorArg];
      const subWitnesses = collectUncoveredSymbolic(
        subMat,
        subCols,
        maxSamples - results.length,
        subIsCtorArg,
        hasFixedPrefix || spec.argTypes.length === 0,
      );
      for (const sw of subWitnesses) {
        const argVals = sw.slice(0, spec.argTypes.length).map((v, i) => v ?? defaultMWitness(spec.argTypes[i]!));
        const headVal = buildMWitness(col0Type, spec.tag, argVals);
        results.push([headVal, ...sw.slice(spec.argTypes.length)]);
      }
    }
    return results;
  }

  const defMat = defaultMatrix(matrix);
  const restWitnesses = collectUncoveredSymbolic(defMat, restCols, maxSamples, restIsCtorArg, true);
  if (restWitnesses.length === 0) return [];
  const missingCtors = ctors.filter(c => !present.has(c.tag));
  if (missingCtors.length === 0) return [];
  const sampleGoal = Math.min(maxSamples, missingCtors.length);
  const emittedPairs = new Set<string>();
  for (let s = 0; s < sampleGoal && results.length < maxSamples; s++) {
    const idx = Math.min(missingCtors.length - 1, Math.floor((s * missingCtors.length) / sampleGoal));
    const rwIdx = s % restWitnesses.length;
    const key = `${idx}:${rwIdx}`;
    if (emittedPairs.has(key)) continue;
    emittedPairs.add(key);
    const mc = missingCtors[idx]!;
    const headVal = buildMWitness(col0Type, mc.tag, mc.argTypes.map(defaultMWitness));
    results.push([headVal, ...restWitnesses[rwIdx]!]);
  }
  if (results.length < maxSamples && restWitnesses.length > 1) {
    for (let rwIdx = 0; rwIdx < restWitnesses.length && results.length < maxSamples; rwIdx++) {
      for (let idx = 0; idx < missingCtors.length && results.length < maxSamples; idx++) {
        const key = `${idx}:${rwIdx}`;
        if (emittedPairs.has(key)) continue;
        emittedPairs.add(key);
        const mc = missingCtors[idx]!;
        const headVal = buildMWitness(col0Type, mc.tag, mc.argTypes.map(defaultMWitness));
        results.push([headVal, ...restWitnesses[rwIdx]!]);
      }
    }
  }
  return results;
}

export function collectUncoveredWitnesses(
  matrix: readonly (readonly MPat[])[],
  colTypes: readonly MType[],
  maxSamples: number = MAX_WITNESS_SAMPLES,
): CanonValue[][] {
  return collectUncoveredSymbolic(
    matrix,
    colTypes,
    maxSamples,
    colTypes.map(() => true),
    false,
  ).map(row => row.map((v, i) => v ?? defaultMWitness(colTypes[i]!)));
}

export function intersectMPat(a: MPat, b: MPat, mt: MType): MPat | null {
  if (a.kind === 'wild') return b;
  if (b.kind === 'wild') return a;
  if (a.kind === 'or') {
    const items = a.items.map(x => intersectMPat(x, b, mt)).filter((x): x is MPat => x !== null);
    return items.length === 0 ? null : items.length === 1 ? items[0]! : { kind: 'or', items };
  }
  if (b.kind === 'or') {
    const items = b.items.map(y => intersectMPat(a, y, mt)).filter((x): x is MPat => x !== null);
    return items.length === 0 ? null : items.length === 1 ? items[0]! : { kind: 'or', items };
  }
  if (a.tag !== b.tag || a.args.length !== b.args.length) return null;
  const spec = mTypeCtors(mt).find(c => c.tag === a.tag);
  if (spec === undefined) return null;
  const args: MPat[] = [];
  for (let i = 0; i < a.args.length; i++) {
    const sub = intersectMPat(a.args[i]!, b.args[i]!, spec.argTypes[i]!);
    if (sub === null) return null;
    args.push(sub);
  }
  return { kind: 'ctor', tag: a.tag, args };
}

export function checkGridWithMaranget(
  decl: GridDecl,
  paramNames: readonly string[],
  paramTypes: readonly SemType[],
  area: AreaEnv,
  program: ProgramEnv,
  maxSetElem: number,
  diags: Diagnostic[],
): boolean {
  const mTypes: MType[] = [];
  for (const pt of paramTypes) {
    const mt = compileMType(pt, area, program, { allowOpaqueLeaf: false, maxSetElem });
    if (mt === null) return false;
    mTypes.push(mt);
  }

  const matrix: MPat[][] = decl.rows.map(row =>
    row.patterns.map((pat, idx) => compileMPat(pat, mTypes[idx]!, paramTypes[idx]!, area, program)),
  );

  const declFile = fileForSpan(area, decl.span);
  // Exhaustiveness (E302)
  const uncovered = collectUncoveredSymbolic(
    matrix,
    mTypes,
    MAX_WITNESS_SAMPLES + 1,
    mTypes.map(() => false),
    false,
  );
  if (uncovered.length > 0) {
    const shown = uncovered
      .slice(0, MAX_WITNESS_SAMPLES)
      .map(t => `(${paramNames.map((n, i) => `${n} = ${t[i] === null ? '_' : formatCanonValue(t[i]!)}`).join(', ')})`);
    const more = uncovered.length > MAX_WITNESS_SAMPLES ? ', ...' : '';
    addDiag(
      diags,
      'E302',
      declFile,
      decl.name.span,
      `Grid "${decl.name.name}" does not cover all domain combinations; missing: ${shown.join(', ')}${more}.`,
      { area: area.areaName },
    );
  }

  // Grouped pairwise disjointness (E303) bounded to prevent quadratic diagnostics
  const overlapGroups: GroupedOverlap[] = [];
  for (let j = 1; j < matrix.length; j++) {
    let rep: { first: number; witness: string } | null = null;
    let matchCount = 0;
    for (let i = 0; i < j; i++) {
      const inter: MPat[] = [];
      let possible = true;
      for (let c = 0; c < mTypes.length; c++) {
        const p = intersectMPat(matrix[i]![c]!, matrix[j]![c]!, mTypes[c]!);
        if (p === null) {
          possible = false;
          break;
        }
        inter.push(p);
      }
      if (!possible) continue;
      const witness = findUsefulWitness([], inter, mTypes);
      if (witness === null) continue;
      matchCount += 1;
      if (rep === null) {
        rep = { first: i, witness: formatTupleWitness(paramNames, witness) };
        if (overlapGroups.length >= MAX_OVERLAP_DIAGNOSTICS) break;
      }
    }
    if (rep !== null) {
      overlapGroups.push({ first: rep.first, second: j, witness: rep.witness, extraFirstCount: Math.max(0, matchCount - 1) });
    }
  }
  emitGroupedOverlapDiagnostics({
    groups: overlapGroups,
    diags,
    file: declFile,
    areaName: area.areaName,
    spanForIndex: idx => decl.rows[idx]!.span,
    pluralNoun: 'rows',
    formatMessage: (g, omittedSuffix) => {
      const extra = g.extraFirstCount > 0 ? ` (and ${g.extraFirstCount} other earlier row${g.extraFirstCount === 1 ? '' : 's'})` : '';
      return `Grid row ${g.second + 1} overlaps with row ${g.first + 1}${extra} in "${decl.name.name}" on ${g.witness}.${omittedSuffix}`;
    },
  });
  for (let i = 0; i < matrix.length; i++) {
    if (findUsefulWitness([], matrix[i]!, mTypes) === null) {
      addDiag(diags, 'E304', declFile, decl.rows[i]!.span, `Dead grid row ${i + 1} in "${decl.name.name}": matches no non-skipped input.`, {
        area: area.areaName,
      });
    }
  }
  return true;
}

export function checkMatchWithMaranget(
  scrutineeType: SemType,
  patterns: readonly Pattern[],
  byPriority: boolean,
  area: AreaEnv,
  program: ProgramEnv,
  maxSetElem: number,
): {
  readonly uncovered: readonly string[];
  readonly uncoveredSuffix: string;
  readonly overlaps: readonly GroupedOverlap[];
  readonly deadArms: readonly number[];
} | null {
  const mt = compileMType(scrutineeType, area, program, { allowOpaqueLeaf: true, maxSetElem });
  if (mt === null) return null;
  let opaqueDestructured = false;
  const onOpaqueDestructure = (): void => {
    opaqueDestructured = true;
  };
  const colTypes = [mt] as const;
  const matrix: MPat[][] = patterns.map(p => [compileMPat(p, mt, scrutineeType, area, program, onOpaqueDestructure)]);
  if (opaqueDestructured) return null;

  const uncoveredVals = collectUncoveredWitnesses(matrix, colTypes, MAX_WITNESS_SAMPLES + 1);
  const shown = uncoveredVals.slice(0, MAX_WITNESS_SAMPLES).map(w => formatCanonValue(w[0]!));
  const uncoveredSuffix =
    uncoveredVals.length > MAX_WITNESS_SAMPLES ? formatUncoveredSuffix(uncoveredVals.length, MAX_WITNESS_SAMPLES) : '';

  const overlaps: GroupedOverlap[] = [];
  if (!byPriority) {
    for (let j = 1; j < matrix.length; j++) {
      let rep: { first: number; witness: string } | null = null;
      let matchCount = 0;
      for (let i = 0; i < j; i++) {
        const inter = intersectMPat(matrix[i]![0]!, matrix[j]![0]!, mt);
        if (inter === null) continue;
        const w = findUsefulWitness([], [inter], colTypes);
        if (w === null) continue;
        matchCount += 1;
        if (rep === null) {
          rep = { first: i, witness: formatCanonValue(w[0]!) };
          if (overlaps.length >= MAX_OVERLAP_DIAGNOSTICS) break;
        }
      }
      if (rep !== null) {
        overlaps.push({ first: rep.first, second: j, witness: rep.witness, extraFirstCount: Math.max(0, matchCount - 1) });
      }
    }
  }

  const deadArms: number[] = [];
  for (let i = 0; i < matrix.length; i++) {
    const prior = byPriority ? matrix.slice(0, i) : [];
    if (findUsefulWitness(prior, matrix[i]!, colTypes) === null) {
      deadArms.push(i);
    }
  }

  return { uncovered: shown, uncoveredSuffix, overlaps, deadArms };
}
