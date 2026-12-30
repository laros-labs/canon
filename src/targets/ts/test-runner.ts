import * as fc from 'fast-check';
import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  findMultiCreateAction,
  resolveActionCallForState,
  type ActionCallLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import { createQueryCoverageTracker } from '../../core/query-schedule.ts';
import type { CanonicalTrace, CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import { buildFailureCanonicalTrace, makeActionTraceStep, serializeOracleValueForTrace } from '../../core/runtime/witness-trace.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { runCoverageGuidedAdapterTests } from './fuzz-runner.ts';
import { assertInitialLaws, executeLiveQueryProbe, finalizeAdapterModelRun } from './model-finalize.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import {
  buildAdaptiveCandidateBatchArb,
  collectAreaExampleSeeds,
  pickCoverageFirstQueryCall,
  pickFirstEnabledCall,
  type ExampleQueryReplay,
} from './example-seeds.ts';
import { createAdapterProgressReporter } from './progress.ts';
import { resolveEffectiveSeed } from './runner-utils.ts';

interface ModelState {
  state: OracleStateLike;
  mem: readonly boolean[];
  readonly handles: HandleTable;
  readonly trace: string[];
  readonly steps: CanonicalTraceStep[];
  pendingStep?: CanonicalTraceStep;
  stepsExecuted: number;
  queriesExecuted: number;
}

interface RealState {
  readonly driver: unknown;
}

/**
 * Stateful `fast-check` `fc.asyncModelRun` + `fc.commands` runner (`7B`) driving `SpecAdapter`
 * with optimistic `StepHandles.created`/`chose` verification, interleaved `query` probes,
 * trace shrinking on `E506`/`E509`, and `W406` vacuity detection.
 */
export async function runAdapterModelTests(ctx: AreaRunnerContext, bound: LoadedBoundAdapter): Promise<SuiteRunSummary> {
  const { area, program, config, oracle, cliRuns } = ctx;
  const { adapter, specName } = bound;
  const diags: Diagnostic[] = [];
  const crashes: string[] = [];

  const multi = findMultiCreateAction(area, program);
  if (multi !== null && typeof adapter.project !== 'function') {
    diags.push(
      makeDiagnostic(
        'E510',
        area.file,
        bound.endpoint.span,
        `Bound adapter "${adapter.name}" is missing "project" required by multi-create action "${multi.actionName}" (${multi.entityName}).`,
        { area: area.areaName },
      ),
    );
    return { diagnostics: diags, testsRun: 0, crashes };
  }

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
  const progress = createAdapterProgressReporter({
    enabled: ctx.progress === true,
    areaName: area.areaName,
    adapterName: adapter.name,
    totalRuns: numRuns,
  });

  const hits: Record<string, number> = {};
  const cov: Record<string, LawCoverageObservation> = {};
  const irArea = getOrLowerArea(area, program);
  const hasRunnableActions = irArea.actions.some(a => allowEnv || !(oracle.ACTION_META[a.name]?.isEnv ?? false));
  if (ctx.coverageGuided === true && hasRunnableActions) {
    return runCoverageGuidedAdapterTests(ctx, bound);
  }

  const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
  const hasLiveQueries =
    irArea.queries.length > 0 && typeof adapter.query === 'function' && oracle.arbQueryCall !== undefined && oracle.runQuery !== undefined;
  let lastDiagnostic: AdapterDiagnosticError | null = null;
  let lastFailureTrace: CanonicalTrace | null = null;
  let lastCrash: string | null = null;
  let testsRun = 0;
  let actionsRun = 0;
  let queriesRun = 0;
  const queryTracker = createQueryCoverageTracker(irArea.queries.map(q => q.name));
  let queryCursor = 0;
  let shrinking = false;
  const pickNextQuery = (state: OracleStateLike, fallback?: QueryCallLike): QueryCallLike | undefined => {
    if (shrinking) return fallback;
    const picked = pickCoverageFirstQueryCall({
      tracker: queryTracker,
      cursor: queryCursor,
      state,
      area,
      program,
      oracle,
      seed,
      fallback,
    });
    queryCursor = picked.nextCursor;
    return picked.call;
  };

  const runLiveQueryProbe = async (
    driver: unknown,
    state: OracleStateLike,
    handles: HandleTable,
    qCand: QueryCallLike,
    hint: string,
    setPendingQuery?: (step: CanonicalTraceStep | undefined) => void,
  ): Promise<boolean> => {
    const executed = await executeLiveQueryProbe({
      adapter,
      oracle,
      area,
      program,
      driver,
      state,
      handles,
      qCand,
      hint,
      onPendingQuery: setPendingQuery,
      onExecutedQuery: () => {
        queriesRun++;
      },
    });
    if (executed && !shrinking) queryTracker.markProbed(qCand.query);
    return executed;
  };

  const recordRunFailure = (err: unknown, world: OracleStateLike, model?: ModelState): void => {
    if (err instanceof AdapterDiagnosticError) {
      lastDiagnostic = err;
      const steps = model !== undefined ? [...model.steps, ...(model.pendingStep !== undefined ? [model.pendingStep] : [])] : [];
      lastFailureTrace = buildFailureCanonicalTrace({ areaName: area.areaName, world, oracle, steps });
    } else lastCrash = err instanceof Error ? err.message : String(err);
  };

  const runExampleQueryReplays = async (
    replays: readonly ExampleQueryReplay[],
    execStep?: (m: ModelState, r: RealState, effCall: ActionCallLike) => Promise<void>,
  ): Promise<void> => {
    if (!hasLiveQueries || replays.length === 0) return;
    for (const qr of replays) {
      if (qr.hasCustomSetup && adapter.hydrate === undefined) continue;
      let initState: OracleStateLike;
      if (qr.hasCustomSetup) {
        if (qr.initialState === undefined) continue;
        initState = qr.initialState;
      } else {
        try {
          initState = oracle.createInitialState();
        } catch {
          continue;
        }
      }
      testsRun++;
      const runIdx = testsRun;
      progress.onRunStart();
      const handles = new HandleTable();
      let driver: unknown;
      let active = false;
      let model: ModelState | undefined;
      try {
        if (qr.hasCustomSetup) {
          driver = await adapter.hydrate!(initState, handles.createInitHandles(initState));
          active = true;
          handles.finalizeHydrate(initState);
        } else {
          driver = await adapter.init(initState.atoms, handles.createInitHandles(initState), initState.imported);
          active = true;
          handles.finalizeInit(initState);
        }
        const mem0 = oracle.initLawMemory(initState);
        assertInitialLaws(oracle, initState, mem0, hits, cov, adapter.name);
        model = { state: initState, mem: mem0, handles, trace: [], steps: [], stepsExecuted: 0, queriesExecuted: 0 };
        for (const st of qr.steps) {
          if (st.kind === 'action') {
            if (execStep === undefined) break;
            const effCall = resolveActionCallForState(st.call, model.state, area, program, oracle.canonEq);
            if (!oracle.canRunAction(model.state, effCall)) break;
            model.stepsExecuted++;
            await execStep(model, { driver }, effCall);
          } else {
            model.queriesExecuted++;
            await runLiveQueryProbe(
              driver,
              model.state,
              model.handles,
              st.call,
              `Example "${qr.exampleName}"${model.trace.length > 0 ? ` (${model.trace.join(' -> ')})` : ''}`,
              s => {
                model!.pendingStep = s;
              },
            );
          }
        }
        progress.onRunOk(runIdx);
      } catch (err) {
        progress.onRunFail(runIdx);
        recordRunFailure(err, initState, model);
        throw err;
      } finally {
        if (active && adapter.teardown !== undefined) await adapter.teardown(driver);
      }
    }
  };

  let fallbackError: unknown;
  try {
    if (!hasRunnableActions) {
      const exampleSeeds = collectAreaExampleSeeds(area, program, oracle, allowEnv);
      await runExampleQueryReplays(exampleSeeds.queryReplays);
      const readOnlyArb: fc.Arbitrary<readonly [OracleStateLike, readonly QueryCallLike[]]> = hasLiveQueries
        ? worldArb.chain(w => {
            try {
              const qArb = oracle.arbQueryCall!(buildFullPoolTemplateState(w, maxSteps)) as fc.Arbitrary<QueryCallLike>;
              return fc.tuple(fc.constant(w), fc.array(qArb, { minLength: 1, maxLength: Math.max(1, Math.min(maxSteps, 6)) }));
            } catch {
              return fc.tuple(fc.constant(w), fc.constant([] as readonly QueryCallLike[]));
            }
          })
        : worldArb.map(w => [w, [] as readonly QueryCallLike[]] as const);
      await fc.assert(
        fc.asyncProperty(readOnlyArb, async ([world, qCalls]) => {
          testsRun++;
          const runIdx = testsRun;
          progress.onRunStart();
          const handles = new HandleTable();
          let driver: unknown;
          let active = false;
          let pendingQueryStep: CanonicalTraceStep | undefined;
          try {
            driver = await adapter.init(world.atoms, handles.createInitHandles(world), world.imported);
            active = true;
            handles.finalizeInit(world);
            const mem0 = oracle.initLawMemory(world);
            const initFail = oracle.checkInitialLaws(world, mem0, { hits, cov, adapter: adapter.name });
            if (initFail !== null) {
              throw new AdapterDiagnosticError(
                'E506',
                `Initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
                { law: initFail.law, ...(initFail.label !== null ? { label: initFail.label } : {}) },
              );
            }
            for (const qCand of qCalls) {
              const chosen = pickNextQuery(world, qCand);
              if (chosen === undefined) continue;
              await runLiveQueryProbe(driver, world, handles, chosen, 'Read-only query probe', s => {
                pendingQueryStep = s;
              });
            }
            if (hasLiveQueries && queryTracker.uncoveredCount > 0) {
              const tried = new Set<string>();
              const maxSweep = queryTracker.uncoveredCount;
              for (let i = 0; i < maxSweep && queryTracker.uncoveredCount > 0; i++) {
                const chosen = pickNextQuery(world);
                if (chosen === undefined || tried.has(chosen.query)) break;
                tried.add(chosen.query);
                await runLiveQueryProbe(driver, world, handles, chosen, 'Read-only query coverage sweep', s => {
                  pendingQueryStep = s;
                });
              }
            }
            progress.onRunOk(runIdx);
          } catch (err) {
            shrinking = true;
            progress.onRunFail(runIdx);
            if (err instanceof AdapterDiagnosticError) {
              lastDiagnostic = err;
              lastFailureTrace = buildFailureCanonicalTrace({
                areaName: area.areaName,
                world,
                oracle,
                steps: pendingQueryStep !== undefined ? [pendingQueryStep] : [],
              });
            } else lastCrash = err instanceof Error ? err.message : String(err);
            throw err;
          } finally {
            if (active && adapter.teardown !== undefined) await adapter.teardown(driver);
          }
        }),
        { numRuns, seed },
      );
    } else {
      const runnableActions = irArea.actions
        .map(a => a.name)
        .filter(name => allowEnv || !(oracle.ACTION_META[name]?.isEnv ?? false))
        .sort(compareCodePoints);
      const {
        prefixes: examplePrefixes,
        hydrateStates,
        hydrateTraces,
        queryReplays,
      } = collectAreaExampleSeeds(area, program, oracle, allowEnv);
      const executeSingleStep = async (m: ModelState, r: RealState, effCall: ActionCallLike): Promise<void> => {
        const stepText = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
        const nextTrace = [...m.trace, stepText];
        const traceHint = `Trace: ${nextTrace.join(' -> ')}`;
        m.pendingStep = makeActionTraceStep(effCall);
        actionsRun++;
        const stepRes = await executeVerifiedAdapterStep({
          oracle,
          adapter,
          driver: r.driver,
          state: m.state,
          handles: m.handles,
          call: effCall,
          traceHint,
        });
        m.pendingStep = undefined;
        m.steps.push(makeActionTraceStep(effCall, stepRes.witnesses));
        const nextMem = oracle.advanceLawMemory(m.mem, stepRes.nextState);
        const fail = oracle.checkStepLaws(m.state, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
          hits,
          cov,
          adapter: adapter.name,
        });
        if (fail !== null) {
          throw new AdapterDiagnosticError(
            'E506',
            `Law "${fail.law}" violated${fail.label ? ` [@${fail.label}]` : ''}: ${oracle.serializeCanonJson(fail.witness)}. ${traceHint}`,
            { law: fail.law, ...(fail.label !== null ? { label: fail.label } : {}) },
          );
        }
        m.state = stepRes.nextState;
        m.mem = nextMem;
        m.trace.push(stepText);
      };

      await runExampleQueryReplays(queryReplays, executeSingleStep);

      const scenarioArb = worldArb.chain(world => {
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
        if (batchArb === null) {
          return fc.tuple(
            fc.constant(world),
            fc.constant([] as fc.AsyncCommand<ModelState, RealState>[]),
            fc.constant(undefined as readonly ActionCallLike[] | undefined),
          );
        }

        let rawQueryArb: fc.Arbitrary<QueryCallLike> | null = null;
        if (hasLiveQueries) {
          try {
            rawQueryArb = oracle.arbQueryCall!(template) as fc.Arbitrary<QueryCallLike>;
          } catch {
            rawQueryArb = null;
          }
        }
        const queryOptArb: fc.Arbitrary<QueryCallLike | undefined> =
          rawQueryArb !== null ? fc.option(rawQueryArb, { nil: undefined }) : fc.constant(undefined);

        const stepCmdGen: fc.Arbitrary<fc.AsyncCommand<ModelState, RealState>> = fc
          .record({ batch: batchArb, probeQuery: queryOptArb })
          .map(({ batch, probeQuery }) => {
            let chosenLabel = batch.calls[batch.offset % batch.calls.length]
              ? `${batch.calls[batch.offset % batch.calls.length]!.action}(...)`
              : 'step(...)';
            let pinnedQuery: QueryCallLike | undefined;
            let hasPinnedQuery = false;
            return {
              check: (m: Readonly<ModelState>): boolean => {
                if (m.stepsExecuted >= maxSteps) return false;
                return pickFirstEnabledCall(batch.calls, batch.offset, m.state, area, program, oracle) !== null;
              },
              run: async (m: ModelState, r: RealState): Promise<void> => {
                const effCall = pickFirstEnabledCall(batch.calls, batch.offset, m.state, area, program, oracle);
                if (effCall === null) return;
                chosenLabel = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
                m.stepsExecuted++;
                await executeSingleStep(m, r, effCall);
                const chosenQuery = hasPinnedQuery
                  ? pinnedQuery
                  : hasLiveQueries && (probeQuery !== undefined || queryTracker.uncoveredCount > 0)
                    ? pickNextQuery(m.state, probeQuery)
                    : undefined;
                if (!hasPinnedQuery) {
                  pinnedQuery = chosenQuery;
                  hasPinnedQuery = true;
                }
                if (chosenQuery !== undefined) {
                  await runLiveQueryProbe(r.driver, m.state, m.handles, chosenQuery, `Trace: ${m.trace.join(' -> ')}`, s => {
                    m.pendingStep = s;
                  });
                }
              },
              toString: () => chosenLabel,
            };
          });

        const cmdArbs: fc.Arbitrary<fc.AsyncCommand<ModelState, RealState>>[] = [stepCmdGen];
        if (rawQueryArb !== null) {
          const queryCmdGen: fc.Arbitrary<fc.AsyncCommand<ModelState, RealState>> = rawQueryArb.map(qCand => {
            let pinnedQuery: QueryCallLike | undefined;
            let hasPinnedQuery = false;
            return {
              check: (m: Readonly<ModelState>): boolean => m.queriesExecuted < Math.max(2, maxSteps),
              run: async (m: ModelState, r: RealState): Promise<void> => {
                m.queriesExecuted++;
                const chosenQuery = hasPinnedQuery ? pinnedQuery : pickNextQuery(m.state, qCand);
                if (!hasPinnedQuery) {
                  pinnedQuery = chosenQuery;
                  hasPinnedQuery = true;
                }
                if (chosenQuery === undefined) return;
                await runLiveQueryProbe(r.driver, m.state, m.handles, chosenQuery, `Trace: ${m.trace.join(' -> ') || '(init)'}`, s => {
                  m.pendingStep = s;
                });
              },
              toString: () => `query:${qCand.query}`,
            };
          });
          cmdArbs.push(queryCmdGen);
        }

        const prefixOptArb =
          examplePrefixes.length > 0
            ? fc.option(fc.constantFrom(...examplePrefixes), { freq: 2, nil: undefined })
            : fc.constant(undefined as readonly ActionCallLike[] | undefined);
        return fc.tuple(fc.constant(world), fc.commands(cmdArbs, { maxCommands: Math.max(maxSteps * 3, 36), size: 'max' }), prefixOptArb);
      });

      await fc.assert(
        fc.asyncProperty(scenarioArb, async ([world, cmds, prefixCalls]) => {
          testsRun++;
          const runIdx = testsRun;
          progress.onRunStart();
          const activeRef: { driver: unknown; active: boolean; model?: ModelState } = { driver: undefined, active: false };
          try {
            const prefixCmds: fc.AsyncCommand<ModelState, RealState>[] = (prefixCalls ?? []).map(rawCall => ({
              check: m => oracle.canRunAction(m.state, resolveActionCallForState(rawCall, m.state, area, program, oracle.canonEq)),
              run: async (m, r) => {
                const effCall = resolveActionCallForState(rawCall, m.state, area, program, oracle.canonEq);
                await executeSingleStep(m, r, effCall);
              },
              toString: () => `${rawCall.action}(${oracle.serializeCanonJson(rawCall.args)})`,
            }));
            const allCmds = prefixCmds.length > 0 ? [...prefixCmds, ...cmds] : cmds;
            await fc.asyncModelRun(async () => {
              const handles = new HandleTable();
              const driver = await adapter.init(world.atoms, handles.createInitHandles(world), world.imported);
              activeRef.driver = driver;
              activeRef.active = true;
              handles.finalizeInit(world);
              const mem0 = oracle.initLawMemory(world);
              const initFail = oracle.checkInitialLaws(world, mem0, { hits, cov, adapter: adapter.name });
              if (initFail !== null) {
                throw new AdapterDiagnosticError(
                  'E506',
                  `Initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
                  { law: initFail.law, ...(initFail.label !== null ? { label: initFail.label } : {}) },
                );
              }
              const model: ModelState = { state: world, mem: mem0, handles, trace: [], steps: [], stepsExecuted: 0, queriesExecuted: 0 };
              activeRef.model = model;
              if (hasLiveQueries && queryTracker.uncoveredCount > 0) {
                const tried = new Set<string>();
                const maxSweep = queryTracker.uncoveredCount;
                for (let i = 0; i < maxSweep && queryTracker.uncoveredCount > 0; i++) {
                  const chosen = pickNextQuery(world);
                  if (chosen === undefined || tried.has(chosen.query)) break;
                  tried.add(chosen.query);
                  await runLiveQueryProbe(driver, world, handles, chosen, 'Query coverage sweep', s => {
                    model.pendingStep = s;
                  });
                }
              }
              return { model, real: { driver } };
            }, allCmds);
            progress.onRunOk(runIdx);
          } catch (err) {
            shrinking = true;
            progress.onRunFail(runIdx);
            if (err instanceof AdapterDiagnosticError) {
              lastDiagnostic = err;
              const m = activeRef.model;
              const pending =
                m?.pendingStep !== undefined
                  ? {
                      ...m.pendingStep,
                      ...(err.witness !== undefined && m.pendingStep.witnesses === undefined
                        ? { witnesses: serializeOracleValueForTrace(err.witness) as Readonly<Record<string, unknown>> }
                        : {}),
                    }
                  : undefined;
              const steps = m !== undefined ? [...m.steps, ...(pending !== undefined ? [pending] : [])] : [];
              lastFailureTrace = buildFailureCanonicalTrace({ areaName: area.areaName, world, oracle, steps });
            } else lastCrash = err instanceof Error ? err.message : String(err);
            throw err;
          } finally {
            if (activeRef.active && adapter.teardown !== undefined) {
              await adapter.teardown(activeRef.driver);
            }
          }
        }),
        { numRuns, seed },
      );

      if (adapter.hydrate !== undefined && (hydrateTraces.length > 0 || hydrateStates.length > 0)) {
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
          const runIdx = testsRun;
          progress.onRunStart();
          const handles = new HandleTable();
          let driver: unknown;
          let active = false;
          let model: ModelState | undefined;
          try {
            driver = await adapter.hydrate(hr.initialState, handles.createInitHandles(hr.initialState));
            active = true;
            handles.finalizeHydrate(hr.initialState);
            const mem0 = oracle.initLawMemory(hr.initialState);
            assertInitialLaws(oracle, hr.initialState, mem0, hits, cov, adapter.name);
            model = { state: hr.initialState, mem: mem0, handles, trace: [], steps: [], stepsExecuted: 0, queriesExecuted: 0 };
            for (const rawCall of hr.steps) {
              const effCall = resolveActionCallForState(rawCall, model.state, area, program, oracle.canonEq);
              if (!oracle.canRunAction(model.state, effCall)) break;
              model.stepsExecuted++;
              await executeSingleStep(model, { driver }, effCall);
            }
            progress.onRunOk(runIdx);
          } catch (err) {
            shrinking = true;
            progress.onRunFail(runIdx);
            recordRunFailure(err, hr.initialState, model);
            throw err;
          } finally {
            if (active && adapter.teardown !== undefined) await adapter.teardown(driver);
          }
        }
      }
    }
  } catch (err) {
    fallbackError = err;
  }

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
    ...(fallbackError !== undefined ? { fallbackError } : {}),
    testsRun,
    actionsRun,
    queriesRun,
  });
}
