/**
 * Pure `Bytes` runtime helpers and compile-time builtin type checking.
 *
 * Zero Node/Bun/TypeScript imports. Runtime representation is `Uint8Array`.
 */

import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { isSubtype, unwrapType, type SemType } from '../types.ts';
import { diag, type CheckContext, type SynthOps } from './context.ts';

const HEX_RE = /^[0-9a-fA-F]*$/;

/** Validates whether `raw` is an even-length hexadecimal string. */
export function isValidHexBytes(raw: string): boolean {
  return raw.length % 2 === 0 && HEX_RE.test(raw);
}

/** Decodes an even-length hex string into a fresh `Uint8Array`. Throws on invalid hex. */
export function hexToBytes(raw: string): Uint8Array {
  if (!isValidHexBytes(raw)) {
    throw new Error(`Invalid hex byte string "${raw}": expected even-length [0-9a-fA-F]*.`);
  }
  const out = new Uint8Array(raw.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(raw.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Encodes a `Uint8Array` as lowercase hexadecimal. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** Returns `true` iff two byte arrays have identical length and byte contents. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Unsigned lexicographic comparison (`0x00..0xFF`) returning `-1 | 0 | 1`. */
export function bytesCompare(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  if (a.length < b.length) return -1;
  if (a.length > b.length) return 1;
  return 0;
}

/** Canonical map/set key for `Bytes` values. */
export function bytesMapKey(bytes: Uint8Array): string {
  return `bytes:${bytesToHex(bytes)}`;
}

/** Concatenates two byte arrays into a fresh `Uint8Array`. */
export function bytesConcat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Slices a byte array with clamped `[start, end)` semantics. */
export function bytesSlice(bytes: Uint8Array, start: number, end: number): Uint8Array {
  const lo = Math.max(0, Math.min(bytes.length, start));
  const hi = Math.max(lo, Math.min(bytes.length, end));
  return bytes.slice(lo, hi);
}

/** Returns `true` iff `name` is a dedicated `Bytes` builtin function. */
export function isBytesBuiltinName(name: string): boolean {
  return (
    name === 'bytes_hex' ||
    name === 'bytes_from_hex' ||
    name === 'bytes_to_hex' ||
    name === 'bytes_empty' ||
    name === 'byte_len' ||
    name === 'bytes_concat' ||
    name === 'bytes_slice'
  );
}

function resolveConstStringArg(expr: Expr, ctx: CheckContext): string | undefined {
  let cur = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  if (cur.kind === 'string') return cur.value;
  if (cur.kind === 'ref' && cur.name.segments.length === 1) {
    const info = ctx.area.consts?.get(cur.name.segments[0]!.name);
    if (info !== undefined && typeof info.resolvedValue === 'string') return info.resolvedValue;
  }
  return undefined;
}

/** Type-checks dedicated `Bytes` builtin calls (with compile-time hex validation for `bytes_hex`). */
export function checkBytesBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  const expectArgs = (n: number): boolean => {
    if (args.length === n) return true;
    diag(ctx, 'E205', span, `Builtin "${name}" expects ${n} argument(s), got ${args.length}.`);
    return false;
  };
  switch (name) {
    case 'bytes_empty':
      expectArgs(0);
      return { kind: 'bytes', lenBounds: { min: 0, max: 0 } };
    case 'bytes_hex': {
      if (!expectArgs(1)) return { kind: 'error' };
      ops.synthExpr(args[0]!, ctx, { kind: 'string' });
      const raw = resolveConstStringArg(args[0]!, ctx);
      if (raw === undefined) {
        diag(ctx, 'E205', args[0]!.span, 'Builtin "bytes_hex" requires a string literal or const String argument.');
        return { kind: 'error' };
      }
      if (!isValidHexBytes(raw)) {
        diag(ctx, 'E205', args[0]!.span, `Invalid hex literal "${raw}" in bytes_hex: expected even-length [0-9a-fA-F]*.`);
        return { kind: 'error' };
      }
      const n = raw.length / 2;
      return { kind: 'bytes', lenBounds: { min: n, max: n } };
    }
    case 'bytes_from_hex': {
      if (!expectArgs(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'string' }));
      if (t.kind !== 'error' && !isSubtype(t, { kind: 'string' })) {
        diag(ctx, 'E205', args[0]!.span, `Builtin "bytes_from_hex" expects String, got ${t.kind}.`);
      }
      return { kind: 'result', ok: { kind: 'bytes' }, err: { kind: 'string' } };
    }
    case 'bytes_to_hex': {
      if (!expectArgs(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'bytes' }));
      if (t.kind !== 'error' && t.kind !== 'bytes') {
        diag(ctx, 'E205', args[0]!.span, `Builtin "bytes_to_hex" expects Bytes, got ${t.kind}.`);
      }
      return { kind: 'string' };
    }
    case 'byte_len': {
      if (!expectArgs(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'bytes' }));
      if (t.kind !== 'error' && t.kind !== 'bytes') {
        diag(ctx, 'E205', args[0]!.span, `Builtin "byte_len" expects Bytes, got ${t.kind}.`);
      }
      return { kind: 'int' };
    }
    case 'bytes_concat': {
      if (!expectArgs(2)) return { kind: 'error' };
      const a = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'bytes' }));
      const b = unwrapType(ops.synthExpr(args[1]!, ctx, { kind: 'bytes' }));
      if (a.kind !== 'error' && a.kind !== 'bytes') {
        diag(ctx, 'E205', args[0]!.span, `Builtin "bytes_concat" expects Bytes as first argument, got ${a.kind}.`);
      }
      if (b.kind !== 'error' && b.kind !== 'bytes') {
        diag(ctx, 'E205', args[1]!.span, `Builtin "bytes_concat" expects Bytes as second argument, got ${b.kind}.`);
      }
      if (a.kind === 'bytes' && b.kind === 'bytes' && a.lenBounds !== undefined && b.lenBounds !== undefined) {
        return {
          kind: 'bytes',
          lenBounds: {
            min: Math.min(Number.MAX_SAFE_INTEGER, a.lenBounds.min + b.lenBounds.min),
            max: Math.min(Number.MAX_SAFE_INTEGER, a.lenBounds.max + b.lenBounds.max),
          },
        };
      }
      return { kind: 'bytes' };
    }
    case 'bytes_slice': {
      if (!expectArgs(3)) return { kind: 'error' };
      const b = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'bytes' }));
      const s = unwrapType(ops.synthExpr(args[1]!, ctx, { kind: 'int' }));
      const e = unwrapType(ops.synthExpr(args[2]!, ctx, { kind: 'int' }));
      if (b.kind !== 'error' && b.kind !== 'bytes') {
        diag(ctx, 'E205', args[0]!.span, `Builtin "bytes_slice" expects Bytes as first argument, got ${b.kind}.`);
      }
      if (s.kind !== 'error' && !isSubtype(s, { kind: 'int' })) {
        diag(ctx, 'E205', args[1]!.span, `Builtin "bytes_slice" expects Int start index, got ${s.kind}.`);
      }
      if (e.kind !== 'error' && !isSubtype(e, { kind: 'int' })) {
        diag(ctx, 'E205', args[2]!.span, `Builtin "bytes_slice" expects Int end index, got ${e.kind}.`);
      }
      return { kind: 'bytes' };
    }
    default:
      return { kind: 'error' };
  }
}
