/**
 * Shared finalization logic for stateful TypeScript adapter model runners
 * (`test-runner.ts` and `fuzz-runner.ts`): witness writing, `E506`/`W406`
 * diagnostics, and law obligation coverage merging.
 */

import { dirname } from 'node:path';
import { AdapterDiagnosticError, type HandleTable } from '../../core/adapter.ts';
import {
  resolveQueryCallForState,
  type AnySpecAdapter,
  type OracleModuleLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonicalTrace, CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import { formatWitnessReplayHint, makeQueryTraceStep } from '../../core/runtime/witness-trace.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { makeDiagnostic } from '../../core/diagnostics.ts';
import { fileForSpan } from '../../core/env.ts';
import type { FuzzRunSummary } from '../../core/fuzz-corpus.ts';
import type { IrArea } from '../../core/ir/types.ts';
import type { LawCoverageObservation } from '../../core/law-coverage.ts';
import { runLawObligations } from './law-obligations-runner.ts';
import type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';
import { buildConditionalLawW406Diagnostic, writeFailureWitnessFile } from './runner-utils.ts';

/** Executes one live `adapter.query` probe against the oracle and throws `AdapterDiagnosticError('E506')` on mismatch. */
export async function executeLiveQueryProbe(params: {
  readonly adapter: AnySpecAdapter;
  readonly oracle: OracleModuleLike;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly driver: unknown;
  readonly state: OracleStateLike;
  readonly handles: HandleTable;
  readonly qCand: QueryCallLike;
  readonly hint: string;
  readonly onPendingQuery?: (step: CanonicalTraceStep | undefined) => void;
  readonly onExecutedQuery?: (step: CanonicalTraceStep) => void;
}): Promise<boolean> {
  const { adapter, oracle, area, program, driver, state, handles, qCand, hint, onPendingQuery, onExecutedQuery } = params;
  if (typeof adapter.query !== 'function' || oracle.runQuery === undefined) return false;
  const effQuery = resolveQueryCallForState(qCand, state, area, program, oracle.canonEq);
  if (!oracle.canRunQuery?.(state, effQuery)) return false;
  const expectedQ = oracle.runQuery(state, effQuery);
  const qStep = makeQueryTraceStep(effQuery);
  onPendingQuery?.(qStep);
  const actualQ = await adapter.query(driver, effQuery, handles.asQueryHandles());
  if (!oracle.canonEq(actualQ, expectedQ)) {
    throw new AdapterDiagnosticError(
      'E506',
      `Adapter "${adapter.name}" query "${effQuery.query}" mismatch: expected ${oracle.serializeCanonJson(expectedQ)}, got ${oracle.serializeCanonJson(actualQ)}. ${hint}`,
    );
  }
  onPendingQuery?.(undefined);
  onExecutedQuery?.(qStep);
  return true;
}

/** Checks initial laws for a freshly initialized or hydrated state and throws `AdapterDiagnosticError('E506', ...)` on failure. */
export function assertInitialLaws(
  oracle: OracleModuleLike,
  world: OracleStateLike,
  mem: readonly boolean[],
  hits: Record<string, number>,
  cov: Record<string, LawCoverageObservation>,
  adapterName: string,
): void {
  const initFail = oracle.checkInitialLaws(world, mem, { hits, cov, adapter: adapterName });
  if (initFail !== null) {
    throw new AdapterDiagnosticError(
      'E506',
      `Initial law "${initFail.law}" failed${initFail.label ? ` [@${initFail.label}]` : ''}: ${oracle.serializeCanonJson(initFail.witness)}.`,
      { law: initFail.law, ...(initFail.label !== null ? { label: initFail.label } : {}) },
    );
  }
}

/** Emits diagnostic/witness output, checks conditional-law vacuity (`W406`), and runs law obligations. */
export async function finalizeAdapterModelRun(params: {
  readonly ctx: AreaRunnerContext;
  readonly bound: LoadedBoundAdapter;
  readonly irArea: IrArea;
  readonly numRuns: number;
  readonly hits: Readonly<Record<string, number>>;
  readonly cov: Readonly<Record<string, LawCoverageObservation>>;
  readonly diags: Diagnostic[];
  readonly crashes: string[];
  readonly lastDiagnostic: AdapterDiagnosticError | null;
  readonly lastFailureTrace: CanonicalTrace | null;
  readonly lastCrash: string | null;
  readonly fallbackError?: unknown;
  readonly testsRun: number;
  readonly actionsRun: number;
  readonly queriesRun?: number;
  readonly fuzzSummary?: FuzzRunSummary;
}): Promise<SuiteRunSummary> {
  const {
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
    fallbackError,
    testsRun,
    actionsRun,
    queriesRun,
    fuzzSummary,
  } = params;
  const { area, program, oracle } = ctx;
  const { adapter } = bound;

  if (lastDiagnostic !== null) {
    const lawSpan = lastDiagnostic.law !== undefined ? irArea.laws.find(l => l.name === lastDiagnostic.law)?.span : undefined;
    const diagSpan = lawSpan ?? bound.endpoint.span;
    let hint = lastDiagnostic.hint;
    if (lastFailureTrace !== null) {
      const relWitness = writeFailureWitnessFile({
        outGenDir: ctx.outGenDir ?? dirname(ctx.oraclePath),
        workspaceRoot: ctx.workspaceRoot,
        areaName: area.areaName,
        adapterName: adapter.name,
        trace: lastFailureTrace,
      });
      if (relWitness !== null) hint = formatWitnessReplayHint(hint, relWitness, area.areaName, adapter.name);
    }
    diags.push(
      makeDiagnostic(lastDiagnostic.code, fileForSpan(area, diagSpan), diagSpan, lastDiagnostic.message, {
        area: area.areaName,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  } else if (lastCrash !== null) {
    crashes.push(`Adapter "${adapter.name}" crashed: ${lastCrash}`);
  } else if (fallbackError !== undefined) {
    crashes.push(`Adapter "${adapter.name}" failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
  }

  if (diags.length === 0 && crashes.length === 0) {
    for (const condLaw of oracle.CONDITIONAL_LAWS ?? []) {
      if (condLaw.mode !== 'reachable') continue;
      if (condLaw.adapters.length > 0 && !condLaw.adapters.includes(adapter.name)) continue;
      if ((hits[condLaw.name] ?? 0) === 0) {
        const wDiag = buildConditionalLawW406Diagnostic({
          area,
          program,
          workspaceRoot: ctx.workspaceRoot,
          lawName: condLaw.name,
          runs: numRuns,
          obs: cov[condLaw.name],
          adapterName: adapter.name,
        });
        if (wDiag !== null) diags.push(wDiag);
      }
    }
  }

  const extra = { ...(queriesRun !== undefined ? { queriesRun } : {}), ...(fuzzSummary !== undefined ? { fuzzSummary } : {}) };
  const hasAdapterCondLaws = (oracle.CONDITIONAL_LAWS ?? []).some(
    cl => cl.mode !== 'pure' && (cl.adapters.length === 0 || cl.adapters.includes(adapter.name) || cl.adapters.includes(bound.specName)),
  );
  if (ctx.collectCoverage === true || hasAdapterCondLaws || (ctx.witnessCacheDir !== undefined && ctx.disableWitnessCache !== true)) {
    const obRes = await runLawObligations(ctx, {
      ...(ctx.witnessCacheDir !== undefined && ctx.disableWitnessCache !== true ? { witnessCacheDir: ctx.witnessCacheDir } : {}),
      ...(ctx.disableWitnessCache !== undefined ? { disableWitnessCache: ctx.disableWitnessCache } : {}),
      includeModel: false,
      adapters: [bound.specName],
    });
    const coveredLaws = new Set(obRes.outcomes.filter(o => o.status === 'covered').map(o => o.law));
    const mergedDiags = diags.filter(d => !(d.code === 'W406' && d.coverage?.law !== undefined && coveredLaws.has(d.coverage.law)));
    for (const d of obRes.diagnostics) {
      if (!mergedDiags.some(m => m.code === d.code && m.span.start.offset === d.span.start.offset && m.message === d.message)) {
        mergedDiags.push(d);
      }
    }
    return {
      diagnostics: mergedDiags,
      testsRun,
      crashes,
      actionsRun,
      obligationOutcomes: obRes.outcomes,
      coverageReport: obRes.report,
      ...extra,
    };
  }
  return { diagnostics: diags, testsRun, crashes, actionsRun, ...extra };
}
