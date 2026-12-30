/**
 * Shared types and pinned executor interfaces for Canon's pure Core SMT-LIB2 layer.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ReachTraceQuestion, SolverVerdict, UnknownReason } from '../verification/types.ts';
import { makeProvedVerdict, makeUnknownVerdict } from '../verification/types.ts';
import {
  smtLogicForFeatures,
  smtLogicName,
  smtStatusProofStrength,
  smtStatusToUnknownReason,
  smtStatusToVerdictKind,
  smtTypeSupported,
} from './canon_smt.rules.canon.ts';
import {
  SMT_STATUS_MEMBERS,
  type SmtStatus,
  type SmtTheoryKind,
  type SmtTypeFragment,
} from './canon_smt.types.canon.ts';

export {
  assertSmtStatus,
  assertSmtTheoryKind,
  assertSmtTypeFragment,
  decodeSmtStatus,
  decodeSmtTheoryKind,
  decodeSmtTypeFragment,
  SMT_STATUS_MEMBERS,
  SMT_THEORY_KIND_MEMBERS,
  SMT_TYPE_FRAGMENT_MEMBERS,
  type SmtStatus,
  type SmtTheoryKind,
  type SmtTypeFragment,
} from './canon_smt.types.canon.ts';

export {
  smtLogicForFeatures,
  smtLogicName,
  smtStatusProofStrength,
  smtStatusToUnknownReason,
  smtStatusToVerdictKind,
  smtTypeSupported,
};

/** Pinned raw result returned by any host/WASM SMT solver executor. */
export interface SmtRawResult {
  readonly status: 'sat' | 'unsat' | 'unknown' | 'timeout' | 'error';
  readonly modelText?: string;
  readonly reason?: string;
  readonly elapsedMs: number;
}

/** Pinned solver executor contract shared across Core SMT, Z3-BMC, and CLI host driver. */
export interface SmtSolverExecutor {
  readonly id: string;
  solve(smtLib2: string, timeoutMs: number): Promise<SmtRawResult>;
  solveSync?(smtLib2: string, timeoutMs: number): SmtRawResult;
}

/** Optional pluggable handler for `reach_trace` (implemented by Track 2 Z3-BMC). */
export type BmcReachHandler = (
  question: ReachTraceQuestion,
  executor: SmtSolverExecutor,
) => Promise<SolverVerdict> | SolverVerdict;

export interface Z3BackendOptions {
  readonly id?: string;
  readonly aliases?: readonly string[];
  readonly defaultTimeoutMs?: number;
  readonly maxInlineDepth?: number;
  /** Optional `reach_trace` BMC handler; defaults to `runZ3ReachTraceBmc`. Pass `null` to disable `reach_trace`. */
  readonly reachTraceHandler?: BmcReachHandler | null;
}

export type SmtLowerFail = { readonly supported: false; readonly reason: string };
export type SmtLowerOk<T> = { readonly supported: true; readonly value: T };
export type SmtLowerResult<T> = SmtLowerOk<T> | SmtLowerFail;

export const DEFAULT_Z3_TIMEOUT_MS = 5_000;
export const DEFAULT_SMT_MAX_INLINE_DEPTH = 8;

const RAW_TO_SPEC_STATUS: Readonly<Record<SmtRawResult['status'], SmtStatus>> = {
  sat: SMT_STATUS_MEMBERS[0],
  unsat: SMT_STATUS_MEMBERS[1],
  unknown: SMT_STATUS_MEMBERS[2],
  timeout: SMT_STATUS_MEMBERS[3],
  error: SMT_STATUS_MEMBERS[4],
};

/** Converts a raw executor status string into its spec-defined {@link SmtStatus}. */
export function toSpecSmtStatus(status: SmtRawResult['status']): SmtStatus {
  return RAW_TO_SPEC_STATUS[status];
}

/** Computes the SMT-LIB2 `(set-logic ...)` name via the spec-generated theory classifier. */
export function selectSmtLogicName(features: {
  readonly usesStrings: boolean;
  readonly usesNonlinearInt: boolean;
  readonly usesDatatypes: boolean;
}): { readonly theory: SmtTheoryKind; readonly logic: string } {
  const theory = smtLogicForFeatures(features.usesStrings, features.usesNonlinearInt, features.usesDatatypes);
  return { theory, logic: smtLogicName(theory) };
}

/** Maps a non-SAT `SmtRawResult` (`unsat`, `unknown`, `timeout`, `error`) to a typed `SolverVerdict`. */
export function smtNonSatResultToVerdict(
  backendId: string,
  raw: SmtRawResult,
  opts?: { readonly unsatDetail?: string; readonly bounded?: { readonly steps: number; readonly atoms: number; readonly int_bits: number } },
): SolverVerdict {
  const specStatus = toSpecSmtStatus(raw.status);
  const verdictKind = smtStatusToVerdictKind(specStatus);
  if (verdictKind === 'verdict_proved') {
    const strengthKind = smtStatusProofStrength(specStatus, opts?.bounded !== undefined);
    const strength =
      strengthKind === 'strength_bounded' && opts?.bounded !== undefined
        ? ({ tag: 'bounded', ...opts.bounded } as const)
        : ({ tag: 'smt_unsat' } as const);
    return makeProvedVerdict(backendId, strength, opts?.unsatDetail ?? raw.reason);
  }
  const reason: UnknownReason = smtStatusToUnknownReason(specStatus) ?? 'budget_exhausted';
  return makeUnknownVerdict(backendId, reason, {
    ...(raw.reason !== undefined ? { detail: raw.reason } : {}),
  });
}

/** Checks whether `frag` is supported by Canon's SMT fragment via the spec-generated grid. */
export function isSmtTypeFragmentSupported(frag: SmtTypeFragment): boolean {
  return smtTypeSupported(frag);
}
