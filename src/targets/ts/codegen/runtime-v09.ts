/**
 * Zero-dependency v0.9 runtime helper blocks for emitted TypeScript code:
 * - Exact bigint `CanonDecimal` (re-exported from `./runtime-v09-decimal.ts`)
 * - `CanonInterval<T>` and Allen helpers (matching `src/core/eval/interval.ts`)
 * - Unicode scalar `cmpCodePoint` and all 15 `list_*` combinators + `toListSorted`
 */

import { V09_DECIMAL_RUNTIME_BLOCKS, V09_DECIMAL_TYPE_NAMES } from './runtime-v09-decimal.ts';

export { V09_DECIMAL_RUNTIME_BLOCKS, V09_DECIMAL_TYPE_NAMES };

export interface RuntimeHelperSpec {
  readonly name: string;
  readonly deps: readonly string[];
  readonly lines: readonly string[];
}

export const V09_INTERVAL_TYPE_NAMES = new Set<string>(['CanonInterval']);

export const V09_INTERVAL_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  { name: 'CanonInterval', deps: [], lines: ['export type CanonInterval<T> = Readonly<{ start: T; end: T }>;'] },
  {
    name: 'intervalOf',
    deps: ['CanonInterval'],
    lines: [
      'export function intervalOf<T>(start: T, end: T, cmp: (a: T, b: T) => number): CanonInterval<T> {',
      "  if (cmp(start, end) > 0) throw new RangeError('Invalid interval: start must be less than or equal to end.');",
      '  return { start, end };',
      '}',
    ],
  },
  {
    name: 'intervalIsEmpty',
    deps: ['CanonInterval'],
    lines: [
      'export function intervalIsEmpty<T>(i: CanonInterval<T>, cmp: (a: T, b: T) => number): boolean {',
      '  return cmp(i.start, i.end) === 0;',
      '}',
    ],
  },
  {
    name: 'intervalOverlaps',
    deps: ['CanonInterval', 'intervalIsEmpty'],
    lines: [
      'export function intervalOverlaps<T>(a: CanonInterval<T>, b: CanonInterval<T>, cmp: (x: T, y: T) => number): boolean {',
      '  if (intervalIsEmpty(a, cmp) || intervalIsEmpty(b, cmp)) return false;',
      '  return cmp(a.start, b.end) < 0 && cmp(b.start, a.end) < 0;',
      '}',
    ],
  },
  {
    name: 'intervalContainsElem',
    deps: ['CanonInterval'],
    lines: [
      'export function intervalContainsElem<T>(i: CanonInterval<T>, x: T, cmp: (a: T, b: T) => number): boolean {',
      '  return cmp(i.start, x) <= 0 && cmp(x, i.end) < 0;',
      '}',
    ],
  },
  {
    name: 'intervalContains',
    deps: ['CanonInterval'],
    lines: [
      'export function intervalContains<T>(outer: CanonInterval<T>, inner: CanonInterval<T>, cmp: (a: T, b: T) => number): boolean {',
      '  return cmp(outer.start, inner.start) <= 0 && cmp(inner.end, outer.end) <= 0;',
      '}',
    ],
  },
  {
    name: 'intervalAdjacent',
    deps: ['CanonInterval'],
    lines: [
      'export function intervalAdjacent<T>(a: CanonInterval<T>, b: CanonInterval<T>, cmp: (x: T, y: T) => number): boolean {',
      '  return cmp(a.end, b.start) === 0 || cmp(b.end, a.start) === 0;',
      '}',
    ],
  },
  {
    name: 'intervalIntersect',
    deps: ['CanonInterval', 'intervalOf'],
    lines: [
      'export function intervalIntersect<T>(a: CanonInterval<T>, b: CanonInterval<T>, cmp: (x: T, y: T) => number): CanonInterval<T> | null {',
      '  const start = cmp(a.start, b.start) >= 0 ? a.start : b.start;',
      '  const end = cmp(a.end, b.end) <= 0 ? a.end : b.end;',
      '  return cmp(start, end) < 0 ? intervalOf(start, end, cmp) : null;',
      '}',
    ],
  },
  {
    name: 'intervalSpanInt',
    deps: ['CanonInterval'],
    lines: ['export function intervalSpanInt(i: CanonInterval<bigint>): bigint { return i.end - i.start; }'],
  },
  {
    name: 'intervalSpanTimestamp',
    deps: ['CanonInterval'],
    lines: ['export function intervalSpanTimestamp(i: CanonInterval<number | bigint>): bigint { return BigInt(i.end) - BigInt(i.start); }'],
  },
  {
    name: 'intervalSpanDecimal',
    deps: ['CanonInterval', 'CanonDecimal', 'subCanonDecimal'],
    lines: [
      'export function intervalSpanDecimal(i: CanonInterval<CanonDecimal>): CanonDecimal { return subCanonDecimal(i.end, i.start); }',
    ],
  },
];

export const V09_LIST_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  {
    name: 'cmpCodePoint',
    deps: [],
    lines: [
      'export function cmpCodePoint(a: string, b: string): -1 | 0 | 1 {',
      '  let i = 0; let j = 0;',
      '  while (i < a.length && j < b.length) {',
      '    const cpA = a.codePointAt(i)!; const cpB = b.codePointAt(j)!;',
      '    if (cpA !== cpB) return cpA < cpB ? -1 : 1;',
      '    i += cpA > 0xffff ? 2 : 1; j += cpB > 0xffff ? 2 : 1;',
      '  }',
      '  return i < a.length ? 1 : j < b.length ? -1 : 0;',
      '}',
    ],
  },
  {
    name: 'list_map',
    deps: [],
    lines: ['export function list_map<T, U>(xs: readonly T[], fn: (x: T) => U): readonly U[] { return xs.map(fn); }'],
  },
  {
    name: 'list_filter',
    deps: [],
    lines: ['export function list_filter<T>(xs: readonly T[], pred: (x: T) => boolean): readonly T[] { return xs.filter(pred); }'],
  },
  {
    name: 'list_flat_map',
    deps: [],
    lines: ['export function list_flat_map<T, U>(xs: readonly T[], fn: (x: T) => readonly U[]): readonly U[] { return xs.flatMap(fn); }'],
  },
  {
    name: 'list_fold',
    deps: [],
    lines: [
      'export function list_fold<T, A>(xs: readonly T[], init: A, fn: (acc: A, x: T) => A): A {',
      '  let acc = init; for (const x of xs) acc = fn(acc, x); return acc;',
      '}',
    ],
  },
  {
    name: 'list_any',
    deps: [],
    lines: ['export function list_any<T>(xs: readonly T[], pred: (x: T) => boolean): boolean { return xs.some(pred); }'],
  },
  {
    name: 'list_all',
    deps: [],
    lines: ['export function list_all<T>(xs: readonly T[], pred: (x: T) => boolean): boolean { return xs.every(pred); }'],
  },
  {
    name: 'list_count',
    deps: [],
    lines: [
      'export function list_count<T>(xs: readonly T[], pred: (x: T) => boolean): bigint {',
      '  let c = 0n; for (const x of xs) if (pred(x)) c += 1n; return c;',
      '}',
    ],
  },
  {
    name: 'list_find',
    deps: [],
    lines: [
      'export function list_find<T>(xs: readonly T[], pred: (x: T) => boolean): T | null { for (const x of xs) if (pred(x)) return x; return null; }',
    ],
  },
  {
    name: 'list_find_boxed',
    deps: ['CanonOption', 'canonSome', 'canonNone'],
    lines: [
      'export function list_find_boxed<T>(xs: readonly T[], pred: (x: T) => boolean): CanonOption<T> { for (const x of xs) if (pred(x)) return canonSome(x); return canonNone<T>(); }',
    ],
  },
  {
    name: 'list_partition',
    deps: [],
    lines: [
      'export function list_partition<T>(xs: readonly T[], pred: (x: T) => boolean): readonly [readonly T[], readonly T[]] {',
      '  const yes: T[] = []; const no: T[] = [];',
      '  for (const x of xs) { if (pred(x)) yes.push(x); else no.push(x); }',
      '  return [yes, no] as const;',
      '}',
    ],
  },
  {
    name: 'list_dedup_by',
    deps: [],
    lines: [
      'export function list_dedup_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, eqFn: (a: K, b: K) => boolean = canonEq): readonly T[] {',
      '  const seen: K[] = []; const out: T[] = [];',
      '  for (const x of xs) { const k = keyFn(x); if (!seen.some((s) => eqFn(s, k))) { seen.push(k); out.push(x); } }',
      '  return out;',
      '}',
    ],
  },
  {
    name: 'list_group_by',
    deps: [],
    lines: [
      'export function list_group_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): readonly (readonly [K, readonly T[]])[] {',
      '  const groups: { key: K; values: T[] }[] = [];',
      '  for (const x of xs) {',
      '    const k = keyFn(x);',
      '    const hit = groups.find((g) => keyCmp(g.key, k) === 0);',
      '    if (hit !== undefined) hit.values.push(x); else groups.push({ key: k, values: [x] });',
      '  }',
      '  groups.sort((a, b) => keyCmp(a.key, b.key));',
      '  return groups.map((g) => [g.key, g.values] as const);',
      '}',
    ],
  },
  {
    name: 'list_take',
    deps: [],
    lines: [
      'export function list_take<T>(xs: readonly T[], n: bigint): readonly T[] {',
      '  if (n <= 0n) return [];',
      '  return xs.slice(0, n >= BigInt(xs.length) ? xs.length : Number(n));',
      '}',
    ],
  },
  {
    name: 'list_sort_by',
    deps: [],
    lines: [
      'export function list_sort_by<T, K extends readonly unknown[]>(xs: readonly T[], keyFn: (item: T) => K, cmpKeys: (a: K, b: K) => number): readonly T[] { return xs.map((item, idx) => ({ item, idx, keys: keyFn(item) })).sort((a, b) => { const c = cmpKeys(a.keys, b.keys); return c !== 0 ? c : a.idx - b.idx; }).map((d) => d.item); }',
    ],
  },
  {
    name: 'list_min_by',
    deps: [],
    lines: [
      'export function list_min_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): T | null { if (xs.length === 0) return null; let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) < 0) { best = x; bestK = k; } } return best; }',
    ],
  },
  {
    name: 'list_min_by_boxed',
    deps: ['CanonOption', 'canonSome', 'canonNone', 'canonCompare'],
    lines: [
      'export function list_min_by_boxed<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): CanonOption<T> { if (xs.length === 0) return canonNone<T>(); let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) < 0) { best = x; bestK = k; } } return canonSome(best); }',
    ],
  },
  {
    name: 'list_max_by',
    deps: [],
    lines: [
      'export function list_max_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): T | null { if (xs.length === 0) return null; let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) > 0) { best = x; bestK = k; } } return best; }',
    ],
  },
  {
    name: 'list_max_by_boxed',
    deps: ['CanonOption', 'canonSome', 'canonNone', 'canonCompare'],
    lines: [
      'export function list_max_by_boxed<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): CanonOption<T> { if (xs.length === 0) return canonNone<T>(); let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) > 0) { best = x; bestK = k; } } return canonSome(best); }',
    ],
  },
];

export const V09_ALL_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  ...V09_DECIMAL_RUNTIME_BLOCKS,
  ...V09_INTERVAL_RUNTIME_BLOCKS,
  ...V09_LIST_RUNTIME_BLOCKS,
];

export const V09_RUNTIME_TYPES = new Set<string>([...V09_DECIMAL_TYPE_NAMES, ...V09_INTERVAL_TYPE_NAMES]);
export const V09_RUNTIME_VALUES = new Set<string>(V09_ALL_RUNTIME_BLOCKS.filter(b => !V09_RUNTIME_TYPES.has(b.name)).map(b => b.name));
