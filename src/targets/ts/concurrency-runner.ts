import * as fc from 'fast-check';
import {
  AdapterDiagnosticError,
  HandleTable,
  type EntityHandle,
  type StepHandles,
} from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  isSpecChooseWitnessError,
  type ActionCallLike,
  type OracleStateLike,
  type StepResultLike,
} from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { remapBranchOutcome } from './concurrency-remap.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import {
  adapterErrorToDiagnostic,
  extractAdapterError,
  hasRunnableActionKind,
  hydrateVerifiedDriver,
  resolveAdapterCfg,
  resolveEffectiveSeed,
  safeSample,
  synthesizeReachableStates,
  verifyCreatedHandlesOrder,
} from './runner-utils.ts';

interface BranchRecord {
  readonly handles: StepHandles;
  readonly observedCreated: readonly { readonly kind: string; readonly handle: EntityHandle; readonly realId: string }[];
  readonly witnesses: Record<string, unknown>;
}

interface TrialTuple {
  readonly preState: OracleStateLike;
  readonly c1: ActionCallLike;
  readonly c2: ActionCallLike;
}

function makeBranchHandles(baseHandles: HandleTable, preState: OracleStateLike): BranchRecord {
  const cursors: Record<string, number> = { ...(preState.nextEntityIds ?? {}) };
  const localSpecToReal = new Map<string, string>();
  const localRealToSpec = new Map<string, EntityHandle>();
  const observedCreated: { readonly kind: string; readonly handle: EntityHandle; readonly realId: string }[] = [];
  const witnesses: Record<string, unknown> = {};

  const handles: StepHandles = {
    toReal: (h) => localSpecToReal.get(h) ?? baseHandles.toReal(h),
    toSpec: (kind, realId) => localRealToSpec.get(`${kind}\0${realId}`) ?? baseHandles.toSpec(kind, realId),
    created: <K extends string>(kind: K, realId: string): EntityHandle<K> => {
      if (typeof realId !== 'string' || realId.length === 0) {
        throw new AdapterDiagnosticError('E509', `handles.created("${kind}", ...) requires a non-empty real ID.`);
      }
      const rk = `${kind}\0${realId}`;
      const existing = localRealToSpec.get(rk) ?? baseHandles.toSpec(kind, realId);
      if (existing !== undefined) {
        throw new AdapterDiagnosticError('E509', `Real ID "${realId}" of kind "${kind}" is already bound to "${existing}".`);
      }
      const nextIdx = cursors[kind] ?? 1;
      cursors[kind] = nextIdx + 1;
      const handle = `${kind}#${nextIdx}` as EntityHandle<K>;
      localSpecToReal.set(handle, realId);
      localRealToSpec.set(rk, handle);
      observedCreated.push({ kind, handle, realId });
      return handle;
    },
    chose: (varName, realValue) => {
      witnesses[varName] = realValue;
    },
  };

  return { handles, observedCreated, witnesses };
}

function isAbortErr(err: unknown): boolean {
  return err instanceof Error && (err.name === 'SpecExecutionAbortError' || isSpecChooseWitnessError(err));
}

function buildHandleRemap(
  observed: readonly { readonly handle: EntityHandle }[],
  createdQueue: readonly EntityHandle[],
): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < observed.length && i < createdQueue.length; i++) {
    if (observed[i]!.handle !== createdQueue[i]!) m.set(observed[i]!.handle, createdQueue[i]!);
  }
  return m;
}

async function tryLinearOrder(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
  driver: unknown,
  baseHandles: HandleTable,
  preState: OracleStateLike,
  firstCall: ActionCallLike,
  firstOut: unknown,
  firstBranch: BranchRecord,
  secondCall: ActionCallLike,
  secondOut: unknown,
  secondBranch: BranchRecord,
): Promise<boolean> {
  const { oracle } = ctx;
  let stepA: StepResultLike;
  try {
    stepA = oracle.stepAction(preState, firstCall, firstBranch.witnesses);
  } catch (err) {
    if (isAbortErr(err)) return false;
    throw err;
  }
  if (!verifyCreatedHandlesOrder(firstBranch.observedCreated, stepA.createdQueue)) return false;
  const remapA = buildHandleRemap(firstBranch.observedCreated, stepA.createdQueue);
  if (!oracle.canonEq(remapBranchOutcome(firstOut, ctx.area, firstCall.action, remapA), stepA.outcome)) return false;
  if (!oracle.canRunAction(stepA.nextState, secondCall)) return false;

  let stepB: StepResultLike;
  try {
    stepB = oracle.stepAction(stepA.nextState, secondCall, secondBranch.witnesses);
  } catch (err) {
    if (isAbortErr(err)) return false;
    throw err;
  }
  if (!verifyCreatedHandlesOrder(secondBranch.observedCreated, stepB.createdQueue)) return false;
  const remapB = buildHandleRemap(secondBranch.observedCreated, stepB.createdQueue);
  if (!oracle.canonEq(remapBranchOutcome(secondOut, ctx.area, secondCall.action, remapB), stepB.outcome)) return false;

  const table = baseHandles.clone();
  try {
    for (let i = 0; i < stepA.createdQueue.length; i++) {
      table.bind(stepA.createdQueue[i]!, firstBranch.observedCreated[i]!.realId);
    }
    for (let i = 0; i < stepB.createdQueue.length; i++) {
      table.bind(stepB.createdQueue[i]!, secondBranch.observedCreated[i]!.realId);
    }
  } catch (err) {
    if (err instanceof AdapterDiagnosticError) return false;
    throw err;
  }

  const proj = await bound.adapter.project!(driver, table.asQueryHandles());
  return oracle.canonEq(proj, { entities: stepB.nextState.entities, state: stepB.nextState.state });
}

async function runSingleConcurrentTrial(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
  trial: TrialTuple,
  scheduler?: fc.Scheduler,
): Promise<void> {
  const { preState, c1, c2 } = trial;
  const baseHandles = new HandleTable();
  const driver = await hydrateVerifiedDriver(bound.adapter, preState, baseHandles);
  try {
    const b1 = makeBranchHandles(baseHandles, preState);
    const b2 = makeBranchHandles(baseHandles, preState);
    const [out1, out2] = scheduler !== undefined
      ? await scheduler.waitFor(
          Promise.all([
            scheduler.schedule(Promise.resolve()).then(() => bound.adapter.step(driver, c1, b1.handles)),
            scheduler.schedule(Promise.resolve()).then(() => bound.adapter.step(driver, c2, b2.handles)),
          ]),
        )
      : await Promise.all([
          bound.adapter.step(driver, c1, b1.handles),
          bound.adapter.step(driver, c2, b2.handles),
        ]);

    const ok12 = await tryLinearOrder(ctx, bound, driver, baseHandles, preState, c1, out1, b1, c2, out2, b2);
    if (ok12) return;
    const ok21 = await tryLinearOrder(ctx, bound, driver, baseHandles, preState, c2, out2, b2, c1, out1, b1);
    if (ok21) return;

    throw new AdapterDiagnosticError(
      'E506',
      `Concurrent execution of (${c1.action}, ${c2.action}) on adapter "${bound.adapter.name}" is not linearizable against either sequential order.`,
      {
        hint: `Call 1: ${ctx.oracle.serializeCanonJson(c1)} -> ${ctx.oracle.serializeCanonJson(out1)}; Call 2: ${ctx.oracle.serializeCanonJson(c2)} -> ${ctx.oracle.serializeCanonJson(out2)}`,
      },
    );
  } finally {
    await bound.adapter.teardown?.(driver).catch(() => undefined);
  }
}

function isPairSequentiallyFeasible(
  oracle: AreaRunnerContext['oracle'],
  preState: OracleStateLike,
  c1: ActionCallLike,
  c2: ActionCallLike,
): boolean {
  const tryOne = (first: ActionCallLike, second: ActionCallLike): boolean => {
    try {
      const st = oracle.stepAction(preState, first);
      return oracle.canRunAction(st.nextState, second);
    } catch {
      return false;
    }
  };
  return tryOne(c1, c2) || tryOne(c2, c1);
}

function callKey(call: ActionCallLike): string {
  return JSON.stringify({ action: call.action, args: call.args ?? {} }, (_k, v) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
}

function buildTrialPairs(
  ctx: AreaRunnerContext,
  allowEnv: boolean,
  maxStates: number,
  maxSteps: number,
  trialSeed: number,
): readonly TrialTuple[] {
  const { oracle } = ctx;
  if (!hasRunnableActionKind(oracle, allowEnv)) return [];
  const preStates = synthesizeReachableStates(oracle, maxStates, maxSteps, allowEnv, trialSeed);
  const perState: TrialTuple[][] = [];
  for (let i = 0; i < preStates.length; i++) {
    const preState = preStates[i]!;
    const tpl = buildFullPoolTemplateState(preState, maxSteps);
    const rawCands = safeSample(oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>, 16, (trialSeed + 99 + i) | 0)
      .filter((c) => (allowEnv || !(oracle.ACTION_META[c.action]?.isEnv === true)) && oracle.canRunAction(preState, c));
    const cands: ActionCallLike[] = [];
    const seenCalls = new Set<string>();
    for (const c of rawCands) {
      const k = callKey(c);
      if (!seenCalls.has(k)) {
        seenCalls.add(k);
        cands.push(c);
      }
    }
    if (cands.length === 0) continue;
    cands.sort((x, y) => Object.keys(y.args ?? {}).length - Object.keys(x.args ?? {}).length);
    const seenPairs = new Set<string>();
    const bucket: TrialTuple[] = [];
    for (let a = 0; a < Math.min(cands.length, 4); a++) {
      const c1 = cands[a]!;
      const c2 = cands[(a + 1) % cands.length]!;
      for (const [lhs, rhs] of [[c1, c2], [c1, c1]] as const) {
        const pk = `${callKey(lhs)}\0${callKey(rhs)}`;
        if (!seenPairs.has(pk) && isPairSequentiallyFeasible(oracle, preState, lhs, rhs)) {
          seenPairs.add(pk);
          bucket.push({ preState, c1: lhs, c2: rhs });
        }
      }
    }
    if (bucket.length > 0) perState.push(bucket);
  }
  const trials: TrialTuple[] = [];
  for (let idx = 0; ; idx++) {
    let added = false;
    for (const bucket of perState) {
      const item = bucket[idx];
      if (item !== undefined) {
        trials.push(item);
        added = true;
      }
    }
    if (!added) break;
  }
  return trials;
}

/**
 * Verifies 2-way concurrent step linearizability (`E506`) under both `fc.scheduler()` interleavings
 * and repeated unscheduled `Promise.all` bursts. Requires `hydrate` and `project` (`E510` otherwise).
 */
export async function runConcurrencyTests(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
): Promise<SuiteRunSummary> {
  const { area, config } = ctx;
  if (typeof bound.adapter.hydrate !== 'function' || typeof bound.adapter.project !== 'function') {
    return {
      diagnostics: [
        makeDiagnostic(
          'E510',
          area.file,
          bound.endpoint.span,
          `Adapter "${bound.adapter.name}" requires both hydrate() and project() for --concurrency verification.`,
          { area: area.areaName },
        ),
      ],
      testsRun: 0,
      crashes: [],
    };
  }

  const adapterCfg = resolveAdapterCfg(config.verification.adapters, bound);
  const schedulerRuns = resolveEffectiveFcRuns({
    cliRuns: ctx.cliRuns,
    verification: config.verification,
    areaName: area.areaName,
    adapterNames: [bound.adapter.name, bound.specName],
    capDefault: 25,
  });
  const seed = resolveEffectiveSeed(ctx.cliSeed, adapterCfg?.fc_seed, config.verification.fc_seed);
  const trialSeed = (seed + 59) | 0;
  const unscheduledTrials = adapterCfg?.concurrency_trials ?? 1;
  const maxSteps = adapterCfg?.fc_max_steps ?? Math.min(config.verification.fc_max_steps, 5);
  const allowEnv = bound.adapter.supportsEnvActions === true;

  const trialPool = buildTrialPairs(ctx, allowEnv, Math.max(4, Math.min(12, schedulerRuns)), maxSteps, trialSeed);
  if (trialPool.length === 0) {
    return {
      diagnostics: [
        makeDiagnostic(
          'W406',
          area.file,
          bound.endpoint.span,
          `Concurrency verification for adapter "${bound.adapter.name}" exercised 0 trials: no sequentially feasible 2-way action pair was found.`,
          {
            area: area.areaName,
            severity: 'warning',
            hint: "Actions gated by 'requires' that disable follow-up calls cannot form a linearizable 2-way pair; use 'refuse' or conditional branches for contended states.",
          },
        ),
      ],
      testsRun: 0,
      crashes: [],
      concurrencyTrials: 0,
    };
  }

  const diagnostics: Diagnostic[] = [];
  const crashes: string[] = [];
  let testsRun = 0;
  let lastAdapterError: AdapterDiagnosticError | null = null;

  try {
    const trialArb = fc.constantFrom(...trialPool);
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), trialArb, async (sched, trial) => {
        testsRun++;
        try {
          await runSingleConcurrentTrial(ctx, bound, trial, sched);
        } catch (innerErr) {
          const ad = extractAdapterError(innerErr);
          if (ad !== null) lastAdapterError = ad;
          throw innerErr;
        }
      }),
      { numRuns: schedulerRuns, seed },
    );

    const repeatPool = trialPool.slice(0, Math.min(trialPool.length, 6));
    for (let t = 0; t < unscheduledTrials; t++) {
      for (const trial of repeatPool) {
        testsRun++;
        await runSingleConcurrentTrial(ctx, bound, trial);
      }
    }
  } catch (err) {
    const adErr = extractAdapterError(err) ?? lastAdapterError;
    if (adErr !== null) diagnostics.push(adapterErrorToDiagnostic(adErr, area));
    else crashes.push(err instanceof Error ? err.message : String(err));
  }

  return { diagnostics, testsRun, crashes, concurrencyTrials: testsRun };
}
