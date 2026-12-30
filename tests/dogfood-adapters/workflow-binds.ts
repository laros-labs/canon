import {
  classifyWorkflowCrashStop,
  classifyWorkflowIsolation,
  classifyWorkflowStaleWorker,
  workflowStepRequiresBinding,
  type WorkflowCallContext,
  type WorkflowFaultVerdict,
  type WorkflowIsolationVerdict,
  type WorkflowStepKind,
} from '../../src/core/workflow/types.ts';

export function liveClassifyWorkflowIsolation(
  ctx: WorkflowCallContext,
  hasMutation: boolean,
  hasCycle: boolean,
): WorkflowIsolationVerdict {
  return classifyWorkflowIsolation(ctx, hasMutation, hasCycle);
}

export function liveClassifyWorkflowCrashStop(
  invOk: boolean,
  isIdem: boolean,
  isRo: boolean,
  retried: boolean,
): WorkflowFaultVerdict {
  return classifyWorkflowCrashStop(invOk, isIdem, isRo, retried);
}

export function liveClassifyWorkflowStaleWorker(invOk: boolean, ensOk: boolean): WorkflowFaultVerdict {
  return classifyWorkflowStaleWorker(invOk, ensOk);
}

export function liveWorkflowStepRequiresBinding(stepKind: WorkflowStepKind): boolean {
  return workflowStepRequiresBinding(stepKind);
}
