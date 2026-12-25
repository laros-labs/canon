import type * as fc from 'fast-check';
import {
  buildFullPoolTemplateState,
  resolveActionCallForState,
  type ActionCallLike,
  type OracleStateLike,
} from '../../core/adapter-step.ts';
import { fileForSpan } from '../../core/env.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import type { AreaRunnerContext } from './runner-types.ts';
import { collectAreaExampleSeeds } from './example-seeds.ts';
import { buildConditionalLawW406Diagnostic, resolveEffectiveSeed, safeSample } from './runner-utils.ts';

function isHoleError(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith('Unresolved question hole ?');
}

function findLawSpan(ctx: AreaRunnerContext, lawName: string) {
  return ctx.area.spec.decls.find(d => d.kind === 'LawDecl' && d.name.name === lawName)?.span ?? ctx.area.header.span;
}

/**
 * Fuzzes `[reachable]` laws directly on the compiled TS oracle when an area has no bound
 * `SpecAdapter`, catching `E506` violations and emitting `W406` on 0-hit conditional laws.
 */
export function runUnboundReachableOracleLaws(params: {
  readonly ctx: AreaRunnerContext;
  readonly hits: Record<string, number>;
  readonly cov?: Record<string, LawCoverageObservation>;
  readonly numRuns: number;
  readonly seed?: number;
  readonly diagnostics: Diagnostic[];
  readonly crashes: string[];
  readonly addTestRun: () => void;
}): void {
  const { ctx, hits, cov, numRuns, seed, diagnostics, crashes, addTestRun } = params;
  const { area, program, config, oracle } = ctx;
  const irArea = getOrLowerArea(area, program);
  const reachableLaws = irArea.laws.filter(l => l.mode === 'reachable' && l.adapters.length === 0);
  if (reachableLaws.length === 0) return;

  const effSeed = seed ?? resolveEffectiveSeed(ctx.cliSeed, undefined, config.verification.fc_seed);
  const maxSteps = Math.max(1, config.verification.fc_max_steps);
  const worldArb = oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>;
  const sampledWorlds = safeSample(worldArb, Math.max(1, numRuns), effSeed);
  const { states: exampleStates, hydrateStates, hydrateTraces } = collectAreaExampleSeeds(area, program, oracle, true, sampledWorlds);
  const worlds = [...exampleStates, ...hydrateStates, ...sampledWorlds];
  let abortedOnError = false;

  for (const ht of hydrateTraces) {
    if (abortedOnError) break;
    addTestRun();
    let cur = ht.initialState;
    let mem = oracle.initLawMemory(cur);
    try {
      const initFail = oracle.checkInitialLaws(cur, mem, { hits, ...(cov !== undefined ? { cov } : {}) });
      if (initFail !== null) {
        const failSpan = findLawSpan(ctx, initFail.law);
        diagnostics.push(
          makeDiagnostic(
            'E506',
            fileForSpan(area, failSpan),
            failSpan,
            `Reachable initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
            { area: area.areaName },
          ),
        );
        abortedOnError = true;
        break;
      }
      const trace: string[] = [];
      for (const rawCall of ht.steps) {
        const effCall = resolveActionCallForState(rawCall, cur, area, program, oracle.canonEq);
        if (!oracle.canRunAction(cur, effCall)) break;
        const stepRes = oracle.stepAction(cur, effCall);
        trace.push(`${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`);
        const nextMem = oracle.advanceLawMemory(mem, stepRes.nextState);
        const stepFail = oracle.checkStepLaws(cur, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
          hits,
          ...(cov !== undefined ? { cov } : {}),
        });
        if (stepFail !== null) {
          const failSpan = findLawSpan(ctx, stepFail.law);
          diagnostics.push(
            makeDiagnostic(
              'E506',
              fileForSpan(area, failSpan),
              failSpan,
              `Reachable law "${stepFail.law}" failed${stepFail.label ? ` [@${stepFail.label}]` : ''}: ${oracle.serializeCanonJson(stepFail.witness)}. Trace: ${trace.join(' -> ')}`,
              { area: area.areaName },
            ),
          );
          abortedOnError = true;
          break;
        }
        cur = stepRes.nextState;
        mem = nextMem;
      }
    } catch (err) {
      if (!isHoleError(err) && !(err instanceof Error && err.name === 'SpecExecutionAbortError')) {
        crashes.push(err instanceof Error ? err.message : String(err));
        abortedOnError = true;
        break;
      }
    }
  }

  for (let wIdx = 0; wIdx < worlds.length; wIdx++) {
    const world = worlds[wIdx]!;
    addTestRun();
    let cur = world;
    let mem = oracle.initLawMemory(cur);

    try {
      const initFail = oracle.checkInitialLaws(cur, mem, { hits, ...(cov !== undefined ? { cov } : {}) });
      if (initFail !== null) {
        const failSpan = findLawSpan(ctx, initFail.law);
        diagnostics.push(
          makeDiagnostic(
            'E506',
            fileForSpan(area, failSpan),
            failSpan,
            `Reachable initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
            { area: area.areaName },
          ),
        );
        abortedOnError = true;
        break;
      }
    } catch (err) {
      if (!isHoleError(err)) {
        crashes.push(err instanceof Error ? err.message : String(err));
        abortedOnError = true;
        break;
      }
    }

    if (irArea.actions.length === 0) continue;

    const trace: string[] = [];
    for (let st = 0; st < maxSteps && !abortedOnError; st++) {
      const enabledByAction: ActionCallLike[] = [];
      try {
        if (oracle.arbActionByName !== undefined) {
          const stepHash = (Math.imul((effSeed ^ (wIdx * 2654435761)) >>> 0, 1664525) + st * 1013904223) >>> 0;
          for (const [ai, actName] of Object.keys(oracle.arbActionByName).sort(compareCodePoints).entries()) {
            if (oracle.canSampleAction?.[actName]?.(cur) === false) continue;
            const fn = oracle.arbActionByName[actName];
            if (fn === undefined) continue;
            try {
              const sCands = safeSample(fn(cur) as fc.Arbitrary<ActionCallLike>, 3, (effSeed + wIdx * 131 + st * 17 + ai) | 0);
              for (const rawCall of sCands) {
                const mapped = resolveActionCallForState(rawCall, cur, area, program, oracle.canonEq);
                if (oracle.canRunAction(cur, mapped)) {
                  enabledByAction.push(mapped);
                  break;
                }
              }
            } catch {
              // Empty entity/atom pool for this action in cur; skip cleanly.
            }
          }
          if (enabledByAction.length > 1) {
            const pickIdx = stepHash % enabledByAction.length;
            const picked = enabledByAction.splice(pickIdx, 1)[0]!;
            enabledByAction.unshift(picked);
          }
        } else {
          const sCands = safeSample(oracle.arbActionCall(cur) as fc.Arbitrary<ActionCallLike>, 12, (effSeed + wIdx * 131 + st) | 0);
          for (const rawCall of sCands) {
            const mapped = resolveActionCallForState(rawCall, cur, area, program, oracle.canonEq);
            if (oracle.canRunAction(cur, mapped)) {
              enabledByAction.push(mapped);
              break;
            }
          }
        }
      } catch {
        try {
          const tpl = buildFullPoolTemplateState(cur, maxSteps);
          const sCands = safeSample(oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>, 12, (effSeed + wIdx * 131 + st) | 0);
          for (const rawCall of sCands) {
            const mapped = resolveActionCallForState(rawCall, cur, area, program, oracle.canonEq);
            if (oracle.canRunAction(cur, mapped)) {
              enabledByAction.push(mapped);
              break;
            }
          }
        } catch {
          // No callable actions in cur
        }
      }
      const enabled = enabledByAction[0];
      if (enabled === undefined) break;
      const effCall = enabled;
      const stepLabel = `${effCall.action}(${oracle.serializeCanonJson(effCall.args)})`;
      try {
        const stepRes = oracle.stepAction(cur, effCall);
        trace.push(stepLabel);
        const nextMem = oracle.advanceLawMemory(mem, stepRes.nextState);
        try {
          const stepFail = oracle.checkStepLaws(cur, effCall, stepRes.nextState, stepRes.outcome, nextMem, {
            hits,
            ...(cov !== undefined ? { cov } : {}),
          });
          if (stepFail !== null) {
            const failSpan = findLawSpan(ctx, stepFail.law);
            diagnostics.push(
              makeDiagnostic(
                'E506',
                fileForSpan(area, failSpan),
                failSpan,
                `Reachable law "${stepFail.law}" failed${stepFail.label ? ` [@${stepFail.label}]` : ''}: ${oracle.serializeCanonJson(stepFail.witness)}. Trace: ${trace.join(' -> ')}`,
                { area: area.areaName },
              ),
            );
            abortedOnError = true;
            break;
          }
        } catch (lawErr) {
          if (!isHoleError(lawErr)) {
            crashes.push(lawErr instanceof Error ? lawErr.message : String(lawErr));
            abortedOnError = true;
            break;
          }
        }
        cur = stepRes.nextState;
        mem = nextMem;
      } catch (stepErr) {
        if (isHoleError(stepErr)) continue;
        if (stepErr instanceof Error && stepErr.name === 'SpecExecutionAbortError') continue;
        const firstLawSpan = findLawSpan(ctx, reachableLaws[0]!.name);
        diagnostics.push(
          makeDiagnostic(
            'E506',
            fileForSpan(area, firstLawSpan),
            firstLawSpan,
            `Oracle action "${effCall.action}" violated invariant/check: ${stepErr instanceof Error ? stepErr.message : String(stepErr)}. Trace: ${[...trace, stepLabel].join(' -> ')}`,
            { area: area.areaName },
          ),
        );
        abortedOnError = true;
        break;
      }
    }
    if (abortedOnError) break;
  }

  if (!abortedOnError) {
    for (const condLaw of oracle.CONDITIONAL_LAWS ?? []) {
      if (condLaw.mode !== 'reachable' || condLaw.adapters.length > 0) continue;
      if ((hits[condLaw.name] ?? 0) === 0) {
        const wDiag = buildConditionalLawW406Diagnostic({
          area,
          program,
          workspaceRoot: ctx.workspaceRoot,
          lawName: condLaw.name,
          runs: worlds.length,
          ...(cov?.[condLaw.name] !== undefined ? { obs: cov[condLaw.name] } : {}),
        });
        if (wDiag !== null) diagnostics.push(wDiag);
      }
    }
  }
}
