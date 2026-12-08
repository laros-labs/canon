import type { GridDecl, Pattern } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatCanonValue, type CanonValue } from '../evaluator.ts';
import type { SemType } from '../types.ts';
import type { GridCellFlip } from '../diff/types.ts';
import {
  formatTupleWitness,
  formatUncoveredSuffix,
  MAX_WITNESS_SAMPLES,
  type OverlapWitness,
} from './common.ts';
import {
  buildMWitness,
  compileMPat,
  compileMType,
  defaultMWitness,
  mTypeCtors,
  type MPat,
  type MType,
} from './maranget.ts';

function expandCol0(pat: MPat): readonly MPat[] {
  if (pat.kind !== 'or') return [pat];
  const out: MPat[] = [];
  for (const item of pat.items) out.push(...expandCol0(item));
  return out;
}

function specializeMatrix(
  matrix: readonly (readonly MPat[])[],
  tag: string,
  arity: number,
): MPat[][] {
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

export function findUsefulWitness(
  matrix: readonly (readonly MPat[])[],
  vec: readonly MPat[],
  colTypes: readonly MType[],
): CanonValue[] | null {
  if (colTypes.length === 0) return matrix.length === 0 ? [] : null;
  const col0Type = colTypes[0]!;
  const head = vec[0]!;
  const restVec = vec.slice(1);
  const restCols = colTypes.slice(1);

  if (head.kind === 'or') {
    for (const item of head.items) {
      const w = findUsefulWitness(matrix, [item, ...restVec], colTypes);
      if (w !== null) return w;
    }
    return null;
  }

  const ctors = mTypeCtors(col0Type);
  if (head.kind === 'ctor') {
    const spec = ctors.find((c) => c.tag === head.tag);
    if (spec === undefined) return null;
    const subMat = specializeMatrix(matrix, head.tag, spec.argTypes.length);
    const w = findUsefulWitness(subMat, [...head.args, ...restVec], [...spec.argTypes, ...restCols]);
    if (w === null) return null;
    const headVal = buildMWitness(col0Type, spec.tag, w.slice(0, spec.argTypes.length));
    return [headVal, ...w.slice(spec.argTypes.length)];
  }

  // head is wild
  const present = new Set<string>();
  for (const row of matrix) {
    for (const h of expandCol0(row[0]!)) {
      if (h.kind === 'ctor') present.add(h.tag);
    }
  }

  if (ctors.length > 0 && ctors.every((c) => present.has(c.tag))) {
    for (const spec of ctors) {
      const wilds: MPat[] = Array.from({ length: spec.argTypes.length }, () => ({ kind: 'wild' as const }));
      const subMat = specializeMatrix(matrix, spec.tag, spec.argTypes.length);
      const w = findUsefulWitness(subMat, [...wilds, ...restVec], [...spec.argTypes, ...restCols]);
      if (w !== null) {
        const headVal = buildMWitness(col0Type, spec.tag, w.slice(0, spec.argTypes.length));
        return [headVal, ...w.slice(spec.argTypes.length)];
      }
    }
    return null;
  }

  const defMat = defaultMatrix(matrix);
  const restW = findUsefulWitness(defMat, restVec, restCols);
  if (restW === null) return null;
  const missing = ctors.find((c) => !present.has(c.tag));
  const headVal = missing !== undefined
    ? buildMWitness(col0Type, missing.tag, missing.argTypes.map(defaultMWitness))
    : defaultMWitness(col0Type);
  return [headVal, ...restW];
}

export function collectUncoveredWitnesses(
  matrix: readonly (readonly MPat[])[],
  colTypes: readonly MType[],
  maxSamples: number = MAX_WITNESS_SAMPLES,
): CanonValue[][] {
  if (colTypes.length === 0) return matrix.length === 0 ? [[]] : [];
  const col0Type = colTypes[0]!;
  const ctors = mTypeCtors(col0Type);
  const restCols = colTypes.slice(1);
  const present = new Set<string>();
  for (const row of matrix) {
    for (const h of expandCol0(row[0]!)) {
      if (h.kind === 'ctor') present.add(h.tag);
    }
  }

  const results: CanonValue[][] = [];
  if (ctors.length > 0 && ctors.every((c) => present.has(c.tag))) {
    for (const spec of ctors) {
      if (results.length >= maxSamples) break;
      const subMat = specializeMatrix(matrix, spec.tag, spec.argTypes.length);
      const subCols = [...spec.argTypes, ...restCols];
      const subWitnesses = collectUncoveredWitnesses(subMat, subCols, maxSamples - results.length);
      for (const sw of subWitnesses) {
        const headVal = buildMWitness(col0Type, spec.tag, sw.slice(0, spec.argTypes.length));
        results.push([headVal, ...sw.slice(spec.argTypes.length)]);
      }
    }
    return results;
  }

  const defMat = defaultMatrix(matrix);
  const restWitnesses = collectUncoveredWitnesses(defMat, restCols, maxSamples);
  if (restWitnesses.length === 0) return [];
  const missingCtors = ctors.filter((c) => !present.has(c.tag));
  for (const mc of missingCtors) {
    for (const rw of restWitnesses) {
      if (results.length >= maxSamples) break;
      const headVal = buildMWitness(col0Type, mc.tag, mc.argTypes.map(defaultMWitness));
      results.push([headVal, ...rw]);
    }
    if (results.length >= maxSamples) break;
  }
  return results;
}

export function intersectMPat(a: MPat, b: MPat, mt: MType): MPat | null {
  if (a.kind === 'wild') return b;
  if (b.kind === 'wild') return a;
  if (a.kind === 'or') {
    const items = a.items.map((x) => intersectMPat(x, b, mt)).filter((x): x is MPat => x !== null);
    return items.length === 0 ? null : items.length === 1 ? items[0]! : { kind: 'or', items };
  }
  if (b.kind === 'or') {
    const items = b.items.map((y) => intersectMPat(a, y, mt)).filter((x): x is MPat => x !== null);
    return items.length === 0 ? null : items.length === 1 ? items[0]! : { kind: 'or', items };
  }
  if (a.tag !== b.tag || a.args.length !== b.args.length) return null;
  const spec = mTypeCtors(mt).find((c) => c.tag === a.tag);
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

  const matrix: MPat[][] = decl.rows.map((row) =>
    row.patterns.map((pat, idx) => compileMPat(pat, mTypes[idx]!, paramTypes[idx]!, area, program)),
  );

  // Exhaustiveness (E302)
  const uncovered = collectUncoveredWitnesses(matrix, mTypes, MAX_WITNESS_SAMPLES + 1);
  if (uncovered.length > 0) {
    const shown = uncovered.slice(0, MAX_WITNESS_SAMPLES).map((t) => formatTupleWitness(paramNames, t));
    const more = uncovered.length > MAX_WITNESS_SAMPLES ? ', ...' : '';
    addDiag(
      diags,
      'E302',
      area.file,
      decl.name.span,
      `Grid "${decl.name.name}" does not cover all domain combinations; missing: ${shown.join(', ')}${more}.`,
      { area: area.areaName },
    );
  }

  // Pairwise disjointness (E303)
  const overlaps: OverlapWitness[] = [];
  for (let i = 0; i < matrix.length; i++) {
    for (let j = i + 1; j < matrix.length; j++) {
      const inter: MPat[] = [];
      let possible = true;
      for (let c = 0; c < mTypes.length; c++) {
        const p = intersectMPat(matrix[i]![c]!, matrix[j]![c]!, mTypes[c]!);
        if (p === null) { possible = false; break; }
        inter.push(p);
      }
      if (!possible) continue;
      const witness = findUsefulWitness([], inter, mTypes);
      if (witness !== null) overlaps.push({ first: i, second: j, witness: formatTupleWitness(paramNames, witness) });
    }
  }
  for (const ov of overlaps) {
    addDiag(diags, 'E303', area.file, decl.rows[ov.second]!.span,
      `Grid row ${ov.second + 1} overlaps with row ${ov.first + 1} in "${decl.name.name}" on ${ov.witness}.`,
      { area: area.areaName });
  }
  for (let i = 0; i < matrix.length; i++) {
    if (findUsefulWitness(matrix.slice(0, i), matrix[i]!, mTypes) === null) {
      addDiag(diags, 'E304', area.file, decl.rows[i]!.span,
        `Dead grid row ${i + 1} in "${decl.name.name}": shadowed by prior rows or unreachable.`,
        { area: area.areaName });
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
  readonly overlaps: readonly OverlapWitness[];
  readonly deadArms: readonly number[];
} | null {
  const mt = compileMType(scrutineeType, area, program, { allowOpaqueLeaf: true, maxSetElem });
  if (mt === null) return null;
  const colTypes = [mt] as const;
  const matrix: MPat[][] = patterns.map((p) => [compileMPat(p, mt, scrutineeType, area, program)]);

  const uncoveredVals = collectUncoveredWitnesses(matrix, colTypes, MAX_WITNESS_SAMPLES + 1);
  const shown = uncoveredVals.slice(0, MAX_WITNESS_SAMPLES).map((w) => formatCanonValue(w[0]!));
  const uncoveredSuffix = uncoveredVals.length > MAX_WITNESS_SAMPLES ? formatUncoveredSuffix(uncoveredVals.length, MAX_WITNESS_SAMPLES) : '';

  const overlaps: OverlapWitness[] = [];
  if (!byPriority) {
    for (let i = 0; i < matrix.length; i++) {
      for (let j = i + 1; j < matrix.length; j++) {
        const inter = intersectMPat(matrix[i]![0]!, matrix[j]![0]!, mt);
        if (inter === null) continue;
        const w = findUsefulWitness([], [inter], colTypes);
        if (w !== null) overlaps.push({ first: i, second: j, witness: formatCanonValue(w[0]!) });
      }
    }
  }

  const deadArms: number[] = [];
  for (let i = 0; i < matrix.length; i++) {
    if (findUsefulWitness(matrix.slice(0, i), matrix[i]!, colTypes) === null) {
      deadArms.push(i);
    }
  }

  return { uncovered: shown, uncoveredSuffix, overlaps, deadArms };
}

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
