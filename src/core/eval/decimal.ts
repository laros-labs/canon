/**
 * Pure bigint fixed-scale decimal arithmetic for Canon 0.9.
 * Zero IEEE-754 floating-point operations are performed on decimal values.
 */

import { decimalDivResultFits, decimalFromIntFits, decimalUnscaledFits } from '../canon_core.rules.canon.ts';
import type { DecimalBoundOutcome } from '../canon_core.types.canon.ts';

export type RoundingMode = 'half_even' | 'half_up' | 'half_down' | 'floor' | 'ceil' | 'trunc';

export const ROUNDING_MODES: readonly RoundingMode[] = ['half_even', 'half_up', 'half_down', 'floor', 'ceil', 'trunc'] as const;

export const MAX_DECIMAL_PRECISION = 38;

export interface CanonDecimal {
  readonly kind: 'decimal';
  readonly mantissa: bigint;
  readonly scale: number;
}

export type DecimalErrorCode = 'overflow' | 'div_by_zero' | 'invalid_scale' | 'invalid_literal' | 'precision_out_of_range';

export class CanonDecimalError extends Error {
  readonly code: DecimalErrorCode;
  constructor(code: DecimalErrorCode, message: string) {
    super(message);
    this.name = 'CanonDecimalError';
    this.code = code;
  }
}

const POW10_CACHE_LIMIT = MAX_DECIMAL_PRECISION * 2;
const POW10_CACHE: bigint[] = [1n];
for (let i = 1; i <= POW10_CACHE_LIMIT; i += 1) {
  POW10_CACHE.push(POW10_CACHE[i - 1]! * 10n);
}

const DECIMAL_LITERAL_RE = /^(-)?([0-9]+)(?:\.([0-9]+))?$/;

const normZero = (v: bigint): bigint => (v === 0n ? 0n : v);
const makeDec = (mantissa: bigint, scale: number): CanonDecimal => ({ kind: 'decimal', mantissa: normZero(mantissa), scale });

function assertValidScale(scale: number): void {
  if (!Number.isInteger(scale) || scale < 0 || scale > MAX_DECIMAL_PRECISION) {
    throw new CanonDecimalError('invalid_scale', `Invalid decimal scale ${String(scale)}; expected 0..${MAX_DECIMAL_PRECISION}.`);
  }
}

function assertValidPrecision(precision: number): void {
  if (!Number.isInteger(precision) || precision < 1 || precision > MAX_DECIMAL_PRECISION) {
    throw new CanonDecimalError(
      'precision_out_of_range',
      `Invalid decimal precision ${String(precision)}; expected 1..${MAX_DECIMAL_PRECISION}.`,
    );
  }
}

export function pow10(n: number): bigint {
  if (!Number.isInteger(n) || n < 0) {
    throw new CanonDecimalError('invalid_scale', `Expected non-negative integer exponent, got ${String(n)}.`);
  }
  const cached = POW10_CACHE[n];
  if (cached !== undefined) return cached;
  let result = POW10_CACHE[POW10_CACHE_LIMIT]!;
  for (let i = POW10_CACHE_LIMIT; i < n; i += 1) result *= 10n;
  return result;
}

export function isValidDecimalParams(precision: number, scale: number): boolean {
  return (
    Number.isInteger(precision) &&
    Number.isInteger(scale) &&
    precision >= 1 &&
    precision <= MAX_DECIMAL_PRECISION &&
    scale >= 0 &&
    scale <= precision
  );
}

export function fitsDecimalPrecision(d: CanonDecimal, precision: number): boolean {
  assertValidPrecision(precision);
  return (d.mantissa < 0n ? -d.mantissa : d.mantissa) < pow10(precision);
}

export function parseDecimalLiteral(raw: string): CanonDecimal {
  const match = DECIMAL_LITERAL_RE.exec(raw);
  if (!match) {
    throw new CanonDecimalError('invalid_literal', `Invalid decimal literal: ${JSON.stringify(raw)}.`);
  }
  const fracPart = match[3] ?? '';
  const scale = fracPart.length;
  if (scale > MAX_DECIMAL_PRECISION) {
    throw new CanonDecimalError('invalid_scale', `Scale ${scale} exceeds max ${MAX_DECIMAL_PRECISION}.`);
  }
  const digits = BigInt(match[2]! + fracPart);
  return makeDec(match[1] === '-' ? -digits : digits, scale);
}

export function parseDecimalFixed(raw: string, precision: number, scale: number): CanonDecimal {
  assertValidPrecision(precision);
  if (!Number.isInteger(scale) || scale < 0 || scale > precision) {
    throw new CanonDecimalError('invalid_scale', `Invalid scale ${String(scale)} for precision ${precision}.`);
  }
  const parsed = parseDecimalLiteral(raw);
  if (parsed.scale !== scale) {
    throw new CanonDecimalError('invalid_scale', `Expected exact scale ${scale}, got ${parsed.scale}.`);
  }
  if (!fitsDecimalPrecision(parsed, precision)) {
    throw new CanonDecimalError('overflow', `Decimal ${JSON.stringify(raw)} exceeds precision ${precision}.`);
  }
  return parsed;
}

export function formatDecimal(d: CanonDecimal): string {
  if (!Number.isInteger(d.scale) || d.scale < 0) {
    throw new CanonDecimalError('invalid_scale', `Invalid decimal scale ${String(d.scale)}.`);
  }
  if (d.mantissa === 0n) return d.scale === 0 ? '0' : `0.${'0'.repeat(d.scale)}`;
  const neg = d.mantissa < 0n;
  const digits = (neg ? -d.mantissa : d.mantissa).toString();
  const prefix = neg ? '-' : '';
  if (d.scale === 0) return prefix + digits;
  if (digits.length <= d.scale) return `${prefix}0.${'0'.repeat(d.scale - digits.length)}${digits}`;
  const split = digits.length - d.scale;
  return `${prefix}${digits.slice(0, split)}.${digits.slice(split)}`;
}

export function cmpDecimal(a: CanonDecimal, b: CanonDecimal): -1 | 0 | 1 {
  const am = a.scale < b.scale ? a.mantissa * pow10(b.scale - a.scale) : a.mantissa;
  const bm = a.scale > b.scale ? b.mantissa * pow10(a.scale - b.scale) : b.mantissa;
  return am < bm ? -1 : am > bm ? 1 : 0;
}

export const eqDecimal = (a: CanonDecimal, b: CanonDecimal): boolean => cmpDecimal(a, b) === 0;
export const negDecimal = (a: CanonDecimal): CanonDecimal => makeDec(-a.mantissa, a.scale);
export const absDecimal = (a: CanonDecimal): CanonDecimal => makeDec(a.mantissa < 0n ? -a.mantissa : a.mantissa, a.scale);

function decimalDigitCount(val: bigint): number {
  if (val === 0n) return 0;
  return (val < 0n ? -val : val).toString().length;
}

function throwForDecimalBound(outcome: DecimalBoundOutcome, message: string): void {
  if (outcome === 'dec_overflow') throw new CanonDecimalError('overflow', message);
  if (outcome === 'dec_div_by_zero') throw new CanonDecimalError('div_by_zero', message);
  if (outcome === 'dec_invalid_params') throw new CanonDecimalError('invalid_scale', message);
}

function assertDecimalPrecision(mantissa: bigint, scale: number, op: string): CanonDecimal {
  const norm = normZero(mantissa);
  const outcome = decimalUnscaledFits(MAX_DECIMAL_PRECISION, scale, norm === 0n, decimalDigitCount(norm));
  throwForDecimalBound(outcome, `Decimal ${op} overflow: result exceeds maximum precision ${MAX_DECIMAL_PRECISION} at scale ${scale}.`);
  return { kind: 'decimal', mantissa: norm, scale };
}

export function addDecimal(a: CanonDecimal, b: CanonDecimal): CanonDecimal {
  if (a.scale === b.scale) return assertDecimalPrecision(a.mantissa + b.mantissa, a.scale, 'addition');
  return a.scale < b.scale
    ? assertDecimalPrecision(a.mantissa * pow10(b.scale - a.scale) + b.mantissa, b.scale, 'addition')
    : assertDecimalPrecision(a.mantissa + b.mantissa * pow10(a.scale - b.scale), a.scale, 'addition');
}

export const subDecimal = (a: CanonDecimal, b: CanonDecimal): CanonDecimal => addDecimal(a, negDecimal(b));
export const mulDecimal = (a: CanonDecimal, b: CanonDecimal): CanonDecimal =>
  assertDecimalPrecision(a.mantissa * b.mantissa, a.scale + b.scale, 'multiplication');

export function roundBigIntRatio(num: bigint, den: bigint, mode: RoundingMode): bigint {
  if (den === 0n) throw new CanonDecimalError('div_by_zero', 'Decimal division by zero.');
  if (num === 0n) return 0n;
  const neg = num < 0n !== den < 0n;
  const absNum = num < 0n ? -num : num;
  const absDen = den < 0n ? -den : den;
  const q = absNum / absDen;
  const r = absNum % absDen;
  if (r === 0n) return normZero(neg ? -q : q);

  const inc =
    mode === 'trunc'
      ? false
      : mode === 'floor'
        ? neg
        : mode === 'ceil'
          ? !neg
          : mode === 'half_up'
            ? 2n * r >= absDen
            : mode === 'half_down'
              ? 2n * r > absDen
              : 2n * r > absDen || (2n * r === absDen && (q & 1n) === 1n);
  const mag = inc ? q + 1n : q;
  return normZero(neg ? -mag : mag);
}

export function roundDecimal(val: CanonDecimal, scale: number, mode: RoundingMode): CanonDecimal {
  assertValidScale(scale);
  if (scale === val.scale) return assertDecimalPrecision(val.mantissa, scale, 'rounding');
  if (scale > val.scale) return assertDecimalPrecision(val.mantissa * pow10(scale - val.scale), scale, 'rounding');
  return assertDecimalPrecision(roundBigIntRatio(val.mantissa, pow10(val.scale - scale), mode), scale, 'rounding');
}

export function divDecimal(num: CanonDecimal, den: CanonDecimal, scale: number, mode: RoundingMode): CanonDecimal {
  assertValidScale(scale);
  if (den.mantissa === 0n) {
    throwForDecimalBound(decimalDivResultFits(MAX_DECIMAL_PRECISION, scale, true, true, 0), 'Decimal division by zero.');
  }
  const shift = scale + den.scale - num.scale;
  const scaledNum = shift >= 0 ? num.mantissa * pow10(shift) : num.mantissa;
  const scaledDen = shift >= 0 ? den.mantissa : den.mantissa * pow10(-shift);
  const q = roundBigIntRatio(scaledNum, scaledDen, mode);
  throwForDecimalBound(
    decimalDivResultFits(MAX_DECIMAL_PRECISION, scale, false, q === 0n, decimalDigitCount(q)),
    `Decimal division overflow: result exceeds maximum precision ${MAX_DECIMAL_PRECISION} at scale ${scale}.`,
  );
  return makeDec(q, scale);
}

export function fitDecimal(
  val: CanonDecimal,
  precision: number,
  scale: number,
): { ok: true; value: CanonDecimal } | { ok: false; error: string } {
  if (!isValidDecimalParams(precision, scale)) {
    return {
      ok: false,
      error: `Invalid Decimal(${String(precision)}, ${String(scale)}): precision 1..${MAX_DECIMAL_PRECISION}, scale 0..precision.`,
    };
  }
  let mantissa = val.mantissa;
  if (val.scale < scale) {
    mantissa *= pow10(scale - val.scale);
  } else if (val.scale > scale) {
    const factor = pow10(val.scale - scale);
    if (val.mantissa % factor !== 0n) {
      return { ok: false, error: `Decimal ${formatDecimal(val)} loses non-zero digits at scale ${scale}.` };
    }
    mantissa = val.mantissa / factor;
  }
  const value = makeDec(mantissa, scale);
  if ((value.mantissa < 0n ? -value.mantissa : value.mantissa) >= pow10(precision)) {
    return { ok: false, error: `Decimal ${formatDecimal(value)} exceeds precision ${precision}.` };
  }
  return { ok: true, value };
}

export function decimalFromInt(val: bigint, scale: number, maxPrecision: number = MAX_DECIMAL_PRECISION): CanonDecimal {
  assertValidScale(scale);
  assertValidPrecision(maxPrecision);
  throwForDecimalBound(
    decimalFromIntFits(maxPrecision, scale, val === 0n, decimalDigitCount(val)),
    `Decimal from_int overflow: result exceeds maximum precision ${maxPrecision} at scale ${scale}.`,
  );
  return makeDec(val * pow10(scale), scale);
}

export function sumDecimals(values: readonly CanonDecimal[], scale: number): CanonDecimal {
  assertValidScale(scale);
  let total = 0n;
  for (const val of values) {
    if (val.scale === scale) {
      total += val.mantissa;
    } else if (val.scale < scale) {
      total += val.mantissa * pow10(scale - val.scale);
    } else {
      const factor = pow10(val.scale - scale);
      if (val.mantissa % factor !== 0n) {
        throw new CanonDecimalError('invalid_scale', `Cannot align ${formatDecimal(val)} to scale ${scale}.`);
      }
      total += val.mantissa / factor;
    }
  }
  return assertDecimalPrecision(total, scale, 'sum');
}
