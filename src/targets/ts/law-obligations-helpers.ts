/**
 * Helper routines for `law-obligations-runner.ts`: cached witness decoding
 * (F18), shrinking, guard-step minimality checks, and adapter replay.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HandleTable } from '../../core/adapter.ts';
import { executeVerifiedAdapterStep, type ActionCallLike, type OracleStateLike } from '../../core/adapter-step.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrArea, IrExpr, IrLaw } from '../../core/ir/types.ts';
import { collectTemporalNodes, irExprUsesTemporalOrStateRefs, type TemporalEntry } from '../../core/ir/temporal.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import type { LawObligation, ObligationOutcome } from '../../core/law-obligations.ts';
import { toPosixPath } from '../../core/paths.ts';
import { cachedWitnessReplayOutcome } from '../../core/runtime/canon_witnesses.rules.canon.ts';
import type { CachedWitnessReplayOutcome } from '../../core/runtime/canon_witnesses.types.canon.ts';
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
import { decodeWitness, decodeWitnessEnvelope } from '../../core/runtime/witness-decode.ts';
import { buildInitialTraceState, deserializeCanonJsonValue, type CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import type { StateReaderHooks } from '../../core/eval/values.ts';
import type { SemType } from '../../core/types.ts';
import { evalLawIrExpr, makeOracleStateHooks } from './eval-bridge.ts';
import { replayOracleTraceForLaw } from './law-search.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import { hydrateVerifiedDriver } from './runner-utils.ts';

export const isUnsupportedEvalError = (err: unknown): boolean => err instanceof Error && /^Unsupported\b/i.test(err.message);

export const lawUsesExternal = (
  irLaw: IrLaw,
  irArea: ReturnType<typeof getOrLowerArea>,
  program: ProgramEnv,
  keys?: ReadonlySet<string>,
): boolean =>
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

export async function verifyAdapterHydrateProject(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
  state: OracleStateLike,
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

export interface PureCachedReplayResult {
  readonly outcome: CachedWitnessReplayOutcome;
  readonly invalid: boolean;
  readonly message?: string;
}

/**
 * Strictly decodes a cached pure/any witness via Core's `decodeWitness` and
 * classifies replay outcome via `cachedWitnessReplayOutcome` (F18).
 * Invalid or out-of-domain witnesses always return `replay_invalid_fresh_search`.
 */
export function replayPureCachedWitness(
  irLaw: IrLaw,
  ob: LawObligation,
  irArea: ReturnType<typeof getOrLowerArea>,
  ctx: AreaRunnerContext,
  rawWitness: unknown,
  callExternalFn: Parameters<typeof makeOracleStateHooks>[3],
  state: OracleStateLike,
): PureCachedReplayResult {
  const vars: { readonly name: string; readonly type: SemType }[] = [];
  for (const q of irLaw.quantifiers) {
    if (q.kind === 'vars' && q.domainKind === 'type') {
      for (const name of q.names) vars.push({ name, type: q.varType });
    }
  }
  const hooks = makeOracleStateHooks(state, ctx.area, ctx.program, callExternalFn);
  const decoded = decodeWitness({
    raw: rawWitness,
    expectedFingerprint: ob.guardFingerprint,
    expectedArea: ob.area,
    expectedLaw: ob.law,
    expectedVarTypes: vars.map(v => v.type),
    areaEnv: ctx.area,
    program: ctx.program,
    stateReader: hooks,
  });
  if (decoded.disposition !== 'witness_replay_ok' || decoded.values === undefined) {
    return {
      outcome: cachedWitnessReplayOutcome(decoded.disposition, false, false),
      invalid: true,
      ...(decoded.message !== undefined ? { message: decoded.message } : {}),
    };
  }
  try {
    const env = new Map<string, (typeof decoded.values)[number]>();
    for (let i = 0; i < vars.length; i++) env.set(vars[i]!.name, decoded.values[i]!);
    for (const c of ob.plan.conjuncts) {
      const v = evalLawIrExpr(c.expr, env, irArea, ctx.area, ctx.program, hooks);
      if (v.kind !== 'bool' || !v.value) {
        return { outcome: cachedWitnessReplayOutcome(decoded.disposition, false, false), invalid: false };
      }
    }
    const cons = evalLawIrExpr(ob.plan.consequentExpr, env, irArea, ctx.area, ctx.program, hooks);
    const lawHolds = cons.kind === 'bool' && cons.value;
    const outcome = cachedWitnessReplayOutcome(decoded.disposition, true, lawHolds);
    return lawHolds
      ? { outcome, invalid: false }
      : { outcome, invalid: false, message: `Cached witness for "${ob.law}" failed current consequent.` };
  } catch (err) {
    return {
      outcome: cachedWitnessReplayOutcome('witness_invalid_rescan', false, false),
      invalid: true,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function replayTraceOnAdapter(
  ctx: AreaRunnerContext,
  bound: LoadedBoundAdapter,
  initialState: OracleStateLike,
  steps: readonly CanonicalTraceStep[],
  useHydrate: boolean,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const handles = new HandleTable();
  let driver: unknown;
  let active = false;
  try {
    const hasEntities = Object.values(initialState.entities).some(pool => pool instanceof Map && pool.size > 0);
    const hasImportedEntities =
      initialState.imported !== undefined &&
      Object.values(initialState.imported).some(
        dep =>
          typeof dep === 'object' &&
          dep !== null &&
          'entities' in dep &&
          Object.values((dep as { entities?: Record<string, unknown> }).entities ?? {}).some(p => p instanceof Map && p.size > 0),
      );
    let differsFromInit = hasEntities || hasImportedEntities;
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
    if (steps.length === 0 && typeof bound.adapter.project === 'function') {
      const proj = await bound.adapter.project(driver, handles.asQueryHandles());
      if (!ctx.oracle.canonEq(proj.entities, initialState.entities) || !ctx.oracle.canonEq(proj.state, initialState.state)) {
        return { ok: false, error: `Adapter "${bound.adapter.name}" projection diverged from oracle state.` };
      }
    }
    let cur = initialState;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i]!;
      const call: ActionCallLike = {
        action: st.action ?? '',
        args: (deserializeCanonJsonValue(st.args ?? {}) ?? {}) as Readonly<Record<string, unknown>>,
      };
      cur = (
        await executeVerifiedAdapterStep({
          oracle: ctx.oracle,
          adapter: bound.adapter,
          driver,
          state: cur,
          handles,
          call,
          traceHint: `Coverage witness step ${i}`,
        })
      ).nextState;
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (active && bound.adapter.teardown !== undefined) await bound.adapter.teardown(driver).catch(() => undefined);
  }
}

export interface ReadCachedWitnessResult {
  readonly raw?: unknown;
  readonly witness?: CoverageWitnessFile;
  readonly path?: string;
  readonly state: 'miss' | 'stale_spec' | 'invalid' | 'fresh';
}

export function readCached(cacheDir: string, ob: LawObligation): ReadCachedWitnessResult {
  const path = join(cacheDir, witnessFileNameForObligation(ob.id));
  if (!existsSync(path)) return { state: 'miss' };
  try {
    const text = readFileSync(path, 'utf8');
    const raw: unknown = JSON.parse(text);
    const envRes = decodeWitnessEnvelope(raw);
    if (!envRes.ok) return { path, state: 'invalid' };
    const parsed = parseCoverageWitnessJson(text, path);
    return checkWitnessCacheFreshness(parsed, ob.guardFingerprint) === 'stale_spec'
      ? { path, state: 'stale_spec' }
      : { raw, witness: parsed, path, state: 'fresh' };
  } catch {
    return { path, state: 'invalid' };
  }
}

export function writeCached(cacheDir: string, root: string, w: CoverageWitnessFile): string | undefined {
  try {
    mkdirSync(cacheDir, { recursive: true });
    const abs = join(cacheDir, witnessFileNameForObligation(w.obligationId));
    writeFileSync(abs, serializeCoverageWitnessJson(w), 'utf8');
    return toPosixPath(relative(root, abs));
  } catch {
    return undefined;
  }
}

const UNSUPPORTED_HISTORY_MODES = new Set(['at', 'since', 'until', 'always', 'eventually']);

export function isUnsupportedTemporalLaw(irLaw: IrLaw, mode: string): boolean {
  if (irLaw.hasStateQuantifier) return true;
  if (
    mode !== 'reachable' &&
    (irLaw.hasStepQuantifier || irExprUsesTemporalOrStateRefs(irLaw.where) || irExprUsesTemporalOrStateRefs(irLaw.body))
  ) {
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
        (n.kind === 'builtin' && UNSUPPORTED_HISTORY_MODES.has(n.name)) ||
        (n.kind === 'call' && n.target.kind === 'builtin' && UNSUPPORTED_HISTORY_MODES.has(n.target.name))
      ) {
        blocked = true;
        return false;
      }
    });
    if (blocked) return true;
  }
  return false;
}

export interface ObligationOutcomeBase {
  readonly obligationId: string;
  readonly area: string;
  readonly law: string;
  readonly mode: ObligationOutcome['mode'];
  readonly context: ObligationOutcome['context'];
  readonly adapter?: string;
  readonly guardFingerprint: string;
  readonly seed: number;
  readonly bounds: { readonly runs: number; readonly maxSteps: number };
}

export function checkAdapterCapabilityForObligation(
  ob: LawObligation,
  irLaw: IrLaw,
  irArea: IrArea,
  oracle: AreaRunnerContext['oracle'],
  bound: LoadedBoundAdapter | undefined,
  base: ObligationOutcomeBase,
): ObligationOutcome | undefined {
  if (ob.context !== 'adapter_observed') return undefined;
  const miss = (missingCapability: ObligationOutcome['missingCapability'], message: string): ObligationOutcome => ({
    ...base,
    status: 'missing_adapter_capability',
    missingCapability,
    guardHits: 0,
    attempts: 0,
    message,
  });
  if (bound === undefined) return miss('adapter', `Adapter "${ob.adapter}" is not bound/loaded.`);
  if (irLaw.mode === 'any' && irExprUsesTemporalOrStateRefs(irLaw.body) && typeof bound.adapter.project !== 'function') {
    return miss('project', `Adapter "${bound.adapter.name}" lacks project().`);
  }
  if (irLaw.mode === 'any' && typeof bound.adapter.hydrate !== 'function' && irArea.actions.length > 0) {
    return miss('hydrate', `Adapter "${bound.adapter.name}" lacks hydrate().`);
  }
  const allEnv =
    irArea.actions.some(a => oracle.ACTION_META[a.name]?.isEnv === true) &&
    irArea.actions.every(a => oracle.ACTION_META[a.name]?.isEnv === true);
  if (irLaw.mode === 'reachable' && allEnv && bound.adapter.supportsEnvActions !== true) {
    return miss('supportsEnvActions', `Adapter "${bound.adapter.name}" does not support env actions.`);
  }
  return undefined;
}

export interface CachedReplayStepResult {
  readonly failedOutcome?: ObligationOutcome;
  readonly cachedPassOutcome?: ObligationOutcome;
  readonly cachedPassKind?: CoverageWitnessFile['kind'];
  readonly hits: number;
  readonly misses: number;
  readonly staleInvalidated: number;
}

export async function replayCachedObligationWitness(params: {
  readonly ctx: AreaRunnerContext;
  readonly irArea: IrArea;
  readonly irLaw: IrLaw;
  readonly ob: LawObligation;
  readonly base: ObligationOutcomeBase;
  readonly bound: LoadedBoundAdapter | undefined;
  readonly cacheDir: string;
  readonly anyStates: readonly OracleStateLike[];
  readonly callExternalFn: StateReaderHooks['callExternalFn'] | undefined;
  readonly emitE506: (irLaw: IrLaw, msg: string) => void;
}): Promise<CachedReplayStepResult> {
  const { ctx, irArea, irLaw, ob, base, bound, cacheDir, anyStates, callExternalFn, emitE506 } = params;
  const { area, program, oracle, workspaceRoot } = ctx;
  const cached = readCached(cacheDir, ob);
  if (cached.state === 'stale_spec' || cached.state === 'invalid') return { hits: 0, misses: 0, staleInvalidated: 1 };
  if (cached.state === 'miss') return { hits: 0, misses: 1, staleInvalidated: 0 };
  if (cached.witness === undefined || cached.path === undefined) return { hits: 0, misses: 0, staleInvalidated: 0 };

  const w = cached.witness;
  const relPath = toPosixPath(relative(workspaceRoot, cached.path));
  const failOut = (msg: string): CachedReplayStepResult => {
    emitE506(irLaw, msg);
    return {
      failedOutcome: {
        ...base,
        status: 'failed',
        stateOrigin: w.stateOrigin,
        witnessPath: relPath,
        guardHits: 1,
        attempts: 1,
        message: msg,
      },
      hits: 1,
      misses: 0,
      staleInvalidated: 0,
    };
  };
  const passOut = (): CachedReplayStepResult => ({
    cachedPassKind: w.kind,
    cachedPassOutcome: { ...base, status: 'covered', stateOrigin: w.stateOrigin, witnessPath: relPath, guardHits: 1, attempts: 1 },
    hits: 1,
    misses: 0,
    staleInvalidated: 0,
  });

  if (ob.mode === 'reachable' && w.trace !== undefined) {
    const envCheck = decodeWitness({
      raw: cached.raw,
      expectedFingerprint: ob.guardFingerprint,
      expectedArea: ob.area,
      expectedLaw: ob.law,
      areaEnv: area,
      program,
    });
    if (envCheck.disposition !== 'witness_replay_ok') return { hits: 0, misses: 0, staleInvalidated: 1 };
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
    if (replayOutcome === 'replay_repro_e506') return failOut(`Cached witness for "${ob.law}" failed current contract.`);
    if (replayOutcome !== 'replay_credit_covered') return { hits: 0, misses: 0, staleInvalidated: 1 };
    const hasHydrate = bound === undefined || typeof bound.adapter.hydrate === 'function';
    const needsHydrate = w.stateOrigin === 'constructed' || revived.hasCustomLocalOrAtomState;
    if (ob.context === 'adapter_observed' && bound !== undefined && !hasHydrate && needsHydrate)
      return { hits: 0, misses: 0, staleInvalidated: 1 };
    const gIdx = w.guardStepIndex ?? rep.guardStepIndex;
    const necessary =
      w.trace.steps.length === 0 ||
      (await checkGuardStepNecessityAsync(w.trace.steps, gIdx, cand => replayOracleTraceForLaw(oracle, s0, cand, ob.law).hitGuard));
    if (!necessary) return { hits: 0, misses: 0, staleInvalidated: 1 };
    if (ob.context === 'adapter_observed' && bound !== undefined) {
      const adRes = await replayTraceOnAdapter(ctx, bound, s0, w.trace.steps, needsHydrate && hasHydrate);
      if (!adRes.ok) return failOut(`Adapter "${bound.adapter.name}" diverged on cached witness for "${ob.law}": ${adRes.error}`);
    }
    return passOut();
  }

  if (w.pureArgs !== undefined) {
    const checkStates = ob.mode === 'any' ? anyStates : [oracle.createInitialState()];
    for (const st of checkStates) {
      const rep = replayPureCachedWitness(irLaw, ob, irArea, ctx, cached.raw, callExternalFn, st);
      if (rep.invalid) break;
      if (rep.outcome === 'replay_invalid_fresh_search') continue;
      if (rep.outcome === 'replay_repro_e506') return failOut(rep.message ?? `Cached witness for "${ob.law}" failed.`);
      if (ob.mode === 'any' && ob.context === 'adapter_observed' && bound !== undefined && typeof bound.adapter.hydrate === 'function') {
        const adRes = await verifyAdapterHydrateProject(ctx, bound, st);
        if (!adRes.ok) return failOut(`Adapter "${bound.adapter.name}" diverged on cached [any] witness for "${ob.law}": ${adRes.error}`);
      }
      return passOut();
    }
    return { hits: 0, misses: 0, staleInvalidated: 1 };
  }
  return { hits: 0, misses: 0, staleInvalidated: 0 };
}
