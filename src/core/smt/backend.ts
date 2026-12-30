/**
 * Pluggable Z3 `VerificationBackend` implementation wired over a host/WASM `SmtSolverExecutor`.
 *
 * Supports `check_decision`, `solve_guard`, `prove_pure`, and optional `reach_trace`
 * (delegated to `options.reachTraceHandler`, implemented by Track 2 Z3-BMC).
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import {
  makeUnknownVerdict,
  type CheckDecisionQuestion,
  type ProvePureQuestion,
  type ReachTraceQuestion,
  type SolveGuardQuestion,
  type SolverVerdict,
  type VerificationBackend,
  type VerificationCapability,
  type VerificationQuestion,
} from '../verification/types.ts';
import { runZ3ReachTraceBmc } from './bmc.ts';
import {
  encodeDecisionCheckSmt,
  interpretDecisionQueryResult,
  makeDecisionUnsatProved,
  type EncodedDecisionSmtQuery,
} from './decision.ts';
import {
  encodeProvePureSmt,
  encodeSolveGuardSmt,
  interpretLawSmtResult,
  type EncodedLawSmtQuery,
} from './law.ts';
import {
  DEFAULT_SMT_MAX_INLINE_DEPTH,
  DEFAULT_Z3_TIMEOUT_MS,
  type SmtSolverExecutor,
  type Z3BackendOptions,
} from './types.ts';

function encodeDecision(
  backendId: string,
  question: CheckDecisionQuestion,
  maxInlineDepth: number,
): { readonly ok: true; readonly queries: readonly EncodedDecisionSmtQuery[] } | { readonly ok: false; readonly verdict: SolverVerdict } {
  const encoded = encodeDecisionCheckSmt(question, maxInlineDepth);
  return encoded.supported
    ? { ok: true, queries: encoded.value.queries }
    : { ok: false, verdict: makeUnknownVerdict(backendId, 'unsupported_fragment', { detail: encoded.reason }) };
}

function encodeLaw(
  backendId: string,
  question: SolveGuardQuestion | ProvePureQuestion,
  maxInlineDepth: number,
): { readonly ok: true; readonly query: EncodedLawSmtQuery } | { readonly ok: false; readonly verdict: SolverVerdict } {
  const encoded =
    question.capability === 'solve_guard'
      ? encodeSolveGuardSmt(question, maxInlineDepth)
      : encodeProvePureSmt(question, maxInlineDepth);
  return encoded.supported
    ? { ok: true, query: encoded.value }
    : { ok: false, verdict: makeUnknownVerdict(backendId, 'unsupported_fragment', { detail: encoded.reason }) };
}

/**
 * Creates a pure Core `VerificationBackend` backed by `executor` (native Z3 CLI, WASM Z3,
 * or deterministic test mock).
 *
 * Advertises `check_decision`, `solve_guard`, `prove_pure`, plus `reach_trace` when
 * `options.reachTraceHandler` is provided. Exposes `verifySync` whenever `executor.solveSync`
 * is implemented so synchronous `checkProgram` / `checkDecisions` can escalate directly.
 */
export function createZ3VerificationBackend(
  executor: SmtSolverExecutor,
  options?: Z3BackendOptions,
): VerificationBackend {
  const id = options?.id ?? 'z3';
  const aliases = options?.aliases ?? ['smt'];
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_Z3_TIMEOUT_MS;
  const maxInlineDepth = options?.maxInlineDepth ?? DEFAULT_SMT_MAX_INLINE_DEPTH;
  const reachHandler =
    options?.reachTraceHandler === null
      ? undefined
      : (options?.reachTraceHandler ??
        ((q: ReachTraceQuestion, exec: SmtSolverExecutor) => runZ3ReachTraceBmc(q, exec, { backendId: id })));

  const capabilities: readonly VerificationCapability[] =
    reachHandler !== undefined
      ? ['check_decision', 'solve_guard', 'prove_pure', 'reach_trace']
      : ['check_decision', 'solve_guard', 'prove_pure'];

  const verify = async (question: VerificationQuestion): Promise<SolverVerdict> => {
    const timeoutMs = question.budget?.timeoutMs ?? defaultTimeoutMs;
    if (question.capability === 'check_decision') {
      const plan = encodeDecision(id, question, maxInlineDepth);
      if (!plan.ok) return plan.verdict;
      for (const q of plan.queries) {
        const verdict = interpretDecisionQueryResult(id, q, await executor.solve(q.smtLib2, timeoutMs));
        if (verdict !== null) return verdict;
      }
      return makeDecisionUnsatProved(id);
    }
    if (question.capability === 'solve_guard' || question.capability === 'prove_pure') {
      const plan = encodeLaw(id, question, maxInlineDepth);
      if (!plan.ok) return plan.verdict;
      return interpretLawSmtResult(id, plan.query, await executor.solve(plan.query.smtLib2, timeoutMs));
    }
    if (reachHandler !== undefined) {
      return await reachHandler(question as ReachTraceQuestion, executor);
    }
    return makeUnknownVerdict(id, 'unsupported_fragment', {
      detail: `Backend "${id}" does not have a reach_trace BMC handler configured.`,
    });
  };

  const verifySync =
    typeof executor.solveSync === 'function'
      ? (question: VerificationQuestion): SolverVerdict => {
          const timeoutMs = question.budget?.timeoutMs ?? defaultTimeoutMs;
          if (question.capability === 'check_decision') {
            const plan = encodeDecision(id, question, maxInlineDepth);
            if (!plan.ok) return plan.verdict;
            for (const q of plan.queries) {
              const verdict = interpretDecisionQueryResult(id, q, executor.solveSync!(q.smtLib2, timeoutMs));
              if (verdict !== null) return verdict;
            }
            return makeDecisionUnsatProved(id);
          }
          if (question.capability === 'solve_guard' || question.capability === 'prove_pure') {
            const plan = encodeLaw(id, question, maxInlineDepth);
            if (!plan.ok) return plan.verdict;
            return interpretLawSmtResult(id, plan.query, executor.solveSync!(plan.query.smtLib2, timeoutMs));
          }
          return makeUnknownVerdict(id, 'unsupported_fragment', {
            detail: `Backend "${id}" does not support synchronous reach_trace.`,
          });
        }
      : undefined;

  return {
    id,
    aliases,
    description: `Canon SMT-LIB2 verification backend (${executor.id}).`,
    capabilities,
    verify,
    ...(verifySync !== undefined ? { verifySync } : {}),
  };
}
