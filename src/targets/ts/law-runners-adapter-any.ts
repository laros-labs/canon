/**
 * Runs non-step and step `[any]` laws against a bound adapter using `hydrate` / `project`
 * (split from `law-runners-hyper.ts` to keep files ≤ 400 lines).
 */

import { AdapterDiagnosticError, HandleTable } from '../../core/adapter.ts';
import type { OracleStateLike } from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan } from '../../core/env.ts';
import type { StateReaderHooks } from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import { irExprUsesExternalBindsFn } from '../../core/runtime/examples.ts';
import { irExprUsesTemporalOrStateRefs } from './eval-bridge.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import {
  adapterErrorToDiagnostic,
  extractAdapterError,
  hydrateVerifiedDriver,
  isLawForAdapter,
  pushLawFailureDiagnostic,
  resolveAdapterCfg,
} from './runner-utils.ts';

type EvalHyperFn = (params: {
  readonly law: ReturnType<typeof getOrLowerArea>['laws'][number];
  readonly ctx: AreaRunnerContext;
  readonly states: readonly OracleStateLike[];
  readonly hits: Record<string, number>;
  readonly cov?: Record<string, LawCoverageObservation>;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly bound?: LoadedBoundAdapter;
  readonly numRuns: number;
  readonly seed: number;
  readonly addTestRun: () => void;
}) => Promise<void>;

/** Runs non-step and step `[any]` laws against a bound adapter using `hydrate` / `project`. */
export async function runAdapterAnyLawsImpl(
  params: {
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
  },
  evaluateExternalOrHyperLaw: EvalHyperFn,
): Promise<{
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
