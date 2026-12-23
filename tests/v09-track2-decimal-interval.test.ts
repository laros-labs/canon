import { describe, expect, test } from 'bun:test';
import {
  CanonDecimalError,
  MAX_DECIMAL_PRECISION,
  ROUNDING_MODES,
  absDecimal,
  addDecimal,
  cmpDecimal,
  decimalFromInt,
  divDecimal,
  eqDecimal,
  fitDecimal,
  fitsDecimalPrecision,
  formatDecimal,
  isValidDecimalParams,
  mulDecimal,
  negDecimal,
  parseDecimalFixed,
  parseDecimalLiteral,
  pow10,
  roundBigIntRatio,
  roundDecimal,
  subDecimal,
  sumDecimals,
  type RoundingMode,
} from '../src/core/eval/decimal.ts';
import {
  intervalAdjacent,
  intervalContains,
  intervalContainsElem,
  intervalIntersect,
  intervalIsEmpty,
  intervalOf,
  intervalOverlaps,
  intervalSpanDecimal,
  intervalSpanInt,
  intervalSpanTimestamp,
} from '../src/core/eval/interval.ts';
import { cmpCodePoint, maxCodePoint, minCodePoint } from '../src/core/eval/codepoint.ts';

const cmpBigInt = (a: bigint, b: bigint): number => (a < b ? -1 : a > b ? 1 : 0);

function expectDecimalError(fn: () => unknown, code: CanonDecimalError['code']): void {
  try {
    fn();
    throw new Error(`Expected CanonDecimalError(${code}), but function did not throw.`);
  } catch (err) {
    expect(err).toBeInstanceOf(CanonDecimalError);
    expect((err as CanonDecimalError).code).toBe(code);
  }
}

describe('decimal helpers', () => {
  test('constants and param validation', () => {
    expect(MAX_DECIMAL_PRECISION).toBe(38);
    expect(ROUNDING_MODES).toEqual(['half_even', 'half_up', 'half_down', 'floor', 'ceil', 'trunc']);
    expect(pow10(0)).toBe(1n);
    expect(pow10(3)).toBe(1000n);
    expect(pow10(38)).toBe(10n ** 38n);
    expect(pow10(80)).toBe(10n ** 80n);
    expectDecimalError(() => pow10(-1), 'invalid_scale');
    expectDecimalError(() => pow10(1.5), 'invalid_scale');

    expect(isValidDecimalParams(1, 0)).toBe(true);
    expect(isValidDecimalParams(1, 1)).toBe(true);
    expect(isValidDecimalParams(38, 38)).toBe(true);
    expect(isValidDecimalParams(38, 0)).toBe(true);
    expect(isValidDecimalParams(0, 0)).toBe(false);
    expect(isValidDecimalParams(39, 0)).toBe(false);
    expect(isValidDecimalParams(5, -1)).toBe(false);
    expect(isValidDecimalParams(5, 6)).toBe(false);
    expect(isValidDecimalParams(5.5, 2)).toBe(false);
  });

  test('parseDecimalLiteral and parseDecimalFixed', () => {
    expect(parseDecimalLiteral('0.00')).toEqual({ kind: 'decimal', mantissa: 0n, scale: 2 });
    expect(parseDecimalLiteral('-0.00')).toEqual({ kind: 'decimal', mantissa: 0n, scale: 2 });
    expect(parseDecimalLiteral('-12.345')).toEqual({ kind: 'decimal', mantissa: -12345n, scale: 3 });
    expect(parseDecimalLiteral('42')).toEqual({ kind: 'decimal', mantissa: 42n, scale: 0 });
    expect(parseDecimalLiteral('000.05')).toEqual({ kind: 'decimal', mantissa: 5n, scale: 2 });

    for (const bad of ['1e2', '1E-2', '+1.0', '.5', '1.', ' 1.0', '1.0 ', '', '-', '1.2.3', 'NaN', '1_000.0']) {
      expectDecimalError(() => parseDecimalLiteral(bad), 'invalid_literal');
    }
    expectDecimalError(() => parseDecimalLiteral(`0.${'1'.repeat(39)}`), 'invalid_scale');

    expect(parseDecimalFixed('99.99', 4, 2)).toEqual({ kind: 'decimal', mantissa: 9999n, scale: 2 });
    expect(parseDecimalFixed('-99.99', 4, 2)).toEqual({ kind: 'decimal', mantissa: -9999n, scale: 2 });
    expect(parseDecimalFixed('999', 3, 0)).toEqual({ kind: 'decimal', mantissa: 999n, scale: 0 });
    expectDecimalError(() => parseDecimalFixed('100.00', 4, 2), 'overflow');
    expectDecimalError(() => parseDecimalFixed('1.2', 4, 2), 'invalid_scale');
    expectDecimalError(() => parseDecimalFixed('1.200', 4, 2), 'invalid_scale');
    expectDecimalError(() => parseDecimalFixed('1.0', 0, 0), 'precision_out_of_range');
    expectDecimalError(() => parseDecimalFixed('1.0', 39, 1), 'precision_out_of_range');
    expectDecimalError(() => parseDecimalFixed('1.0', 2, 3), 'invalid_scale');
  });

  test('formatDecimal normalizes negative zero and pads leading zeros', () => {
    expect(formatDecimal({ kind: 'decimal', mantissa: 0n, scale: 0 })).toBe('0');
    expect(formatDecimal({ kind: 'decimal', mantissa: 0n, scale: 2 })).toBe('0.00');
    expect(formatDecimal(negDecimal(parseDecimalLiteral('0.00')))).toBe('0.00');
    expect(formatDecimal(parseDecimalLiteral('-0.05'))).toBe('-0.05');
    expect(formatDecimal(parseDecimalLiteral('0.05'))).toBe('0.05');
    expect(formatDecimal(parseDecimalLiteral('1234.560'))).toBe('1234.560');
    expect(formatDecimal(parseDecimalLiteral('-1234'))).toBe('-1234');
    expectDecimalError(() => formatDecimal({ kind: 'decimal', mantissa: 1n, scale: -1 }), 'invalid_scale');
  });

  test('comparison, arithmetic, and sumDecimals across scales', () => {
    const a = parseDecimalLiteral('1.5');
    const b = parseDecimalLiteral('1.500');
    const c = parseDecimalLiteral('1.501');

    expect(cmpDecimal(a, b)).toBe(0);
    expect(eqDecimal(a, b)).toBe(true);
    expect(cmpDecimal(a, c)).toBe(-1);
    expect(cmpDecimal(c, a)).toBe(1);

    expect(formatDecimal(addDecimal(parseDecimalLiteral('1.2'), parseDecimalLiteral('0.05')))).toBe('1.25');
    expect(formatDecimal(subDecimal(parseDecimalLiteral('2.00'), parseDecimalLiteral('0.5')))).toBe('1.50');
    expect(formatDecimal(mulDecimal(parseDecimalLiteral('1.20'), parseDecimalLiteral('0.5')))).toBe('0.600');
    expect(formatDecimal(absDecimal(parseDecimalLiteral('-3.40')))).toBe('3.40');
    expect(formatDecimal(negDecimal(parseDecimalLiteral('3.40')))).toBe('-3.40');
    expect(formatDecimal(decimalFromInt(-7n, 2))).toBe('-7.00');
    expectDecimalError(() => decimalFromInt(1n, 39), 'invalid_scale');

    expect(formatDecimal(sumDecimals([], 2))).toBe('0.00');
    expect(
      formatDecimal(
        sumDecimals([parseDecimalLiteral('1.2'), parseDecimalLiteral('0.05'), parseDecimalLiteral('2.000')], 2),
      ),
    ).toBe('3.25');
    expectDecimalError(() => sumDecimals([parseDecimalLiteral('1.005')], 2), 'invalid_scale');
  });

  test('all 6 rounding modes on exact halves, sub-half, above-half, and signs', () => {
    const cases: Array<{ num: bigint; den: bigint; expected: Record<RoundingMode, bigint> }> = [
      // Exact halves: even quotient (q=0, 2) vs odd quotient (q=1, 3)
      {
        num: 1n,
        den: 2n,
        expected: { half_even: 0n, half_up: 1n, half_down: 0n, floor: 0n, ceil: 1n, trunc: 0n },
      },
      {
        num: -1n,
        den: 2n,
        expected: { half_even: 0n, half_up: -1n, half_down: 0n, floor: -1n, ceil: 0n, trunc: 0n },
      },
      {
        num: 3n,
        den: 2n,
        expected: { half_even: 2n, half_up: 2n, half_down: 1n, floor: 1n, ceil: 2n, trunc: 1n },
      },
      {
        num: -3n,
        den: 2n,
        expected: { half_even: -2n, half_up: -2n, half_down: -1n, floor: -2n, ceil: -1n, trunc: -1n },
      },
      {
        num: 5n,
        den: 2n,
        expected: { half_even: 2n, half_up: 3n, half_down: 2n, floor: 2n, ceil: 3n, trunc: 2n },
      },
      {
        num: -5n,
        den: 2n,
        expected: { half_even: -2n, half_up: -3n, half_down: -2n, floor: -3n, ceil: -2n, trunc: -2n },
      },
      // Sub-half and above-half remainders
      {
        num: 14n,
        den: 10n,
        expected: { half_even: 1n, half_up: 1n, half_down: 1n, floor: 1n, ceil: 2n, trunc: 1n },
      },
      {
        num: -14n,
        den: 10n,
        expected: { half_even: -1n, half_up: -1n, half_down: -1n, floor: -2n, ceil: -1n, trunc: -1n },
      },
      {
        num: 16n,
        den: 10n,
        expected: { half_even: 2n, half_up: 2n, half_down: 2n, floor: 1n, ceil: 2n, trunc: 1n },
      },
      {
        num: -16n,
        den: 10n,
        expected: { half_even: -2n, half_up: -2n, half_down: -2n, floor: -2n, ceil: -1n, trunc: -1n },
      },
      // Negative denominator normalization
      {
        num: 3n,
        den: -2n,
        expected: { half_even: -2n, half_up: -2n, half_down: -1n, floor: -2n, ceil: -1n, trunc: -1n },
      },
      {
        num: -3n,
        den: -2n,
        expected: { half_even: 2n, half_up: 2n, half_down: 1n, floor: 1n, ceil: 2n, trunc: 1n },
      },
      // Exact integer and zero
      {
        num: 6n,
        den: 2n,
        expected: { half_even: 3n, half_up: 3n, half_down: 3n, floor: 3n, ceil: 3n, trunc: 3n },
      },
      {
        num: 0n,
        den: -5n,
        expected: { half_even: 0n, half_up: 0n, half_down: 0n, floor: 0n, ceil: 0n, trunc: 0n },
      },
    ];

    for (const c of cases) {
      for (const mode of ROUNDING_MODES) {
        expect(roundBigIntRatio(c.num, c.den, mode)).toBe(c.expected[mode]);
      }
    }
    expectDecimalError(() => roundBigIntRatio(1n, 0n, 'half_even'), 'div_by_zero');
  });

  test('roundDecimal and divDecimal', () => {
    expect(formatDecimal(roundDecimal(parseDecimalLiteral('2.345'), 2, 'half_even'))).toBe('2.34');
    expect(formatDecimal(roundDecimal(parseDecimalLiteral('2.355'), 2, 'half_even'))).toBe('2.36');
    expect(formatDecimal(roundDecimal(parseDecimalLiteral('2.345'), 2, 'half_up'))).toBe('2.35');
    expect(formatDecimal(roundDecimal(parseDecimalLiteral('2.3'), 4, 'trunc'))).toBe('2.3000');
    expectDecimalError(() => roundDecimal(parseDecimalLiteral('1.0'), 39, 'half_even'), 'invalid_scale');

    // Different input scales, negative shift, scale=0, negative signs
    expect(formatDecimal(divDecimal(parseDecimalLiteral('1.0'), parseDecimalLiteral('3'), 4, 'half_even'))).toBe(
      '0.3333',
    );
    expect(formatDecimal(divDecimal(parseDecimalLiteral('1.0000'), parseDecimalLiteral('2'), 1, 'half_even'))).toBe(
      '0.5',
    );
    expect(formatDecimal(divDecimal(parseDecimalLiteral('10.0'), parseDecimalLiteral('4.00'), 0, 'half_even'))).toBe(
      '2',
    );
    expect(formatDecimal(divDecimal(parseDecimalLiteral('-5.0'), parseDecimalLiteral('2.0'), 0, 'floor'))).toBe('-3');
    expect(formatDecimal(divDecimal(parseDecimalLiteral('5.0'), parseDecimalLiteral('-2.0'), 0, 'ceil'))).toBe('-2');
    expect(formatDecimal(divDecimal(parseDecimalLiteral('-5.0'), parseDecimalLiteral('-2.0'), 0, 'half_up'))).toBe('3');
    expect(formatDecimal(divDecimal(parseDecimalLiteral('-0.01'), parseDecimalLiteral('10.0'), 2, 'trunc'))).toBe(
      '0.00',
    );

    expectDecimalError(
      () => divDecimal(parseDecimalLiteral('1.0'), parseDecimalLiteral('0.00'), 2, 'half_even'),
      'div_by_zero',
    );
    expectDecimalError(
      () => divDecimal(parseDecimalLiteral('1.0'), parseDecimalLiteral('2.0'), -1, 'half_even'),
      'invalid_scale',
    );
    expectDecimalError(
      () => divDecimal(parseDecimalLiteral('1.0'), parseDecimalLiteral('2.0'), 39, 'half_even'),
      'invalid_scale',
    );
  });

  test('fitDecimal and fitsDecimalPrecision', () => {
    expect(fitsDecimalPrecision(parseDecimalLiteral('999.99'), 5)).toBe(true);
    expect(fitsDecimalPrecision(parseDecimalLiteral('1000.00'), 5)).toBe(false);
    expectDecimalError(() => fitsDecimalPrecision(parseDecimalLiteral('1.0'), 0), 'precision_out_of_range');

    const widened = fitDecimal(parseDecimalLiteral('12.5'), 6, 2);
    expect(widened.ok).toBe(true);
    if (widened.ok) expect(formatDecimal(widened.value)).toBe('12.50');

    const losslessShrink = fitDecimal(parseDecimalLiteral('12.500'), 4, 1);
    expect(losslessShrink.ok).toBe(true);
    if (losslessShrink.ok) expect(formatDecimal(losslessShrink.value)).toBe('12.5');

    const lossyShrink = fitDecimal(parseDecimalLiteral('12.501'), 6, 2);
    expect(lossyShrink.ok).toBe(false);

    const overflow = fitDecimal(parseDecimalLiteral('100.00'), 4, 2);
    expect(overflow.ok).toBe(false);

    const badParams = fitDecimal(parseDecimalLiteral('1.0'), 39, 1);
    expect(badParams.ok).toBe(false);
  });
});

describe('interval helpers', () => {
  test('Allen interval relations, empty intervals, intersections, and invalid bounds', () => {
    const a = intervalOf(0n, 5n, cmpBigInt);
    const b = intervalOf(5n, 10n, cmpBigInt);
    const c = intervalOf(3n, 8n, cmpBigInt);
    const empty = intervalOf(5n, 5n, cmpBigInt);
    const outer = intervalOf(0n, 10n, cmpBigInt);

    expect(() => intervalOf(6n, 5n, cmpBigInt)).toThrow(RangeError);
    expect(intervalIsEmpty(empty, cmpBigInt)).toBe(true);
    expect(intervalIsEmpty(a, cmpBigInt)).toBe(false);

    expect(intervalAdjacent(a, b, cmpBigInt)).toBe(true);
    expect(intervalAdjacent(b, a, cmpBigInt)).toBe(true);
    expect(intervalAdjacent(a, c, cmpBigInt)).toBe(false);

    expect(intervalOverlaps(a, b, cmpBigInt)).toBe(false);
    expect(intervalOverlaps(a, c, cmpBigInt)).toBe(true);
    expect(intervalOverlaps(empty, outer, cmpBigInt)).toBe(false);
    expect(intervalOverlaps(outer, empty, cmpBigInt)).toBe(false);
    expect(intervalOverlaps(empty, empty, cmpBigInt)).toBe(false);

    expect(intervalContainsElem(a, 0n, cmpBigInt)).toBe(true);
    expect(intervalContainsElem(a, 4n, cmpBigInt)).toBe(true);
    expect(intervalContainsElem(a, 5n, cmpBigInt)).toBe(false);
    expect(intervalContainsElem(empty, 5n, cmpBigInt)).toBe(false);

    expect(intervalContains(outer, a, cmpBigInt)).toBe(true);
    expect(intervalContains(outer, empty, cmpBigInt)).toBe(true);
    expect(intervalContains(a, c, cmpBigInt)).toBe(false);

    expect(intervalIntersect(a, b, cmpBigInt)).toBeNull();
    expect(intervalIntersect(empty, outer, cmpBigInt)).toBeNull();
    expect(intervalIntersect(a, c, cmpBigInt)).toEqual({ kind: 'interval', start: 3n, end: 5n });
    expect(intervalIntersect(outer, a, cmpBigInt)).toEqual(a);
  });

  test('typed span helpers', () => {
    expect(intervalSpanInt(intervalOf(-2n, 7n, cmpBigInt))).toBe(9n);
    expect(intervalSpanTimestamp(intervalOf(100, 250, (x, y) => x - y))).toBe(150n);
    expect(intervalSpanTimestamp(intervalOf(100n, 250n, cmpBigInt))).toBe(150n);
    const decInterval = intervalOf(parseDecimalLiteral('1.25'), parseDecimalLiteral('4.00'), cmpDecimal);
    expect(formatDecimal(intervalSpanDecimal(decInterval))).toBe('2.75');
  });
});

describe('codepoint helpers', () => {
  test('orders BMP U+FF00 before astral U+1F600 and handles prefixes/equality', () => {
    const bmp = '\uff00';
    const astral = '😀'; // U+1F600 (UTF-16 surrogate pair 0xD83D 0xDE00 < 0xFF00!)

    expect(bmp < astral).toBe(false); // sanity check: UTF-16 code-unit order is inverted
    expect(cmpCodePoint(bmp, astral)).toBe(-1);
    expect(cmpCodePoint(astral, bmp)).toBe(1);
    expect(minCodePoint(bmp, astral)).toBe(bmp);
    expect(maxCodePoint(bmp, astral)).toBe(astral);

    expect(cmpCodePoint('', '')).toBe(0);
    expect(cmpCodePoint(astral, astral)).toBe(0);
    expect(cmpCodePoint('a', 'ab')).toBe(-1);
    expect(cmpCodePoint('ab', 'a')).toBe(1);
    expect(cmpCodePoint(`${astral}a`, `${astral}b`)).toBe(-1);
    expect(cmpCodePoint(`${astral}`, `${astral}a`)).toBe(-1);
  });
});
