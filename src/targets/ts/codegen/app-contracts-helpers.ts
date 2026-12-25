/**
 * Tree-shakable runtime decoder helper blocks for `ts-app`
 * (split from `app-contracts.ts` to keep files ≤ 400 lines).
 */

import type { NamedHelperBlock } from './app-contracts.ts';

/** Returns small tree-shakable decoder primitive helper blocks used by generated `app-codec` code. */
export function buildCodecHelperBlocks(): readonly NamedHelperBlock[] {
  return [
    { name: '_jp', lines: ['function _jp(b: string, s: string): string { return b ? `${b}.${s}` : s; }'] },
    { name: '_jpi', lines: ['function _jpi(b: string, i: number): string { return `${b}[${i}]`; }'] },
    {
      name: '_dObj',
      lines: [
        'function _dObj(raw: unknown, path: string, errs: DecodeError[]): Record<string, unknown> | null {',
        "  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) { errs.push({ path, message: 'Expected object' }); return null; }",
        '  return raw as Record<string, unknown>;',
        '}',
      ],
    },
    {
      name: '_dUnit',
      lines: [
        "function _dUnit(raw: unknown, path: string, errs: DecodeError[]): undefined { if (raw !== undefined && raw !== null) errs.push({ path, message: 'Expected unit (null/undefined)' }); return undefined; }",
      ],
    },
    {
      name: '_dBool',
      lines: [
        "function _dBool(raw: unknown, path: string, errs: DecodeError[]): boolean { if (typeof raw !== 'boolean') { errs.push({ path, message: 'Expected boolean' }); return false; } return raw; }",
      ],
    },
    {
      name: '_dStr',
      lines: [
        "function _dStr(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string') { errs.push({ path, message: 'Expected string' }); return ''; } return raw; }",
      ],
    },
    {
      name: '_dHandle',
      lines: [
        "function _dHandle(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string' || raw.length === 0) { errs.push({ path, message: 'Expected non-empty entity handle string' }); return ''; } return raw; }",
      ],
    },
    {
      name: '_dBytes',
      lines: [
        "function _dBytes(raw: unknown, path: string, errs: DecodeError[]): Uint8Array { if (raw instanceof Uint8Array) return raw; errs.push({ path, message: 'Expected Uint8Array' }); return new Uint8Array(0); }",
      ],
    },
    {
      name: '_dNumInt',
      lines: [
        "function _dNumInt(raw: unknown, path: string, errs: DecodeError[]): number { if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) { errs.push({ path, message: 'Expected safe integer number' }); return 0; } return raw; }",
      ],
    },
    {
      name: '_dBigInt',
      lines: [
        "function _dBigInt(raw: unknown, path: string, errs: DecodeError[]): bigint { if (typeof raw !== 'bigint') { errs.push({ path, message: 'Expected bigint' }); return 0n; } return raw; }",
      ],
    },
    {
      name: '_toSafeNum',
      lines: [
        'function _toSafeNum(v: bigint): number { if (v < -9007199254740991n || v > 9007199254740991n) throw new RangeError(`Canon integer ${v} exceeds JS safe integer range`); return Number(v); }',
      ],
    },
    {
      name: '_fromSafeNum',
      lines: [
        'function _fromSafeNum(v: number): bigint { if (!Number.isSafeInteger(v)) throw new RangeError(`Expected safe integer number, got ${v}`); return BigInt(v); }',
      ],
    },
    {
      name: '_dTsStr',
      lines: [
        "function _dTsStr(raw: unknown, path: string, errs: DecodeError[]): string { if (typeof raw !== 'string' || !/^-?\\d+$/.test(raw)) { errs.push({ path, message: 'Expected integer timestamp string' }); return '0'; } return raw; }",
      ],
    },
    {
      name: '_dTsBytes',
      lines: [
        'function _dTsBytes(raw: unknown, path: string, errs: DecodeError[]): Uint8Array {',
        "  if (!(raw instanceof Uint8Array)) { errs.push({ path, message: 'Expected Uint8Array timestamp' }); return new Uint8Array(0); }",
        "  let okBytes = raw.length > 0; const start = raw[0] === 45 ? 1 : 0; if (start >= raw.length) okBytes = false; for (let i = start; okBytes && i < raw.length; i++) { const b = raw[i]!; if (b < 48 || b > 57) okBytes = false; } if (!okBytes) errs.push({ path, message: 'Expected integer timestamp bytes' });",
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dRefNumInt',
      lines: [
        'function _dRefNumInt(raw: unknown, path: string, errs: DecodeError[], minV: bigint, maxV: bigint): number {',
        '  const before = errs.length;',
        '  const v = _dNumInt(raw, path, errs);',
        '  if (errs.length === before) { const bv = BigInt(v); if (bv < minV || bv > maxV) errs.push({ path, message: `Integer ${bv} out of bounds [${minV}, ${maxV}]` }); }',
        '  return v;',
        '}',
      ],
    },
    {
      name: '_dRefBigInt',
      lines: [
        'function _dRefBigInt(raw: unknown, path: string, errs: DecodeError[], minV: bigint, maxV: bigint): bigint {',
        '  const before = errs.length;',
        '  const v = _dBigInt(raw, path, errs);',
        '  if (errs.length === before && (v < minV || v > maxV)) errs.push({ path, message: `Integer ${v} out of bounds [${minV}, ${maxV}]` });',
        '  return v;',
        '}',
      ],
    },
    {
      name: '_dRefStr',
      lines: [
        'function _dRefStr(raw: unknown, path: string, errs: DecodeError[], minL: number, maxL: number, rx: RegExp | null, fmt?: string, pat?: RegExp): string {',
        '  const s = _dStr(raw, path, errs);',
        '  if (typeof raw !== "string") return s;',
        '  const len = [...s].length;',
        '  if (len < minL || len > maxL) errs.push({ path, message: `String length ${len} out of bounds [${minL}, ${maxL}]` });',
        '  if (rx !== null && !rx.test(s)) errs.push({ path, message: "String failed alphabet constraint" });',
        '  if (fmt !== undefined && !checkStringFormat(s, fmt)) errs.push({ path, message: `String failed format constraint "${fmt}"` });',
        '  if (pat !== undefined && !pat.test(s)) errs.push({ path, message: "String failed pattern constraint" });',
        '  return s;',
        '}',
      ],
    },
    {
      name: '_dEnum',
      lines: [
        'function _dEnum(raw: unknown, path: string, errs: DecodeError[], mapTo: Readonly<Record<string, unknown>>, mems: readonly string[], label: string): string {',
        "  if (typeof raw !== 'string' || !Object.prototype.hasOwnProperty.call(mapTo, raw)) { errs.push({ path, message: `Expected ${label} (${mems.join(' | ')})` }); return mems[0] ?? ''; }",
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dIntEnum',
      lines: [
        'function _dIntEnum(raw: unknown, path: string, errs: DecodeError[], mapTo: Readonly<Record<string, unknown>>, mems: readonly number[], label: string): number {',
        "  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || !Object.prototype.hasOwnProperty.call(mapTo, String(raw))) { errs.push({ path, message: `Expected ${label} (${mems.join(' | ')})` }); return mems[0] ?? 0; }",
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dOpt',
      lines: [
        'function _dOpt<T>(raw: unknown, path: string, errs: DecodeError[], mode: string, dec: (v: unknown, p: string) => T): T | null | undefined {',
        "  if (raw === undefined) { if (mode === 'null') errs.push({ path, message: 'Expected value or null (got undefined)' }); return mode === 'null' ? null : undefined; }",
        "  if (raw === null) { if (mode === 'undefined' || mode === 'omit') errs.push({ path, message: 'Expected value or undefined (got null)' }); return mode === 'undefined' || mode === 'omit' ? undefined : null; }",
        '  return dec(raw, path);',
        '}',
      ],
    },
    {
      name: '_dBoxOpt',
      lines: [
        "function _dBoxOpt<T>(raw: unknown, path: string, errs: DecodeError[], dec: (v: unknown, p: string) => T): { readonly tag: 'none' } | { readonly tag: 'some'; readonly value: T } {",
        '  const obj = _dObj(raw, path, errs);',
        "  if (obj === null) return { tag: 'none' };",
        "  if (!Object.prototype.hasOwnProperty.call(obj, 'tag') || (obj['tag'] !== 'none' && obj['tag'] !== 'some')) { errs.push({ path: _jp(path, 'tag'), message: \"Expected option tag 'none' or 'some'\" }); return { tag: 'none' }; }",
        "  if (obj['tag'] === 'none') return { tag: 'none' };",
        "  if (!Object.prototype.hasOwnProperty.call(obj, 'value')) { errs.push({ path: _jp(path, 'value'), message: 'Expected boxed option value' }); return { tag: 'none' }; }",
        "  return { tag: 'some', value: dec(obj['value'], _jp(path, 'value')) };",
        '}',
      ],
    },
    {
      name: '_dRes',
      lines: [
        'function _dRes<T, E>(raw: unknown, path: string, errs: DecodeError[], decOk: (v: unknown, p: string) => T, decErr: (v: unknown, p: string) => E): CanonResult<T, E> {',
        '  const obj = _dObj(raw, path, errs);',
        "  if (obj === null || typeof obj['ok'] !== 'boolean') { if (obj !== null) errs.push({ path: _jp(path, 'ok'), message: 'Expected boolean ok flag' }); return { ok: false, value: undefined as E }; }",
        "  return obj['ok'] ? { ok: true, value: decOk(obj['value'], _jp(path, 'value')) } : { ok: false, value: decErr(obj['value'], _jp(path, 'value')) };",
        '}',
      ],
    },
    {
      name: '_dArr',
      lines: [
        'function _dArr<T>(raw: unknown, path: string, errs: DecodeError[], minL: number, maxL: number, dec: (v: unknown, p: string) => T): readonly T[] {',
        "  if (!Array.isArray(raw)) { errs.push({ path, message: 'Expected array' }); return []; }",
        '  if (raw.length < minL || raw.length > maxL) errs.push({ path, message: `Array length ${raw.length} out of bounds [${minL}, ${maxL}]` });',
        '  return raw.map((el, i) => dec(el, _jpi(path, i)));',
        '}',
      ],
    },
    {
      name: '_dTupleArr',
      lines: [
        'function _dTupleArr(raw: unknown, path: string, errs: DecodeError[], len: number): readonly unknown[] {',
        '  if (!Array.isArray(raw) || raw.length !== len) { errs.push({ path, message: `Expected tuple array of length ${len}` }); return []; }',
        '  return raw;',
        '}',
      ],
    },
    {
      name: '_dTup',
      lines: [
        'function _dTup(raw: unknown, path: string, errs: DecodeError[], decs: readonly ((v: unknown, p: string) => unknown)[]): readonly unknown[] {',
        '  const arr = _dTupleArr(raw, path, errs, decs.length);',
        '  return arr.length === decs.length ? decs.map((fn, i) => fn(arr[i], path)) : [];',
        '}',
      ],
    },
    {
      name: '_DMapKeyMode',
      lines: [
        'export type _DMapKeyMode = "default" | "decimal" | "timestamp" | { readonly tuple: readonly _DMapKeyMode[] } | { readonly list: _DMapKeyMode } | { readonly set: _DMapKeyMode } | { readonly map: readonly [_DMapKeyMode, _DMapKeyMode] } | { readonly record: Readonly<Record<string, _DMapKeyMode>> };',
      ],
    },
    {
      name: '_dMapKey',
      lines: [
        'function _dMapKey(v: unknown, mode: _DMapKeyMode = "default"): string {',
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
        '    const _sm: _DMapKeyMode = typeof mode === "object" && "set" in mode ? mode.set : typeof mode === "object" && "list" in mode ? mode.list : "default";',
        '    return `set:[${Array.from(v, (_el) => _dMapKey(_el, _sm)).sort().join(",")}]`;',
        '  }',
        '  if (v instanceof Map) {',
        '    const _km: _DMapKeyMode = typeof mode === "object" && "map" in mode ? mode.map[0] : "default";',
        '    const _vm: _DMapKeyMode = typeof mode === "object" && "map" in mode ? mode.map[1] : "default";',
        '    return `map:[${Array.from(v.entries(), ([_k, _v]) => `[${_dMapKey(_k, _km)},${_dMapKey(_v, _vm)}]`).sort().join(",")}]`;',
        '  }',
        '  if (Array.isArray(v)) {',
        '    if (typeof mode === "object" && "set" in mode) return `set:[${v.map((_el) => _dMapKey(_el, mode.set)).sort().join(",")}]`;',
        '    if (typeof mode === "object" && "map" in mode) return `map:[${v.map((_p) => Array.isArray(_p) ? `[${_dMapKey(_p[0], mode.map[0])},${_dMapKey(_p[1], mode.map[1])}]` : _dMapKey(_p)).sort().join(",")}]`;',
        '    const _em = (i: number): _DMapKeyMode => typeof mode === "object" && "tuple" in mode ? (mode.tuple[i] ?? "default") : typeof mode === "object" && "list" in mode ? mode.list : "default";',
        '    return `[${v.map((_el, _i) => _dMapKey(_el, _em(_i))).join(",")}]`;',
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
        '    const _fm = (k: string): _DMapKeyMode => typeof mode === "object" && "record" in mode ? (mode.record[k] ?? "default") : "default";',
        '    const ks = Object.keys(_o).sort();',
        '    return `{${ks.map((k) => `${JSON.stringify(k)}:${_dMapKey(_o[k], _fm(k))}`).join(",")}}`;',
        '  }',
        '  return JSON.stringify(v);',
        '}',
      ],
    },
    {
      name: '_dMap',
      lines: [
        'function _dMap<K, V>(raw: unknown, path: string, errs: DecodeError[], decK: (v: unknown, p: string) => K, decV: (v: unknown, p: string) => V, mode: _DMapKeyMode = "default", minLen = 0, maxLen = Infinity): readonly (readonly [K, V])[] {',
        "  if (!Array.isArray(raw)) { errs.push({ path, message: 'Expected array of [key, value] pairs' }); return []; }",
        '  if (raw.length < minLen || raw.length > maxLen) errs.push({ path, message: `Expected map length in [${minLen}, ${maxLen}]` });',
        '  const seen = new Map<string, number>();',
        '  return raw.map((pair, i) => {',
        '    const ep = _jpi(path, i);',
        "    if (!Array.isArray(pair) || pair.length !== 2) { errs.push({ path: ep, message: 'Expected [key, value] pair' }); return [undefined as K, undefined as V] as const; }",
        '    const before = errs.length;',
        '    const k = decK(pair[0], _jpi(ep, 0));',
        '    const v = decV(pair[1], _jpi(ep, 1));',
        '    if (errs.length === before) {',
        '      const sk = _dMapKey(k, mode);',
        '      const prev = seen.get(sk);',
        '      if (prev !== undefined) errs.push({ path: _jpi(ep, 0), message: `Duplicate map key ${sk} conflicts with entry [${prev}] and [${i}]` });',
        '      else seen.set(sk, i);',
        '    }',
        '    return [k, v] as const;',
        '  });',
        '}',
      ],
    },
    {
      name: '_runDecoder',
      lines: [
        'function _runDecoder<T>(dec: (raw: unknown, path: string, errs: DecodeError[]) => T, raw: unknown): DecodeResult<T> {',
        '  const errors: DecodeError[] = [];',
        "  const value = dec(raw, '', errors);",
        '  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };',
        '}',
      ],
    },
    {
      name: '_runAsserter',
      lines: [
        'function _runAsserter<T>(label: string, decodeFn: (raw: unknown) => DecodeResult<T>, raw: unknown): T {',
        '  const r = decodeFn(raw);',
        "  if (!r.ok) throw new Error(`Invalid ${label}: ${r.errors.map((e) => (e.path ? e.path + ': ' : '') + e.message).join('; ')}`);",
        '  return r.value;',
        '}',
      ],
    },
  ];
}
