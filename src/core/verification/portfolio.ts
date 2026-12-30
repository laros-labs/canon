/**
 * Pure portfolio escalation rules for law coverage obligations (`solve_guard`, `reach_trace`)
 * and `[pure]` laws (`prove_pure`), enforcing mandatory runtime + `SpecAdapter` witness replay.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { formatCanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrLaw } from '../ir/types.ts';
import {
  fromSpecObligationStatus,
  toSpecEvidenceContext,
  toSpecObligationStatus,
  type LawObligation,
  type ObligationOutcome,
} from '../law-obligations.ts';
import {
  decisionEscalationAction,
  obligationEscalationAction,
  solverVerdictToObligationStatus,
} from './canon_verification_backend.rules.canon.ts';
import { nativeVerificationBackend } from './native-backend.ts';
import {
  escalateDecisionCheck,
  escalateDecisionCheckAsync,
  makeUnknownWarningDiagnostic,
  runBackendAsync,
  type DecisionEscalationResult,
} from './portfolio-decision.ts';
import type { VerificationBackendRegistry } from './registry.ts';
import {
  replayActionTraceWitness,
  replayActionTraceWitnessSync,
  replayIrBindingWitness,
  replayIrBindingWitnessSync,
  type AdapterAgreementCheck,
  type LawReplayReport,
  type SyncAdapterAgreementCheck,
} from './replay-law.ts';
import {
  isUnboundedProofStrength,
  makeUnknownVerdict,
  verdictKindOf,
  type ProvePureQuestion,
  type ReachTraceQuestion,
  type SolveGuardQuestion,
  type SolverVerdict,
  type VerificationBackend,
  type VerificationBudget,
} from './types.ts';

export { escalateDecisionCheck, escalateDecisionCheckAsync, type DecisionEscalationResult };

export interface ObligationEscalationOptions {
  readonly registry: VerificationBackendRegistry;
  readonly preferredSolverId?: string;
  readonly budget?: VerificationBudget;
  readonly adapterCheck?: AdapterAgreementCheck;
  readonly adapterChecks?: Readonly<Record<string, AdapterAgreementCheck>>;
}

export interface SyncObligationEscalationOptions {
  readonly registry: VerificationBackendRegistry;
  readonly preferredSolverId?: string;
  readonly budget?: VerificationBudget;
  readonly adapterCheck?: SyncAdapterAgreementCheck;
  readonly adapterChecks?: Readonly<Record<string, SyncAdapterAgreementCheck>>;
}

export interface ObligationEscalationResult {
  readonly outcome: ObligationOutcome;
  readonly verdict?: SolverVerdict;
  readonly diagnostics: readonly Diagnostic[];
  readonly escalated: boolean;
}

function resolveAdapterCheck<T>(
  obligation: LawObligation,
  single: T | undefined,
  byAdapter: Readonly<Record<string, T>> | undefined,
): T | undefined {
  if (obligation.adapter !== undefined && byAdapter !== undefined && Object.prototype.hasOwnProperty.call(byAdapter, obligation.adapter)) {
    return byAdapter[obligation.adapter];
  }
  return single;
}

function formatWitnessSummary(witness: SolverVerdict extends never ? never : import('./types.ts').VerificationWitness): string {
  if (witness.kind === 'ir_binding') {
    return Object.entries(witness.bindings)
      .map(([k, v]) => `${k} = ${formatCanonValue(v)}`)
      .join(', ');
  }
  return witness.steps
    .map(s => `${s.action}(${Object.entries(s.args).map(([k, v]) => `${k}=${formatCanonValue(v)}`).join(', ')})`)
    .join(' -> ');
}

function buildObligationResultFromVerdict(params: {
  readonly solverVerdict: SolverVerdict;
  readonly nativeOutcome: ObligationOutcome;
  readonly irLaw: IrLaw;
  readonly area: AreaEnv;
  readonly replay?: LawReplayReport;
}): ObligationEscalationResult {
  const { solverVerdict, nativeOutcome, irLaw, area, replay } = params;
  const file = fileForSpan(area, irLaw.span);
  const diagnostics: Diagnostic[] = [];
  const {
    message: _staleMsg,
    conjuncts: _staleConjuncts,
    replayHint: _staleHint,
    missingCapability: _staleCap,
    counterexample: _staleCe,
    ...cleanBase
  } = nativeOutcome;

  if (solverVerdict.kind === 'witness' && replay !== undefined) {
    const nextStatus = fromSpecObligationStatus(
      solverVerdictToObligationStatus('verdict_witness', replay.verdict, replay.strippedStillHits, null),
    );
    const isFailure = replay.verdict === 'replay_confirmed_violation' || replay.verdict === 'replay_adapter_mismatch';
    const summary = formatWitnessSummary(solverVerdict.witness);
    const witnessSuffix = summary.length > 0 ? ` (${summary})` : '';
    let failureMsg: string | undefined;
    if (isFailure) {
      failureMsg =
        replay.verdict === 'replay_adapter_mismatch'
          ? `Adapter disagreed on replayed witness from "${solverVerdict.backendId}" for law "${irLaw.name}"${witnessSuffix}.`
          : `Law "${irLaw.name}" falsified by replayed witness from "${solverVerdict.backendId}"${witnessSuffix}.`;
      diagnostics.push(makeDiagnostic('E506', file, irLaw.span, failureMsg, { area: area.areaName }));
    }
    const acceptGuardHit = replay.guardHit && (nextStatus === 'covered' || nextStatus === 'failed');
    if (nextStatus === 'covered') {
      const coveredMsg =
        replay.reason ??
        `Guard covered by replayed witness from "${solverVerdict.backendId}" (native sampling: ${nativeOutcome.guardHits}/${nativeOutcome.attempts} hits).`;
      const updated: ObligationOutcome = {
        ...cleanBase,
        status: 'covered',
        guardHits: Math.max(1, nativeOutcome.guardHits),
        attempts: nativeOutcome.attempts + 1,
        backendId: solverVerdict.backendId,
        solverVerdict,
        message: coveredMsg,
      };
      return { outcome: updated, verdict: solverVerdict, diagnostics, escalated: true };
    }
    if (isFailure) {
      const updated: ObligationOutcome = {
        ...cleanBase,
        status: nextStatus,
        guardHits: acceptGuardHit ? Math.max(1, nativeOutcome.guardHits) : nativeOutcome.guardHits,
        attempts: nativeOutcome.attempts + 1,
        backendId: solverVerdict.backendId,
        solverVerdict,
        counterexample: solverVerdict.witness,
        message: replay.reason ?? failureMsg ?? `Law "${irLaw.name}" failed on replayed solver witness.`,
      };
      return { outcome: updated, verdict: solverVerdict, diagnostics, escalated: true };
    }
    // Rejected / spurious witness: preserve native sampling evidence and NEVER increment guardHits.
    const updated: ObligationOutcome = {
      ...nativeOutcome,
      status: nextStatus,
      guardHits: nativeOutcome.guardHits,
      attempts: nativeOutcome.attempts + 1,
      backendId: solverVerdict.backendId,
      solverVerdict,
      ...(replay.reason !== undefined ? { message: replay.reason } : {}),
    };
    return { outcome: updated, verdict: solverVerdict, diagnostics, escalated: true };
  }

  const unknownReason = solverVerdict.kind === 'unknown' ? solverVerdict.reason : null;
  if (solverVerdict.kind === 'unknown') {
    const warn = makeUnknownWarningDiagnostic(solverVerdict, file, irLaw.span, area.areaName, `law "${irLaw.name}"`);
    if (warn !== undefined) diagnostics.push(warn);
  }
  const nextStatus = fromSpecObligationStatus(
    solverVerdictToObligationStatus(verdictKindOf(solverVerdict), 'replay_spurious_witness', false, unknownReason),
  );
  const baseForNonWitness = nextStatus !== nativeOutcome.status ? cleanBase : nativeOutcome;
  const updated: ObligationOutcome = {
    ...baseForNonWitness,
    status: nextStatus,
    backendId: solverVerdict.backendId,
    solverVerdict,
    ...(solverVerdict.detail !== undefined ? { message: solverVerdict.detail } : {}),
  };
  return { outcome: updated, verdict: solverVerdict, diagnostics, escalated: true };
}

interface PreparedObligation {
  readonly solver: VerificationBackend;
  readonly irArea: ReturnType<typeof getOrLowerArea>;
  readonly irLaw: IrLaw;
  readonly question: SolveGuardQuestion | ReachTraceQuestion;
}

function prepareObligationQuestion(
  obligation: LawObligation,
  nativeOutcome: ObligationOutcome,
  area: AreaEnv,
  program: ProgramEnv,
  options: {
    readonly registry: VerificationBackendRegistry;
    readonly preferredSolverId?: string;
    readonly budget?: VerificationBudget;
    readonly syncOnly?: boolean;
    readonly hasAdapterCheck: boolean;
  },
): PreparedObligation | null {
  const capability = obligation.mode === 'reachable' ? 'reach_trace' : 'solve_guard';
  const solver = options.registry.findSolverFor(capability, {
    ...(options.preferredSolverId !== undefined ? { preferredId: options.preferredSolverId } : {}),
    excludeNative: true,
    ...(options.syncOnly === true ? { syncOnly: true } : {}),
  });
  const action = obligationEscalationAction(
    toSpecObligationStatus(nativeOutcome.status),
    toSpecEvidenceContext(obligation.context),
    solver !== undefined,
    options.hasAdapterCheck,
  );
  if (action !== 'escalate_to_solver' || solver === undefined) return null;
  const irArea = getOrLowerArea(area, program);
  const irLaw = irArea.laws.find(l => l.name === obligation.law);
  if (irLaw === undefined) return null;
  if (irLaw.hasStepQuantifier || (irLaw.mode === 'any' && irLaw.hasStateQuantifier)) return null;
  const question: SolveGuardQuestion | ReachTraceQuestion =
    capability === 'reach_trace'
      ? {
          capability: 'reach_trace',
          area,
          irArea,
          program,
          law: irLaw,
          obligation,
          ...(options.budget !== undefined ? { budget: options.budget } : {}),
        }
      : {
          capability: 'solve_guard',
          area,
          irArea,
          program,
          law: irLaw,
          obligation,
          ...(options.budget !== undefined ? { budget: options.budget } : {}),
        };
  return { solver, irArea, irLaw, question };
}

function buildObligationReplayBase(prep: PreparedObligation, obligation: LawObligation, area: AreaEnv, program: ProgramEnv) {
  return {
    law: prep.irLaw,
    plan: obligation.plan,
    obligation,
    requireAdapterCheck: obligation.context === 'adapter_observed',
    questionIsGuard: true,
    irArea: prep.irArea,
    area,
    program,
  };
}

/** Synchronous portfolio escalation for a law coverage obligation (requires a `verifySync` solver). */
export function escalateLawObligationSync(
  obligation: LawObligation,
  nativeOutcome: ObligationOutcome,
  area: AreaEnv,
  program: ProgramEnv,
  options: SyncObligationEscalationOptions,
): ObligationEscalationResult {
  const adapterCheck = resolveAdapterCheck(obligation, options.adapterCheck, options.adapterChecks);
  const prep = prepareObligationQuestion(obligation, nativeOutcome, area, program, {
    ...options,
    syncOnly: true,
    hasAdapterCheck: adapterCheck !== undefined,
  });
  if (prep === null) return { outcome: nativeOutcome, diagnostics: [], escalated: false };
  const solverVerdict = prep.solver.verifySync!(prep.question);
  let replay: LawReplayReport | undefined;
  if (solverVerdict.kind === 'witness') {
    const base = { ...buildObligationReplayBase(prep, obligation, area, program), ...(adapterCheck !== undefined ? { adapterCheck } : {}) };
    replay =
      solverVerdict.witness.kind === 'action_trace'
        ? replayActionTraceWitnessSync({ ...base, witness: solverVerdict.witness })
        : replayIrBindingWitnessSync({ ...base, witness: solverVerdict.witness });
  }
  return buildObligationResultFromVerdict({
    solverVerdict,
    nativeOutcome,
    irLaw: prep.irLaw,
    area,
    ...(replay !== undefined ? { replay } : {}),
  });
}

/**
 * Portfolio escalation for a law coverage obligation.
 *
 * Keeps `covered`, `failed`, and `missing_adapter_capability` native outcomes untouched,
 * requires a live `SpecAdapter` check for `adapter_observed` obligations, replays every witness
 * through Canon's runtime + `SpecAdapter`, and enforces Release Gates #2 and #6.
 */
export async function escalateLawObligation(
  obligation: LawObligation,
  nativeOutcome: ObligationOutcome,
  area: AreaEnv,
  program: ProgramEnv,
  options: ObligationEscalationOptions,
): Promise<ObligationEscalationResult> {
  const adapterCheck = resolveAdapterCheck(obligation, options.adapterCheck, options.adapterChecks);
  const prep = prepareObligationQuestion(obligation, nativeOutcome, area, program, {
    ...options,
    hasAdapterCheck: adapterCheck !== undefined,
  });
  if (prep === null) return { outcome: nativeOutcome, diagnostics: [], escalated: false };
  const solverVerdict = await runBackendAsync(prep.solver, prep.question);
  let replay: LawReplayReport | undefined;
  if (solverVerdict.kind === 'witness') {
    const base = { ...buildObligationReplayBase(prep, obligation, area, program), ...(adapterCheck !== undefined ? { adapterCheck } : {}) };
    replay =
      solverVerdict.witness.kind === 'action_trace'
        ? await replayActionTraceWitness({ ...base, witness: solverVerdict.witness })
        : await replayIrBindingWitness({ ...base, witness: solverVerdict.witness });
  }
  return buildObligationResultFromVerdict({
    solverVerdict,
    nativeOutcome,
    irLaw: prep.irLaw,
    area,
    ...(replay !== undefined ? { replay } : {}),
  });
}

export interface PureLawPortfolioResult {
  readonly verdict: SolverVerdict;
  readonly diagnostics: readonly Diagnostic[];
  readonly escalated: boolean;
  /** `true` only when `verdict` is `proved` with unbounded strength (`exhaustive_finite` or `smt_unsat`). */
  readonly provedUnbounded: boolean;
}

async function finalizePureLawVerdict(params: {
  readonly verdict: SolverVerdict;
  readonly escalated: boolean;
  readonly law: IrLaw;
  readonly irArea: ReturnType<typeof getOrLowerArea>;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly adapterCheck?: AdapterAgreementCheck;
}): Promise<PureLawPortfolioResult> {
  const { verdict, escalated, law, irArea, area, program, adapterCheck } = params;
  const file = fileForSpan(area, law.span);
  if (verdict.kind === 'proved') {
    return { verdict, diagnostics: [], escalated, provedUnbounded: isUnboundedProofStrength(verdict.strength) };
  }
  if (verdict.kind === 'witness') {
    if (verdict.witness.kind !== 'ir_binding') {
      const rejected = makeUnknownVerdict(verdict.backendId, 'budget_exhausted', {
        detail: `Rejected incompatible witness kind "${verdict.witness.kind}" for pure law "${law.name}".`,
      });
      return { verdict: rejected, diagnostics: [], escalated, provedUnbounded: false };
    }
    const replay = await replayIrBindingWitness({
      witness: verdict.witness,
      law,
      questionIsGuard: false,
      irArea,
      area,
      program,
      ...(adapterCheck !== undefined ? { adapterCheck } : {}),
    });
    if (replay.verdict === 'replay_confirmed_violation' || replay.verdict === 'replay_adapter_mismatch') {
      const summary = formatWitnessSummary(verdict.witness);
      const witnessSuffix = summary.length > 0 ? ` (${summary})` : '';
      const msg =
        replay.verdict === 'replay_adapter_mismatch'
          ? `Adapter disagreed on replayed witness from "${verdict.backendId}" for pure law "${law.name}"${witnessSuffix}.`
          : `Pure law "${law.name}" falsified by replayed witness from "${verdict.backendId}"${witnessSuffix}.`;
      const diag = makeDiagnostic('E506', file, law.span, msg, { area: area.areaName });
      return { verdict, diagnostics: [diag], escalated, provedUnbounded: false };
    }
    const rejected = makeUnknownVerdict(verdict.backendId, 'budget_exhausted', {
      detail: `Rejected spurious counterexample from "${verdict.backendId}": ${replay.reason ?? 'law held on witness'}`,
    });
    return { verdict: rejected, diagnostics: [], escalated, provedUnbounded: false };
  }
  const warn = makeUnknownWarningDiagnostic(verdict, file, law.span, area.areaName, `law "${law.name}"`);
  return { verdict, diagnostics: warn !== undefined ? [warn] : [], escalated, provedUnbounded: false };
}

/**
 * Portfolio verification for `[pure]` laws (`prove_pure`): native finite fast path ->
 * escalate `unknown` to a registered `prove_pure` solver -> replay any counterexample witness.
 */
export async function runPureLawPortfolio(params: {
  readonly law: IrLaw;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly registry: VerificationBackendRegistry;
  readonly preferredSolverId?: string;
  readonly budget?: VerificationBudget;
  readonly adapterCheck?: AdapterAgreementCheck;
}): Promise<PureLawPortfolioResult> {
  const { law, area, program, registry, adapterCheck } = params;
  const irArea = getOrLowerArea(area, program);
  const question: ProvePureQuestion = {
    capability: 'prove_pure',
    area,
    irArea,
    program,
    law,
    ...(params.budget !== undefined ? { budget: params.budget } : {}),
  };
  const native = registry.get('native') ?? nativeVerificationBackend;
  const nativeVerdict = await runBackendAsync(native, question);
  const solver = registry.findSolverFor('prove_pure', {
    ...(params.preferredSolverId !== undefined ? { preferredId: params.preferredSolverId } : {}),
    excludeNative: true,
  });
  const nativeUnknown = nativeVerdict.kind === 'unknown' ? nativeVerdict.reason : null;
  const action = decisionEscalationAction(verdictKindOf(nativeVerdict), nativeUnknown, solver !== undefined);

  if (action === 'escalate_to_solver' && solver !== undefined) {
    const solverVerdict = await runBackendAsync(solver, question);
    return finalizePureLawVerdict({
      verdict: solverVerdict,
      escalated: true,
      law,
      irArea,
      area,
      program,
      ...(adapterCheck !== undefined ? { adapterCheck } : {}),
    });
  }
  return finalizePureLawVerdict({
    verdict: nativeVerdict,
    escalated: false,
    law,
    irArea,
    area,
    program,
    ...(adapterCheck !== undefined ? { adapterCheck } : {}),
  });
}
