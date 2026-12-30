/**
 * Trust-boundary decision witness replay (`grid`, `cases` rule, and `match`) over Canon's
 * pure evaluator with defensive `CanonValue` validation.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { buildParamEnv, formatTupleWitness } from '../decision/common.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalPureExpr, EvalAbortError, matchPattern, type CanonValue } from '../evaluator.ts';
import { classifyWitnessReplay } from './canon_verification_backend.rules.canon.ts';
import { validateRuntimeCanonValue } from './replay-value.ts';
import {
  MATCH_SCRUTINEE_BINDING,
  type DecisionQuestionTarget,
  type IrBindingWitness,
  type WitnessReplayVerdict,
} from './types.ts';

export interface DecisionReplayReport {
  readonly verdict: WitnessReplayVerdict;
  readonly validInputs: boolean;
  readonly confirmedKind?: 'uncovered' | 'overlap';
  readonly matchedClauses: readonly number[];
  readonly formattedWitness?: string;
  readonly reason?: string;
}

function invalidDecision(reason?: string): DecisionReplayReport {
  return {
    verdict: classifyWitnessReplay(false, false, false, true, true),
    validInputs: false,
    matchedClauses: [],
    ...(reason !== undefined ? { reason } : {}),
  };
}

function spuriousDecision(matchedClauses: readonly number[], formattedWitness?: string, reason?: string): DecisionReplayReport {
  return {
    verdict: classifyWitnessReplay(false, true, false, true, true),
    validInputs: true,
    matchedClauses,
    ...(formattedWitness !== undefined ? { formattedWitness } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function confirmedDecision(
  confirmedKind: 'uncovered' | 'overlap',
  matchedClauses: readonly number[],
  formattedWitness: string,
): DecisionReplayReport {
  return {
    verdict: classifyWitnessReplay(false, true, false, false, true),
    validInputs: true,
    confirmedKind,
    matchedClauses,
    formattedWitness,
  };
}

function extractValidatedParams(
  params: readonly { readonly name: string; readonly type: import('../types.ts').SemType }[],
  bindings: Readonly<Record<string, CanonValue>>,
  area: AreaEnv,
  program: ProgramEnv,
  kindLabel: string,
): { readonly ok: true; readonly tuple: readonly CanonValue[] } | { readonly ok: false; readonly reason: string } {
  const tuple: CanonValue[] = [];
  for (const p of params) {
    if (!Object.prototype.hasOwnProperty.call(bindings, p.name)) {
      return { ok: false, reason: `Missing ${kindLabel} parameter "${p.name}".` };
    }
    const val = bindings[p.name];
    const valid = validateRuntimeCanonValue(val, p.type, area, program);
    if (!valid.ok) {
      return { ok: false, reason: `${kindLabel} parameter "${p.name}" invalid: ${valid.message}` };
    }
    tuple.push(val as CanonValue);
  }
  return { ok: true, tuple };
}

/**
 * Replays a concrete `IrBindingWitness` against a `grid`, `cases` rule, or `match` decision
 * target using Canon's evaluator to verify uncovered or overlapping clauses.
 *
 * Dead clauses (`E304`) are universal unreachability claims and are explicitly rejected as
 * single-binding witnesses.
 */
export function replayDecisionWitness(params: {
  readonly witness: IrBindingWitness;
  readonly target: DecisionQuestionTarget;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
}): DecisionReplayReport {
  const { witness, target, area, program } = params;

  if (witness.decisionKind === 'dead_clause') {
    return invalidDecision('Dead-clause (E304) is a universal unreachability claim and cannot be confirmed by a single input binding.');
  }

  if (target.kind === 'grid') {
    const entry = area.callables.get(target.decl.name.name);
    if (entry === undefined || entry.kind !== 'grid') return invalidDecision('Grid declaration not found.');
    const extracted = extractValidatedParams(entry.params, witness.bindings, area, program, 'Grid');
    if (!extracted.ok) return invalidDecision(extracted.reason);

    const paramNames = entry.params.map(p => p.name);
    const env = buildParamEnv(paramNames, extracted.tuple);
    for (const skip of target.decl.skips) {
      try {
        const res = evalPureExpr(skip.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          return spuriousDecision([], undefined, 'Witness tuple is excluded by a skip condition.');
        }
      } catch (e) {
        if (e instanceof EvalAbortError) return invalidDecision(e.message);
        throw e;
      }
    }
    const matched: number[] = [];
    for (let r = 0; r < target.decl.rows.length; r++) {
      const row = target.decl.rows[r]!;
      if (row.patterns.every((pat, idx) => matchPattern(pat, extracted.tuple[idx]!, area, program) !== null)) {
        matched.push(r);
      }
    }
    const formatted = formatTupleWitness(paramNames, extracted.tuple);
    if (matched.length === 0) return confirmedDecision('uncovered', matched, formatted);
    if (matched.length >= 2) return confirmedDecision('overlap', matched, formatted);
    return spuriousDecision(matched, formatted, `Witness ${formatted} matches unique row ${matched[0]! + 1}.`);
  }

  if (target.kind === 'rule' && target.decl.body.kind === 'cases') {
    const entry = area.callables.get(target.decl.name.name);
    if (entry === undefined || entry.kind !== 'rule') return invalidDecision('Rule declaration not found.');
    if (entry.purity !== 'pure') {
      return invalidDecision(`StateReader rule "${target.decl.name.name}" cannot be replayed purely without state.`);
    }
    const extracted = extractValidatedParams(entry.params, witness.bindings, area, program, 'Rule');
    if (!extracted.ok) return invalidDecision(extracted.reason);

    const paramNames = entry.params.map(p => p.name);
    const env = buildParamEnv(paramNames, extracted.tuple);
    const body = target.decl.body;
    try {
      for (const skip of body.skips) {
        const res = evalPureExpr(skip.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          return spuriousDecision([], undefined, 'Witness tuple is excluded by a skip condition.');
        }
      }
      const matched: number[] = [];
      for (let i = 0; i < body.whens.length; i++) {
        const res = evalPureExpr(body.whens[i]!.condition, env, area, program);
        if (res.kind === 'bool' && res.value) {
          matched.push(i);
          // Match `src/core/decision/rule.ts`: short-circuit on first match under `by priority`
          if (target.decl.byPriority) break;
        }
      }
      const formatted = formatTupleWitness(paramNames, extracted.tuple);
      if (matched.length === 0 && body.otherwise === undefined) return confirmedDecision('uncovered', matched, formatted);
      if (!target.decl.byPriority && matched.length >= 2) return confirmedDecision('overlap', matched, formatted);
      return spuriousDecision(matched, formatted, `Rule witness ${formatted} is covered without overlap.`);
    } catch (err) {
      return invalidDecision(err instanceof Error ? err.message : String(err));
    }
  }

  if (target.kind !== 'match') return invalidDecision('Unsupported decision target kind.');
  const scrutineeVal =
    witness.scrutineeValue ?? witness.bindings[MATCH_SCRUTINEE_BINDING] ?? witness.bindings['scrutinee'];
  if (scrutineeVal === undefined) {
    return invalidDecision(`Missing match scrutinee value (provide scrutineeValue or "${MATCH_SCRUTINEE_BINDING}").`);
  }
  const valid = validateRuntimeCanonValue(scrutineeVal, target.match.scrutineeType, area, program);
  if (!valid.ok) return invalidDecision(`Match scrutinee invalid: ${valid.message}`);

  const matched: number[] = [];
  for (let i = 0; i < target.match.expr.arms.length; i++) {
    if (matchPattern(target.match.expr.arms[i]!.pattern, scrutineeVal, area, program) !== null) {
      matched.push(i);
      if (target.match.expr.byPriority) break;
    }
  }
  const formatted = formatTupleWitness(['scrutinee'], [scrutineeVal]);
  if (matched.length === 0) return confirmedDecision('uncovered', matched, formatted);
  if (!target.match.expr.byPriority && matched.length >= 2) return confirmedDecision('overlap', matched, formatted);
  return spuriousDecision(matched, formatted, `Match witness ${formatted} is covered without overlap.`);
}
