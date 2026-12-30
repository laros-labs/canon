/**
 * CLI runner driving pure workflow execution, crash-stop checks, and 2-worker
 * stale-worker interleaving verification with deterministic port fakes.
 *
 * Portable across Node 24+ and Bun (zero `Bun.*` globals).
 */

import {
  defaultPlaceholderValue,
  makeDiagnostic,
  type AreaEnv,
  type CanonValue,
  type Diagnostic,
  type ProgramEnv,
} from '../core/index.ts';
import { ensureAreaPortPlans } from '../core/checker/port-check.ts';
import { fileForSpan } from '../core/env.ts';
import { getOrLowerArea } from '../core/ir/lower.ts';
import { createRuntimeInitialState } from '../core/runtime/state.ts';
import { unwrapType } from '../core/types.ts';
import {
  executeWorkflow,
  verifyWorkflowCrashStop,
  verifyWorkflowStaleWorker,
  type IrWorkflow,
  type WorkflowPortHandler,
  type WorkflowPortOpContract,
} from '../core/workflow/index.ts';

export interface RunWorkflowVerificationOptions {
  /** Optional explicit workflows override (used before Track 1 populates `irArea.workflows`). */
  readonly workflows?: readonly IrWorkflow[];
  /** Optional deterministic sample args keyed by workflow name. */
  readonly sampleArgs?: ReadonlyMap<string, readonly CanonValue[]>;
  /** Optional second-worker sample args for asymmetric stale-worker checks. */
  readonly workerBArgs?: ReadonlyMap<string, readonly CanonValue[]>;
  /** Optional deterministic fake port handler. */
  readonly portHandler?: WorkflowPortHandler;
  /** Optional explicit port op contracts (`tags`, `requires`, `ensures`). */
  readonly portContracts?: ReadonlyMap<string, WorkflowPortOpContract>;
}

export interface WorkflowVerificationSummary {
  readonly workflowsChecked: number;
  readonly crashPointsChecked: number;
  readonly pausePointsChecked: number;
  readonly diagnostics: readonly Diagnostic[];
}

function defaultFakePortHandler(
  area: AreaEnv,
  program: ProgramEnv,
  atomState: { readonly atoms: ReadonlyMap<string, readonly CanonValue[]> },
): WorkflowPortHandler {
  return ctx => {
    if (ctx.priorReceipt !== undefined) return ctx.priorReceipt.response;
    const ownerArea = program.areas.get(ctx.area) ?? area;
    const portPlan = ensureAreaPortPlans(ownerArea, program).get(ctx.port);
    const opPlan = portPlan?.ops.find(o => o.opName === ctx.op);
    if (opPlan !== undefined) {
      const retType = unwrapType(opPlan.contract.returnType);
      if (retType.kind === 'result') {
        const okVal = defaultPlaceholderValue(retType.ok, ownerArea, program, atomState) ?? { kind: 'unit' };
        return { kind: 'result', ok: true, value: okVal };
      }
      return defaultPlaceholderValue(opPlan.contract.returnType, ownerArea, program, atomState) ?? { kind: 'unit' };
    }
    return { kind: 'string', value: `fake:${ctx.port}.${ctx.op}` };
  };
}

function defaultArgsForWorkflow(
  wf: IrWorkflow,
  area: AreaEnv,
  program: ProgramEnv,
  atomState: { readonly atoms: ReadonlyMap<string, readonly CanonValue[]> },
): CanonValue[] {
  return wf.params.map(p => defaultPlaceholderValue(p.type, area, program, atomState) ?? { kind: 'unit' });
}

/**
 * Verifies all bounded workflows in `area` via single-worker execution,
 * crash-stop recovery checks, and stale-worker interleaving checks, returning
 * Canon `E506` diagnostics for every violation discovered.
 */
export function runAreaWorkflowVerification(
  area: AreaEnv,
  program: ProgramEnv,
  opts?: RunWorkflowVerificationOptions,
): WorkflowVerificationSummary {
  const irArea = getOrLowerArea(area, program);
  const workflows = opts?.workflows ?? irArea.workflows ?? [];
  const diagnostics: Diagnostic[] = [];
  if (workflows.length === 0) {
    return { workflowsChecked: 0, crashPointsChecked: 0, pausePointsChecked: 0, diagnostics };
  }

  const initRes = createRuntimeInitialState(area, program);
  if ('error' in initRes) {
    diagnostics.push(
      makeDiagnostic('E506', fileForSpan(area, initRes.error.span), initRes.error.span, `Workflow initial state failed: ${initRes.error.message}`, {
        area: area.areaName,
      }),
    );
    return { workflowsChecked: 0, crashPointsChecked: 0, pausePointsChecked: 0, diagnostics };
  }

  const atomState = { atoms: initRes.state.atoms };
  const portHandler = opts?.portHandler ?? defaultFakePortHandler(area, program, atomState);
  let crashPointsChecked = 0;
  let pausePointsChecked = 0;

  for (const wf of workflows) {
    const file = fileForSpan(area, wf.span);
    const argsA = opts?.sampleArgs?.get(wf.name) ?? defaultArgsForWorkflow(wf, area, program, atomState);
    const argsB = opts?.workerBArgs?.get(wf.name) ?? argsA;

    const single = executeWorkflow(wf, argsA, initRes.state, area, program, portHandler, {
      ...(opts?.portContracts !== undefined ? { portContracts: opts.portContracts } : {}),
    });
    if (single.status === 'ensures_violation' || single.status === 'error') {
      diagnostics.push(makeDiagnostic('E506', file, wf.span, single.message, { area: area.areaName }));
    } else if (single.status === 'disabled') {
      diagnostics.push(
        makeDiagnostic(
          'W406',
          file,
          wf.span,
          `Workflow "${wf.name}" was not exercised: sample arguments did not satisfy requires (${single.reason}).`,
          {
            severity: 'warning',
            area: area.areaName,
            hint: 'Provide satisfying sampleArgs or relax default-unsatisfiable requires to exercise crash-stop and stale-worker checks.',
          },
        ),
      );
    }

    const crash = verifyWorkflowCrashStop({
      workflow: wf,
      args: argsA,
      initialState: initRes.state,
      area,
      program,
      portHandler,
      ...(opts?.portContracts !== undefined ? { portContracts: opts.portContracts } : {}),
    });
    crashPointsChecked += crash.checkedCrashPoints;
    for (const f of crash.findings) {
      diagnostics.push(makeDiagnostic('E506', file, wf.span, f.message, { area: area.areaName }));
    }

    const stale = verifyWorkflowStaleWorker({
      workflow: wf,
      workerAArgs: argsA,
      workerBArgs: argsB,
      initialState: initRes.state,
      area,
      program,
      portHandler,
      ...(opts?.portContracts !== undefined ? { portContracts: opts.portContracts } : {}),
    });
    pausePointsChecked += stale.checkedPausePoints;
    for (const f of stale.findings) {
      diagnostics.push(makeDiagnostic('E506', file, wf.span, f.message, { area: area.areaName }));
    }
  }

  return {
    workflowsChecked: workflows.length,
    crashPointsChecked,
    pausePointsChecked,
    diagnostics,
  };
}
