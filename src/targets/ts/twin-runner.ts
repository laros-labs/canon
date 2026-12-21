import * as fc from 'fast-check';
import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  executeVerifiedAdapterStep,
  resolveActionCallForState,
  resolveQueryCallForState,
  type ActionCallLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { buildAdaptiveCandidateBatchArb, pickFirstEnabledCall } from './example-seeds.ts';
import {
  adapterErrorToDiagnostic,
  expectedStateProjection,
  extractAdapterError,
  hasRunnableActionKind,
  resolveAdapterCfg,
  resolveEffectiveSeed,
  safeSample,
} from './runner-utils.ts';

interface TwinModel {
  stateL: OracleStateLike;
  stateR: OracleStateLike;
  statesAligned: boolean;
  readonly trace: string[];
  stepsExecuted: number;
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
  model: TwinModel,
  sys: TwinSystem,
  traceHint: string,
  countProbe: () => void,
): Promise<void> {
  const { oracle, area, program } = ctx;
  if (
    typeof left.adapter.query !== 'function' ||
    typeof right.adapter.query !== 'function' ||
    typeof oracle.arbQueryCall !== 'function' ||
    typeof oracle.canRunQuery !== 'function' ||
    typeof oracle.runQuery !== 'function'
  ) {
    return;
  }
  const tpl = buildFullPoolTemplateState(model.stateL);
  const qSamples = safeSample(oracle.arbQueryCall(tpl) as fc.Arbitrary<QueryCallLike>, 3, traceHint.length + 17);
  for (const rawQ of qSamples.slice(0, 2)) {
    const qL = resolveQueryCallForState(rawQ, model.stateL, area, program, oracle.canonEq);
    const qR = model.statesAligned ? qL : resolveQueryCallForState(rawQ, model.stateR, area, program, oracle.canonEq);
    if (!oracle.canRunQuery(model.stateL, qL) || !oracle.canRunQuery(model.stateR, qR)) continue;
    let expL: unknown;
    let expR: unknown;
    try {
      expL = oracle.runQuery(model.stateL, qL);
      expR = oracle.runQuery(model.stateR, qR);
    } catch {
      continue;
    }
    const [outL, outR] = await Promise.all([
      left.adapter.query(sys.driverL, qL, sys.handlesL.asQueryHandles()),
      right.adapter.query(sys.driverR, qR, sys.handlesR.asQueryHandles()),
    ]);
    countProbe();
    if (!oracle.canonEq(outL, expL)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin left adapter "${left.adapter.name}" query "${qL.query}" diverged from oracle: expected ${oracle.serializeCanonJson(expL)}, got ${oracle.serializeCanonJson(outL)}.`,
        { hint: traceHint },
      );
    }
    if (!oracle.canonEq(outR, expR)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin right adapter "${right.adapter.name}" query "${qR.query}" diverged from oracle: expected ${oracle.serializeCanonJson(expR)}, got ${oracle.serializeCanonJson(outR)}.`,
        { hint: traceHint },
      );
    }
    if (model.statesAligned && oracle.canonEq(qL, qR) && !oracle.canonEq(outL, outR)) {
      throw new AdapterDiagnosticError(
        'E506',
        `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged on query "${qL.query}": left=${oracle.serializeCanonJson(outL)}, right=${oracle.serializeCanonJson(outR)}.`,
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
  const { config, oracle, area, program } = ctx;
  const leftCfg = resolveAdapterCfg(config.verification.adapters, left);
  const rightCfg = resolveAdapterCfg(config.verification.adapters, right);
  const leftRuns = resolveEffectiveFcRuns({
    cliRuns: ctx.cliRuns,
    verification: config.verification,
    areaName: area.areaName,
    adapterNames: [left.adapter.name, left.specName],
  });
  const rightRuns = resolveEffectiveFcRuns({
    cliRuns: ctx.cliRuns,
    verification: config.verification,
    areaName: area.areaName,
    adapterNames: [right.adapter.name, right.specName],
  });
  const numRuns = Math.min(leftRuns, rightRuns);
  const seed = resolveEffectiveSeed(ctx.cliSeed, leftCfg?.fc_seed ?? rightCfg?.fc_seed, config.verification.fc_seed);
  const maxSteps = Math.min(
    leftCfg?.fc_max_steps ?? config.verification.fc_max_steps,
    rightCfg?.fc_max_steps ?? config.verification.fc_max_steps,
  );
  const allowEnv = left.adapter.supportsEnvActions === true && right.adapter.supportsEnvActions === true;
  const hasActions = hasRunnableActionKind(oracle, allowEnv);
  const runnableActions = Object.entries(oracle.ACTION_META)
    .filter(([, meta]) => allowEnv || !meta.isEnv)
    .map(([name]) => name)
    .sort(compareCodePoints);

  const diagnostics = [];
  const crashes: string[] = [];
  let testsRun = 0;
  let lastAdapterError: AdapterDiagnosticError | null = null;

  try {
    const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
    await fc.assert(
      fc.asyncProperty(
        worldArb.chain(world => {
          const tpl = buildFullPoolTemplateState(world, maxSteps);
          let callArb: fc.Arbitrary<ActionCallLike> | null = null;
          if (hasActions) {
            try {
              const rawCallArb = oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>;
              callArb = rawCallArb.filter(c => allowEnv || !(oracle.ACTION_META[c.action]?.isEnv === true));
            } catch {
              callArb = null;
            }
          }
          const batchArb = callArb !== null ? buildAdaptiveCandidateBatchArb(oracle, tpl, runnableActions, callArb) : null;
          const cmdArb: fc.Arbitrary<fc.AsyncCommand<TwinModel, TwinSystem, false>> =
            batchArb === null
              ? fc.constant({ check: () => false, run: async () => {}, toString: () => 'noop' })
              : batchArb.map((batch): fc.AsyncCommand<TwinModel, TwinSystem, false> => {
                  let chosenLabel = 'twinStep(...)';
                  return {
                    check: m => {
                      if (m.stepsExecuted >= maxSteps) return false;
                      const callL = pickFirstEnabledCall(batch.calls, batch.offset, m.stateL, area, program, oracle);
                      if (callL === null) return false;
                      if (m.statesAligned) return true;
                      const callR = resolveActionCallForState(callL, m.stateR, area, program, oracle.canonEq);
                      return oracle.canonEq(callL, callR) && oracle.canRunAction(m.stateR, callR);
                    },
                    run: async (m, sys) => {
                      try {
                        const effCall = pickFirstEnabledCall(batch.calls, batch.offset, m.stateL, area, program, oracle);
                        if (effCall === null) return;
                        chosenLabel = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
                        m.stepsExecuted++;
                        m.trace.push(oracle.serializeCanonJson(effCall));
                        const traceHint = `Twin trace (${left.adapter.name} vs ${right.adapter.name}): ${m.trace.join(' -> ')}`;
                        const stepL = await executeVerifiedAdapterStep({
                          oracle,
                          adapter: left.adapter,
                          driver: sys.driverL,
                          state: m.stateL,
                          handles: sys.handlesL,
                          call: effCall,
                          checkProjection: true,
                          traceHint,
                        });
                        const stepR = await executeVerifiedAdapterStep({
                          oracle,
                          adapter: right.adapter,
                          driver: sys.driverR,
                          state: m.stateR,
                          handles: sys.handlesR,
                          call: effCall,
                          checkProjection: true,
                          traceHint,
                        });
                        testsRun++;
                        const sameWitnesses = oracle.canonEq(stepL.witnesses ?? {}, stepR.witnesses ?? {});
                        if (m.statesAligned && sameWitnesses) {
                          if (!oracle.canonEq(stepL.outcome, stepR.outcome)) {
                            throw new AdapterDiagnosticError(
                              'E506',
                              `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in outcome on "${effCall.action}": left=${oracle.serializeCanonJson(stepL.outcome)}, right=${oracle.serializeCanonJson(stepR.outcome)}.`,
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
                                `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in projected state after "${effCall.action}": left=${oracle.serializeCanonJson(projL)}, right=${oracle.serializeCanonJson(projR)}.`,
                                { hint: traceHint },
                              );
                            }
                          } else if (!oracle.canonEq(expectedStateProjection(stepL), expectedStateProjection(stepR))) {
                            throw new AdapterDiagnosticError(
                              'E506',
                              `Twin adapters "${left.adapter.name}" and "${right.adapter.name}" diverged in post-state after "${effCall.action}".`,
                              { hint: traceHint },
                            );
                          }
                        }
                        m.stateL = stepL.nextState;
                        m.stateR = stepR.nextState;
                        m.statesAligned =
                          oracle.canonEq(m.stateL.entities, m.stateR.entities) && oracle.canonEq(m.stateL.state, m.stateR.state);
                        await runQueryProbes(ctx, left, right, m, sys, traceHint, () => {
                          testsRun++;
                        });
                      } catch (innerErr) {
                        const innerAd = extractAdapterError(innerErr);
                        if (innerAd !== null) lastAdapterError = innerAd;
                        throw innerErr;
                      }
                    },
                    toString: () => chosenLabel,
                  };
                });
          return fc.tuple(
            fc.constant(world),
            hasActions && maxSteps > 0 ? fc.commands([cmdArb], { maxCommands: Math.max(maxSteps * 2, 24), size: 'max' }) : fc.constant([]),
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

            const model: TwinModel = { stateL: world, stateR: world, statesAligned: true, trace: [], stepsExecuted: 0 };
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
      { numRuns, seed },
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
