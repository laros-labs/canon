/**
 * Coverage-guided stateful adapter trace fuzzer for the TypeScript target.
 *
 * Uses incremental V8 `Profiler.takePreciseCoverage` block-interval deltas to
 * retain trace prefixes that discover new production branches, interleaves live
 * `adapter.query` probes, schedules fresh/extend/mutate traces deterministically,
 * and shrinks failing traces via Core `shrinkFailingStepSequence`.
 */

import * as fc from 'fast-check';
import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  resolveActionCallForState,
  type ActionCallLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import type { V8CoveragePayload } from '../../core/coverage-summary.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import {
  createSeededRng,
  FuzzCorpus,
  FuzzEdgeCoverageTracker,
  shrinkFailingStepSequence,
  type FuzzRunSummary,
} from '../../core/fuzz-corpus.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import { createQueryCoverageTracker } from '../../core/query-schedule.ts';
import type { CanonicalTrace, CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import { buildFailureCanonicalTrace, makeActionTraceStep, serializeOracleValueForTrace } from '../../core/runtime/witness-trace.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { buildAdaptiveCandidateBatchArb, collectAreaExampleSeeds, pickCoverageFirstQueryCall, pickFirstEnabledCall } from './example-seeds.ts';
import { assertInitialLaws, executeLiveQueryProbe, finalizeAdapterModelRun } from './model-finalize.ts';
import { collectOwnedCodePaths } from './owned-files.ts';
import { createAdapterProgressReporter } from './progress.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import { resolveEffectiveSeed } from './runner-utils.ts';
import { startIncrementalV8Coverage } from './v8-coverage.ts';

const TS_JS_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;

interface FuzzAttemptOutcome {
  readonly executedCalls: readonly ActionCallLike[];
  readonly attemptedCalls: readonly ActionCallLike[];
  readonly traceSteps: readonly CanonicalTraceStep[];
  readonly error?: unknown;
  readonly diagnostic?: AdapterDiagnosticError;
  readonly failureTrace?: CanonicalTrace;
  readonly crash?: string;
}

/** Runs coverage-guided stateful fuzzing for one bound TS adapter. */
export async function runCoverageGuidedAdapterTests(ctx: AreaRunnerContext, bound: LoadedBoundAdapter): Promise<SuiteRunSummary> {
  const { area, program, config, oracle, cliRuns } = ctx;
  const { adapter, specName } = bound;
  const diags: Diagnostic[] = [];
  const crashes: string[] = [];

  const adapterCfg = config.verification.adapters[adapter.name] ?? config.verification.adapters[specName];
  const numRuns = resolveEffectiveFcRuns({
    cliRuns,
    verification: config.verification,
    areaName: area.areaName,
    adapterNames: [adapter.name, specName],
  });
  const seed = resolveEffectiveSeed(ctx.cliSeed, adapterCfg?.fc_seed, config.verification.fc_seed);
  const maxSteps = adapterCfg?.fc_max_steps ?? config.verification.fc_max_steps;
  const allowEnv = adapter.supportsEnvActions === true;
  const corpusMax = ctx.fuzzCorpusMax ?? config.verification.fuzz_corpus_max ?? 64;
  const rng = createSeededRng(seed);
  const corpus = new FuzzCorpus<OracleStateLike, ActionCallLike>(corpusMax);
  const probedStates = new Set<string>();
  const maxMidTraceProbesPerRun = 2;
  const maxTotalMidTraceProbes = Math.max(16, Math.min(48, numRuns));
  let totalMidTraceProbes = 0;
  const targetFiles = new Set(
    collectOwnedCodePaths(ctx.workspaceRoot, program, config, new Set([area.areaName])).filter(p => TS_JS_EXT_RE.test(p)),
  );
  const tracker = new FuzzEdgeCoverageTracker({ workspaceRoot: ctx.workspaceRoot, config, targetFiles });

  const ownSession =
    ctx.takeV8CoverageDelta === undefined ? await startIncrementalV8Coverage({ accumulate: false, clearSourceMaps: false }) : null;
  const takeDelta: (() => Promise<V8CoveragePayload | null>) | null =
    ctx.takeV8CoverageDelta ?? (ownSession !== null ? () => ownSession.takeDelta() : null);
  const v8FeedbackActive = takeDelta !== null;

  const progress = createAdapterProgressReporter({
    enabled: ctx.progress === true,
    areaName: area.areaName,
    adapterName: adapter.name,
    totalRuns: numRuns,
  });

  const hits: Record<string, number> = {};
  const cov: Record<string, LawCoverageObservation> = {};
  const irArea = getOrLowerArea(area, program);
  const runnableActions = irArea.actions
    .map(a => a.name)
    .filter(name => allowEnv || !(oracle.ACTION_META[name]?.isEnv ?? false))
    .sort(compareCodePoints);
  const hasLiveQueries =
    irArea.queries.length > 0 && typeof adapter.query === 'function' && oracle.arbQueryCall !== undefined && oracle.runQuery !== undefined;
  const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
  // Sample a full pool upfront so fast-check advances runId/size/bias instead of pinning at runId=0 (xsmall).
  const worldPool = fc.sample(worldArb, { numRuns: Math.max(8, numRuns), seed: rng.nextSeed() });
  const { prefixes: examplePrefixes, hydrateStates, hydrateTraces, queryReplays } = collectAreaExampleSeeds(area, program, oracle, allowEnv);

  let testsRun = 0;
  let actionsRun = 0;
  let queriesRun = 0;
  let lastDiagnostic: AdapterDiagnosticError | null = null;
  let lastFailureTrace: CanonicalTrace | null = null;
  let lastCrash: string | null = null;

  const buildQueryArbForWorld = (world: OracleStateLike): fc.Arbitrary<QueryCallLike> | null => {
    if (!hasLiveQueries || oracle.arbQueryCall === undefined) return null;
    try {
      return oracle.arbQueryCall(buildFullPoolTemplateState(world, maxSteps)) as fc.Arbitrary<QueryCallLike>;
    } catch {
      return null;
    }
  };

  const stateKeyOf = (st: OracleStateLike): string => oracle.serializeCanonJson({ e: st.entities, s: st.state });

  const executeAttempt = async (
    world: OracleStateLike,
    prefix: readonly ActionCallLike[],
    extendRandom: boolean,
    recordMetrics = true,
    stepLimit = maxSteps,
    onNovelStateStep?: (callsSoFar: readonly ActionCallLike[]) => Promise<void>,
  ): Promise<FuzzAttemptOutcome & { readonly probedOnLastStep: boolean; readonly probedAnyNovelState: boolean }> => {
    const handles = new HandleTable();
    let driver: unknown;
    let active = false;
    const executedCalls: ActionCallLike[] = [];
    const attemptedCalls: ActionCallLike[] = [];
    const traceSteps: CanonicalTraceStep[] = [];
    const traceLabels: string[] = [];
    let pendingStep: CanonicalTraceStep | undefined;
    let state = world;
    let mem = oracle.initLawMemory(world);
    let probedOnLastStep = false;
    let probedAnyNovelState = false;
    let runMidTraceProbes = 0;
    const localHits = recordMetrics ? hits : {};
    const localCov = recordMetrics ? cov : {};
    let attemptQueries = 0;
    const rawQueryArb = buildQueryArbForWorld(world);
    const queryPool = rawQueryArb !== null ? fc.sample(rawQueryArb, { numRuns: Math.max(4, maxSteps), seed: rng.nextSeed() }) : [];
    const queryTracker = createQueryCoverageTracker(irArea.queries.map(q => q.name));
    let qCursor = 0;
    let querySeedCursor = rng.nextSeed();
    const hasLiveQueries =
      irArea.queries.length > 0 && typeof adapter.query === 'function' && oracle.arbQueryCall !== undefined && oracle.runQuery !== undefined;
    const maybeProbeQuery = async (hint: string, force: boolean): Promise<void> => {
      if (!hasLiveQueries && queryPool.length === 0) return;
      if (!force && rng.nextFloat() >= 0.35) return;
      const fallback = queryPool.length > 0 ? queryPool[qCursor++ % queryPool.length] : undefined;
      const picked = hasLiveQueries
        ? pickCoverageFirstQueryCall({
            tracker: queryTracker,
            cursor: querySeedCursor,
            state,
            area,
            program,
            oracle,
            seed,
            fallback,
          })
        : { call: fallback, nextCursor: querySeedCursor };
      querySeedCursor = picked.nextCursor;
      const qCand = picked.call;
      if (qCand === undefined) return;
      const ran = await executeLiveQueryProbe({
        adapter,
        oracle,
        area,
        program,
        driver,
        state,
        handles,
        qCand,
        hint,
        onPendingQuery: s => {
          pendingStep = s;
        },
        onExecutedQuery: s => {
          traceSteps.push(s);
          attemptQueries++;
          if (recordMetrics) queriesRun++;
        },
      });
      if (ran) queryTracker.markProbed(qCand.query);
    };

    try {
      driver = await adapter.init(world.atoms, handles.createInitHandles(world), world.imported);
      active = true;
      handles.finalizeInit(world);
      assertInitialLaws(oracle, world, mem, localHits, localCov, adapter.name);
      if (hasLiveQueries && recordMetrics && queryReplays.length > 0) {
        for (const qr of queryReplays) {
          if (qr.hasCustomSetup || qr.steps.some(st => st.kind !== 'query')) continue;
          for (const st of qr.steps) {
            if (st.kind !== 'query') continue;
            const ran = await executeLiveQueryProbe({
              adapter, oracle, area, program, driver, state: world, handles, qCand: st.call,
              hint: `Example "${qr.exampleName}"`,
              onPendingQuery: s => { pendingStep = s; },
              onExecutedQuery: s => { traceSteps.push(s); attemptQueries++; queriesRun++; },
            });
            if (ran) queryTracker.markProbed(st.call.query);
          }
        }
      }

      const runCall = async (effCall: ActionCallLike): Promise<void> => {
        const stepText = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
        const traceHint = `Trace: ${[...traceLabels, stepText].join(' -> ')}`;
        pendingStep = makeActionTraceStep(effCall);
        attemptedCalls.push(effCall);
        if (recordMetrics) actionsRun++;
        const stepRes = await executeVerifiedAdapterStep({ oracle, adapter, driver, state, handles, call: effCall, traceHint });
        pendingStep = undefined;
        executedCalls.push(effCall);
        traceSteps.push(makeActionTraceStep(effCall, stepRes.witnesses));
        const nextMem = oracle.advanceLawMemory(mem, stepRes.nextState);
        const fail = oracle.checkStepLaws(state, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
          hits: localHits,
          cov: localCov,
          adapter: adapter.name,
        });
        if (fail !== null) {
          throw new AdapterDiagnosticError(
            'E506',
            `Law "${fail.law}" violated${fail.label ? ` [@${fail.label}]` : ''}: ${oracle.serializeCanonJson(fail.witness)}. ${traceHint}`,
            { law: fail.law, ...(fail.label !== null ? { label: fail.label } : {}) },
          );
        }
        state = stepRes.nextState;
        mem = nextMem;
        traceLabels.push(stepText);
        if (recordMetrics) {
          await maybeProbeQuery(`Trace: ${traceLabels.join(' -> ')}`, false);
        }
      };

      for (const rawCall of prefix) {
        if (executedCalls.length >= stepLimit) break;
        const effCall = resolveActionCallForState(rawCall, state, area, program, oracle.canonEq);
        if (!oracle.canRunAction(state, effCall)) continue;
        await runCall(effCall);
      }

      if (extendRandom && executedCalls.length < stepLimit) {
        const template = buildFullPoolTemplateState(world, maxSteps);
        let fallbackActionArb: fc.Arbitrary<ActionCallLike> | null = null;
        try {
          const rawAct = oracle.arbActionCall(template) as fc.Arbitrary<ActionCallLike>;
          fallbackActionArb = allowEnv ? rawAct : rawAct.filter(c => !(oracle.ACTION_META[c.action]?.isEnv ?? false));
        } catch {
          fallbackActionArb = null;
        }
        const batchArb =
          fallbackActionArb !== null ? buildAdaptiveCandidateBatchArb(oracle, template, runnableActions, fallbackActionArb) : null;
        if (batchArb !== null) {
          const remaining = stepLimit - executedCalls.length;
          // Advance fast-check's runId/size distribution across the full trace budget.
          const batchPool = fc.sample(batchArb, { numRuns: remaining, seed: rng.nextSeed() });
          for (const batch of batchPool) {
            const effCall = pickFirstEnabledCall(batch.calls, batch.offset, state, area, program, oracle);
            if (effCall === null) continue;
            await runCall(effCall);
            probedOnLastStep = false;
            if (
              onNovelStateStep !== undefined &&
              runMidTraceProbes < maxMidTraceProbesPerRun &&
              totalMidTraceProbes < maxTotalMidTraceProbes
            ) {
              const sk = stateKeyOf(state);
              if (!probedStates.has(sk)) {
                probedStates.add(sk);
                probedOnLastStep = true;
                probedAnyNovelState = true;
                runMidTraceProbes++;
                totalMidTraceProbes++;
                await onNovelStateStep(executedCalls);
              }
            }
          }
        }
      }

      if (recordMetrics && attemptQueries === 0 && queryPool.length > 0) {
        await maybeProbeQuery(`Trace: ${traceLabels.join(' -> ') || '(init)'}`, true);
      }
      return { executedCalls, attemptedCalls, traceSteps, probedOnLastStep, probedAnyNovelState };
    } catch (err) {
      if (err instanceof AdapterDiagnosticError) {
        const pending =
          pendingStep !== undefined
            ? {
                ...pendingStep,
                ...(err.witness !== undefined && pendingStep.witnesses === undefined
                  ? { witnesses: serializeOracleValueForTrace(err.witness) as Readonly<Record<string, unknown>> }
                  : {}),
              }
            : undefined;
        const steps = [...traceSteps, ...(pending !== undefined ? [pending] : [])];
        return {
          executedCalls,
          attemptedCalls,
          traceSteps: steps,
          error: err,
          diagnostic: err,
          failureTrace: buildFailureCanonicalTrace({ areaName: area.areaName, world, oracle, steps }),
          probedOnLastStep,
          probedAnyNovelState,
        };
      }
      return {
        executedCalls,
        attemptedCalls,
        traceSteps,
        error: err,
        crash: err instanceof Error ? err.message : String(err),
        probedOnLastStep,
        probedAnyNovelState,
      };
    } finally {
      if (active && adapter.teardown !== undefined) {
        await adapter.teardown(driver);
      }
    }
  };

  try {
    // Discard warm-up coverage (module loading / oracle setup) before trace #1.
    if (takeDelta !== null) await takeDelta();

    // Honestly evaluate each example prefix against sampled worlds before admitting to corpus.
    if (examplePrefixes.length > 0 && worldPool.length > 0) {
      const probeEvery = examplePrefixes.length > 8 ? 4 : 1;
      for (let pi = 0; pi < examplePrefixes.length; pi++) {
        const pfx = examplePrefixes[pi]!;
        if (pfx.length === 0) continue;
        const maxWorldTries = Math.min(3, worldPool.length);
        let chosenWorld: OracleStateLike | undefined;
        let chosenRes: Awaited<ReturnType<typeof executeAttempt>> | undefined;
        for (let wi = 0; wi < maxWorldTries; wi++) {
          const candidateWorld = worldPool[rng.nextInt(worldPool.length)]!;
          const res = await executeAttempt(candidateWorld, pfx, false, false);
          if (res.diagnostic !== undefined) {
            lastDiagnostic = res.diagnostic;
            lastFailureTrace = res.failureTrace ?? null;
            break;
          }
          if (res.crash !== undefined) {
            lastCrash = res.crash;
            break;
          }
          if (res.executedCalls.length > 0) {
            chosenWorld = candidateWorld;
            chosenRes = res;
            break;
          }
        }
        if (lastDiagnostic !== null || lastCrash !== null) break;
        if (chosenWorld === undefined || chosenRes === undefined) continue;
        const shouldProbe = pi % probeEvery === 0 || pi === examplePrefixes.length - 1;
        if (takeDelta !== null && shouldProbe) {
          const delta = await takeDelta();
          const edgeRes = tracker.recordPayload(delta);
          corpus.recordTrace(chosenWorld, chosenRes.executedCalls, Math.max(1, edgeRes.newSegments));
        } else {
          corpus.recordTrace(chosenWorld, chosenRes.executedCalls, 1);
        }
      }
    }

    for (let runIdx = 1; runIdx <= numRuns && lastDiagnostic === null && lastCrash === null; runIdx++) {
      const strategy = corpus.nextStrategy(rng);
      let world: OracleStateLike | undefined;
      let prefix: readonly ActionCallLike[] = [];
      let stepLimit = maxSteps;
      if (strategy === 'fuzz_fresh_walk') {
        world = worldPool.length > 0 ? worldPool[rng.nextInt(worldPool.length)] : undefined;
        if (examplePrefixes.length > 0 && rng.nextFloat() < 0.5) {
          prefix = examplePrefixes[rng.nextInt(examplePrefixes.length)]!;
          stepLimit = maxSteps;
        } else {
          stepLimit = Math.min(maxSteps, 2 + rng.nextInt(Math.max(1, maxSteps - 1)));
        }
      } else if (strategy === 'fuzz_extend_corpus') {
        const entry = corpus.pickEntry(rng);
        world = entry.world;
        const reserve = Math.max(2, Math.floor(maxSteps / 3));
        prefix = entry.steps.length >= maxSteps ? entry.steps.slice(0, Math.max(1, maxSteps - reserve)) : entry.steps;
      } else {
        const entry = corpus.pickEntry(rng);
        world = entry.world;
        prefix = corpus.buildMutatedPrefix(entry, rng);
      }
      if (world === undefined) continue;

      testsRun++;
      progress.onRunStart();
      probedStates.add(stateKeyOf(world));
      const onNovelStateStep =
        takeDelta !== null
          ? async (callsSoFar: readonly ActionCallLike[]): Promise<void> => {
              const stepDelta = await takeDelta();
              const edgeRes = tracker.recordPayload(stepDelta);
              if (edgeRes.newSegments > 0) {
                corpus.recordTrace(world!, [...callsSoFar], edgeRes.newSegments);
              }
            }
          : undefined;
      const attempt = await executeAttempt(world, prefix, true, true, stepLimit, onNovelStateStep);
      if (attempt.diagnostic !== undefined || attempt.crash !== undefined) {
        if (takeDelta !== null) {
          const delta = await takeDelta();
          const edgeRes = tracker.recordPayload(delta);
          corpus.recordTrace(world, attempt.attemptedCalls, edgeRes.newSegments);
        }
        progress.onRunFail(runIdx);
        if (attempt.diagnostic !== undefined) {
          const shrunk =
            attempt.attemptedCalls.length > 1
              ? await shrinkFailingStepSequence(
                  attempt.attemptedCalls,
                  async candidate => {
                    const r = await executeAttempt(world, candidate, false, false);
                    return r.diagnostic !== undefined ? r : null;
                  },
                  24,
                )
              : null;
          const finalOutcome = shrunk?.outcome ?? attempt;
          lastDiagnostic = finalOutcome.diagnostic ?? attempt.diagnostic;
          lastFailureTrace = finalOutcome.failureTrace ?? attempt.failureTrace ?? null;
        } else {
          lastCrash = attempt.crash ?? 'Unknown fuzz crash';
        }
        break;
      }
      progress.onRunOk(runIdx);
      if (takeDelta !== null && !attempt.probedOnLastStep && !attempt.probedAnyNovelState) {
        const endDelta = await takeDelta();
        const edgeRes = tracker.recordPayload(endDelta);
        if (edgeRes.newSegments > 0) {
          corpus.recordTrace(world, attempt.executedCalls, edgeRes.newSegments);
        }
      }
    }

    if (
      lastDiagnostic === null &&
      lastCrash === null &&
      adapter.hydrate !== undefined &&
      (hydrateTraces.length > 0 || hydrateStates.length > 0)
    ) {
      const seenHyd = new Set<string>();
      const hydRuns: { readonly initialState: OracleStateLike; readonly steps: readonly ActionCallLike[] }[] = [];
      for (const ht of hydrateTraces) {
        seenHyd.add(oracle.serializeCanonJson(ht.initialState));
        hydRuns.push(ht);
      }
      for (const hs of hydrateStates) {
        const hk = oracle.serializeCanonJson(hs);
        if (!seenHyd.has(hk)) {
          seenHyd.add(hk);
          hydRuns.push({ initialState: hs, steps: [] });
        }
      }
      for (const hr of hydRuns) {
        testsRun++;
        progress.onRunStart();
        const handles = new HandleTable();
        let driver: unknown;
        let active = false;
        const hydSteps: CanonicalTraceStep[] = [];
        let hydPending: CanonicalTraceStep | undefined;
        try {
          driver = await adapter.hydrate(hr.initialState, handles.createInitHandles(hr.initialState));
          active = true;
          handles.finalizeHydrate(hr.initialState);
          const mem0 = oracle.initLawMemory(hr.initialState);
          assertInitialLaws(oracle, hr.initialState, mem0, hits, cov, adapter.name);
          let curState = hr.initialState;
          let curMem = mem0;
          const traceLabels: string[] = [];
          for (const rawCall of hr.steps) {
            const effCall = resolveActionCallForState(rawCall, curState, area, program, oracle.canonEq);
            if (!oracle.canRunAction(curState, effCall)) break;
            const stepText = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
            hydPending = makeActionTraceStep(effCall);
            actionsRun++;
            const stepRes = await executeVerifiedAdapterStep({
              oracle,
              adapter,
              driver,
              state: curState,
              handles,
              call: effCall,
              traceHint: `Trace: ${[...traceLabels, stepText].join(' -> ')}`,
            });
            hydPending = undefined;
            hydSteps.push(makeActionTraceStep(effCall, stepRes.witnesses));
            const nextMem = oracle.advanceLawMemory(curMem, stepRes.nextState);
            const fail = oracle.checkStepLaws(curState, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
              hits,
              cov,
              adapter: adapter.name,
            });
            if (fail !== null) {
              throw new AdapterDiagnosticError(
                'E506',
                `Law "${fail.law}" violated${fail.label ? ` [@${fail.label}]` : ''}: ${oracle.serializeCanonJson(fail.witness)}.`,
                { law: fail.law, ...(fail.label !== null ? { label: fail.label } : {}) },
              );
            }
            curState = stepRes.nextState;
            curMem = nextMem;
            traceLabels.push(stepText);
          }
          progress.onRunOk(testsRun);
        } catch (err) {
          progress.onRunFail(testsRun);
          if (err instanceof AdapterDiagnosticError) {
            lastDiagnostic = err;
            const steps = [...hydSteps, ...(hydPending !== undefined ? [hydPending] : [])];
            lastFailureTrace = buildFailureCanonicalTrace({ areaName: area.areaName, world: hr.initialState, oracle, steps });
          } else {
            lastCrash = err instanceof Error ? err.message : String(err);
          }
          break;
        } finally {
          if (active && adapter.teardown !== undefined) await adapter.teardown(driver);
        }
      }
    }
  } finally {
    if (ownSession !== null) await ownSession.stop();
  }

  const fuzzSummary: FuzzRunSummary = {
    area: area.areaName,
    adapter: adapter.name,
    runs: testsRun,
    corpusSize: corpus.size,
    edgesDiscovered: tracker.totalDiscoveredSegments(),
    guidedRuns: corpus.guidedRuns,
    v8FeedbackActive,
  };

  return finalizeAdapterModelRun({
    ctx,
    bound,
    irArea,
    numRuns,
    hits,
    cov,
    diags,
    crashes,
    lastDiagnostic,
    lastFailureTrace,
    lastCrash,
    testsRun,
    actionsRun,
    queriesRun,
    fuzzSummary,
  });
}
