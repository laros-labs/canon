/**
 * Zero-dependency v0.9 runtime helper blocks for emitted TypeScript code:
 * - Exact bigint `CanonDecimal` (matching `src/core/eval/decimal.ts` 1-to-1)
 * - `CanonInterval<T>` and Allen helpers (matching `src/core/eval/interval.ts`)
 * - Unicode scalar `cmpCodePoint` and all 15 `list_*` combinators + `toListSorted`
 */

export interface RuntimeHelperSpec {
  readonly name: string;
  readonly deps: readonly string[];
  readonly lines: readonly string[];
}

export const V09_DECIMAL_TYPE_NAMES = new Set<string>(['CanonRoundingMode', 'CanonDecimal', 'CanonDecimalError']);

export const V09_INTERVAL_TYPE_NAMES = new Set<string>(['CanonInterval']);

export const V09_DECIMAL_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  {
    name: 'CanonRoundingMode',
    deps: [],
    lines: ["export type CanonRoundingMode = 'half_even' | 'half_up' | 'half_down' | 'floor' | 'ceil' | 'trunc';"],
  },
  {
    name: 'CanonDecimal',
    deps: [],
    lines: [
      'export interface CanonDecimal {',
      "  readonly kind: 'decimal';",
      '  readonly mantissa: bigint;',
      '  readonly scale: number;',
      '}',
    ],
  },
  {
    name: 'CanonDecimalError',
    deps: [],
    lines: [
      'export class CanonDecimalError extends Error {',
      '  readonly code: string;',
      '  constructor(code: string, message: string) {',
      '    super(message);',
      "    this.name = 'CanonDecimalError';",
      '    this.code = code;',
      '  }',
      '}',
    ],
  },
  {
    name: '_decPow10',
    deps: ['CanonDecimalError'],
    lines: [
      'const _DEC_POW10: bigint[] = [1n];',
      'for (let _i = 1; _i <= 76; _i++) _DEC_POW10.push(_DEC_POW10[_i - 1]! * 10n);',
      'export function _decPow10(n: number): bigint {',
      "  if (!Number.isInteger(n) || n < 0) throw new CanonDecimalError('invalid_scale', `Invalid exponent ${n}`);",
      '  const c = _DEC_POW10[n];',
      '  if (c !== undefined) return c;',
      '  let r = _DEC_POW10[76]!;',
      '  for (let i = 76; i < n; i++) r *= 10n;',
      '  return r;',
      '}',
    ],
  },
  {
    name: 'makeCanonDecimal',
    deps: ['CanonDecimal'],
    lines: [
      'export function makeCanonDecimal(mantissa: bigint, scale: number): CanonDecimal {',
      "  return { kind: 'decimal', mantissa: mantissa === 0n ? 0n : mantissa, scale };",
      '}',
    ],
  },
  {
    name: 'parseCanonDecimalLiteral',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal'],
    lines: [
      'const _DEC_LIT_RE = /^(-)?([0-9]+)(?:\\.([0-9]+))?$/;',
      'export function parseCanonDecimalLiteral(raw: string): CanonDecimal {',
      '  const m = _DEC_LIT_RE.exec(raw);',
      "  if (!m) throw new CanonDecimalError('invalid_literal', `Invalid decimal literal: ${JSON.stringify(raw)}`);",
      "  const frac = m[3] ?? '';",
      '  if (frac.length > 38) throw new CanonDecimalError(\'invalid_scale\', `Scale ${frac.length} exceeds 38`);',
      '  const digits = BigInt(m[2]! + frac);',
      "  return makeCanonDecimal(m[1] === '-' ? -digits : digits, frac.length);",
      '}',
    ],
  },
  {
    name: 'parseCanonDecimalFixed',
    deps: ['CanonDecimal', 'CanonDecimalError', 'parseCanonDecimalLiteral', '_decPow10'],
    lines: [
      'export function parseCanonDecimalFixed(raw: string, precision: number, scale: number): CanonDecimal {',
      '  if (!Number.isInteger(precision) || precision < 1 || precision > 38) {',
      "    throw new CanonDecimalError('precision_out_of_range', `Invalid precision ${precision}`);",
      '  }',
      '  if (!Number.isInteger(scale) || scale < 0 || scale > precision) {',
      "    throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale} for precision ${precision}`);",
      '  }',
      '  const parsed = parseCanonDecimalLiteral(raw);',
      "  if (parsed.scale !== scale) throw new CanonDecimalError('invalid_scale', `Expected scale ${scale}, got ${parsed.scale}`);",
      '  const mag = parsed.mantissa < 0n ? -parsed.mantissa : parsed.mantissa;',
      "  if (mag >= _decPow10(precision)) throw new CanonDecimalError('overflow', `Decimal ${raw} exceeds precision ${precision}`);",
      '  return parsed;',
      '}',
    ],
  },
  {
    name: 'parseCanonDecimalNumber',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10'],
    lines: [
      'export function parseCanonDecimalNumber(n: number, precision: number, scale: number): CanonDecimal {',
      "  if (!Number.isFinite(n)) throw new CanonDecimalError('invalid_literal', `Invalid decimal number: ${n}`);",
      '  if (!Number.isInteger(precision) || precision < 1 || precision > 38) {',
      "    throw new CanonDecimalError('precision_out_of_range', `Invalid precision ${precision}`);",
      '  }',
      '  if (!Number.isInteger(scale) || scale < 0 || scale > precision) {',
      "    throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale} for precision ${precision}`);",
      '  }',
      '  const raw = String(n);',
      '  const m = /^(-)?([0-9]+)(?:\\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(raw);',
      "  if (!m) throw new CanonDecimalError('invalid_literal', `Invalid decimal number: ${raw}`);",
      "  const neg = m[1] === '-';",
      "  const frac = m[3] ?? '';",
      "  const exp = Number(m[4] ?? '0');",
      '  const digits = m[2]! + frac;',
      '  const decPos = m[2]!.length + exp;',
      "  let intP = ''; let fracP = '';",
      "  if (decPos <= 0) { intP = '0'; fracP = '0'.repeat(-decPos) + digits; }",
      "  else if (decPos >= digits.length) { intP = digits + '0'.repeat(decPos - digits.length); fracP = ''; }",
      '  else { intP = digits.slice(0, decPos); fracP = digits.slice(decPos); }',
      "  const trimmedFrac = fracP.replace(/0+$/, '');",
      "  if (trimmedFrac.length > scale) throw new CanonDecimalError('invalid_scale', `Decimal number ${raw} exceeds scale ${scale}`);",
      "  const padded = intP + trimmedFrac.padEnd(scale, '0');",
      '  const mag = BigInt(padded);',
      "  if (mag >= _decPow10(precision)) throw new CanonDecimalError('overflow', `Decimal ${raw} exceeds precision ${precision}`);",
      '  return makeCanonDecimal(neg ? -mag : mag, scale);',
      '}',
    ],
  },
  {
    name: 'formatCanonDecimal',
    deps: ['CanonDecimal', 'CanonDecimalError'],
    lines: [
      'export function formatCanonDecimal(d: CanonDecimal): string {',
      "  if (!Number.isInteger(d.scale) || d.scale < 0) throw new CanonDecimalError('invalid_scale', `Invalid scale ${d.scale}`);",
      "  if (d.mantissa === 0n) return d.scale === 0 ? '0' : `0.${'0'.repeat(d.scale)}`;",
      '  const neg = d.mantissa < 0n;',
      '  const digits = (neg ? -d.mantissa : d.mantissa).toString();',
      "  const prefix = neg ? '-' : '';",
      '  if (d.scale === 0) return prefix + digits;',
      "  if (digits.length <= d.scale) return `${prefix}0.${'0'.repeat(d.scale - digits.length)}${digits}`;",
      '  const split = digits.length - d.scale;',
      '  return `${prefix}${digits.slice(0, split)}.${digits.slice(split)}`;',
      '}',
    ],
  },
  {
    name: 'cmpCanonDecimal',
    deps: ['CanonDecimal', '_decPow10'],
    lines: [
      'export function cmpCanonDecimal(a: CanonDecimal, b: CanonDecimal): -1 | 0 | 1 {',
      '  const am = a.scale < b.scale ? a.mantissa * _decPow10(b.scale - a.scale) : a.mantissa;',
      '  const bm = a.scale > b.scale ? b.mantissa * _decPow10(a.scale - b.scale) : b.mantissa;',
      '  return am < bm ? -1 : am > bm ? 1 : 0;',
      '}',
    ],
  },
  {
    name: 'negCanonDecimal',
    deps: ['CanonDecimal', 'makeCanonDecimal'],
    lines: ['export function negCanonDecimal(a: CanonDecimal): CanonDecimal { return makeCanonDecimal(-a.mantissa, a.scale); }'],
  },
  {
    name: 'absCanonDecimal',
    deps: ['CanonDecimal', 'makeCanonDecimal'],
    lines: [
      'export function absCanonDecimal(a: CanonDecimal): CanonDecimal {',
      '  return makeCanonDecimal(a.mantissa < 0n ? -a.mantissa : a.mantissa, a.scale);',
      '}',
    ],
  },
  {
    name: 'addCanonDecimal',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10'],
    lines: [
      'export function addCanonDecimal(a: CanonDecimal, b: CanonDecimal): CanonDecimal {',
      '  const s = a.scale >= b.scale ? a.scale : b.scale;',
      '  const m = a.scale === b.scale ? a.mantissa + b.mantissa : a.scale < b.scale ? a.mantissa * _decPow10(b.scale - a.scale) + b.mantissa : a.mantissa + b.mantissa * _decPow10(a.scale - b.scale);',
      "  if ((m < 0n ? -m : m) >= _decPow10(38)) throw new CanonDecimalError('overflow', `Decimal addition overflow: result exceeds precision 38 at scale ${s}.`);",
      '  return makeCanonDecimal(m, s);',
      '}',
    ],
  },
  {
    name: 'subCanonDecimal',
    deps: ['CanonDecimal', 'addCanonDecimal', 'negCanonDecimal'],
    lines: ['export function subCanonDecimal(a: CanonDecimal, b: CanonDecimal): CanonDecimal { return addCanonDecimal(a, negCanonDecimal(b)); }'],
  },
  {
    name: 'mulCanonDecimal',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10'],
    lines: [
      'export function mulCanonDecimal(a: CanonDecimal, b: CanonDecimal): CanonDecimal {',
      '  const m = a.mantissa * b.mantissa;',
      "  if ((m < 0n ? -m : m) >= _decPow10(38)) throw new CanonDecimalError('overflow', `Decimal multiplication overflow: result exceeds precision 38.`);",
      '  return makeCanonDecimal(m, a.scale + b.scale);',
      '}',
    ],
  },
  {
    name: 'roundBigIntRatio',
    deps: ['CanonRoundingMode', 'CanonDecimalError'],
    lines: [
      'export function roundBigIntRatio(num: bigint, den: bigint, mode: CanonRoundingMode): bigint {',
      "  if (den === 0n) throw new CanonDecimalError('div_by_zero', 'Decimal division by zero.');",
      '  if (num === 0n) return 0n;',
      '  const neg = (num < 0n) !== (den < 0n);',
      '  const absNum = num < 0n ? -num : num;',
      '  const absDen = den < 0n ? -den : den;',
      '  const q = absNum / absDen;',
      '  const r = absNum % absDen;',
      '  if (r === 0n) { const s = neg ? -q : q; return s === 0n ? 0n : s; }',
      '  const inc =',
      "    mode === 'trunc' ? false",
      "    : mode === 'floor' ? neg",
      "    : mode === 'ceil' ? !neg",
      "    : mode === 'half_up' ? 2n * r >= absDen",
      "    : mode === 'half_down' ? 2n * r > absDen",
      '    : 2n * r > absDen || (2n * r === absDen && (q & 1n) === 1n);',
      '  const mag = inc ? q + 1n : q;',
      '  const s = neg ? -mag : mag;',
      '  return s === 0n ? 0n : s;',
      '}',
    ],
  },
  {
    name: 'roundCanonDecimal',
    deps: ['CanonDecimal', 'CanonRoundingMode', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10', 'roundBigIntRatio'],
    lines: [
      'export function roundCanonDecimal(val: CanonDecimal, scale: number, mode: CanonRoundingMode): CanonDecimal {',
      "  if (!Number.isInteger(scale) || scale < 0 || scale > 38) throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale}`);",
      '  if (scale === val.scale) return makeCanonDecimal(val.mantissa, scale);',
      '  if (scale > val.scale) return makeCanonDecimal(val.mantissa * _decPow10(scale - val.scale), scale);',
      '  return makeCanonDecimal(roundBigIntRatio(val.mantissa, _decPow10(val.scale - scale), mode), scale);',
      '}',
    ],
  },
  {
    name: 'divCanonDecimal',
    deps: ['CanonDecimal', 'CanonRoundingMode', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10', 'roundBigIntRatio'],
    lines: [
      'export function divCanonDecimal(num: CanonDecimal, den: CanonDecimal, scale: number, mode: CanonRoundingMode): CanonDecimal {',
      "  if (!Number.isInteger(scale) || scale < 0 || scale > 38) throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale}`);",
      "  if (den.mantissa === 0n) throw new CanonDecimalError('div_by_zero', 'Decimal division by zero.');",
      '  const shift = scale + den.scale - num.scale;',
      '  const sNum = shift >= 0 ? num.mantissa * _decPow10(shift) : num.mantissa;',
      '  const sDen = shift >= 0 ? den.mantissa : den.mantissa * _decPow10(-shift);',
      '  return makeCanonDecimal(roundBigIntRatio(sNum, sDen, mode), scale);',
      '}',
    ],
  },
  {
    name: 'fitCanonDecimal',
    deps: ['CanonDecimal', 'CanonResult', 'ok', 'err', 'makeCanonDecimal', 'formatCanonDecimal', '_decPow10'],
    lines: [
      'export function fitCanonDecimal(val: CanonDecimal, precision: number, scale: number): CanonResult<CanonDecimal, string> {',
      '  if (!Number.isInteger(precision) || !Number.isInteger(scale) || precision < 1 || precision > 38 || scale < 0 || scale > precision) {',
      '    return err(`Invalid Decimal(${precision}, ${scale})`);',
      '  }',
      '  let mantissa = val.mantissa;',
      '  if (val.scale < scale) mantissa *= _decPow10(scale - val.scale);',
      '  else if (val.scale > scale) {',
      '    const f = _decPow10(val.scale - scale);',
      '    if (val.mantissa % f !== 0n) return err(`Decimal ${formatCanonDecimal(val)} loses non-zero digits at scale ${scale}.`);',
      '    mantissa = val.mantissa / f;',
      '  }',
      '  const v = makeCanonDecimal(mantissa, scale);',
      '  if ((v.mantissa < 0n ? -v.mantissa : v.mantissa) >= _decPow10(precision)) {',
      '    return err(`Decimal ${formatCanonDecimal(v)} exceeds precision ${precision}.`);',
      '  }',
      '  return ok(v);',
      '}',
    ],
  },
  {
    name: 'decimalFromInt',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal', '_decPow10'],
    lines: [
      'export function decimalFromInt(val: bigint, scale: number): CanonDecimal {',
      "  if (!Number.isInteger(scale) || scale < 0 || scale > 38) throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale}`);",
      '  return makeCanonDecimal(val * _decPow10(scale), scale);',
      '}',
    ],
  },
  {
    name: 'sumCanonDecimals',
    deps: ['CanonDecimal', 'CanonDecimalError', 'makeCanonDecimal', 'formatCanonDecimal', '_decPow10'],
    lines: [
      'export function sumCanonDecimals(values: readonly CanonDecimal[], scale: number): CanonDecimal {',
      "  if (!Number.isInteger(scale) || scale < 0 || scale > 38) throw new CanonDecimalError('invalid_scale', `Invalid scale ${scale}`);",
      '  let total = 0n;',
      '  for (const val of values) {',
      '    if (val.scale === scale) total += val.mantissa;',
      '    else if (val.scale < scale) total += val.mantissa * _decPow10(scale - val.scale);',
      '    else {',
      '      const f = _decPow10(val.scale - scale);',
      "      if (val.mantissa % f !== 0n) throw new CanonDecimalError('invalid_scale', `Cannot align ${formatCanonDecimal(val)} to scale ${scale}`);",
      '      total += val.mantissa / f;',
      '    }',
      '  }',
      '  if ((total < 0n ? -total : total) >= _decPow10(38)) throw new CanonDecimalError(\'overflow\', `Decimal sum overflow: result exceeds precision 38 at scale ${scale}.`);',
      '  return makeCanonDecimal(total, scale);',
      '}',
    ],
  },
];

export const V09_INTERVAL_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  {
    name: 'CanonInterval',
    deps: [],
    lines: ['export type CanonInterval<T> = Readonly<{ start: T; end: T }>;'],
  },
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
    lines: ['export function intervalSpanDecimal(i: CanonInterval<CanonDecimal>): CanonDecimal { return subCanonDecimal(i.end, i.start); }'],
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
  { name: 'list_find', deps: [], lines: ['export function list_find<T>(xs: readonly T[], pred: (x: T) => boolean): T | null { for (const x of xs) if (pred(x)) return x; return null; }'] },
  { name: 'list_find_boxed', deps: ['CanonOption', 'canonSome', 'canonNone'], lines: ['export function list_find_boxed<T>(xs: readonly T[], pred: (x: T) => boolean): CanonOption<T> { for (const x of xs) if (pred(x)) return canonSome(x); return canonNone<T>(); }'] },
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
  { name: 'list_sort_by', deps: [], lines: ['export function list_sort_by<T, K extends readonly unknown[]>(xs: readonly T[], keyFn: (item: T) => K, cmpKeys: (a: K, b: K) => number): readonly T[] { return xs.map((item, idx) => ({ item, idx, keys: keyFn(item) })).sort((a, b) => { const c = cmpKeys(a.keys, b.keys); return c !== 0 ? c : a.idx - b.idx; }).map((d) => d.item); }'] },
  { name: 'list_min_by', deps: [], lines: ['export function list_min_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): T | null { if (xs.length === 0) return null; let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) < 0) { best = x; bestK = k; } } return best; }'] },
  { name: 'list_min_by_boxed', deps: ['CanonOption', 'canonSome', 'canonNone', 'canonCompare'], lines: ['export function list_min_by_boxed<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): CanonOption<T> { if (xs.length === 0) return canonNone<T>(); let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) < 0) { best = x; bestK = k; } } return canonSome(best); }'] },
  { name: 'list_max_by', deps: [], lines: ['export function list_max_by<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): T | null { if (xs.length === 0) return null; let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) > 0) { best = x; bestK = k; } } return best; }'] },
  { name: 'list_max_by_boxed', deps: ['CanonOption', 'canonSome', 'canonNone', 'canonCompare'], lines: ['export function list_max_by_boxed<T, K>(xs: readonly T[], keyFn: (x: T) => K, keyCmp: (a: K, b: K) => number = canonCompare): CanonOption<T> { if (xs.length === 0) return canonNone<T>(); let best = xs[0]!; let bestK = keyFn(best); for (let i = 1; i < xs.length; i++) { const x = xs[i]!; const k = keyFn(x); if (keyCmp(k, bestK) > 0) { best = x; bestK = k; } } return canonSome(best); }'] },
];

export const V09_ALL_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  ...V09_DECIMAL_RUNTIME_BLOCKS,
  ...V09_INTERVAL_RUNTIME_BLOCKS,
  ...V09_LIST_RUNTIME_BLOCKS,
];

export const V09_RUNTIME_TYPES = new Set<string>([...V09_DECIMAL_TYPE_NAMES, ...V09_INTERVAL_TYPE_NAMES]);
export const V09_RUNTIME_VALUES = new Set<string>(
  V09_ALL_RUNTIME_BLOCKS.filter(b => !V09_RUNTIME_TYPES.has(b.name)).map(b => b.name),
);
