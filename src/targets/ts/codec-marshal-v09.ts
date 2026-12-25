/**
 * Canon v0.9 wire-marshaling helpers (`Decimal`, `Interval`, `temporal: iso_string`,
 * and `..rest` catchall records) split from `codec-marshal.ts`.
 */

import type { CodecOptions } from '../../core/config-codec.ts';
import { fitDecimal, formatDecimal, parseDecimalFixed, parseDecimalLiteral } from '../../core/eval/decimal.ts';
import { makeCanonMap, type CanonValue } from '../../core/eval/values.ts';
import type { SemType } from '../../core/types.ts';

const ISO_TS_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DUR_RE = /^(-)?P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:\.(\d{1,3}))?S)?)?$/;

export function decimalCanonToWire(val: CanonValue, u: Extract<SemType, { kind: 'decimal' }>, opts: CodecOptions): string | number {
  const dec = val.kind === 'decimal' ? val : { kind: 'decimal' as const, mantissa: 0n, scale: u.scale };
  const fitted = fitDecimal(dec, u.precision, u.scale);
  if (!fitted.ok) throw new Error(fitted.error);
  const txt = formatDecimal(fitted.value);
  return (opts.decimal ?? 'string') === 'number' ? Number(txt) : txt;
}

export function wireToDecimalCanon(raw: unknown, u: Extract<SemType, { kind: 'decimal' }>): CanonValue {
  if (typeof raw === 'object' && raw !== null && (raw as { kind?: unknown }).kind === 'decimal') {
    const d = raw as { readonly kind: 'decimal'; readonly mantissa: bigint; readonly scale: number };
    const fitted = fitDecimal(d, u.precision, u.scale);
    if (!fitted.ok) throw new Error(fitted.error);
    return fitted.value;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw new Error(`Invalid Decimal number: ${String(raw)}`);
    const parsed = parseDecimalLiteral(raw.toFixed(u.scale));
    const fitted = fitDecimal(parsed, u.precision, u.scale);
    if (!fitted.ok) throw new Error(fitted.error);
    return fitted.value;
  }
  if (typeof raw === 'string') {
    return parseDecimalFixed(raw, u.precision, u.scale);
  }
  throw new Error(`Cannot decode Decimal(${u.precision}, ${u.scale}) from ${typeof raw}`);
}

export function formatIsoDurationTicks(ms: bigint): string {
  const neg = ms < 0n;
  const a = neg ? -ms : ms;
  const s = a / 1000n;
  const f = a % 1000n;
  const frac = f === 0n ? '' : `.${f.toString().padStart(3, '0').replace(/0+$/, '')}`;
  return `${neg ? '-' : ''}PT${s}${frac}S`;
}

export function parseIsoDurationTicks(raw: string): bigint {
  const m = ISO_DUR_RE.exec(raw);
  if (m === null) throw new Error(`Invalid ISO-8601 duration: ${JSON.stringify(raw)}`);
  const [, sign, d, h, min, sec, frac] = m;
  if (!d && !h && !min && !sec) throw new Error(`Invalid empty ISO-8601 duration: ${JSON.stringify(raw)}`);
  if (raw.includes('T') && !h && !min && !sec) throw new Error(`Invalid ISO-8601 duration: ${JSON.stringify(raw)}`);
  let ms = BigInt(d ?? '0') * 86400000n + BigInt(h ?? '0') * 3600000n + BigInt(min ?? '0') * 60000n + BigInt(sec ?? '0') * 1000n;
  if (frac) ms += BigInt(frac.padEnd(3, '0'));
  return sign === '-' ? -ms : ms;
}

export function parseIsoTimestampTicks(raw: string): bigint {
  if (!ISO_TS_OFFSET_RE.test(raw)) throw new Error(`Invalid ISO-8601 timestamp: ${JSON.stringify(raw)}`);
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO-8601 timestamp: ${JSON.stringify(raw)}`);
  return BigInt(ms);
}

export function intervalCanonToWire(
  val: CanonValue,
  u: Extract<SemType, { kind: 'interval' }>,
  toWire: (v: CanonValue, t: SemType) => unknown,
): { readonly start: unknown; readonly end: unknown } {
  if (val.kind !== 'interval') throw new Error(`Expected interval CanonValue, got ${val.kind}`);
  return { start: toWire(val.start, u.elem), end: toWire(val.end, u.elem) };
}

export function wireToIntervalCanon(
  raw: unknown,
  u: Extract<SemType, { kind: 'interval' }>,
  toCanon: (v: unknown, t: SemType) => CanonValue,
): CanonValue {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Expected Interval object with start/end, got ${typeof raw}`);
  }
  const obj = raw as Record<string, unknown>;
  return { kind: 'interval', start: toCanon(obj.start, u.elem), end: toCanon(obj.end, u.elem) };
}

export function writeRestEntriesToWire(
  out: Record<string, unknown>,
  restVal: CanonValue | undefined,
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  toWire: (v: CanonValue, t: SemType) => unknown,
): void {
  if (restVal === undefined || restVal.kind !== 'map') return;
  for (const entry of restVal.entries) {
    const wk = String(toWire(entry.key, rest.keyType));
    const wv = toWire(entry.value, rest.valueType);
    Object.defineProperty(out, wk, { value: wv, enumerable: true, configurable: true, writable: true });
  }
}

export function readRestEntriesFromWire(
  obj: Record<string, unknown>,
  fixedWireKeys: ReadonlySet<string>,
  rest: NonNullable<Extract<SemType, { kind: 'record' }>['restField']>,
  toCanon: (v: unknown, t: SemType) => CanonValue,
): CanonValue {
  const entries: { key: CanonValue; value: CanonValue }[] = [];
  for (const rk of Object.keys(obj)) {
    if (fixedWireKeys.has(rk)) continue;
    entries.push({ key: toCanon(rk, rest.keyType), value: toCanon(obj[rk], rest.valueType) });
  }
  return makeCanonMap(entries);
}
