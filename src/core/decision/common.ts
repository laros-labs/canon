import type { Expr } from '../ast.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import type { AreaEnv } from '../env.ts';
import { formatCanonValue, type CanonValue } from '../evaluator.ts';
import type { SemType } from '../types.ts';

export const MAX_PRODUCT_DOMAIN = 65_536;
export const MAX_WITNESS_SAMPLES = 5;

export type CollectedMatch = {
  readonly expr: Extract<Expr, { kind: 'match' }>;
  readonly scrutineeType: SemType;
  readonly area: AreaEnv;
};

export interface OverlapWitness {
  readonly first: number;
  readonly second: number;
  readonly witness: string;
}

function spansOverlap(a: Span, b: Span): boolean {
  return a.start.offset < b.end.offset && b.start.offset < a.end.offset;
}

export function hasPriorErrorInSpan(
  span: Span,
  file: string,
  existingDiags: readonly Diagnostic[],
): boolean {
  for (const d of existingDiags) {
    if (d.file !== file) continue;
    if (d.severity !== 'error') continue;
    if (d.code === 'E305') continue;
    if (spansOverlap(d.span, span)) return true;
  }
  return false;
}

export function formatTupleWitness(
  paramNames: readonly string[],
  tuple: readonly CanonValue[],
): string {
  const parts: string[] = [];
  for (let i = 0; i < paramNames.length; i++) {
    parts.push(`${paramNames[i]!} = ${formatCanonValue(tuple[i]!)}`);
  }
  return `(${parts.join(', ')})`;
}

export function buildParamEnv(
  paramNames: readonly string[],
  tuple: readonly CanonValue[],
): Map<string, CanonValue> {
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < paramNames.length; i++) {
    env.set(paramNames[i]!, tuple[i]!);
  }
  return env;
}

export function recordOverlaps(
  matched: readonly number[],
  overlapWitnesses: Map<string, OverlapWitness>,
  witness: string,
): void {
  for (let a = 0; a < matched.length; a++) {
    for (let b = a + 1; b < matched.length; b++) {
      const first = matched[a]!;
      const second = matched[b]!;
      const key = `${first}:${second}`;
      if (!overlapWitnesses.has(key)) {
        overlapWitnesses.set(key, { first, second, witness });
      }
    }
  }
}

export function formatUncoveredSuffix(uncoveredCount: number, sampleCount: number): string {
  return uncoveredCount > sampleCount ? `, ... (${uncoveredCount} total)` : '';
}

/**
 * Iterates the Cartesian product of `domains` without allocating an array of
 * all combinations in memory. Returns `false` if product exceeds `MAX_PRODUCT_DOMAIN`.
 */
export function forEachTuple(
  domains: readonly (readonly CanonValue[])[],
  callback: (tuple: readonly CanonValue[]) => boolean | void,
): boolean {
  let prod = 1;
  for (const dom of domains) {
    prod *= dom.length;
    if (prod > MAX_PRODUCT_DOMAIN) return false;
  }
  if (prod === 0) return true;

  const k = domains.length;
  const indices = new Array<number>(k).fill(0);
  const current = domains.map((d) => d[0]!);

  while (true) {
    if (callback(current) === false) return true;
    let pos = k - 1;
    while (pos >= 0) {
      indices[pos]! += 1;
      if (indices[pos]! < domains[pos]!.length) {
        current[pos] = domains[pos]![indices[pos]!]!;
        break;
      }
      indices[pos] = 0;
      current[pos] = domains[pos]![0]!;
      pos -= 1;
    }
    if (pos < 0) break;
  }
  return true;
}
