/**
 * Pure Core coverage-guided fuzz corpus, deterministic PRNG, and exact
 * nested V8 block-interval edge tracker.
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `Bun.*` imports.
 */

import { classifyFuzzTraceFeedback, selectFuzzStrategy } from './canon_guardrails.rules.canon.ts';
import type { FuzzFeedbackVerdict, FuzzScheduleStrategy, FuzzSlotBucket } from './canon_guardrails.types.canon.ts';
import type { CanonConfig } from './config.ts';
import {
  isGeneratedCoverageFile,
  normalizeCoverageUrlToWorkspacePath,
  type V8CoveragePayload,
  type V8FunctionCoverage,
} from './coverage-summary.ts';
import { matchesGlobPattern } from './paths.ts';

export interface SeededRng {
  nextFloat(): number;
  nextInt(bound: number): number;
  nextSeed(): number;
}

/** Deterministic Mulberry32 PRNG for reproducible fuzzing and mutation selection. */
export function createSeededRng(seed: number): SeededRng {
  let state = seed | 0;
  const nextU32 = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    nextFloat: (): number => nextU32() / 4294967296,
    nextInt: (bound: number): number => {
      if (bound <= 1) return 0;
      return nextU32() % Math.floor(bound);
    },
    nextSeed: (): number => nextU32() | 0,
  };
}

export type ByteInterval = readonly [number, number];

function mergeIntervals(intervals: readonly ByteInterval[]): ByteInterval[] {
  if (intervals.length <= 1) return intervals.map(iv => [iv[0], iv[1]] as const);
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const prev = out[out.length - 1]!;
    if (cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      out.push([cur[0], cur[1]]);
    }
  }
  return out;
}

function diffIntervals(incoming: readonly ByteInterval[], seen: readonly ByteInterval[]): { newSegments: number; newBytes: number } {
  let newSegments = 0;
  let newBytes = 0;
  let si = 0;
  for (const [start, end] of incoming) {
    let cur = start;
    while (si < seen.length && seen[si]![1] <= cur) si++;
    let j = si;
    while (j < seen.length && seen[j]![0] < end) {
      const s = seen[j]!;
      if (s[0] > cur) {
        newSegments++;
        newBytes += s[0] - cur;
      }
      if (s[1] > cur) cur = s[1];
      if (cur >= end) break;
      j++;
    }
    if (cur < end) {
      newSegments++;
      newBytes += end - cur;
    }
  }
  return { newSegments, newBytes };
}

/**
 * Extracts disjoint executed byte intervals from a V8 function coverage entry.
 * Handles nested `isBlockCoverage: true` ranges by assigning each elementary
 * boundary segment the count of its innermost enclosing range (breaking exact
 * span ties by later index in `fn.ranges`).
 */
export function extractExecutedByteIntervals(fn: V8FunctionCoverage): readonly ByteInterval[] {
  const ranges = fn.ranges;
  if (ranges.length === 0) return [];
  const boundarySet = new Set<number>();
  for (const r of ranges) {
    if (r.endOffset > r.startOffset) {
      boundarySet.add(r.startOffset);
      boundarySet.add(r.endOffset);
    }
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);
  if (boundaries.length < 2) return [];

  const executed: ByteInterval[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const segStart = boundaries[i]!;
    const segEnd = boundaries[i + 1]!;
    if (segEnd <= segStart) continue;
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
    if (found && bestCount > 0) {
      executed.push([segStart, segEnd]);
    }
  }
  return mergeIntervals(executed);
}

export interface FuzzEdgeDelta {
  readonly newSegments: number;
  readonly newBytes: number;
  readonly trackedFiles: number;
}

const SCRIPT_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;
const ADAPTER_GLUE_FILE_RE = /(?:^|[/.])adapter\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;

/** Tracks cumulative discovered executed byte intervals per function across V8 coverage deltas. */
export class FuzzEdgeCoverageTracker {
  private readonly workspaceRoot: string;
  private readonly config: CanonConfig;
  private readonly targetFiles: ReadonlySet<string>;
  private readonly seenByFunction = new Map<string, ByteInterval[]>();
  private readonly trackedFilesSet = new Set<string>();
  private discoveredSegments = 0;

  constructor(params: { readonly workspaceRoot: string; readonly config: CanonConfig; readonly targetFiles?: ReadonlySet<string> }) {
    this.workspaceRoot = params.workspaceRoot;
    this.config = params.config;
    this.targetFiles = params.targetFiles ?? new Set<string>();
  }

  private shouldTrackFile(relPath: string): boolean {
    if (!SCRIPT_FILE_EXT_RE.test(relPath) || relPath.endsWith('.d.ts')) return false;
    if (isGeneratedCoverageFile(relPath, this.config)) return false;
    if (this.targetFiles.size > 0) return this.targetFiles.has(relPath);
    if (this.config.hygiene.test_patterns.some(pat => matchesGlobPattern(relPath, pat))) return false;
    if (ADAPTER_GLUE_FILE_RE.test(relPath)) return false;
    return true;
  }

  /** Incorporates one V8 coverage payload delta and returns newly discovered segments/bytes. */
  recordPayload(payload: V8CoveragePayload | null): FuzzEdgeDelta {
    if (payload === null) {
      return { newSegments: 0, newBytes: 0, trackedFiles: this.trackedFilesSet.size };
    }
    let totalNewSegments = 0;
    let totalNewBytes = 0;
    for (const script of payload.result) {
      const relPath = normalizeCoverageUrlToWorkspacePath(script.url, this.workspaceRoot);
      if (relPath === null || !this.shouldTrackFile(relPath)) continue;
      for (const fn of script.functions) {
        if (fn.ranges.length === 0) continue;
        const incoming = extractExecutedByteIntervals(fn);
        if (incoming.length === 0) continue;
        const outer = fn.ranges[0]!;
        const fnKey = `${relPath}\0${fn.functionName}:${outer.startOffset}:${outer.endOffset}`;
        const existing = this.seenByFunction.get(fnKey) ?? [];
        const diff = diffIntervals(incoming, existing);
        if (diff.newSegments > 0) {
          totalNewSegments += diff.newSegments;
          totalNewBytes += diff.newBytes;
          this.discoveredSegments += diff.newSegments;
          this.seenByFunction.set(fnKey, mergeIntervals([...existing, ...incoming]));
          this.trackedFilesSet.add(relPath);
        }
      }
    }
    return { newSegments: totalNewSegments, newBytes: totalNewBytes, trackedFiles: this.trackedFilesSet.size };
  }

  totalDiscoveredSegments(): number {
    return this.discoveredSegments;
  }

  trackedFileCount(): number {
    return this.trackedFilesSet.size;
  }
}

export interface FuzzCorpusEntry<TWorld, TStep> {
  readonly id: number;
  readonly world: TWorld;
  readonly steps: readonly TStep[];
  readonly energy: number;
  readonly newEdges: number;
  selectedCount: number;
}

/** Deterministic energy-scheduled corpus of interesting stateful fuzz traces. */
export class FuzzCorpus<TWorld, TStep> {
  private readonly maxSize: number;
  private readonly entries: FuzzCorpusEntry<TWorld, TStep>[] = [];
  private nextId = 1;
  private guidedRunsCount = 0;

  constructor(maxSize = 64) {
    this.maxSize = Math.max(1, Math.floor(maxSize));
  }

  get size(): number {
    return this.entries.length;
  }

  get guidedRuns(): number {
    return this.guidedRunsCount;
  }

  getEntries(): readonly FuzzCorpusEntry<TWorld, TStep>[] {
    return this.entries;
  }

  /** Evaluates a trace via `classifyFuzzTraceFeedback` and inserts, replaces weakest, or discards. */
  recordTrace(world: TWorld, steps: readonly TStep[], newEdges: number): FuzzFeedbackVerdict {
    const verdict = classifyFuzzTraceFeedback(newEdges > 0, steps.length > 0, this.entries.length >= this.maxSize);
    if (verdict === 'fuzz_discard') return verdict;
    const entry: FuzzCorpusEntry<TWorld, TStep> = {
      id: this.nextId++,
      world,
      steps: [...steps],
      energy: Math.min(6, 2 + Math.min(4, newEdges)),
      newEdges,
      selectedCount: 0,
    };
    if (verdict === 'fuzz_add_to_corpus') {
      this.entries.push(entry);
      return verdict;
    }
    let weakestIdx = 0;
    let weakestScore = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      const score = e.energy / (1 + e.selectedCount);
      const best = this.entries[weakestIdx]!;
      if (
        score < weakestScore ||
        (score === weakestScore && (e.steps.length > best.steps.length || (e.steps.length === best.steps.length && e.id < best.id)))
      ) {
        weakestIdx = i;
        weakestScore = score;
      }
    }
    this.entries[weakestIdx] = entry;
    return verdict;
  }

  /** Selects the next fuzz scheduling strategy using `selectFuzzStrategy`. */
  nextStrategy(rng: SeededRng): FuzzScheduleStrategy {
    const u = rng.nextFloat();
    const bucket: FuzzSlotBucket = u < 0.2 ? 'fuzz_slot_fresh' : u < 0.65 ? 'fuzz_slot_extend' : 'fuzz_slot_mutate';
    const strategy = selectFuzzStrategy(this.entries.length > 0, bucket);
    if (strategy !== 'fuzz_fresh_walk') this.guidedRunsCount++;
    return strategy;
  }

  /** Energy-weighted deterministic selection from the non-empty corpus. */
  pickEntry(rng: SeededRng): FuzzCorpusEntry<TWorld, TStep> {
    if (this.entries.length === 0) {
      throw new Error('Cannot pick entry from empty FuzzCorpus.');
    }
    let totalWeight = 0;
    const weights: number[] = [];
    for (const e of this.entries) {
      const w = Math.max(0.25, e.energy / Math.pow(1 + e.selectedCount, 1.5));
      weights.push(w);
      totalWeight += w;
    }
    let pick = rng.nextFloat() * totalWeight;
    for (let i = 0; i < this.entries.length; i++) {
      pick -= weights[i]!;
      if (pick <= 0) {
        const chosen = this.entries[i]!;
        chosen.selectedCount++;
        return chosen;
      }
    }
    const last = this.entries[this.entries.length - 1]!;
    last.selectedCount++;
    return last;
  }

  /** Mutates a corpus entry's step prefix via truncation or single-step drop. */
  buildMutatedPrefix(entry: FuzzCorpusEntry<TWorld, TStep>, rng: SeededRng): readonly TStep[] {
    if (entry.steps.length <= 1) return [...entry.steps];
    if (rng.nextFloat() < 0.5) {
      const keepLen = 1 + rng.nextInt(entry.steps.length - 1);
      return entry.steps.slice(0, keepLen);
    }
    const dropIdx = rng.nextInt(entry.steps.length);
    return entry.steps.filter((_, i) => i !== dropIdx);
  }
}

/**
 * Target-agnostic bounded trace shrinker preserving the failing final step
 * during prefix reduction, then attempting single-step deletions earlier first.
 */
export async function shrinkFailingStepSequence<TCall, TOutcome>(
  steps: readonly TCall[],
  tryReplay: (candidate: readonly TCall[]) => Promise<TOutcome | null>,
  maxAttempts = 24,
): Promise<{ readonly calls: readonly TCall[]; readonly outcome: TOutcome } | null> {
  if (steps.length <= 1 || maxAttempts <= 0) return null;
  let bestCalls = [...steps];
  let bestOutcome: TOutcome | null = null;
  let budget = maxAttempts;

  // Phase 1: try trimming leading prefix while keeping the failing final step intact.
  while (bestCalls.length > 1 && budget > 0) {
    const prefixLen = bestCalls.length - 1;
    if (prefixLen === 0) break;
    const dropCount = Math.max(1, Math.floor(prefixLen / 2));
    const tailCandidate = [...bestCalls.slice(dropCount)];
    budget--;
    const tailRes = await tryReplay(tailCandidate);
    if (tailRes !== null) {
      bestCalls = tailCandidate;
      bestOutcome = tailRes;
      continue;
    }
    if (budget <= 0) break;
    const last = bestCalls[bestCalls.length - 1]!;
    const headCandidate = [...bestCalls.slice(0, prefixLen - dropCount), last];
    budget--;
    const headRes = await tryReplay(headCandidate);
    if (headRes !== null) {
      bestCalls = headCandidate;
      bestOutcome = headRes;
      continue;
    }
    break;
  }

  // Phase 2: remove redundant earlier steps (0 .. len - 2) without wasting budget on the final step.
  let idx = 0;
  while (idx < bestCalls.length - 1 && bestCalls.length > 1 && budget > 0) {
    const candidate = bestCalls.filter((_, i) => i !== idx);
    budget--;
    const res = await tryReplay(candidate);
    if (res !== null) {
      bestCalls = candidate;
      bestOutcome = res;
      continue;
    }
    idx++;
  }

  // Phase 3: check if dropping the final step still fails (only when budget remains).
  if (bestCalls.length > 1 && budget > 0) {
    const dropLast = bestCalls.slice(0, -1);
    const res = await tryReplay(dropLast);
    if (res !== null) {
      bestCalls = dropLast;
      bestOutcome = res;
    }
  }

  return bestOutcome !== null ? { calls: bestCalls, outcome: bestOutcome } : null;
}

export interface FuzzRunSummary {
  readonly area: string;
  readonly adapter: string;
  readonly runs: number;
  readonly corpusSize: number;
  readonly edgesDiscovered: number;
  readonly guidedRuns: number;
  readonly v8FeedbackActive: boolean;
}

/** Formats a concise human-readable coverage-guided fuzzing summary. */
export function formatFuzzSummaryHuman(summaries: readonly FuzzRunSummary[]): string {
  if (summaries.length === 0) return '';
  const lines = ['Coverage-guided fuzzing:'];
  for (const s of summaries) {
    const modeNote = s.v8FeedbackActive ? 'V8 feedback active' : 'V8 feedback unavailable (fallback walk)';
    lines.push(
      `  ${s.area} (${s.adapter}): ${s.runs} run(s), ${s.guidedRuns} guided, corpus ${s.corpusSize}, ${s.edgesDiscovered} edge(s) discovered [${modeNote}]`,
    );
  }
  return lines.join('\n');
}
