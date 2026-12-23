/**
 * Half-open interval [start, end) operations and span helpers for Canon 0.9.
 */

import { subDecimal, type CanonDecimal } from './decimal.ts';

export interface CanonInterval<T> {
  readonly kind: 'interval';
  readonly start: T;
  readonly end: T;
}

export type OrdCmp<T> = (a: T, b: T) => number;

export function intervalOf<T>(start: T, end: T, cmp: OrdCmp<T>): CanonInterval<T> {
  if (cmp(start, end) > 0) {
    throw new RangeError('Invalid interval: start must be less than or equal to end.');
  }
  return { kind: 'interval', start, end };
}

export function intervalIsEmpty<T>(i: CanonInterval<T>, cmp: OrdCmp<T>): boolean {
  return cmp(i.start, i.end) === 0;
}

export function intervalOverlaps<T>(
  a: CanonInterval<T>,
  b: CanonInterval<T>,
  cmp: OrdCmp<T>,
): boolean {
  if (intervalIsEmpty(a, cmp) || intervalIsEmpty(b, cmp)) return false;
  return cmp(a.start, b.end) < 0 && cmp(b.start, a.end) < 0;
}

export function intervalContainsElem<T>(i: CanonInterval<T>, x: T, cmp: OrdCmp<T>): boolean {
  return cmp(i.start, x) <= 0 && cmp(x, i.end) < 0;
}

export function intervalContains<T>(
  outer: CanonInterval<T>,
  inner: CanonInterval<T>,
  cmp: OrdCmp<T>,
): boolean {
  return cmp(outer.start, inner.start) <= 0 && cmp(inner.end, outer.end) <= 0;
}

export function intervalAdjacent<T>(
  a: CanonInterval<T>,
  b: CanonInterval<T>,
  cmp: OrdCmp<T>,
): boolean {
  return cmp(a.end, b.start) === 0 || cmp(b.end, a.start) === 0;
}

export function intervalIntersect<T>(
  a: CanonInterval<T>,
  b: CanonInterval<T>,
  cmp: OrdCmp<T>,
): CanonInterval<T> | null {
  const start = cmp(a.start, b.start) >= 0 ? a.start : b.start;
  const end = cmp(a.end, b.end) <= 0 ? a.end : b.end;
  return cmp(start, end) < 0 ? intervalOf(start, end, cmp) : null;
}

export function intervalSpanInt(i: CanonInterval<bigint>): bigint {
  return i.end - i.start;
}

export function intervalSpanTimestamp(i: CanonInterval<number | bigint>): bigint {
  return BigInt(i.end) - BigInt(i.start);
}

export function intervalSpanDecimal(i: CanonInterval<CanonDecimal>): CanonDecimal {
  return subDecimal(i.end, i.start);
}
