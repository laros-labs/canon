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
import type { IrLaw } from '../../core/ir/types.ts';
import type { LawObligation } from '../../core/law-obligations.ts';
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
import { deserializeCanonJsonValue, type CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import type { SemType } from '../../core/types.ts';
import { evalLawIrExpr, makeOracleStateHooks } from './eval-bridge.ts';
import type { AreaRunnerContext, LoadedBoundAdapter } from './runner-types.ts';
import { hydrateVerifiedDriver } from './runner-utils.ts';

export const isUnsupportedEvalError = (err: unknown): boolean =>
  err instanceof Error && /^Unsupported\b/i.test(err.message);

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
