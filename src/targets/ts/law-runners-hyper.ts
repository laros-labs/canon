import * as fc from 'fast-check';
import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  type ActionCallLike,
  type OracleStateLike,
  type StepResultLike,
} from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { unwrapTopImplies } from '../../core/ir/temporal.ts';
import { createEmptyObservation, flattenAndConjuncts, type LawCoverageObservation } from '../../core/law-coverage.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { UnresolvedHoleError, type CanonValue, type StateReaderHooks } from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrAction, IrArea, IrLaw, IrQuantItem } from '../../core/ir/types.ts';
import type { SemType } from '../../core/types.ts';
import { oracleToCanonValue } from './codec-marshal.ts';
import {
  collectSegmentJointVars,
  countJointSegments,
  evalLawIrExpr,
  formatLawBindingsSuffix,
  irExprUsesTemporalOrStateRefs,
  isFiniteLawVarDomain,
  isQuantSegmentSep,
  makeOracleStateHooks,
  sampleJointLawVarTuples,
  sampleLawVarValues,
} from './eval-bridge.ts';
import { runAdapterAnyLawsImpl } from './law-runners-adapter-any.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import {
  hydrateVerifiedDriver,
  safeSample,
} from './runner-utils.ts';

function pickStepTargets(
  q: Extract<IrQuantItem, { kind: 'step' }>,
  irArea: IrArea,
  oracle: AreaRunnerContext['oracle'],
  allowEnv: boolean,
): readonly IrAction[] {
  let base: readonly IrAction[];
  if (q.targets !== undefined) {
    const names = new Set(q.targets.filter(t => t.kind === 'action').map(t => t.name));
    base = irArea.actions.filter(a => names.has(a.name));
  } else if (q.actionName !== undefined) {
    base = irArea.actions.filter(a => a.name === q.actionName);
  } else {
    base = irArea.actions;
  }
  return base.filter(a => allowEnv || !(oracle.ACTION_META[a.name]?.isEnv === true));
}

function bindStepParamsAndResult(
  q: Extract<IrQuantItem, { kind: 'step' }>,
  call: ActionCallLike,
  outcomeResult: unknown,
  act: IrAction,
  area: AreaEnv,
  program: ProgramEnv,
  env: Map<string, CanonValue>,
): void {
  if (q.args !== undefined) {
    for (let i = 0; i < q.args.length; i++) {
      const a = q.args[i]!;
      const rawArg = Object.prototype.hasOwnProperty.call(call.args, a.paramName)
        ? call.args[a.paramName]
        : act.params[i] !== undefined
          ? call.args[act.params[i]!.name]
          : undefined;
      env.set(a.name, oracleToCanonValue(rawArg, a.type, area, program));
    }
  } else if (q.targets !== undefined) {
    const tgt = q.targets.find(t => t.kind === 'action' && t.name === act.name);
    if (tgt !== undefined) {
      for (const p of tgt.params) {
        env.set(p.name, oracleToCanonValue(call.args[p.paramName], p.type, area, program));
      }
    }
  }
  if (q.resultVar !== undefined) {
    const resType: SemType =
      q.resultType ?? (act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType);
    env.set(q.resultVar, oracleToCanonValue(outcomeResult, resType, area, program));
  }
}

function checkLawBodyAndHits(
  law: IrLaw,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooksPre: StateReaderHooks,
  hooksPost: StateReaderHooks | undefined,
  stateHooksByVar: ReadonlyMap<string, StateReaderHooks>,
  hits: Record<string, number>,
  cov?: Record<string, LawCoverageObservation>,
): void {
  const suffix = formatLawBindingsSuffix(env);
  const topImp = unwrapTopImplies(law.body);
  if (law.where !== undefined || topImp !== null) {
    const conjuncts = [
      ...(law.where !== undefined ? flattenAndConjuncts(law.where) : []),
      ...(topImp !== null ? flattenAndConjuncts(topImp.antecedent) : []),
    ];
    let lc = cov?.[law.name];
    if (cov !== undefined && lc === undefined) {
      lc = createEmptyObservation(conjuncts.length);
      cov[law.name] = lc;
    }
    if (lc !== undefined) lc.attempts++;
    for (let i = 0; i < conjuncts.length; i++) {
      if (lc !== undefined) lc.evals[i] = (lc.evals[i] ?? 0) + 1;
      const v = evalLawIrExpr(conjuncts[i]!, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
      if (v.kind !== 'bool' || !v.value) return;
      if (lc !== undefined) lc.hits[i] = (lc.hits[i] ?? 0) + 1;
    }
    if (lc !== undefined) lc.fullHits++;
    hits[law.name] = (hits[law.name] ?? 0) + 1;
    const targetExpr = topImp !== null ? topImp.consequent : law.body;
    const cons = evalLawIrExpr(targetExpr, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    if (cons.kind !== 'bool' || !cons.value) {
      throw new AdapterDiagnosticError('E506', `Law "${law.name}" failed on consequent${suffix}.`, { area: area.areaName, law: law.name });
    }
    return;
  }
  hits[law.name] = (hits[law.name] ?? 0) + 1;
  const res = evalLawIrExpr(law.body, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
  if (res.kind !== 'bool' || !res.value) {
    throw new AdapterDiagnosticError('E506', `Law "${law.name}" falsified${suffix}.`, { area: area.areaName, law: law.name });
  }
}

/** Evaluates a Core IR law directly using `callExternalFn` hooks (for `binds fn` & step hyperproperties). */
export async function evaluateExternalOrHyperLaw(params: {
  readonly law: IrLaw;
  readonly ctx: AreaRunnerContext;
  readonly states: readonly OracleStateLike[];
  readonly hits: Record<string, number>;
  readonly cov?: Record<string, LawCoverageObservation>;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly bound?: LoadedBoundAdapter;
  readonly numRuns: number;
  readonly seed?: number;
  readonly addTestRun: () => void;
}): Promise<void> {
  const { law, ctx, states, hits, cov, callExternalFn, bound, numRuns, addTestRun } = params;
  const { area, program, oracle } = ctx;
  const effSeed = params.seed ?? ctx.cliSeed ?? ctx.config.verification.fc_seed ?? 42;
  const irArea = getOrLowerArea(area, program);
  const needsProject = irExprUsesTemporalOrStateRefs(law.where) || irExprUsesTemporalOrStateRefs(law.body);
  const allowEnv = bound === undefined || bound.adapter.supportsEnvActions === true;

  const execDriverStep = async (
    preState: OracleStateLike,
    call: ActionCallLike,
  ): Promise<{ readonly stepRes: StepResultLike; readonly postState: OracleStateLike } | null> => {
    if (!oracle.canRunAction(preState, call)) return null;
    if (bound === undefined) {
      const stepRes = oracle.stepAction(preState, call);
      return { stepRes, postState: stepRes.nextState };
    }
    const handles = new HandleTable();
    const driver = await hydrateVerifiedDriver(bound.adapter, preState, handles);
    try {
      const stepRes = await executeVerifiedAdapterStep({
        oracle,
        adapter: bound.adapter,
        driver,
        state: preState,
        handles,
        call,
        checkProjection: needsProject && typeof bound.adapter.project === 'function',
        traceHint: `Hyperproperty law "${law.name}" on "${call.action}"`,
      });
      let postState = stepRes.nextState;
      if (needsProject && typeof bound.adapter.project === 'function') {
        const proj = await bound.adapter.project(driver, handles.asQueryHandles());
        postState = { ...stepRes.nextState, entities: proj.entities, state: proj.state };
      }
      return { stepRes, postState };
    } finally {
      await bound.adapter.teardown?.(driver).catch(() => undefined);
    }
  };

  const nonFiniteSegs = countJointSegments(law.quantifiers);
  const segRuns = nonFiniteSegs <= 1 ? numRuns : Math.max(4, Math.ceil(Math.pow(numRuns, 1 / nonFiniteSegs)));

  const recurse = async (
    qIdx: number,
    curState: OracleStateLike,
    hooksPre: StateReaderHooks,
    hooksPost: StateReaderHooks | undefined,
    stateHooksByVar: Map<string, StateReaderHooks>,
    env: Map<string, CanonValue>,
    segPlan?: {
      readonly vars: readonly { readonly qIdx: number; readonly name: string; readonly type: SemType }[];
      readonly rows: readonly (readonly CanonValue[])[];
    },
  ): Promise<void> => {
    let activePlan = segPlan;
    const isSegStart = qIdx < law.quantifiers.length && (qIdx === 0 || isQuantSegmentSep(law.quantifiers[qIdx - 1]!));
    if (isSegStart) {
      const nf = collectSegmentJointVars(law.quantifiers, qIdx);
      activePlan =
        nf.length > 0
          ? { vars: nf, rows: sampleJointLawVarTuples(nf, oracle, curState, area, program, segRuns, (effSeed + qIdx * 97) | 0) }
          : undefined;
    }
    if (qIdx >= law.quantifiers.length) {
      addTestRun();
      try {
        checkLawBodyAndHits(law, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar, hits, cov);
      } catch (err) {
        if (err instanceof UnresolvedHoleError) return;
        if (err instanceof AdapterDiagnosticError) throw err;
        throw new AdapterDiagnosticError(
          'E506',
          `Law "${law.name}" threw${formatLawBindingsSuffix(env)}: ${err instanceof Error ? err.message : String(err)}`,
          { area: area.areaName, law: law.name },
        );
      }
      return;
    }
    const q = law.quantifiers[qIdx]!;
    if (q.kind === 'step') {
      const actions = pickStepTargets(q, irArea, oracle, allowEnv);
      const tpl = buildFullPoolTemplateState(curState);
      const calls = safeSample(
        oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>,
        Math.min(numRuns, 16),
        (effSeed + qIdx + 29) | 0,
      ).filter(c => actions.some(a => a.name === c.action));
      for (const call of calls.slice(0, 6)) {
        const stepped = await execDriverStep(curState, call);
        if (stepped === null) continue;
        const act = actions.find(a => a.name === call.action)!;
        const nextEnv = new Map(env);
        bindStepParamsAndResult(q, call, (stepped.stepRes.outcome as { readonly result?: unknown }).result, act, area, program, nextEnv);
        const postHooks = makeOracleStateHooks(stepped.postState, area, program, callExternalFn);
        await recurse(qIdx + 1, curState, hooksPre, postHooks, stateHooksByVar, nextEnv, undefined);
      }
      return;
    }
    if (q.domainKind === 'state') {
      const pickedStates = states.slice(0, Math.min(states.length, Math.max(2, Math.min(6, numRuns))));
      const stepStateNames = async (ni: number, curPre: OracleStateLike, curHooks: StateReaderHooks): Promise<void> => {
        if (ni >= q.names.length) {
          await recurse(qIdx + 1, curPre, curHooks, hooksPost, stateHooksByVar, env, undefined);
          return;
        }
        const sName = q.names[ni]!;
        for (const st of pickedStates) {
          const stHooks = makeOracleStateHooks(st, area, program, callExternalFn);
          stateHooksByVar.set(sName, stHooks);
          await stepStateNames(ni + 1, ni === 0 ? st : curPre, ni === 0 ? stHooks : curHooks);
        }
      };
      await stepStateNames(0, curState, hooksPre);
      return;
    }
    if ((activePlan !== undefined && activePlan.vars.some(v => v.qIdx === qIdx)) || !isFiniteLawVarDomain(q.varType)) {
      if (activePlan !== undefined && activePlan.vars[0]?.qIdx === qIdx) {
        for (const tupleRow of activePlan.rows) {
          for (let vi = 0; vi < activePlan.vars.length; vi++) {
            env.set(activePlan.vars[vi]!.name, tupleRow[vi]!);
          }
          await recurse(qIdx + 1, curState, hooksPre, hooksPost, stateHooksByVar, env, activePlan);
        }
      } else {
        await recurse(qIdx + 1, curState, hooksPre, hooksPost, stateHooksByVar, env, activePlan);
      }
      return;
    }
    const vals = sampleLawVarValues(q.varType, oracle, curState, area, program, Math.min(numRuns, 12), (effSeed + qIdx) | 0);
    const stepVarNames = async (ni: number): Promise<void> => {
      if (ni >= q.names.length) {
        await recurse(qIdx + 1, curState, hooksPre, hooksPost, stateHooksByVar, env, activePlan);
        return;
      }
      const vNameStr = q.names[ni]!;
      for (const val of vals) {
        env.set(vNameStr, val);
        await stepVarNames(ni + 1);
      }
    };
    await stepVarNames(0);
  };

  if (law.hasStateQuantifier || states.length === 0) {
    const s0 = states[0] ?? oracle.createInitialState();
    await recurse(0, s0, makeOracleStateHooks(s0, area, program, callExternalFn), undefined, new Map(), new Map());
    return;
  }
  for (const st of states.slice(0, Math.min(states.length, numRuns))) {
    await recurse(0, st, makeOracleStateHooks(st, area, program, callExternalFn), undefined, new Map(), new Map());
  }
}

/** Runs non-step and step `[any]` laws against a bound adapter using `hydrate` / `project`. */
export function runAdapterAnyLaws(params: Parameters<typeof runAdapterAnyLawsImpl>[0]): ReturnType<typeof runAdapterAnyLawsImpl> {
  return runAdapterAnyLawsImpl(params, evaluateExternalOrHyperLaw);
}
