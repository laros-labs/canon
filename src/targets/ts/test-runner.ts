import * as fc from 'fast-check';
import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  findMultiCreateAction,
  resolveActionCallForState,
  resolveQueryCallForState,
  type ActionCallLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import { buildAdaptiveCandidateBatchArb, collectAreaExampleSeeds, pickFirstEnabledCall } from './example-seeds.ts';
import { resolveEffectiveSeed } from './runner-utils.ts';

interface ModelState {
  state: OracleStateLike;
  mem: readonly boolean[];
  readonly handles: HandleTable;
  readonly trace: string[];
  stepsExecuted: number;
}

interface RealState {
  readonly driver: unknown;
}

/**
 * Stateful `fast-check` `fc.asyncModelRun` + `fc.commands` runner (`7B`) driving `SpecAdapter`
 * with optimistic `StepHandles.created`/`chose` verification, interleaved `query` probes,
 * trace shrinking on `E506`/`E509`, and `W406` vacuity detection.
 */
export async function runAdapterModelTests(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
): Promise<SuiteRunSummary> {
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
  const numRuns = cliRuns ?? adapterCfg?.fc_runs ?? config.verification.fc_runs;
  const seed = resolveEffectiveSeed(ctx.cliSeed, adapterCfg?.fc_seed, config.verification.fc_seed);
  const maxSteps = adapterCfg?.fc_max_steps ?? config.verification.fc_max_steps;
  const allowEnv = adapter.supportsEnvActions === true;

  const hits: Record<string, number> = {};
  const irArea = getOrLowerArea(area, program);
  const hasRunnableActions = irArea.actions.some(
    (a) => allowEnv || !(oracle.ACTION_META[a.name]?.isEnv ?? false),
  );

  const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
  let lastDiagnostic: AdapterDiagnosticError | null = null;
  let lastCrash: string | null = null;
  let testsRun = 0;

  try {
    if (!hasRunnableActions) {
      await fc.assert(
        fc.asyncProperty(worldArb, async (world) => {
          testsRun++;
          const handles = new HandleTable();
          let driver: unknown;
          let active = false;
          try {
            driver = await adapter.init(world.atoms, handles.createInitHandles(world), world.imported);
            active = true;
            handles.finalizeInit(world);
            const mem0 = oracle.initLawMemory(world);
            const initFail = oracle.checkInitialLaws(world, mem0, { hits, adapter: adapter.name });
            if (initFail !== null) {
              throw new AdapterDiagnosticError(
                'E506',
                `Initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
                { law: initFail.law, ...(initFail.label !== null ? { label: initFail.label } : {}) },
              );
            }
          } catch (err) {
            if (err instanceof AdapterDiagnosticError) lastDiagnostic = err;
            else lastCrash = err instanceof Error ? err.message : String(err);
            throw err;
          } finally {
            if (active && adapter.teardown !== undefined) await adapter.teardown(driver);
          }
        }),
        { numRuns, seed },
      );
    } else {
      const runnableActions = irArea.actions
        .map((a) => a.name)
        .filter((name) => allowEnv || !(oracle.ACTION_META[name]?.isEnv ?? false));
      const { prefixes: examplePrefixes } = collectAreaExampleSeeds(area, program, oracle, allowEnv);
      const executeSingleStep = async (m: ModelState, r: RealState, effCall: ActionCallLike): Promise<void> => {
        const stepText = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
        const nextTrace = [...m.trace, stepText];
        const traceHint = `Trace: ${nextTrace.join(' -> ')}`;
        const stepRes = await executeVerifiedAdapterStep({
          oracle,
          adapter,
          driver: r.driver,
          state: m.state,
          handles: m.handles,
          call: effCall,
          traceHint,
        });
        const nextMem = oracle.advanceLawMemory(m.mem, stepRes.nextState);
        const fail = oracle.checkStepLaws(m.state, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
          hits,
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

      const scenarioArb = worldArb.chain((world) => {
        const template = buildFullPoolTemplateState(world, maxSteps);
        let fallbackActionArb: fc.Arbitrary<ActionCallLike> | null = null;
        try {
          const rawAct = oracle.arbActionCall(template) as fc.Arbitrary<ActionCallLike>;
          fallbackActionArb = allowEnv
            ? rawAct
            : rawAct.filter((c) => !(oracle.ACTION_META[c.action]?.isEnv ?? false));
        } catch {
          fallbackActionArb = null;
        }
        if (fallbackActionArb === null) {
          return fc.tuple(
            fc.constant(world),
            fc.constant([] as fc.AsyncCommand<ModelState, RealState>[]),
            fc.constant(undefined as readonly ActionCallLike[] | undefined),
          );
        }
        const batchArb = buildAdaptiveCandidateBatchArb(oracle, template, runnableActions, fallbackActionArb);

        let queryOptArb: fc.Arbitrary<QueryCallLike | undefined> = fc.constant(undefined);
        if (typeof adapter.query === 'function' && oracle.arbQueryCall !== undefined) {
          try {
            const rawQ = oracle.arbQueryCall(template) as fc.Arbitrary<QueryCallLike>;
            queryOptArb = fc.option(rawQ, { nil: undefined });
          } catch {
            queryOptArb = fc.constant(undefined);
          }
        }

        const stepCmdGen: fc.Arbitrary<fc.AsyncCommand<ModelState, RealState>> = fc
          .record({ batch: batchArb, probeQuery: queryOptArb })
          .map(({ batch, probeQuery }) => {
            let chosenLabel = batch.calls[batch.offset % batch.calls.length]
              ? `${batch.calls[batch.offset % batch.calls.length]!.action}(...)`
              : 'step(...)';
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
                if (probeQuery !== undefined && typeof adapter.query === 'function' && oracle.runQuery !== undefined) {
                  const effQuery = resolveQueryCallForState(probeQuery, m.state, area, program, oracle.canonEq);
                  if (oracle.canRunQuery?.(m.state, effQuery)) {
                    const expectedQ = oracle.runQuery(m.state, effQuery);
                    const actualQ = await adapter.query(r.driver, effQuery, m.handles.asQueryHandles());
                    if (!oracle.canonEq(actualQ, expectedQ)) {
                      throw new AdapterDiagnosticError(
                        'E506',
                        `Adapter "${adapter.name}" query "${effQuery.query}" mismatch: expected ${oracle.serializeCanonJson(expectedQ)}, got ${oracle.serializeCanonJson(actualQ)}. Trace: ${m.trace.join(' -> ')}`,
                      );
                    }
                  }
                }
              },
              toString: () => chosenLabel,
            };
          });

        const prefixOptArb = examplePrefixes.length > 0
          ? fc.option(fc.constantFrom(...examplePrefixes), { freq: 2, nil: undefined })
          : fc.constant(undefined as readonly ActionCallLike[] | undefined);
        return fc.tuple(
          fc.constant(world),
          fc.commands([stepCmdGen], { maxCommands: Math.max(maxSteps * 3, 36), size: 'max' }),
          prefixOptArb,
        );
      });

      await fc.assert(
        fc.asyncProperty(scenarioArb, async ([world, cmds, prefixCalls]) => {
          testsRun++;
          const activeRef: { driver: unknown; active: boolean } = { driver: undefined, active: false };
          try {
            const prefixCmds: fc.AsyncCommand<ModelState, RealState>[] = (prefixCalls ?? []).map((rawCall) => ({
              check: (m) => oracle.canRunAction(m.state, resolveActionCallForState(rawCall, m.state, area, program, oracle.canonEq)),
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
              const initFail = oracle.checkInitialLaws(world, mem0, { hits, adapter: adapter.name });
              if (initFail !== null) {
                throw new AdapterDiagnosticError(
                  'E506',
                  `Initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
                  { law: initFail.law, ...(initFail.label !== null ? { label: initFail.label } : {}) },
                );
              }
              return { model: { state: world, mem: mem0, handles, trace: [], stepsExecuted: 0 }, real: { driver } };
            }, allCmds);
          } catch (err) {
            if (err instanceof AdapterDiagnosticError) lastDiagnostic = err;
            else lastCrash = err instanceof Error ? err.message : String(err);
            throw err;
          } finally {
            if (activeRef.active && adapter.teardown !== undefined) {
              await adapter.teardown(activeRef.driver);
            }
          }
        }),
        { numRuns, seed },
      );
    }
  } catch (err) {
    if (lastDiagnostic !== null) {
      const diagErr = lastDiagnostic as AdapterDiagnosticError;
      diags.push(
        makeDiagnostic(diagErr.code, area.file, bound.endpoint.span, diagErr.message, {
          area: area.areaName,
          ...(diagErr.hint !== undefined ? { hint: diagErr.hint } : {}),
        }),
      );
    } else if (lastCrash !== null) {
      crashes.push(`Adapter "${adapter.name}" crashed: ${lastCrash}`);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      crashes.push(`Adapter "${adapter.name}" failed: ${msg}`);
    }
  }

  if (diags.length === 0 && crashes.length === 0) {
    for (const condLaw of oracle.CONDITIONAL_LAWS ?? []) {
      if (condLaw.mode !== 'reachable') continue;
      if (condLaw.adapters.length > 0 && !condLaw.adapters.includes(adapter.name)) continue;
      if ((hits[condLaw.name] ?? 0) === 0) {
        const lawAst = area.spec.decls.find(
          (d) => d.kind === 'LawDecl' && d.name.name === condLaw.name,
        );
        diags.push(
          makeDiagnostic(
            'W406',
            area.file,
            lawAst?.span ?? area.header.span,
            `Conditional law "${condLaw.name}" had 0 antecedent hits during ${numRuns} runs on adapter "${adapter.name}" (vacuous check).`,
            { area: area.areaName, severity: 'warning' },
          ),
        );
      }
    }
  }

  return { diagnostics: diags, testsRun, crashes };
}
