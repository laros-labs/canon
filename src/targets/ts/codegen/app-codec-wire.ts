import type { Expr } from '../../../core/ast-expr.ts';
import { codecForType, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { addDecimal, cmpDecimal, fitDecimal, formatDecimal, mulDecimal, negDecimal, parseDecimalLiteral, pow10, subDecimal, type CanonDecimal } from '../../../core/eval/decimal.ts';
import {
  resolveFieldOptionMode,
  resolveUnionVariantWireTag,
  resolveVariantCodecOptions,
  resolveWireFieldName,
  resolveWireMemberName,
  type CodecOptions,
} from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { extractRefinedIntRange, unwrapType, type NamedVariantField, type SemType } from '../../../core/types.ts';
import { tsHasOwnProp, tsObjPropKey, tsPropAccess, tsTypePropKey } from './app-rewrite.ts';
import type { CompileContext } from './context.ts';
import { sanitizeIdent, typeKey } from './names.ts';

export function wireOptionSuffix(mode: string): string {
  if (mode === 'undefined' || mode === 'omit') return ' | undefined';
  if (mode === 'nullish') return ' | null | undefined';
  return ' | null';
}

export function wireVariantTagLiteral(tag: string | boolean): string {
  return typeof tag === 'boolean' ? String(tag) : JSON.stringify(tag);
}

function namedTypeCodec(u: SemType, meta: AppCodecMeta, fallback: CodecOptions): CodecOptions {
  if ('area' in u && typeof u.area === 'string' && 'name' in u && typeof u.name === 'string') {
    return codecForType(u, meta, meta.byAreaName?.get(u.area) ?? meta.areaCodec);
  }
  return codecForType(u, meta, fallback);
}

/** Returns `true` when an AST default expression is the literal `none`. */
export function isNoneDefaultExpr(expr: Expr | undefined): boolean {
  if (expr === undefined) return false;
  let cur = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur.kind === 'none';
}

/** Returns `true` when a wire field key is required on input under option mode, default, and `wire_require_defaults`. */
export function isWireFieldRequired(isOpt: boolean, fMode: string, hasDefault: boolean, wireRequireDefaults: boolean): boolean {
  if (hasDefault && !wireRequireDefaults) return false;
  if (isOpt && (fMode === 'omit' || fMode === 'undefined' || fMode === 'nullish')) return false;
  return true;
}

type ClosedConstVal =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'int'; readonly value: bigint }
  | { readonly kind: 'decimal'; readonly val: CanonDecimal }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'unit' }
  | { readonly kind: 'none' };

function asConstDecimal(v: ClosedConstVal): CanonDecimal | null {
  if (v.kind === 'decimal') return v.val;
  if (v.kind === 'int') return { kind: 'decimal', mantissa: v.value, scale: 0 };
  return null;
}

function evalClosedConstScalar(expr: Expr): ClosedConstVal | null {
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  switch (e.kind) {
    case 'bool': return { kind: 'bool', value: e.value };
    case 'int': return { kind: 'int', value: BigInt(e.value) };
    case 'decimal': return { kind: 'decimal', val: parseDecimalLiteral(e.raw) };
    case 'string': return { kind: 'string', value: e.value };
    case 'unit': return { kind: 'unit' };
    case 'none': return { kind: 'none' };
    case 'unary': {
      const ov = evalClosedConstScalar(e.operand);
      if (ov === null) return null;
      if (e.op === '-' && ov.kind === 'int') return { kind: 'int', value: -ov.value };
      if (e.op === '-' && ov.kind === 'decimal') return { kind: 'decimal', val: negDecimal(ov.val) };
      if (e.op === 'not' && ov.kind === 'bool') return { kind: 'bool', value: !ov.value };
      throw new Error(`Unsupported unary default operator "${e.op}" on ${ov.kind}`);
    }
    case 'binary': {
      const lv = evalClosedConstScalar(e.left);
      if (lv === null) return null;
      if (e.op === 'and' && lv.kind === 'bool') return !lv.value ? lv : (r => (r?.kind === 'bool' ? r : null))(evalClosedConstScalar(e.right));
      if (e.op === 'or' && lv.kind === 'bool') return lv.value ? lv : (r => (r?.kind === 'bool' ? r : null))(evalClosedConstScalar(e.right));
      if (e.op === 'implies' && lv.kind === 'bool') return !lv.value ? { kind: 'bool', value: true } : (r => (r?.kind === 'bool' ? r : null))(evalClosedConstScalar(e.right));
      const rv = evalClosedConstScalar(e.right);
      if (rv === null) return null;
      if (lv.kind === 'int' && rv.kind === 'int') {
        if (e.op === '+') return { kind: 'int', value: lv.value + rv.value };
        if (e.op === '-') return { kind: 'int', value: lv.value - rv.value };
        if (e.op === '*') return { kind: 'int', value: lv.value * rv.value };
        if (e.op === 'div') { if (rv.value === 0n) throw new Error('Division by zero in default expression'); return { kind: 'int', value: lv.value / rv.value }; }
        if (e.op === 'mod') { if (rv.value === 0n) throw new Error('Modulo by zero in default expression'); return { kind: 'int', value: lv.value % rv.value }; }
        if (e.op === '==') return { kind: 'bool', value: lv.value === rv.value };
        if (e.op === '!=') return { kind: 'bool', value: lv.value !== rv.value };
        if (e.op === '<') return { kind: 'bool', value: lv.value < rv.value };
        if (e.op === '<=') return { kind: 'bool', value: lv.value <= rv.value };
        if (e.op === '>') return { kind: 'bool', value: lv.value > rv.value };
        if (e.op === '>=') return { kind: 'bool', value: lv.value >= rv.value };
      }
      const ld = asConstDecimal(lv); const rd = asConstDecimal(rv);
      if (ld !== null && rd !== null && (lv.kind === 'decimal' || rv.kind === 'decimal')) {
        if (e.op === '+') return { kind: 'decimal', val: addDecimal(ld, rd) };
        if (e.op === '-') return { kind: 'decimal', val: subDecimal(ld, rd) };
        if (e.op === '*') return { kind: 'decimal', val: mulDecimal(ld, rd) };
        const c = cmpDecimal(ld, rd);
        if (e.op === '==') return { kind: 'bool', value: c === 0 };
        if (e.op === '!=') return { kind: 'bool', value: c !== 0 };
        if (e.op === '<') return { kind: 'bool', value: c < 0 };
        if (e.op === '<=') return { kind: 'bool', value: c <= 0 };
        if (e.op === '>') return { kind: 'bool', value: c > 0 };
        if (e.op === '>=') return { kind: 'bool', value: c >= 0 };
      }
      if (lv.kind === 'string' && rv.kind === 'string') {
        if (e.op === '+') return { kind: 'string', value: lv.value + rv.value };
        if (e.op === '==') return { kind: 'bool', value: lv.value === rv.value };
        if (e.op === '!=') return { kind: 'bool', value: lv.value !== rv.value };
        if (e.op === '<') return { kind: 'bool', value: lv.value < rv.value };
        if (e.op === '<=') return { kind: 'bool', value: lv.value <= rv.value };
        if (e.op === '>') return { kind: 'bool', value: lv.value > rv.value };
        if (e.op === '>=') return { kind: 'bool', value: lv.value >= rv.value };
      }
      if (lv.kind === 'bool' && rv.kind === 'bool') {
        if (e.op === '==') return { kind: 'bool', value: lv.value === rv.value };
        if (e.op === '!=') return { kind: 'bool', value: lv.value !== rv.value };
      }
      throw new Error(`Unsupported binary default operator "${e.op}" on (${lv.kind}, ${rv.kind})`);
    }
    case 'if': {
      const cv = evalClosedConstScalar(e.cond);
      if (cv === null || cv.kind !== 'bool') throw new Error('Default if-expression condition must evaluate to Bool');
      return evalClosedConstScalar(cv.value ? e.thenExpr : e.elseExpr);
    }
    default:
      return null;
  }
}

function formatConstDecimalForField(val: CanonDecimal, u: SemType, opts: CodecOptions): string {
  const fitted = u.kind === 'decimal' ? fitDecimal(val, u.precision, u.scale) : { ok: true as const, value: val };
  if (!fitted.ok) throw new Error(fitted.error);
  const txt = formatDecimal(fitted.value);
  return (opts.decimal ?? 'string') === 'number' ? String(Number(txt)) : JSON.stringify(txt);
}

/** Evaluates a closed Canon default expression into a TypeScript/JS wire literal expression. */
export function compileWireDefaultExpr(
  expr: Expr,
  fieldType: SemType,
  meta: AppCodecMeta,
  opts: CodecOptions,
): string {
  let e = expr;
  while (e.kind === 'paren') e = e.inner;
  const u = unwrapType(fieldType);
  if (e.kind === 'if') {
    const cv = evalClosedConstScalar(e.cond);
    if (cv === null || cv.kind !== 'bool') throw new Error('Default if-expression condition must evaluate to Bool');
    return compileWireDefaultExpr(cv.value ? e.thenExpr : e.elseExpr, fieldType, meta, opts);
  }
  const scalar = evalClosedConstScalar(e);
  if (scalar !== null) {
    switch (scalar.kind) {
      case 'bool':
        return scalar.value ? 'true' : 'false';
      case 'int':
        if (u.kind === 'decimal') return formatConstDecimalForField({ kind: 'decimal', mantissa: scalar.value * pow10(u.scale), scale: u.scale }, u, opts);
        return opts.int === 'bigint' ? `${scalar.value}n` : scalar.value.toString();
      case 'decimal':
        return formatConstDecimalForField(scalar.val, u, opts);
      case 'string':
        return JSON.stringify(scalar.value);
      case 'unit':
        return 'undefined';
      case 'none': {
        if (u.kind === 'option' && needsBoxedOption(u.elem)) return "{ tag: 'none' }";
        const mode = opts.option ?? 'null';
        return mode === 'undefined' || mode === 'omit' ? 'undefined' : 'null';
      }
    }
  }
  switch (e.kind) {
    case 'ref': {
      const seg = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'enum' || target.kind === 'lattice' || target.kind === 'subset') {
        return JSON.stringify(resolveWireMemberName(seg, namedTypeCodec(target, meta, opts)));
      }
      if (target.kind === 'union') {
        const uOpts = namedTypeCodec(target, meta, opts);
        if (uOpts.union_style === 'untagged_exclusive') return wireVariantTagLiteral(resolveUnionVariantWireTag(seg, uOpts));
        const { tagField, wireTag } = resolveUnionTagMeta(seg, (target.namedVariants?.size ?? 0) > 0, uOpts);
        return `{ ${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)} }`;
      }
      return JSON.stringify(seg);
    }
    case 'list_lit':
    case 'set_lit': {
      const elT = u.kind === 'list' || u.kind === 'set' ? u.elem : ({ kind: 'unit' } as SemType);
      return `[${e.elements.map(el => compileWireDefaultExpr(el, elT, meta, opts)).join(', ')}]`;
    }
    case 'tuple_lit': {
      const elTs = u.kind === 'tuple' ? u.elems : [];
      return `[${e.elements.map((el, i) => compileWireDefaultExpr(el, elTs[i] ?? ({ kind: 'unit' } as SemType), meta, opts)).join(', ')}]`;
    }
    case 'record_lit': {
      const fMap = u.kind === 'record' ? u.fields : undefined;
      const rOpts = u.kind === 'record' ? namedTypeCodec(u, meta, opts) : opts;
      const props = e.fields.map(f => {
        const ft = fMap?.get(f.name.name) ?? ({ kind: 'unit' } as SemType);
        const wk = resolveWireFieldName(f.name.name, rOpts);
        const uf = unwrapType(ft);
        const fOpts: CodecOptions =
          uf.kind === 'option' && !needsBoxedOption(uf.elem)
            ? { ...rOpts, option: resolveFieldOptionMode(f.name.name, wk, rOpts) }
            : rOpts;
        return `${tsObjPropKey(wk)}: ${compileWireDefaultExpr(f.value, ft, meta, fOpts)}`;
      });
      return `{ ${props.join(', ')} }`;
    }
    case 'named_variant_lit': {
      const vn = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'union') {
        const uOpts = namedTypeCodec(target, meta, opts);
        const nfList = target.namedVariants?.get(vn) ?? [];
        const initMap = new Map(e.fields.map(f => [f.name.name, f.value] as const));
        const props: string[] = [];
        if (uOpts.union_style !== 'untagged_exclusive') {
          const vCfg = uOpts.variants?.[vn];
          const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? 'tag';
          const wireTag = vCfg?.tag ?? resolveUnionVariantWireTag(vn, uOpts);
          props.push(`${tsObjPropKey(tagField)}: ${wireVariantTagLiteral(wireTag)}`);
        }
        const vOpts = resolveVariantCodecOptions(uOpts, vn, nfList.map(f => f.name));
        nfList.forEach(nf => {
          const wk = resolveWireFieldName(nf.name, vOpts);
          const fExpr = initMap.get(nf.name) ?? nf.defaultValue;
          if (fExpr === undefined) return;
          const fMode = resolveFieldOptionMode(nf.name, wk, vOpts);
          const uf = unwrapType(nf.type);
          const fOpts: CodecOptions =
            uf.kind === 'option' && !needsBoxedOption(uf.elem)
              ? { ...vOpts, option: fMode }
              : vOpts;
          props.push(`${tsObjPropKey(wk)}: ${compileWireDefaultExpr(fExpr, nf.type, meta, fOpts)}`);
        });
        return `{ ${props.join(', ')} }`;
      }
      throw new Error(`Unsupported named_variant_lit default on non-union type "${u.kind}"`);
    }
    case 'call':
    case 'builtin': {
      const callee = e.kind === 'builtin' ? e.name : e.callee.kind === 'ref' ? e.callee.name.segments[e.callee.name.segments.length - 1]?.name : undefined;
      if (callee === 'some' && e.args.length === 1 && u.kind === 'option') {
        const inner = compileWireDefaultExpr(e.args[0]!, u.elem, meta, opts);
        return needsBoxedOption(u.elem) ? `{ tag: 'some', value: ${inner} }` : inner;
      }
      if (callee === 'none' && e.args.length === 0) {
        if (u.kind === 'option' && needsBoxedOption(u.elem)) return "{ tag: 'none' }";
        const mode = opts.option ?? 'null';
        return mode === 'undefined' || mode === 'omit' ? 'undefined' : 'null';
      }
      throw new Error(`Unsupported default call expression "${callee ?? e.kind}"`);
    }
    default:
      throw new Error(`Unsupported closed default expression kind "${e.kind}"`);
  }
}

export interface ResolvedVariantField {
  readonly nf: NamedVariantField;
  readonly wk: string;
  readonly isOpt: boolean;
  readonly fMode: string;
  readonly fOpts: CodecOptions;
}

/** Resolves wire key, optionality, and option mode for each named field of a union variant. */
export function resolveNamedVariantKeys(
  vn: string,
  namedFields: readonly NamedVariantField[],
  opts: CodecOptions,
): readonly ResolvedVariantField[] {
  const vOpts = resolveVariantCodecOptions(opts, vn, namedFields.map(f => f.name));
  return namedFields.map(nf => {
    const wk = resolveWireFieldName(nf.name, vOpts);
    const uf = unwrapType(nf.type);
    const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
    const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, vOpts) : (vOpts.option ?? 'null');
    const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode } : vOpts;
    return { nf, wk, isOpt, fMode, fOpts };
  });
}

/** Computes union wire tag field and literal tag using legacy defaults when no named variants or tag options are set. */
export function resolveUnionTagMeta(
  vn: string,
  unionHasNamed: boolean,
  opts: CodecOptions,
): { readonly tagField: string; readonly wireTag: string | boolean } {
  const vCfg = opts.variants?.[vn];
  const useNewTag = vCfg !== undefined || unionHasNamed || opts.tag_field !== undefined || opts.strip_prefix !== undefined;
  return {
    tagField: (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? (useNewTag ? (opts.tag_field ?? 'tag') : 'kind'),
    wireTag: vCfg?.tag ?? (useNewTag ? resolveUnionVariantWireTag(vn, opts) : vn),
  };
}

/** Formats one named union variant field for wire TS types, respecting defaults and `wire_require_defaults`. */
export function formatWireVariantField(
  fn: string,
  wk: string,
  ft: SemType,
  hasDefault: boolean,
  wireCtx: CompileContext,
  opts: CodecOptions,
): string {
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
  const fMode = isOpt ? resolveFieldOptionMode(fn, wk, opts) : (opts.option ?? 'null');
  const req = isWireFieldRequired(isOpt, fMode, hasDefault, opts.wire_require_defaults === true);
  const optMark = req ? '' : '?';
  if (isOpt) {
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, opts)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}${optMark}: ${wireTypeTS(ft, wireCtx, opts)}`;
}

/** Emits a wire-level runtime type guard expression for dispatching untagged union branches in `_toI_`. */
export function compileUntaggedShapeCheckExpr(
  valExpr: string,
  argTs: readonly SemType[],
  namedFields: readonly NamedVariantField[] | undefined,
  wireTag: string | boolean,
  meta: AppCodecMeta,
  opts: CodecOptions,
  variantName?: string,
): string {
  if (namedFields !== undefined) {
    const vOpts = variantName !== undefined ? resolveVariantCodecOptions(opts, variantName, namedFields.map(f => f.name)) : opts;
    const fieldChecks: string[] = [];
    const allowedKeys: string[] = [];
    const wireReqDefs = vOpts.wire_require_defaults === true;
    const objCast = `(${valExpr} as Record<string, unknown>)`;
    for (const nf of namedFields) {
      const wk = resolveWireFieldName(nf.name, vOpts);
      allowedKeys.push(wk);
      const uf = unwrapType(nf.type);
      const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
      const fMode = isOpt ? resolveFieldOptionMode(nf.name, wk, vOpts) : (vOpts.option ?? 'null');
      const fOpts: CodecOptions = isOpt ? { ...vOpts, option: fMode } : vOpts;
      const hasP = tsHasOwnProp(valExpr, wk);
      const vChk = compileScalarShapeCheck(tsPropAccess(objCast, wk), nf.type, meta, fOpts);
      if (isWireFieldRequired(isOpt, fMode, nf.defaultValue !== undefined, wireReqDefs)) {
        fieldChecks.push(hasP, vChk);
      } else {
        fieldChecks.push(`(!${hasP} || (${vChk}))`);
      }
    }
    const base = `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr})`;
    const extraCheck =
      (vOpts.extra_keys ?? 'reject') === 'reject'
        ? `Object.keys(${valExpr}).every((_k) => ${JSON.stringify(allowedKeys)}.includes(_k))`
        : '';
    return [base, ...fieldChecks, ...(extraCheck ? [extraCheck] : [])].join(' && ');
  }
  if (argTs.length === 0) return `${valExpr} === ${wireVariantTagLiteral(wireTag)}`;
  if (argTs.length === 1) return compileScalarShapeCheck(valExpr, argTs[0]!, meta, opts);
  const elChecks = argTs.map((at, i) => compileScalarShapeCheck(`${valExpr}[${i}]`, at, meta, opts));
  return `Array.isArray(${valExpr}) && ${valExpr}.length === ${argTs.length} && ${elChecks.join(' && ')}`;
}

function compileIntRangeCheck(valExpr: string, range: { readonly min: number; readonly max: number }, isBig: boolean): string {
  const parts: string[] = [isBig ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`];
  if (Number.isSafeInteger(range.min) && range.min > Number.MIN_SAFE_INTEGER) {
    parts.push(isBig ? `${valExpr} >= ${range.min}n` : `${valExpr} >= ${range.min}`);
  }
  if (Number.isSafeInteger(range.max) && range.max < Number.MAX_SAFE_INTEGER) {
    parts.push(isBig ? `${valExpr} <= ${range.max}n` : `${valExpr} <= ${range.max}`);
  }
  return parts.join(' && ');
}

function compileScalarShapeCheck(valExpr: string, t: SemType, meta: AppCodecMeta, opts: CodecOptions): string {
  const intRange = extractRefinedIntRange(t);
  const u = unwrapType(t);
  if (intRange !== null && (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int'))) {
    return compileIntRangeCheck(valExpr, intRange, opts.int === 'bigint');
  }
  switch (u.kind) {
    case 'bool':
      return `typeof ${valExpr} === 'boolean'`;
    case 'int':
      return opts.int === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'decimal':
      return (opts.decimal ?? 'string') === 'number'
        ? `typeof ${valExpr} === 'number' && Number.isFinite(${valExpr})`
        : `typeof ${valExpr} === 'string'`;
    case 'interval':
      return `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr}) && ${tsHasOwnProp(valExpr, 'start')} && ${tsHasOwnProp(valExpr, 'end')}`;
    case 'duration':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') return `typeof ${valExpr} === 'string'`;
      return (opts.duration_int ?? opts.int) === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'timestamp':
      if (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api') return `typeof ${valExpr} === 'string'`;
      if (opts.wire === 'bytes') return `${valExpr} instanceof Uint8Array`;
      if (opts.wire === 'string') return `typeof ${valExpr} === 'string'`;
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? `typeof ${valExpr} === 'bigint'` : `typeof ${valExpr} === 'number' && Number.isSafeInteger(${valExpr})`;
    case 'refined':
      return u.base === 'int'
        ? compileIntRangeCheck(valExpr, { min: u.min, max: u.max }, opts.int === 'bigint')
        : `typeof ${valExpr} === 'string'`;
    case 'enum':
    case 'subset':
    case 'lattice': {
      const mOpts = namedTypeCodec(u, meta, opts);
      const mems = u.members.map(m => resolveWireMemberName(m, mOpts));
      return `${JSON.stringify(mems)}.includes(${valExpr} as string)`;
    }
    case 'option': {
      if (needsBoxedOption(u.elem)) {
        const innerChk = compileScalarShapeCheck(`(${valExpr} as { value: unknown }).value`, u.elem, meta, namedTypeCodec(u.elem, meta, opts));
        return `(typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr}) && (((${valExpr} as { tag?: unknown }).tag === 'none') || ((${valExpr} as { tag?: unknown }).tag === 'some' && (${innerChk}))))`;
      }
      const mode = opts.option ?? 'null';
      const innerChk = compileScalarShapeCheck(valExpr, u.elem, meta, namedTypeCodec(u.elem, meta, opts));
      if (mode === 'null') return `(${valExpr} === null || (${innerChk}))`;
      if (mode === 'nullish') return `(${valExpr} === null || ${valExpr} === undefined || (${innerChk}))`;
      if (mode === 'undefined') return `(${valExpr} === undefined || (${innerChk}))`;
      return `(${innerChk})`;
    }
    case 'string':
    case 'atom':
    case 'entity':
      return `typeof ${valExpr} === 'string'`;
    case 'opaque':
      return opts.wire === 'bytes' ? `${valExpr} instanceof Uint8Array` : `typeof ${valExpr} === 'string'`;
    case 'list':
    case 'set':
    case 'map':
      return `Array.isArray(${valExpr})`;
    case 'tuple':
      return `Array.isArray(${valExpr}) && ${valExpr}.length === ${u.elems.length}`;
    case 'record': {
      const rOpts = namedTypeCodec(u, meta, opts);
      const allowed = [...u.fields.keys()].map(f => resolveWireFieldName(f, rOpts));
      const objCast = `(${valExpr} as Record<string, unknown>)`;
      const fieldChks = [...u.fields.entries()].map(([f, ft]) => {
        const wk = resolveWireFieldName(f, rOpts);
        const uf = unwrapType(ft);
        const isOpt = uf.kind === 'option' && !needsBoxedOption(uf.elem);
        const fMode = isOpt ? resolveFieldOptionMode(f, wk, rOpts) : (rOpts.option ?? 'null');
        const hasP = tsHasOwnProp(valExpr, wk);
        const vChk = compileScalarShapeCheck(tsPropAccess(objCast, wk), ft, meta, isOpt ? { ...rOpts, option: fMode } : rOpts);
        return isWireFieldRequired(isOpt, fMode, false, rOpts.wire_require_defaults === true)
          ? `${hasP} && (${vChk})`
          : `(!${hasP} || (${vChk}))`;
      });
      const base = `typeof ${valExpr} === 'object' && ${valExpr} !== null && !Array.isArray(${valExpr})`;
      const extra =
        (rOpts.extra_keys ?? 'reject') === 'reject'
          ? `Object.keys(${valExpr}).every((_k) => ${JSON.stringify(allowed)}.includes(_k))`
          : '';
      return [base, ...fieldChks, ...(extra ? [extra] : [])].join(' && ');
    }
    case 'unit':
      return `(${valExpr} === null || ${valExpr} === undefined)`;
    default:
      return 'true';
  }
}

/** Returns the wire-level TypeScript type expression for `t`. */
export function wireTypeTS(t: SemType, wireCtx: CompileContext, opts: CodecOptions, forReturn = false): string {
  if (t.kind === 'refined_alias') {
    return wireCtx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return forReturn ? 'void' : 'undefined';
    case 'bool':
      return 'boolean';
    case 'string':
      return 'string';
    case 'int':
      return opts.int === 'bigint' ? 'bigint' : 'number';
    case 'decimal':
      return (opts.decimal ?? 'string') === 'number' ? 'number' : 'string';
    case 'interval':
      return `Readonly<{ start: ${wireTypeTS(u.elem, wireCtx, opts)}; end: ${wireTypeTS(u.elem, wireCtx, opts)} }>`;
    case 'duration':
      if (opts.temporal === 'temporal_api') return 'Temporal.Duration';
      if (opts.temporal === 'iso_string') return 'string';
      return (opts.duration_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'timestamp':
      if (opts.temporal === 'temporal_api') return 'Temporal.Instant';
      if (opts.temporal === 'iso_string') return 'string';
      if (opts.wire === 'bytes') return 'Uint8Array';
      if (opts.wire === 'string') return 'string';
      return (opts.timestamp_int ?? opts.int) === 'bigint' ? 'bigint' : 'number';
    case 'refined':
      return u.base === 'int' ? (opts.int === 'bigint' ? 'bigint' : 'number') : 'string';
    case 'opaque':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? (opts.wire === 'bytes' ? 'Uint8Array' : 'string');
    case 'atom':
    case 'entity':
    case 'enum':
    case 'lattice':
    case 'subset':
    case 'union':
      return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    case 'record':
      if (u.area !== undefined && u.name !== undefined) {
        return wireCtx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      }
      return emitInlineWireRecordTS(u.fields, wireCtx, opts);
    case 'option':
      if (needsBoxedOption(u.elem)) {
        return `({ readonly tag: 'none' } | { readonly tag: 'some'; readonly value: ${wireTypeTS(u.elem, wireCtx, opts)} })`;
      }
      return `(${wireTypeTS(u.elem, wireCtx, opts)}${wireOptionSuffix(opts.option ?? 'null')})`;
    case 'result':
      return `CanonResult<${wireTypeTS(u.ok, wireCtx, opts)}, ${wireTypeTS(u.err, wireCtx, opts)}>`;
    case 'list':
    case 'set':
      return `readonly (${wireTypeTS(u.elem, wireCtx, opts)})[]`;
    case 'tuple':
      return `readonly [${u.elems.map(e => wireTypeTS(e, wireCtx, opts)).join(', ')}]`;
    case 'map':
      return `readonly (readonly [${wireTypeTS(u.key, wireCtx, opts)}, ${wireTypeTS(u.value, wireCtx, opts)}])[]`;
    case 'never':
      return 'never';
    default:
      return 'unknown';
  }
}

function emitInlineWireRecordTS(fields: ReadonlyMap<string, SemType>, wireCtx: CompileContext, opts: CodecOptions): string {
  const parts: string[] = [];
  for (const [fn, ft] of fields) {
    parts.push(formatWireRecordField(fn, ft, wireCtx, opts));
  }
  return `{ ${parts.join('; ')} }`;
}

/** Returns runtime comparator expression for `ts-app` wire interval ordering validation. */
export function tsAppIntervalWireCmpExpr(elem: SemType, opts: CodecOptions): string {
  const u = unwrapType(elem);
  if (u.kind === 'decimal') {
    return (opts.decimal ?? 'string') === 'number'
      ? `((a: number, b: number) => cmpCanonDecimal(parseCanonDecimalNumber(a, ${u.precision}, ${u.scale}), parseCanonDecimalNumber(b, ${u.precision}, ${u.scale})))`
      : `((a: string, b: string) => cmpCanonDecimal(parseCanonDecimalFixed(a, ${u.precision}, ${u.scale}), parseCanonDecimalFixed(b, ${u.precision}, ${u.scale})))`;
  }
  if (u.kind === 'timestamp' && opts.temporal === 'iso_string') {
    return '((a: string, b: string) => Date.parse(a) - Date.parse(b))';
  }
  if (u.kind === 'timestamp' && opts.temporal === 'temporal_api') {
    return '((a: { epochNanoseconds: bigint }, b: { epochNanoseconds: bigint }) => a.epochNanoseconds < b.epochNanoseconds ? -1 : a.epochNanoseconds > b.epochNanoseconds ? 1 : 0)';
  }
  if (u.kind === 'duration' && (opts.temporal === 'iso_string' || opts.temporal === 'temporal_api')) {
    return '((a: unknown, b: unknown) => compareCodePoints(String(a), String(b)))';
  }
  if (u.kind === 'timestamp' && opts.wire === 'string') {
    return '((a: string, b: string) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0)';
  }
  if (u.kind === 'int' || u.kind === 'timestamp' || u.kind === 'duration' || (u.kind === 'refined' && u.base === 'int')) {
    return '((a: bigint | number, b: bigint | number) => a < b ? -1 : a > b ? 1 : 0)';
  }
  if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    return 'compareCodePoints';
  }
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    const members = wireEnumMembers(u, opts);
    return `((a: string, b: string) => ${JSON.stringify(members)}.indexOf(a) - ${JSON.stringify(members)}.indexOf(b))`;
  }
  return 'canonCompare';
}

/** Formats one record field for wire TS types. */
export function formatWireRecordField(fn: string, ft: SemType, wireCtx: CompileContext, opts: CodecOptions): string {
  const wk = resolveWireFieldName(fn, opts);
  const k = tsTypePropKey(wk);
  const uf = unwrapType(ft);
  if (uf.kind === 'option' && !needsBoxedOption(uf.elem)) {
    const fMode = resolveFieldOptionMode(fn, wk, opts);
    const optMark = fMode === 'undefined' || fMode === 'omit' || fMode === 'nullish' ? '?' : '';
    return `readonly ${k}${optMark}: ${wireTypeTS(uf.elem, wireCtx, opts)}${wireOptionSuffix(fMode)}`;
  }
  return `readonly ${k}: ${wireTypeTS(ft, wireCtx, opts)}`;
}
