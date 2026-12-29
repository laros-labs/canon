/**
 * Thin host adapter for collecting V8 script coverage via `node:inspector`
 * (both one-shot and incremental per-trace deltas) and reading/writing
 * `coverage-*.json` files in a `NODE_V8_COVERAGE` directory.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';
import type { V8CoveragePayload, V8CoverageRange, V8FunctionCoverage, V8ScriptCoverage } from '../../core/coverage-summary.ts';
import { clearStagedSourceMaps, getStagedSourceMap } from './staged-source-maps.ts';

export interface IncrementalV8CoverageSession {
  /** Takes the incremental V8 coverage delta since the previous call (merging when `accumulate` is enabled). */
  takeDelta(): Promise<V8CoveragePayload | null>;
  /** Takes one final delta, tears down the inspector session, and returns merged coverage (or `null` if not accumulating). */
  stop(): Promise<V8CoveragePayload | null>;
}

export interface IncrementalV8CoverageOptions {
  /** Accumulate and merge range counts for `--coverage` reporting (default `true`). Set `false` for fuzz-only runs to bound memory. */
  readonly accumulate?: boolean;
  /** Clear staged source maps on session start (default `true`). Pass `false` for late fallback sessions. */
  readonly clearSourceMaps?: boolean;
}

function postAsync<T>(session: Session, method: string, params?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, res?: object) => {
      if (err !== null) reject(err);
      else resolve(res as T);
    };
    if (params !== undefined) session.post(method, params, cb);
    else session.post(method, cb);
  });
}

function enrichScriptsWithSourceMaps(scripts: readonly V8ScriptCoverage[]): readonly V8ScriptCoverage[] {
  return scripts.map(script => {
    const sm = getStagedSourceMap(script.url);
    return sm !== undefined ? { ...script, url: sm.origUrl, generatedCode: sm.generatedCode, sourceMap: sm.sourceMap } : script;
  });
}

function innermostRangeCount(ranges: readonly V8CoverageRange[], segStart: number, segEnd: number): number {
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestCount = 0;
  let found = false;
  for (const r of ranges) {
    if (r.startOffset <= segStart && r.endOffset >= segEnd) {
      const span = r.endOffset - r.startOffset;
      if (span <= bestSpan) {
        bestSpan = span;
        bestCount = r.count;
        found = true;
      }
    }
  }
  return found ? bestCount : 0;
}

/**
 * Merges two V8 function range lists by summing counts over elementary boundary
 * intervals so a branch covered in one run is never shadowed by a stale `count: 0`
 * hole from another run.
 */
function mergeFunctionRanges(prev: readonly V8CoverageRange[], next: readonly V8CoverageRange[]): V8CoverageRange[] {
  if (prev.length === 0) return next.map(r => ({ ...r }));
  if (next.length === 0) return prev.map(r => ({ ...r }));
  const boundarySet = new Set<number>();
  for (const r of prev) {
    if (r.endOffset > r.startOffset) {
      boundarySet.add(r.startOffset);
      boundarySet.add(r.endOffset);
    }
  }
  for (const r of next) {
    if (r.endOffset > r.startOffset) {
      boundarySet.add(r.startOffset);
      boundarySet.add(r.endOffset);
    }
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);
  if (boundaries.length < 2) return prev.map(r => ({ ...r }));

  const coalesced: { startOffset: number; endOffset: number; count: number }[] = [];
  let maxCount = 0;
  for (let i = 0; i < boundaries.length - 1; i++) {
    const segStart = boundaries[i]!;
    const segEnd = boundaries[i + 1]!;
    if (segEnd <= segStart) continue;
    const sum = innermostRangeCount(prev, segStart, segEnd) + innermostRangeCount(next, segStart, segEnd);
    if (sum > maxCount) maxCount = sum;
    const tail = coalesced[coalesced.length - 1];
    if (tail !== undefined && tail.endOffset === segStart && tail.count === sum) {
      tail.endOffset = segEnd;
    } else {
      coalesced.push({ startOffset: segStart, endOffset: segEnd, count: sum });
    }
  }
  if (coalesced.length === 0) return [];
  const minStart = coalesced[0]!.startOffset;
  const maxEnd = coalesced[coalesced.length - 1]!.endOffset;
  const rawOuterCount = (prev[0]?.count ?? 0) + (next[0]?.count ?? 0);
  const outerCount = rawOuterCount === 0 && maxCount > 0 ? maxCount : rawOuterCount;
  const out: V8CoverageRange[] = [{ startOffset: minStart, endOffset: maxEnd, count: outerCount }];
  for (const seg of coalesced) {
    if (seg.count !== outerCount) out.push(seg);
  }
  return out;
}

function isSkippableAccumulateUrl(url: string): boolean {
  return url.startsWith('node:') || url.includes('/node_modules/') || url.includes('\\node_modules\\');
}

function mergeScriptCoverage(prev: V8ScriptCoverage, next: V8ScriptCoverage): V8ScriptCoverage {
  const byFn = new Map<string, V8FunctionCoverage>();
  for (const fn of prev.functions) {
    const outer = fn.ranges[0];
    const key = `${fn.functionName}:${outer?.startOffset ?? 0}:${outer?.endOffset ?? 0}`;
    byFn.set(key, fn);
  }
  for (const fn of next.functions) {
    const outer = fn.ranges[0];
    const key = `${fn.functionName}:${outer?.startOffset ?? 0}:${outer?.endOffset ?? 0}`;
    const existing = byFn.get(key);
    if (existing !== undefined) {
      byFn.set(key, {
        functionName: fn.functionName,
        ranges: mergeFunctionRanges(existing.ranges, fn.ranges),
        ...(existing.isBlockCoverage !== undefined || fn.isBlockCoverage !== undefined
          ? { isBlockCoverage: existing.isBlockCoverage === true || fn.isBlockCoverage === true }
          : {}),
      });
    } else {
      byFn.set(key, fn);
    }
  }
  return {
    ...prev,
    ...(prev.generatedCode === undefined && next.generatedCode !== undefined ? { generatedCode: next.generatedCode } : {}),
    ...(prev.sourceMap === undefined && next.sourceMap !== undefined ? { sourceMap: next.sourceMap } : {}),
    functions: [...byFn.values()],
  };
}

/** Merges multiple incremental V8 coverage payloads into one deduplicated `{ result }` payload per script URL. */
export function mergeV8CoveragePayloads(payloads: readonly V8CoveragePayload[]): V8CoveragePayload {
  const byUrl = new Map<string, V8ScriptCoverage>();
  for (const p of payloads) {
    for (const s of p.result) {
      const prev = byUrl.get(s.url);
      byUrl.set(s.url, prev !== undefined ? mergeScriptCoverage(prev, s) : s);
    }
  }
  return { result: [...byUrl.values()] };
}

/** Starts an incremental V8 precise coverage session; returns `null` when `node:inspector` Profiler is unavailable. */
export async function startIncrementalV8Coverage(options?: IncrementalV8CoverageOptions): Promise<IncrementalV8CoverageSession | null> {
  const accumulate = options?.accumulate !== false;
  const shouldClearMaps = options?.clearSourceMaps !== false;
  const prevSourceMapsEnv = process.env.CANON_COLLECT_V8_SOURCEMAPS;
  process.env.CANON_COLLECT_V8_SOURCEMAPS = '1';
  if (shouldClearMaps) clearStagedSourceMaps();
  let session: Session | null = null;
  try {
    session = new Session();
    session.connect();
    await postAsync(session, 'Profiler.enable');
    await postAsync(session, 'Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  } catch {
    if (prevSourceMapsEnv === undefined) delete process.env.CANON_COLLECT_V8_SOURCEMAPS;
    else process.env.CANON_COLLECT_V8_SOURCEMAPS = prevSourceMapsEnv;
    try {
      session?.disconnect();
    } catch {
      // Ignore disconnect errors when inspector is unavailable.
    }
    return null;
  }

  let stopped = false;
  const activeSession = session;
  const mergedByUrl = new Map<string, V8ScriptCoverage>();

  const takeDelta = async (): Promise<V8CoveragePayload | null> => {
    if (stopped) return null;
    try {
      const taken = await postAsync<{ readonly result?: V8CoveragePayload['result'] }>(activeSession, 'Profiler.takePreciseCoverage');
      if (!Array.isArray(taken?.result)) return null;
      const enriched = enrichScriptsWithSourceMaps(taken.result);
      if (accumulate) {
        for (const s of enriched) {
          if (isSkippableAccumulateUrl(s.url)) continue;
          const prev = mergedByUrl.get(s.url);
          mergedByUrl.set(s.url, prev !== undefined ? mergeScriptCoverage(prev, s) : s);
        }
      }
      return { result: enriched };
    } catch {
      return null;
    }
  };

  const stop = async (): Promise<V8CoveragePayload | null> => {
    if (stopped) return accumulate && mergedByUrl.size > 0 ? { result: [...mergedByUrl.values()] } : null;
    try {
      await takeDelta();
      stopped = true;
      await postAsync(activeSession, 'Profiler.stopPreciseCoverage').catch(() => undefined);
      await postAsync(activeSession, 'Profiler.disable').catch(() => undefined);
      return accumulate && mergedByUrl.size > 0 ? { result: [...mergedByUrl.values()] } : null;
    } finally {
      stopped = true;
      if (prevSourceMapsEnv === undefined) delete process.env.CANON_COLLECT_V8_SOURCEMAPS;
      else process.env.CANON_COLLECT_V8_SOURCEMAPS = prevSourceMapsEnv;
      try {
        activeSession.disconnect();
      } catch {
        // Ignore disconnect errors during teardown.
      }
    }
  };

  return { takeDelta, stop };
}

/** Starts in-process V8 precise coverage collection; returns a stop callback yielding `{ result }` or `null`. */
export async function startInProcessV8Coverage(): Promise<() => Promise<V8CoveragePayload | null>> {
  const session = await startIncrementalV8Coverage({ accumulate: true });
  if (session === null) return async () => null;
  return () => session.stop();
}

/** Reads valid V8 `coverage-*.json` payloads from `dir`. */
export function readV8CoverageFilesFromDir(dir: string): readonly V8CoveragePayload[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const out: V8CoveragePayload[] = [];
  for (const name of entries) {
    if (!name.startsWith('coverage-') || !name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as { readonly result?: unknown };
      if (parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.result)) {
        out.push({ result: parsed.result as V8CoveragePayload['result'] });
      }
    } catch {
      // Skip partial or unreadable coverage files.
    }
  }
  return out;
}

/** Writes a V8 coverage payload JSON file into `dir` using Node's `coverage-*.json` naming convention. */
export function writeV8CoveragePayloadToDir(dir: string, payload: V8CoveragePayload): void {
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `coverage-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 10000)}.json`);
  writeFileSync(filePath, JSON.stringify(payload), 'utf8');
}
