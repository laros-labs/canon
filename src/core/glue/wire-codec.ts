/**
 * Pure Core canonical JSON-safe wire value codec for demand-driven snapshot protocols (G09).
 *
 * Preserves arbitrary bigint `Int`, exact `Decimal(p, s)`, raw `Bytes` hex, `Timestamp`,
 * `Duration`, `Option`, `Result`, collections, records, unions, handles, and intervals
 * with zero IEEE-754 lossy conversions.
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { stableJson } from '../diff.ts';
import { MAX_DECIMAL_PRECISION } from '../eval/decimal.ts';
import type { CanonValue } from '../eval/values.ts';
import { bytesToHex, hexToBytes, isValidHexBytes } from '../expr/builtins-bytes.ts';
import { dualFnv1aHex } from '../hash.ts';

const INT_STR_RE = /^-?[0-9]+$/;

export type WireFieldEntry = readonly [string, WireValue];
export type WireMapEntry = readonly [WireValue, WireValue];

export type WireValue =
  | { readonly t: 'unit' }
  | { readonly t: 'bool'; readonly v: boolean }
  | { readonly t: 'int'; readonly v: string }
  | { readonly t: 'decimal'; readonly m: string; readonly s: number }
  | { readonly t: 'timestamp'; readonly ticks: string }
  | { readonly t: 'duration'; readonly ticks: string }
  | { readonly t: 'string'; readonly v: string }
  | { readonly t: 'bytes'; readonly h: string }
  | {
      readonly t: 'enum';
      readonly area: string;
      readonly name: string;
      readonly member: string;
      readonly ordinal: number;
      readonly intValue?: number;
    }
  | { readonly t: 'lattice'; readonly area: string; readonly name: string; readonly member: string; readonly ordinal: number }
  | { readonly t: 'option'; readonly v: WireValue | null }
  | { readonly t: 'result'; readonly ok: boolean; readonly v: WireValue }
  | { readonly t: 'list'; readonly items: readonly WireValue[] }
  | { readonly t: 'set'; readonly items: readonly WireValue[] }
  | { readonly t: 'tuple'; readonly items: readonly WireValue[] }
  | { readonly t: 'map'; readonly entries: readonly WireMapEntry[] }
  | { readonly t: 'record'; readonly typeName?: string; readonly fields: readonly WireFieldEntry[] }
  | {
      readonly t: 'union';
      readonly typeName: string;
      readonly variant: string;
      readonly ordinal: number;
      readonly args: readonly WireValue[];
    }
  | { readonly t: 'handle'; readonly entityKind: string; readonly id: number }
  | { readonly t: 'interval'; readonly start: WireValue; readonly end: WireValue }
  | { readonly t: 'opaque_val'; readonly area: string; readonly typeName: string; readonly id: string };

/** Deterministic canonical JSON serialization with sorted object keys for hashing and keys. */
export const canonicalJson = stableJson;

/** Stable string key for an entity primary key `WireValue`. */
export function wireKeyId(key: WireValue): string {
  return `k:${dualFnv1aHex(canonicalJson(key))}:${canonicalJson(key)}`;
}

/** Encodes a `CanonValue` into a canonical JSON-safe `WireValue`. */
export function encodeWireValue(val: CanonValue): WireValue {
  switch (val.kind) {
    case 'unit':
      return { t: 'unit' };
    case 'bool':
      return { t: 'bool', v: val.value };
    case 'int':
      return { t: 'int', v: val.value.toString(10) };
    case 'decimal':
      return { t: 'decimal', m: val.mantissa.toString(10), s: val.scale };
    case 'timestamp':
      return { t: 'timestamp', ticks: val.ticks.toString(10) };
    case 'duration':
      return { t: 'duration', ticks: val.ticks.toString(10) };
    case 'string':
      return { t: 'string', v: val.value };
    case 'bytes':
      return { t: 'bytes', h: bytesToHex(val.value) };
    case 'enum':
      return {
        t: 'enum',
        area: val.area,
        name: val.name,
        member: val.member,
        ordinal: val.ordinal,
        ...(val.intValue !== undefined ? { intValue: val.intValue } : {}),
      };
    case 'lattice':
      return { t: 'lattice', area: val.area, name: val.name, member: val.member, ordinal: val.ordinal };
    case 'option':
      return { t: 'option', v: val.value === null ? null : encodeWireValue(val.value) };
    case 'result':
      return { t: 'result', ok: val.ok, v: encodeWireValue(val.value) };
    case 'list':
      return { t: 'list', items: val.elements.map(encodeWireValue) };
    case 'set':
      return { t: 'set', items: val.elements.map(encodeWireValue) };
    case 'tuple':
      return { t: 'tuple', items: val.elements.map(encodeWireValue) };
    case 'map':
      return { t: 'map', entries: val.entries.map(e => [encodeWireValue(e.key), encodeWireValue(e.value)] as const) };
    case 'record':
      return {
        t: 'record',
        ...(val.typeName !== undefined ? { typeName: val.typeName } : {}),
        fields: val.fields.map(f => [f.name, encodeWireValue(f.value)] as const),
      };
    case 'union':
      return { t: 'union', typeName: val.typeName, variant: val.variant, ordinal: val.ordinal, args: val.args.map(encodeWireValue) };
    case 'handle':
      return { t: 'handle', entityKind: val.entityKind, id: val.id };
    case 'interval':
      return { t: 'interval', start: encodeWireValue(val.start), end: encodeWireValue(val.end) };
    case 'opaque_val':
      return { t: 'opaque_val', area: val.area, typeName: val.typeName, id: val.id };
    case 'opaque':
      throw new Error(`Cannot encode opaque placeholder value "${val.typeLabel}" onto wire.`);
  }
}

function parseIntString(raw: unknown, label: string): bigint {
  if (typeof raw !== 'string' || !INT_STR_RE.test(raw)) {
    throw new Error(`Invalid wire ${label}: expected canonical integer string, got ${JSON.stringify(raw)}.`);
  }
  return BigInt(raw);
}

/** Strictly decodes an unknown JSON value into a `CanonValue`, rejecting corrupted codecs. */
export function decodeWireValue(raw: unknown): CanonValue {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid WireValue: expected tagged object, got ${typeof raw}.`);
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.t) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      if (typeof obj.v !== 'boolean') throw new Error('Invalid wire bool.');
      return { kind: 'bool', value: obj.v };
    case 'int':
      return { kind: 'int', value: parseIntString(obj.v, 'int') };
    case 'decimal': {
      const mantissa = parseIntString(obj.m, 'decimal.m');
      if (typeof obj.s !== 'number' || !Number.isInteger(obj.s) || obj.s < 0 || obj.s > MAX_DECIMAL_PRECISION) {
        throw new Error(`Invalid wire decimal scale: ${JSON.stringify(obj.s)}.`);
      }
      return { kind: 'decimal', mantissa, scale: obj.s };
    }
    case 'timestamp':
      return { kind: 'timestamp', ticks: parseIntString(obj.ticks, 'timestamp.ticks') };
    case 'duration':
      return { kind: 'duration', ticks: parseIntString(obj.ticks, 'duration.ticks') };
    case 'string':
      if (typeof obj.v !== 'string') throw new Error('Invalid wire string.');
      return { kind: 'string', value: obj.v };
    case 'bytes':
      if (typeof obj.h !== 'string' || !isValidHexBytes(obj.h)) {
        throw new Error(`Invalid wire bytes hex: ${JSON.stringify(obj.h)}.`);
      }
      return { kind: 'bytes', value: hexToBytes(obj.h) };
    case 'enum':
      if (
        typeof obj.area !== 'string' ||
        typeof obj.name !== 'string' ||
        typeof obj.member !== 'string' ||
        !Number.isInteger(obj.ordinal)
      ) {
        throw new Error('Invalid wire enum.');
      }
      return {
        kind: 'enum',
        area: obj.area,
        name: obj.name,
        member: obj.member,
        ordinal: obj.ordinal as number,
        ...(typeof obj.intValue === 'number' ? { intValue: obj.intValue } : {}),
      };
    case 'lattice':
      if (
        typeof obj.area !== 'string' ||
        typeof obj.name !== 'string' ||
        typeof obj.member !== 'string' ||
        !Number.isInteger(obj.ordinal)
      ) {
        throw new Error('Invalid wire lattice.');
      }
      return { kind: 'lattice', area: obj.area, name: obj.name, member: obj.member, ordinal: obj.ordinal as number };
    case 'option':
      return { kind: 'option', value: obj.v === null ? null : decodeWireValue(obj.v) };
    case 'result':
      if (typeof obj.ok !== 'boolean') throw new Error('Invalid wire result.');
      return { kind: 'result', ok: obj.ok, value: decodeWireValue(obj.v) };
    case 'list':
      if (!Array.isArray(obj.items)) throw new Error('Invalid wire list.');
      return { kind: 'list', elements: obj.items.map(decodeWireValue) };
    case 'set':
      if (!Array.isArray(obj.items)) throw new Error('Invalid wire set.');
      return { kind: 'set', elements: obj.items.map(decodeWireValue) };
    case 'tuple':
      if (!Array.isArray(obj.items)) throw new Error('Invalid wire tuple.');
      return { kind: 'tuple', elements: obj.items.map(decodeWireValue) };
    case 'map':
      if (!Array.isArray(obj.entries)) throw new Error('Invalid wire map.');
      return {
        kind: 'map',
        entries: obj.entries.map(e => {
          if (!Array.isArray(e) || e.length !== 2) throw new Error('Invalid wire map entry.');
          return { key: decodeWireValue(e[0]), value: decodeWireValue(e[1]) };
        }),
      };
    case 'record': {
      if (!Array.isArray(obj.fields)) throw new Error('Invalid wire record.');
      return {
        kind: 'record',
        ...(typeof obj.typeName === 'string' ? { typeName: obj.typeName } : {}),
        fields: obj.fields.map(f => {
          if (!Array.isArray(f) || f.length !== 2 || typeof f[0] !== 'string') throw new Error('Invalid wire record field.');
          return { name: f[0], value: decodeWireValue(f[1]) };
        }),
      };
    }
    case 'union':
      if (
        typeof obj.typeName !== 'string' ||
        typeof obj.variant !== 'string' ||
        !Number.isInteger(obj.ordinal) ||
        !Array.isArray(obj.args)
      ) {
        throw new Error('Invalid wire union.');
      }
      return {
        kind: 'union',
        typeName: obj.typeName,
        variant: obj.variant,
        ordinal: obj.ordinal as number,
        args: obj.args.map(decodeWireValue),
      };
    case 'handle':
      if (typeof obj.entityKind !== 'string' || !Number.isInteger(obj.id)) throw new Error('Invalid wire handle.');
      return { kind: 'handle', entityKind: obj.entityKind, id: obj.id as number };
    case 'interval':
      return { kind: 'interval', start: decodeWireValue(obj.start), end: decodeWireValue(obj.end) };
    case 'opaque_val':
      if (typeof obj.area !== 'string' || typeof obj.typeName !== 'string' || typeof obj.id !== 'string') {
        throw new Error('Invalid wire opaque_val.');
      }
      return { kind: 'opaque_val', area: obj.area, typeName: obj.typeName, id: obj.id };
    default:
      throw new Error(`Unknown WireValue tag: ${JSON.stringify(obj.t)}.`);
  }
}

/** Exact structural comparison for wire values (arbitrary bigint ints, decimals, bytes, strings). */
export function compareWireValues(a: WireValue, b: WireValue): -1 | 0 | 1 {
  if (a.t === 'int' && b.t === 'int') {
    const av = BigInt(a.v);
    const bv = BigInt(b.v);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  if (a.t === 'decimal' && b.t === 'decimal') {
    const scale = Math.max(a.s, b.s);
    const am = BigInt(a.m) * 10n ** BigInt(scale - a.s);
    const bm = BigInt(b.m) * 10n ** BigInt(scale - b.s);
    return am < bm ? -1 : am > bm ? 1 : 0;
  }
  if (a.t === 'bytes' && b.t === 'bytes') return a.h < b.h ? -1 : a.h > b.h ? 1 : 0;
  if (a.t === 'string' && b.t === 'string') return a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
  if ((a.t === 'timestamp' && b.t === 'timestamp') || (a.t === 'duration' && b.t === 'duration')) {
    const av = BigInt(a.ticks);
    const bv = BigInt(b.ticks);
    return av < bv ? -1 : av > bv ? 1 : 0;
  }
  if (a.t === 'bool' && b.t === 'bool') return a.v === b.v ? 0 : a.v ? 1 : -1;
  if (a.t === 'enum' && b.t === 'enum') return a.ordinal < b.ordinal ? -1 : a.ordinal > b.ordinal ? 1 : 0;
  const aj = canonicalJson(a);
  const bj = canonicalJson(b);
  return aj < bj ? -1 : aj > bj ? 1 : 0;
}
