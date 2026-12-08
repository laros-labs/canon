import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type ProgramEnv } from '../env.ts';
import { enumerateFiniteValues, formatCanonValue, matchPattern } from '../evaluator.ts';
import {
  formatSemType,
  GRID_SET_ELEM_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY_V06,
} from '../types.ts';
import {
  formatUncoveredSuffix,
  hasPriorErrorInSpan,
  MAX_PRODUCT_DOMAIN,
  MAX_WITNESS_SAMPLES,
  recordOverlaps,
  type CollectedMatch,
  type OverlapWitness,
} from './common.ts';
import { checkMatchWithMaranget } from './maranget-witness.ts';

/**
 * Verifies exhaustiveness, disjointness, and dead arms for a collected `match` expression.
 */
export function checkMatchDecision(
  item: CollectedMatch,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  const { expr, scrutineeType, area } = item;
  if (hasPriorErrorInSpan(expr.span, area.file, existingDiags)) return;

  const isV06 = area.spec.version.minor >= 6;
  const maxSetElem = isV06 ? GRID_SET_ELEM_MAX_CARDINALITY_V06 : GRID_SET_ELEM_MAX_CARDINALITY;
  const domain = enumerateFiniteValues(scrutineeType, area, program, {
    allowOpaqueLeaf: true,
    maxSize: MAX_PRODUCT_DOMAIN,
    maxSetElem,
  });
  if (domain === null) {
    if (isV06) {
      const sym = checkMatchWithMaranget(
        scrutineeType,
        expr.arms.map((a) => a.pattern),
        expr.byPriority,
        area,
        program,
        maxSetElem,
      );
      if (sym !== null) {
        if (sym.uncovered.length > 0) {
          addDiag(
            diags,
            'E302',
            area.file,
            expr.span,
            `Non-exhaustive match expression; uncovered case(s): ${sym.uncovered.join(', ')}${sym.uncoveredSuffix}.`,
            { area: area.areaName },
          );
        }
        for (const ov of sym.overlaps) {
          addDiag(
            diags,
            'E303',
            area.file,
            expr.arms[ov.second]!.span,
            `Match arm ${ov.second + 1} overlaps with arm ${ov.first + 1} on ${ov.witness}; use disjoint patterns or "match by priority".`,
            { area: area.areaName },
          );
        }
        for (const idx of sym.deadArms) {
          addDiag(
            diags,
            'E304',
            area.file,
            expr.arms[idx]!.span,
            `Dead match arm ${idx + 1}: matches no remaining case.`,
            { area: area.areaName },
          );
        }
        return;
      }
    }
    const lastArm = expr.arms[expr.arms.length - 1];
    const hasCatchAll =
      expr.byPriority &&
      lastArm !== undefined &&
      (lastArm.pattern.kind === 'wildcard' ||
        (lastArm.pattern.kind === 'binder' && lastArm.pattern.subset === undefined));
    if (!hasCatchAll) {
      addDiag(
        diags,
        'E306',
        area.file,
        expr.span,
        `Non-finite match scrutinee (${formatSemType(scrutineeType)}) cannot be exhaustively verified; use "match by priority" with a trailing "_" arm.`,
        { area: area.areaName },
      );
    }
    return;
  }

  const armHits = new Array<number>(expr.arms.length).fill(0);
  let uncoveredCount = 0;
  const uncoveredSamples: string[] = [];
  const overlapWitnesses = new Map<string, OverlapWitness>();

  for (const val of domain) {
    if (expr.byPriority) {
      let matchedAny = false;
      for (let i = 0; i < expr.arms.length; i++) {
        if (matchPattern(expr.arms[i]!.pattern, val, area, program) !== null) {
          armHits[i]! += 1;
          matchedAny = true;
          break;
        }
      }
      if (!matchedAny) {
        uncoveredCount += 1;
        if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
          uncoveredSamples.push(formatCanonValue(val));
        }
      }
      continue;
    }

    const matched: number[] = [];
    for (let i = 0; i < expr.arms.length; i++) {
      if (matchPattern(expr.arms[i]!.pattern, val, area, program) !== null) {
        matched.push(i);
        armHits[i]! += 1;
      }
    }
    if (matched.length === 0) {
      uncoveredCount += 1;
      if (uncoveredSamples.length < MAX_WITNESS_SAMPLES) {
        uncoveredSamples.push(formatCanonValue(val));
      }
    } else if (matched.length >= 2) {
      recordOverlaps(matched, overlapWitnesses, formatCanonValue(val));
    }
  }

  if (uncoveredCount > 0) {
    const suffix = formatUncoveredSuffix(uncoveredCount, uncoveredSamples.length);
    addDiag(
      diags,
      'E302',
      area.file,
      expr.span,
      `Non-exhaustive match expression; uncovered case(s): ${uncoveredSamples.join(', ')}${suffix}.`,
      { area: area.areaName },
    );
  }

  for (const ov of overlapWitnesses.values()) {
    addDiag(
      diags,
      'E303',
      area.file,
      expr.arms[ov.second]!.span,
      `Match arm ${ov.second + 1} overlaps with arm ${ov.first + 1} on ${ov.witness}; use disjoint patterns or "match by priority".`,
      { area: area.areaName },
    );
  }

  for (let i = 0; i < expr.arms.length; i++) {
    if (armHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        area.file,
        expr.arms[i]!.span,
        `Dead match arm ${i + 1}: matches no remaining case.`,
        { area: area.areaName },
      );
    }
  }
}
