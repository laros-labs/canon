/**
 * Zod 4 lowering helpers for Canon v0.9 types (`Decimal(P, S)`, `Interval<T>`,
 * `temporal: iso_string | epoch_ms | temporal_api`, and record-level `where`).
 *
 * Guarantees `*WireSchema` stays 100% `.transform`-free (`z.toJSONSchema`-safe)
 * in both `decimal_runtime = "builtin"` and `decimal_runtime = "metior"`.
 */

import type { Expr } from '../../../core/ast-expr.ts';
import { wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { CodecOptions } from '../../../core/config-codec.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { lowerWhereToZodChains } from './zod-refinements.ts';

export type TsZodDecimalRuntime = 'builtin' | 'metior';

/** Builds a regex source matching canonical fixed-scale `Decimal(P, S)` strings. */
export function decimalFixedRegexSource(precision: number, scale: number): string {
  if (scale === 0) {
    return precision === 1 ? '^-?[0-9]$' : `^-?(?:0|[1-9][0-9]{0,${precision - 1}})$`;
  }
  const intDigits = precision - scale;
  if (intDigits <= 0) {
    return `^-?0\\.[0-9]{${scale}}$`;
  }
  return `^-?(?:0|[1-9][0-9]{0,${intDigits - 1}})\\.[0-9]{${scale}}$`;
}

/** Emits a transform-free `*WireSchema` expression for `Decimal(P, S)`. */
export function emitZodDecimalWireExpr(
  u: Extract<SemType, { kind: 'decimal' }>,
  opts: CodecOptions,
): string {
  const mode = opts.decimal ?? 'string';
  if (mode === 'number') {
    const p = u.precision;
    const s = u.scale;
    return (
      `z.number().finite().check((ctx) => { ` +
      `try { _canonNumToFixed(ctx.value, ${s}, ${p}); } ` +
      `catch (_e) { ctx.issues.push({ code: "custom", message: _e instanceof Error ? _e.message : "Invalid decimal number", input: ctx.value }); } ` +
      `})`
    );
  }
  const rx = decimalFixedRegexSource(u.precision, u.scale);
  return `z.string().regex(/${rx}/)`;
}

/** Emits a transform-free `*WireSchema` expression for `Timestamp` or `Duration` under `opts.temporal`. */
export function emitZodTemporalWireExpr(
  kind: 'timestamp' | 'duration',
  opts: CodecOptions,
): string | null {
  const tMode = opts.temporal;
  if (tMode === undefined) return null;
  if (tMode === 'epoch_ms') {
    return (kind === 'timestamp' ? (opts.timestamp_int ?? opts.int) : (opts.duration_int ?? opts.int)) === 'bigint'
      ? 'z.bigint()'
      : 'z.int()';
  }
  // Both 'iso_string' and 'temporal_api' use ISO string on the wire so *WireSchema stays JSON-Schema safe.
  if (kind === 'timestamp') {
    return 'z.iso.datetime()';
  }
  return 'z.string().regex(/^[+-]?P(?:\\d+D)?(?:T(?:\\d+H)?(?:\\d+M)?(?:\\d+(?:\\.\\d+)?S)?)?$/).check((ctx) => { if (_canonParseIsoDurationMs(ctx.value) === null) ctx.issues.push({ code: "custom", message: "Invalid ISO-8601 duration", input: ctx.value }); })';
}

/** Emits TS type string for `Decimal(P, S)` on either wire or domain surface. */
export function emitZodDecimalTS(
  u: Extract<SemType, { kind: 'decimal' }>,
  opts: CodecOptions,
  mode: 'wire' | 'domain',
  decimalRuntime: TsZodDecimalRuntime,
): string {
  if (mode === 'wire') {
    void u;
    return (opts.decimal ?? 'string') === 'number' ? 'number' : 'string';
  }
  return decimalRuntime === 'metior' ? 'Dec' : 'CanonDecimal';
}

/** Emits TS type string for `Timestamp` / `Duration` when `opts.temporal` is set. */
export function emitZodTemporalTS(
  kind: 'timestamp' | 'duration',
  opts: CodecOptions,
  mode: 'wire' | 'domain',
): string | null {
  const tMode = opts.temporal;
  if (tMode === undefined) return null;
  if (tMode === 'epoch_ms') {
    return (kind === 'timestamp' ? (opts.timestamp_int ?? opts.int) : (opts.duration_int ?? opts.int)) === 'bigint'
      ? 'bigint'
      : 'number';
  }
  if (mode === 'wire' || tMode === 'iso_string') return 'string';
  return kind === 'timestamp' ? 'Temporal.Instant' : 'Temporal.Duration';
}

/** Emits a codec decode/encode expression for `Decimal(P, S)`. */
export function emitZodDecimalCodecExpr(
  val: string,
  u: Extract<SemType, { kind: 'decimal' }>,
  opts: CodecOptions,
  dir: 'decode' | 'encode',
  decimalRuntime: TsZodDecimalRuntime,
): string {
  const isNum = (opts.decimal ?? 'string') === 'number';
  if (dir === 'decode') {
    const strExpr = isNum
      ? `_canonNumToFixed(${val}, ${u.scale}, ${u.precision})`
      : val;
    if (decimalRuntime === 'metior') {
      return `toDec(_canonNormDecZero(${strExpr}))`;
    }
    return `parseCanonDecimalFixed(${strExpr}, ${u.precision}, ${u.scale})`;
  }
  const fmt = decimalRuntime === 'metior'
    ? `formatDec(${val}, ${u.scale})`
    : `formatCanonDecimal(_canonAlignDecScale(${val}, ${u.scale}))`;
  return isNum ? `Number(${fmt})` : fmt;
}

/** Emits a codec decode/encode expression for `Temporal.Instant` / `Temporal.Duration`. */
export function emitZodTemporalCodecExpr(
  val: string,
  kind: 'timestamp' | 'duration',
  opts: CodecOptions,
  dir: 'decode' | 'encode',
): string | null {
  if (opts.temporal !== 'temporal_api') return null;
  if (dir === 'decode') {
    return kind === 'timestamp'
      ? `Temporal.Instant.from(${val} as string)`
      : `Temporal.Duration.from(${val} as string)`;
  }
  return `(${val} as { toString(): string }).toString()`;
}

/** Lowers a record-level `where` clause into Zod 4 `.check(...)` chains. */
export function lowerRecordWhereToZodCheck(
  where: Expr | undefined,
  recType: Extract<SemType, { kind: 'record' }>,
  opts: CodecOptions,
  meta: AppCodecMeta,
  typeName: string,
  enumMemberMap?: ReadonlyMap<string, string>,
): { readonly chains: readonly string[]; readonly omittedCount: number; readonly usesIanaTz: boolean; readonly usesDecimalCmpStr?: boolean } {
  if (where === undefined) return { chains: [], omittedCount: 0, usesIanaTz: false, usesDecimalCmpStr: false };
  return lowerWhereToZodChains(where, recType, opts, meta, typeName, enumMemberMap);
}

/** Returns `true` when `t` needs an interval ordering `.check(...)` helper. */
export function intervalNeedsDecimalCmp(elem: SemType): boolean {
  return unwrapType(elem).kind === 'decimal';
}

/** Returns runtime comparator expression for Zod interval ordering check on the wire surface. */
export function zodIntervalWireCmpExpr(elem: SemType, opts: CodecOptions): string {
  const u = unwrapType(elem);
  if (u.kind === 'decimal') {
    return (opts.decimal ?? 'string') === 'number'
      ? '((a: number, b: number) => a < b ? -1 : a > b ? 1 : 0)'
      : '_canonCmpDecStr';
  }
  if (u.kind === 'timestamp' && (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api')) {
    return '((a: string, b: string) => { const pa = Date.parse(a); const pb = Date.parse(b); return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (u.kind === 'duration' && (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api')) {
    return '((a: string, b: string) => { const pa = _canonParseIsoDurationMs(a); const pb = _canonParseIsoDurationMs(b); if (pa === null || pb === null) return 0; return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (u.kind === 'timestamp' && opts.wire === 'string') {
    return '((a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)';
  }
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration' || (u.kind === 'refined' && u.base === 'int')) {
    return '((a: bigint | number, b: bigint | number) => a < b ? -1 : a > b ? 1 : 0)';
  }
  if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    return '_canonCmpCodePoint';
  }
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    const members = wireEnumMembers(u, opts);
    return `((a: string, b: string) => ${JSON.stringify(members)}.indexOf(a) - ${JSON.stringify(members)}.indexOf(b))`;
  }
  return '((a: unknown, b: unknown) => String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0)';
}

/** Helper runtime blocks emitted in `*.zod.canon.ts` only when referenced. */
export function appendZodV09Helpers(
  lines: string[],
  flags: {
    readonly usesDecimalBuiltin: boolean;
    readonly usesDecimalMetior: boolean;
    readonly usesDecimalCmpStr: boolean;
    readonly usesDecimalNumConv: boolean;
    readonly usesCodePointCmp: boolean;
    readonly usesIsoDurationParse?: boolean;
  },
): void {
  if (flags.usesIsoDurationParse) {
    lines.push(
      'function _canonParseIsoDurationMs(s: string): bigint | null {',
      '  const m = /^([+-])?P(?:(\\d+)D)?(?:T(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)(?:\\.(\\d+))?S)?)?$/.exec(s);',
      '  if (!m) return null;',
      '  const [, sign, d, h, min, sec, frac] = m;',
      '  if (!d && !h && !min && !sec) return null;',
      '  if (s.includes("T") && !h && !min && !sec) return null;',
      '  let ms = BigInt(d ?? "0") * 86400000n + BigInt(h ?? "0") * 3600000n + BigInt(min ?? "0") * 60000n + BigInt(sec ?? "0") * 1000n;',
      '  if (frac) {',
      '    if (frac.length > 3 && /[^0]/.test(frac.slice(3))) return null;',
      '    ms += BigInt(frac.slice(0, 3).padEnd(3, "0"));',
      '  }',
      '  return sign === "-" ? -ms : ms;',
      '}',
      '',
    );
  }
  if (flags.usesCodePointCmp) {
    lines.push(
      'function _canonCmpCodePoint(a: string, b: string): number {',
      '  let i = 0; let j = 0;',
      '  while (i < a.length && j < b.length) {',
      '    const ca = a.codePointAt(i)!; const cb = b.codePointAt(j)!;',
      '    if (ca !== cb) return ca < cb ? -1 : 1;',
      '    i += ca > 0xffff ? 2 : 1; j += cb > 0xffff ? 2 : 1;',
      '  }',
      '  return i < a.length ? 1 : j < b.length ? -1 : 0;',
      '}',
      '',
    );
  }
  if (flags.usesDecimalCmpStr) {
    lines.push(
      'function _canonCmpDecStr(a: string, b: string): number {',
      '  const parse = (s: string): { m: bigint; sc: number } => {',
      '    const m = /^(-)?([0-9]+)(?:\\.([0-9]+))?$/.exec(s);',
      '    if (!m) return { m: 0n, sc: 0 };',
      '    const f = m[3] ?? ""; let v = BigInt(m[2]! + f); if (m[1] === "-") v = -v;',
      '    return { m: v === 0n ? 0n : v, sc: f.length };',
      '  };',
      '  const pa = parse(a); const pb = parse(b);',
      '  const am = pa.sc < pb.sc ? pa.m * 10n ** BigInt(pb.sc - pa.sc) : pa.m;',
      '  const bm = pa.sc > pb.sc ? pb.m * 10n ** BigInt(pa.sc - pb.sc) : pb.m;',
      '  return am < bm ? -1 : am > bm ? 1 : 0;',
      '}',
      '',
    );
  }
  if (flags.usesDecimalNumConv) {
    lines.push(
      'function _canonNumToFixed(n: number, scale: number, precision = 38): string {',
      '  if (!Number.isFinite(n)) throw new RangeError(`Invalid decimal number: ${n}`);',
      '  const s = String(n);',
      '  const m = /^(-)?([0-9]+)(?:\\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(s);',
      '  if (!m) throw new RangeError(`Invalid decimal number: ${s}`);',
      '  const neg = m[1] === "-";',
      '  const frac = m[3] ?? "";',
      '  const exp = Number(m[4] ?? "0");',
      '  const digits = m[2]! + frac;',
      '  const decPos = m[2]!.length + exp;',
      '  let intP = ""; let fracP = "";',
      '  if (decPos <= 0) { intP = "0"; fracP = "0".repeat(-decPos) + digits; }',
      '  else if (decPos >= digits.length) { intP = digits + "0".repeat(decPos - digits.length); fracP = ""; }',
      '  else { intP = digits.slice(0, decPos); fracP = digits.slice(decPos); }',
      '  const trimmedFrac = fracP.replace(/0+$/, "");',
      '  if (trimmedFrac.length > scale) throw new RangeError(`Decimal scale exceeds ${scale}`);',
      '  const paddedFrac = trimmedFrac.padEnd(scale, "0");',
      '  const mag = BigInt(intP + paddedFrac);',
      '  if (mag >= 10n ** BigInt(precision)) throw new RangeError(`Decimal exceeds precision ${precision}`);',
      '  if (mag === 0n) return scale === 0 ? "0" : `0.${"0".repeat(scale)}`;',
      '  const cleanInt = intP.replace(/^0+/, "") || "0";',
      '  const body = scale === 0 ? cleanInt : `${cleanInt}.${paddedFrac}`;',
      '  return neg ? `-${body}` : body;',
      '}',
      '',
    );
  }
  if (flags.usesDecimalMetior) {
    lines.push(
      'function _canonNormDecZero(raw: string): string {',
      '  return /^-0(?:\\.0+)?$/.test(raw) ? raw.slice(1) : raw;',
      '}',
      '',
    );
  }
  if (flags.usesDecimalBuiltin) {
    lines.push(
      'export interface CanonDecimal { readonly kind: "decimal"; readonly mantissa: bigint; readonly scale: number; }',
      'function _canonPow10(n: number): bigint { return 10n ** BigInt(n); }',
      'function parseCanonDecimalFixed(raw: string, precision: number, scale: number): CanonDecimal {',
      '  const m = /^(-)?([0-9]+)(?:\\.([0-9]+))?$/.exec(raw);',
      '  if (!m) throw new RangeError(`Invalid decimal literal: ${JSON.stringify(raw)}`);',
      '  const frac = m[3] ?? "";',
      '  if (frac.length !== scale) throw new RangeError(`Expected scale ${scale}, got ${frac.length}`);',
      '  let mant = BigInt(m[2]! + frac);',
      '  if (m[1] === "-") mant = -mant;',
      '  if (mant === 0n) mant = 0n;',
      '  if ((mant < 0n ? -mant : mant) >= _canonPow10(precision)) throw new RangeError(`Decimal ${raw} exceeds precision ${precision}`);',
      '  return { kind: "decimal", mantissa: mant, scale };',
      '}',
      'function _canonAlignDecScale(d: CanonDecimal, scale: number): CanonDecimal {',
      '  if (d.scale === scale) return d;',
      '  if (d.scale < scale) return { kind: "decimal", mantissa: d.mantissa * _canonPow10(scale - d.scale), scale };',
      '  const f = _canonPow10(d.scale - scale);',
      '  if (d.mantissa % f !== 0n) throw new RangeError(`Decimal loses non-zero digits at scale ${scale}`);',
      '  return { kind: "decimal", mantissa: d.mantissa / f, scale };',
      '}',
      'function formatCanonDecimal(d: CanonDecimal): string {',
      '  if (d.mantissa === 0n) return d.scale === 0 ? "0" : `0.${"0".repeat(d.scale)}`;',
      '  const neg = d.mantissa < 0n; const digits = (neg ? -d.mantissa : d.mantissa).toString();',
      '  const p = neg ? "-" : "";',
      '  if (d.scale === 0) return p + digits;',
      '  if (digits.length <= d.scale) return `${p}0.${"0".repeat(d.scale - digits.length)}${digits}`;',
      '  const s = digits.length - d.scale;',
      '  return `${p}${digits.slice(0, s)}.${digits.slice(s)}`;',
      '}',
      '',
    );
  }
}
