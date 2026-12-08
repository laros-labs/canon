import { extractFunctionSkeletons, findSimilarFunctionPairs } from '../../src/targets/ts/ast-skeleton.ts';

/**
 * Real implementation bound by `canon_targets::profile_self_clone_pct`, verifying
 * that `extractFunctionSkeletons` + `findSimilarFunctionPairs` scores renamed clones at 100%.
 */
export function profileSelfClonePct(seed: bigint): bigint {
  const n = Number(seed);
  const srcA = `export function computeTax_${n}(amount: number, rate: number): number {
  const scaled = amount * rate;
  if (scaled <= 0) return ${n};
  return scaled + ${n};
}`;
  const srcB = `export function calcFee_${n}(total: number, pct: number): number {
  const mult = total * pct;
  if (mult <= 0) return ${n};
  return mult + ${n};
}`;
  const skeletons = [
    ...extractFunctionSkeletons('a.ts', srcA, 15),
    ...extractFunctionSkeletons('b.ts', srcB, 15),
  ];
  const pairs = findSimilarFunctionPairs(skeletons, { minNodes: 15, minSimilarity: 0.5 });
  const sim = pairs[0]?.similarity ?? 0;
  return BigInt(Math.round(sim * 100));
}
