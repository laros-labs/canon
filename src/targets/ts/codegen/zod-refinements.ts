import type { Expr } from '../../../core/ast-expr.ts';
import type { AppCodecMeta } from '../../../core/app-codec.ts';
import { codecForType } from '../../../core/app-codec.ts';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../../core/config-codec.ts';
import {
  asIntLiteral as asIntConst,
  extractSelfModK as isSelfModK,
  flipComparisonOp as flipCmpOp,
  isLenOfSelf as _isLenOfSelfCore,
  isSelfExpr as isSelf,
  unwrapParen,
} from '../../../core/refinement-atoms.ts';
import { isValidEcma262Pattern } from '../../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { zodRefinementLowerMode, zodStringPatternAction } from '../canon_typescript.rules.canon.ts';
import type { RefinementLowerMode, ZodPatternAction } from '../canon_typescript.types.canon.ts';
import { tsPropAccess } from './app-rewrite.ts';

export interface ZodRefinementResult {
  readonly chains: readonly string[];
  readonly omittedCount: number;
  readonly usesIanaTz: boolean;
  readonly usesDecimalCmpStr?: boolean;
}

const SLUG_RX = '/^[a-z0-9]+(?:-[a-z0-9]+)*$/';
const DIGITS_RX = '/^[0-9]*$/';
const HEX_RX = '/^[0-9a-fA-F]*$/';
const ASCII_RX = '/^[\\x20-\\x7e]*$/';

const isLenOfSelf = (e: Expr): boolean => _isLenOfSelfCore(e, ['len', 'size']);

function formatIntLit(n: number, isBigInt: boolean): string {
  return isBigInt ? `${n}n` : `${n}`;
}

function isBigIntBase(baseType: SemType, opts: CodecOptions): boolean {
  const u = unwrapType(baseType);
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) return opts.int === 'bigint';
  if (u.kind === 'duration') return (opts.duration_int ?? opts.int) === 'bigint';
  if (u.kind === 'timestamp') return opts.wire !== 'string' && opts.wire !== 'bytes' && (opts.timestamp_int ?? opts.int) === 'bigint';
  return false;
}

function isIntLikeBase(baseType: SemType): boolean {
  const u = unwrapType(baseType);
  return u.kind === 'int' || (u.kind === 'refined' && u.base === 'int') || u.kind === 'duration' || u.kind === 'timestamp';
}

function isSeqLikeBase(baseType: SemType): boolean {
  const u = unwrapType(baseType);
  return u.kind === 'string' || (u.kind === 'refined' && u.base === 'string') || u.kind === 'list' || u.kind === 'set';
}

function applyLowerMode(isStructural: boolean): RefinementLowerMode {
  return zodRefinementLowerMode(isStructural);
}

function tryLowerStructuralConjunct(expr: Expr, baseType: SemType, opts: CodecOptions): string | null {
  const u = unwrapParen(expr);
  if (u.kind !== 'binary') return null;
  if (u.op !== '<' && u.op !== '<=' && u.op !== '>' && u.op !== '>=' && u.op !== '==') return null;

  const intLike =
    isIntLikeBase(baseType) && !(unwrapType(baseType).kind === 'timestamp' && (opts.wire === 'string' || opts.wire === 'bytes'));
  const big = isBigIntBase(baseType, opts);

  if (intLike && u.op === '==') {
    const kLeft = isSelfModK(u.left);
    if (kLeft !== null && asIntConst(u.right) === 0) {
      return `.multipleOf(${formatIntLit(kLeft, big)})`;
    }
    const kRight = isSelfModK(u.right);
    if (kRight !== null && asIntConst(u.left) === 0) {
      return `.multipleOf(${formatIntLit(kRight, big)})`;
    }
  }

  let target: 'self' | 'len' | null = null;
  let op: '<' | '<=' | '>' | '>=' | '==' = u.op;
  let k: number | null = null;

  if (isSelf(u.left)) {
    target = 'self';
    k = asIntConst(u.right);
  } else if (isSelf(u.right)) {
    target = 'self';
    op = flipCmpOp(u.op);
    k = asIntConst(u.left);
  } else if (isLenOfSelf(u.left)) {
    target = 'len';
    k = asIntConst(u.right);
  } else if (isLenOfSelf(u.right)) {
    target = 'len';
    op = flipCmpOp(u.op);
    k = asIntConst(u.left);
  }

  if (target === null || k === null) return null;

  if (target === 'self' && intLike) {
    const lit = formatIntLit(k, big);
    if (op === '>=') return `.min(${lit})`;
    if (op === '>') return `.gt(${lit})`;
    if (op === '<=') return `.max(${lit})`;
    if (op === '<') return `.lt(${lit})`;
    return `.min(${lit}).max(${lit})`;
  }

  if (target === 'len' && isSeqLikeBase(baseType)) {
    if (op === '>=') return `.min(${k})`;
    if (op === '>') return `.min(${k + 1})`;
    if (op === '<=') return `.max(${k})`;
    if (op === '<') return `.max(${k - 1})`;
    return `.length(${k})`;
  }

  return null;
}

export function splitLogicalChain(expr: Expr, op: 'and' | 'or', out: Expr[] = []): Expr[] {
  const u = unwrapParen(expr);
  if (u.kind === 'binary' && u.op === op) {
    splitLogicalChain(u.left, op, out);
    splitLogicalChain(u.right, op, out);
    return out;
  }
  out.push(u);
  return out;
}

export function splitAndConjuncts(expr: Expr, out: Expr[] = []): Expr[] {
  return splitLogicalChain(expr, 'and', out);
}

function isDecimalExpr(e: Expr, baseType: SemType): boolean {
  const u = unwrapParen(e);
  if (u.kind === 'decimal') return true;
  if (u.kind === 'unary' && u.op === '-') return isDecimalExpr(u.operand, baseType);
  if (u.kind === 'self') return unwrapType(baseType).kind === 'decimal';
  if (u.kind === 'field') {
    const bt = unwrapType(baseType);
    if (bt.kind === 'record') {
      const ft = bt.fields.get(u.field.name);
      return ft !== undefined && unwrapType(ft).kind === 'decimal';
    }
  }
  return false;
}

function inferResidualExprType(e: Expr, baseType: SemType): SemType | undefined {
  const u = unwrapParen(e);
  if (u.kind === 'self') return baseType;
  if (u.kind === 'field') {
    const tgt = inferResidualExprType(u.target, baseType);
    const tu = tgt !== undefined ? unwrapType(tgt) : undefined;
    if (tu?.kind === 'record') return tu.fields.get(u.field.name);
  }
  if (u.kind === 'tuple_proj') {
    const tgt = inferResidualExprType(u.target, baseType);
    const tu = tgt !== undefined ? unwrapType(tgt) : undefined;
    if (tu?.kind === 'tuple') return tu.elems[u.index];
  }
  return undefined;
}

function findNumericEnumMemberValue(seg: string, meta: AppCodecMeta): number | undefined {
  const areas = meta.program !== undefined ? [...meta.program.areas.values()] : meta.area !== undefined ? [meta.area] : [];
  for (const a of areas) {
    for (const entry of a.types.values()) {
      const tu = unwrapType(entry.semType);
      if ((tu.kind === 'enum' || tu.kind === 'subset') && tu.intValues !== undefined && tu.intValues.has(seg)) {
        return tu.intValues.get(seg);
      }
    }
  }
  return undefined;
}

function compileResidualExpr(
  expr: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  selfExpr: string,
  enumMemberMap?: ReadonlyMap<string, string>,
  flags?: { usesDecimalCmpStr: boolean },
  hintType?: SemType,
): string | null {
  const u = unwrapParen(expr);
  const big = isBigIntBase(baseType, opts);
  const decStr = (opts.decimal ?? 'string') !== 'number';
  const rec = (e: Expr, ht?: SemType) => compileResidualExpr(e, baseType, opts, meta, selfExpr, enumMemberMap, flags, ht);

  switch (u.kind) {
    case 'self':
      return selfExpr;
    case 'bool':
      return u.value ? 'true' : 'false';
    case 'int':
      return big ? `${u.value}n` : u.value;
    case 'decimal':
      return decStr ? JSON.stringify(u.raw) : u.raw;
    case 'string':
      return JSON.stringify(u.value);
    case 'none':
      return 'null';
    case 'unit':
      return 'undefined';
    case 'ref': {
      const seg = u.name.segments[u.name.segments.length - 1]?.name ?? '';
      const rawTarget = hintType !== undefined ? unwrapType(hintType) : unwrapType(baseType);
      const bt = rawTarget.kind === 'option' ? unwrapType(rawTarget.elem) : rawTarget;
      if (bt.kind === 'enum' || bt.kind === 'lattice' || bt.kind === 'subset') {
        if (bt.intValues !== undefined && bt.intValues.has(seg)) {
          return String(bt.intValues.get(seg)!);
        }
        const ownerBase = meta.byAreaName?.get(bt.area) ?? meta.areaCodec;
        return JSON.stringify(resolveWireMemberName(seg, codecForType(bt, meta, ownerBase)));
      }
      const numVal = findNumericEnumMemberValue(seg, meta);
      if (numVal !== undefined) return String(numVal);
      if (enumMemberMap?.has(seg)) return JSON.stringify(enumMemberMap.get(seg)!);
      return JSON.stringify(seg);
    }
    case 'field': {
      const tgt = rec(u.target);
      if (tgt === null) return null;
      const tU = unwrapType(inferResidualExprType(u.target, baseType) ?? baseType);
      if (tU.kind === 'record' && tU.restField !== undefined && u.field.name === tU.restField.name) {
        const rOpts = codecForType(tU, meta, meta.byAreaName?.get(tU.area ?? '') ?? meta.areaCodec);
        const fixedWireKeys = [...tU.fields.keys()].filter(fn => fn !== tU.restField!.name).map(fn => resolveWireFieldName(fn, rOpts));
        return `Object.entries(${tgt} as Record<string, unknown>).filter(([_k]) => !${JSON.stringify(fixedWireKeys)}.includes(_k))`;
      }
      const fOpts = tU.kind === 'record' ? codecForType(tU, meta, meta.byAreaName?.get(tU.area ?? '') ?? meta.areaCodec) : opts;
      const wk = resolveWireFieldName(u.field.name, fOpts);
      return tsPropAccess(tgt, wk);
    }
    case 'tuple_proj': {
      const tgt = rec(u.target);
      return tgt !== null ? `${tgt}[${u.index}]` : null;
    }
    case 'unary': {
      const inner = unwrapParen(u.operand);
      if (u.op === '-' && inner.kind === 'decimal') {
        return decStr ? JSON.stringify(`-${inner.raw}`) : `-${inner.raw}`;
      }
      const op = rec(u.operand);
      if (op === null) return null;
      if (u.op === 'not') return `!(${op})`;
      return `(-(${op}))`;
    }
    case 'binary': {
      const lt = inferResidualExprType(u.left, baseType);
      const rt = inferResidualExprType(u.right, baseType);
      const l = rec(u.left, rt);
      const r = rec(u.right, u.op === 'in' || u.op === 'not in' ? lt : lt);
      if (l === null || r === null) return null;
      switch (u.op) {
        case 'and':
          return `(${l} && ${r})`;
        case 'or':
          return `(${l} || ${r})`;
        case 'implies':
          return `(!(${l}) || (${r}))`;
        case '==':
        case '!=':
        case '<':
        case '<=':
        case '>':
        case '>=': {
          if ((u.op === '==' || u.op === '!=') && (opts.option === 'omit' || opts.option === 'undefined' || opts.option === 'nullish')) {
            const lNone = unwrapParen(u.left).kind === 'none';
            const rNone = unwrapParen(u.right).kind === 'none';
            if (lNone !== rNone) {
              const other = lNone ? r : l;
              return u.op === '==' ? `(${other} === null || ${other} === undefined)` : `(${other} !== null && ${other} !== undefined)`;
            }
          }
          if (decStr && (isDecimalExpr(u.left, baseType) || isDecimalExpr(u.right, baseType))) {
            if (flags !== undefined) flags.usesDecimalCmpStr = true;
            const jsOp = u.op === '==' ? '===' : u.op === '!=' ? '!==' : u.op;
            return `(_canonCmpDecStr(${l}, ${r}) ${jsOp} 0)`;
          }
          const jsOp = u.op === '==' ? '===' : u.op === '!=' ? '!==' : u.op;
          return `(${l} ${jsOp} ${r})`;
        }
        case '+':
        case '-':
        case '*':
          if (decStr && (isDecimalExpr(u.left, baseType) || isDecimalExpr(u.right, baseType))) {
            return null;
          }
          return `(${l} ${u.op} ${r})`;
        case 'mod':
          return `(${l} % ${r})`;
        case 'div':
          return big ? `(${l} / ${r})` : `Math.trunc(${l} / ${r})`;
        case 'in':
          return `(${r}).includes(${l})`;
        case 'not in':
          return `!(${r}).includes(${l})`;
        default:
          return null;
      }
    }
    case 'if': {
      const c = rec(u.cond);
      const th = rec(u.thenExpr);
      const el = rec(u.elseExpr);
      return c !== null && th !== null && el !== null ? `(${c} ? ${th} : ${el})` : null;
    }
    case 'builtin':
    case 'call': {
      const name =
        u.kind === 'builtin'
          ? u.name
          : u.callee.kind === 'ref' && u.callee.name.segments.length === 1
            ? u.callee.name.segments[0]!.name
            : '';
      const a0 = u.args[0] !== undefined ? rec(u.args[0], name === 'some' ? hintType : undefined) : null;
      const a1 = u.args[1] !== undefined ? rec(u.args[1]) : null;
      if (a0 === null) return null;
      if (name === 'some' && u.args.length === 1) return a0;
      if (name === 'len' || name === 'size') return `${a0}.length`;
      if (name === 'is_empty') return `(${a0}.length === 0)`;
      if (name === 'trim') return `${a0}.trim()`;
      if (name === 'lower_ascii') return `${a0}.toLowerCase()`;
      if (name === 'upper_ascii') return `${a0}.toUpperCase()`;
      if (name === 'int_to_str') return `String(${a0})`;
      if (a1 === null) return null;
      if (name === 'starts_with') return `${a0}.startsWith(${a1})`;
      if (name === 'ends_with') return `${a0}.endsWith(${a1})`;
      if (name === 'contains') return `${a0}.includes(${a1})`;
      if (name === 'concat_str') return `(${a0} + ${a1})`;
      if (name === 'join_str') return `${a0}.join(${a1})`;
      if (name === 'slice_str') {
        const a2 = u.args[2] !== undefined ? rec(u.args[2]) : null;
        if (a2 === null) return null;
        const toBi = (v: string) => (big ? v : `BigInt(Math.trunc(${v}))`);
        return `((_s, _st, _en) => { const _c = Array.from(_s); const _n = BigInt(_c.length); const _sb = ${toBi('_st')}; const _eb = ${toBi('_en')}; const _lo = _sb < 0n ? 0n : _sb > _n ? _n : _sb; const _hi = _eb < _lo ? _lo : _eb > _n ? _n : _eb; return _c.slice(Number(_lo), Number(_hi)).join(''); })(${a0}, ${a1}, ${a2})`;
      }
      if (name === 'index_of_str') {
        const a2 = u.args[2] !== undefined ? rec(u.args[2]) : big ? '0n' : '0';
        if (a2 === null) return null;
        const toBi = (v: string) => (big ? v : `BigInt(Math.trunc(${v}))`);
        const ret = (v: string) => (big ? v : `Number(${v})`);
        return `((_s, _sub, _f) => { const _c = Array.from(_s); const _n = BigInt(_c.length); const _fb = ${toBi('_f')}; const _st = _fb < 0n ? 0n : _fb; if (_st > _n) return null; if (_sub.length === 0) return ${ret('_st')}; const _sc = Array.from(_sub); const _m = _sc.length; const _lim = _c.length - _m; for (let _i = Number(_st); _i <= _lim; _i++) { let _ok = true; for (let _j = 0; _j < _m; _j++) { if (_c[_i + _j] !== _sc[_j]) { _ok = false; break; } } if (_ok) return ${big ? 'BigInt(_i)' : '_i'}; } return null; })(${a0}, ${a1}, ${a2})`;
      }
      if (name === 'min') return big ? `(${a0} < ${a1} ? ${a0} : ${a1})` : `Math.min(${a0}, ${a1})`;
      if (name === 'max') return big ? `(${a0} > ${a1} ? ${a0} : ${a1})` : `Math.max(${a0}, ${a1})`;
      return null;
    }
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit': {
      const items = u.elements.map(el => rec(el, hintType));
      return items.every((x): x is string => x !== null) ? `[${items.join(', ')}]` : null;
    }
    default:
      return null;
  }
}

/** Returns `z.literal(...)` when `where` is a standalone scalar/enum equality (`self == lit` or `lit == self`). */
export function tryExtractScalarLiteralZod(
  where: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  enumMemberMap?: ReadonlyMap<string, string>,
): string | null {
  const u = unwrapParen(where);
  if (u.kind !== 'binary' || u.op !== '==') return null;
  const litExpr = isSelf(u.left) ? unwrapParen(u.right) : isSelf(u.right) ? unwrapParen(u.left) : null;
  if (litExpr === null) return null;
  const bt = unwrapType(baseType);
  if (litExpr.kind === 'string' && (bt.kind === 'string' || (bt.kind === 'refined' && bt.base === 'string'))) {
    return `z.literal(${JSON.stringify(litExpr.value)})`;
  }
  if (litExpr.kind === 'bool' && bt.kind === 'bool') {
    return `z.literal(${litExpr.value ? 'true' : 'false'})`;
  }
  if (litExpr.kind === 'int' && isIntLikeBase(baseType)) {
    return `z.literal(${formatIntLit(Number(litExpr.value), isBigIntBase(baseType, opts))})`;
  }
  if (litExpr.kind === 'ref' && (bt.kind === 'enum' || bt.kind === 'lattice' || bt.kind === 'subset')) {
    const seg = litExpr.name.segments[litExpr.name.segments.length - 1]?.name ?? '';
    if (bt.intValues !== undefined && bt.intValues.has(seg)) {
      return `z.literal(${bt.intValues.get(seg)!})`;
    }
    const ownerBase = meta.byAreaName?.get(bt.area) ?? meta.areaCodec;
    const wire = enumMemberMap?.get(seg) ?? resolveWireMemberName(seg, codecForType(bt, meta, ownerBase));
    return `z.literal(${JSON.stringify(wire)})`;
  }
  return null;
}

/** Lowers a Canon `where` predicate on a `refined_alias` into Zod 4 structural chains and `.check(...)` callbacks. */
export function lowerWhereToZodChains(
  where: Expr,
  baseType: SemType,
  opts: CodecOptions,
  meta: AppCodecMeta,
  typeName: string,
  enumMemberMap?: ReadonlyMap<string, string>,
): ZodRefinementResult {
  const chains: string[] = [];
  let omittedCount = 0;
  const flags = { usesDecimalCmpStr: false };
  for (const conj of splitAndConjuncts(where)) {
    const structural = tryLowerStructuralConjunct(conj, baseType, opts);
    if (structural !== null && applyLowerMode(true) === 'lower_structural') {
      chains.push(structural);
      continue;
    }
    if (applyLowerMode(false) === 'lower_custom_check') {
      const jsExpr = compileResidualExpr(conj, baseType, opts, meta, 'ctx.value', enumMemberMap, flags);
      if (jsExpr === null) {
        omittedCount++;
        continue;
      }
      chains.push(
        `.check((ctx) => { if (!(${jsExpr})) ctx.issues.push({ code: "custom", message: ${JSON.stringify(`Refinement failed for ${typeName}`)}, input: ctx.value }); })`,
      );
    }
  }
  return { chains, omittedCount, usesIanaTz: false, usesDecimalCmpStr: flags.usesDecimalCmpStr };
}

/** Builds a Zod 4 schema expression for a range/format/alphabet refined primitive. */
export function buildZodRefinedPrimitive(
  u: Extract<SemType, { kind: 'refined' }>,
  opts: CodecOptions,
): { readonly expr: string; readonly usesIanaTz: boolean; readonly usesHttpsUrl?: boolean } {
  if (u.base === 'int') {
    const isBig = opts.int === 'bigint';
    let expr = isBig ? 'z.bigint()' : 'z.int()';
    if (Number.isSafeInteger(u.min) && u.min > Number.MIN_SAFE_INTEGER) {
      expr += `.min(${formatIntLit(u.min, isBig)})`;
    }
    if (Number.isSafeInteger(u.max) && u.max < Number.MAX_SAFE_INTEGER) {
      expr += `.max(${formatIntLit(u.max, isBig)})`;
    }
    return { expr, usesIanaTz: false };
  }

  let expr =
    u.format === 'uuid' ? 'z.uuid()' : u.format === 'email' ? 'z.email()' : u.format === 'iso_date' ? 'z.iso.date()' : 'z.string()';
  if (u.min > 0) expr += `.min(${u.min})`;
  if (u.max < Number.MAX_SAFE_INTEGER) expr += `.max(${u.max})`;
  if (u.format === 'slug') expr += `.regex(${SLUG_RX})`;
  const hasPat = u.pattern !== undefined;
  const patAction: ZodPatternAction = zodStringPatternAction(hasPat, hasPat && isValidEcma262Pattern(u.pattern!));
  if (patAction === 'zod_reject_invalid_pattern') {
    throw new Error(`Invalid ECMA-262 regex pattern in String(pattern: ...): ${JSON.stringify(u.pattern)}`);
  }
  if (patAction === 'zod_emit_pattern_regex') {
    expr += `.regex(new RegExp(${JSON.stringify(u.pattern)}, "u"))`;
  }
  if (u.alphabet === 'digits') expr += `.regex(${DIGITS_RX})`;
  else if (u.alphabet === 'hex') expr += `.regex(${HEX_RX})`;
  else if (u.alphabet === 'ascii_printable') expr += `.regex(${ASCII_RX})`;
  const usesIanaTz = u.format === 'iana_timezone';
  if (usesIanaTz) {
    expr +=
      '.check((ctx) => { if (!_canonIsIanaTimezone(ctx.value)) ctx.issues.push({ code: "custom", message: "Invalid IANA timezone", input: ctx.value }); })';
  }
  const usesHttpsUrl = u.format === 'https_url';
  if (usesHttpsUrl) {
    expr +=
      '.check((ctx) => { if (!_canonIsHttpsUrl(ctx.value)) ctx.issues.push({ code: "custom", message: "Invalid HTTPS URL", input: ctx.value }); })';
  }
  return { expr, usesIanaTz, ...(usesHttpsUrl ? { usesHttpsUrl: true } : {}) };
}
