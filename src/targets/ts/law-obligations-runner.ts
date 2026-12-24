/**
 * Law obligation runner: witness cache replay/persistence, delta-debugging shrinking,
 * guard-step minimality verification, adapter cross-checking, and CoverageReport construction.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrLaw } from '../../core/ir/types.ts';
import { buildCoverageReport, extractAreaLawObligations, type CoverageReport, type ObligationOutcome } from '../../core/law-obligations.ts';
import { shrinkTracePreservingPredicate, type CoverageWitnessFile } from '../../core/runtime/coverage-witness.ts';
import { buildFailureCanonicalTrace } from '../../core/runtime/witness-trace.ts';
import {
  checkAdapterCapabilityForObligation,
  isUnsupportedEvalError,
  isUnsupportedTemporalLaw,
  lawUsesExternal,
  replayCachedObligationWitness,
  replayTraceOnAdapter,
  verifyAdapterHydrateProject,
  verifyAndShrinkCoverageTrace,
  writeCached,
} from './law-obligations-helpers.ts';
import { loadBoundExternalFns } from './law-runners.ts';
import { replayOracleTraceForLaw, searchPureOrAnyLawWitness, searchReachableLawWitness } from './law-search.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import { resolveEffectiveSeed, synthesizeReachableStates } from './runner-utils.ts';

export { verifyAndShrinkCoverageTrace };

export interface RunLawObligationsOptions {
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly runs?: number;
  readonly seed?: number;
  readonly maxBfsDepth?: number;
  readonly maxBfsNodes?: number;
  readonly allowConstructedFallback?: boolean;
  readonly includeModel?: boolean;
  readonly adapters?: readonly string[];
}

export interface RunLawObligationsResult {
  readonly outcomes: readonly ObligationOutcome[];
  readonly report: CoverageReport;
  readonly diagnostics: readonly Diagnostic[];
  readonly cacheStats: { readonly hits: number; readonly misses: number; readonly staleInvalidated: number; readonly written: number };
}

/**
 * Runs all conditional-law coverage obligations for `ctx.area`, replaying fresh cached
 * witnesses first against the CURRENT contract, shrinking stateful traces with guard-step
 * minimality checks, keeping `model_only` and `adapter_observed` separate, and emitting
 * honest 5-status outcomes.
 */
export async function runLawObligations(ctx: AreaRunnerContext, opts: RunLawObligationsOptions = {}): Promise<RunLawObligationsResult> {
  const { area, program, config, oracle, workspaceRoot } = ctx;
  const irArea = getOrLowerArea(area, program);
  const runs = opts.runs ?? resolveEffectiveFcRuns({ cliRuns: ctx.cliRuns, verification: config.verification, areaName: area.areaName });
  const seed = opts.seed ?? resolveEffectiveSeed(ctx.cliSeed, undefined, config.verification.fc_seed);
  const maxDepth = opts.maxBfsDepth ?? Math.max(4, Math.min(config.verification.fc_max_steps, 8));
  const maxNodes = opts.maxBfsNodes ?? 200;
  const cacheDir = opts.disableWitnessCache === true ? undefined : (opts.witnessCacheDir ?? ctx.witnessCacheDir);
  const adapterMap = new Map<string, LoadedBoundAdapter>();
  for (const b of ctx.boundAdapters) {
    adapterMap.set(b.specName, b);
    adapterMap.set(b.adapter.name, b);
  }
  const specFile = fileForSpan(area, area.header.span);
  let sourceText: string | undefined;
  try {
    sourceText = readFileSync(join(workspaceRoot, specFile), 'utf8');
  } catch {
    sourceText = undefined;
  }

  const obligations = extractAreaLawObligations(area, program, {
    adapters: opts.adapters ?? ctx.boundAdapters.map(b => b.adapter.name),
    ...(sourceText !== undefined ? { sourceText } : {}),
    ...(opts.includeModel !== undefined ? { includeModel: opts.includeModel } : {}),
  });

  const diagnostics: Diagnostic[] = [];
  const { callExternalFn, failedFns } = await loadBoundExternalFns(ctx, diagnostics);
  const outcomes: ObligationOutcome[] = [];
  const stats = { hits: 0, misses: 0, staleInvalidated: 0, written: 0 };

  const emitE506 = (irLaw: IrLaw, msg: string): void => {
    diagnostics.push(makeDiagnostic('E506', fileForSpan(area, irLaw.span), irLaw.span, msg, { area: area.areaName }));
  };
  const anyStates = (() => {
    const sampled = synthesizeReachableStates(oracle, Math.max(4, Math.min(runs, 16)), maxDepth, true, seed);
    return sampled.length > 0 ? sampled : [oracle.createInitialState()];
  })();

  const saveW = (w: CoverageWitnessFile): string | undefined => {
    if (cacheDir === undefined) return undefined;
    const p = writeCached(cacheDir, workspaceRoot, w);
    if (p !== undefined) stats.written++;
    return p;
  };

  for (const ob of obligations) {
    const irLaw = irArea.laws.find(l => l.name === ob.law);
    if (irLaw === undefined) continue;
    const base = {
      obligationId: ob.id,
      area: ob.area,
      law: ob.law,
      mode: ob.mode,
      context: ob.context,
      ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
      guardFingerprint: ob.guardFingerprint,
      seed,
      bounds: { runs, maxSteps: maxDepth },
    };

    if (isUnsupportedTemporalLaw(irLaw, ob.mode)) {
      outcomes.push({
        ...base,
        status: 'unsupported',
        guardHits: 0,
        attempts: 0,
        message: 'Unsupported temporal or state/step-quantified law.',
      });
      continue;
    }
    if (
      lawUsesExternal(irLaw, irArea, program) &&
      (callExternalFn === undefined || (failedFns.size > 0 && lawUsesExternal(irLaw, irArea, program, failedFns)))
    ) {
      outcomes.push({ ...base, status: 'unsupported', guardHits: 0, attempts: 0, message: 'External binds fn is unavailable.' });
      continue;
    }

    const bound = ob.adapter !== undefined ? adapterMap.get(ob.adapter) : undefined;
    const capOutcome = checkAdapterCapabilityForObligation(ob, irLaw, irArea, oracle, bound, base);
    if (capOutcome !== undefined) {
      outcomes.push(capOutcome);
      continue;
    }

    // 1. Replay cached witness FIRST (validated via Core `decodeWitness` + `cachedWitnessReplayOutcome`).
    let cachedPassOutcome: ObligationOutcome | undefined;
    let cachedPassKind: CoverageWitnessFile['kind'] | undefined;
    if (cacheDir !== undefined) {
      const cr = await replayCachedObligationWitness({
        ctx,
        irArea,
        irLaw,
        ob,
        base,
        bound,
        cacheDir,
        anyStates,
        callExternalFn,
        emitE506,
      });
      stats.hits += cr.hits;
      stats.misses += cr.misses;
      stats.staleInvalidated += cr.staleInvalidated;
      if (cr.failedOutcome !== undefined) {
        outcomes.push(cr.failedOutcome);
        continue;
      }
      cachedPassOutcome = cr.cachedPassOutcome;
      cachedPassKind = cr.cachedPassKind;
    }

    // 2. Fresh directed + random search for [pure] / [any].
    if (ob.mode === 'pure' || ob.mode === 'any') {
      const states = ob.mode === 'any' ? anyStates : [oracle.createInitialState()];
      let sr: ReturnType<typeof searchPureOrAnyLawWitness>;
      try {
        sr = searchPureOrAnyLawWitness({
          irLaw,
          plan: ob.plan,
          irArea,
          area,
          program,
          oracle,
          states,
          seed,
          runs,
          ...(callExternalFn !== undefined ? { callExternalFn } : {}),
        });
      } catch (err) {
        if (isUnsupportedEvalError(err)) {
          outcomes.push({
            ...base,
            status: 'unsupported',
            guardHits: 0,
            attempts: 0,
            message: err instanceof Error ? err.message : String(err),
          });
          continue;
        }
        throw err;
      }
      if (sr.status === 'hit_failed') {
        emitE506(irLaw, `Law "${ob.law}" failed: ${sr.message ?? 'falsified'} (${oracle.serializeCanonJson(sr.counterexample)})`);
        const wp = saveW({
          version: 1,
          kind: 'failure',
          obligationId: ob.id,
          area: ob.area,
          law: ob.law,
          mode: ob.mode,
          ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
          stateOrigin: sr.stateOrigin,
          guardFingerprint: ob.guardFingerprint,
          seed: sr.seed,
          ...(sr.witnessWireArgs !== undefined ? { pureArgs: sr.witnessWireArgs } : {}),
        });
        outcomes.push({
          ...base,
          status: 'failed',
          stateOrigin: sr.stateOrigin,
          ...(wp !== undefined ? { witnessPath: wp } : {}),
          guardHits: sr.guardHits,
          attempts: sr.attempts,
          counterexample: sr.counterexample,
          conjuncts: sr.conjuncts,
          ...(sr.message !== undefined ? { message: sr.message } : {}),
        });
        continue;
      }
      if (sr.status === 'hit_ok') {
        if (ob.mode === 'any' && ob.context === 'adapter_observed' && bound !== undefined && typeof bound.adapter.hydrate === 'function') {
          const adRes = await verifyAdapterHydrateProject(ctx, bound, sr.initialState ?? states[0]!);
          if (!adRes.ok) {
            emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on [any] law "${ob.law}": ${adRes.error}`);
            outcomes.push({
              ...base,
              status: 'failed',
              stateOrigin: sr.stateOrigin,
              guardHits: sr.guardHits,
              attempts: sr.attempts,
              conjuncts: sr.conjuncts,
              message: adRes.error,
            });
            continue;
          }
        }
        const wp =
          (cachedPassKind === 'coverage' ? cachedPassOutcome?.witnessPath : undefined) ??
          saveW({
            version: 1,
            kind: 'coverage',
            obligationId: ob.id,
            area: ob.area,
            law: ob.law,
            mode: ob.mode,
            ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
            stateOrigin: sr.stateOrigin,
            guardFingerprint: ob.guardFingerprint,
            seed: sr.seed,
            ...(sr.witnessWireArgs !== undefined ? { pureArgs: sr.witnessWireArgs } : {}),
            minimalityVerified: true,
          });
        outcomes.push({
          ...base,
          status: 'covered',
          stateOrigin: sr.stateOrigin,
          ...(wp !== undefined ? { witnessPath: wp } : {}),
          guardHits: sr.guardHits,
          attempts: sr.attempts,
          conjuncts: sr.conjuncts,
        });
        continue;
      }
      if (cachedPassOutcome !== undefined) {
        outcomes.push(cachedPassOutcome);
        continue;
      }
      outcomes.push({
        ...base,
        status: 'budget_exhausted',
        guardHits: 0,
        attempts: sr.attempts,
        conjuncts: sr.conjuncts,
        message: 'No qualifying witness found within configured search bounds.',
      });
      continue;
    }

    // 3. Fresh directed BFS for [reachable].
    const allowEnv = bound === undefined || bound.adapter.supportsEnvActions === true;
    const supportsHydrate = bound === undefined || typeof bound.adapter.hydrate === 'function';
    const allowConstructed =
      opts.allowConstructedFallback !== false && supportsHydrate && (area.transitiveReadsAreas.size > 0 || bound !== undefined);
    let sr: ReturnType<typeof searchReachableLawWitness>;
    try {
      sr = searchReachableLawWitness({
        irLaw,
        plan: ob.plan,
        irArea,
        area,
        program,
        oracle,
        seed,
        maxDepth,
        maxNodes,
        allowEnv,
        supportsHydrate,
        allowConstructed,
        ...(callExternalFn !== undefined ? { callExternalFn } : {}),
      });
    } catch (err) {
      if (isUnsupportedEvalError(err)) {
        outcomes.push({
          ...base,
          status: 'unsupported',
          guardHits: 0,
          attempts: 0,
          message: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      throw err;
    }
    const s0 = sr.initialState ?? oracle.createInitialState();
    if (sr.status === 'hit_failed') {
      const shrunk = await shrinkTracePreservingPredicate(sr.trace ?? [], cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).failed);
      const trace = buildFailureCanonicalTrace({ areaName: area.areaName, world: s0, oracle, steps: shrunk });
      const wp = saveW({
        version: 1,
        kind: 'failure',
        obligationId: ob.id,
        area: ob.area,
        law: ob.law,
        mode: ob.mode,
        ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
        stateOrigin: sr.stateOrigin,
        guardFingerprint: ob.guardFingerprint,
        seed: sr.seed,
        trace,
      });
      emitE506(irLaw, `Reachable law "${ob.law}" failed: ${sr.message ?? 'falsified'}`);
      outcomes.push({
        ...base,
        status: 'failed',
        stateOrigin: sr.stateOrigin,
        ...(wp !== undefined ? { witnessPath: wp } : {}),
        guardHits: sr.guardHits,
        attempts: sr.attempts,
        counterexample: sr.counterexample,
        conjuncts: sr.conjuncts,
        ...(sr.message !== undefined ? { message: sr.message } : {}),
      });
      continue;
    }
    if (sr.status === 'hit_ok') {
      const rawSteps = sr.trace ?? [];
      const minRes = await verifyAndShrinkCoverageTrace({
        steps: rawSteps,
        guardStepIndex: sr.guardStepIndex ?? rawSteps.length - 1,
        hitsGuard: cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).hitGuard,
      });
      if (!minRes.minimalityVerified) {
        if (cachedPassOutcome !== undefined) {
          outcomes.push(cachedPassOutcome);
          continue;
        }
        outcomes.push({
          ...base,
          status: 'budget_exhausted',
          stateOrigin: sr.stateOrigin,
          guardHits: 0,
          attempts: sr.attempts,
          conjuncts: sr.conjuncts,
          message: 'Coverage credit revoked: dropping guard-triggering step still hits the guard.',
        });
        continue;
      }
      if (ob.context === 'adapter_observed' && bound !== undefined) {
        const adRes = await replayTraceOnAdapter(
          ctx,
          bound,
          s0,
          minRes.shrunkSteps,
          sr.stateOrigin === 'constructed' && typeof bound.adapter.hydrate === 'function',
        );
        if (!adRes.ok) {
          emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on coverage witness for "${ob.law}": ${adRes.error}`);
          outcomes.push({
            ...base,
            status: 'failed',
            stateOrigin: sr.stateOrigin,
            guardHits: 1,
            attempts: sr.attempts,
            message: adRes.error,
          });
          continue;
        }
      }
      const trace = buildFailureCanonicalTrace({ areaName: area.areaName, world: s0, oracle, steps: minRes.shrunkSteps });
      const wp =
        (cachedPassKind === 'coverage' ? cachedPassOutcome?.witnessPath : undefined) ??
        saveW({
          version: 1,
          kind: 'coverage',
          obligationId: ob.id,
          area: ob.area,
          law: ob.law,
          mode: ob.mode,
          ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
          stateOrigin: sr.stateOrigin,
          guardFingerprint: ob.guardFingerprint,
          seed: sr.seed,
          trace,
          ...(minRes.guardStepIndex >= 0 ? { guardStepIndex: minRes.guardStepIndex } : {}),
          minimalityVerified: true,
        });
      outcomes.push({
        ...base,
        status: 'covered',
        stateOrigin: sr.stateOrigin,
        ...(wp !== undefined ? { witnessPath: wp } : {}),
        guardHits: sr.guardHits,
        attempts: sr.attempts,
        conjuncts: sr.conjuncts,
      });
      continue;
    }
    if (cachedPassOutcome !== undefined) {
      outcomes.push(cachedPassOutcome);
      continue;
    }
    outcomes.push({
      ...base,
      status: 'budget_exhausted',
      guardHits: 0,
      attempts: sr.attempts,
      conjuncts: sr.conjuncts,
      message: 'No qualifying reachable witness found within configured BFS bounds.',
    });
  }

  return { outcomes, report: buildCoverageReport(outcomes), diagnostics, cacheStats: stats };
}
