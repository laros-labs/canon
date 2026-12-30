/**
 * Coverage witness JSON parser and order-preserving delta-debugging trace shrinker.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { parseExternProvenance } from '../glue/extern-plan.ts';
import type { IrLaw } from '../ir/types.ts';
import type { StateOrigin } from '../law-obligations.ts';
import type { CoverageWitnessFile } from './coverage-witness.ts';
import { parseCanonicalTraceJson } from './witness-replay.ts';

/** Strictly parses and validates a `CoverageWitnessFile` JSON payload. */
export function parseCoverageWitnessJson(raw: string, path = '<witness>'): CoverageWitnessFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid coverage witness JSON in "${path}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Coverage witness "${path}" must be a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  const fail = (msg: string): never => {
    throw new Error(`Invalid coverage witness "${path}": ${msg}`);
  };
  if (obj['version'] !== undefined && obj['version'] !== 1) fail(`expected version 1, got ${JSON.stringify(obj['version'])}.`);
  if (obj['kind'] !== 'coverage' && obj['kind'] !== 'failure') fail(`expected kind "coverage" or "failure".`);
  const reqStr = (k: string): string => {
    const v = obj[k];
    if (typeof v !== 'string' || v.length === 0)
      throw new Error(`Invalid coverage witness "${path}": missing or empty string field "${k}".`);
    return v;
  };
  const mode = reqStr('mode');
  if (mode !== 'pure' && mode !== 'any' && mode !== 'reachable') fail(`invalid mode "${mode}".`);
  const stateOrigin = reqStr('stateOrigin');
  if (stateOrigin !== 'constructed' && stateOrigin !== 'reached') fail(`invalid stateOrigin "${stateOrigin}".`);
  const seed = obj['seed'];
  if (typeof seed !== 'number' || !Number.isInteger(seed)) fail('field "seed" must be an integer.');
  const optNonNegInt = (k: string): number | undefined => {
    const v = obj[k];
    if (v === undefined) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) fail(`field "${k}" must be a non-negative integer.`);
    return v as number;
  };
  if (obj['adapter'] !== undefined && typeof obj['adapter'] !== 'string') fail('field "adapter" must be a string.');
  if (obj['inputsFingerprint'] !== undefined && typeof obj['inputsFingerprint'] !== 'string')
    fail('field "inputsFingerprint" must be a string.');
  if (obj['pureArgs'] !== undefined && !Array.isArray(obj['pureArgs'])) fail('field "pureArgs" must be an array.');
  if (obj['minimalityVerified'] !== undefined && typeof obj['minimalityVerified'] !== 'boolean')
    fail('field "minimalityVerified" must be a boolean.');
  const missingStepIndex = optNonNegInt('missingStepIndex');
  const guardStepIndex = optNonNegInt('guardStepIndex');
  const externProvenance =
    obj['externProvenance'] !== undefined ? parseExternProvenance(obj['externProvenance'], `${path}#externProvenance`) : undefined;
  const trace = obj['trace'] !== undefined ? parseCanonicalTraceJson(JSON.stringify(obj['trace']), `${path}#trace`) : undefined;
  if (trace !== undefined && guardStepIndex !== undefined && guardStepIndex >= trace.steps.length) {
    fail(`field "guardStepIndex" (${guardStepIndex}) out of bounds for trace of length ${trace.steps.length}.`);
  }
  if (trace !== undefined && missingStepIndex !== undefined && missingStepIndex >= trace.steps.length) {
    fail(`field "missingStepIndex" (${missingStepIndex}) out of bounds for trace of length ${trace.steps.length}.`);
  }
  return {
    version: 1,
    kind: obj['kind'] as 'coverage' | 'failure',
    obligationId: reqStr('obligationId'),
    area: reqStr('area'),
    law: reqStr('law'),
    mode: mode as IrLaw['mode'],
    ...(obj['adapter'] !== undefined ? { adapter: obj['adapter'] as string } : {}),
    stateOrigin: stateOrigin as StateOrigin,
    ...(externProvenance !== undefined ? { externProvenance } : {}),
    guardFingerprint: reqStr('guardFingerprint'),
    seed: seed as number,
    ...(obj['pureArgs'] !== undefined ? { pureArgs: obj['pureArgs'] as readonly unknown[] } : {}),
    ...(trace !== undefined ? { trace } : {}),
    ...(missingStepIndex !== undefined ? { missingStepIndex } : {}),
    ...(guardStepIndex !== undefined ? { guardStepIndex } : {}),
    ...(obj['minimalityVerified'] !== undefined ? { minimalityVerified: obj['minimalityVerified'] as boolean } : {}),
    ...(obj['inputsFingerprint'] !== undefined ? { inputsFingerprint: obj['inputsFingerprint'] as string } : {}),
  };
}

interface ShrinkCursor<T> {
  cur: readonly T[];
  chunk: number;
  index: number;
  removed: boolean;
}

function advanceShrinkCursor<T>(state: ShrinkCursor<T>): { readonly candidate: readonly T[] } | null {
  while (state.chunk >= 1 && state.cur.length > 0) {
    if (state.index < state.cur.length) {
      return { candidate: [...state.cur.slice(0, state.index), ...state.cur.slice(state.index + state.chunk)] };
    }
    if (!state.removed) {
      if (state.chunk === 1) return null;
      state.chunk = Math.max(1, Math.floor(state.chunk / 2));
    }
    state.index = 0;
    state.removed = false;
  }
  return null;
}

function initShrinkCursor<T>(steps: readonly T[]): ShrinkCursor<T> {
  return { cur: [...steps], chunk: Math.max(1, Math.floor(steps.length / 2)), index: 0, removed: false };
}

/** Synchronous order-preserving delta-debugging trace shrinker. */
export function shrinkTraceSync<T>(steps: readonly T[], testFn: (candidate: readonly T[]) => boolean): readonly T[] {
  if (steps.length === 0) return steps;
  if (testFn([])) return [];
  if (!testFn(steps)) return steps;
  const state = initShrinkCursor(steps);
  for (let next = advanceShrinkCursor(state); next !== null; next = advanceShrinkCursor(state)) {
    if (testFn(next.candidate)) {
      state.cur = next.candidate;
      state.removed = true;
    } else {
      state.index += state.chunk;
    }
  }
  return state.cur;
}

/** Async order-preserving delta-debugging trace shrinker preserving `testFn`. */
export async function shrinkTracePreservingPredicate<T>(
  steps: readonly T[],
  testFn: (candidate: readonly T[]) => boolean | Promise<boolean>,
): Promise<readonly T[]> {
  if (steps.length === 0) return steps;
  if (await testFn([])) return [];
  if (!(await testFn(steps))) return steps;
  const state = initShrinkCursor(steps);
  for (let next = advanceShrinkCursor(state); next !== null; next = advanceShrinkCursor(state)) {
    if (await testFn(next.candidate)) {
      state.cur = next.candidate;
      state.removed = true;
    } else {
      state.index += state.chunk;
    }
  }
  return state.cur;
}

/** Returns `true` iff dropping `steps[guardStepIndex]` stops `hitsGuard` from holding. */
export function checkGuardStepNecessity<T>(
  steps: readonly T[],
  guardStepIndex: number,
  hitsGuard: (candidate: readonly T[]) => boolean,
): boolean {
  if (guardStepIndex < 0 || guardStepIndex >= steps.length) return false;
  if (!hitsGuard(steps)) return false;
  return !hitsGuard([...steps.slice(0, guardStepIndex), ...steps.slice(guardStepIndex + 1)]);
}

/** Async counterpart of `checkGuardStepNecessity` for async adapter predicates. */
export async function checkGuardStepNecessityAsync<T>(
  steps: readonly T[],
  guardStepIndex: number,
  hitsGuard: (candidate: readonly T[]) => boolean | Promise<boolean>,
): Promise<boolean> {
  if (guardStepIndex < 0 || guardStepIndex >= steps.length) return false;
  if (!(await hitsGuard(steps))) return false;
  return !(await hitsGuard([...steps.slice(0, guardStepIndex), ...steps.slice(guardStepIndex + 1)]));
}

/** Preserves version-1 `externProvenance` metadata across witness shrinking/minimization. */
export function preserveWitnessExternProvenance(
  original: Pick<CoverageWitnessFile, 'externProvenance'> | undefined,
  rewritten: CoverageWitnessFile,
): CoverageWitnessFile {
  if (rewritten.externProvenance !== undefined || original?.externProvenance === undefined) {
    return rewritten.version === 1 ? rewritten : { ...rewritten, version: 1 };
  }
  return { ...rewritten, version: 1, externProvenance: original.externProvenance };
}
