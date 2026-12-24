/**
 * Default-expression evaluation, untagged union matching, and bound Standard Schema /
 * Zod validation helpers (split from `codec-marshal.ts` to keep files ≤ 400 lines).
 */

import type { Expr } from '../../core/ast-expr.ts';
import {
  resolveCanonMemberName,
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveWireFieldName,
  type CodecOptions,
} from '../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { makeCanonSet, type CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { unwrapType, type NamedVariantField, type SemType } from '../../core/types.ts';

export type EnumMetaResolver = (
  u: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>,
  area: AreaEnv,
  program: ProgramEnv,
) => {
  readonly area: string;
  readonly name: string;
  readonly members: readonly string[];
  readonly isLattice: boolean;
  readonly intValues?: ReadonlyMap<string, number>;
};

export function decodeEnumWireToCanon(
  raw: unknown,
  meta: ReturnType<EnumMetaResolver>,
  opts: CodecOptions,
  fromOracle = false,
): CanonValue {
  if (meta.intValues !== undefined) {
    if (fromOracle && typeof raw === 'string' && meta.intValues.has(raw)) {
      const iv = meta.intValues.get(raw)!;
      const ord = meta.members.indexOf(raw);
      return meta.isLattice
        ? { kind: 'lattice', area: meta.area, name: meta.name, member: raw, ordinal: ord >= 0 ? ord : 0 }
        : { kind: 'enum', area: meta.area, name: meta.name, member: raw, ordinal: ord >= 0 ? ord : 0, intValue: iv };
    }
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) {
      throw new Error(`Expected integer for numeric enum "${meta.name}", got ${typeof raw === 'boolean' ? String(raw) : typeof raw}`);
    }
    const found = meta.members.find(m => meta.intValues!.get(m) === raw);
    if (found === undefined) {
      throw new Error(`Integer ${raw} is not a valid member of numeric enum "${meta.name}"`);
    }
    const ord = meta.members.indexOf(found);
    return meta.isLattice
      ? { kind: 'lattice', area: meta.area, name: meta.name, member: found, ordinal: ord }
      : { kind: 'enum', area: meta.area, name: meta.name, member: found, ordinal: ord, intValue: raw };
  }
  const member = resolveCanonMemberName(String(raw), meta.members, opts);
  const ord = meta.members.indexOf(member);
  const ordinal = ord >= 0 ? ord : 0;
  return meta.isLattice
    ? { kind: 'lattice', area: meta.area, name: meta.name, member, ordinal }
    : { kind: 'enum', area: meta.area, name: meta.name, member, ordinal };
}

export type WireToCanonFn = (raw: unknown, type: SemType, opts: CodecOptions, area: AreaEnv, program: ProgramEnv) => CanonValue;

export function evalDefaultExprToCanon(
  expr: Expr,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  resolveEnumMeta: EnumMetaResolver,
): CanonValue {
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  const u = unwrapType(type);
  switch (e.kind) {
    case 'bool':
      return { kind: 'bool', value: e.value };
    case 'int':
      return { kind: 'int', value: BigInt(e.value) };
    case 'string':
      return { kind: 'string', value: e.value };
    case 'unit':
      return { kind: 'unit' };
    case 'none':
      return { kind: 'option', value: null };
    case 'unary': {
      let op = e.operand;
      while (op.kind === 'paren') op = op.inner;
      if (e.op === '-' && op.kind === 'int') return { kind: 'int', value: -BigInt(op.value) };
      if (e.op === 'not' && op.kind === 'bool') return { kind: 'bool', value: !op.value };
      return { kind: 'unit' };
    }
    case 'ref': {
      const seg = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'enum' || target.kind === 'subset' || target.kind === 'lattice') {
        const meta = resolveEnumMeta(target, area, program);
        const ord = Math.max(0, meta.members.indexOf(seg));
        const intValue = meta.intValues?.get(seg);
        return meta.isLattice
          ? { kind: 'lattice', area: meta.area, name: meta.name, member: seg, ordinal: ord }
          : { kind: 'enum', area: meta.area, name: meta.name, member: seg, ordinal: ord, ...(intValue !== undefined ? { intValue } : {}) };
      }
      if (target.kind === 'union')
        return {
          kind: 'union',
          typeName: target.name,
          variant: seg,
          ordinal: Math.max(0, [...target.variants.keys()].indexOf(seg)),
          args: [],
        };
      return { kind: 'string', value: seg };
    }
    case 'list_lit':
      return {
        kind: 'list',
        elements: e.elements.map(el =>
          evalDefaultExprToCanon(el, u.kind === 'list' ? u.elem : { kind: 'unit' }, area, program, resolveEnumMeta),
        ),
      };
    case 'set_lit':
      return makeCanonSet(
        e.elements.map(el => evalDefaultExprToCanon(el, u.kind === 'set' ? u.elem : { kind: 'unit' }, area, program, resolveEnumMeta)),
      );
    case 'tuple_lit':
      return {
        kind: 'tuple',
        elements: e.elements.map((el, i) =>
          evalDefaultExprToCanon(el, (u.kind === 'tuple' ? u.elems[i] : undefined) ?? { kind: 'unit' }, area, program, resolveEnumMeta),
        ),
      };
    case 'record_lit': {
      const fMap = u.kind === 'record' ? u.fields : undefined;
      return {
        kind: 'record',
        ...(u.kind === 'record' && u.name !== undefined ? { typeName: u.name } : {}),
        fields: e.fields.map(f => ({
          name: f.name.name,
          value: evalDefaultExprToCanon(f.value, fMap?.get(f.name.name) ?? { kind: 'unit' }, area, program, resolveEnumMeta),
        })),
      };
    }
    case 'named_variant_lit': {
      const vn = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind !== 'union') return { kind: 'unit' };
      const initMap = new Map(e.fields.map(f => [f.name.name, f.value] as const));
      const args = (target.namedVariants?.get(vn) ?? []).map(nf => {
        const valExpr = initMap.get(nf.name) ?? nf.defaultValue;
        return valExpr !== undefined ? evalDefaultExprToCanon(valExpr, nf.type, area, program, resolveEnumMeta) : { kind: 'unit' as const };
      });
      return { kind: 'union', typeName: target.name, variant: vn, ordinal: Math.max(0, [...target.variants.keys()].indexOf(vn)), args };
    }
    default:
      return { kind: 'unit' };
  }
}

export function matchUntaggedVariant(
  typeName: string,
  raw: unknown,
  variantsList: readonly (readonly [string, readonly SemType[]])[],
  namedVariants: ReadonlyMap<string, readonly NamedVariantField[]> | undefined,
  opts: CodecOptions,
  area: AreaEnv,
  program: ProgramEnv,
  wireToCanonValue: WireToCanonFn,
  resolveEnumMeta: EnumMetaResolver,
): CanonValue | undefined {
  const matches: CanonValue[] = [];
  const extraStrict = (opts.extra_keys ?? 'reject') === 'reject';
  const wireReqDefs = opts.wire_require_defaults === true;
  for (let idx = 0; idx < variantsList.length; idx++) {
    const [vn, argTs] = variantsList[idx]!;
    const namedFields = namedVariants?.get(vn);
    if (namedFields !== undefined) {
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const obj = raw as Record<string, unknown>;
      const allowed = new Set(namedFields.map(nf => resolveWireFieldName(nf.name, opts)));
      if (extraStrict && Object.keys(obj).some(k => !allowed.has(k))) continue;
      let ok = true;
      const args: CanonValue[] = [];
      for (const nf of namedFields) {
        const wk = resolveWireFieldName(nf.name, opts);
        const present = Object.prototype.hasOwnProperty.call(obj, wk);
        const uf = unwrapType(nf.type);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, opts) : (opts.option ?? 'null');
        const hasDef = nf.defaultValue !== undefined;
        if (!present) {
          if (hasDef && !wireReqDefs) {
            args.push(evalDefaultExprToCanon(nf.defaultValue!, nf.type, area, program, resolveEnumMeta));
          } else if (isOpt && (fMode === 'omit' || fMode === 'undefined' || fMode === 'nullish')) {
            args.push({ kind: 'option', value: null });
          } else {
            ok = false;
            break;
          }
        } else {
          try {
            args.push(wireToCanonValue(obj[wk], nf.type, opts, area, program));
          } catch {
            ok = false;
            break;
          }
        }
      }
      if (ok) matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args });
      continue;
    }
    if (argTs.length === 0) {
      if (raw === resolveUnionVariantWireTag(vn, opts)) {
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args: [] });
      }
      continue;
    }
    if (argTs.length === 1) {
      const u0 = unwrapType(argTs[0]!);
      if (u0.kind === 'string' && typeof raw !== 'string') continue;
      if (u0.kind === 'bool' && typeof raw !== 'boolean') continue;
      if ((u0.kind === 'int' || (u0.kind === 'refined' && u0.base === 'int')) && typeof raw !== 'number' && typeof raw !== 'bigint')
        continue;
      if (u0.kind === 'record' && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) continue;
      try {
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args: [wireToCanonValue(raw, argTs[0]!, opts, area, program)] });
      } catch {
        // non-matching branch
      }
      continue;
    }
    if (Array.isArray(raw) && raw.length === argTs.length) {
      try {
        const args = argTs.map((at, i) => wireToCanonValue(raw[i], at, opts, area, program));
        matches.push({ kind: 'union', typeName, variant: vn, ordinal: idx, args });
      } catch {
        // non-matching branch
      }
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Ambiguous untagged union "${typeName}": matched ${matches.length} variants`);
  return undefined;
}

/** Synchronous schema check for Zod `.safeParse()` or synchronous Standard Schema (`~standard`). Returns `null` if async or not a schema. */
export function validateAgainstBoundSchemaSync(
  schema: unknown,
  wireVal: unknown,
): { readonly ok: true } | { readonly ok: false; readonly message: string } | null {
  if (schema === null || typeof schema !== 'object') return null;
  if ('safeParse' in schema && typeof (schema as { readonly safeParse?: unknown }).safeParse === 'function') {
    const res = (schema as { readonly safeParse: (v: unknown) => unknown }).safeParse(wireVal) as {
      readonly success?: unknown;
      readonly error?: { readonly message?: unknown };
    };
    if (res !== null && typeof res === 'object' && res.success === true) return { ok: true };
    const msg =
      res !== null && typeof res === 'object' && res.error !== undefined
        ? String(res.error.message ?? 'Zod safeParse failed')
        : 'Zod safeParse failed';
    return { ok: false, message: msg };
  }
  if ('~standard' in schema) {
    const std = (schema as { readonly '~standard'?: { readonly validate?: (v: unknown) => unknown } })['~standard'];
    if (std !== undefined && std !== null && typeof std.validate === 'function') {
      const res = std.validate(wireVal);
      if (res !== null && typeof res === 'object' && typeof (res as { then?: unknown }).then === 'function') {
        return null;
      }
      const typed = res as { readonly issues?: readonly { readonly message?: unknown }[] } | null;
      if (typed !== null && typeof typed === 'object' && Array.isArray(typed.issues) && typed.issues.length > 0) {
        return { ok: false, message: typed.issues.map(i => String(i.message ?? 'Invalid value')).join('; ') };
      }
      return { ok: true };
    }
  }
  return null;
}

/** Returns `true` when `schema` exposes `.safeParse()` or `~standard.validate()`. */
export function isSchemaValidatorLike(schema: unknown): boolean {
  if (schema === null || typeof schema !== 'object') return false;
  if ('safeParse' in schema && typeof (schema as { readonly safeParse?: unknown }).safeParse === 'function') return true;
  const std = (schema as { readonly '~standard'?: { readonly validate?: unknown } })['~standard'];
  return std !== undefined && std !== null && typeof std.validate === 'function';
}

/** Validates `wireVal` against a bound runtime schema using Standard Schema (`~standard`) or Zod `.safeParse`. */
export async function validateAgainstBoundSchema(
  schema: unknown,
  wireVal: unknown,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string; readonly invalidInterface?: true }> {
  if (schema !== null && typeof schema === 'object' && '~standard' in schema) {
    const std = (schema as { readonly '~standard'?: { readonly validate?: (v: unknown) => unknown } })['~standard'];
    if (std !== undefined && std !== null && typeof std.validate === 'function') {
      const res = (await std.validate(wireVal)) as { readonly issues?: readonly { readonly message?: unknown }[] };
      if (res !== null && typeof res === 'object' && Array.isArray(res.issues) && res.issues.length > 0) {
        const msg = res.issues.map(iss => String(iss.message ?? 'Invalid value')).join('; ');
        return { ok: false, message: msg };
      }
      return { ok: true };
    }
  }
  if (schema !== null && typeof schema === 'object' && 'safeParse' in schema) {
    const sp = (schema as { readonly safeParse?: (v: unknown) => unknown }).safeParse;
    if (typeof sp === 'function') {
      const res = sp.call(schema, wireVal) as { readonly success?: unknown; readonly error?: { readonly message?: unknown } };
      if (res !== null && typeof res === 'object' && res.success === true) return { ok: true };
      const msg =
        res !== null && typeof res === 'object' && res.error !== undefined
          ? String(res.error.message ?? 'Zod safeParse failed')
          : 'Zod safeParse failed';
      return { ok: false, message: msg };
    }
  }
  return {
    ok: false,
    invalidInterface: true,
    message: 'Bound schema does not implement Standard Schema (~standard.validate) or .safeParse().',
  };
}
