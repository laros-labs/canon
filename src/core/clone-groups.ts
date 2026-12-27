import { compareCodePoints } from './tokens.ts';

export interface CloneCandidateSkeleton {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly nodeCount: number;
  readonly exactKey: string;
  readonly shingles: ReadonlyMap<string, number>;
  readonly area?: string;
}

export interface CloneExactGroup<T extends CloneCandidateSkeleton> {
  readonly exactKey: string;
  readonly members: readonly T[];
}

export interface CloneNearPair<T extends CloneCandidateSkeleton> {
  readonly similarity: number;
  readonly a: T;
  readonly b: T;
}

export function buildTokenShingles(tokens: readonly string[], width = 4): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i <= tokens.length - width; i++) {
    const gram = tokens.slice(i, i + width).join('>');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

export function multisetJaccard(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
  let intersection = 0;
  let union = 0;
  for (const [gram, countA] of a) {
    const countB = b.get(gram) ?? 0;
    intersection += Math.min(countA, countB);
    union += Math.max(countA, countB);
  }
  for (const [gram, countB] of b) {
    if (!a.has(gram)) union += countB;
  }
  return union === 0 ? 0 : intersection / union;
}

export function isCloneEntryAllowed(
  a: Pick<CloneCandidateSkeleton, 'file' | 'name' | 'area'>,
  b: Pick<CloneCandidateSkeleton, 'file' | 'name' | 'area'>,
  allowSet: ReadonlySet<string> | undefined,
): boolean {
  if (allowSet === undefined || allowSet.size === 0) return false;
  const qa = `${a.area ?? a.file}::${a.name}`;
  const qb = `${b.area ?? b.file}::${b.name}`;
  const fa = `${a.file}::${a.name}`;
  const fb = `${b.file}::${b.name}`;
  return (
    allowSet.has(`${a.name}|${b.name}`) ||
    allowSet.has(`${b.name}|${a.name}`) ||
    allowSet.has(`${qa}|${qb}`) ||
    allowSet.has(`${qb}|${qa}`) ||
    allowSet.has(`${fa}|${fb}`) ||
    allowSet.has(`${fb}|${fa}`) ||
    allowSet.has(a.name) ||
    allowSet.has(b.name) ||
    allowSet.has(qa) ||
    allowSet.has(qb) ||
    allowSet.has(fa) ||
    allowSet.has(fb)
  );
}

function sameOrOverlapping<T extends CloneCandidateSkeleton>(a: T, b: T): boolean {
  return a.file === b.file && !(a.endLine < b.line || b.endLine < a.line);
}

/**
 * Linear-time exact-key clone grouper with allowlist-aware peer grouping.
 */
export function groupExactClones<T extends CloneCandidateSkeleton>(
  skeletons: readonly T[],
  minNodes: number,
  allowSet?: ReadonlySet<string>,
): readonly CloneExactGroup<T>[] {
  const buckets = new Map<string, T[]>();
  for (const s of skeletons) {
    if (s.nodeCount < minNodes) continue;
    let arr = buckets.get(s.exactKey);
    if (arr === undefined) {
      arr = [];
      buckets.set(s.exactKey, arr);
    }
    arr.push(s);
  }

  const hasAllow = allowSet !== undefined && allowSet.size > 0;
  const groups: CloneExactGroup<T>[] = [];
  for (const [exactKey, bucket] of buckets.entries()) {
    if (bucket.length < 2) continue;
    bucket.sort((x, y) => compareCodePoints(x.file, y.file) || x.line - y.line);
    const localGroups: T[][] = [];
    for (const candidate of bucket) {
      let attached = false;
      for (const grp of localGroups) {
        const anchor = grp[0]!;
        if (!sameOrOverlapping(anchor, candidate) && !isCloneEntryAllowed(anchor, candidate, allowSet)) {
          if (hasAllow && attached && grp.length > 1) continue;
          grp.push(candidate);
          attached = true;
          if (!hasAllow) break;
        }
      }
      if (!attached && hasAllow) {
        for (const grp of localGroups) {
          const peer = grp.slice(1).find(m => !sameOrOverlapping(m, candidate) && !isCloneEntryAllowed(m, candidate, allowSet));
          if (peer !== undefined) {
            localGroups.push([peer, candidate]);
            attached = true;
            break;
          }
        }
      }
      if (!attached) localGroups.push([candidate]);
    }
    for (const members of localGroups) {
      if (members.length >= 2) groups.push({ exactKey, members });
    }
  }

  return groups.sort(
    (x, y) =>
      y.members[0]!.nodeCount - x.members[0]!.nodeCount ||
      y.members.length - x.members.length ||
      compareCodePoints(x.members[0]!.file, y.members[0]!.file) ||
      x.members[0]!.line - y.members[0]!.line,
  );
}

/**
 * Inverted-index near-clone search (`Jaccard >= minSimilarity`, excluding exact matches
 * and high-frequency boilerplate shingles) capped to avoid quadratic explosion on large repos.
 */
export function findNearClonePairsIndexed<T extends CloneCandidateSkeleton>(
  skeletons: readonly T[],
  options: {
    readonly minNodes: number;
    readonly minSimilarity?: number;
    readonly minSizeRatio?: number;
    readonly allowSet?: ReadonlySet<string>;
    readonly maxPairs?: number;
  },
): readonly CloneNearPair<T>[] {
  const minSimilarity = options.minSimilarity ?? 0.85;
  const minSizeRatio = options.minSizeRatio ?? 0.75;
  const maxPairs = options.maxPairs ?? 200;
  const filtered = skeletons.filter(s => s.nodeCount >= options.minNodes && s.shingles.size > 0);
  if (filtered.length < 2) return [];

  const postings = new Map<string, number[]>();
  for (let i = 0; i < filtered.length; i++) {
    for (const gram of filtered[i]!.shingles.keys()) {
      let arr = postings.get(gram);
      if (arr === undefined) {
        arr = [];
        postings.set(gram, arr);
      }
      arr.push(i);
    }
  }

  const pairs: CloneNearPair<T>[] = [];
  const checked = new Set<string>();

  for (let i = 0; i < filtered.length; i++) {
    const a = filtered[i]!;
    const candCounts = new Map<number, number>();
    for (const gram of a.shingles.keys()) {
      const rawList = postings.get(gram);
      if (rawList === undefined) continue;
      const list = rawList.length > 64 ? rawList.slice(0, 64) : rawList;
      for (const j of list) {
        if (j <= i) continue;
        candCounts.set(j, (candCounts.get(j) ?? 0) + 1);
      }
    }

    for (const [j, shared] of candCounts) {
      if (shared < 2) continue;
      const b = filtered[j]!;
      if (a.exactKey === b.exactKey) continue;
      const ratio = Math.min(a.nodeCount, b.nodeCount) / Math.max(a.nodeCount, b.nodeCount);
      if (ratio < minSizeRatio) continue;
      if (sameOrOverlapping(a, b) || isCloneEntryAllowed(a, b, options.allowSet)) continue;
      const pairId = `${i}:${j}`;
      if (checked.has(pairId)) continue;
      checked.add(pairId);
      const similarity = multisetJaccard(a.shingles, b.shingles);
      if (similarity >= minSimilarity) {
        pairs.push({ similarity, a, b });
      }
    }
  }

  pairs.sort(
    (x, y) =>
      y.similarity - x.similarity ||
      y.a.nodeCount + y.b.nodeCount - (x.a.nodeCount + x.b.nodeCount) ||
      compareCodePoints(x.a.file, y.a.file) ||
      x.a.line - y.a.line,
  );
  return pairs.slice(0, maxPairs);
}

export const DEFAULT_CLONE_STEPS: readonly number[] = [80, 70, 60, 50];

/**
 * Returns `true` for repetitive low-entropy template skeletons (e.g., static codegen string arrays)
 * where total shingle count exceeds 10 and a single shingle accounts for more than 65% of occurrences.
 */
export function isLowEntropyTemplateSkeleton(shingles: ReadonlyMap<string, number>): boolean {
  let total = 0;
  let maxSingle = 0;
  for (const count of shingles.values()) {
    total += count;
    if (count > maxSingle) maxSingle = count;
  }
  return total > 10 && maxSingle / total > 0.65;
}

/**
 * Builds a strictly descending progressive clone node-count ladder ending at `floorMinNodes`.
 * Filters `steps` to values `>= floorMinNodes`, steps down by 10 when `floorMinNodes < min(steps)`,
 * and always appends `floorMinNodes` as the final rung.
 */
export function buildProgressiveCloneLadder(steps: readonly number[] | undefined, floorMinNodes: number): readonly number[] {
  const floor = Math.max(1, Math.floor(floorMinNodes));
  const rawSteps = steps !== undefined && steps.length > 0 ? steps : DEFAULT_CLONE_STEPS;
  const dedup = new Set<number>();
  for (const s of rawSteps) {
    if (Number.isInteger(s) && s >= floor) dedup.add(s);
  }
  const ladder = [...dedup].sort((a, b) => b - a);
  if (ladder.length === 0) {
    return [floor];
  }
  let cur = ladder[ladder.length - 1]!;
  while (cur - 10 > floor) {
    cur -= 10;
    ladder.push(cur);
  }
  if (ladder[ladder.length - 1] !== floor) {
    ladder.push(floor);
  }
  return ladder;
}

export interface ProgressiveCloneScanOptions<T extends CloneCandidateSkeleton> {
  readonly mode: 'progressive' | 'all' | 'off';
  readonly steps?: readonly number[];
  readonly floorMinNodes: number;
  readonly nearClonePct: number;
  readonly minSizeRatio?: number;
  readonly allowSet?: ReadonlySet<string>;
  readonly maxPairs?: number;
  readonly filterExactGroup?: (members: readonly T[]) => readonly T[];
  readonly filterNearPair?: (pair: CloneNearPair<T>) => boolean;
}

export interface ProgressiveCloneScanResult<T extends CloneCandidateSkeleton> {
  readonly activeTier: number;
  readonly floorTier: number;
  readonly exactGroups: readonly CloneExactGroup<T>[];
  readonly nearPairs: readonly CloneNearPair<T>[];
}

/**
 * Scans skeletons for exact and near clones using `'progressive'` (descending tier ladder stopping at the
 * first tier with findings), `'all'` (directly at `floorMinNodes`), or `'off'` (empty result).
 * Filters low-entropy template skeletons from near-clone candidates without hiding exact logic clones.
 */
export function scanClonesProgressive<T extends CloneCandidateSkeleton>(
  skeletons: readonly T[],
  options: ProgressiveCloneScanOptions<T>,
): ProgressiveCloneScanResult<T> {
  const floorTier = Math.max(0, Math.floor(options.floorMinNodes));
  if (options.mode === 'off' || floorTier === 0 || skeletons.length < 2) {
    return { activeTier: floorTier, floorTier, exactGroups: [], nearPairs: [] };
  }
  const ladder = options.mode === 'all' ? [floorTier] : buildProgressiveCloneLadder(options.steps, floorTier);
  const nearCandidates = skeletons.filter(s => !isLowEntropyTemplateSkeleton(s.shingles));
  const checkNear = options.nearClonePct < 100;

  for (const tier of ladder) {
    const rawExact = groupExactClones(skeletons, tier, options.allowSet);
    const exactGroups: CloneExactGroup<T>[] = [];
    for (const grp of rawExact) {
      const members = options.filterExactGroup !== undefined ? options.filterExactGroup(grp.members) : grp.members;
      if (members.length >= 2) exactGroups.push({ exactKey: grp.exactKey, members });
    }
    const rawNear = checkNear
      ? findNearClonePairsIndexed(nearCandidates, {
          minNodes: tier,
          minSimilarity: options.nearClonePct / 100,
          ...(options.minSizeRatio !== undefined ? { minSizeRatio: options.minSizeRatio } : {}),
          ...(options.allowSet !== undefined ? { allowSet: options.allowSet } : {}),
          ...(options.maxPairs !== undefined ? { maxPairs: options.maxPairs } : {}),
        })
      : [];
    const nearPairs = options.filterNearPair !== undefined ? rawNear.filter(options.filterNearPair) : rawNear;
    if (options.mode === 'all' || exactGroups.length > 0 || nearPairs.length > 0) {
      return { activeTier: tier, floorTier, exactGroups, nearPairs };
    }
  }
  return { activeTier: floorTier, floorTier, exactGroups: [], nearPairs: [] };
}

export interface ProgressiveBandResult<T> {
  readonly items: readonly T[];
  readonly activeTier: number;
  readonly floorTier: number;
}

/**
 * Selects the highest non-empty severity band from a descending ladder clamped to `floor`.
 * Returns all eligible items (`scoreOf(x) >= floor`) when `progressive` is `false` or empty.
 */
export function selectProgressiveBand<T>(
  items: readonly T[],
  scoreOf: (item: T) => number,
  ladder: readonly number[],
  floor: number,
  progressive: boolean,
): ProgressiveBandResult<T> {
  const floorTier = Math.floor(floor);
  const eligible = items.filter(item => scoreOf(item) >= floorTier);
  if (!progressive || eligible.length === 0) {
    return { items: eligible, activeTier: floorTier, floorTier };
  }
  const dedup = new Set<number>();
  for (const raw of ladder) {
    if (Number.isFinite(raw) && raw >= floorTier) dedup.add(Math.floor(raw));
  }
  dedup.add(floorTier);
  const ordered = [...dedup].sort((a, b) => b - a);
  for (const tier of ordered) {
    const matched = eligible.filter(item => scoreOf(item) >= tier);
    if (matched.length > 0) {
      return { items: matched, activeTier: tier, floorTier };
    }
  }
  return { items: eligible, activeTier: floorTier, floorTier };
}
