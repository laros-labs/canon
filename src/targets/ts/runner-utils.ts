import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import * as fc from 'fast-check';
import {
  AdapterDiagnosticError,
  parseHandleKind,
  type EntityHandle,
  type HandleTable,
} from '../../core/adapter.ts';
import {
  buildFullPoolTemplateState,
  type ActionCallLike,
  type AnySpecAdapter,
  type OracleModuleLike,
  type OracleStateLike,
  type StepResultLike,
} from '../../core/adapter-step.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { buildVacuousLawW406DiagFromLaw, type LawCoverageObservation } from '../../core/law-coverage.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { CanonicalTrace } from '../../core/runtime/witness-replay.ts';
import { failureWitnessFileName } from '../../core/runtime/witness-trace.ts';
import type { IrLaw } from '../../core/ir/types.ts';
import type { AdapterVerificationConfig } from '../../core/config.ts';
import type { LoadedBoundAdapter } from './runner-types.ts';
import { effectiveFcSeed } from '../canon_targets.rules.canon.ts';

/** Unwraps `AdapterDiagnosticError` across `fast-check` wrapper `.cause` chains. */
export function extractAdapterError(err: unknown): AdapterDiagnosticError | null {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur !== undefined && cur !== null; i++) {
    if (cur instanceof AdapterDiagnosticError) return cur;
    if (typeof cur === 'object' && 'cause' in cur) {
      cur = (cur as { readonly cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return null;
}

/** Converts an `AdapterDiagnosticError` into a Canon `Diagnostic` anchored on `span` or `area`. */
export function adapterErrorToDiagnostic(err: AdapterDiagnosticError, area: AreaEnv, span?: Span): Diagnostic {
  const s = span ?? area.header.span;
  return makeDiagnostic(err.code, fileForSpan(area, s), s, err.message, {
    area: err.area ?? area.areaName,
    ...(err.hint !== undefined ? { hint: err.hint } : {}),
  });
}

/** Extracts an `AdapterDiagnosticError` or emits an `E506` diagnostic on `span`. */
export function pushLawFailureDiagnostic(
  err: unknown,
  area: AreaEnv,
  span: Span,
  fallbackPrefix: string,
  diagnostics: Diagnostic[],
): void {
  const adErr = extractAdapterError(err);
  if (adErr !== null) {
    diagnostics.push(adapterErrorToDiagnostic(adErr, area, span));
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  diagnostics.push(makeDiagnostic('E506', fileForSpan(area, span), span, `${fallbackPrefix}: ${msg}`, { area: area.areaName }));
}

/** Resolves adapter verification config by runtime `adapter.name` or Canon binding `specName`. */
export function resolveAdapterCfg(
  adaptersCfg: Readonly<Record<string, AdapterVerificationConfig>>,
  bound: LoadedBoundAdapter,
): AdapterVerificationConfig | undefined {
  return adaptersCfg[bound.adapter.name] ?? adaptersCfg[bound.specName];
}

/** Resolves deterministic fast-check seed (`--seed` > adapter `fc_seed` > global `fc_seed` > `42`). */
export function resolveEffectiveSeed(
  cliSeed?: number,
  adapterSeed?: number,
  globalSeed?: number,
): number {
  return effectiveFcSeed(cliSeed ?? null, adapterSeed ?? null, globalSeed ?? null);
}

/** Checks whether `law` applies to `bound` via empty `[any]` target list or matching adapter name. */
export function isLawForAdapter(law: IrLaw, bound: LoadedBoundAdapter): boolean {
  if (law.adapters.length === 0) return true;
  return law.adapters.includes(bound.adapter.name) || law.adapters.includes(bound.specName);
}

/** Samples up to `count` values from `arb`, returning `[]` if an empty-pool guard throws. */
export function safeSample<T>(arb: fc.Arbitrary<T>, numRuns: number, seed = 42): T[] {
  const out: T[] = [];
  try {
    fc.assert(
      fc.property(arb, (v) => {
        out.push(v);
      }),
      { numRuns, seed, maxSkipsPerRun: 50 },
    );
  } catch {
    return out.slice(0, numRuns);
  }
  return out.slice(0, numRuns);
}

/** Checks whether `oracle` exposes at least one action permitted under `allowEnv`. */
export function hasRunnableActionKind(oracle: OracleModuleLike, allowEnv: boolean): boolean {
  return Object.values(oracle.ACTION_META).some((m) => allowEnv || !m.isEnv);
}

/** Synthesizes reachable states by running 0..`maxSteps` random enabled steps from `arbValidWorld()`. */
export function synthesizeReachableStates(
  oracle: OracleModuleLike,
  count: number,
  maxSteps: number,
  allowEnv: boolean,
  seed = 42,
): OracleStateLike[] {
  const worlds = safeSample(oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>, Math.max(1, count), seed);
  if (worlds.length === 0) {
    try {
      worlds.push(oracle.createInitialState());
    } catch {
      return [];
    }
  }
  const stepped: OracleStateLike[] = [];
  if (hasRunnableActionKind(oracle, allowEnv) && maxSteps > 0) {
    let s = (seed >>> 0) || 1;
    const nextRand = (): number => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s;
    };
    const trajectories = Math.max(worlds.length, Math.min(count, 4));
    for (let i = 0; i < trajectories && stepped.length < count; i++) {
      let cur = worlds[i % worlds.length]!;
      const steps = (nextRand() % maxSteps) + 1;
      for (let st = 0; st < steps; st++) {
        let cands: ActionCallLike[] = [];
        try {
          cands = safeSample(oracle.arbActionCall(cur) as fc.Arbitrary<ActionCallLike>, 8, nextRand());
        } catch {
          try {
            const tpl = buildFullPoolTemplateState(cur, maxSteps);
            cands = safeSample(oracle.arbActionCall(tpl) as fc.Arbitrary<ActionCallLike>, 12, nextRand());
          } catch {
            cands = [];
          }
        }
        const enabled = cands.find(
          (c) => (allowEnv || !(oracle.ACTION_META[c.action]?.isEnv === true)) && oracle.canRunAction(cur, c),
        );
        if (enabled === undefined) break;
        try {
          cur = oracle.stepAction(cur, enabled).nextState;
          stepped.push(cur);
        } catch {
          break;
        }
      }
    }
  }
  const uniqueWorlds: OracleStateLike[] = [];
  const seenWorlds = new Set<string>();
  for (const w of worlds) {
    const key = oracle.serializeCanonJson(w);
    if (!seenWorlds.has(key)) {
      seenWorlds.add(key);
      uniqueWorlds.push(w);
    }
  }
  const limit = Math.max(count, 1);
  const initQuota = Math.min(uniqueWorlds.length, Math.max(1, Math.floor(limit / 3)));
  const stepQuota = limit - initQuota;
  const selected = [...uniqueWorlds.slice(0, initQuota), ...stepped.slice(0, stepQuota)];
  if (selected.length < limit) {
    selected.push(...uniqueWorlds.slice(initQuota, initQuota + (limit - selected.length)));
  }
  return selected.slice(0, limit);
}

/**
 * Hydrates `bound.adapter` on `state` and guarantees `teardown` is attempted if an error occurs
 * after `hydrate` resolves.
 */
export async function hydrateVerifiedDriver(
  adapter: AnySpecAdapter,
  state: OracleStateLike,
  handles: HandleTable,
): Promise<unknown> {
  if (typeof adapter.hydrate !== 'function') {
    throw new AdapterDiagnosticError('E510', `Adapter "${adapter.name}" does not implement hydrate().`);
  }
  const driver = await adapter.hydrate(state, handles.createInitHandles(state));
  try {
    handles.finalizeHydrate(state);
    return driver;
  } catch (err) {
    await adapter.teardown?.(driver).catch(() => undefined);
    throw err;
  }
}

/** Verifies created handle sequence length and entity kind/order for an already-completed step. */
export function verifyCreatedHandlesOrder(
  observed: readonly { readonly kind: string; readonly handle: EntityHandle; readonly realId: string }[],
  createdQueue: readonly EntityHandle[],
): boolean {
  if (observed.length !== createdQueue.length) return false;
  for (let i = 0; i < createdQueue.length; i++) {
    if (observed[i]!.kind !== parseHandleKind(createdQueue[i]!)) return false;
  }
  return true;
}

/** Normalizes a step result projection payload `{ entities, state }`. */
export function expectedStateProjection(stepRes: StepResultLike): {
  readonly entities: OracleStateLike['entities'];
  readonly state: OracleStateLike['state'];
} {
  return { entities: stepRes.nextState.entities, state: stepRes.nextState.state };
}

export function buildConditionalLawW406Diagnostic(params: {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly workspaceRoot: string;
  readonly lawName: string;
  readonly runs: number;
  readonly obs?: LawCoverageObservation;
  readonly adapterName?: string;
}): Diagnostic | null {
  const { area, program, workspaceRoot, lawName, runs, obs, adapterName } = params;
  const irLaw = getOrLowerArea(area, program).laws.find((l) => l.name === lawName);
  if (irLaw === undefined) return null;
  const specFile = fileForSpan(area, irLaw.span);
  let sourceText: string | undefined;
  try {
    sourceText = readFileSync(resolve(workspaceRoot, specFile), 'utf8');
  } catch {
    sourceText = undefined;
  }
  return buildVacuousLawW406DiagFromLaw({
    irLaw,
    areaName: area.areaName,
    specFile,
    sourceText,
    runs,
    ...(obs !== undefined ? { obs } : {}),
    ...(adapterName !== undefined ? { adapterName } : {}),
  });
}

/** Writes an emitted failure `CanonicalTrace` JSON witness under `<outGenDir>/witnesses/` and returns its workspace-relative path. */
export function writeFailureWitnessFile(params: {
  readonly outGenDir: string;
  readonly workspaceRoot: string;
  readonly areaName: string;
  readonly adapterName: string;
  readonly trace: CanonicalTrace;
}): string | null {
  try {
    const dir = join(params.outGenDir, 'witnesses');
    mkdirSync(dir, { recursive: true });
    const absPath = join(dir, failureWitnessFileName(params.areaName, params.adapterName));
    writeFileSync(absPath, `${JSON.stringify(params.trace, null, 2)}\n`, 'utf8');
    return toPosixPath(relative(params.workspaceRoot, absPath));
  } catch {
    return null;
  }
}
