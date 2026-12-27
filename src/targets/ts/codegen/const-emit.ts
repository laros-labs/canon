/**
 * Wire-aligned TypeScript declaration emitter for `irArea.consts`.
 *
 * Reuses Core `CanonValue` sorting/dedup (`makeCanonSet` / `makeCanonMap`) and
 * `renderTsCanonValueDefault` so `int = "number" | "bigint"`, `bigint_types`,
 * `bigint_areas`, `enum_strip_prefix`, `enum_prefixes`, `enum_variants`, and
 * `field_options` stay 100% consistent with `<area>.types.canon.ts` without
 * emitting undefined `ORDINAL_<Enum>` references.
 */

import { codecForType, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveCodecBytesEncoding, type CodecOptions } from '../../../core/config-codec.ts';
import { evalIrExpr } from '../../../core/eval/ir-exec.ts';
import { makeCanonMap, makeCanonSet, type CanonValue } from '../../../core/eval/values.ts';
import { bytesToHex } from '../../../core/expr/builtins-bytes.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrConst } from '../../../core/ir/types-v010.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { wireTypeTS } from './app-codec.ts';
import type { CompileContext } from './context.ts';
import { renderTsCanonValueDefault } from './default-value.ts';
import { compileIrExpr } from './expr.ts';
import { sanitizeIdent } from './names.ts';

const FALLBACK_META: AppCodecMeta = {
  areaCodec: { int: 'bigint' },
  byTypeName: new Map(),
  byAreaName: new Map(),
};

function isSimpleConstScalar(t: SemType): boolean {
  const u = unwrapType(t);
  return (
    u.kind === 'bool' ||
    u.kind === 'int' ||
    u.kind === 'string' ||
    u.kind === 'enum' ||
    u.kind === 'lattice' ||
    u.kind === 'subset' ||
    (u.kind === 'refined' && (u.base === 'int' || u.base === 'string'))
  );
}

function buildCtorCanonValue(expr: Extract<IrExpr, { kind: 'ctor_ref' }>, defaultArea: string): CanonValue {
  const u = unwrapType(expr.type);
  const ownerArea = 'area' in u && u.area !== undefined ? u.area : defaultArea;
  if (expr.ctorKind === 'enum') {
    const iv = u.kind === 'enum' || u.kind === 'subset' ? u.intValues?.get(expr.memberOrVariant) : undefined;
    return {
      kind: 'enum',
      area: ownerArea,
      name: expr.typeName,
      member: expr.memberOrVariant,
      ordinal: expr.ordinal,
      ...(iv !== undefined ? { intValue: iv } : {}),
    };
  }
  if (expr.ctorKind === 'lattice') {
    return { kind: 'lattice', area: ownerArea, name: expr.typeName, member: expr.memberOrVariant, ordinal: expr.ordinal };
  }
  return { kind: 'union', typeName: expr.typeName, variant: expr.memberOrVariant, ordinal: expr.ordinal, args: [] };
}

function irExprToConstCanonValue(expr: IrExpr, defaultArea: string): CanonValue | null {
  switch (expr.kind) {
    case 'paren':
      return irExprToConstCanonValue(expr.inner, defaultArea);
    case 'labeled':
      return irExprToConstCanonValue(expr.expr, defaultArea);
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: expr.value };
    case 'int':
      return { kind: 'int', value: expr.value };
    case 'decimal':
      return { kind: 'decimal', mantissa: expr.mantissa, scale: expr.scale };
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'none':
      return { kind: 'option', value: null };
    case 'unary': {
      if (expr.op === '-') {
        const inner = irExprToConstCanonValue(expr.operand, defaultArea);
        if (inner?.kind === 'int') return { kind: 'int', value: -inner.value };
        if (inner?.kind === 'decimal') return { kind: 'decimal', mantissa: -inner.mantissa, scale: inner.scale };
      }
      if (expr.op === 'not') {
        const inner = irExprToConstCanonValue(expr.operand, defaultArea);
        if (inner?.kind === 'bool') return { kind: 'bool', value: !inner.value };
      }
      return null;
    }
    case 'ctor_ref': {
      return buildCtorCanonValue(expr, defaultArea);
    }
    case 'list_lit': {
      const elements: CanonValue[] = [];
      for (const el of expr.elements) {
        const cv = irExprToConstCanonValue(el, defaultArea);
        if (cv === null) return null;
        elements.push(cv);
      }
      return { kind: 'list', elements };
    }
    case 'set_lit': {
      const elements: CanonValue[] = [];
      for (const el of expr.elements) {
        const cv = irExprToConstCanonValue(el, defaultArea);
        if (cv === null) return null;
        elements.push(cv);
      }
      return makeCanonSet(elements);
    }
    case 'tuple_lit': {
      const elements: CanonValue[] = [];
      for (const el of expr.elements) {
        const cv = irExprToConstCanonValue(el, defaultArea);
        if (cv === null) return null;
        elements.push(cv);
      }
      return { kind: 'tuple', elements };
    }
    case 'map_of': {
      if (expr.comp !== undefined) return null;
      const entries: { readonly key: CanonValue; readonly value: CanonValue }[] = [];
      for (const en of expr.entries) {
        const k = irExprToConstCanonValue(en.key, defaultArea);
        const v = irExprToConstCanonValue(en.value, defaultArea);
        if (k === null || v === null) return null;
        entries.push({ key: k, value: v });
      }
      return makeCanonMap(entries);
    }
    case 'record_lit': {
      const u = unwrapType(expr.type);
      const fields: { readonly name: string; readonly value: CanonValue }[] = [];
      for (const f of expr.fields) {
        const v = irExprToConstCanonValue(f.value, defaultArea);
        if (v === null) return null;
        fields.push({ name: f.name, value: v });
      }
      return {
        kind: 'record',
        ...(u.kind === 'record' && u.name !== undefined ? { typeName: u.name } : {}),
        fields,
      };
    }
    case 'call': {
      if (expr.target.kind === 'union_variant') {
        const u = unwrapType(expr.type);
        if (u.kind !== 'union') return null;
        const args: CanonValue[] = [];
        for (const a of expr.args) {
          const av = irExprToConstCanonValue(a, defaultArea);
          if (av === null) return null;
          args.push(av);
        }
        const ordinal = [...u.variants.keys()].indexOf(expr.target.name);
        return {
          kind: 'union',
          typeName: u.name,
          variant: expr.target.name,
          ordinal: ordinal >= 0 ? ordinal : 0,
          args,
        };
      }
      return null;
    }
    default:
      return null;
  }
}

function encodeBase64Pure(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += alphabet[b0 >> 2]!;
    out += alphabet[((b0 & 3) << 4) | (b1 >> 4)]!;
    out += i + 1 < bytes.length ? alphabet[((b1 & 15) << 2) | (b2 >> 6)]! : '=';
    out += i + 2 < bytes.length ? alphabet[b2 & 63]! : '=';
  }
  return out;
}

function renderConstCanonValue(cv: CanonValue, targetType: SemType, meta: AppCodecMeta, opts: CodecOptions): string {
  if (cv.kind === 'bytes') {
    const enc = resolveCodecBytesEncoding(opts);
    if (enc === 'raw') return `new Uint8Array([${[...cv.value].join(', ')}])`;
    if (enc === 'hex') return JSON.stringify(bytesToHex(cv.value));
    const b64 = encodeBase64Pure(cv.value);
    return JSON.stringify(enc === 'base64url' ? b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : b64);
  }
  return renderTsCanonValueDefault(cv, targetType, meta, opts);
}

function tryEvalConstIrExpr(c: IrConst, ctx: CompileContext): CanonValue | null {
  const fast = irExprToConstCanonValue(c.value, c.area);
  if (fast !== null) return fast;
  try {
    const irArea = getOrLowerArea(ctx.area, ctx.program);
    return evalIrExpr(c.value, new Map(), irArea, ctx.area, ctx.program, undefined, 0, undefined, c.type);
  } catch {
    return null;
  }
}

/** Emits TypeScript declarations for `irArea.consts` aligned with active wire codec options. */
export function emitTsConstDecls(
  consts: readonly IrConst[] | undefined,
  ctx: CompileContext,
  allowedNames?: ReadonlySet<string>,
  meta?: AppCodecMeta,
  baseOpts?: CodecOptions,
): readonly string[] {
  if (consts === undefined || consts.length === 0) return [];
  const effMeta = meta ?? FALLBACK_META;
  const effBaseOpts = baseOpts ?? effMeta.areaCodec;
  const lines: string[] = [];
  for (const c of consts) {
    if (allowedNames !== undefined && !allowedNames.has(c.name)) continue;
    const id = sanitizeIdent(c.name);
    const tOpts = codecForType(c.type, effMeta, effBaseOpts);
    const cv = tryEvalConstIrExpr(c, ctx);
    const expr = cv !== null ? renderConstCanonValue(cv, c.type, effMeta, tOpts) : compileIrExpr(c.value, ctx);
    if (isSimpleConstScalar(c.type)) {
      lines.push(`export const ${id} = ${expr} as const;`);
    } else {
      lines.push(`export const ${id}: ${wireTypeTS(c.type, ctx, tOpts, false, effMeta)} = ${expr};`);
    }
  }
  return lines;
}
