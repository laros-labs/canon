/**
 * Pure Core bounded `workflow` executor with step hooks, port receipts,
 * `requires` / `refuse when` / `ensures` enforcement, and pause/resume snapshots
 * shared by `verifyWorkflowCrashStop` and `verifyWorkflowStaleWorker`.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { matchIrPattern } from '../eval/patterns.ts';
import { evalIrExpr, formatCanonValue, type CanonValue, type StateReaderHooks } from '../evaluator.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import type { IrParam, IrWorkflow, IrWorkflowStmt } from '../ir/types-v010.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import { resolvePortContract, type WorkflowPortOpContract } from './eval-contracts.ts';
import {
  clonePauseFrames,
  enterForLoopFrame,
  enterSubWorkflowFrame,
  replaceEnv,
  resolveActiveWorkflowContext,
  unwindToEnclosingSubCall,
  type WorkflowCallFrame,
  type WorkflowLoopState,
  type WorkflowPauseFrame,
} from './eval-frames.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt, WorkflowCallFrame, WorkflowLoopState, WorkflowPauseFrame, WorkflowPortOpContract };
export type IrWorkflowParam = IrParam;

export interface WorkflowPortReceipt {
  readonly port: string;
  readonly op: string;
  readonly key: string;
  readonly args: readonly CanonValue[];
  readonly response: CanonValue;
  readonly tags: readonly ('read_only' | 'idempotent')[];
}

export interface WorkflowPortCallContext {
  readonly area: string;
  readonly port: string;
  readonly op: string;
  readonly key: string;
  readonly args: readonly CanonValue[];
  readonly tags: readonly ('read_only' | 'idempotent')[];
  readonly isRetry: boolean;
  readonly priorReceipt?: WorkflowPortReceipt;
}

export type WorkflowPortHandler = (ctx: WorkflowPortCallContext) => CanonValue;

export interface WorkflowStepEvent {
  readonly stepIndex: number;
  readonly kind: 'action' | 'query' | 'port' | 'sleep';
  readonly area: string;
  readonly target: string;
  readonly port?: string;
  readonly op?: string;
  readonly ms?: bigint;
  readonly args: readonly CanonValue[];
  readonly result: CanonValue;
  readonly tags?: readonly ('read_only' | 'idempotent')[];
  readonly receiptKey?: string;
  readonly isRetry?: boolean;
}

export interface WorkflowResumeSnapshot {
  readonly env: ReadonlyMap<string, CanonValue>;
  readonly frames: readonly WorkflowPauseFrame[];
  readonly stepCount: number;
  readonly elapsedMs: bigint;
  readonly events: readonly WorkflowStepEvent[];
  readonly receipts: readonly WorkflowPortReceipt[];
}

export type WorkflowOutcome =
  | {
      readonly status: 'ok';
      readonly value: CanonValue;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    }
  | {
      readonly status: 'disabled';
      readonly reason: string;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    }
  | {
      readonly status: 'refused';
      readonly error: CanonValue;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    }
  | {
      readonly status: 'ensures_violation';
      readonly message: string;
      readonly value: CanonValue;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    }
  | {
      readonly status: 'error';
      readonly message: string;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    }
  | {
      readonly status: 'paused';
      readonly state: RuntimeState;
      readonly snapshot: WorkflowResumeSnapshot;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
      readonly elapsedMs: bigint;
    };

export interface ExecuteWorkflowOptions {
  readonly receipts?: readonly WorkflowPortReceipt[];
  readonly portContracts?: ReadonlyMap<string, WorkflowPortOpContract>;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly pauseAfterStep?: number;
  readonly resumeFrom?: WorkflowResumeSnapshot;
}

/** Deterministic receipt key `(port, op, args)` for idempotency tracking. */
export function portReceiptKey(port: string, op: string, args: readonly CanonValue[]): string {
  return `${port}.${op}(${args.map(formatCanonValue).join(',')})`;
}

/** Evaluates all declared invariants in `area` against `state`, returning violated names. */
export function checkAreaInvariants(state: RuntimeState, area: AreaEnv, program: ProgramEnv): string[] {
  const irArea = getOrLowerArea(area, program);
  const hooks = makeStateReaderHooks(state, area);
  const violated: string[] = [];
  for (const inv of irArea.invariants) {
    try {
      const val = evalIrExpr(inv.expr, new Map(), irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
      if (val.kind !== 'bool' || !val.value) violated.push(inv.name);
    } catch {
      violated.push(inv.name);
    }
  }
  return violated;
}

function evalArgs(
  argExprs: readonly IrExpr[],
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  callExternalFn: StateReaderHooks['callExternalFn'],
): CanonValue[] {
  const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
  return argExprs.map(e => evalIrExpr(e, env, irArea, area, program, undefined, 0, hooks));
}

function checkWorkflowEnsures(
  wf: IrWorkflow,
  retVal: CanonValue,
  baseEnv: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  events: readonly WorkflowStepEvent[],
  receipts: readonly WorkflowPortReceipt[],
  elapsedMs: bigint,
  callExternalFn: StateReaderHooks['callExternalFn'],
): WorkflowOutcome {
  const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
  for (const en of wf.ensures) {
    const ensEnv = new Map(baseEnv);
    ensEnv.set(en.binder ?? 'result', retVal);
    try {
      const ok = evalIrExpr(en.pred, ensEnv, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
      if (ok.kind !== 'bool' || !ok.value) {
        return {
          status: 'ensures_violation',
          message: `Workflow "${wf.name}" violated ensures postcondition with return value ${formatCanonValue(retVal)}.`,
          value: retVal,
          state,
          events,
          receipts,
          elapsedMs,
        };
      }
    } catch (err) {
      return {
        status: 'ensures_violation',
        message: `Workflow "${wf.name}" failed evaluating ensures: ${err instanceof Error ? err.message : String(err)}`,
        value: retVal,
        state,
        events,
        receipts,
        elapsedMs,
      };
    }
  }
  return { status: 'ok', value: retVal, state, events, receipts, elapsedMs };
}

/**
 * Executes a bounded `IrWorkflow` against `initialState` and `portHandler`.
 * Enforces `requires`, `refuse when`, step contracts, receipt tracking, and `ensures`.
 */
export function executeWorkflow(
  wf: IrWorkflow,
  args: readonly CanonValue[],
  initialState: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
  portHandler: WorkflowPortHandler,
  opts?: ExecuteWorkflowOptions,
): WorkflowOutcome {
  const irArea = getOrLowerArea(area, program);
  const callExternalFn = opts?.callExternalFn;
  let state = initialState;
  const events: WorkflowStepEvent[] = opts?.resumeFrom ? [...opts.resumeFrom.events] : [];
  const receipts: WorkflowPortReceipt[] = opts?.resumeFrom
    ? [...opts.resumeFrom.receipts]
    : opts?.receipts
      ? [...opts.receipts]
      : [];
  const receiptMap = new Map<string, WorkflowPortReceipt>();
  for (const r of receipts) receiptMap.set(r.key, r);

  const env = new Map<string, CanonValue>();
  let frames: WorkflowPauseFrame[];
  let stepCount = opts?.resumeFrom?.stepCount ?? 0;
  let elapsedMs = opts?.resumeFrom?.elapsedMs ?? 0n;

  if (opts?.resumeFrom !== undefined) {
    for (const [k, v] of opts.resumeFrom.env) env.set(k, v);
    frames = clonePauseFrames(opts.resumeFrom.frames);
  } else {
    if (args.length !== wf.params.length) {
      return {
        status: 'error',
        message: `Workflow "${wf.name}" expects ${wf.params.length} args, got ${args.length}.`,
        state,
        events,
        receipts,
        elapsedMs,
      };
    }
    for (let i = 0; i < wf.params.length; i++) env.set(wf.params[i]!.name, args[i]!);

    const hooksPre = makeStateReaderHooks(state, area, undefined, callExternalFn);
    try {
      for (const req of wf.requires) {
        const res = evalIrExpr(req, env, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
        if (res.kind !== 'bool') {
          return { status: 'error', message: `Workflow "${wf.name}" requires did not evaluate to Bool.`, state, events, receipts, elapsedMs };
        }
        if (!res.value) {
          return { status: 'disabled', reason: `Precondition failed in workflow "${wf.name}".`, state, events, receipts, elapsedMs };
        }
      }
      for (const ref of wf.refuses) {
        const cond = evalIrExpr(ref.cond, env, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
        if (cond.kind !== 'bool') {
          return { status: 'error', message: `Workflow "${wf.name}" refuse guard did not evaluate to Bool.`, state, events, receipts, elapsedMs };
        }
        if (cond.value) {
          const errVal = evalIrExpr(ref.error, env, irArea, area, program, undefined, 0, hooksPre);
          return { status: 'refused', error: errVal, state, events, receipts, elapsedMs };
        }
      }
    } catch (err) {
      return { status: 'error', message: err instanceof Error ? err.message : String(err), state, events, receipts, elapsedMs };
    }
    frames = [{ stmts: wf.body, nextIndex: 0 }];
  }

  const snapshotFrames = (): WorkflowPauseFrame[] => clonePauseFrames(frames);

  const stateForArea = (targetArea: AreaEnv): RuntimeState =>
    targetArea.areaName === area.areaName ? state : (state.imported?.get(targetArea.areaName) ?? state);

  const completeSubCall = (subCall: WorkflowCallFrame, retVal: CanonValue): WorkflowOutcome | null => {
    const subOutcome = checkWorkflowEnsures(
      subCall.wf,
      retVal,
      subCall.baseEnv,
      subCall.irArea,
      subCall.area,
      program,
      stateForArea(subCall.area),
      events,
      receipts,
      elapsedMs,
      callExternalFn,
    );
    if (subOutcome.status !== 'ok') return { ...subOutcome, state };
    replaceEnv(env, subCall.callerEnv);
    if (subCall.bindName !== undefined) env.set(subCall.bindName, retVal);
    return null;
  };

  const withUpdatedAreaState = (targetArea: string, nextAreaState: RuntimeState): RuntimeState => {
    if (targetArea === area.areaName) return nextAreaState;
    const nextImported = new Map(state.imported);
    nextImported.set(targetArea, nextAreaState);
    return { ...state, imported: nextImported };
  };

  const recordStepAndMaybePause = (
    stepEvent: Omit<WorkflowStepEvent, 'stepIndex'>,
    bindName: string | undefined,
    boundValue: CanonValue,
  ): WorkflowOutcome | null => {
    if (bindName !== undefined) env.set(bindName, boundValue);
    const idx = stepCount++;
    events.push({ stepIndex: idx, ...stepEvent, result: boundValue });
    if (opts?.pauseAfterStep === idx) {
      return {
        status: 'paused',
        state,
        snapshot: { env: new Map(env), frames: snapshotFrames(), stepCount, elapsedMs, events: [...events], receipts: [...receipts] },
        events,
        receipts,
        elapsedMs,
      };
    }
    return null;
  };

  const resolveStepAreaState = (targetArea: string): RuntimeState | WorkflowOutcome => {
    if (targetArea === area.areaName) return state;
    const depState = state.imported?.get(targetArea);
    if (depState !== undefined) return depState;
    return {
      status: 'error',
      message: `Missing imported runtime state for area "${targetArea}" in workflow "${wf.name}".`,
      state,
      events,
      receipts,
      elapsedMs,
    };
  };

  try {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.nextIndex >= top.stmts.length) {
        frames.pop();
        if (top.loop !== undefined) {
          replaceEnv(env, top.loop.restoreEnv);
          const nextIter = top.loop.index + 1;
          if (nextIter < top.loop.items.length) {
            env.set(top.loop.binder, top.loop.items[nextIter]!);
            frames.push({
              stmts: top.loop.bodyStmts,
              nextIndex: 0,
              restoreEnv: top.loop.restoreEnv,
              loop: { ...top.loop, index: nextIter },
            });
          }
          continue;
        }
        if (top.subCall !== undefined) {
          const failed = completeSubCall(top.subCall, { kind: 'unit' });
          if (failed !== null) return failed;
          continue;
        }
        if (top.restoreEnv !== undefined) replaceEnv(env, top.restoreEnv);
        continue;
      }
      const active = resolveActiveWorkflowContext(frames, wf, area, irArea);
      const curWf = active.wf;
      const curArea = active.area;
      const curIrArea = active.irArea;
      const curAreaState = stateForArea(curArea);
      const stmt = top.stmts[top.nextIndex]!;
      frames[frames.length - 1] = {
        ...top,
        nextIndex: top.nextIndex + 1,
      };

      switch (stmt.kind) {
        case 'wf_let': {
          const hooks = makeStateReaderHooks(curAreaState, curArea, undefined, callExternalFn);
          env.set(stmt.name, evalIrExpr(stmt.value, env, curIrArea, curArea, program, undefined, 0, hooks));
          break;
        }
        case 'wf_if': {
          const hooks = makeStateReaderHooks(curAreaState, curArea, undefined, callExternalFn);
          const cond = evalIrExpr(stmt.cond, env, curIrArea, curArea, program, undefined, 0, hooks, { kind: 'bool' });
          if (cond.kind !== 'bool') {
            return { status: 'error', message: `Workflow "${curWf.name}" if condition did not evaluate to Bool.`, state, events, receipts, elapsedMs };
          }
          const branch = cond.value ? stmt.thenStmts : stmt.elseStmts;
          if (branch.length > 0) frames.push({ stmts: branch, nextIndex: 0, restoreEnv: new Map(env) });
          break;
        }
        case 'wf_for': {
          const err = enterForLoopFrame(stmt, active, curAreaState, program, env, frames, callExternalFn);
          if (err !== null) {
            return err.kind === 'disabled'
              ? { status: 'disabled', reason: err.reason, state, events, receipts, elapsedMs }
              : { status: 'error', message: err.message, state, events, receipts, elapsedMs };
          }
          break;
        }
        case 'wf_match': {
          const hooks = makeStateReaderHooks(curAreaState, curArea, undefined, callExternalFn);
          const scrVal = evalIrExpr(stmt.scrutinee, env, curIrArea, curArea, program, undefined, 0, hooks);
          let matched = false;
          for (const arm of stmt.arms) {
            const bindings = matchIrPattern(arm.pattern, scrVal);
            if (bindings === null) continue;
            matched = true;
            if (arm.stmts.length > 0) {
              const restoreEnv = new Map(env);
              for (const [k, v] of bindings) env.set(k, v);
              frames.push({ stmts: arm.stmts, nextIndex: 0, restoreEnv });
            }
            break;
          }
          if (!matched) {
            return { status: 'error', message: `Non-exhaustive match in workflow "${curWf.name}".`, state, events, receipts, elapsedMs };
          }
          break;
        }
        case 'wf_step_sleep': {
          const hooks = makeStateReaderHooks(curAreaState, curArea, undefined, callExternalFn);
          const durVal = evalIrExpr(stmt.duration, env, curIrArea, curArea, program, undefined, 0, hooks);
          let ms: bigint;
          if (durVal.kind === 'int') {
            ms = durVal.value;
          } else if (durVal.kind === 'duration') {
            ms = durVal.ticks;
          } else {
            return { status: 'error', message: `Workflow "${curWf.name}" step sleep expects Int or Duration.`, state, events, receipts, elapsedMs };
          }
          if (ms < 0n) {
            return { status: 'error', message: `Workflow "${curWf.name}" step sleep received negative duration ${ms.toString()}.`, state, events, receipts, elapsedMs };
          }
          elapsedMs += ms;
          const paused = recordStepAndMaybePause({ kind: 'sleep', area: curArea.areaName, target: 'sleep', ms, args: [durVal], result: { kind: 'unit' } }, undefined, { kind: 'unit' });
          if (paused !== null) return paused;
          break;
        }
        case 'wf_step_workflow': {
          const err = enterSubWorkflowFrame(stmt, active, curAreaState, stateForArea, program, env, frames, callExternalFn);
          if (err !== null) {
            return err.kind === 'disabled'
              ? { status: 'disabled', reason: err.reason, state, events, receipts, elapsedMs }
              : { status: 'error', message: err.message, state, events, receipts, elapsedMs };
          }
          break;
        }
        case 'wf_step_action': {
          const ownerArea = program.areas.get(stmt.area) ?? curArea;
          const entry = ownerArea.callables.get(stmt.action);
          if (entry === undefined || entry.kind !== 'action') {
            return { status: 'error', message: `Unknown action "${stmt.area}::${stmt.action}" in workflow "${curWf.name}".`, state, events, receipts, elapsedMs };
          }
          const targetState = resolveStepAreaState(stmt.area);
          if ('status' in targetState) return targetState;
          const stepArgs = evalArgs(stmt.args, env, curIrArea, curArea, program, curAreaState, callExternalFn);
          const res = runRuntimeAction(entry, stepArgs, targetState, ownerArea, program, undefined, callExternalFn);
          if (res.status === 'disabled') return { status: 'disabled', reason: res.detail, state, events, receipts, elapsedMs };
          if (res.status === 'error') return { status: 'error', message: res.message, state, events, receipts, elapsedMs };
          const nextRoot = withUpdatedAreaState(stmt.area, res.nextState);
          if (res.status === 'refused') {
            if (entry.errorType.kind === 'never' || stmt.bind === undefined) {
              return { status: 'refused', error: res.error, state: nextRoot, events, receipts, elapsedMs };
            }
            state = nextRoot;
            const errResult: CanonValue = { kind: 'result', ok: false, value: res.error };
            const paused = recordStepAndMaybePause({ kind: 'action', area: stmt.area, target: stmt.action, args: stepArgs, result: errResult }, stmt.bind, errResult);
            if (paused !== null) return paused;
            break;
          }
          state = nextRoot;
          const boundVal: CanonValue =
            entry.errorType.kind !== 'never' ? { kind: 'result', ok: true, value: res.value } : res.value;
          const paused = recordStepAndMaybePause({ kind: 'action', area: stmt.area, target: stmt.action, args: stepArgs, result: boundVal }, stmt.bind, boundVal);
          if (paused !== null) return paused;
          break;
        }
        case 'wf_step_query': {
          const ownerArea = program.areas.get(stmt.area) ?? curArea;
          const entry = ownerArea.callables.get(stmt.query);
          if (entry === undefined || entry.kind !== 'query') {
            return { status: 'error', message: `Unknown query "${stmt.area}::${stmt.query}" in workflow "${curWf.name}".`, state, events, receipts, elapsedMs };
          }
          const targetState = resolveStepAreaState(stmt.area);
          if ('status' in targetState) return targetState;
          const stepArgs = evalArgs(stmt.args, env, curIrArea, curArea, program, curAreaState, callExternalFn);
          const res = stepRuntimeQuery(entry, stepArgs, targetState, ownerArea, program, callExternalFn);
          if (res.status === 'disabled') return { status: 'disabled', reason: res.detail, state, events, receipts, elapsedMs };
          if (res.status === 'error') return { status: 'error', message: res.message, state, events, receipts, elapsedMs };
          if (res.status === 'refused') {
            if (entry.errorType.kind === 'never') {
              return { status: 'refused', error: res.error, state, events, receipts, elapsedMs };
            }
            const errResult: CanonValue = { kind: 'result', ok: false, value: res.error };
            const paused = recordStepAndMaybePause({ kind: 'query', area: stmt.area, target: stmt.query, args: stepArgs, result: errResult }, stmt.bind, errResult);
            if (paused !== null) return paused;
            break;
          }
          const boundVal: CanonValue =
            entry.errorType.kind !== 'never' ? { kind: 'result', ok: true, value: res.value } : res.value;
          const paused = recordStepAndMaybePause({ kind: 'query', area: stmt.area, target: stmt.query, args: stepArgs, result: boundVal }, stmt.bind, boundVal);
          if (paused !== null) return paused;
          break;
        }
        case 'wf_step_port': {
          const ownerArea = program.areas.get(stmt.area) ?? curArea;
          const portState = resolveStepAreaState(stmt.area);
          if ('status' in portState) return portState;
          const stepArgs = evalArgs(stmt.args, env, curIrArea, curArea, program, curAreaState, callExternalFn);
          const contract = resolvePortContract(ownerArea, program, stmt.port, stmt.op, portState, callExternalFn, opts?.portContracts);
          for (const reqCheck of contract.requires ?? []) {
            if (!reqCheck(stepArgs)) return { status: 'error', message: `Port contract requires failed for ${stmt.port}.${stmt.op}.`, state, events, receipts, elapsedMs };
          }
          const key = portReceiptKey(stmt.port, stmt.op, stepArgs);
          const prior = receiptMap.get(key);
          const isRetry = prior !== undefined;
          const isSafeRepeat = contract.tags.includes('idempotent') || contract.tags.includes('read_only');
          const result =
            prior !== undefined && isSafeRepeat
              ? prior.response
              : portHandler({
                  area: stmt.area,
                  port: stmt.port,
                  op: stmt.op,
                  key,
                  args: stepArgs,
                  tags: contract.tags,
                  isRetry,
                  ...(prior !== undefined ? { priorReceipt: prior } : {}),
                });
          for (const ensCheck of contract.ensures ?? []) {
            if (!ensCheck(result, stepArgs)) {
              return { status: 'error', message: `Port contract ensures failed for ${stmt.port}.${stmt.op}.`, state, events, receipts, elapsedMs };
            }
          }
          const receipt: WorkflowPortReceipt = { port: stmt.port, op: stmt.op, key, args: stepArgs, response: result, tags: contract.tags };
          if (prior === undefined) {
            receipts.push(receipt);
            receiptMap.set(key, receipt);
          }
          env.set(stmt.bind, result);
          const idx = stepCount++;
          events.push({
            stepIndex: idx,
            kind: 'port',
            area: stmt.area,
            target: `${stmt.port}.${stmt.op}`,
            port: stmt.port,
            op: stmt.op,
            args: stepArgs,
            result,
            tags: contract.tags,
            receiptKey: key,
            isRetry,
          });
          if (opts?.pauseAfterStep === idx) {
            return { status: 'paused', state, snapshot: { env: new Map(env), frames: snapshotFrames(), stepCount, elapsedMs, events: [...events], receipts: [...receipts] }, events, receipts, elapsedMs };
          }
          break;
        }
        case 'wf_return': {
          const hooks = makeStateReaderHooks(curAreaState, curArea, undefined, callExternalFn);
          const retVal = evalIrExpr(stmt.value, env, curIrArea, curArea, program, undefined, 0, hooks);
          const subCall = unwindToEnclosingSubCall(frames);
          if (subCall !== null) {
            const failed = completeSubCall(subCall, retVal);
            if (failed !== null) return failed;
            break;
          }
          return checkWorkflowEnsures(wf, retVal, env, irArea, area, program, state, events, receipts, elapsedMs, callExternalFn);
        }
      }
    }

    return checkWorkflowEnsures(wf, { kind: 'unit' }, env, irArea, area, program, state, events, receipts, elapsedMs, callExternalFn);
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : String(err), state, events, receipts, elapsedMs };
  }
}
