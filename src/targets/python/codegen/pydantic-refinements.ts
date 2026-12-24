import { addDecimal, cmpDecimal, fitDecimal, formatDecimal, mulDecimal, negDecimal, parseDecimalLiteral, pow10, subDecimal, type CanonDecimal } from '../../../core/eval/decimal.ts';
import type { AppCodecMeta } from '../../../core/app-codec.ts';
import { codecForType } from '../../../core/app-codec.ts';
import type { Expr } from '../../../core/ast.ts';
import { resolveFieldOptionMode, resolveUnionVariantWireTag, resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../../core/config-codec.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import {
  asIntLiteral as asIntLit,
  extractSelfModK as selfModK,
  flipComparisonOp as flipOp,
  isLenOfSelf,
  isSelfExpr,
  unwrapParen,
} from '../../../core/refinement-atoms.ts';
import { unwrapType, type SemType, type StringFormat } from '../../../core/types.ts';
import { pyFieldIdent } from './context.ts';
import { compilePydanticV09ResidualCall, emitPydanticV09HelpersBlock } from './pydantic-v09.ts';

/** Exact regex patterns aligned with `src/core/string-formats.ts`. */
export const STRING_FORMAT_PATTERNS: Readonly<Record<Exclude<StringFormat, 'iana_timezone'>, string>> = {
  iso_date: '^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])$',
  uuid: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$',
  email: '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$',
  slug: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
};

export interface PydanticFieldConstraints {
  ge?: number;
  gt?: number;
  le?: number;
  lt?: number;
  multiple_of?: number;
  min_length?: number;
  max_length?: number;
  pattern?: string;
  readonly residuals: Expr[];
}

export const pyStr = (val: string): string => JSON.stringify(val);
export const pyRawRegex = (p: string): string => (!p.includes('"') ? `r"${p}"` : !p.includes("'") ? `r'${p}'` : pyStr(p));

/** Converts a type name to `SCREAMING_SNAKE_CASE`. */
export function toScreamingSnake(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
}

function callNameOf(e: Expr): { readonly name: string; readonly args: readonly Expr[] } | null {
  const u = unwrapParen(e);
  if (u.kind === 'builtin') return { name: u.name, args: u.args };
  if (u.kind === 'call') {
    const c = unwrapParen(u.callee);
    if (c.kind === 'ref' && c.name.segments.length === 1) return { name: c.name.segments[0]!.name, args: u.args };
  }
  return null;
}

function applyBound(t: { ge?: number; gt?: number; le?: number; lt?: number }, op: '<' | '<=' | '>' | '>=' | '==', k: number): void {
  if (op === '>=') {
    if (t.gt !== undefined && t.gt >= k) return;
    t.gt = undefined;
    t.ge = t.ge === undefined ? k : Math.max(t.ge, k);
  } else if (op === '>') {
    if (t.ge !== undefined && t.ge > k) return;
    t.ge = undefined;
    t.gt = t.gt === undefined ? k : Math.max(t.gt, k);
  } else if (op === '<=') {
    if (t.lt !== undefined && t.lt <= k) return;
    t.lt = undefined;
    t.le = t.le === undefined ? k : Math.min(t.le, k);
  } else if (op === '<') {
    if (t.le !== undefined && t.le < k) return;
    t.le = undefined;
    t.lt = t.lt === undefined ? k : Math.min(t.lt, k);
  } else {
    t.gt = undefined;
    t.lt = undefined;
    t.ge = t.ge === undefined ? k : Math.max(t.ge, k);
    t.le = t.le === undefined ? k : Math.min(t.le, k);
  }
}

/** Splits a `where` expression into structurally lowered Pydantic `Field(...)` constraints and residual AST predicates. */
export function extractPydanticWhereConstraints(whereExpr: Expr): PydanticFieldConstraints {
  const out: PydanticFieldConstraints = { residuals: [] };
  const walk = (expr: Expr): void => {
    const e = unwrapParen(expr);
    if (e.kind === 'binary' && e.op === 'and') {
      walk(e.left);
      walk(e.right);
      return;
    }
    if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
      const lInt = asIntLit(e.left);
      const rInt = asIntLit(e.right);
      if (e.op === '==') {
        const modK = rInt === 0 ? selfModK(e.left) : lInt === 0 ? selfModK(e.right) : null;
        if (modK !== null) {
          if (out.multiple_of === undefined) out.multiple_of = modK;
          else if (out.multiple_of !== modK) out.residuals.push(e);
          return;
        }
      }
      if (isSelfExpr(e.left) && rInt !== null) return applyBound(out, e.op, rInt);
      if (isSelfExpr(e.right) && lInt !== null) return applyBound(out, flipOp(e.op), lInt);
      const lenOp = isLenOfSelf(e.left) && rInt !== null ? { op: e.op, k: rInt } : isLenOfSelf(e.right) && lInt !== null ? { op: flipOp(e.op), k: lInt } : null;
      if (lenOp !== null) {
        if (lenOp.op === '>=') out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k));
        else if (lenOp.op === '>') out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k + 1));
        else if (lenOp.op === '<=') out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k));
        else if (lenOp.op === '<') out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k - 1));
        else {
          out.min_length = Math.max(out.min_length ?? 0, Math.max(0, lenOp.k));
          out.max_length = Math.min(out.max_length ?? Number.MAX_SAFE_INTEGER, Math.max(0, lenOp.k));
        }
        return;
      }
    }
    out.residuals.push(e);
  };
  walk(whereExpr);
  return out;
}

/** Formats non-empty `Field(...)` keyword arguments from extracted constraints. */
export function formatFieldConstraintArgs(c: Omit<PydanticFieldConstraints, 'residuals'>): string[] {
  const args: string[] = [];
  if (c.ge !== undefined && Number.isFinite(c.ge)) args.push(`ge=${c.ge}`);
  if (c.gt !== undefined && Number.isFinite(c.gt)) args.push(`gt=${c.gt}`);
  if (c.le !== undefined && Number.isFinite(c.le)) args.push(`le=${c.le}`);
  if (c.lt !== undefined && Number.isFinite(c.lt)) args.push(`lt=${c.lt}`);
  if (c.multiple_of !== undefined && Number.isFinite(c.multiple_of)) args.push(`multiple_of=${c.multiple_of}`);
  if (c.min_length !== undefined && Number.isFinite(c.min_length)) args.push(`min_length=${c.min_length}`);
  if (c.max_length !== undefined && Number.isFinite(c.max_length)) args.push(`max_length=${c.max_length}`);
  if (c.pattern !== undefined) args.push(`pattern=${pyRawRegex(c.pattern)}`);
  return args;
}

/** Compiles a residual `where` AST expression to native Python 3.12+ code, or `null` if unsupported. */
export function compilePydanticResidualExpr(
  expr: Expr,
  selfName: string,
  usedHelpers: Set<string>,
  enumWireMap?: ReadonlyMap<string, string>,
): string | null {
  const e = unwrapParen(expr);
  switch (e.kind) {
    case 'self':
      return selfName;
    case 'unit':
    case 'none':
      return 'None';
    case 'bool':
      return e.value ? 'True' : 'False';
    case 'int':
      return String(e.value);
    case 'decimal':
      usedHelpers.add('decimal_core');
      return `Decimal(${pyStr(e.raw)})`;
    case 'string':
      return pyStr(e.value);
    case 'ref': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const mapped = enumWireMap?.get(leaf);
      return mapped !== undefined ? pyStr(mapped) : pyFieldIdent(leaf);
    }
    case 'unary': {
      const opd = compilePydanticResidualExpr(e.operand, selfName, usedHelpers, enumWireMap);
      return opd === null ? null : e.op === '-' ? `(-(${opd}))` : `(not (${opd}))`;
    }
    case 'binary': {
      const l = compilePydanticResidualExpr(e.left, selfName, usedHelpers, enumWireMap);
      const r = compilePydanticResidualExpr(e.right, selfName, usedHelpers, enumWireMap);
      if (l === null || r === null) return null;
      if (e.op === 'and' || e.op === 'or') return `((${l}) ${e.op} (${r}))`;
      if (e.op === 'implies') return `((not (${l})) or (${r}))`;
      if (e.op === 'div') {
        usedHelpers.add('canon_div');
        return `_canon_div(${l}, ${r})`;
      }
      if (e.op === 'mod') {
        usedHelpers.add('canon_mod');
        return `_canon_mod(${l}, ${r})`;
      }
      if (e.op === 'in' || e.op === 'not in') return `((${l}) ${e.op} (${r}))`;
      return `((${l}) ${e.op} (${r}))`;
    }
    case 'field': {
      const target = compilePydanticResidualExpr(e.target, selfName, usedHelpers, enumWireMap);
      return target !== null ? `${target}.${pyFieldIdent(e.field.name)}` : null;
    }
    case 'if': {
      const c = compilePydanticResidualExpr(e.cond, selfName, usedHelpers, enumWireMap);
      const t = compilePydanticResidualExpr(e.thenExpr, selfName, usedHelpers, enumWireMap);
      const el = compilePydanticResidualExpr(e.elseExpr, selfName, usedHelpers, enumWireMap);
      return c !== null && t !== null && el !== null ? `((${t}) if (${c}) else (${el}))` : null;
    }
    case 'call':
    case 'builtin': {
      const c = callNameOf(e);
      if (c === null) return null;
      const args: string[] = [];
      for (const a of c.args) {
        const ca = compilePydanticResidualExpr(a, selfName, usedHelpers, enumWireMap);
        if (ca === null) return null;
        args.push(ca);
      }
      if ((c.name === 'len' || c.name === 'size' || c.name === 'count') && args.length === 1) return `len(${args[0]})`;
      if (c.name === 'is_empty' && args.length === 1) return `(len(${args[0]}) == 0)`;
      if (c.name === 'contains' && args.length === 2) return `(${args[1]} in ${args[0]})`;
      if (c.name === 'starts_with' && args.length === 2) return `(${args[0]}).startswith(${args[1]})`;
      if (c.name === 'ends_with' && args.length === 2) return `(${args[0]}).endswith(${args[1]})`;
      if (c.name === 'trim' && args.length === 1) return `(${args[0]}).strip()`;
      if ((c.name === 'min' || c.name === 'max') && args.length === 2) return `${c.name}(${args[0]}, ${args[1]})`;
      if (c.name === 'lower_ascii' && args.length === 1) return `"".join(chr(ord(_c) + 32) if 65 <= ord(_c) <= 90 else _c for _c in (${args[0]}))`;
      if (c.name === 'upper_ascii' && args.length === 1) return `"".join(chr(ord(_c) - 32) if 97 <= ord(_c) <= 122 else _c for _c in (${args[0]}))`;
      return compilePydanticV09ResidualCall(c.name, args, usedHelpers);
    }
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit': {
      const items: string[] = [];
      for (const el of e.elements) {
        const c = compilePydanticResidualExpr(el, selfName, usedHelpers, enumWireMap);
        if (c === null) return null;
        items.push(c);
      }
      if (e.kind === 'list_lit') return `[${items.join(', ')}]`;
      if (e.kind === 'set_lit') return `frozenset({${items.join(', ')}})`;
      return items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`;
    }
    default:
      return null;
  }
}

/** Evaluated scalar constant for closed default expressions in Python codegen. */
export type PyClosedConstVal =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'int'; readonly value: bigint }
  | { readonly kind: 'decimal'; readonly val: CanonDecimal }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'unit' }
  | { readonly kind: 'none' };

function asPyConstDecimal(v: PyClosedConstVal): CanonDecimal | null {
  if (v.kind === 'decimal') return v.val;
  if (v.kind === 'int') return { kind: 'decimal', mantissa: v.value, scale: 0 };
  return null;
}

/** Evaluates a closed scalar constant Canon expression (literals, unary, binary, if) using exact BigInt/Decimal arithmetic. */
export function evalPyClosedConstScalar(expr: Expr): PyClosedConstVal | null {
  const e = unwrapParen(expr);
  switch (e.kind) {
    case 'bool': return { kind: 'bool', value: e.value };
    case 'int': return { kind: 'int', value: BigInt(e.value) };
    case 'decimal': return { kind: 'decimal', val: parseDecimalLiteral(e.raw) };
    case 'string': return { kind: 'string', value: e.value };
    case 'unit': return { kind: 'unit' };
    case 'none': return { kind: 'none' };
    case 'unary': {
      const ov = evalPyClosedConstScalar(e.operand);
      if (ov === null) return null;
      if (e.op === '-' && ov.kind === 'int') return { kind: 'int', value: -ov.value };
      if (e.op === '-' && ov.kind === 'decimal') return { kind: 'decimal', val: negDecimal(ov.val) };
      if (e.op === 'not' && ov.kind === 'bool') return { kind: 'bool', value: !ov.value };
      throw new Error(`Unsupported unary default operator "${e.op}" on ${ov.kind}`);
    }
    case 'binary': {
      const lv = evalPyClosedConstScalar(e.left);
      if (lv === null) return null;
      if (e.op === 'and' && lv.kind === 'bool') return !lv.value ? lv : (r => (r?.kind === 'bool' ? r : null))(evalPyClosedConstScalar(e.right));
      if (e.op === 'or' && lv.kind === 'bool') return lv.value ? lv : (r => (r?.kind === 'bool' ? r : null))(evalPyClosedConstScalar(e.right));
      if (e.op === 'implies' && lv.kind === 'bool') return !lv.value ? { kind: 'bool', value: true } : (r => (r?.kind === 'bool' ? r : null))(evalPyClosedConstScalar(e.right));
      const rv = evalPyClosedConstScalar(e.right);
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
      const ld = asPyConstDecimal(lv); const rd = asPyConstDecimal(rv);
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
      const cv = evalPyClosedConstScalar(e.cond);
      if (cv === null || cv.kind !== 'bool') throw new Error('Default if-expression condition must evaluate to Bool');
      return evalPyClosedConstScalar(cv.value ? e.thenExpr : e.elseExpr);
    }
    default:
      return null;
  }
}

/** Formats a constant `CanonDecimal` aligned to target `Decimal(P, S)` as a Python wire literal. */
export function formatPyConstDecimalForField(val: CanonDecimal, u: SemType, opts: CodecOptions): string {
  const fitted = u.kind === 'decimal' ? fitDecimal(val, u.precision, u.scale) : { ok: true as const, value: val };
  if (!fitted.ok) throw new Error(fitted.error);
  const txt = formatDecimal(fitted.value);
  return opts.decimal === 'number' ? String(Number(txt)) : pyStr(txt);
}

/** Compiles a Canon default value AST expression into Pydantic `Field(...)` keyword arguments. */
export function compilePydanticDefaultFieldArg(expr: Expr, t: SemType, opts: CodecOptions, meta: AppCodecMeta): string {
  const { code, mutable, needsValidate } = compileDefaultVal(expr, t, opts, meta);
  const base = mutable ? `default_factory=lambda: ${code}` : `default=${code}`;
  return needsValidate ? `${base}, validate_default=True` : base;
}

function compileDefaultVal(
  expr: Expr,
  t: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
): { code: string; mutable: boolean; needsValidate?: boolean } {
  const e = unwrapParen(expr);
  const u = unwrapType(t);
  if (e.kind === 'if') {
    const cv = evalPyClosedConstScalar(e.cond);
    if (cv === null || cv.kind !== 'bool') throw new Error('Default if-expression condition must evaluate to Bool');
    return compileDefaultVal(cv.value ? e.thenExpr : e.elseExpr, t, opts, meta);
  }
  const scalar = evalPyClosedConstScalar(e);
  if (scalar !== null) {
    switch (scalar.kind) {
      case 'unit': return { code: 'None', mutable: false };
      case 'none':
        return u.kind === 'option' && needsBoxedOption(u.elem)
          ? { code: '{"tag": "none"}', mutable: true, needsValidate: true }
          : { code: 'None', mutable: false };
      case 'bool': return { code: scalar.value ? 'True' : 'False', mutable: false };
      case 'int':
        if (u.kind === 'decimal') {
          const code = formatPyConstDecimalForField({ kind: 'decimal', mantissa: scalar.value * pow10(u.scale), scale: u.scale }, u, opts);
          return { code, mutable: false, needsValidate: true };
        }
        return { code: String(scalar.value), mutable: false };
      case 'decimal':
        return { code: formatPyConstDecimalForField(scalar.val, u, opts), mutable: false, needsValidate: true };
      case 'string': return { code: pyStr(scalar.value), mutable: false };
    }
  }
  switch (e.kind) {
    case 'ref': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      if (leaf === 'none' && e.name.segments.length === 1) {
        return u.kind === 'option' && needsBoxedOption(u.elem)
          ? { code: '{"tag": "none"}', mutable: true, needsValidate: true }
          : { code: 'None', mutable: false };
      }
      const target = u.kind === 'option' ? unwrapType(u.elem) : u;
      if (target.kind === 'enum' || target.kind === 'subset' || target.kind === 'lattice') {
        return { code: pyStr(resolveWireMemberName(leaf, codecForType(target, meta, opts))), mutable: false };
      }
      if (target.kind === 'union') {
        const uOpts = codecForType(target, meta, opts);
        const vCfg = uOpts.variants?.[leaf];
        const hasNamed = (target.namedVariants?.size ?? 0) > 0;
        const tag = vCfg?.tag ?? resolveUnionVariantWireTag(leaf, uOpts);
        const tagLit = typeof tag === 'boolean' ? (tag ? 'True' : 'False') : pyStr(tag);
        if (uOpts.union_style === 'untagged_exclusive') return { code: tagLit, mutable: false };
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uOpts.tag_field ?? (hasNamed ? 'tag' : 'kind');
        return { code: `{${pyStr(tagField)}: ${tagLit}}`, mutable: true, needsValidate: true };
      }
      return { code: pyStr(leaf), mutable: false };
    }
    case 'call':
    case 'builtin': {
      const c = callNameOf(e);
      if (c?.name === 'some' && c.args.length === 1 && u.kind === 'option') {
        const inner = compileDefaultVal(c.args[0]!, u.elem, codecForType(u.elem, meta, opts), meta);
        return needsBoxedOption(u.elem)
          ? { code: `{"tag": "some", "value": ${inner.code}}`, mutable: true, needsValidate: true }
          : inner;
      }
      if (c?.name === 'none' && c.args.length === 0) {
        return u.kind === 'option' && needsBoxedOption(u.elem)
          ? { code: '{"tag": "none"}', mutable: true, needsValidate: true }
          : { code: 'None', mutable: false };
      }
      throw new Error(`Unsupported default call expression "${c?.name ?? e.kind}"`);
    }
    case 'list_lit': {
      const et = u.kind === 'list' ? u.elem : ({ kind: 'never' } as const);
      const eo = codecForType(et, meta, opts);
      return { code: `[${e.elements.map(el => compileDefaultVal(el, et, eo, meta).code).join(', ')}]`, mutable: true };
    }
    case 'set_lit': {
      const et = u.kind === 'set' ? u.elem : ({ kind: 'never' } as const);
      const eo = codecForType(et, meta, opts);
      return { code: `frozenset({${e.elements.map(el => compileDefaultVal(el, et, eo, meta).code).join(', ')}})`, mutable: false };
    }
    case 'tuple_lit': {
      const items = e.elements.map((el, i) => {
        const et = u.kind === 'tuple' && i < u.elems.length ? u.elems[i]! : ({ kind: 'never' } as const);
        return compileDefaultVal(el, et, codecForType(et, meta, opts), meta).code;
      });
      return { code: items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`, mutable: false };
    }
    case 'record_lit': {
      const rFallback = u.kind === 'record' && u.area !== undefined ? (meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const ro = codecForType(u, meta, rFallback);
      const pairs = e.fields.map(f => {
        const ft = u.kind === 'record' ? (u.fields.get(f.name.name) ?? ({ kind: 'never' } as const)) : ({ kind: 'never' } as const);
        return `${pyStr(resolveWireFieldName(f.name.name, ro))}: ${compileDefaultVal(f.value, ft, codecForType(ft, meta, ro), meta).code}`;
      });
      return { code: `{${pairs.join(', ')}}`, mutable: true, needsValidate: u.kind === 'record' && u.name !== undefined };
    }
    case 'named_variant_lit': {
      const leaf = e.name.segments[e.name.segments.length - 1]?.name ?? '';
      const uFallback = u.kind === 'union' ? (meta.byAreaName?.get(u.area) ?? meta.areaCodec) : opts;
      const uo = codecForType(u, meta, uFallback);
      const nfList = u.kind === 'union' ? u.namedVariants?.get(leaf) : undefined;
      const initMap = new Map(e.fields.map(f => [f.name.name, f.value] as const));
      const pairs: string[] = [];
      if (uo.union_style !== 'untagged_exclusive') {
        const vCfg = uo.variants?.[leaf];
        const tagField = (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? uo.tag_field ?? 'tag';
        const tagVal = vCfg?.tag ?? resolveUnionVariantWireTag(leaf, uo);
        const lit = typeof tagVal === 'boolean' ? (tagVal ? 'True' : 'False') : pyStr(tagVal);
        pairs.push(`${pyStr(tagField)}: ${lit}`);
      }
      if (nfList !== undefined) {
        for (const nf of nfList) {
          const valExpr = initMap.get(nf.name) ?? nf.defaultValue;
          if (valExpr === undefined) continue;
          const wk = resolveWireFieldName(nf.name, uo);
          const fOpts = codecForType(nf.type, meta, uo);
          const dv = compileDefaultVal(valExpr, nf.type, fOpts, meta);
          const uf = unwrapType(nf.type);
          const fMode = resolveFieldOptionMode(nf.name, wk, uo);
          if (uf.kind === 'option' && !needsBoxedOption(uf.elem) && (fMode === 'omit' || fMode === 'undefined') && dv.code === 'None') continue;
          pairs.push(`${pyStr(wk)}: ${dv.code}`);
        }
      } else {
        for (const f of e.fields) {
          pairs.push(`${pyStr(resolveWireFieldName(f.name.name, uo))}: ${compileDefaultVal(f.value, { kind: 'never' }, uo, meta).code}`);
        }
      }
      return { code: `{${pairs.join(', ')}}`, mutable: true, needsValidate: true };
    }
    default:
      throw new Error(`Unsupported closed default expression kind "${e.kind}"`);
  }
}

/** Emits only the private runtime helpers referenced by generated Pydantic v2 schemas. */
export function emitPydanticHelpersBlock(lines: string[], usedHelpers: ReadonlySet<string>): void {
  if (usedHelpers.has('canon_div')) {
    lines.push('def _canon_div(a: int, b: int) -> int:', '    if b == 0: raise ZeroDivisionError("Integer division by zero")', '    q = abs(a) // abs(b)', '    return -q if (a < 0) ^ (b < 0) else q', '');
  }
  if (usedHelpers.has('canon_mod')) {
    lines.push('def _canon_mod(a: int, b: int) -> int:', '    if b == 0: raise ZeroDivisionError("Integer modulo by zero")', '    q = abs(a) // abs(b)', '    return a - (-q if (a < 0) ^ (b < 0) else q) * b', '');
  }
  if (usedHelpers.has('unique_items')) {
    lines.push(
      'def _check_unique_items(v: Any) -> Any:',
      '    if isinstance(v, (list, tuple)):',
      '        seen: list[Any] = []',
      '        for _item in v:',
      '            if any(type(_s) is type(_item) and _s == _item for _s in seen): raise ValueError("Set contains duplicate items")',
      '            seen.append(_item)',
      '        return frozenset(v)',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('unique_list_items')) {
    lines.push(
      'def _check_unique_list_items(v: Any) -> Any:',
      '    if isinstance(v, (list, tuple)):',
      '        seen: list[Any] = []',
      '        for _item in v:',
      '            if any(type(_s) is type(_item) and _s == _item for _s in seen): raise ValueError("Set contains duplicate items")',
      '            seen.append(_item)',
      '        return list(v)',
      '    return v',
      '',
    );
  }
  if (usedHelpers.has('list_to_tuple')) {
    lines.push('def _coerce_list_to_tuple(v: Any) -> Any: return tuple(v) if isinstance(v, list) else v', '');
  }
  if (usedHelpers.has('uuid_str')) {
    lines.push('def _coerce_uuid_str(v: Any) -> Any: return UUID(v) if isinstance(v, str) else v', '');
  }
  if (usedHelpers.has('boxed_option')) {
    lines.push(
      '_CanonBoxT = TypeVar("_CanonBoxT")',
      'class _CanonBoxNone(BaseModel):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    tag: Literal["none"]',
      'class _CanonBoxSome(BaseModel, Generic[_CanonBoxT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    tag: Literal["some"]',
      '    value: _CanonBoxT',
      '',
    );
  }
  if (usedHelpers.has('canon_result')) {
    lines.push(
      '_CanonOkT = TypeVar("_CanonOkT")',
      '_CanonErrT = TypeVar("_CanonErrT")',
      'class _CanonResultOk(BaseModel, Generic[_CanonOkT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    ok: Literal[True]',
      '    value: _CanonOkT',
      'class _CanonResultErr(BaseModel, Generic[_CanonErrT]):',
      '    model_config = ConfigDict(frozen=True, extra="forbid")',
      '    ok: Literal[False]',
      '    value: _CanonErrT',
      '',
    );
  }
  if (usedHelpers.has('iana_timezone')) {
    lines.push('def _check_iana_timezone(v: str) -> str:', '    try: _ZoneInfo(v)', '    except Exception as _e: raise ValueError(f"Invalid IANA timezone: {v!r}") from _e', '    return v', '');
  }
  if (usedHelpers.has('iso_date')) {
    lines.push('def _check_iso_date(v: str) -> str:', '    try: _date.fromisoformat(v)', '    except Exception as _e: raise ValueError(f"Invalid ISO date: {v!r}") from _e', '    return v', '');
  }
  if (usedHelpers.has('depth_check')) {
    lines.push(
      'def _measure_depth(v: Any, target_cls: type[Any] | tuple[type[Any], ...]) -> int:',
      '    if isinstance(v, target_cls): return 1 + max((_measure_depth(getattr(v, _fn), target_cls) for _fn in type(v).model_fields), default=0)',
      '    if isinstance(v, BaseModel): return max((_measure_depth(getattr(v, _fn), target_cls) for _fn in type(v).model_fields), default=0)',
      '    if isinstance(v, (list, tuple, set, frozenset)): return max((_measure_depth(_el, target_cls) for _el in v), default=0)',
      '    if isinstance(v, dict): return max((_measure_depth(_val, target_cls) for _val in v.values()), default=0)',
      '    return 0',
      '',
    );
  }
  emitPydanticV09HelpersBlock(lines, usedHelpers);
}
