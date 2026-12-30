/**
 * Trust-boundary law witness replay (pure IR bindings and stateful action traces) over
 * Canon's pure runtime + optional `SpecAdapter`.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrExpr, type CanonValue } from '../evaluator.ts';
import type { IrArea, IrExpr, IrLaw } from '../ir/types.ts';
import type { LawAntecedentPlan } from '../law-coverage.ts';
import type { LawObligation } from '../law-obligations.ts';
import { createRuntimeInitialState } from '../runtime/state.ts';
import { runRuntimeAction } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import { classifyWitnessReplay } from './canon_verification_backend.rules.canon.ts';
import { validateRuntimeCanonValue } from './replay-value.ts';
import type {
  ActionTraceWitness,
  IrBindingWitness,
  VerificationTraceStep,
  WitnessReplayVerdict,
} from './types.ts';

export type AdapterAgreementCheck = (
  witness: IrBindingWitness | ActionTraceWitness,
  obligation?: LawObligation,
) => Promise<boolean> | boolean;

export type SyncAdapterAgreementCheck = (
  witness: IrBindingWitness | ActionTraceWitness,
  obligation?: LawObligation,
) => boolean;

export interface LawReplayReport {
  readonly verdict: WitnessReplayVerdict;
  readonly validInputs: boolean;
  readonly guardHit: boolean;
  readonly propertyHolds: boolean;
  readonly adapterAgrees: boolean;
  readonly strippedStillHits: boolean;
  readonly reason?: string;
}

type BaseLawReplayEval =
  | { readonly invalid: true; readonly report: LawReplayReport }
  | { readonly invalid: false; readonly guardHit: boolean; readonly propertyHolds: boolean; readonly strippedStillHits: boolean };

function evalBoolExprSafe(
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  state?: RuntimeState,
): boolean | null {
  try {
    const hooks = state !== undefined ? makeStateReaderHooks(state, area) : undefined;
    const val = evalIrExpr(expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
    return val.kind === 'bool' ? val.value : null;
  } catch {
    return null;
  }
}

function validateQuantifierBindings(
  law: IrLaw,
  bindings: Readonly<Record<string, CanonValue>>,
  area: AreaEnv,
  program: ProgramEnv,
  state?: RuntimeState,
): { readonly ok: true; readonly env: Map<string, CanonValue> } | { readonly ok: false; readonly reason: string } {
  const env = new Map<string, CanonValue>();
  const hooks = state !== undefined ? makeStateReaderHooks(state, area) : undefined;
  for (const q of law.quantifiers) {
    if (q.kind === 'step') {
      return {
        ok: false,
        reason: `Step-quantified law "${law.name}" requires transition (pre/post) replay, which is not supported by pure state replay.`,
      };
    }
    if (q.domainKind !== 'type') {
      return { ok: false, reason: `Unsupported quantifier domain kind "${q.domainKind}" for IR binding replay.` };
    }
    for (const name of q.names) {
      if (!Object.prototype.hasOwnProperty.call(bindings, name)) {
        return { ok: false, reason: `Missing binding for quantifier "${name}".` };
      }
      const val = bindings[name];
      const valid = validateRuntimeCanonValue(val, q.varType, area, program, hooks, state);
      if (!valid.ok) {
        return { ok: false, reason: `Binding "${name}" violates declared domain: ${valid.message}` };
      }
      env.set(name, val as CanonValue);
    }
  }
  return { ok: true, env };
}

function evalLawPlanOnEnv(
  law: IrLaw,
  plan: LawAntecedentPlan | undefined,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  state?: RuntimeState,
): { readonly ok: true; readonly guardHit: boolean; readonly propertyHolds: boolean } | { readonly ok: false; readonly reason: string } {
  if (plan !== undefined) {
    for (const conj of plan.conjuncts) {
      const hit = evalBoolExprSafe(conj.expr, env, irArea, area, program, state);
      if (hit === null) return { ok: false, reason: `Failed to evaluate guard conjunct "${conj.text}".` };
      if (!hit) return { ok: true, guardHit: false, propertyHolds: true };
    }
    const cons = evalBoolExprSafe(plan.consequentExpr, env, irArea, area, program, state);
    if (cons === null) return { ok: false, reason: 'Failed to evaluate law consequent.' };
    return { ok: true, guardHit: true, propertyHolds: cons };
  }
  if (law.where !== undefined) {
    const whereRes = evalBoolExprSafe(law.where, env, irArea, area, program, state);
    if (whereRes === null) return { ok: false, reason: 'Failed to evaluate law where guard.' };
    if (!whereRes) return { ok: true, guardHit: false, propertyHolds: true };
  }
  const bodyRes = evalBoolExprSafe(law.body, env, irArea, area, program, state);
  if (bodyRes === null) return { ok: false, reason: 'Failed to evaluate law body.' };
  return { ok: true, guardHit: true, propertyHolds: bodyRes };
}

function makeInvalidReplayReport(questionIsGuard: boolean, reason: string): LawReplayReport {
  return {
    verdict: classifyWitnessReplay(questionIsGuard, false, false, true, true),
    validInputs: false,
    guardHit: false,
    propertyHolds: true,
    adapterAgrees: true,
    strippedStillHits: false,
    reason,
  };
}

function finalizeLawReplay(
  base: BaseLawReplayEval,
  questionIsGuard: boolean,
  requireAdapterCheck: boolean,
  hasAdapterCheck: boolean,
  adapterAgrees: boolean,
): LawReplayReport {
  if (base.invalid) return base.report;
  if (requireAdapterCheck && !hasAdapterCheck) {
    return makeInvalidReplayReport(questionIsGuard, 'Missing SpecAdapter check for adapter_observed obligation.');
  }
  return {
    verdict: classifyWitnessReplay(questionIsGuard, true, base.guardHit, base.propertyHolds, adapterAgrees),
    validInputs: true,
    guardHit: base.guardHit,
    propertyHolds: base.propertyHolds,
    adapterAgrees,
    strippedStillHits: base.strippedStillHits,
  };
}

function evaluateIrBindingBase(params: {
  readonly witness: IrBindingWitness;
  readonly law: IrLaw;
  readonly plan?: LawAntecedentPlan;
  readonly questionIsGuard: boolean;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly state?: RuntimeState;
}): BaseLawReplayEval {
  const { witness, law, plan, questionIsGuard, irArea, area, program } = params;
  const state = params.state ?? witness.state;
  const validated = validateQuantifierBindings(law, witness.bindings, area, program, state);
  if (!validated.ok) return { invalid: true, report: makeInvalidReplayReport(questionIsGuard, validated.reason) };
  const evaluated = evalLawPlanOnEnv(law, plan, validated.env, irArea, area, program, state);
  if (!evaluated.ok) return { invalid: true, report: makeInvalidReplayReport(questionIsGuard, evaluated.reason) };
  return { invalid: false, guardHit: evaluated.guardHit, propertyHolds: evaluated.propertyHolds, strippedStillHits: false };
}

export interface IrBindingReplayParams {
  readonly witness: IrBindingWitness;
  readonly law: IrLaw;
  readonly plan?: LawAntecedentPlan;
  readonly obligation?: LawObligation;
  readonly requireAdapterCheck?: boolean;
  readonly state?: RuntimeState;
  readonly questionIsGuard: boolean;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
}

function finalizeLawReplaySync(
  base: BaseLawReplayEval,
  params: {
    readonly witness: IrBindingWitness | ActionTraceWitness;
    readonly obligation?: LawObligation;
    readonly questionIsGuard: boolean;
    readonly requireAdapterCheck?: boolean;
    readonly adapterCheck?: SyncAdapterAgreementCheck;
  },
): LawReplayReport {
  const hasCheck = params.adapterCheck !== undefined;
  const agrees = base.invalid || !hasCheck ? true : params.adapterCheck(params.witness, params.obligation);
  return finalizeLawReplay(base, params.questionIsGuard, params.requireAdapterCheck === true, hasCheck, agrees);
}

async function finalizeLawReplayAsync(
  base: BaseLawReplayEval,
  params: {
    readonly witness: IrBindingWitness | ActionTraceWitness;
    readonly obligation?: LawObligation;
    readonly questionIsGuard: boolean;
    readonly requireAdapterCheck?: boolean;
    readonly adapterCheck?: AdapterAgreementCheck;
  },
): Promise<LawReplayReport> {
  const hasCheck = params.adapterCheck !== undefined;
  const agrees = base.invalid || !hasCheck ? true : await params.adapterCheck(params.witness, params.obligation);
  return finalizeLawReplay(base, params.questionIsGuard, params.requireAdapterCheck === true, hasCheck, agrees);
}

/** Synchronous variant of {@link replayIrBindingWitness}. */
export function replayIrBindingWitnessSync(
  params: IrBindingReplayParams & { readonly adapterCheck?: SyncAdapterAgreementCheck },
): LawReplayReport {
  return finalizeLawReplaySync(evaluateIrBindingBase(params), params);
}

/**
 * Replays a concrete `IrBindingWitness` for a pure/guard law against Canon's runtime evaluator
 * and optional `SpecAdapter` check, returning a spec-classified {@link WitnessReplayVerdict}.
 */
export function replayIrBindingWitness(
  params: IrBindingReplayParams & { readonly adapterCheck?: AdapterAgreementCheck },
): Promise<LawReplayReport> {
  return finalizeLawReplayAsync(evaluateIrBindingBase(params), params);
}

function executeTraceSteps(
  steps: readonly VerificationTraceStep[],
  initialState: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly ok: true; readonly finalState: RuntimeState } | { readonly ok: false; readonly reason: string } {
  let state = initialState;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    const entry = area.callables.get(step.action);
    if (entry === undefined || entry.kind !== 'action' || entry.area !== area.areaName) {
      return { ok: false, reason: `Step ${i + 1}: unknown local action "${step.action}".` };
    }
    const hooks = makeStateReaderHooks(state, area);
    const argVals: CanonValue[] = [];
    for (const p of entry.params) {
      if (!Object.prototype.hasOwnProperty.call(step.args, p.name)) {
        return { ok: false, reason: `Step ${i + 1}: missing argument "${p.name}" for action "${step.action}".` };
      }
      const rawArg = step.args[p.name];
      const valid = validateRuntimeCanonValue(rawArg, p.type, area, program, hooks, state);
      if (!valid.ok) {
        return { ok: false, reason: `Step ${i + 1} (${step.action}) invalid arg "${p.name}": ${valid.message}` };
      }
      argVals.push(rawArg as CanonValue);
    }
    const witnessMap =
      step.witnesses !== undefined ? new Map<string, CanonValue>(Object.entries(step.witnesses)) : undefined;
    const res = runRuntimeAction(entry, argVals, state, area, program, witnessMap);
    if (res.status === 'disabled' || res.status === 'error') {
      return { ok: false, reason: `Step ${i + 1} (${step.action}) ${res.status}: ${'detail' in res ? res.detail : res.message}` };
    }
    state = res.nextState;
  }
  return { ok: true, finalState: state };
}

function checkAnyStepRemovable(params: {
  readonly steps: readonly VerificationTraceStep[];
  readonly initState: RuntimeState;
  readonly bindings: Readonly<Record<string, CanonValue>>;
  readonly law: IrLaw;
  readonly plan: LawAntecedentPlan | undefined;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
}): boolean {
  const { steps, initState, bindings, law, plan, irArea, area, program } = params;
  for (let i = 0; i < steps.length; i++) {
    const candidate = [...steps.slice(0, i), ...steps.slice(i + 1)];
    const stripped = executeTraceSteps(candidate, initState, area, program);
    if (!stripped.ok) continue;
    const revalidated = validateQuantifierBindings(law, bindings, area, program, stripped.finalState);
    if (!revalidated.ok) continue;
    const strippedEval = evalLawPlanOnEnv(law, plan, revalidated.env, irArea, area, program, stripped.finalState);
    if (strippedEval.ok && strippedEval.guardHit) return true;
  }
  return false;
}

function evaluateActionTraceBase(params: {
  readonly witness: ActionTraceWitness;
  readonly law: IrLaw;
  readonly plan?: LawAntecedentPlan;
  readonly questionIsGuard: boolean;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
}): BaseLawReplayEval {
  const { witness, law, plan, questionIsGuard, irArea, area, program } = params;
  const fail = (reason: string): BaseLawReplayEval => ({ invalid: true, report: makeInvalidReplayReport(questionIsGuard, reason) });

  let initState: RuntimeState;
  if (witness.initialState !== undefined) {
    initState = witness.initialState;
  } else {
    const init = createRuntimeInitialState(area, program, witness.imported);
    if ('error' in init) return fail(init.error.message);
    initState = init.state;
  }

  const executed = executeTraceSteps(witness.steps, initState, area, program);
  if (!executed.ok) return fail(executed.reason);
  const bindings = witness.bindings ?? {};
  const validated = validateQuantifierBindings(law, bindings, area, program, executed.finalState);
  if (!validated.ok) return fail(validated.reason);
  const evaluated = evalLawPlanOnEnv(law, plan, validated.env, irArea, area, program, executed.finalState);
  if (!evaluated.ok) return fail(evaluated.reason);

  const strippedStillHits =
    questionIsGuard && evaluated.guardHit && witness.steps.length > 0
      ? checkAnyStepRemovable({ steps: witness.steps, initState, bindings, law, plan, irArea, area, program })
      : false;

  return { invalid: false, guardHit: evaluated.guardHit, propertyHolds: evaluated.propertyHolds, strippedStillHits };
}

export interface ActionTraceReplayParams {
  readonly witness: ActionTraceWitness;
  readonly law: IrLaw;
  readonly plan?: LawAntecedentPlan;
  readonly obligation?: LawObligation;
  readonly requireAdapterCheck?: boolean;
  readonly questionIsGuard: boolean;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
}

/** Synchronous variant of {@link replayActionTraceWitness}. */
export function replayActionTraceWitnessSync(
  params: ActionTraceReplayParams & { readonly adapterCheck?: SyncAdapterAgreementCheck },
): LawReplayReport {
  return finalizeLawReplaySync(evaluateActionTraceBase(params), params);
}

/**
 * Replays a concrete `ActionTraceWitness` through Canon's pure state runtime and optional
 * `SpecAdapter` check, including full step-minimality verification across all removable steps.
 */
export function replayActionTraceWitness(
  params: ActionTraceReplayParams & { readonly adapterCheck?: AdapterAgreementCheck },
): Promise<LawReplayReport> {
  return finalizeLawReplayAsync(evaluateActionTraceBase(params), params);
}
