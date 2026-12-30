/**
 * Pure Core crash-stop and 2-worker stale-worker interleaving verifiers
 * for bounded `workflow` declarations.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { CanonValue } from '../evaluator.ts';
import { cloneRuntimeState } from '../runtime/state.ts';
import type { RuntimeState } from '../runtime/types.ts';
import {
  checkAreaInvariants,
  executeWorkflow,
  type IrWorkflow,
  type WorkflowOutcome,
  type WorkflowPortHandler,
  type WorkflowPortOpContract,
  type WorkflowStepEvent,
} from './eval.ts';

export interface CrashStopFinding {
  readonly kind: 'crash_invariant_violation' | 'non_idempotent_retry' | 'recovery_ensures_violation' | 'recovery_error';
  readonly crashAfterStepIndex: number;
  readonly port: string;
  readonly op: string;
  readonly violatedInvariants?: readonly string[];
  readonly message: string;
  readonly trace: readonly WorkflowStepEvent[];
}

export interface CrashStopReport {
  readonly ok: boolean;
  readonly checkedCrashPoints: number;
  readonly findings: readonly CrashStopFinding[];
}

export interface VerifyCrashStopParams {
  readonly workflow: IrWorkflow;
  readonly args: readonly CanonValue[];
  readonly initialState: RuntimeState;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly portHandler: WorkflowPortHandler;
  readonly portContracts?: ReadonlyMap<string, WorkflowPortOpContract>;
}

/**
 * Injects a crash point immediately after each `wf_step_port` returns (before
 * subsequent `action` steps commit), checking all area invariants at the crash
 * boundary and verifying safe replay/idempotency on recovery.
 */
export function verifyWorkflowCrashStop(params: VerifyCrashStopParams): CrashStopReport {
  const { workflow, args, initialState, area, program, portHandler, portContracts } = params;
  const baseline = executeWorkflow(workflow, args, cloneRuntimeState(initialState, false, true), area, program, portHandler, {
    ...(portContracts !== undefined ? { portContracts } : {}),
  });
  const crashSteps = baseline.events.filter(e => e.kind === 'port' || e.kind === 'sleep');
  const findings: CrashStopFinding[] = [];

  for (const pStep of crashSteps) {
    const crashed = executeWorkflow(workflow, args, cloneRuntimeState(initialState, false, true), area, program, portHandler, {
      pauseAfterStep: pStep.stepIndex,
      ...(portContracts !== undefined ? { portContracts } : {}),
    });
    const violated = checkAreaInvariants(crashed.state, area, program);
    if (violated.length > 0) {
      findings.push({
        kind: 'crash_invariant_violation',
        crashAfterStepIndex: pStep.stepIndex,
        port: pStep.port ?? pStep.target,
        op: pStep.op ?? '',
        violatedInvariants: violated,
        message: `Workflow "${workflow.name}" violates invariant(s) [${violated.join(', ')}] when crashing right after ${pStep.target}.`,
        trace: crashed.events,
      });
    }

    // Recovery replays from the crashed persisted state with prior receipts retained.
    const recovered = executeWorkflow(workflow, args, cloneRuntimeState(crashed.state, false, true), area, program, portHandler, {
      receipts: crashed.receipts,
      ...(portContracts !== undefined ? { portContracts } : {}),
    });
    const unsafeRetries = recovered.events.filter(
      e => e.kind === 'port' && e.isRetry === true && !(e.tags?.includes('idempotent') || e.tags?.includes('read_only')),
    );
    for (const bad of unsafeRetries) {
      findings.push({
        kind: 'non_idempotent_retry',
        crashAfterStepIndex: pStep.stepIndex,
        port: bad.port ?? bad.target,
        op: bad.op ?? '',
        message: `Workflow "${workflow.name}" re-executes non-idempotent port op ${bad.target} on recovery after crash at step ${pStep.stepIndex}.`,
        trace: [...crashed.events, ...recovered.events],
      });
    }
    if (recovered.status === 'ensures_violation') {
      findings.push({
        kind: 'recovery_ensures_violation',
        crashAfterStepIndex: pStep.stepIndex,
        port: pStep.port ?? pStep.target,
        op: pStep.op ?? '',
        message: `Recovery after crash at step ${pStep.stepIndex} failed ensures: ${recovered.message}`,
        trace: [...crashed.events, ...recovered.events],
      });
    } else if (recovered.status === 'error') {
      findings.push({
        kind: 'recovery_error',
        crashAfterStepIndex: pStep.stepIndex,
        port: pStep.port ?? pStep.target,
        op: pStep.op ?? '',
        message: `Recovery after crash at step ${pStep.stepIndex} errored: ${recovered.message}`,
        trace: [...crashed.events, ...recovered.events],
      });
    }
  }

  return { ok: findings.length === 0, checkedCrashPoints: crashSteps.length, findings };
}

export interface StaleWorkerTraceEntry {
  readonly worker: 'A' | 'B';
  readonly event: WorkflowStepEvent;
}

export interface StaleWorkerFinding {
  readonly kind: 'stale_invariant_violation' | 'stale_ensures_violation' | 'stale_execution_error';
  readonly pauseAfterStepIndex: number;
  readonly pausedOn: string;
  readonly workerAOutcome: WorkflowOutcome['status'];
  readonly workerBOutcome: WorkflowOutcome['status'];
  readonly violatedInvariants?: readonly string[];
  readonly message: string;
  readonly interleavedTrace: readonly StaleWorkerTraceEntry[];
}

export interface StaleWorkerReport {
  readonly ok: boolean;
  readonly checkedPausePoints: number;
  readonly findings: readonly StaleWorkerFinding[];
}

export interface VerifyStaleWorkerParams {
  readonly workflow: IrWorkflow;
  readonly workerAArgs: readonly CanonValue[];
  readonly workerBArgs?: readonly CanonValue[];
  readonly initialState: RuntimeState;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly portHandler: WorkflowPortHandler;
  readonly portContracts?: ReadonlyMap<string, WorkflowPortOpContract>;
}

/**
 * Runs 2-worker stale-worker interleavings: Worker A pauses after step `k`,
 * Worker B runs to completion on the shared `RuntimeState`, then Worker A
 * resumes with its stale local bindings against Worker B's committed state.
 */
export function verifyWorkflowStaleWorker(params: VerifyStaleWorkerParams): StaleWorkerReport {
  const { workflow, workerAArgs, initialState, area, program, portHandler, portContracts } = params;
  const workerBArgs = params.workerBArgs ?? workerAArgs;
  const optsBase = portContracts !== undefined ? { portContracts } : {};
  const baseline = executeWorkflow(workflow, workerAArgs, cloneRuntimeState(initialState, false, true), area, program, portHandler, optsBase);
  const findings: StaleWorkerFinding[] = [];
  let checkedPausePoints = 0;

  for (let k = 0; k < baseline.events.length; k++) {
    const pauseEv = baseline.events[k]!;
    const pausedA = executeWorkflow(workflow, workerAArgs, cloneRuntimeState(initialState, false, true), area, program, portHandler, {
      ...optsBase,
      pauseAfterStep: k,
    });
    if (pausedA.status !== 'paused') continue;
    checkedPausePoints++;

    const outB = executeWorkflow(workflow, workerBArgs, cloneRuntimeState(pausedA.state, false, true), area, program, portHandler, optsBase);
    const resumedA = executeWorkflow(workflow, workerAArgs, cloneRuntimeState(outB.state, false, true), area, program, portHandler, {
      ...optsBase,
      resumeFrom: pausedA.snapshot,
    });

    const interleavedTrace: StaleWorkerTraceEntry[] = [
      ...pausedA.events.map(event => ({ worker: 'A' as const, event })),
      ...outB.events.map(event => ({ worker: 'B' as const, event })),
      ...resumedA.events.slice(pausedA.events.length).map(event => ({ worker: 'A' as const, event })),
    ];

    const violated = checkAreaInvariants(resumedA.state, area, program);
    if (violated.length > 0) {
      findings.push({
        kind: 'stale_invariant_violation',
        pauseAfterStepIndex: k,
        pausedOn: pauseEv.target,
        workerAOutcome: resumedA.status,
        workerBOutcome: outB.status,
        violatedInvariants: violated,
        message: `Stale-worker race in "${workflow.name}" (A paused after "${pauseEv.target}", B committed, A resumed) violated invariant(s): ${violated.join(', ')}.`,
        interleavedTrace,
      });
    } else if (outB.status === 'ensures_violation') {
      findings.push({
        kind: 'stale_ensures_violation',
        pauseAfterStepIndex: k,
        pausedOn: pauseEv.target,
        workerAOutcome: resumedA.status,
        workerBOutcome: outB.status,
        message: `Stale-worker race in "${workflow.name}" (Worker B after A paused on "${pauseEv.target}") violated ensures: ${outB.message}`,
        interleavedTrace,
      });
    } else if (outB.status === 'error') {
      findings.push({
        kind: 'stale_execution_error',
        pauseAfterStepIndex: k,
        pausedOn: pauseEv.target,
        workerAOutcome: resumedA.status,
        workerBOutcome: outB.status,
        message: `Stale-worker race in "${workflow.name}" (Worker B after A paused on "${pauseEv.target}") errored: ${outB.message}`,
        interleavedTrace,
      });
    } else if (resumedA.status === 'ensures_violation') {
      findings.push({
        kind: 'stale_ensures_violation',
        pauseAfterStepIndex: k,
        pausedOn: pauseEv.target,
        workerAOutcome: resumedA.status,
        workerBOutcome: outB.status,
        message: `Stale-worker race in "${workflow.name}" (A paused after "${pauseEv.target}") violated ensures: ${resumedA.message}`,
        interleavedTrace,
      });
    } else if (resumedA.status === 'error') {
      findings.push({
        kind: 'stale_execution_error',
        pauseAfterStepIndex: k,
        pausedOn: pauseEv.target,
        workerAOutcome: resumedA.status,
        workerBOutcome: outB.status,
        message: `Stale-worker race in "${workflow.name}" (A paused after "${pauseEv.target}") errored: ${resumedA.message}`,
        interleavedTrace,
      });
    }
  }

  return { ok: findings.length === 0, checkedPausePoints, findings };
}
