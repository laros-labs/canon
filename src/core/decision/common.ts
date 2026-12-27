import type { Expr } from '../ast.ts';
import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { enumerateFiniteValues, formatCanonValue, type CanonValue } from '../evaluator.ts';
import type { SemType } from '../types.ts';

/** Resolves the file for `span` and returns `null` when a prior error overlaps `span`. */
export function beginDecisionCheck(
  span: Span,
  area: AreaEnv,
  existingDiags: readonly Diagnostic[],
): string | null {
  const file = fileForSpan(area, span);
  return hasPriorErrorInSpan(span, file, existingDiags) ? null : file;
}

/** Enumerates a finite decision domain under `MAX_PRODUCT_DOMAIN` and `maxSetElem`. */
export function enumerateDecisionDomain(
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  maxSetElem: number,
  allowOpaqueLeaf = false,
): readonly CanonValue[] | null {
  return enumerateFiniteValues(type, area, program, { allowOpaqueLeaf, maxSize: MAX_PRODUCT_DOMAIN, maxSetElem });
}

/** Emits an `E306` diagnostic for an unenumerable decision domain. */
export function reportUnenumerableDomain(diags: Diagnostic[], file: string, span: Span, areaName: string, message: string): void {
  addDiag(diags, 'E306', file, span, message, { area: areaName });
}

export const MAX_PRODUCT_DOMAIN = 65_536;
export const MAX_WITNESS_SAMPLES = 5;
export const MAX_OVERLAP_DIAGNOSTICS = 8;

export interface GroupedOverlap {
  readonly first: number;
  readonly second: number;
  readonly witness: string;
  readonly extraFirstCount: number;
}

export type CollectedMatch = { readonly expr: Extract<Expr, { kind: 'match' }>; readonly scrutineeType: SemType; readonly area: AreaEnv };

export interface OverlapWitness {
  readonly first: number;
  readonly second: number;
  readonly witness: string;
}

function spansOverlap(a: Span, b: Span): boolean {
  return a.start.offset < b.end.offset && b.start.offset < a.end.offset;
}

export function hasPriorErrorInSpan(span: Span, file: string, existingDiags: readonly Diagnostic[]): boolean {
  for (const d of existingDiags) {
    if (d.file !== file) continue;
    if (d.severity !== 'error') continue;
    if (d.code === 'E305') continue;
    if (spansOverlap(d.span, span)) return true;
  }
  return false;
}

export function formatTupleWitness(paramNames: readonly string[], tuple: readonly CanonValue[]): string {
  const parts: string[] = [];
  for (let i = 0; i < paramNames.length; i++) {
    parts.push(`${paramNames[i]!} = ${formatCanonValue(tuple[i]!)}`);
  }
  return `(${parts.join(', ')})`;
}

export function buildParamEnv(paramNames: readonly string[], tuple: readonly CanonValue[]): Map<string, CanonValue> {
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < paramNames.length; i++) {
    env.set(paramNames[i]!, tuple[i]!);
  }
  return env;
}

export function recordOverlaps(matched: readonly number[], overlapWitnesses: Map<string, OverlapWitness>, witness: string): void {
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

type WitnessEntry = { readonly indices: readonly (number | null)[]; readonly coveredCount: number };

function compareWitnessIndices(a: readonly (number | null)[], b: readonly (number | null)[]): number {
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

function diversifyWitnessOrder(entries: readonly WitnessEntry[], col: number, numCols: number): WitnessEntry[] {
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

  const buckets = [...grouped.values()].map(b => diversifyWitnessOrder(b, col + 1, numCols));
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

function formatWitnessEntry(paramNames: readonly string[], domains: readonly (readonly CanonValue[])[], entry: WitnessEntry): string {
  const parts: string[] = [];
  for (let i = 0; i < paramNames.length; i++) {
    const idx = entry.indices[i];
    const valStr = idx === null || idx === undefined ? '_' : formatCanonValue(domains[i]![idx]!);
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
  const ordered = collapsed.length > maxSamples ? diversifyWitnessOrder(collapsed, 0, domains.length) : collapsed;
  const selected = ordered.slice(0, maxSamples);
  const coveredByShown = selected.reduce((sum, w) => sum + w.coveredCount, 0);
  const suffix = formatUncoveredSuffix(uncoveredTuples.length, coveredByShown);
  return `${selected.map(w => formatWitnessEntry(paramNames, domains, w)).join(', ')}${suffix}`;
}

/**
 * Iterates the Cartesian product of `domains` without allocating an array of
 * all combinations in memory. Returns `false` if product exceeds `MAX_PRODUCT_DOMAIN`.
 */
export function forEachTuple<T>(
  domains: readonly (readonly T[])[],
  callback: (tuple: readonly T[], indices: readonly number[]) => boolean | void,
): boolean {
  let prod = 1;
  for (const dom of domains) {
    prod *= dom.length;
    if (prod > MAX_PRODUCT_DOMAIN) return false;
  }
  if (prod === 0) return true;

  const k = domains.length;
  const indices = new Array<number>(k).fill(0);
  const current = domains.map(d => d[0]!);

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

export function groupOverlapWitnesses(overlaps: Iterable<OverlapWitness>): GroupedOverlap[] {
  const bySecond = new Map<number, { first: number; witness: string; count: number }>();
  for (const ov of overlaps) {
    const cur = bySecond.get(ov.second);
    if (cur === undefined) {
      bySecond.set(ov.second, { first: ov.first, witness: ov.witness, count: 1 });
    } else {
      cur.count += 1;
      if (ov.first < cur.first) {
        cur.first = ov.first;
        cur.witness = ov.witness;
      }
    }
  }
  return [...bySecond.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([second, info]) => ({ first: info.first, second, witness: info.witness, extraFirstCount: Math.max(0, info.count - 1) }));
}

export function emitGroupedOverlapDiagnostics(params: {
  readonly groups: readonly GroupedOverlap[];
  readonly diags: Diagnostic[];
  readonly file: string;
  readonly areaName: string;
  readonly spanForIndex: (idx: number) => Span;
  readonly formatMessage: (g: GroupedOverlap, omittedSuffix: string) => string;
  readonly pluralNoun: string;
  readonly maxDiags?: number;
}): void {
  const limit = params.maxDiags ?? MAX_OVERLAP_DIAGNOSTICS;
  const shown = params.groups.slice(0, limit);
  const omitted = params.groups.length - shown.length;
  for (let i = 0; i < shown.length; i++) {
    const g = shown[i]!;
    const suffix = i === shown.length - 1 && omitted > 0 ? ` (${omitted} additional overlapping ${params.pluralNoun} omitted)` : '';
    params.diags.push(
      makeDiagnostic('E303', params.file, params.spanForIndex(g.second), params.formatMessage(g, suffix), { area: params.areaName }),
    );
  }
}
