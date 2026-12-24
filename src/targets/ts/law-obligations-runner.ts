/**
 * Law obligation runner: witness cache replay/persistence, delta-debugging shrinking,
 * guard-step minimality verification, adapter cross-checking, and CoverageReport construction.
 */

import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { collectTemporalNodes, irExprUsesTemporalOrStateRefs, type TemporalEntry } from '../../core/ir/temporal.ts';
import type { IrExpr, IrLaw } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import {
  buildCoverageReport,
  extractAreaLawObligations,
  type CoverageReport,
  type ObligationOutcome,
} from '../../core/law-obligations.ts';
import { toPosixPath } from '../../core/paths.ts';
import { cachedWitnessReplayOutcome } from '../../core/runtime/canon_witnesses.rules.canon.ts';
import {
  checkGuardStepNecessityAsync,
  shrinkTracePreservingPredicate,
  type CoverageWitnessFile,
} from '../../core/runtime/coverage-witness.ts';
import { decodeWitness } from '../../core/runtime/witness-decode.ts';
import { buildInitialTraceState } from '../../core/runtime/witness-replay.ts';
import { buildFailureCanonicalTrace } from '../../core/runtime/witness-trace.ts';
import {
  isUnsupportedEvalError,
  lawUsesExternal,
  readCached,
  replayPureCachedWitness,
  replayTraceOnAdapter,
  verifyAdapterHydrateProject,
  verifyAndShrinkCoverageTrace,
  writeCached,
} from './law-obligations-helpers.ts';
import { loadBoundExternalFns } from './law-runners.ts';
import { replayOracleTraceForLaw, searchPureOrAnyLawWitness, searchReachableLawWitness } from './law-search.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import { resolveEffectiveSeed, synthesizeReachableStates } from './runner-utils.ts';

const UNSUPPORTED_HISTORY_MODES = new Set(['at', 'since', 'until', 'always', 'eventually']);

function isUnsupportedTemporalLaw(irLaw: IrLaw, mode: string): boolean {
  if (irLaw.hasStateQuantifier) return true;
  if (mode !== 'reachable' && (irLaw.hasStepQuantifier || irExprUsesTemporalOrStateRefs(irLaw.where) || irExprUsesTemporalOrStateRefs(irLaw.body))) {
    return true;
  }
  const entries: TemporalEntry[] = [];
  const slotMap = new Map<IrExpr, number>();
  if (irLaw.where !== undefined) collectTemporalNodes(irLaw.where, entries, slotMap);
  collectTemporalNodes(irLaw.body, entries, slotMap);
  if (entries.length > 0) return true;
  for (const root of [irLaw.where, irLaw.body]) {
    if (root === undefined) continue;
    let blocked = false;
    visitIrExpr(root, n => {
      if (
        (n.kind === 'builtin' && UNSUPPORTED_HISTORY_MODES.has(n.name))
        || (n.kind === 'call' && n.target.kind === 'builtin' && UNSUPPORTED_HISTORY_MODES.has(n.target.name))
      ) {
        blocked = true;
        return false;
      }
    });
    if (blocked) return true;
  }
  return false;
}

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
  for (const b of ctx.boundAdapters) { adapterMap.set(b.specName, b); adapterMap.set(b.adapter.name, b); }
  const specFile = fileForSpan(area, area.header.span);
  let sourceText: string | undefined;
  try { sourceText = readFileSync(join(workspaceRoot, specFile), 'utf8'); } catch { sourceText = undefined; }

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
      obligationId: ob.id, area: ob.area, law: ob.law, mode: ob.mode, context: ob.context,
      ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
      guardFingerprint: ob.guardFingerprint, seed, bounds: { runs, maxSteps: maxDepth },
    };

    if (isUnsupportedTemporalLaw(irLaw, ob.mode)) {
      outcomes.push({ ...base, status: 'unsupported', guardHits: 0, attempts: 0, message: 'Unsupported temporal or state/step-quantified law.' });
      continue;
    }
    if (lawUsesExternal(irLaw, irArea, program) && (callExternalFn === undefined || (failedFns.size > 0 && lawUsesExternal(irLaw, irArea, program, failedFns)))) {
      outcomes.push({ ...base, status: 'unsupported', guardHits: 0, attempts: 0, message: 'External binds fn is unavailable.' });
      continue;
    }

    const bound = ob.adapter !== undefined ? adapterMap.get(ob.adapter) : undefined;
    if (ob.context === 'adapter_observed') {
      if (bound === undefined) {
        outcomes.push({ ...base, status: 'missing_adapter_capability', missingCapability: 'adapter', guardHits: 0, attempts: 0, message: `Adapter "${ob.adapter}" is not bound/loaded.` });
        continue;
      }
      if (irLaw.mode === 'any' && irExprUsesTemporalOrStateRefs(irLaw.body) && typeof bound.adapter.project !== 'function') {
        outcomes.push({ ...base, status: 'missing_adapter_capability', missingCapability: 'project', guardHits: 0, attempts: 0, message: `Adapter "${bound.adapter.name}" lacks project().` });
        continue;
      }
      if (irLaw.mode === 'any' && typeof bound.adapter.hydrate !== 'function' && irArea.actions.length > 0) {
        outcomes.push({ ...base, status: 'missing_adapter_capability', missingCapability: 'hydrate', guardHits: 0, attempts: 0, message: `Adapter "${bound.adapter.name}" lacks hydrate().` });
        continue;
      }
      const needsEnv = irArea.actions.some(a => oracle.ACTION_META[a.name]?.isEnv === true);
      if (irLaw.mode === 'reachable' && needsEnv && irArea.actions.every(a => oracle.ACTION_META[a.name]?.isEnv === true) && bound.adapter.supportsEnvActions !== true) {
        outcomes.push({ ...base, status: 'missing_adapter_capability', missingCapability: 'supportsEnvActions', guardHits: 0, attempts: 0, message: `Adapter "${bound.adapter.name}" does not support env actions.` });
        continue;
      }
    }

    // 1. Replay cached witness FIRST (validated via Core `decodeWitness` + `cachedWitnessReplayOutcome`).
    let cachedPassOutcome: ObligationOutcome | undefined;
    let cachedPassKind: CoverageWitnessFile['kind'] | undefined;
    if (cacheDir !== undefined) {
      const cached = readCached(cacheDir, ob);
      if (cached.state === 'stale_spec' || cached.state === 'invalid') stats.staleInvalidated++;
      else if (cached.state === 'miss') stats.misses++;
      else if (cached.witness !== undefined && cached.path !== undefined) {
        const w = cached.witness;
        const relPath = toPosixPath(relative(workspaceRoot, cached.path));
        if (ob.mode === 'reachable' && w.trace !== undefined) {
          const envCheck = decodeWitness({
            raw: cached.raw,
            expectedFingerprint: ob.guardFingerprint,
            expectedArea: ob.area,
            expectedLaw: ob.law,
            areaEnv: area,
            program,
          });
          if (envCheck.disposition !== 'witness_replay_ok') {
            stats.staleInvalidated++;
          } else {
            const revived = buildInitialTraceState(w.trace, oracle);
            const s0 = revived.state;
            const rep = replayOracleTraceForLaw(oracle, s0, w.trace.steps, ob.law);
            const decoded = decodeWitness({
              raw: cached.raw,
              expectedFingerprint: ob.guardFingerprint,
              expectedArea: ob.area,
              expectedLaw: ob.law,
              areaEnv: area,
              program,
              traceLegal: rep.valid,
            });
            const replayOutcome = cachedWitnessReplayOutcome(decoded.disposition, rep.hitGuard, !rep.failed);
            if (replayOutcome === 'replay_repro_e506') {
              emitE506(irLaw, `Cached witness for "${ob.law}" failed current contract.`);
              outcomes.push({ ...base, status: 'failed', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1, message: 'Failed on cached witness replay.' });
              stats.hits++; continue;
            }
            if (replayOutcome === 'replay_credit_covered') {
              const gIdx = w.guardStepIndex ?? rep.guardStepIndex;
              const hasHydrate = bound === undefined || typeof bound.adapter.hydrate === 'function';
              const needsHydrate = w.stateOrigin === 'constructed' || revived.hasCustomLocalOrAtomState;
              if (ob.context === 'adapter_observed' && bound !== undefined && !hasHydrate && needsHydrate) {
                stats.staleInvalidated++;
              } else {
                const necessary = w.trace.steps.length === 0 || (await checkGuardStepNecessityAsync(w.trace.steps, gIdx, cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).hitGuard));
                if (necessary) {
                  if (ob.context === 'adapter_observed' && bound !== undefined) {
                    const adRes = await replayTraceOnAdapter(ctx, bound, s0, w.trace.steps, needsHydrate && hasHydrate);
                    if (!adRes.ok) {
                      emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on cached witness for "${ob.law}": ${adRes.error}`);
                      outcomes.push({ ...base, status: 'failed', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1, message: adRes.error });
                      stats.hits++; continue;
                    }
                  }
                  stats.hits++;
                  cachedPassKind = w.kind;
                  cachedPassOutcome = { ...base, status: 'covered', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1 };
                } else {
                  stats.staleInvalidated++;
                }
              }
            } else {
              stats.staleInvalidated++;
            }
          }
        } else if (w.pureArgs !== undefined) {
          const checkStates = ob.mode === 'any' ? anyStates : [oracle.createInitialState()];
          let handled = false;
          let handledFailed = false;
          for (const st of checkStates) {
            const rep = replayPureCachedWitness(irLaw, ob, irArea, ctx, cached.raw, callExternalFn, st);
            if (rep.invalid) break;
            if (rep.outcome === 'replay_invalid_fresh_search') continue;
            stats.hits++;
            handled = true;
            if (rep.outcome === 'replay_repro_e506') {
              emitE506(irLaw, rep.message ?? `Cached witness for "${ob.law}" failed.`);
              outcomes.push({ ...base, status: 'failed', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1, ...(rep.message !== undefined ? { message: rep.message } : {}) });
              handledFailed = true;
            } else if (ob.mode === 'any' && ob.context === 'adapter_observed' && bound !== undefined && typeof bound.adapter.hydrate === 'function') {
              const adRes = await verifyAdapterHydrateProject(ctx, bound, st);
              if (!adRes.ok) {
                emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on cached [any] witness for "${ob.law}": ${adRes.error}`);
                outcomes.push({ ...base, status: 'failed', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1, message: adRes.error });
                handledFailed = true;
              } else {
                cachedPassKind = w.kind;
                cachedPassOutcome = { ...base, status: 'covered', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1 };
              }
            } else {
              cachedPassKind = w.kind;
              cachedPassOutcome = { ...base, status: 'covered', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1 };
            }
            break;
          }
          if (handledFailed) continue;
          if (!handled) stats.staleInvalidated++;
        }
      }
    }

    // 2. Fresh directed + random search for [pure] / [any].
    if (ob.mode === 'pure' || ob.mode === 'any') {
      const states = ob.mode === 'any' ? anyStates : [oracle.createInitialState()];
      let sr: ReturnType<typeof searchPureOrAnyLawWitness>;
      try {
        sr = searchPureOrAnyLawWitness({ irLaw, plan: ob.plan, irArea, area, program, oracle, states, seed, runs, ...(callExternalFn !== undefined ? { callExternalFn } : {}) });
      } catch (err) {
        if (isUnsupportedEvalError(err)) {
          outcomes.push({ ...base, status: 'unsupported', guardHits: 0, attempts: 0, message: err instanceof Error ? err.message : String(err) });
          continue;
        }
        throw err;
      }
      if (sr.status === 'hit_failed') {
        emitE506(irLaw, `Law "${ob.law}" failed: ${sr.message ?? 'falsified'} (${oracle.serializeCanonJson(sr.counterexample)})`);
        const wp = saveW({ version: 1, kind: 'failure', obligationId: ob.id, area: ob.area, law: ob.law, mode: ob.mode, ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}), stateOrigin: sr.stateOrigin, guardFingerprint: ob.guardFingerprint, seed: sr.seed, ...(sr.witnessWireArgs !== undefined ? { pureArgs: sr.witnessWireArgs } : {}) });
        outcomes.push({ ...base, status: 'failed', stateOrigin: sr.stateOrigin, ...(wp !== undefined ? { witnessPath: wp } : {}), guardHits: sr.guardHits, attempts: sr.attempts, counterexample: sr.counterexample, conjuncts: sr.conjuncts, ...(sr.message !== undefined ? { message: sr.message } : {}) });
        continue;
      }
      if (sr.status === 'hit_ok') {
        if (ob.mode === 'any' && ob.context === 'adapter_observed' && bound !== undefined && typeof bound.adapter.hydrate === 'function') {
          const adRes = await verifyAdapterHydrateProject(ctx, bound, sr.initialState ?? states[0]!);
          if (!adRes.ok) {
            emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on [any] law "${ob.law}": ${adRes.error}`);
            outcomes.push({ ...base, status: 'failed', stateOrigin: sr.stateOrigin, guardHits: sr.guardHits, attempts: sr.attempts, conjuncts: sr.conjuncts, message: adRes.error });
            continue;
          }
        }
        const wp = (cachedPassKind === 'coverage' ? cachedPassOutcome?.witnessPath : undefined) ?? saveW({ version: 1, kind: 'coverage', obligationId: ob.id, area: ob.area, law: ob.law, mode: ob.mode, ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}), stateOrigin: sr.stateOrigin, guardFingerprint: ob.guardFingerprint, seed: sr.seed, ...(sr.witnessWireArgs !== undefined ? { pureArgs: sr.witnessWireArgs } : {}), minimalityVerified: true });
        outcomes.push({ ...base, status: 'covered', stateOrigin: sr.stateOrigin, ...(wp !== undefined ? { witnessPath: wp } : {}), guardHits: sr.guardHits, attempts: sr.attempts, conjuncts: sr.conjuncts });
        continue;
      }
      if (cachedPassOutcome !== undefined) { outcomes.push(cachedPassOutcome); continue; }
      outcomes.push({ ...base, status: 'budget_exhausted', guardHits: 0, attempts: sr.attempts, conjuncts: sr.conjuncts, message: 'No qualifying witness found within configured search bounds.' });
      continue;
    }

    // 3. Fresh directed BFS for [reachable].
    const allowEnv = bound === undefined || bound.adapter.supportsEnvActions === true;
    const supportsHydrate = bound === undefined || typeof bound.adapter.hydrate === 'function';
    const allowConstructed = opts.allowConstructedFallback !== false && supportsHydrate && (area.transitiveReadsAreas.size > 0 || bound !== undefined);
    let sr: ReturnType<typeof searchReachableLawWitness>;
    try {
      sr = searchReachableLawWitness({ irLaw, plan: ob.plan, irArea, area, program, oracle, seed, maxDepth, maxNodes, allowEnv, supportsHydrate, allowConstructed, ...(callExternalFn !== undefined ? { callExternalFn } : {}) });
    } catch (err) {
      if (isUnsupportedEvalError(err)) {
        outcomes.push({ ...base, status: 'unsupported', guardHits: 0, attempts: 0, message: err instanceof Error ? err.message : String(err) });
        continue;
      }
      throw err;
    }
    const s0 = sr.initialState ?? oracle.createInitialState();
    if (sr.status === 'hit_failed') {
      const shrunk = await shrinkTracePreservingPredicate(sr.trace ?? [], cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).failed);
      const trace = buildFailureCanonicalTrace({ areaName: area.areaName, world: s0, oracle, steps: shrunk });
      const wp = saveW({ version: 1, kind: 'failure', obligationId: ob.id, area: ob.area, law: ob.law, mode: ob.mode, ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}), stateOrigin: sr.stateOrigin, guardFingerprint: ob.guardFingerprint, seed: sr.seed, trace });
      emitE506(irLaw, `Reachable law "${ob.law}" failed: ${sr.message ?? 'falsified'}`);
      outcomes.push({ ...base, status: 'failed', stateOrigin: sr.stateOrigin, ...(wp !== undefined ? { witnessPath: wp } : {}), guardHits: sr.guardHits, attempts: sr.attempts, counterexample: sr.counterexample, conjuncts: sr.conjuncts, ...(sr.message !== undefined ? { message: sr.message } : {}) });
      continue;
    }
    if (sr.status === 'hit_ok') {
      const rawSteps = sr.trace ?? [];
      const minRes = await verifyAndShrinkCoverageTrace({ steps: rawSteps, guardStepIndex: sr.guardStepIndex ?? rawSteps.length - 1, hitsGuard: cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).hitGuard });
      if (!minRes.minimalityVerified) {
        if (cachedPassOutcome !== undefined) { outcomes.push(cachedPassOutcome); continue; }
        outcomes.push({ ...base, status: 'budget_exhausted', stateOrigin: sr.stateOrigin, guardHits: 0, attempts: sr.attempts, conjuncts: sr.conjuncts, message: 'Coverage credit revoked: dropping guard-triggering step still hits the guard.' });
        continue;
      }
      if (ob.context === 'adapter_observed' && bound !== undefined) {
        const adRes = await replayTraceOnAdapter(ctx, bound, s0, minRes.shrunkSteps, sr.stateOrigin === 'constructed' && typeof bound.adapter.hydrate === 'function');
        if (!adRes.ok) {
          emitE506(irLaw, `Adapter "${bound.adapter.name}" diverged on coverage witness for "${ob.law}": ${adRes.error}`);
          outcomes.push({ ...base, status: 'failed', stateOrigin: sr.stateOrigin, guardHits: 1, attempts: sr.attempts, message: adRes.error });
          continue;
        }
      }
      const trace = buildFailureCanonicalTrace({ areaName: area.areaName, world: s0, oracle, steps: minRes.shrunkSteps });
      const wp = (cachedPassKind === 'coverage' ? cachedPassOutcome?.witnessPath : undefined) ?? saveW({ version: 1, kind: 'coverage', obligationId: ob.id, area: ob.area, law: ob.law, mode: ob.mode, ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}), stateOrigin: sr.stateOrigin, guardFingerprint: ob.guardFingerprint, seed: sr.seed, trace, ...(minRes.guardStepIndex >= 0 ? { guardStepIndex: minRes.guardStepIndex } : {}), minimalityVerified: true });
      outcomes.push({ ...base, status: 'covered', stateOrigin: sr.stateOrigin, ...(wp !== undefined ? { witnessPath: wp } : {}), guardHits: sr.guardHits, attempts: sr.attempts, conjuncts: sr.conjuncts });
      continue;
    }
    if (cachedPassOutcome !== undefined) { outcomes.push(cachedPassOutcome); continue; }
    outcomes.push({ ...base, status: 'budget_exhausted', guardHits: 0, attempts: sr.attempts, conjuncts: sr.conjuncts, message: 'No qualifying reachable witness found within configured BFS bounds.' });
  }

  return { outcomes, report: buildCoverageReport(outcomes), diagnostics, cacheStats: stats };
}
