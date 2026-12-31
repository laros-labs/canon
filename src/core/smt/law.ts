/**
 * Pure SMT-LIB2 encoding and model decoding for `solve_guard` and `prove_pure`.
 *
 * Every SAT witness decodes into a concrete `IrBindingWitness` intended for mandatory
 * trust-boundary replay via `replayIrBindingWitness`.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue } from '../eval/values.ts';
import type { IrLaw } from '../ir/types.ts';
import {
  makeUnknownVerdict,
  makeWitnessVerdict,
  type IrBindingWitness,
  type ProvePureQuestion,
  type SolveGuardQuestion,
  type SolverVerdict,
} from '../verification/types.ts';
import { createSmtContextWithWhere, lowerIrExprToSmt } from './lower-expr.ts';
import { buildSmtScript, declareSmtVar, decodeSmtTerm, type SmtLowerContext, type SmtTerm } from './lower-type.ts';
import { parseSmtModelValues, smtNot } from './sexpr.ts';
import { smtNonSatResultToVerdict, type SmtLowerResult, type SmtRawResult } from './types.ts';

export interface EncodedLawSmtQuery {
  readonly smtLib2: string;
  readonly varTerms: ReadonlyMap<string, SmtTerm>;
  readonly unsatDetail: string;
  readonly recTruncated?: { readonly maxDepth: number; readonly rules: readonly string[] };
  /** Validates a `sat` witness in Core when `recTruncated` is present to reject truncation-fabricated models. */
  readonly validateTruncatedWitness?: (witness: IrBindingWitness) => boolean;
}

function extractRecTruncated(ctx: SmtLowerContext): EncodedLawSmtQuery['recTruncated'] {
  if (ctx.recTruncatedDepth === undefined) return undefined;
  return { maxDepth: ctx.recTruncatedDepth, rules: [...ctx.recTruncatedRuleNames].sort() };
}

function declareLawQuantifiers(
  law: IrLaw,
  ctx: SmtLowerContext,
): SmtLowerResult<Map<string, SmtTerm>> {
  const varTerms = new Map<string, SmtTerm>();
  for (const q of law.quantifiers) {
    if (q.kind !== 'vars' || q.domainKind !== 'type') {
      return { supported: false, reason: `Law "${law.name}" quantifier "${q.kind}" is outside pure SMT fragment.` };
    }
    for (const name of q.names) {
      const decl = declareSmtVar(`q_${name}`, q.varType, ctx);
      if (!decl.supported) return decl;
      varTerms.set(name, decl.value);
    }
  }
  return { supported: true, value: varTerms };
}

/** Encodes a `SolveGuardQuestion` into an SMT-LIB2 satisfiability query for the guard conjuncts. */
export function encodeSolveGuardSmt(
  question: SolveGuardQuestion,
  maxInlineDepth = 8,
): SmtLowerResult<EncodedLawSmtQuery> {
  if (question.law.mode === 'reachable') {
    return { supported: false, reason: `Reachable law "${question.law.name}" requires reach_trace BMC, not solve_guard.` };
  }
  const ctx = createSmtContextWithWhere(question.area, question.program, maxInlineDepth);
  const vars = declareLawQuantifiers(question.law, ctx);
  if (!vars.supported) return vars;
  const env = { locals: vars.value, inlineDepth: 0, currentArea: question.area };

  const guardAssertions: string[] = [];
  for (const conj of question.obligation.conjuncts) {
    const lc = lowerIrExprToSmt(conj.expr, env, ctx);
    if (!lc.supported) return lc;
    if (lc.value.kind !== 'bool') return { supported: false, reason: `Guard conjunct "${conj.text}" did not lower to Bool.` };
    guardAssertions.push(lc.value.expr);
  }

  const recTruncated = extractRecTruncated(ctx);
  const validateTruncatedWitness =
    recTruncated !== undefined
      ? (witness: IrBindingWitness): boolean => {
          try {
            const localEnv = new Map<string, CanonValue>(Object.entries(witness.bindings));
            for (const conj of question.obligation.conjuncts) {
              const v = evalIrExpr(conj.expr, localEnv, question.irArea, question.area, question.program, undefined, 0);
              if (v.kind !== 'bool' || !v.value) return false;
            }
            return true;
          } catch {
            return false;
          }
        }
      : undefined;
  return {
    supported: true,
    value: {
      smtLib2: buildSmtScript(ctx, guardAssertions),
      varTerms: vars.value,
      unsatDetail: `Guard for law "${question.law.name}" is unsatisfiable (SMT UNSAT).`,
      ...(recTruncated !== undefined ? { recTruncated } : {}),
      ...(validateTruncatedWitness !== undefined ? { validateTruncatedWitness } : {}),
    },
  };
}

/** Encodes a `ProvePureQuestion` into an SMT-LIB2 validity query (`where /\ not body`). */
export function encodeProvePureSmt(
  question: ProvePureQuestion,
  maxInlineDepth = 8,
): SmtLowerResult<EncodedLawSmtQuery> {
  if (question.law.mode !== 'pure') {
    return { supported: false, reason: `prove_pure requires a [pure] law; "${question.law.name}" is [${question.law.mode}].` };
  }
  const ctx = createSmtContextWithWhere(question.area, question.program, maxInlineDepth);
  const vars = declareLawQuantifiers(question.law, ctx);
  if (!vars.supported) return vars;
  const env = { locals: vars.value, inlineDepth: 0, currentArea: question.area };

  const assertions: string[] = [];
  if (question.law.where !== undefined) {
    const lw = lowerIrExprToSmt(question.law.where, env, ctx);
    if (!lw.supported) return lw;
    if (lw.value.kind !== 'bool') return { supported: false, reason: 'Law where guard did not lower to Bool.' };
    assertions.push(lw.value.expr);
  }
  const lb = lowerIrExprToSmt(question.law.body, env, ctx);
  if (!lb.supported) return lb;
  if (lb.value.kind !== 'bool') return { supported: false, reason: 'Law body did not lower to Bool.' };
  assertions.push(smtNot(lb.value.expr));

  const recTruncated = extractRecTruncated(ctx);
  const validateTruncatedWitness =
    recTruncated !== undefined
      ? (witness: IrBindingWitness): boolean => {
          try {
            const localEnv = new Map<string, CanonValue>(Object.entries(witness.bindings));
            if (question.law.where !== undefined) {
              const w = evalIrExpr(question.law.where, localEnv, question.irArea, question.area, question.program, undefined, 0);
              if (w.kind !== 'bool' || !w.value) return false;
            }
            const b = evalIrExpr(question.law.body, localEnv, question.irArea, question.area, question.program, undefined, 0);
            return b.kind === 'bool' && !b.value;
          } catch {
            return false;
          }
        }
      : undefined;
  return {
    supported: true,
    value: {
      smtLib2: buildSmtScript(ctx, assertions),
      varTerms: vars.value,
      unsatDetail: `Pure law "${question.law.name}" proved valid for all inputs (SMT UNSAT).`,
      ...(recTruncated !== undefined ? { recTruncated } : {}),
      ...(validateTruncatedWitness !== undefined ? { validateTruncatedWitness } : {}),
    },
  };
}

/** Decodes a SAT model for a law query into a concrete {@link IrBindingWitness}. */
export function decodeLawSmtWitness(
  query: EncodedLawSmtQuery,
  modelText: string,
): IrBindingWitness | null {
  const model = parseSmtModelValues(modelText);
  const bindings: Record<string, CanonValue> = {};
  for (const [name, term] of query.varTerms) {
    const val = decodeSmtTerm(term, model);
    if (val === null) return null;
    bindings[name] = val;
  }
  return { kind: 'ir_binding', bindings };
}

/** Interprets a raw SMT result for `solve_guard` or `prove_pure` into a unified {@link SolverVerdict}. */
export function interpretLawSmtResult(
  backendId: string,
  query: EncodedLawSmtQuery,
  raw: SmtRawResult,
): SolverVerdict {
  if (raw.status === 'sat') {
    const witness =
      raw.modelText !== undefined
        ? decodeLawSmtWitness(query, raw.modelText)
        : query.varTerms.size === 0
          ? ({ kind: 'ir_binding', bindings: {} } as const)
          : null;
    if (witness === null) {
      return makeUnknownVerdict(backendId, 'budget_exhausted', {
        detail: 'SMT solver returned sat, but model extraction into CanonValue bindings failed.',
      });
    }
    if (query.recTruncated !== undefined && query.validateTruncatedWitness !== undefined && !query.validateTruncatedWitness(witness)) {
      return makeUnknownVerdict(backendId, 'unsupported_fragment', {
        detail: `SMT sat model depended on depth-truncated recursive rule(s) (${query.recTruncated.rules.join(', ')}) past depth ${query.recTruncated.maxDepth} and was rejected.`,
      });
    }
    return makeWitnessVerdict(backendId, witness);
  }
  if (raw.status === 'unsat' && query.recTruncated !== undefined) {
    return makeUnknownVerdict(backendId, 'unsupported_fragment', {
      detail: `Depth-bounded recursive rule(s) (${query.recTruncated.rules.join(', ')}) reached truncation depth ${query.recTruncated.maxDepth} in SMT; cannot emit unbounded smt_unsat proof.`,
    });
  }
  return smtNonSatResultToVerdict(backendId, raw, { unsatDetail: query.unsatDetail });
}
