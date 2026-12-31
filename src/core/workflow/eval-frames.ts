/**
 * Pure frame-stack helpers for bounded `for` loops and acyclic sub-workflow calls
 * inside `executeWorkflow` (shared with crash-stop & stale-worker snapshots).
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrExpr, type CanonValue, type StateReaderHooks } from '../evaluator.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import type { IrWorkflow, IrWorkflowStmt } from '../ir/types-v010.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';

export interface WorkflowLoopState {
  readonly binder: string;
  readonly items: readonly CanonValue[];
  readonly index: number;
  readonly bodyStmts: readonly IrWorkflowStmt[];
  readonly restoreEnv: ReadonlyMap<string, CanonValue>;
}

export interface WorkflowCallFrame {
  readonly wf: IrWorkflow;
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly baseEnv: ReadonlyMap<string, CanonValue>;
  readonly callerEnv: ReadonlyMap<string, CanonValue>;
  readonly callerWf: IrWorkflow;
  readonly callerArea: AreaEnv;
  readonly callerIrArea: IrArea;
  readonly bindName?: string;
}

export interface WorkflowPauseFrame {
  readonly stmts: readonly IrWorkflowStmt[];
  readonly nextIndex: number;
  readonly restoreEnv?: ReadonlyMap<string, CanonValue>;
  readonly loop?: WorkflowLoopState;
  readonly subCall?: WorkflowCallFrame;
}

export interface ActiveWorkflowContext {
  readonly wf: IrWorkflow;
  readonly area: AreaEnv;
  readonly irArea: IrArea;
}

export function clonePauseFrames(frames: readonly WorkflowPauseFrame[]): WorkflowPauseFrame[] {
  return frames.map(f => ({
    stmts: f.stmts,
    nextIndex: f.nextIndex,
    ...(f.restoreEnv !== undefined ? { restoreEnv: new Map(f.restoreEnv) } : {}),
    ...(f.loop !== undefined
      ? {
          loop: {
            binder: f.loop.binder,
            items: [...f.loop.items],
            index: f.loop.index,
            bodyStmts: f.loop.bodyStmts,
            restoreEnv: new Map(f.loop.restoreEnv),
          },
        }
      : {}),
    ...(f.subCall !== undefined
      ? {
          subCall: {
            ...f.subCall,
            baseEnv: new Map(f.subCall.baseEnv),
            callerEnv: new Map(f.subCall.callerEnv),
          },
        }
      : {}),
  }));
}

export function resolveActiveWorkflowContext(
  frames: readonly WorkflowPauseFrame[],
  rootWf: IrWorkflow,
  rootArea: AreaEnv,
  rootIrArea: IrArea,
): ActiveWorkflowContext {
  for (let i = frames.length - 1; i >= 0; i--) {
    const sc = frames[i]!.subCall;
    if (sc !== undefined) return { wf: sc.wf, area: sc.area, irArea: sc.irArea };
  }
  return { wf: rootWf, area: rootArea, irArea: rootIrArea };
}

/**
 * Unwinds frames on `wf_return`, stopping at the nearest enclosing sub-workflow call frame
 * (which it pops and returns), or clearing all frames for a top-level return.
 */
export function unwindToEnclosingSubCall(frames: WorkflowPauseFrame[]): WorkflowCallFrame | null {
  while (frames.length > 0) {
    const popped = frames.pop()!;
    if (popped.subCall !== undefined) return popped.subCall;
  }
  return null;
}

export function replaceEnv(env: Map<string, CanonValue>, source: ReadonlyMap<string, CanonValue>): void {
  env.clear();
  for (const [k, v] of source) env.set(k, v);
}

export type FrameEnterError =
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'disabled'; readonly reason: string };

/** Evaluates a `wf_for` iterable, enforces `items.length <= limit` (`E506`), and pushes the first loop frame. */
export function enterForLoopFrame(
  stmt: Extract<IrWorkflowStmt, { readonly kind: 'wf_for' }>,
  cur: ActiveWorkflowContext,
  curAreaState: RuntimeState,
  program: ProgramEnv,
  env: Map<string, CanonValue>,
  frames: WorkflowPauseFrame[],
  callExternalFn: StateReaderHooks['callExternalFn'],
): FrameEnterError | null {
  const hooks = makeStateReaderHooks(curAreaState, cur.area, undefined, callExternalFn);
  const iterVal = evalIrExpr(stmt.iter, env, cur.irArea, cur.area, program, undefined, 0, hooks);
  if (iterVal.kind !== 'list' && iterVal.kind !== 'set') {
    return { kind: 'error', message: `Workflow "${cur.wf.name}" for-loop iterable did not evaluate to List or Set.` };
  }
  const items = iterVal.elements;
  if (items.length > stmt.limit) {
    return {
      kind: 'error',
      message: `E506: Workflow "${cur.wf.name}" for-loop exceeded limit ${stmt.limit} (got ${items.length} items).`,
    };
  }
  if (items.length > 0) {
    const restoreEnv = new Map(env);
    env.set(stmt.binder, items[0]!);
    frames.push({
      stmts: stmt.body,
      nextIndex: 0,
      restoreEnv,
      loop: { binder: stmt.binder, items, index: 0, bodyStmts: stmt.body, restoreEnv },
    });
  }
  return null;
}

/** Evaluates `wf_step_workflow` args, checks callee `requires`, and pushes a shared-stack call frame. */
export function enterSubWorkflowFrame(
  stmt: Extract<IrWorkflowStmt, { readonly kind: 'wf_step_workflow' }>,
  cur: ActiveWorkflowContext,
  curAreaState: RuntimeState,
  stateForArea: (targetArea: AreaEnv) => RuntimeState,
  program: ProgramEnv,
  env: Map<string, CanonValue>,
  frames: WorkflowPauseFrame[],
  callExternalFn: StateReaderHooks['callExternalFn'],
): FrameEnterError | null {
  const calleeArea = program.areas.get(stmt.area) ?? cur.area;
  const calleeIrArea = getOrLowerArea(calleeArea, program);
  const calleeWf = calleeIrArea.workflows?.find(w => w.name === stmt.workflow);
  if (calleeWf === undefined) {
    return { kind: 'error', message: `Unknown sub-workflow "${stmt.area}::${stmt.workflow}" in workflow "${cur.wf.name}".` };
  }
  const callerHooks = makeStateReaderHooks(curAreaState, cur.area, undefined, callExternalFn);
  const stepArgs = stmt.args.map((a: IrExpr) => evalIrExpr(a, env, cur.irArea, cur.area, program, undefined, 0, callerHooks));
  if (stepArgs.length !== calleeWf.params.length) {
    return { kind: 'error', message: `Sub-workflow "${calleeWf.name}" expects ${calleeWf.params.length} args, got ${stepArgs.length}.` };
  }
  const calleeEnv = new Map<string, CanonValue>();
  for (let i = 0; i < calleeWf.params.length; i++) calleeEnv.set(calleeWf.params[i]!.name, stepArgs[i]!);
  const calleeHooks = makeStateReaderHooks(stateForArea(calleeArea), calleeArea, undefined, callExternalFn);
  for (const req of calleeWf.requires) {
    const res = evalIrExpr(req, calleeEnv, calleeIrArea, calleeArea, program, undefined, 0, calleeHooks, { kind: 'bool' });
    if (res.kind !== 'bool') return { kind: 'error', message: `Sub-workflow "${calleeWf.name}" requires did not evaluate to Bool.` };
    if (!res.value) return { kind: 'disabled', reason: `Precondition failed in sub-workflow "${calleeWf.name}".` };
  }
  const callerEnv = new Map(env);
  replaceEnv(env, calleeEnv);
  frames.push({
    stmts: calleeWf.body,
    nextIndex: 0,
    subCall: {
      wf: calleeWf,
      area: calleeArea,
      irArea: calleeIrArea,
      baseEnv: new Map(calleeEnv),
      callerEnv,
      callerWf: cur.wf,
      callerArea: cur.area,
      callerIrArea: cur.irArea,
      ...(stmt.bind !== undefined ? { bindName: stmt.bind } : {}),
    },
  });
  return null;
}
