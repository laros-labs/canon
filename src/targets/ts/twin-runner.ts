import * as fc from 'fast-check';
import {
  AdapterDiagnosticError,
  HandleTable,
} from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  type ActionCallLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import {
  adapterErrorToDiagnostic,
  expectedStateProjection,
  extractAdapterError,
  hasRunnableActionKind,
  resolveAdapterCfg,
  safeSample,
} from './runner-utils.ts';

interface TwinModel {
  state: OracleStateLike;
  readonly trace: string[];
}

interface TwinSystem {
  readonly driverL: unknown;
  readonly driverR: unknown;
  readonly handlesL: HandleTable;
  readonly handlesR: HandleTable;
}

async function runQueryProbes(
  ctx: AreaRunnerContext,
  left: LoadedBoundAdapter,
  right: LoadedBoundAdapter,
  state: OracleStateLike,
  sys: TwinSystem,
  traceHint: string,
  countProbe: () => void,
): Promise<void> {
  const { oracle } = ctx;
  if (
    typeof left.adapter.query !== 'function' ||
    typeof right.adapter.query !== 'function' ||
    typeof oracle.arbQueryCall !== 'function' ||
    typeof oracle.canRunQuery !== 'function' ||
    typeof oracle.runQuery !== 'function'
  ) {
    return;
  }
  const tpl = buildFullPoolTemplateState(state);
  const qSamples = safeSample(oracle.arbQueryCall(tpl) as fc.Arbitrary<QueryCallLike>, 3, traceHint.length + 17);
  const enabledQueries = qSamples.filter((q) => oracle.canRunQuery!(state, q)).slice(0, 2);
  for (const qCall of enabledQueries) {
    let expectedOutcome: unknown;
    try {
      expectedOutcome = oracle.runQuery(state, qCall);
    } catch {
      continue;
    }
    const [outL, outR] = await Promise.all([
      left.adapter.query(sys.driverL, qCall, sys.handlesL.asQueryHandles()),
      right.adapter.query(sys.driverR, qCall, sys.handlesR.asQueryHandles()),
    ]);
    countProbe();
    if (!oracle.canonEq(outL, expectedOutcome)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin left adapter "${left.adapter.name}" query "${qCall.query}" diverged from oracle: expected ${oracle.serializeCanonJson(expectedOutcome)}, got ${oracle.serializeCanonJson(outL)}.`,
        { hint: traceHint },
      );
    }
    if (!oracle.canonEq(outR, expectedOutcome)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin right adapter "${right.adapter.name}" query "${qCall.query}" diverged from oracle: expected ${oracle.serializeCanonJson(expectedOutcome)}, got ${oracle.serializeCanonJson(outR)}.`,
        { hint: traceHint },
      );
    }
    if (!oracle.canonEq(outL, outR)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged on query "${qCall.query}": left=${oracle.serializeCanonJson(outL)}, right=${oracle.serializeCanonJson(outR)}.`,
        { hint: traceHint },
      );
    }
  }
}

/** Executes differential twin property testing between two adapters bound to the same Canon area. */
export async function runTwinAdapterTests(
  ctx: AreaRunnerContext,
  left: LoadedBoundAdapter,
  right: LoadedBoundAdapter,
): Promise<SuiteRunSummary> {
  const { config, oracle, area } = ctx;
  const leftCfg = resolveAdapterCfg(config.verification.adapters, left);
  const rightCfg = resolveAdapterCfg(config.verification.adapters, right);
  const numRuns = ctx.cliRuns ?? Math.min(
    leftCfg?.fc_runs ?? config.verification.fc_runs,
    rightCfg?.fc_runs ?? config.verification.fc_runs,
  );
  const maxSteps = Math.min(
    leftCfg?.fc_max_steps ?? config.verification.fc_max_steps,
    rightCfg?.fc_max_steps ?? config.verification.fc_max_steps,
  );
  const allowEnv = left.adapter.supportsEnvActions === true && right.adapter.supportsEnvActions === true;
  const hasActions = hasRunnableActionKind(oracle, allowEnv);

  const diagnostics = [];
  const crashes: string[] = [];
  let testsRun = 0;
  let lastAdapterError: AdapterDiagnosticError | null = null;

  try {
    const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
    await fc.assert(
      fc.asyncProperty(
        worldArb.chain((world) => {
          const tpl = buildFullPoolTemplateState(world);
          const rawCallArb = oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>;
          const callArb = hasActions
            ? rawCallArb.filter((c) => allowEnv || !(oracle.ACTION_META[c.action]?.isEnv === true))
            : null;
          const cmdArb: fc.Arbitrary<fc.AsyncCommand<TwinModel, TwinSystem, false>> = callArb === null
            ? fc.constant({
                check: () => false,
                run: async () => {},
                toString: () => 'noop',
              })
            : callArb.map((call): fc.AsyncCommand<TwinModel, TwinSystem, false> => ({
                check: (m) => oracle.canRunAction(m.state, call),
                run: async (m, sys) => {
                  try {
                    m.trace.push(oracle.serializeCanonJson(call));
                    const traceHint = `Twin trace (${left.adapter.name} vs ${right.adapter.name}): ${m.trace.join(' -> ')}`;
                    const stepL = await executeVerifiedAdapterStep({
                      oracle,
                      adapter: left.adapter,
                      driver: sys.driverL,
                      state: m.state,
                      handles: sys.handlesL,
                      call,
                      checkProjection: true,
                      traceHint,
                    });
                    const stepR = await executeVerifiedAdapterStep({
                      oracle,
                      adapter: right.adapter,
                      driver: sys.driverR,
                      state: m.state,
                      handles: sys.handlesR,
                      call,
                      checkProjection: true,
                      traceHint,
                    });
                    testsRun++;
                    if (!oracle.canonEq(stepL.outcome, stepR.outcome)) {
                      throw new AdapterDiagnosticError(
                        'E506',
                        `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in outcome on "${call.action}": left=${oracle.serializeCanonJson(stepL.outcome)}, right=${oracle.serializeCanonJson(stepR.outcome)}.`,
                        { hint: traceHint },
                      );
                    }
                    if (typeof left.adapter.project === 'function' && typeof right.adapter.project === 'function') {
                      const [projL, projR] = await Promise.all([
                        left.adapter.project(sys.driverL, sys.handlesL.asQueryHandles()),
                        right.adapter.project(sys.driverR, sys.handlesR.asQueryHandles()),
                      ]);
                      if (!oracle.canonEq(projL, projR)) {
                        throw new AdapterDiagnosticError(
                          'E506',
                          `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in projected state after "${call.action}": left=${oracle.serializeCanonJson(projL)}, right=${oracle.serializeCanonJson(projR)}.`,
                          { hint: traceHint },
                        );
                      }
                    } else if (!oracle.canonEq(expectedStateProjection(stepL), expectedStateProjection(stepR))) {
                      throw new AdapterDiagnosticError(
                        'E506',
                        `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in post-state after "${call.action}".`,
                        { hint: traceHint },
                      );
                    }
                    m.state = stepL.nextState;
                    await runQueryProbes(ctx, left, right, m.state, sys, traceHint, () => {
                      testsRun++;
                    });
                  } catch (innerErr) {
                    const innerAd = extractAdapterError(innerErr);
                    if (innerAd !== null) lastAdapterError = innerAd;
                    throw innerErr;
                  }
                },
                toString: () => `${call.action}(${oracle.serializeCanonJson(call.args)})`,
              }));
          return fc.tuple(
            fc.constant(world),
            hasActions && maxSteps > 0 ? fc.commands([cmdArb], { maxCommands: maxSteps }) : fc.constant([]),
          );
        }),
        async ([world, cmds]) => {
          testsRun++;
          const handlesL = new HandleTable();
          const handlesR = new HandleTable();
          const driverL = await left.adapter.init(world.atoms, handlesL.createInitHandles(world), world.imported);
          let driverR: unknown = undefined;
          let initRDone = false;
          try {
            handlesL.finalizeInit(world);
            driverR = await right.adapter.init(world.atoms, handlesR.createInitHandles(world), world.imported);
            initRDone = true;
            handlesR.finalizeInit(world);

            const model: TwinModel = { state: world, trace: [] };
            const sys: TwinSystem = { driverL, driverR, handlesL, handlesR };
            await fc.asyncModelRun(() => ({ model, real: sys }), cmds);
          } catch (innerErr) {
            const innerAd = extractAdapterError(innerErr);
            if (innerAd !== null) lastAdapterError = innerAd;
            throw innerErr;
          } finally {
            const teardowns: Promise<unknown>[] = [];
            if (typeof left.adapter.teardown === 'function') teardowns.push(left.adapter.teardown(driverL));
            if (initRDone && typeof right.adapter.teardown === 'function') teardowns.push(right.adapter.teardown(driverR));
            await Promise.allSettled(teardowns);
          }
        },
      ),
      { numRuns },
    );
  } catch (err) {
    const adErr = extractAdapterError(err) ?? lastAdapterError;
    if (adErr !== null) {
      diagnostics.push(adapterErrorToDiagnostic(adErr, area));
    } else {
      const causeMsg = err instanceof Error && err.cause instanceof Error ? ` [cause: ${err.cause.stack ?? err.cause.message}]` : '';
      crashes.push((err instanceof Error ? err.message : String(err)) + causeMsg);
    }
  }

  return { diagnostics, testsRun, crashes };
}
