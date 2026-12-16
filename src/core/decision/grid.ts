import type { GridDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  EvalAbortError,
  matchPattern,
  type CanonValue,
} from '../evaluator.ts';
import {
  formatSemType,
  GRID_SET_ELEM_MAX_CARDINALITY,
} from '../types.ts';
import {
  buildParamEnv,
  emitGroupedOverlapDiagnostics,
  forEachTuple,
  formatTupleWitness,
  formatUncoveredWitnesses,
  groupOverlapWitnesses,
  hasPriorErrorInSpan,
  MAX_PRODUCT_DOMAIN,
  recordOverlaps,
  type OverlapWitness,
} from './common.ts';
import { checkGridWithMaranget } from './maranget-witness.ts';

/**
 * Verifies exhaustiveness, disjointness, and dead clauses/rows for a grid declaration.
 */
export function checkGridDecision(
  decl: GridDecl,
  area: AreaEnv,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  const declFile = fileForSpan(area, decl.span);
  if (hasPriorErrorInSpan(decl.span, declFile, existingDiags)) return;

  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'grid') return;
  if (entry.params.length === 0 || decl.rows.length === 0) return;

  const maxSetElem = GRID_SET_ELEM_MAX_CARDINALITY;

  if (decl.skips.length === 0) {
    const paramNames = entry.params.map((p) => p.name);
    const paramTypes = entry.params.map((p) => p.type);
    if (checkGridWithMaranget(decl, paramNames, paramTypes, area, program, maxSetElem, diags)) {
      return;
    }
  }

  const domains: (readonly CanonValue[])[] = [];
  for (const p of entry.params) {
    const vals = enumerateFiniteValues(p.type, area, program, {
      maxSize: MAX_PRODUCT_DOMAIN,
      maxSetElem,
    });
    if (vals === null) {
      addDiag(
        diags,
        'E306',
        declFile,
        p.span,
        `Cannot enumerate finite domain for grid parameter "${p.name}" (${formatSemType(p.type)}) of "${decl.name.name}".`,
        { area: area.areaName },
      );
      return;
    }
    domains.push(vals);
  }

  let productSize = 1;
  for (const dom of domains) {
    productSize *= dom.length;
    if (productSize > MAX_PRODUCT_DOMAIN) {
      addDiag(
        diags,
        'E306',
        declFile,
        decl.name.span,
        `Grid "${decl.name.name}" uses "skip when" over ${productSize} combinations (exceeds ${MAX_PRODUCT_DOMAIN}); remove "skip when" for symbolic Maranget checking.`,
        { area: area.areaName },
      );
      return;
    }
  }

  const paramNames = entry.params.map((p) => p.name);
  const skipHits = new Array<number>(decl.skips.length).fill(0);
  const rowHits = new Array<number>(decl.rows.length).fill(0);
  const uncoveredTuples: (readonly number[])[] = [];
  const overlapWitnesses = new Map<string, OverlapWitness>();

  let aborted = false;
  forEachTuple(domains, (tuple, indices) => {
    const env = buildParamEnv(paramNames, tuple);

    let skipped = false;
    for (let i = 0; i < decl.skips.length; i++) {
      try {
        const res = evalPureExpr(decl.skips[i]!.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          skipHits[i]! += 1;
          skipped = true;
          break;
        }
      } catch (e) {
        if (e instanceof EvalAbortError) {
          addDiag(
            diags,
            'E306',
            declFile,
            decl.skips[i]!.condition.span,
            `Cannot decide grid "${decl.name.name}" skip condition on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
            { area: area.areaName },
          );
          aborted = true;
          return false;
        }
        throw e;
      }
    }
    if (skipped) return;

    const matched: number[] = [];
    for (let rIdx = 0; rIdx < decl.rows.length; rIdx++) {
      const row = decl.rows[rIdx]!;
      let allMatch = true;
      for (let col = 0; col < row.patterns.length; col++) {
        if (matchPattern(row.patterns[col]!, tuple[col]!, area, program) === null) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        matched.push(rIdx);
        rowHits[rIdx]! += 1;
      }
    }

    if (matched.length === 0) {
      uncoveredTuples.push([...indices]);
    } else if (matched.length >= 2) {
      recordOverlaps(matched, overlapWitnesses, formatTupleWitness(paramNames, tuple));
    }
    return;
  });

  if (aborted) return;

  if (uncoveredTuples.length > 0) {
    const missing = formatUncoveredWitnesses(paramNames, domains, uncoveredTuples);
    addDiag(
      diags,
      'E302',
      declFile,
      decl.name.span,
      `Grid "${decl.name.name}" does not cover all domain combinations; missing: ${missing}.`,
      { area: area.areaName },
    );
  }

  emitGroupedOverlapDiagnostics({
    groups: groupOverlapWitnesses(overlapWitnesses.values()),
    diags,
    file: declFile,
    areaName: area.areaName,
    spanForIndex: (idx) => decl.rows[idx]!.span,
    pluralNoun: 'rows',
    formatMessage: (g, omittedSuffix) => {
      const extra = g.extraFirstCount > 0 ? ` (and ${g.extraFirstCount} other earlier row${g.extraFirstCount === 1 ? '' : 's'})` : '';
      return `Grid row ${g.second + 1} overlaps with row ${g.first + 1}${extra} in "${decl.name.name}" on ${g.witness}.${omittedSuffix}`;
    },
  });

  for (let i = 0; i < decl.skips.length; i++) {
    if (skipHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        declFile,
        decl.skips[i]!.span,
        `Dead "skip when" clause in grid "${decl.name.name}": condition matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }

  for (let rIdx = 0; rIdx < decl.rows.length; rIdx++) {
    if (rowHits[rIdx] === 0) {
      addDiag(
        diags,
        'E304',
        declFile,
        decl.rows[rIdx]!.span,
        `Dead row ${rIdx + 1} in grid "${decl.name.name}": matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }
}
