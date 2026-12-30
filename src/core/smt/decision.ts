/**
 * Pure SMT-LIB2 encoding for `check_decision` (exhaustiveness and overlap across
 * `grid`, `cases` rule, and `match`, honoring `by priority` and `skip when`).
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { CanonValue } from '../eval/values.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import { lowerPattern } from '../ir/lower-patterns.ts';
import type { IrPat } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import {
  makeProvedVerdict,
  makeUnknownVerdict,
  makeWitnessVerdict,
  MATCH_SCRUTINEE_BINDING,
  type CheckDecisionQuestion,
  type IrBindingWitness,
  type SolverVerdict,
} from '../verification/types.ts';
import { createSmtContextWithWhere, lowerIrExprToSmt } from './lower-expr.ts';
import { lowerIrPatToSmt } from './lower-pat.ts';
import { buildSmtScript, declareSmtVar, decodeSmtTerm, type SmtTerm } from './lower-type.ts';
import { parseSmtModelValues, smtAnd, smtNot, smtOr } from './sexpr.ts';
import {
  smtNonSatResultToVerdict,
  type SmtLowerResult,
  type SmtRawResult,
} from './types.ts';

export interface EncodedDecisionSmtQuery {
  readonly kind: 'uncovered' | 'overlap';
  readonly smtLib2: string;
  readonly isMatch: boolean;
  readonly paramTerms: ReadonlyMap<string, SmtTerm>;
}

export interface EncodedDecisionSmtPlan {
  readonly queries: readonly EncodedDecisionSmtQuery[];
}

function buildOverlapDisjunction(branchConds: readonly string[]): string | null {
  const pairs: string[] = [];
  for (let i = 0; i < branchConds.length; i++) {
    for (let j = i + 1; j < branchConds.length; j++) {
      pairs.push(smtAnd([branchConds[i]!, branchConds[j]!]));
    }
  }
  return pairs.length > 0 ? smtOr(pairs) : null;
}

function lowerBoolConditions(
  exprs: readonly import('../ast.ts').Expr[],
  lowerCtx: { readonly area: import('../env.ts').AreaEnv; readonly program: import('../env.ts').ProgramEnv; readonly vars: ReadonlyMap<string, SemType> },
  env: { readonly locals: ReadonlyMap<string, SmtTerm>; readonly inlineDepth: number; readonly currentArea: import('../env.ts').AreaEnv },
  ctx: import('./lower-type.ts').SmtLowerContext,
  label: string,
): SmtLowerResult<string[]> {
  const out: string[] = [];
  for (const e of exprs) {
    const ir = lowerExpr(e, lowerCtx, { kind: 'bool' });
    const lowered = lowerIrExprToSmt(ir, env, ctx);
    if (!lowered.supported) return lowered;
    if (lowered.value.kind !== 'bool') return { supported: false, reason: `${label} did not lower to Bool.` };
    out.push(lowered.value.expr);
  }
  return { supported: true, value: out };
}

/** Encodes a `CheckDecisionQuestion` into one or two SMT-LIB2 scripts (uncovered + overlap). */
export function encodeDecisionCheckSmt(
  question: CheckDecisionQuestion,
  maxInlineDepth = 8,
): SmtLowerResult<EncodedDecisionSmtPlan> {
  const { target, area, program } = question;
  const ctx = createSmtContextWithWhere(area, program, maxInlineDepth);
  const paramTerms = new Map<string, SmtTerm>();
  let skipConds: string[] = [];
  let branchConds: string[] = [];
  let byPriority = false;
  let hasOtherwise = false;
  let isMatch = false;

  if (target.kind === 'grid') {
    const entry = area.callables.get(target.decl.name.name);
    if (entry === undefined || entry.kind !== 'grid') {
      return { supported: false, reason: `Grid "${target.decl.name.name}" not found.` };
    }
    const paramList: SmtTerm[] = [];
    const paramTypes = new Map<string, SemType>();
    for (const p of entry.params) {
      const decl = declareSmtVar(`p_${p.name}`, p.type, ctx);
      if (!decl.supported) return decl;
      paramTerms.set(p.name, decl.value);
      paramTypes.set(p.name, p.type);
      paramList.push(decl.value);
    }
    const skips = lowerBoolConditions(
      target.decl.skips.map(s => s.condition),
      { area, program, vars: paramTypes },
      { locals: paramTerms, inlineDepth: 0, currentArea: area },
      ctx,
      'Grid skip condition',
    );
    if (!skips.supported) return skips;
    skipConds = skips.value;
    for (const row of target.decl.rows) {
      const rowConds: string[] = [];
      for (let i = 0; i < row.patterns.length; i++) {
        const irPat: IrPat = lowerPattern(row.patterns[i]!, entry.params[i]!.type, { area, program }).irPat;
        const pm = lowerIrPatToSmt(irPat, paramList[i]!, ctx);
        if (!pm.supported) return pm;
        rowConds.push(pm.value.cond);
      }
      branchConds.push(smtAnd(rowConds));
    }
  } else if (target.kind === 'rule' && target.decl.body.kind === 'cases') {
    const entry = area.callables.get(target.decl.name.name);
    if (entry === undefined || entry.kind !== 'rule') {
      return { supported: false, reason: `Rule "${target.decl.name.name}" not found.` };
    }
    if (entry.purity !== 'pure') {
      return { supported: false, reason: `StateReader rule "${target.decl.name.name}" is outside pure SMT decision checking.` };
    }
    byPriority = target.decl.byPriority;
    hasOtherwise = target.decl.body.otherwise !== undefined;
    const paramTypes = new Map<string, SemType>();
    for (const p of entry.params) {
      const decl = declareSmtVar(`p_${p.name}`, p.type, ctx);
      if (!decl.supported) return decl;
      paramTerms.set(p.name, decl.value);
      paramTypes.set(p.name, p.type);
    }
    const env = { locals: paramTerms, inlineDepth: 0, currentArea: area };
    const lowerCtx = { area, program, vars: paramTypes };
    const skips = lowerBoolConditions(target.decl.body.skips.map(s => s.condition), lowerCtx, env, ctx, 'Rule skip condition');
    if (!skips.supported) return skips;
    skipConds = skips.value;
    const whens = lowerBoolConditions(target.decl.body.whens.map(w => w.condition), lowerCtx, env, ctx, 'Rule when condition');
    if (!whens.supported) return whens;
    branchConds = whens.value;
  } else if (target.kind === 'match') {
    isMatch = true;
    byPriority = target.match.expr.byPriority;
    const decl = declareSmtVar('scrutinee', target.match.scrutineeType, ctx);
    if (!decl.supported) return decl;
    paramTerms.set(MATCH_SCRUTINEE_BINDING, decl.value);
    for (const arm of target.match.expr.arms) {
      const irPat = lowerPattern(arm.pattern, target.match.scrutineeType, { area, program }).irPat;
      const pm = lowerIrPatToSmt(irPat, decl.value, ctx);
      if (!pm.supported) return pm;
      branchConds.push(pm.value.cond);
    }
  } else {
    return { supported: false, reason: 'Unsupported decision target for SMT encoding.' };
  }

  if (skipConds.length > 0) {
    ctx.assertions.push(`(assert ${smtNot(smtOr(skipConds))})`);
  }

  const queries: EncodedDecisionSmtQuery[] = [];
  if (!hasOtherwise) {
    const uncovered = smtNot(smtOr(branchConds));
    queries.push({
      kind: 'uncovered',
      smtLib2: buildSmtScript(ctx, [uncovered]),
      isMatch,
      paramTerms,
    });
  }
  if (!byPriority) {
    const overlap = buildOverlapDisjunction(branchConds);
    if (overlap !== null) {
      queries.push({
        kind: 'overlap',
        smtLib2: buildSmtScript(ctx, [overlap]),
        isMatch,
        paramTerms,
      });
    }
  }

  return { supported: true, value: { queries } };
}

/** Decodes a SAT model from a decision SMT query into a concrete {@link IrBindingWitness}. */
export function decodeDecisionSmtWitness(
  query: EncodedDecisionSmtQuery,
  modelText: string,
): IrBindingWitness | null {
  const model = parseSmtModelValues(modelText);
  const bindings: Record<string, CanonValue> = {};
  let scrutineeValue: CanonValue | undefined;
  for (const [name, term] of query.paramTerms) {
    const val = decodeSmtTerm(term, model);
    if (val === null) return null;
    if (query.isMatch && name === MATCH_SCRUTINEE_BINDING) {
      scrutineeValue = val;
    }
    bindings[name] = val;
  }
  return {
    kind: 'ir_binding',
    bindings,
    ...(scrutineeValue !== undefined ? { scrutineeValue } : {}),
    decisionKind: query.kind,
  };
}

/** Interprets one decision query's `SmtRawResult`, returning `null` to continue on UNSAT. */
export function interpretDecisionQueryResult(
  backendId: string,
  query: EncodedDecisionSmtQuery,
  raw: SmtRawResult,
): SolverVerdict | null {
  if (raw.status === 'unsat') return null;
  if (raw.status === 'sat') {
    const witness = raw.modelText !== undefined ? decodeDecisionSmtWitness(query, raw.modelText) : null;
    if (witness === null) {
      return makeUnknownVerdict(backendId, 'budget_exhausted', {
        detail: `SMT solver returned sat for ${query.kind} check, but model extraction failed.`,
      });
    }
    return makeWitnessVerdict(backendId, witness, `SMT ${query.kind} counterexample.`);
  }
  return smtNonSatResultToVerdict(backendId, raw);
}

/** Returns the final `proved (smt_unsat)` verdict when every decision query returned UNSAT. */
export function makeDecisionUnsatProved(backendId: string): SolverVerdict {
  return makeProvedVerdict(backendId, { tag: 'smt_unsat' }, 'Decision exhaustiveness and disjointness proved via SMT UNSAT.');
}
