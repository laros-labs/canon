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
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { UnresolvedHoleError, type CanonValue, type StateReaderHooks } from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrAction, IrArea, IrLaw, IrQuantItem } from '../../core/ir/types.ts';
import { irExprUsesExternalBindsFn } from '../../core/runtime/examples.ts';
import type { SemType } from '../../core/types.ts';
import { wireToCanonValue } from './codec-marshal.ts';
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
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import {
  adapterErrorToDiagnostic,
  extractAdapterError,
  hydrateVerifiedDriver,
  isLawForAdapter,
  pushLawFailureDiagnostic,
  resolveAdapterCfg,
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
      env.set(a.name, wireToCanonValue(rawArg, a.type, {}, area, program));
    }
  } else if (q.targets !== undefined) {
    const tgt = q.targets.find(t => t.kind === 'action' && t.name === act.name);
    if (tgt !== undefined) {
      for (const p of tgt.params) {
        env.set(p.name, wireToCanonValue(call.args[p.paramName], p.type, {}, area, program));
      }
    }
  }
  if (q.resultVar !== undefined) {
    const resType: SemType =
      q.resultType ?? (act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType);
    env.set(q.resultVar, wireToCanonValue(outcomeResult, resType, {}, area, program));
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
export async function runAdapterAnyLaws(params: {
  readonly ctx: AreaRunnerContext;
  readonly bound: LoadedBoundAdapter;
  readonly states: readonly OracleStateLike[];
  readonly hits: Record<string, number>;
  readonly cov?: Record<string, LawCoverageObservation>;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly failedFns?: ReadonlySet<string>;
  readonly diagnostics: Diagnostic[];
  readonly crashes: string[];
  readonly addTestRun: () => void;
}): Promise<{
  readonly numRuns: number;
  readonly nonStepFailLaw: string | null;
  readonly nonStepAborted: boolean;
  readonly runnableNonStep: readonly string[];
  readonly runnableStep: readonly string[];
  readonly failedLaws: ReadonlySet<string>;
}> {
  const { ctx, bound, states, hits, cov, callExternalFn, failedFns, diagnostics, crashes, addTestRun } = params;
  const { area, program, oracle, config } = ctx;
  const irArea = getOrLowerArea(area, program);
  const cfg = resolveAdapterCfg(config.verification.adapters, bound);
  const numRuns = resolveEffectiveFcRuns({
    cliRuns: ctx.cliRuns,
    verification: config.verification,
    areaName: area.areaName,
    adapterNames: [bound.adapter.name, bound.specName],
  });
  const seed = ctx.cliSeed ?? cfg?.fc_seed ?? config.verification.fc_seed ?? 42;
  const matching = irArea.laws.filter(l => l.mode === 'any' && isLawForAdapter(l, bound));
  const nonStep = matching.filter(l => !l.hasStepQuantifier);
  const stepLaws = matching.filter(l => l.hasStepQuantifier);
  let nonStepFailLaw: string | null = null;
  let nonStepAborted = false;
  const runnableNonStep: string[] = [];
  const runnableStep: string[] = [];
  const failedLaws = new Set<string>();

  if (nonStep.length > 0) {
    const hasHydrate = typeof bound.adapter.hydrate === 'function';
    const hasProject = typeof bound.adapter.project === 'function';
    if (!hasHydrate || !hasProject) {
      if (nonStep.some(l => l.adapters.length > 0)) {
        for (const l of nonStep.filter(x => x.adapters.length > 0)) {
          diagnostics.push(
            makeDiagnostic(
              'E510',
              fileForSpan(area, l.span),
              l.span,
              `Law "${l.name}" targets adapter "${bound.adapter.name}", which is missing hydrate() or project().`,
              { area: area.areaName },
            ),
          );
        }
      }
    } else {
      for (const l of nonStep) runnableNonStep.push(l.name);
      try {
        const projectedStates: OracleStateLike[] = [];
        for (const st of states.slice(0, numRuns)) {
          addTestRun();
          const handles = new HandleTable();
          const driver = await hydrateVerifiedDriver(bound.adapter, st, handles);
          try {
            const proj = await bound.adapter.project!(driver, handles.asQueryHandles());
            const expected = { entities: st.entities, state: st.state };
            if (!oracle.canonEq(proj, expected)) {
              throw new AdapterDiagnosticError(
                'E506',
                `Adapter "${bound.adapter.name}" hydrate/project round-trip mismatch: expected ${oracle.serializeCanonJson(expected)}, got ${oracle.serializeCanonJson(proj)}.`,
                { area: area.areaName },
              );
            }
            projectedStates.push({ ...st, entities: proj.entities, state: proj.state });
          } finally {
            await bound.adapter.teardown?.(driver).catch(() => undefined);
          }
        }
        const anyStats = { runs: 0 };
        const fail = oracle.checkAnyLaws(projectedStates, {
          numRuns,
          seed,
          hits,
          ...(cov !== undefined ? { cov } : {}),
          adapter: bound.adapter.name,
          stats: anyStats,
        });
        for (let i = 0; i < anyStats.runs; i++) addTestRun();
        if (fail !== null) {
          nonStepFailLaw = fail.law;
          const failSpan = irArea.laws.find(l => l.name === fail.law)?.span ?? area.header.span;
          diagnostics.push(
            makeDiagnostic(
              'E506',
              fileForSpan(area, failSpan),
              failSpan,
              `Law "${fail.law}" failed on adapter "${bound.adapter.name}": ${fail.label ?? 'falsified'} (${oracle.serializeCanonJson(fail.witness)})`,
              { area: area.areaName },
            ),
          );
        }
        for (const l of nonStep.filter(
          x =>
            (x.where !== undefined && irExprUsesExternalBindsFn(x.where, irArea, program)) ||
            irExprUsesExternalBindsFn(x.body, irArea, program),
        )) {
          if (
            failedFns !== undefined &&
            failedFns.size > 0 &&
            ((l.where !== undefined && irExprUsesExternalBindsFn(l.where, irArea, program, new Set(), failedFns)) ||
              irExprUsesExternalBindsFn(l.body, irArea, program, new Set(), failedFns))
          )
            continue;
          if (callExternalFn === undefined) continue;
          try {
            await evaluateExternalOrHyperLaw({
              law: l,
              ctx,
              states: projectedStates,
              hits,
              ...(cov !== undefined ? { cov } : {}),
              callExternalFn,
              numRuns,
              seed,
              addTestRun,
            });
          } catch (err) {
            failedLaws.add(l.name);
            pushLawFailureDiagnostic(err, area, l.span, `Law "${l.name}" threw`, diagnostics);
          }
        }
      } catch (err) {
        nonStepAborted = true;
        const adErr = extractAdapterError(err);
        if (adErr !== null) diagnostics.push(adapterErrorToDiagnostic(adErr, area));
        else crashes.push(err instanceof Error ? err.message : String(err));
      }
    }
  }

  for (const law of stepLaws) {
    if (
      failedFns !== undefined &&
      failedFns.size > 0 &&
      ((law.where !== undefined && irExprUsesExternalBindsFn(law.where, irArea, program, new Set(), failedFns)) ||
        irExprUsesExternalBindsFn(law.body, irArea, program, new Set(), failedFns))
    )
      continue;
    const needsProject = irExprUsesTemporalOrStateRefs(law.where) || irExprUsesTemporalOrStateRefs(law.body);
    const hasHydrate = typeof bound.adapter.hydrate === 'function';
    const hasProject = typeof bound.adapter.project === 'function';
    if (!hasHydrate || (needsProject && !hasProject)) {
      if (law.adapters.length > 0)
        diagnostics.push(
          makeDiagnostic(
            'E510',
            fileForSpan(area, law.span),
            law.span,
            `Step law "${law.name}" targets adapter "${bound.adapter.name}", which lacks required hydrate()${needsProject ? '/project()' : ''}.`,
            { area: area.areaName },
          ),
        );
      continue;
    }
    runnableStep.push(law.name);
    try {
      await evaluateExternalOrHyperLaw({
        law,
        ctx,
        states,
        hits,
        ...(cov !== undefined ? { cov } : {}),
        callExternalFn,
        bound,
        numRuns,
        seed,
        addTestRun,
      });
    } catch (err) {
      failedLaws.add(law.name);
      pushLawFailureDiagnostic(err, area, law.span, `Step law "${law.name}" failed on adapter "${bound.adapter.name}"`, diagnostics);
    }
  }
  return { numRuns, nonStepFailLaw, nonStepAborted, runnableNonStep, runnableStep, failedLaws };
}
