/**
 * Pure Type-3 / pipeline clone detection engine for `W515`:
 * 1. Sub-block / compound-stage shingling (reusing `scanClonesProgressive`).
 * 2. Shared-upstream API call-sequence alignment (ordered LCS containment).
 * 3. Thin-plugin / sibling-adapter hook budgets across sibling directories.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { classifyPipelineClone } from './canon_guardrails.rules.canon.ts';
import { isCloneEntryAllowed, scanClonesProgressive, selectProgressiveBand, type CloneCandidateSkeleton } from './clone-groups.ts';
import { shouldUseProgressiveBands, type HygieneConfig } from './config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';
import { attachCloneMembers } from './hygiene-ratchet.ts';
import { toPosixPath } from './paths.ts';
import { compareCodePoints } from './tokens.ts';

export interface SubBlockCloneSkeleton extends CloneCandidateSkeleton {
  readonly parentName: string;
}

export interface PipelineFunctionProfile {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly nodeCount: number;
  readonly isExportedHook: boolean;
  readonly siblingGroupKey: string | null;
  readonly upstreamCalls: readonly string[];
}

export interface PipelineCloneOptions {
  readonly subBlocks: readonly SubBlockCloneSkeleton[];
  readonly pipelineProfiles: readonly PipelineFunctionProfile[];
  readonly matchedFuncPairs: ReadonlySet<string>;
  readonly hygiene: HygieneConfig;
  readonly severity: 'warning' | 'error';
  readonly nearClonePct: number;
  readonly allowSet?: ReadonlySet<string>;
}

const SUBBLOCK_STEPS: readonly number[] = [120, 90, 75, 60];
const SUBBLOCK_FLOOR = 60;
const HOOK_NODE_BUDGET = 150;
const SEQ_BAND_LADDER: readonly number[] = [95, 88, 80];
const SEQ_BAND_FLOOR = 75;

/** Symmetric pair key identifying two functions `(fileA::nameA, fileB::nameB)`. */
export function canonicalFuncPairKey(fileA: string, nameA: string, fileB: string, nameB: string): string {
  const a = `${toPosixPath(fileA)}::${nameA}`;
  const b = `${toPosixPath(fileB)}::${nameB}`;
  return compareCodePoints(a, b) <= 0 ? `${a}|${b}` : `${b}|${a}`;
}

function parentDir(file: string): string {
  const norm = toPosixPath(file);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

/** Deterministic two-row DP ordered longest common subsequence length. */
export function computeOrderedLcsLength(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  let cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const ai = a[i - 1]!;
    cur[0] = 0;
    for (let j = 1; j <= b.length; j++) {
      if (ai === b[j - 1]) {
        cur[j] = prev[j - 1]! + 1;
      } else {
        const up = prev[j]!;
        const left = cur[j - 1]!;
        cur[j] = up >= left ? up : left;
      }
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  return prev[b.length]!;
}

function countDistinctShared(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const shared = new Set<string>();
  for (const item of b) {
    if (setA.has(item)) shared.add(item);
  }
  return shared.size;
}

interface SequenceCandidate {
  readonly kind: 'pipeline_upstream_seq_w515' | 'pipeline_sibling_hook_w515';
  readonly a: PipelineFunctionProfile;
  readonly b: PipelineFunctionProfile;
  readonly lcsLen: number;
  readonly distinctShared: number;
  readonly containmentPct: number;
}

function formatMemberPeers<T extends CloneCandidateSkeleton>(members: readonly T[]): string {
  return members
    .slice(1, 4)
    .map(m => `"${m.name}" in "${m.file}:${m.line}"`)
    .join(', ');
}

export interface EmitCloneScanOptions<T extends CloneCandidateSkeleton> {
  readonly result: {
    readonly activeTier: number;
    readonly floorTier: number;
    readonly exactGroups: readonly { readonly exactKey: string; readonly members: readonly T[] }[];
    readonly nearPairs: readonly { readonly similarity: number; readonly a: T; readonly b: T }[];
  };
  readonly exactLabel: string;
  readonly nearLabel: string;
  readonly tierPrefix?: string;
  readonly severity: 'warning' | 'error';
  readonly onExactGroup?: (members: readonly T[]) => void;
  readonly onNearPair?: (a: T, b: T) => void;
}

/** Shared W515 diagnostic emitter for function-level and sub-block clone scans. */
export function emitCloneScanDiagnostics<T extends CloneCandidateSkeleton>(options: EmitCloneScanOptions<T>): Diagnostic[] {
  const { result, exactLabel, nearLabel, severity } = options;
  const prefix = options.tierPrefix ?? '';
  const tierNote =
    result.activeTier > result.floorTier
      ? ` [${prefix}tier >= ${result.activeTier} nodes, floor ${result.floorTier}]`
      : prefix.length > 0
        ? ` [${prefix.trim()}]`
        : '';
  const out: Diagnostic[] = [];
  for (const group of result.exactGroups) {
    const anchor = group.members[0]!;
    options.onExactGroup?.(group.members);
    const peers = formatMemberPeers(group.members);
    const message =
      group.members.length === 2
        ? `${exactLabel} (${anchor.nodeCount} nodes)${tierNote}: "${anchor.name}" in "${anchor.file}:${anchor.line}" matches ${peers}.`
        : `${exactLabel} (${anchor.nodeCount} nodes, ${group.members.length} occurrences)${tierNote}: "${anchor.name}" in "${anchor.file}:${anchor.line}" matches ${peers}${group.members.length > 4 ? `, and ${group.members.length - 4} more` : ''}.`;
    out.push(
      attachCloneMembers(
        makeDiagnostic(
          'W515',
          anchor.file,
          makeSpan({ line: anchor.line, col: 1, offset: 0 }, { line: anchor.endLine, col: 1, offset: 0 }),
          message,
          { severity },
        ),
        group.members.map(m => `${m.file}::${m.name}`),
      ),
    );
  }
  for (const pair of result.nearPairs) {
    options.onNearPair?.(pair.a, pair.b);
    const pct = Math.round(pair.similarity * 100);
    out.push(
      attachCloneMembers(
        makeDiagnostic(
          'W515',
          pair.a.file,
          makeSpan({ line: pair.a.line, col: 1, offset: 0 }, { line: pair.a.endLine, col: 1, offset: 0 }),
          `${nearLabel} (${pct}% similar, ${pair.a.nodeCount}/${pair.b.nodeCount} nodes)${tierNote}: "${pair.a.name}" in "${pair.a.file}:${pair.a.line}" resembles "${pair.b.name}" in "${pair.b.file}:${pair.b.line}".`,
          { severity },
        ),
        [`${pair.a.file}::${pair.a.name}`, `${pair.b.file}::${pair.b.name}`],
      ),
    );
  }
  return out;
}

function isSubBlockPairAllowed(a: SubBlockCloneSkeleton, b: SubBlockCloneSkeleton, allowSet: ReadonlySet<string> | undefined): boolean {
  if (allowSet === undefined || allowSet.size === 0) return false;
  return (
    isCloneEntryAllowed(a, b, allowSet) ||
    isCloneEntryAllowed({ file: a.file, name: a.parentName }, { file: b.file, name: b.parentName }, allowSet)
  );
}

function filterOutMatchedSubBlockGroup(
  members: readonly SubBlockCloneSkeleton[],
  matchedFuncPairs: ReadonlySet<string>,
  allowSet: ReadonlySet<string> | undefined,
): readonly SubBlockCloneSkeleton[] {
  if (members.length < 2) return members;
  const kept: SubBlockCloneSkeleton[] = [];
  for (const cand of members) {
    if (kept.length === 0) {
      kept.push(cand);
      continue;
    }
    const anchor = kept[0]!;
    const key = canonicalFuncPairKey(anchor.file, anchor.parentName, cand.file, cand.parentName);
    if (!matchedFuncPairs.has(key) && !isSubBlockPairAllowed(anchor, cand, allowSet)) {
      kept.push(cand);
    }
  }
  return kept;
}

function enclosesBlock(outer: SubBlockCloneSkeleton, inner: SubBlockCloneSkeleton): boolean {
  return outer.file === inner.file && outer.line <= inner.line && outer.endLine >= inner.endLine;
}

function isStrictSubBlockPairMatch(
  pA: SubBlockCloneSkeleton,
  pB: SubBlockCloneSkeleton,
  cA: SubBlockCloneSkeleton,
  cB: SubBlockCloneSkeleton,
): boolean {
  const sameOrient = enclosesBlock(pA, cA) && enclosesBlock(pB, cB);
  const swapOrient = enclosesBlock(pA, cB) && enclosesBlock(pB, cA);
  if (!sameOrient && !swapOrient) return false;
  const strictSame = sameOrient && (pA.line < cA.line || pA.endLine > cA.endLine || pB.line < cB.line || pB.endLine > cB.endLine);
  const strictSwap = swapOrient && (pA.line < cB.line || pA.endLine > cB.endLine || pB.line < cA.line || pB.endLine > cA.endLine);
  return strictSame || strictSwap;
}

function suppressNestedSubBlockClones(res: ReturnType<typeof scanClonesProgressive<SubBlockCloneSkeleton>>) {
  const allPairs: Array<[SubBlockCloneSkeleton, SubBlockCloneSkeleton]> = [];
  for (const g of res.exactGroups) {
    for (let i = 0; i < g.members.length; i++) {
      for (let j = i + 1; j < g.members.length; j++) allPairs.push([g.members[i]!, g.members[j]!]);
    }
  }
  for (const p of res.nearPairs) allPairs.push([p.a, p.b]);
  const isChildOfAny = (cA: SubBlockCloneSkeleton, cB: SubBlockCloneSkeleton): boolean =>
    allPairs.some(([pA, pB]) => isStrictSubBlockPairMatch(pA, pB, cA, cB));

  const exactGroups = res.exactGroups
    .map(g => {
      const anchor = g.members[0]!;
      const kept = [anchor, ...g.members.slice(1).filter(m => !isChildOfAny(anchor, m))];
      return { exactKey: g.exactKey, members: kept };
    })
    .filter(g => g.members.length >= 2);
  const nearPairs = res.nearPairs.filter(p => !isChildOfAny(p.a, p.b));
  return { ...res, exactGroups, nearPairs };
}

function detectSubBlockClones(options: PipelineCloneOptions): Diagnostic[] {
  if (options.subBlocks.length < 2) return [];
  const rawRes = scanClonesProgressive(options.subBlocks, {
    mode: shouldUseProgressiveBands(options.hygiene) ? 'progressive' : 'all',
    steps: SUBBLOCK_STEPS,
    floorMinNodes: SUBBLOCK_FLOOR,
    nearClonePct: options.nearClonePct,
    minSizeRatio: 0.7,
    ...(options.allowSet !== undefined ? { allowSet: options.allowSet } : {}),
    filterExactGroup: members => filterOutMatchedSubBlockGroup(members, options.matchedFuncPairs, options.allowSet),
    filterNearPair: pair =>
      !options.matchedFuncPairs.has(canonicalFuncPairKey(pair.a.file, pair.a.parentName, pair.b.file, pair.b.parentName)) &&
      !isSubBlockPairAllowed(pair.a, pair.b, options.allowSet),
  });
  const result = suppressNestedSubBlockClones(rawRes);
  return emitCloneScanDiagnostics({
    result,
    exactLabel: 'Duplicate compound stage',
    nearLabel: 'Near-duplicate compound stage',
    tierPrefix: 'sub-block ',
    severity: options.severity,
  });
}

function clusterSequenceCandidates(items: readonly SequenceCandidate[], tierNote: string, severity: 'warning' | 'error'): Diagnostic[] {
  const byKind = new Map<SequenceCandidate['kind'], SequenceCandidate[]>();
  for (const c of items) {
    const arr = byKind.get(c.kind) ?? [];
    arr.push(c);
    byKind.set(c.kind, arr);
  }
  const diags: Diagnostic[] = [];
  for (const [kind, kindItems] of byKind) {
    const nodeByKey = new Map<string, PipelineFunctionProfile>();
    const adj = new Map<string, Set<string>>();
    const edgeByPair = new Map<string, SequenceCandidate>();
    const addEdge = (k1: string, k2: string, c: SequenceCandidate): void => {
      let s1 = adj.get(k1);
      if (s1 === undefined) adj.set(k1, (s1 = new Set()));
      s1.add(k2);
      let s2 = adj.get(k2);
      if (s2 === undefined) adj.set(k2, (s2 = new Set()));
      s2.add(k1);
      edgeByPair.set(compareCodePoints(k1, k2) <= 0 ? `${k1}|${k2}` : `${k2}|${k1}`, c);
    };
    for (const c of kindItems) {
      const ka = `${c.a.file}::${c.a.name}`;
      const kb = `${c.b.file}::${c.b.name}`;
      nodeByKey.set(ka, c.a);
      nodeByKey.set(kb, c.b);
      addEdge(ka, kb, c);
    }
    const visited = new Set<string>();
    const clusters: Array<{ members: PipelineFunctionProfile[]; edges: SequenceCandidate[]; best: SequenceCandidate }> = [];
    for (const startKey of [...nodeByKey.keys()].sort(compareCodePoints)) {
      if (visited.has(startKey)) continue;
      const queue = [startKey];
      visited.add(startKey);
      const compKeys: string[] = [];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        compKeys.push(cur);
        for (const nxt of adj.get(cur) ?? []) {
          if (!visited.has(nxt)) {
            visited.add(nxt);
            queue.push(nxt);
          }
        }
      }
      const members = compKeys
        .map(k => nodeByKey.get(k)!)
        .sort((x, y) => compareCodePoints(x.file, y.file) || x.line - y.line || compareCodePoints(x.name, y.name));
      const edges: SequenceCandidate[] = [];
      for (let i = 0; i < compKeys.length; i++) {
        for (let j = i + 1; j < compKeys.length; j++) {
          const ka = compKeys[i]!;
          const kb = compKeys[j]!;
          const e = edgeByPair.get(compareCodePoints(ka, kb) <= 0 ? `${ka}|${kb}` : `${kb}|${ka}`);
          if (e !== undefined) edges.push(e);
        }
      }
      const best = [...edges].sort((x, y) => y.containmentPct - x.containmentPct || y.lcsLen - x.lcsLen)[0]!;
      clusters.push({ members, edges, best });
    }
    clusters.sort(
      (x, y) =>
        y.best.containmentPct - x.best.containmentPct ||
        y.best.lcsLen - x.best.lcsLen ||
        y.members.length - x.members.length ||
        compareCodePoints(x.members[0]!.file, y.members[0]!.file) ||
        x.members[0]!.line - y.members[0]!.line,
    );
    for (const cl of clusters) {
      const a = cl.members[0]!;
      const c = cl.best;
      let message: string;
      if (cl.members.length === 2) {
        const b = cl.members[1]!;
        message =
          kind === 'pipeline_upstream_seq_w515'
            ? `Shared upstream call sequence (LCS ${c.lcsLen}, ${c.distinctShared} distinct, ${c.containmentPct}% containment)${tierNote}: "${a.name}" in "${a.file}:${a.line}" aligns with "${b.name}" in "${b.file}:${b.line}". Extract a shared template helper.`
            : `Oversized sibling adapter hooks (LCS ${c.lcsLen}, ${c.distinctShared} distinct, ${c.containmentPct}% containment, ${a.nodeCount}/${b.nodeCount} nodes)${tierNote}: "${a.name}" in "${a.file}:${a.line}" aligns with "${b.name}" in "${b.file}:${b.line}". Move shared orchestration into a base helper.`;
      } else {
        const peers = cl.members
          .slice(1, 4)
          .map(m => `"${m.name}" in "${m.file}:${m.line}"`)
          .join(', ');
        const more = cl.members.length > 4 ? `, and ${cl.members.length - 4} more` : '';
        message =
          kind === 'pipeline_upstream_seq_w515'
            ? `Shared upstream call sequence (${cl.members.length} functions, up to LCS ${c.lcsLen}, ${c.distinctShared} distinct, ${c.containmentPct}% containment)${tierNote}: "${a.name}" in "${a.file}:${a.line}" aligns with ${peers}${more}. Extract a shared template helper.`
            : `Oversized sibling adapter hooks (${cl.members.length} hooks, up to LCS ${c.lcsLen}, ${c.distinctShared} distinct, ${c.containmentPct}% containment)${tierNote}: "${a.name}" in "${a.file}:${a.line}" aligns with ${peers}${more}. Move shared orchestration into a base helper.`;
      }
      diags.push(
        attachCloneMembers(
          makeDiagnostic('W515', a.file, makeSpan({ line: a.line, col: 1, offset: 0 }, { line: a.endLine, col: 1, offset: 0 }), message, {
            severity,
          }),
          cl.members.map(m => `${m.file}::${m.name}`),
        ),
      );
    }
  }
  return diags;
}

function detectSequenceAndSiblingClones(options: PipelineCloneOptions): Diagnostic[] {
  const profiles = [...options.pipelineProfiles].sort(
    (a, b) => compareCodePoints(a.file, b.file) || a.line - b.line || compareCodePoints(a.name, b.name),
  );
  if (profiles.length < 2) return [];
  const candidates: SequenceCandidate[] = [];

  for (let i = 0; i < profiles.length; i++) {
    const a = profiles[i]!;
    if (a.upstreamCalls.length < 4) continue;
    const dirA = parentDir(a.file);
    for (let j = i + 1; j < profiles.length; j++) {
      const b = profiles[j]!;
      if (b.upstreamCalls.length < 4) continue;
      if (a.file === b.file && !(a.endLine < b.line || b.endLine < a.line)) continue;
      if (isCloneEntryAllowed(a, b, options.allowSet)) continue;

      const pairKey = canonicalFuncPairKey(a.file, a.name, b.file, b.name);
      if (options.matchedFuncPairs.has(pairKey)) continue;

      const minLen = Math.min(a.upstreamCalls.length, b.upstreamCalls.length);
      const isSiblingHooks =
        a.siblingGroupKey !== null &&
        a.siblingGroupKey === b.siblingGroupKey &&
        parentDir(b.file) !== dirA &&
        a.isExportedHook &&
        b.isExportedHook;
      const hooksOverBudget = a.nodeCount >= HOOK_NODE_BUDGET && b.nodeCount >= HOOK_NODE_BUDGET;
      if (minLen < 6 && !(isSiblingHooks && hooksOverBudget)) continue;

      const lcsLen = computeOrderedLcsLength(a.upstreamCalls, b.upstreamCalls);
      const distinctShared = countDistinctShared(a.upstreamCalls, b.upstreamCalls);
      const containmentPct = Math.floor((lcsLen * 100) / minLen);
      const effLcs = minLen >= 6 ? lcsLen : Math.min(lcsLen, 5);
      const verdict = classifyPipelineClone(
        isSiblingHooks && hooksOverBudget ? 'clone_sibling_over_budget' : 'clone_general',
        effLcs,
        distinctShared,
        containmentPct,
      );
      if (verdict === 'pipeline_upstream_seq_w515' || verdict === 'pipeline_sibling_hook_w515') {
        candidates.push({ kind: verdict, a, b, lcsLen, distinctShared, containmentPct });
      }
    }
  }

  if (candidates.length === 0) return [];
  const band = selectProgressiveBand(
    candidates,
    c => c.containmentPct,
    SEQ_BAND_LADDER,
    SEQ_BAND_FLOOR,
    shouldUseProgressiveBands(options.hygiene),
  );
  const tierNote = band.activeTier > band.floorTier ? ` [tier >= ${band.activeTier}%, floor ${band.floorTier}%]` : '';
  return clusterSequenceCandidates(band.items, tierNote, options.severity);
}

/** Runs all 3 Type-3 / pipeline clone detectors and returns deterministic `W515` diagnostics. */
export function scanPipelineClones(options: PipelineCloneOptions): readonly Diagnostic[] {
  return [...detectSubBlockClones(options), ...detectSequenceAndSiblingClones(options)];
}
