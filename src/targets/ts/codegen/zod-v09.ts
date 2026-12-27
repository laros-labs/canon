/**
 * Zod 4 lowering helpers for Canon v0.9 types (`Decimal(P, S)`, `Interval<T>`,
 * `temporal: iso_string | epoch_ms | temporal_api`, and record-level `where`).
 *
 * Guarantees `*WireSchema` stays 100% `.transform`-free (`z.toJSONSchema`-safe)
 * in both `decimal_runtime = "builtin"` and `decimal_runtime = "metior"`.
 */

import type { Expr } from '../../../core/ast-expr.ts';
import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveCodecBytesEncoding, resolveWireFieldName, type CodecOptions } from '../../../core/config-codec.ts';
import { resolveIntervalCompareStrategyForType } from '../../../core/ir/wire-plan/shape.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { TS_ISO_DURATION_RE, TS_PARSE_ISO_DURATION_HELPER_LINES } from '../shared/temporal.ts';
import { lowerWhereToZodChains } from './zod-refinements.ts';

export type TsZodDecimalRuntime = 'builtin' | 'metior';

export type TsMapKeyModeSpec =
  | 'default'
  | 'decimal'
  | 'timestamp'
  | { readonly tuple: readonly TsMapKeyModeSpec[] }
  | { readonly list: TsMapKeyModeSpec }
  | { readonly set: TsMapKeyModeSpec }
  | { readonly map: readonly [TsMapKeyModeSpec, TsMapKeyModeSpec] }
  | { readonly record: Readonly<Record<string, TsMapKeyModeSpec>> };

/** Derives recursive map-key canonicalization descriptor (including `Set`, `Map`, and nested records). */
export function tsMapKeyModeSpec(
  t: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
  seen: ReadonlySet<string> = new Set(),
): TsMapKeyModeSpec {
  const u = unwrapType(t);
  if (u.kind === 'option') return tsMapKeyModeSpec(u.elem, meta, codecForType(u.elem, meta, opts), seen);
  if (u.kind === 'decimal') return 'decimal';
  if (u.kind === 'timestamp') {
    const tOpts = codecForType(u, meta, opts);
    return tOpts.temporal === 'iso_string' || tOpts.temporal === 'temporal_api' ? 'timestamp' : 'default';
  }
  if (u.kind === 'tuple') {
    const elems = u.elems.map(el => tsMapKeyModeSpec(el, meta, codecForType(el, meta, opts), seen));
    return elems.some(m => m !== 'default') ? { tuple: elems } : 'default';
  }
  if (u.kind === 'list') {
    const inner = tsMapKeyModeSpec(u.elem, meta, codecForType(u.elem, meta, opts), seen);
    return inner !== 'default' ? { list: inner } : 'default';
  }
  if (u.kind === 'set') {
    return { set: tsMapKeyModeSpec(u.elem, meta, codecForType(u.elem, meta, opts), seen) };
  }
  if (u.kind === 'map') {
    return {
      map: [
        tsMapKeyModeSpec(u.key, meta, codecForType(u.key, meta, opts), seen),
        tsMapKeyModeSpec(u.value, meta, codecForType(u.value, meta, opts), seen),
      ],
    };
  }
  if (u.kind === 'record') {
    const rk = u.name !== undefined ? `${u.area ?? ''}::${u.name}` : undefined;
    if (rk !== undefined && seen.has(rk)) return 'default';
    const nextSeen = rk !== undefined ? new Set([...seen, rk]) : seen;
    const rOpts = codecForType(u, meta, meta.byAreaName?.get(u.area ?? '') ?? meta.areaCodec);
    const fields: Record<string, TsMapKeyModeSpec> = {};
    for (const [fn, ft] of u.fields) {
      if (u.restField !== undefined && fn === u.restField.name) continue;
      const fm = tsMapKeyModeSpec(ft, meta, codecForType(ft, meta, rOpts), nextSeen);
      if (fm !== 'default') {
        const wk = resolveWireFieldName(fn, rOpts);
        fields[wk] = fm;
        if (fn !== wk) fields[fn] = fm;
      }
    }
    return Object.keys(fields).length > 0 ? { record: fields } : 'default';
  }
  return 'default';
}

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
export function emitZodDecimalWireExpr(u: Extract<SemType, { kind: 'decimal' }>, opts: CodecOptions): string {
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
export function emitZodTemporalWireExpr(kind: 'timestamp' | 'duration', opts: CodecOptions): string | null {
  const tMode = opts.temporal;
  if (tMode === undefined) return null;
  if (tMode === 'epoch_ms') {
    return (kind === 'timestamp' ? (opts.timestamp_int ?? opts.int) : (opts.duration_int ?? opts.int)) === 'bigint'
      ? 'z.bigint()'
      : 'z.int()';
  }
  // Both 'iso_string' and 'temporal_api' use ISO string on the wire so *WireSchema stays JSON-Schema safe.
  if (kind === 'timestamp') {
    return 'z.iso.datetime({ offset: true })';
  }
  return `z.string().regex(/${TS_ISO_DURATION_RE.source}/).check((ctx) => { if (_canonParseIsoDurationMs(ctx.value) === null) ctx.issues.push({ code: "custom", message: "Invalid ISO-8601 duration", input: ctx.value }); })`;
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
export function emitZodTemporalTS(kind: 'timestamp' | 'duration', opts: CodecOptions, mode: 'wire' | 'domain'): string | null {
  const tMode = opts.temporal;
  if (tMode === undefined) return null;
  if (tMode === 'epoch_ms') {
    return (kind === 'timestamp' ? (opts.timestamp_int ?? opts.int) : (opts.duration_int ?? opts.int)) === 'bigint' ? 'bigint' : 'number';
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
    const strExpr = isNum ? `_canonNumToFixed(${val}, ${u.scale}, ${u.precision})` : val;
    if (decimalRuntime === 'metior') {
      return `toDec(_canonNormDecZero(${strExpr}))`;
    }
    return `parseCanonDecimalFixed(${strExpr}, ${u.precision}, ${u.scale})`;
  }
  const fmt = decimalRuntime === 'metior' ? `formatDec(${val}, ${u.scale})` : `formatCanonDecimal(_canonAlignDecScale(${val}, ${u.scale}))`;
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
    return kind === 'timestamp' ? `Temporal.Instant.from(${val} as string)` : `Temporal.Duration.from(${val} as string)`;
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
): {
  readonly chains: readonly string[];
  readonly omittedCount: number;
  readonly usesIanaTz: boolean;
  readonly usesDecimalCmpStr?: boolean;
} {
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
  const strategy = resolveIntervalCompareStrategyForType(elem, opts);
  if (u.kind === 'decimal') {
    return (opts.decimal ?? 'string') === 'number' ? '((a: number, b: number) => a < b ? -1 : a > b ? 1 : 0)' : '_canonCmpDecStr';
  }
  if (strategy === 'cmp_timestamp_instant') {
    if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') {
      return '((a: string, b: string) => { const pa = Date.parse(a); const pb = Date.parse(b); return pa < pb ? -1 : pa > pb ? 1 : 0; })';
    }
    return '((a: Uint8Array, b: Uint8Array) => { const _d = (x: Uint8Array): bigint | null => { if (x.length === 0) return null; const s = String.fromCharCode(...x); return /^-?\\d+$/.test(s) ? BigInt(s) : null; }; const pa = _d(a); const pb = _d(b); if (pa === null || pb === null) return 0; return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (strategy === 'cmp_duration_ms') {
    return '((a: string, b: string) => { const pa = _canonParseIsoDurationMs(a); const pb = _canonParseIsoDurationMs(b); if (pa === null || pb === null) return 0; return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (u.kind === 'timestamp' && opts.wire === 'string') {
    return '((a: string, b: string) => { if (!/^-?\\d+$/.test(a) || !/^-?\\d+$/.test(b)) return 0; const pa = BigInt(a); const pb = BigInt(b); return pa < pb ? -1 : pa > pb ? 1 : 0; })';
  }
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration' || (u.kind === 'refined' && u.base === 'int')) {
    return '((a: bigint | number, b: bigint | number) => a < b ? -1 : a > b ? 1 : 0)';
  }
  if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    return '_canonCmpCodePoint';
  }
  if (u.kind === 'bytes') {
    const enc = resolveCodecBytesEncoding(opts);
    return `((a: string | Uint8Array, b: string | Uint8Array) => cmpBytes(decodeBytesWire(a, ${JSON.stringify(enc)}), decodeBytesWire(b, ${JSON.stringify(enc)})))`;
  }
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    if (u.intValues !== undefined) {
      return '((a: number, b: number) => a - b)';
    }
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
    readonly usesMapDupCheck?: boolean;
  },
): void {
  if (flags.usesMapDupCheck) {
    lines.push(
      'type _CanonMapKeyMode = "default" | "decimal" | "timestamp" | { readonly tuple: readonly _CanonMapKeyMode[] } | { readonly list: _CanonMapKeyMode } | { readonly set: _CanonMapKeyMode } | { readonly map: readonly [_CanonMapKeyMode, _CanonMapKeyMode] } | { readonly record: Readonly<Record<string, _CanonMapKeyMode>> };',
      'function _canonMapKey(v: unknown, mode: _CanonMapKeyMode = "default"): string {',
      '  if (typeof v === "bigint") return `b:${v.toString()}`;',
      '  if (typeof v === "number") return Object.is(v, -0) ? "n:0" : `n:${String(v)}`;',
      '  if (typeof v === "string") {',
      '    if (mode === "decimal" && /^-?[0-9]+(?:\\.[0-9]+)?$/.test(v)) {',
      '      const _neg = v.startsWith("-");',
      '      const _abs = (_neg ? v.slice(1) : v).replace(/^0+(?=\\d)/, "");',
      '      const _n = _abs.includes(".") ? _abs.replace(/\\.?0+$/, "") : _abs;',
      '      return `num:${_n === "0" ? "0" : `${_neg ? "-" : ""}${_n}`}`;',
      '    }',
      '    if (mode === "timestamp" && /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}/.test(v) && (v.endsWith("Z") || /[+-]\\d{2}:\\d{2}$/.test(v))) {',
      '      const _ms = Date.parse(v);',
      '      if (!Number.isNaN(_ms)) return `ts:${_ms}`;',
      '    }',
      '    return `s:${JSON.stringify(v)}`;',
      '  }',
      '  if (v instanceof Uint8Array) return `u8:${Array.from(v, (b) => b.toString(16).padStart(2, "0")).join("")}`;',
      '  if (v instanceof Set) {',
      '    const _sm: _CanonMapKeyMode = typeof mode === "object" && "set" in mode ? mode.set : typeof mode === "object" && "list" in mode ? mode.list : "default";',
      '    return `set:[${Array.from(v, (_el) => _canonMapKey(_el, _sm)).sort().join(",")}]`;',
      '  }',
      '  if (v instanceof Map) {',
      '    const _km: _CanonMapKeyMode = typeof mode === "object" && "map" in mode ? mode.map[0] : "default";',
      '    const _vm: _CanonMapKeyMode = typeof mode === "object" && "map" in mode ? mode.map[1] : "default";',
      '    return `map:[${Array.from(v.entries(), ([_k, _v]) => `[${_canonMapKey(_k, _km)},${_canonMapKey(_v, _vm)}]`).sort().join(",")}]`;',
      '  }',
      '  if (Array.isArray(v)) {',
      '    if (typeof mode === "object" && "set" in mode) return `set:[${v.map((_el) => _canonMapKey(_el, mode.set)).sort().join(",")}]`;',
      '    if (typeof mode === "object" && "map" in mode) return `map:[${v.map((_p) => Array.isArray(_p) ? `[${_canonMapKey(_p[0], mode.map[0])},${_canonMapKey(_p[1], mode.map[1])}]` : _canonMapKey(_p)).sort().join(",")}]`;',
      '    const _em = (i: number): _CanonMapKeyMode => typeof mode === "object" && "tuple" in mode ? (mode.tuple[i] ?? "default") : typeof mode === "object" && "list" in mode ? mode.list : "default";',
      '    return `[${v.map((_el, _i) => _canonMapKey(_el, _em(_i))).join(",")}]`;',
      '  }',
      '  if (typeof v === "object" && v !== null) {',
      '    const _o = v as Record<string, unknown>;',
      '    if (_o["kind"] === "decimal" && typeof _o["mantissa"] === "bigint" && typeof _o["scale"] === "number") {',
      '      const _m = _o["mantissa"] as bigint; const _s = _o["scale"] as number;',
      '      if (_m === 0n) return "num:0";',
      '      const _neg = _m < 0n; const _dg = (_neg ? -_m : _m).toString();',
      '      const _raw = _s === 0 ? _dg : _dg.length <= _s ? `0.${"0".repeat(_s - _dg.length)}${_dg}` : `${_dg.slice(0, _dg.length - _s)}.${_dg.slice(_dg.length - _s)}`;',
      '      return `num:${_neg ? "-" : ""}${_raw.includes(".") ? _raw.replace(/\\.?0+$/, "") : _raw}`;',
      '    }',
      '    if (typeof _o["epochNanoseconds"] === "bigint") return `ts:${(_o["epochNanoseconds"] as bigint).toString()}`;',
      '    if (mode === "decimal" && typeof _o["toString"] === "function" && _o["toString"] !== Object.prototype.toString) {',
      '      const _ds = String(_o);',
      '      if (/^-?[0-9]+(?:\\.[0-9]+)?$/.test(_ds)) { const _neg = _ds.startsWith("-"); const _abs = (_neg ? _ds.slice(1) : _ds).replace(/^0+(?=\\d)/, ""); const _n = _abs.includes(".") ? _abs.replace(/\\.?0+$/, "") : _abs; return `num:${_n === "0" ? "0" : `${_neg ? "-" : ""}${_n}`}`; }',
      '    }',
      '    const _fm = (k: string): _CanonMapKeyMode => typeof mode === "object" && "record" in mode ? (mode.record[k] ?? "default") : "default";',
      '    const _ks = Object.keys(_o).sort();',
      '    return `{${_ks.map((_k) => `${JSON.stringify(_k)}:${_canonMapKey(_o[_k], _fm(_k))}`).join(",")}}`;',
      '  }',
      '  return JSON.stringify(v);',
      '}',
      'function _canonUniqueMapKeys(ctx: { value: readonly (readonly [unknown, unknown])[]; issues: { push(issue: { code: "custom"; message: string; input: unknown }): number } }, mode: _CanonMapKeyMode = "default"): void {',
      '  const seen = new Map<string, number>();',
      '  for (let i = 0; i < ctx.value.length; i++) {',
      '    const entry = ctx.value[i]!;',
      '    const k = _canonMapKey(entry[0], mode);',
      '    const prev = seen.get(k);',
      '    if (prev !== undefined) {',
      '      ctx.issues.push({ code: "custom", message: `Duplicate map key ${k} at entries [${prev}] and [${i}]`, input: ctx.value });',
      '      return;',
      '    }',
      '    seen.set(k, i);',
      '  }',
      '}',
      'function _canonBuildMap<K, V>(entries: readonly (readonly [K, V])[], mode: _CanonMapKeyMode = "default"): ReadonlyMap<K, V> {',
      '  const seen = new Map<string, number>();',
      '  const out = new Map<K, V>();',
      '  for (let i = 0; i < entries.length; i++) {',
      '    const [k, v] = entries[i]!;',
      '    const sk = _canonMapKey(k, mode);',
      '    const prev = seen.get(sk);',
      '    if (prev !== undefined) throw new RangeError(`Duplicate map key ${sk} at entries [${prev}] and [${i}]`);',
      '    seen.set(sk, i);',
      '    out.set(k, v);',
      '  }',
      '  return out;',
      '}',
      '',
    );
  }
  if (flags.usesIsoDurationParse) {
    lines.push(...TS_PARSE_ISO_DURATION_HELPER_LINES, '');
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
    lines.push('function _canonNormDecZero(raw: string): string {', '  return /^-0(?:\\.0+)?$/.test(raw) ? raw.slice(1) : raw;', '}', '');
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
