import { findNearClonePairsIndexed } from '../../core/clone-groups.ts';
import type { FunctionSkeleton, SimilarFunctionPair } from './ast-skeleton.ts';

/**
 * Finds near-duplicate TypeScript AST function skeletons (`Jaccard >= minSimilarity`,
 * excluding exact-key clone groups and allowlisted pairs) using a bounded inverted index.
 */
export function findNearTsClonePairs(
  skeletons: readonly FunctionSkeleton[],
  minNodes: number,
  minSimilarity: number,
  allowlist?: readonly string[] | ReadonlySet<string>,
): readonly SimilarFunctionPair[] {
  const allowSet =
    allowlist === undefined
      ? undefined
      : allowlist instanceof Set
        ? allowlist
        : new Set(allowlist);
  return findNearClonePairsIndexed(skeletons, {
    minNodes,
    minSimilarity,
    minSizeRatio: 0.75,
    allowSet,
    maxPairs: 200,
  });
}
