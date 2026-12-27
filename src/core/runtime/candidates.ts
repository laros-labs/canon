import { compareCanonValues, makeCanonMap, makeCanonSet, type CanonValue } from '../eval/values.ts';
import type { SemType } from '../types.ts';

/** Deduplicates integer seed values around refinement bounds, hints, and defaults. */
export function buildIntCandidateValues(
  type: SemType,
  hintInts: Iterable<bigint>,
  defaults: readonly bigint[],
): CanonValue[] {
  const bounds = type.kind === 'refined' && type.base === 'int' ? [BigInt(type.min), BigInt(type.max), BigInt(type.min) + 1n] : [];
  const seen = new Set<bigint>();
  const out: CanonValue[] = [];
  for (const n of [...bounds, ...hintInts, ...defaults]) {
    if (!seen.has(n)) {
      seen.add(n);
      out.push({ kind: 'int', value: n });
    }
  }
  return out;
}

/** Builds unique string seed candidates respecting refined `min` length and `alphabet`. */
export function buildStringCandidateValues(
  type: SemType,
  hintStrings: ReadonlySet<string>,
  includeAltFill: boolean,
): CanonValue[] {
  const minLen = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
  const alpha = type.kind === 'refined' ? (type.alphabet ?? 'utf8') : 'utf8';
  const fill = alpha === 'digits' || (includeAltFill && alpha === 'hex') ? '0' : 'a';
  const alt = alpha === 'digits' || alpha === 'hex' ? '1' : 'b';
  const base = includeAltFill
    ? ['', 'a', 'b', '0', '1', fill.repeat(minLen), alt.repeat(Math.max(1, minLen)), ...hintStrings]
    : ['', 'a', '0', fill.repeat(Math.max(minLen, 1)), ...hintStrings];
  return [...new Set(base)].map(value => ({ kind: 'string' as const, value }));
}

/** Builds candidate `Option<T>` values from `none` plus a prefix of element candidates. */
export function buildOptionCandidates(elemValues: readonly CanonValue[], maxSome: number): CanonValue[] {
  return [{ kind: 'option', value: null }, ...elemValues.slice(0, maxSome).map(v => ({ kind: 'option' as const, value: v }))];
}

/** Builds candidate `List<T>` values respecting optional `minLen`. */
export function buildListCandidates(elemValues: readonly CanonValue[], minLen: number): CanonValue[] {
  const out: CanonValue[] = [];
  if (minLen === 0) out.push({ kind: 'list', elements: [] });
  if (elemValues.length > 0) {
    out.push({ kind: 'list', elements: Array.from({ length: Math.max(1, minLen) }, () => elemValues[0]!) });
  }
  return out;
}

/** Builds candidate `Set<T>` values from empty, singleton, and optional pair sets. */
export function buildSetCandidates(elemValues: readonly CanonValue[], pairMode: 'separate' | 'combined'): CanonValue[] {
  const out: CanonValue[] = [makeCanonSet([])];
  if (elemValues.length > 0) out.push(makeCanonSet([elemValues[0]!]));
  if (elemValues.length > 1) {
    out.push(pairMode === 'combined' ? makeCanonSet([elemValues[0]!, elemValues[1]!]) : makeCanonSet([elemValues[1]!]));
  }
  return out;
}

/** Builds candidate `Map<K, V>` values from empty and single-entry maps. */
export function buildMapCandidates(keyValues: readonly CanonValue[], valValues: readonly CanonValue[]): CanonValue[] {
  const out: CanonValue[] = [makeCanonMap([])];
  if (keyValues.length > 0 && valValues.length > 0) {
    out.push(makeCanonMap([{ key: keyValues[0]!, value: valValues[0]! }]));
  }
  return out;
}

/** Builds ordered `Interval<T>` pairs from a bounded prefix of element candidates. */
export function buildIntervalCandidates(elemValues: readonly CanonValue[], maxCount: number): CanonValue[] {
  const elems = elemValues.slice(0, 4);
  const raw: CanonValue[] = [];
  for (let i = 0; i < elems.length; i++) {
    for (let j = i; j < elems.length; j++) {
      if (compareCanonValues(elems[i]!, elems[j]!) <= 0) {
        raw.push({ kind: 'interval', start: elems[i]!, end: elems[j]! });
      }
      if (raw.length >= maxCount) break;
    }
    if (raw.length >= maxCount) break;
  }
  return raw;
}
