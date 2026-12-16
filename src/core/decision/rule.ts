import type { Expr, RuleDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import {
  enumerateFiniteValues,
  evalPureExpr,
  EvalAbortError,
  type CanonValue,
} from '../evaluator.ts';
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

function evalRuleCondition(
  expr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  ruleName: string,
  paramNames: readonly string[],
  tuple: readonly CanonValue[],
  diags: Diagnostic[],
): boolean | 'abort' {
  try {
    const cond = evalPureExpr(expr, env, area, program);
    return cond.kind === 'bool' && cond.value;
  } catch (e) {
    if (e instanceof EvalAbortError) {
      addDiag(
        diags,
        'E306',
        fileForSpan(area, expr.span),
        expr.span,
        `Cannot statically decide rule "${ruleName}" on ${formatTupleWitness(paramNames, tuple)}: ${e.message}`,
        { area: area.areaName },
      );
      return 'abort';
    }
    throw e;
  }
}

/**
 * Verifies exhaustiveness, disjointness, and dead clauses for a `cases` rule declaration.
 */
export function checkRuleDecision(
  decl: RuleDecl,
  area: AreaEnv,
  program: ProgramEnv,
  existingDiags: readonly Diagnostic[],
  diags: Diagnostic[],
): void {
  if (decl.body.kind !== 'cases') return;
  const declFile = fileForSpan(area, decl.span);
  if (hasPriorErrorInSpan(decl.span, declFile, existingDiags)) return;

  const entry = area.callables.get(decl.name.name);
  if (entry === undefined || entry.kind !== 'rule') return;

  const body = decl.body;
  if (entry.purity !== 'pure') {
    if (!(decl.byPriority && body.otherwise !== undefined)) {
      addDiag(
        diags,
        'E306',
        declFile,
        decl.name.span,
        `StateReader rule "${decl.name.name}" cannot be finitely enumerated and must use "by priority" with an "otherwise" fallback.`,
        { area: area.areaName },
      );
    }
    return;
  }

  const domains: (readonly CanonValue[])[] = [];
  let finite = true;
  let productSize = 1;

  for (const p of entry.params) {
    const vals = enumerateFiniteValues(p.type, area, program, {
      maxSize: MAX_PRODUCT_DOMAIN,
    });
    if (vals === null) {
      finite = false;
      break;
    }
    productSize *= vals.length;
    if (productSize > MAX_PRODUCT_DOMAIN) {
      finite = false;
      break;
    }
    domains.push(vals);
  }

  if (!finite) {
    if (!(decl.byPriority && body.otherwise !== undefined)) {
      addDiag(
        diags,
        'E306',
        declFile,
        decl.name.span,
        `Rule "${decl.name.name}" has a non-finite or unbounded parameter domain and must use "by priority" with an "otherwise" fallback.`,
        { area: area.areaName },
      );
    }
    return;
  }

  const paramNames = entry.params.map((p) => p.name);
  const skipHits = new Array<number>(body.skips.length).fill(0);
  const whenHits = new Array<number>(body.whens.length).fill(0);
  let otherwiseHits = 0;
  const uncoveredTuples: (readonly number[])[] = [];
  const overlapWitnesses = new Map<string, OverlapWitness>();

  let aborted = false;
  forEachTuple(domains, (tuple, indices) => {
    const env = buildParamEnv(paramNames, tuple);

    let skipped = false;
    for (let i = 0; i < body.skips.length; i++) {
      const res = evalRuleCondition(
        body.skips[i]!.condition,
        env,
        area,
        program,
        decl.name.name,
        paramNames,
        tuple,
        diags,
      );
      if (res === 'abort') {
        aborted = true;
        return false;
      }
      if (res) {
        skipHits[i]! += 1;
        skipped = true;
        break;
      }
    }
    if (skipped) return;

    if (decl.byPriority) {
      let hit = false;
      for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
        const res = evalRuleCondition(
          body.whens[wIdx]!.condition,
          env,
          area,
          program,
          decl.name.name,
          paramNames,
          tuple,
          diags,
        );
        if (res === 'abort') {
          aborted = true;
          return false;
        }
        if (res) {
          whenHits[wIdx]! += 1;
          hit = true;
          break;
        }
      }
      if (!hit) {
        if (body.otherwise !== undefined) {
          otherwiseHits += 1;
        } else {
          uncoveredTuples.push([...indices]);
        }
      }
      return;
    }

    // Non-priority rule: evaluate all clauses to check totality + overlap
    const matched: number[] = [];
    for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
      const res = evalRuleCondition(
        body.whens[wIdx]!.condition,
        env,
        area,
        program,
        decl.name.name,
        paramNames,
        tuple,
        diags,
      );
      if (res === 'abort') {
        aborted = true;
        return false;
      }
      if (res) {
        matched.push(wIdx);
        whenHits[wIdx]! += 1;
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
      `Rule "${decl.name.name}" does not cover all domain combinations; missing: ${missing}.`,
      { area: area.areaName },
    );
  }

  emitGroupedOverlapDiagnostics({
    groups: groupOverlapWitnesses(overlapWitnesses.values()),
    diags,
    file: declFile,
    areaName: area.areaName,
    spanForIndex: (idx) => body.whens[idx]!.span,
    pluralNoun: 'clauses',
    formatMessage: (g, omittedSuffix) => {
      const extra = g.extraFirstCount > 0 ? ` (and ${g.extraFirstCount} other earlier clause${g.extraFirstCount === 1 ? '' : 's'})` : '';
      return `Clause ${g.second + 1} overlaps with clause ${g.first + 1}${extra} in rule "${decl.name.name}" on ${g.witness}; reorder or declare "by priority".${omittedSuffix}`;
    },
  });

  for (let i = 0; i < body.skips.length; i++) {
    if (skipHits[i] === 0) {
      addDiag(
        diags,
        'E304',
        declFile,
        body.skips[i]!.span,
        `Dead "skip when" clause in rule "${decl.name.name}": condition matches no non-skipped input.`,
        { area: area.areaName },
      );
    }
  }

  for (let wIdx = 0; wIdx < body.whens.length; wIdx++) {
    if (whenHits[wIdx] === 0) {
      addDiag(
        diags,
        'E304',
        declFile,
        body.whens[wIdx]!.span,
        `Dead "when" clause ${wIdx + 1} in rule "${decl.name.name}": reachable inputs are already handled or excluded.`,
        { area: area.areaName },
      );
    }
  }

  if (decl.byPriority && body.otherwise !== undefined && otherwiseHits === 0) {
    addDiag(
      diags,
      'E304',
      declFile,
      body.otherwise.span,
      `Dead "otherwise" clause in rule "${decl.name.name}": earlier "when" clauses already cover all remaining inputs.`,
      { area: area.areaName },
    );
  }
}
