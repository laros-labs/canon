/**
 * Pure Core iterative-deepening Z3-BMC runner for `ReachTraceQuestion`.
 *
 * Searches horizons `k = minSteps..maxSteps` so shortest reachable action traces
 * are found first. Reports honest `bounded` proofs on UNSAT (never `smt_unsat`).
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import {
  makeProvedVerdict,
  makeUnknownVerdict,
  makeWitnessVerdict,
  type ActionTraceWitness,
  type ReachTraceQuestion,
  type SolverVerdict,
} from '../verification/types.ts';
import { decodeBmcModel } from './bmc-decode.ts';
import { encodeReachTraceStep } from './bmc-encode.ts';
import type { SmtSolverExecutor, Z3BmcOptions } from './bmc-types.ts';
import { smtNonSatResultToVerdict } from './types.ts';

export type { SmtRawResult, SmtSolverExecutor, Z3BmcOptions } from './bmc-types.ts';
export { decodeBmcModel, extractSmtModelBindings, parseSmtSExprs } from './bmc-decode.ts';
export { encodeReachTraceStep } from './bmc-encode.ts';

/**
 * Runs bounded model checking for a `ReachTraceQuestion` using any {@link SmtSolverExecutor}.
 */
export async function runZ3ReachTraceBmc(
  question: ReachTraceQuestion,
  executor: SmtSolverExecutor,
  options?: Z3BmcOptions,
): Promise<SolverVerdict<ActionTraceWitness>> {
  const backendId = options?.backendId ?? 'z3';
  const defaultMax = options?.maxSteps ?? question.maxSteps ?? question.budget?.maxSteps ?? 12;
  const lawMin = question.law.steps?.min ?? 0;
  const lawMax = question.law.steps?.max;
  const minSteps = Math.max(0, lawMin);
  const maxSteps = Math.max(minSteps, lawMax !== undefined ? Math.min(defaultMax, lawMax) : defaultMax);
  const totalBudgetMs = Math.max(1, options?.timeoutMs ?? question.budget?.timeoutMs ?? 5000);
  const defaultAtoms = Math.max(1, options?.defaultAtoms ?? question.budget?.maxAtoms ?? 4);

  let remainingMs = totalBudgetMs;
  for (let k = minSteps; k <= maxSteps; k++) {
    if (k > 0 && question.irArea.actions.length === 0) {
      continue;
    }
    if (remainingMs <= 0) {
      return makeUnknownVerdict(backendId, 'timeout', {
        detail: `BMC exhausted ${totalBudgetMs}ms timeout budget before horizon k=${k}.`,
      });
    }

    const encoded = encodeReachTraceStep(question, k, defaultAtoms);
    if (!encoded.ok) {
      return makeUnknownVerdict(backendId, 'unsupported_fragment', { detail: encoded.reason });
    }

    const raw = await executor.solve(encoded.smtLib2, remainingMs);
    remainingMs -= Math.max(0, raw.elapsedMs);

    if (raw.status === 'sat') {
      const decoded = decodeBmcModel(encoded.plan, raw.modelText ?? '');
      if (!decoded.ok) {
        return makeUnknownVerdict(backendId, 'unsupported_fragment', {
          detail: `Failed to decode SAT model at horizon k=${k}: ${decoded.reason}`,
        });
      }
      const witness: ActionTraceWitness = {
        kind: 'action_trace',
        steps: decoded.steps,
        bindings: decoded.bindings,
        ...(question.initialState !== undefined ? { initialState: question.initialState } : {}),
        ...(Object.keys(encoded.plan.bounds).length > 0 ? { bounds: encoded.plan.bounds } : {}),
      };
      return makeWitnessVerdict(backendId, witness, `BMC found ${k}-step trace.`);
    }

    if (raw.status === 'unsat') {
      continue;
    }

    return smtNonSatResultToVerdict(backendId, raw, {
      unsatDetail: `Z3-BMC horizon k=${k} UNSAT.`,
    }) as SolverVerdict<ActionTraceWitness>;
  }

  return makeProvedVerdict(
    backendId,
    { tag: 'bounded', steps: maxSteps, atoms: defaultAtoms, int_bits: 0 },
    `Z3-BMC proved unreachable up to ${maxSteps} step(s) with atom bound ${defaultAtoms}.`,
  );
}
