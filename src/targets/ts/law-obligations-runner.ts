/**
 * Law obligation runner: witness cache replay/persistence, delta-debugging shrinking,
 * guard-step minimality verification, adapter cross-checking, and CoverageReport construction.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HandleTable } from '../../core/adapter.ts';
import { executeVerifiedAdapterStep, type ActionCallLike, type OracleStateLike } from '../../core/adapter-step.ts';
import { resolveEffectiveFcRuns } from '../../core/config.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan, type ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { irExprUsesTemporalOrStateRefs } from '../../core/ir/temporal.ts';
import type { IrExpr, IrLaw } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import {
  buildCoverageReport,
  extractAreaLawObligations,
  type CoverageReport,
  type LawObligation,
  type ObligationOutcome,
} from '../../core/law-obligations.ts';
import { toPosixPath } from '../../core/paths.ts';
import {
  checkGuardStepNecessityAsync,
  checkWitnessCacheFreshness,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  shrinkTracePreservingPredicate,
  witnessFileNameForObligation,
  type CoverageWitnessFile,
} from '../../core/runtime/coverage-witness.ts';
import { irExprUsesExternalBindsFn } from '../../core/runtime/examples.ts';
import { deserializeCanonJsonValue, type CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import { buildFailureCanonicalTrace } from '../../core/runtime/witness-trace.ts';
import { wireToCanonValue } from './codec-marshal.ts';
import { evalLawIrExpr, makeOracleStateHooks } from './eval-bridge.ts';
import { loadBoundExternalFns } from './law-runners.ts';
import { replayOracleTraceForLaw, searchPureOrAnyLawWitness, searchReachableLawWitness } from './law-search.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import { hydrateVerifiedDriver, resolveEffectiveSeed, synthesizeReachableStates } from './runner-utils.ts';

const UNSUPPORTED_ALL_MODES = new Set(['at', 'once', 'historically', 'since', 'until', 'always', 'eventually']);
const STEP_ONLY_BUILTINS = new Set(['next', 'unchanged', 'unchanged_all']);

function hasTemporalBuiltin(expr: IrExpr | undefined, names: ReadonlySet<string>, includeUnchangedAll: boolean): boolean {
  if (expr === undefined) return false;
  let found = false;
  visitIrExpr(expr, node => {
    if (includeUnchangedAll && node.kind === 'unchanged_all') {
      found = true;
      return false;
    }
    if (node.kind === 'builtin' && names.has(node.name)) {
      found = true;
      return false;
    }
    if (node.kind === 'call' && node.target.kind === 'builtin' && names.has(node.target.name)) {
      found = true;
      return false;
    }
  });
  return found;
}

const isUnsupportedEvalError = (err: unknown): boolean =>
  err instanceof Error && /^Unsupported\b/i.test(err.message);

const lawUsesExternal = (irLaw: IrLaw, irArea: ReturnType<typeof getOrLowerArea>, program: ProgramEnv, keys?: ReadonlySet<string>): boolean =>
  (irLaw.where !== undefined && irExprUsesExternalBindsFn(irLaw.where, irArea, program, new Set(), keys)) ||
  irExprUsesExternalBindsFn(irLaw.body, irArea, program, new Set(), keys);

/**
 * Shrinks a covering trace preserving `hitsGuard` and verifies that dropping the
 * guard-triggering step stops `hitsGuard` from holding; revokes credit otherwise.
 */
export async function verifyAndShrinkCoverageTrace<T>(params: {
  readonly steps: readonly T[];
  readonly guardStepIndex: number;
  readonly hitsGuard: (candidate: readonly T[]) => boolean | Promise<boolean>;
}): Promise<{ readonly shrunkSteps: readonly T[]; readonly guardStepIndex: number; readonly minimalityVerified: boolean }> {
  const { steps, guardStepIndex, hitsGuard } = params;
  if (steps.length === 0) return { shrunkSteps: [], guardStepIndex: -1, minimalityVerified: true };
  const safeIdx = Math.max(0, Math.min(guardStepIndex, steps.length - 1));
  const tagged = steps.map((item, idx) => ({ item, isGuard: idx === safeIdx }));
  const shrunkTagged = await shrinkTracePreservingPredicate(tagged, async cand => hitsGuard(cand.map(c => c.item)));
  const shrunkSteps = shrunkTagged.map(t => t.item);
  const newGuardIdx = shrunkTagged.findIndex(t => t.isGuard);
  if (newGuardIdx < 0) return { shrunkSteps, guardStepIndex: -1, minimalityVerified: false };
  const minimalityVerified = await checkGuardStepNecessityAsync(shrunkSteps, newGuardIdx, hitsGuard);
  return { shrunkSteps, guardStepIndex: newGuardIdx, minimalityVerified };
}

async function verifyAdapterHydrateProject(
  ctx: AreaRunnerContext, bound: LoadedBoundAdapter, state: OracleStateLike,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const handles = new HandleTable();
  let driver: unknown;
  let active = false;
  try {
    driver = await hydrateVerifiedDriver(bound.adapter, state, handles);
    active = true;
    if (typeof bound.adapter.project === 'function') {
      const proj = await bound.adapter.project(driver, handles.asQueryHandles());
      if (!ctx.oracle.canonEq(proj.entities, state.entities) || !ctx.oracle.canonEq(proj.state, state.state)) {
        return { ok: false, error: `Adapter "${bound.adapter.name}" projection diverged from oracle state.` };
      }
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (active && bound.adapter.teardown !== undefined) await bound.adapter.teardown(driver).catch(() => undefined);
  }
}

function replayPureCachedWitness(
  irLaw: IrLaw, ob: LawObligation, irArea: ReturnType<typeof getOrLowerArea>, ctx: AreaRunnerContext,
  wireArgs: readonly unknown[], callExternalFn: Parameters<typeof makeOracleStateHooks>[3], state: OracleStateLike,
): { readonly valid: boolean; readonly hitGuard: boolean; readonly failed: boolean; readonly message?: string } {
  const vars: { readonly name: string; readonly type: Parameters<typeof wireToCanonValue>[1] }[] = [];
  for (const q of irLaw.quantifiers) {
    if (q.kind === 'vars' && q.domainKind === 'type') for (const name of q.names) vars.push({ name, type: q.varType });
  }
  if (vars.length !== wireArgs.length) return { valid: false, hitGuard: false, failed: false };
  try {
    const env = new Map<string, ReturnType<typeof wireToCanonValue>>();
    for (let i = 0; i < vars.length; i++) {
      env.set(vars[i]!.name, wireToCanonValue(deserializeCanonJsonValue(wireArgs[i]), vars[i]!.type, {}, ctx.area, ctx.program));
    }
    const hooks = makeOracleStateHooks(state, ctx.area, ctx.program, callExternalFn);
    for (const c of ob.plan.conjuncts) {
      const v = evalLawIrExpr(c.expr, env, irArea, ctx.area, ctx.program, hooks);
      if (v.kind !== 'bool' || !v.value) return { valid: true, hitGuard: false, failed: false };
    }
    const cons = evalLawIrExpr(ob.plan.consequentExpr, env, irArea, ctx.area, ctx.program, hooks);
    if (cons.kind !== 'bool' || !cons.value) return { valid: true, hitGuard: true, failed: true, message: `Cached witness for "${ob.law}" failed current consequent.` };
    return { valid: true, hitGuard: true, failed: false };
  } catch (err) {
    return { valid: false, hitGuard: false, failed: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function replayTraceOnAdapter(
  ctx: AreaRunnerContext, bound: LoadedBoundAdapter, initialState: OracleStateLike, steps: readonly CanonicalTraceStep[], useHydrate: boolean,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const handles = new HandleTable();
  let driver: unknown;
  let active = false;
  try {
    const hasEntities = Object.values(initialState.entities).some(pool => pool instanceof Map && pool.size > 0);
    let differsFromInit = hasEntities;
    if (!differsFromInit) {
      try {
        differsFromInit = !ctx.oracle.canonEq(initialState.state, ctx.oracle.createInitialState().state);
      } catch {
        differsFromInit = true;
      }
    }
    if ((useHydrate || differsFromInit) && typeof bound.adapter.hydrate === 'function') {
      driver = await hydrateVerifiedDriver(bound.adapter, initialState, handles);
    } else {
      driver = await bound.adapter.init(initialState.atoms, handles.createInitHandles(initialState), initialState.imported);
      handles.finalizeInit(initialState);
    }
    active = true;
    let cur = initialState;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i]!;
      const call: ActionCallLike = { action: st.action ?? '', args: (deserializeCanonJsonValue(st.args ?? {}) ?? {}) as Readonly<Record<string, unknown>> };
      cur = (await executeVerifiedAdapterStep({ oracle: ctx.oracle, adapter: bound.adapter, driver, state: cur, handles, call, traceHint: `Coverage witness step ${i}` })).nextState;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (active && bound.adapter.teardown !== undefined) await bound.adapter.teardown(driver).catch(() => undefined);
  }
}

function readCached(cacheDir: string, ob: LawObligation): { witness?: CoverageWitnessFile; path?: string; state: 'miss' | 'stale_spec' | 'invalid' | 'fresh' } {
  const path = join(cacheDir, witnessFileNameForObligation(ob.id));
  if (!existsSync(path)) return { state: 'miss' };
  try {
    const parsed = parseCoverageWitnessJson(readFileSync(path, 'utf8'), path);
    return checkWitnessCacheFreshness(parsed, ob.guardFingerprint) === 'stale_spec' ? { path, state: 'stale_spec' } : { witness: parsed, path, state: 'fresh' };
  } catch {
    return { path, state: 'invalid' };
  }
}

function writeCached(cacheDir: string, root: string, w: CoverageWitnessFile): string | undefined {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const abs = join(cacheDir, witnessFileNameForObligation(w.obligationId));
    writeFileSync(abs, serializeCoverageWitnessJson(w), 'utf8');
    return toPosixPath(relative(root, abs));
  } catch {
    return undefined;
  }
}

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

    const unsupportedTemporal =
      irLaw.hasStateQuantifier ||
      hasTemporalBuiltin(irLaw.where, UNSUPPORTED_ALL_MODES, false) ||
      hasTemporalBuiltin(irLaw.body, UNSUPPORTED_ALL_MODES, false) ||
      (ob.mode !== 'reachable' &&
        (irLaw.hasStepQuantifier ||
          hasTemporalBuiltin(irLaw.where, STEP_ONLY_BUILTINS, true) ||
          hasTemporalBuiltin(irLaw.body, STEP_ONLY_BUILTINS, true)));
    if (unsupportedTemporal) {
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

    // 1. Replay cached witness FIRST (never trusting cached pass verdicts or skipping fresh falsification search).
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
          const s0 = oracle.createInitialState(w.trace.bounds);
          const rep = replayOracleTraceForLaw(oracle, s0, w.trace.steps, ob.law);
          if (rep.valid && rep.hitGuard) {
            if (rep.failed) {
              emitE506(irLaw, `Cached witness for "${ob.law}" failed current contract.`);
              outcomes.push({ ...base, status: 'failed', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1, message: 'Failed on cached witness replay.' });
              stats.hits++; continue;
            }
            const gIdx = w.guardStepIndex ?? rep.guardStepIndex;
            const necessary = w.trace.steps.length === 0 || (await checkGuardStepNecessityAsync(w.trace.steps, gIdx, cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).hitGuard));
            if (necessary) {
              if (ob.context === 'adapter_observed' && bound !== undefined) {
                const adRes = await replayTraceOnAdapter(ctx, bound, s0, w.trace.steps, w.stateOrigin === 'constructed' && typeof bound.adapter.hydrate === 'function');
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
          } else {
            stats.staleInvalidated++;
          }
        } else if (w.pureArgs !== undefined) {
          const checkStates = ob.mode === 'any' ? anyStates : [oracle.createInitialState()];
          let handled = false;
          let handledFailed = false;
          for (const st of checkStates) {
            const rep = replayPureCachedWitness(irLaw, ob, irArea, ctx, w.pureArgs, callExternalFn, st);
            if (!rep.valid || !rep.hitGuard) continue;
            stats.hits++;
            handled = true;
            if (rep.failed) {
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
    const allowConstructed = opts.allowConstructedFallback === true && (bound === undefined || typeof bound.adapter.hydrate === 'function');
    let sr: ReturnType<typeof searchReachableLawWitness>;
    try {
      sr = searchReachableLawWitness({ irLaw, plan: ob.plan, irArea, area, program, oracle, seed, maxDepth, maxNodes, allowEnv, allowConstructed, ...(callExternalFn !== undefined ? { callExternalFn } : {}) });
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
