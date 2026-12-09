import ts from 'typescript';
import { compareCodePoints } from '../../core/tokens.ts';

export interface FunctionSkeleton {
  readonly file: string;
  readonly name: string;
  readonly line: number;
  readonly endLine: number;
  readonly lines: number;
  readonly paramCount: number;
  readonly nodeCount: number;
  readonly exactKey: string;
  readonly shingles: ReadonlyMap<string, number>;
}

export interface SimilarFunctionPair {
  readonly similarity: number;
  readonly a: FunctionSkeleton;
  readonly b: FunctionSkeleton;
}

export interface ExactCloneGroup {
  readonly exactKey: string;
  readonly members: readonly FunctionSkeleton[];
}

export interface SimilaritySearchOptions {
  readonly minNodes?: number;
  readonly minSimilarity?: number;
  readonly minSizeRatio?: number;
  readonly allowlist?: ReadonlySet<string> | readonly string[];
}

const DEFAULT_MIN_NODES = 25;
const DEFAULT_MIN_SIMILARITY = 0.75;
const DEFAULT_MIN_SIZE_RATIO = 0.65;
const SHINGLE_WIDTH = 4;

function isNestedFunctionNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isMethodDeclaration(node)
  );
}

function collectSkeletonTokens(body: ts.ConciseBody): readonly string[] {
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    tokens.push(ts.SyntaxKind[node.kind] ?? String(node.kind));
    ts.forEachChild(node, (child) => {
      if (ts.isTypeNode(child)) return;
      if (child !== body && isNestedFunctionNode(child)) {
        tokens.push('FN_CHILD');
        return;
      }
      visit(child);
    });
  };
  visit(body);
  return tokens;
}

function buildShingles(tokens: readonly string[], width = SHINGLE_WIDTH): ReadonlyMap<string, number> {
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

function extractNamedFunctionTarget(
  node: ts.Node,
  sf: ts.SourceFile,
): { readonly name: string; readonly paramCount: number; readonly body: ts.ConciseBody } | null {
  if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body !== undefined && node.name !== undefined) {
    return {
      name: node.name.getText(sf),
      paramCount: node.parameters.length,
      body: node.body,
    };
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return {
      name: node.name.text,
      paramCount: node.initializer.parameters.length,
      body: node.initializer.body,
    };
  }
  return null;
}

/**
 * Extracts identifier-erased AST syntax-kind skeletons for all named functions,
 * methods, and arrow/function bindings in a TypeScript source file.
 */
export function extractFunctionSkeletons(
  filePath: string,
  content: string,
  minNodes = DEFAULT_MIN_NODES,
): readonly FunctionSkeleton[] {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const skeletons: FunctionSkeleton[] = [];

  const walk = (node: ts.Node): void => {
    const target = extractNamedFunctionTarget(node, sf);
    if (target !== null) {
      const tokens = collectSkeletonTokens(target.body);
      if (tokens.length >= minNodes) {
        const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
        const endLine = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
        skeletons.push({
          file: filePath,
          name: target.name,
          line,
          endLine,
          lines: endLine - line + 1,
          paramCount: target.paramCount,
          nodeCount: tokens.length,
          exactKey: tokens.join(','),
          shingles: buildShingles(tokens),
        });
      }
    }
    ts.forEachChild(node, walk);
  };

  walk(sf);
  return skeletons;
}

function toAllowSet(allowlist?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> | undefined {
  if (allowlist === undefined) return undefined;
  return allowlist instanceof Set ? allowlist : new Set(allowlist);
}

/** Returns `true` when `(a, b)` matches any entry in `allowlist` (`"fnA|fnB"`, `"fileA::fnA|fileB::fnB"`, or single symbol). */
export function isClonePairAllowed(
  a: Pick<FunctionSkeleton, 'file' | 'name'>,
  b: Pick<FunctionSkeleton, 'file' | 'name'>,
  allowlist?: ReadonlySet<string> | readonly string[],
): boolean {
  const set = toAllowSet(allowlist);
  if (set === undefined || set.size === 0) return false;
  const qa = `${a.file}::${a.name}`;
  const qb = `${b.file}::${b.name}`;
  return (
    set.has(`${a.name}|${b.name}`) ||
    set.has(`${b.name}|${a.name}`) ||
    set.has(`${qa}|${qb}`) ||
    set.has(`${qb}|${qa}`) ||
    set.has(a.name) ||
    set.has(b.name) ||
    set.has(qa) ||
    set.has(qb)
  );
}

function sameOrOverlapping(a: FunctionSkeleton, b: FunctionSkeleton): boolean {
  return a.file === b.file && !(a.endLine < b.line || b.endLine < a.line);
}

function sortSimilarPairs(pairs: SimilarFunctionPair[]): SimilarFunctionPair[] {
  return pairs.sort(
    (x, y) =>
      y.similarity - x.similarity ||
      y.a.nodeCount + y.b.nodeCount - (x.a.nodeCount + x.b.nodeCount) ||
      compareCodePoints(x.a.file, y.a.file) ||
      x.a.line - y.a.line,
  );
}

/**
 * Groups exact identifier-erased AST clones (`exactKey` buckets) in linear time,
 * filtering overlapping/allowlisted members per anchor so large clone families produce one group.
 */
export function findExactCloneGroups(
  skeletons: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly ExactCloneGroup[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const allowSet = toAllowSet(options.allowlist);
  const buckets = new Map<string, FunctionSkeleton[]>();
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
  const groups: ExactCloneGroup[] = [];
  for (const [exactKey, bucket] of buckets.entries()) {
    if (bucket.length < 2) continue;
    bucket.sort((x, y) => compareCodePoints(x.file, y.file) || x.line - y.line);
    const localGroups: FunctionSkeleton[][] = [];
    for (const candidate of bucket) {
      let attached = false;
      for (const grp of localGroups) {
        const anchor = grp[0]!;
        if (!sameOrOverlapping(anchor, candidate) && !isClonePairAllowed(anchor, candidate, allowSet)) {
          if (hasAllow && attached && grp.length > 1) continue;
          grp.push(candidate);
          attached = true;
          if (!hasAllow) break;
        }
      }
      if (!attached && hasAllow) {
        for (const grp of localGroups) {
          const peer = grp.slice(1).find((m) => !sameOrOverlapping(m, candidate) && !isClonePairAllowed(m, candidate, allowSet));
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
 * Finds disjoint function pairs whose identifier-erased AST skeletons meet the
 * configured size-ratio and similarity thresholds (linear anchor pairs per exact-clone bucket,
 * and size-bounded search for near-clones).
 */
export function findSimilarFunctionPairs(
  skeletons: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly SimilarFunctionPair[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minSizeRatio = options.minSizeRatio ?? DEFAULT_MIN_SIZE_RATIO;
  const allowSet = toAllowSet(options.allowlist);
  const filtered = skeletons.filter((s) => s.nodeCount >= minNodes);
  const pairs: SimilarFunctionPair[] = [];

  if (minSimilarity >= 1.0) {
    for (const group of findExactCloneGroups(skeletons, options)) {
      const anchor = group.members[0]!;
      for (let i = 1; i < group.members.length; i++) {
        pairs.push({ similarity: 1, a: anchor, b: group.members[i]! });
      }
    }
    return sortSimilarPairs(pairs);
  }

  const sorted = [...filtered].sort((x, y) => x.nodeCount - y.nodeCount);
  const effRatio = Math.max(minSizeRatio, minSimilarity);
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i]!;
    for (let j = i + 1; j < sorted.length; j++) {
      const b = sorted[j]!;
      const ratio = a.nodeCount / b.nodeCount;
      if (ratio < effRatio) break;
      if (sameOrOverlapping(a, b) || isClonePairAllowed(a, b, allowSet)) continue;
      const similarity = a.exactKey === b.exactKey ? 1 : multisetJaccard(a.shingles, b.shingles);
      if (similarity >= minSimilarity) {
        pairs.push({ similarity, a, b });
      }
    }
  }

  return sortSimilarPairs(pairs);
}

/**
 * Matches changed-function `queries` against a full workspace `corpus` using `exactKey`
 * buckets or `nodeCount`-sorted binary-search bounds (avoiding full `O(N^2)` corpus scans).
 */
export function findSimilarFunctionsAgainstCorpus(
  queries: readonly FunctionSkeleton[],
  corpus: readonly FunctionSkeleton[],
  options: SimilaritySearchOptions = {},
): readonly SimilarFunctionPair[] {
  const minNodes = options.minNodes ?? DEFAULT_MIN_NODES;
  const minSimilarity = options.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const minSizeRatio = options.minSizeRatio ?? DEFAULT_MIN_SIZE_RATIO;
  const allowSet = toAllowSet(options.allowlist);
  const filteredQueries = queries.filter((s) => s.nodeCount >= minNodes);
  const filteredCorpus = corpus.filter((s) => s.nodeCount >= minNodes);
  if (filteredQueries.length === 0 || filteredCorpus.length === 0) return [];

  const pairs: SimilarFunctionPair[] = [];
  const seen = new Set<string>();
  const recordIfUnique = (a: FunctionSkeleton, b: FunctionSkeleton, similarity: number): void => {
    const idA = `${a.file}:${a.line}:${a.name}`;
    const idB = `${b.file}:${b.line}:${b.name}`;
    const pairKey = compareCodePoints(idA, idB) <= 0 ? `${idA}|${idB}` : `${idB}|${idA}`;
    if (seen.has(pairKey)) return;
    seen.add(pairKey);
    pairs.push({ similarity, a, b });
  };

  if (minSimilarity >= 1.0) {
    const buckets = new Map<string, FunctionSkeleton[]>();
    for (const c of filteredCorpus) {
      let arr = buckets.get(c.exactKey);
      if (arr === undefined) {
        arr = [];
        buckets.set(c.exactKey, arr);
      }
      arr.push(c);
    }
    for (const q of filteredQueries) {
      for (const c of buckets.get(q.exactKey) ?? []) {
        if (sameOrOverlapping(q, c) || isClonePairAllowed(q, c, allowSet)) continue;
        recordIfUnique(q, c, 1);
      }
    }
    return sortSimilarPairs(pairs);
  }

  const sortedCorpus = [...filteredCorpus].sort((x, y) => x.nodeCount - y.nodeCount);
  const effRatio = Math.max(minSizeRatio, minSimilarity);
  for (const q of filteredQueries) {
    const minC = Math.floor(q.nodeCount * effRatio);
    let lo = 0;
    let hi = sortedCorpus.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sortedCorpus[mid]!.nodeCount < minC) lo = mid + 1;
      else hi = mid;
    }
    for (let j = lo; j < sortedCorpus.length; j++) {
      const c = sortedCorpus[j]!;
      const ratio = Math.min(q.nodeCount, c.nodeCount) / Math.max(q.nodeCount, c.nodeCount);
      if (c.nodeCount > q.nodeCount && ratio < effRatio) break;
      if (ratio < minSizeRatio) continue;
      if (sameOrOverlapping(q, c) || isClonePairAllowed(q, c, allowSet)) continue;
      const similarity = q.exactKey === c.exactKey ? 1 : multisetJaccard(q.shingles, c.shingles);
      if (similarity >= minSimilarity) {
        recordIfUnique(q, c, similarity);
      }
    }
  }

  return sortSimilarPairs(pairs);
}
