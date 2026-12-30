/**
 * Pure Core bounded `workflow` executor with step hooks, port receipts,
 * `requires` / `refuse when` / `ensures` enforcement, and pause/resume snapshots
 * shared by `verifyWorkflowCrashStop` and `verifyWorkflowStaleWorker`.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { PortOpDecl } from '../ast.ts';
import { ensureAreaPortPlans } from '../checker/port-check.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrExpr, formatCanonValue, type CanonValue, type StateReaderHooks } from '../evaluator.ts';
import type { PortOpPlan } from '../glue/port-plan.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import type { IrParam, IrWorkflow, IrWorkflowStmt } from '../ir/types-v010.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type IrWorkflowParam = IrParam;

export interface WorkflowPortReceipt {
  readonly port: string;
  readonly op: string;
  readonly key: string;
  readonly args: readonly CanonValue[];
  readonly response: CanonValue;
  readonly tags: readonly ('read_only' | 'idempotent')[];
}

export interface WorkflowPortOpContract {
  readonly tags: readonly ('read_only' | 'idempotent')[];
  readonly requires?: readonly ((args: readonly CanonValue[]) => boolean)[];
  readonly ensures?: readonly ((result: CanonValue, args: readonly CanonValue[]) => boolean)[];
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
  readonly kind: 'action' | 'query' | 'port';
  readonly area: string;
  readonly target: string;
  readonly port?: string;
  readonly op?: string;
  readonly args: readonly CanonValue[];
  readonly result: CanonValue;
  readonly tags?: readonly ('read_only' | 'idempotent')[];
  readonly receiptKey?: string;
  readonly isRetry?: boolean;
}

export interface WorkflowPauseFrame {
  readonly stmts: readonly IrWorkflowStmt[];
  readonly nextIndex: number;
  readonly restoreEnv?: ReadonlyMap<string, CanonValue>;
}

export interface WorkflowResumeSnapshot {
  readonly env: ReadonlyMap<string, CanonValue>;
  readonly frames: readonly WorkflowPauseFrame[];
  readonly stepCount: number;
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
    }
  | {
      readonly status: 'disabled';
      readonly reason: string;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
    }
  | {
      readonly status: 'refused';
      readonly error: CanonValue;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
    }
  | {
      readonly status: 'ensures_violation';
      readonly message: string;
      readonly value: CanonValue;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
    }
  | {
      readonly status: 'error';
      readonly message: string;
      readonly state: RuntimeState;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
    }
  | {
      readonly status: 'paused';
      readonly state: RuntimeState;
      readonly snapshot: WorkflowResumeSnapshot;
      readonly events: readonly WorkflowStepEvent[];
      readonly receipts: readonly WorkflowPortReceipt[];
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

function lookupPortOpDecl(area: AreaEnv, portName: string, opName: string): PortOpDecl | undefined {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'PortDecl' || decl.name.name !== portName) continue;
    return decl.ops.find(op => op.name.name === opName);
  }
  return undefined;
}

interface LoweredPortOpContracts {
  readonly params: readonly string[];
  readonly requires: readonly IrExpr[];
  readonly ensures: readonly { readonly binder: string; readonly expr: IrExpr }[];
}

const loweredPortContractCache = new WeakMap<PortOpPlan, LoweredPortOpContracts>();

function getLoweredPortContracts(opPlan: PortOpPlan, ownerArea: AreaEnv, program: ProgramEnv): LoweredPortOpContracts {
  const cached = loweredPortContractCache.get(opPlan);
  if (cached !== undefined) return cached;
  const paramVars = new Map(opPlan.contract.params.map(p => [p.name, p.type]));
  const requires = opPlan.contract.requires.map(req =>
    lowerExpr(req.expr, { area: ownerArea, program, vars: paramVars }, { kind: 'bool' }),
  );
  const ensures = opPlan.contract.ensures.map(ens => {
    const binder = ens.binder || 'result';
    const ensVars = new Map(paramVars);
    ensVars.set(binder, opPlan.contract.returnType);
    return {
      binder,
      expr: lowerExpr(ens.expr, { area: ownerArea, program, vars: ensVars }, { kind: 'bool' }),
    };
  });
  const lowered: LoweredPortOpContracts = {
    params: opPlan.contract.params.map(p => p.name),
    requires,
    ensures,
  };
  loweredPortContractCache.set(opPlan, lowered);
  return lowered;
}

function resolvePortContract(
  ownerArea: AreaEnv,
  program: ProgramEnv,
  port: string,
  op: string,
  state: RuntimeState,
  callExternalFn: StateReaderHooks['callExternalFn'],
  overrides: ReadonlyMap<string, WorkflowPortOpContract> | undefined,
): WorkflowPortOpContract {
  const key = `${ownerArea.areaName}::${port}.${op}`;
  const found = overrides?.get(key) ?? overrides?.get(`${port}.${op}`);
  const opPlan = ensureAreaPortPlans(ownerArea, program).get(port)?.ops.find(o => o.opName === op);
  const opDecl = opPlan === undefined ? lookupPortOpDecl(ownerArea, port, op) : undefined;
  const tags = found?.tags ?? opPlan?.tags ?? opDecl?.tags ?? [];
  const declaredReq: ((args: readonly CanonValue[]) => boolean)[] = [];
  const declaredEns: ((result: CanonValue, args: readonly CanonValue[]) => boolean)[] = [];
  if (opPlan !== undefined && (opPlan.contract.requires.length > 0 || opPlan.contract.ensures.length > 0)) {
    const lowered = getLoweredPortContracts(opPlan, ownerArea, program);
    const ownerIrArea = getOrLowerArea(ownerArea, program);
    const hooks = makeStateReaderHooks(state, ownerArea, undefined, callExternalFn);
    for (const reqExpr of lowered.requires) {
      declaredReq.push(args => {
        if (args.length !== lowered.params.length) return false;
        const pEnv = new Map<string, CanonValue>();
        for (let i = 0; i < lowered.params.length; i++) pEnv.set(lowered.params[i]!, args[i]!);
        try {
          const v = evalIrExpr(reqExpr, pEnv, ownerIrArea, ownerArea, program, undefined, 0, hooks, { kind: 'bool' });
          return v.kind === 'bool' && v.value;
        } catch {
          return false;
        }
      });
    }
    for (const ensItem of lowered.ensures) {
      declaredEns.push((result, args) => {
        if (args.length !== lowered.params.length) return false;
        const eEnv = new Map<string, CanonValue>();
        for (let i = 0; i < lowered.params.length; i++) eEnv.set(lowered.params[i]!, args[i]!);
        eEnv.set(ensItem.binder, result);
        try {
          const v = evalIrExpr(ensItem.expr, eEnv, ownerIrArea, ownerArea, program, undefined, 0, hooks, { kind: 'bool' });
          return v.kind === 'bool' && v.value;
        } catch {
          return false;
        }
      });
    }
  }
  return {
    tags,
    requires: [...declaredReq, ...(found?.requires ?? [])],
    ensures: [...declaredEns, ...(found?.ensures ?? [])],
  };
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
      };
    }
  }
  return { status: 'ok', value: retVal, state, events, receipts };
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

  if (opts?.resumeFrom !== undefined) {
    for (const [k, v] of opts.resumeFrom.env) env.set(k, v);
    frames = opts.resumeFrom.frames.map(f => ({
      stmts: f.stmts,
      nextIndex: f.nextIndex,
      ...(f.restoreEnv !== undefined ? { restoreEnv: new Map(f.restoreEnv) } : {}),
    }));
  } else {
    if (args.length !== wf.params.length) {
      return {
        status: 'error',
        message: `Workflow "${wf.name}" expects ${wf.params.length} args, got ${args.length}.`,
        state,
        events,
        receipts,
      };
    }
    for (let i = 0; i < wf.params.length; i++) env.set(wf.params[i]!.name, args[i]!);

    const hooksPre = makeStateReaderHooks(state, area, undefined, callExternalFn);
    try {
      for (const req of wf.requires) {
        const res = evalIrExpr(req, env, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
        if (res.kind !== 'bool') {
          return { status: 'error', message: `Workflow "${wf.name}" requires did not evaluate to Bool.`, state, events, receipts };
        }
        if (!res.value) {
          return { status: 'disabled', reason: `Precondition failed in workflow "${wf.name}".`, state, events, receipts };
        }
      }
      for (const ref of wf.refuses) {
        const cond = evalIrExpr(ref.cond, env, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
        if (cond.kind !== 'bool') {
          return { status: 'error', message: `Workflow "${wf.name}" refuse guard did not evaluate to Bool.`, state, events, receipts };
        }
        if (cond.value) {
          const errVal = evalIrExpr(ref.error, env, irArea, area, program, undefined, 0, hooksPre);
          return { status: 'refused', error: errVal, state, events, receipts };
        }
      }
    } catch (err) {
      return { status: 'error', message: err instanceof Error ? err.message : String(err), state, events, receipts };
    }
    frames = [{ stmts: wf.body, nextIndex: 0 }];
  }

  const snapshotFrames = (): WorkflowPauseFrame[] =>
    frames.map(f => ({
      stmts: f.stmts,
      nextIndex: f.nextIndex,
      ...(f.restoreEnv !== undefined ? { restoreEnv: new Map(f.restoreEnv) } : {}),
    }));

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
        snapshot: { env: new Map(env), frames: snapshotFrames(), stepCount, events: [...events], receipts: [...receipts] },
        events,
        receipts,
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
    };
  };

  try {
    while (frames.length > 0) {
      const top = frames[frames.length - 1]!;
      if (top.nextIndex >= top.stmts.length) {
        frames.pop();
        if (top.restoreEnv !== undefined) {
          env.clear();
          for (const [k, v] of top.restoreEnv) env.set(k, v);
        }
        continue;
      }
      const stmt = top.stmts[top.nextIndex]!;
      frames[frames.length - 1] = {
        stmts: top.stmts,
        nextIndex: top.nextIndex + 1,
        ...(top.restoreEnv !== undefined ? { restoreEnv: top.restoreEnv } : {}),
      };

      switch (stmt.kind) {
        case 'wf_let': {
          const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
          env.set(stmt.name, evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks));
          break;
        }
        case 'wf_if': {
          const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
          const cond = evalIrExpr(stmt.cond, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
          if (cond.kind !== 'bool') {
            return { status: 'error', message: `Workflow "${wf.name}" if condition did not evaluate to Bool.`, state, events, receipts };
          }
          const branch = cond.value ? stmt.thenStmts : stmt.elseStmts;
          if (branch.length > 0) frames.push({ stmts: branch, nextIndex: 0, restoreEnv: new Map(env) });
          break;
        }
        case 'wf_step_action': {
          const ownerArea = program.areas.get(stmt.area) ?? area;
          const entry = ownerArea.callables.get(stmt.action);
          if (entry === undefined || entry.kind !== 'action') {
            return { status: 'error', message: `Unknown action "${stmt.area}::${stmt.action}" in workflow "${wf.name}".`, state, events, receipts };
          }
          const targetState = resolveStepAreaState(stmt.area);
          if ('status' in targetState) return targetState;
          const stepArgs = evalArgs(stmt.args, env, irArea, area, program, state, callExternalFn);
          const res = runRuntimeAction(entry, stepArgs, targetState, ownerArea, program, undefined, callExternalFn);
          if (res.status === 'disabled') return { status: 'disabled', reason: res.detail, state, events, receipts };
          if (res.status === 'error') return { status: 'error', message: res.message, state, events, receipts };
          const nextRoot = withUpdatedAreaState(stmt.area, res.nextState);
          if (res.status === 'refused') {
            if (entry.errorType.kind === 'never' || stmt.bind === undefined) {
              return { status: 'refused', error: res.error, state: nextRoot, events, receipts };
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
          const ownerArea = program.areas.get(stmt.area) ?? area;
          const entry = ownerArea.callables.get(stmt.query);
          if (entry === undefined || entry.kind !== 'query') {
            return { status: 'error', message: `Unknown query "${stmt.area}::${stmt.query}" in workflow "${wf.name}".`, state, events, receipts };
          }
          const targetState = resolveStepAreaState(stmt.area);
          if ('status' in targetState) return targetState;
          const stepArgs = evalArgs(stmt.args, env, irArea, area, program, state, callExternalFn);
          const res = stepRuntimeQuery(entry, stepArgs, targetState, ownerArea, program, callExternalFn);
          if (res.status === 'disabled') return { status: 'disabled', reason: res.detail, state, events, receipts };
          if (res.status === 'error') return { status: 'error', message: res.message, state, events, receipts };
          if (res.status === 'refused') {
            if (entry.errorType.kind === 'never') {
              return { status: 'refused', error: res.error, state, events, receipts };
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
          const ownerArea = program.areas.get(stmt.area) ?? area;
          const stepArgs = evalArgs(stmt.args, env, irArea, area, program, state, callExternalFn);
          const contract = resolvePortContract(ownerArea, program, stmt.port, stmt.op, state, callExternalFn, opts?.portContracts);
          for (const reqCheck of contract.requires ?? []) {
            if (!reqCheck(stepArgs)) {
              return { status: 'error', message: `Port contract requires failed for ${stmt.port}.${stmt.op}.`, state, events, receipts };
            }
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
              return { status: 'error', message: `Port contract ensures failed for ${stmt.port}.${stmt.op}.`, state, events, receipts };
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
            return { status: 'paused', state, snapshot: { env: new Map(env), frames: snapshotFrames(), stepCount, events: [...events], receipts: [...receipts] }, events, receipts };
          }
          break;
        }
        case 'wf_return': {
          const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
          const retVal = evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks);
          return checkWorkflowEnsures(wf, retVal, env, irArea, area, program, state, events, receipts, callExternalFn);
        }
      }
    }

    return checkWorkflowEnsures(wf, { kind: 'unit' }, env, irArea, area, program, state, events, receipts, callExternalFn);
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : String(err), state, events, receipts };
  }
}
