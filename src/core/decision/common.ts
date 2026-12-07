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

type WitnessEntry = {
  readonly indices: readonly (number | null)[];
  readonly coveredCount: number;
};

function compareWitnessIndices(
  a: readonly (number | null)[],
  b: readonly (number | null)[],
): number {
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] ?? -1;
    const bi = b[i] ?? -1;
    if (ai !== bi) return ai - bi;
  }
  return 0;
}

function collapseUncoveredSuffixes(
  domains: readonly (readonly CanonValue[])[],
  uncoveredTuples: readonly (readonly number[])[],
): WitnessEntry[] {
  const n = domains.length;
  let remaining: readonly (readonly number[])[] = uncoveredTuples;
  const entries: WitnessEntry[] = [];

  for (let k = 1; k < n && remaining.length > 0; k++) {
    let suffixProd = 1;
    for (let c = k; c < n; c++) suffixProd *= domains[c]!.length;
    if (suffixProd <= 1) continue;

    const groups = new Map<string, (readonly number[])[]>();
    for (const tuple of remaining) {
      const key = tuple.slice(0, k).join(',');
      let bucket = groups.get(key);
      if (bucket === undefined) {
        bucket = [];
        groups.set(key, bucket);
      }
      bucket.push(tuple);
    }

    const nextRemaining: (readonly number[])[] = [];
    for (const group of groups.values()) {
      if (group.length === suffixProd) {
        const generalized: (number | null)[] = group[0]!.slice(0, k);
        while (generalized.length < n) generalized.push(null);
        entries.push({ indices: generalized, coveredCount: suffixProd });
      } else {
        for (const tuple of group) nextRemaining.push(tuple);
      }
    }
    remaining = nextRemaining;
  }

  for (const tuple of remaining) {
    entries.push({ indices: [...tuple], coveredCount: 1 });
  }
  entries.sort((a, b) => compareWitnessIndices(a.indices, b.indices));
  return entries;
}

function diversifyWitnessOrder(
  entries: readonly WitnessEntry[],
  col: number,
  numCols: number,
): WitnessEntry[] {
  if (entries.length <= 1 || col >= numCols) return [...entries];

  const grouped = new Map<number | null, WitnessEntry[]>();
  for (const entry of entries) {
    const key = entry.indices[col] ?? null;
    let bucket = grouped.get(key);
    if (bucket === undefined) {
      bucket = [];
      grouped.set(key, bucket);
    }
    bucket.push(entry);
  }

  const buckets = [...grouped.values()].map((b) => diversifyWitnessOrder(b, col + 1, numCols));
  const out: WitnessEntry[] = [];
  for (let round = 0; ; round++) {
    let pushed = false;
    for (const bucket of buckets) {
      if (round < bucket.length) {
        out.push(bucket[round]!);
        pushed = true;
      }
    }
    if (!pushed) break;
  }
  return out;
}

function formatWitnessEntry(
  paramNames: readonly string[],
  domains: readonly (readonly CanonValue[])[],
  entry: WitnessEntry,
): string {
  const parts: string[] = [];
  for (let i = 0; i < paramNames.length; i++) {
    const idx = entry.indices[i];
    const valStr =
      idx === null || idx === undefined ? '_' : formatCanonValue(domains[i]![idx]!);
    parts.push(`${paramNames[i]!} = ${valStr}`);
  }
  return `(${parts.join(', ')})`;
}

/**
 * Summarizes uncovered index tuples by collapsing fully-uncovered trailing columns to `_`
 * (preserving column 0 concretely) and diversifying samples across leading column values.
 */
export function formatUncoveredWitnesses(
  paramNames: readonly string[],
  domains: readonly (readonly CanonValue[])[],
  uncoveredTuples: readonly (readonly number[])[],
  maxSamples: number = MAX_WITNESS_SAMPLES,
): string {
  const collapsed = collapseUncoveredSuffixes(domains, uncoveredTuples);
  const ordered =
    collapsed.length > maxSamples
      ? diversifyWitnessOrder(collapsed, 0, domains.length)
      : collapsed;
  const selected = ordered.slice(0, maxSamples);
  const coveredByShown = selected.reduce((sum, w) => sum + w.coveredCount, 0);
  const suffix = formatUncoveredSuffix(uncoveredTuples.length, coveredByShown);
  return `${selected.map((w) => formatWitnessEntry(paramNames, domains, w)).join(', ')}${suffix}`;
}

/**
 * Iterates the Cartesian product of `domains` without allocating an array of
 * all combinations in memory. Returns `false` if product exceeds `MAX_PRODUCT_DOMAIN`.
 */
export function forEachTuple(
  domains: readonly (readonly CanonValue[])[],
  callback: (tuple: readonly CanonValue[], indices: readonly number[]) => boolean | void,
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
    if (callback(current, indices) === false) return true;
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
