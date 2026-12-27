/**
 * Portable `Uint8Array` runtime helper blocks for emitted TypeScript code.
 *
 * Zero `Buffer`, zero `node:*`, zero `Bun.*` globals — runs identically on
 * Node 24+, Bun, Deno, and browsers.
 */

export const BYTES_RUNTIME_VALUES = [
  'bytesEq',
  'cmpBytes',
  'bytesKey',
  'bytesEmpty',
  'bytesToHex',
  'bytesHex',
  'bytesFromHex',
  'bytesConcat',
  'bytesSlice',
  'encodeBytesWire',
  'decodeBytesWire',
] as const;

export interface BytesHelperBlock {
  readonly name: string;
  readonly lines: readonly string[];
}

export function buildBytesHelperBlocks(): readonly BytesHelperBlock[] {
  return [
    {
      name: 'bytesEq',
      lines: [
        'export function bytesEq(a: Uint8Array, b: Uint8Array): boolean {',
        '  if (a.byteLength !== b.byteLength) return false;',
        '  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;',
        '  return true;',
        '}',
      ],
    },
    {
      name: 'cmpBytes',
      lines: [
        'export function cmpBytes(a: Uint8Array, b: Uint8Array): number {',
        '  const n = Math.min(a.byteLength, b.byteLength);',
        '  for (let i = 0; i < n; i++) {',
        '    const d = (a[i] ?? 0) - (b[i] ?? 0);',
        '    if (d !== 0) return d;',
        '  }',
        '  return a.byteLength - b.byteLength;',
        '}',
      ],
    },
    {
      name: 'bytesToHex',
      lines: [
        'export function bytesToHex(b: Uint8Array): string {',
        '  let out = "";',
        '  for (let i = 0; i < b.byteLength; i++) out += (b[i] ?? 0).toString(16).padStart(2, "0");',
        '  return out;',
        '}',
      ],
    },
    {
      name: 'bytesKey',
      lines: ['export function bytesKey(b: Uint8Array): string { return `bytes:${bytesToHex(b)}`; }'],
    },
    {
      name: 'bytesEmpty',
      lines: ['export function bytesEmpty(): Uint8Array { return new Uint8Array(0); }'],
    },
    {
      name: 'bytesHex',
      lines: [
        'export function bytesHex(hex: string): Uint8Array {',
        '  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new RangeError(`Invalid hex bytes: ${JSON.stringify(hex)}`);',
        '  const out = new Uint8Array(hex.length / 2);',
        '  for (let i = 0; i < out.byteLength; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);',
        '  return out;',
        '}',
      ],
    },
    {
      name: 'bytesFromHex',
      lines: [
        'export function bytesFromHex(s: string): CanonResult<Uint8Array, string> {',
        '  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return err(`Invalid hex bytes: ${JSON.stringify(s)}`);',
        '  return ok(bytesHex(s));',
        '}',
      ],
    },
    {
      name: 'bytesConcat',
      lines: [
        'export function bytesConcat(a: Uint8Array, b: Uint8Array): Uint8Array {',
        '  const out = new Uint8Array(a.byteLength + b.byteLength);',
        '  out.set(a, 0);',
        '  out.set(b, a.byteLength);',
        '  return out;',
        '}',
      ],
    },
    {
      name: 'bytesSlice',
      lines: [
        'export function bytesSlice(b: Uint8Array, start: bigint, end: bigint): Uint8Array {',
        '  const s = Math.max(0, Math.min(b.byteLength, Number(start)));',
        '  const e = Math.max(s, Math.min(b.byteLength, Number(end)));',
        '  return b.slice(s, e);',
        '}',
      ],
    },
    {
      name: 'encodeBytesWire',
      lines: [
        'export function encodeBytesWire(b: Uint8Array, enc: "base64" | "base64url" | "hex" | "raw"): string | Uint8Array {',
        '  if (enc === "raw") return b;',
        '  if (enc === "hex") return bytesToHex(b);',
        '  const alpha = enc === "base64url" ? "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";',
        '  let out = "";',
        '  for (let i = 0; i < b.byteLength; i += 3) {',
        '    const b0 = b[i] ?? 0;',
        '    const b1 = i + 1 < b.byteLength ? (b[i + 1] ?? 0) : 0;',
        '    const b2 = i + 2 < b.byteLength ? (b[i + 2] ?? 0) : 0;',
        '    out += alpha[b0 >> 2]! + alpha[((b0 & 3) << 4) | (b1 >> 4)]!;',
        '    if (i + 1 < b.byteLength) out += alpha[((b1 & 15) << 2) | (b2 >> 6)]!;',
        '    else if (enc === "base64") out += "=";',
        '    if (i + 2 < b.byteLength) out += alpha[b2 & 63]!;',
        '    else if (enc === "base64") out += "=";',
        '  }',
        '  return out;',
        '}',
      ],
    },
    {
      name: 'decodeBytesWire',
      lines: [
        'export function decodeBytesWire(raw: string | Uint8Array, enc: "base64" | "base64url" | "hex" | "raw", minLen?: number, maxLen?: number): Uint8Array {',
        '  let out: Uint8Array;',
        '  if (enc === "raw") {',
        '    if (!(raw instanceof Uint8Array)) throw new TypeError("Expected Uint8Array for raw bytes");',
        '    out = raw;',
        '  } else if (enc === "hex") {',
        '    if (typeof raw !== "string") throw new TypeError("Expected hex string");',
        '    out = bytesHex(raw);',
        '  } else {',
        '    if (typeof raw !== "string") throw new TypeError(`Expected ${enc} string`);',
        '    if (enc === "base64") {',
        '      if (raw.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(raw)) {',
        '        throw new RangeError("Invalid base64 bytes");',
        '      }',
        '    } else {',
        '      if (raw.length % 4 === 1 || !/^[A-Za-z0-9_-]*$/.test(raw)) {',
        '        throw new RangeError("Invalid base64url bytes");',
        '      }',
        '    }',
        '    const std = enc === "base64url" ? raw.replace(/-/g, "+").replace(/_/g, "/") : raw;',
        '    const cleaned = enc === "base64" ? std.replace(/=+$/, "") : std;',
        '    const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";',
        '    const buf: number[] = [];',
        '    for (let i = 0; i < cleaned.length; i += 4) {',
        '      const v0 = alpha.indexOf(cleaned[i]!);',
        '      const v1 = alpha.indexOf(cleaned[i + 1]!);',
        '      const v2 = i + 2 < cleaned.length ? alpha.indexOf(cleaned[i + 2]!) : -1;',
        '      const v3 = i + 3 < cleaned.length ? alpha.indexOf(cleaned[i + 3]!) : -1;',
        '      if (v2 < 0 && (v1 & 0x0f) !== 0) throw new RangeError(`Non-canonical trailing ${enc} bits`);',
        '      if (v2 >= 0 && v3 < 0 && (v2 & 0x03) !== 0) throw new RangeError(`Non-canonical trailing ${enc} bits`);',
        '      buf.push((v0 << 2) | (v1 >> 4));',
        '      if (v2 >= 0) buf.push(((v1 & 0x0f) << 4) | (v2 >> 2));',
        '      if (v3 >= 0) buf.push(((v2 & 0x03) << 6) | v3);',
        '    }',
        '    out = new Uint8Array(buf);',
        '  }',
        '  if (minLen !== undefined && out.byteLength < minLen) throw new RangeError(`Bytes length ${out.byteLength} < min ${minLen}`);',
        '  if (maxLen !== undefined && out.byteLength > maxLen) throw new RangeError(`Bytes length ${out.byteLength} > max ${maxLen}`);',
        '  return out;',
        '}',
      ],
    },
  ];
}
