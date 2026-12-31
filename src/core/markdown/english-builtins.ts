/**
 * Pure Core builtin, precedence, comprehension, decimal-idiom, and constraint
 * helpers for Canon's composable English verbalizer.
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `../../targets/` imports.
 */

import type { BinaryOp, Expr, MatchArm } from '../ast.ts';
import { formatExpr } from '../formatter/expr.ts';
import { formatQualifiedName } from '../formatter/patterns.ts';
import {
  asSimpleCall,
  detectClampPattern,
  formatFriendlyDecimal,
  formatFriendlyInt,
  formatIdent,
  readIntLiteral,
  unwrapParen,
  type CallView,
  type EnglishContext,
} from './english-idioms.ts';
import { mdInlineCode } from './types.ts';

export type VerbalizeFn = (expr: Expr, ctx: EnglishContext, depth: number) => string;

function exprKey(expr: Expr): string {
  return formatExpr(unwrapParen(expr));
}

const BINARY_PREC: Readonly<Record<BinaryOp, number>> = {
  implies: 2,
  or: 3,
  and: 4,
  '==': 7,
  '!=': 7,
  '<': 7,
  '<=': 7,
  '>': 7,
  '>=': 7,
  in: 7,
  'not in': 7,
  union: 8,
  inter: 8,
  diff: 8,
  '..': 9,
  '+': 10,
  '-': 10,
  '*': 11,
  div: 11,
  mod: 11,
};

/** Returns operator precedence matching Canon grammar (with `with`/`if` low for brace-free English). */
export function binaryPrecedence(op: BinaryOp): number {
  return BINARY_PREC[op];
}

/** Returns English rendering precedence for an expression node. */
export function exprPrecedence(expr: Expr): number {
  const e = unwrapParen(expr);
  if (e.kind === 'labeled') return exprPrecedence(e.expr);
  if (e.kind === 'if' && detectClampPattern(e) !== undefined) return 14;
  switch (e.kind) {
    case 'let':
    case 'if':
    case 'match':
    case 'quantified':
    case 'lambda':
    case 'with':
      return 1;
    case 'binary':
      return binaryPrecedence(e.op);
    case 'unary':
      return e.op === 'not' ? 6 : 12;
    case 'field':
    case 'tuple_proj':
    case 'call':
    case 'builtin':
      return 13;
    default:
      return 14;
  }
}

/** Returns true when an inline expression needs parentheses inside lists, sets, args, or operators. */
export function needsInlineParens(expr: Expr): boolean {
  const e = unwrapParen(expr);
  if (e.kind === 'labeled') return needsInlineParens(e.expr);
  if (e.kind === 'if') return detectClampPattern(e) === undefined;
  return e.kind === 'with' || e.kind === 'let' || e.kind === 'match';
}

/** Wraps `rendered` in parentheses when `expr` is a lower-precedence inline form. */
export function wrapNestedExpr(expr: Expr, rendered: string, minPrec?: number): string {
  if (minPrec !== undefined) {
    return exprPrecedence(expr) < minPrec ? `(${rendered})` : rendered;
  }
  return needsInlineParens(expr) ? `(${rendered})` : rendered;
}

/** Formats a decimal literal produced by `decimal_from_int(n, scale)` for `dev` or `user` mode. */
export function formatDecimalFromInt(n: number, scale: number, ctx: EnglishContext): string {
  const raw = scale === 0 ? String(n) : `${n}.${'0'.repeat(scale)}`;
  if (ctx.audience === 'dev') return mdInlineCode(raw);
  return scale === 0 ? formatFriendlyInt(raw) : formatFriendlyDecimal(raw);
}

/** Humanizes a decimal rounding mode identifier (e.g. `half_even` -> `half-even`). */
export function formatRoundingMode(expr: Expr, ctx: EnglishContext): string {
  const e = unwrapParen(expr);
  if (e.kind === 'ref') {
    const raw = formatQualifiedName(e.name);
    if (ctx.audience === 'dev') return mdInlineCode(raw);
    return raw.replace(/_/g, '-');
  }
  if (e.kind === 'string') {
    return ctx.audience === 'dev' ? mdInlineCode(e.value) : e.value.replace(/_/g, '-');
  }
  return mdInlineCode(formatExpr(e));
}

export interface FitDecimalMatch {
  readonly val: Expr;
  readonly binder: string;
  readonly body: Expr;
}

function isErrWildcardFalseArm(arm: MatchArm): boolean {
  const p = arm.pattern;
  if (p.kind !== 'err') return false;
  const inner = p.inner.kind === 'paren' ? p.inner.inner : p.inner;
  if (inner.kind !== 'wildcard') return false;
  const body = unwrapParen(arm.expr);
  return body.kind === 'bool' && body.value === false;
}

function extractOkBinderArm(arm: MatchArm): { binder: string; body: Expr } | undefined {
  const p = arm.pattern;
  if (p.kind !== 'ok') return undefined;
  const inner = p.inner.kind === 'paren' ? p.inner.inner : p.inner;
  if (inner.kind !== 'binder' || inner.subset !== undefined) return undefined;
  return { binder: inner.name.name, body: arm.expr };
}

/** Detects `match fit_decimal(val, p, s) { | ok(let x) => BODY | err(_) => false }`. */
export function detectFitDecimalMatch(matchExpr: Extract<Expr, { kind: 'match' }>): FitDecimalMatch | undefined {
  if (matchExpr.arms.length !== 2) return undefined;
  const scrutCall = asSimpleCall(matchExpr.scrutinee);
  if (scrutCall === undefined || scrutCall.name !== 'fit_decimal' || scrutCall.args.length !== 3) {
    return undefined;
  }
  const [a0, a1] = matchExpr.arms as [MatchArm, MatchArm];
  const okFirst = extractOkBinderArm(a0);
  if (okFirst !== undefined && isErrWildcardFalseArm(a1)) {
    return { val: scrutCall.args[0]!, binder: okFirst.binder, body: okFirst.body };
  }
  const okSecond = extractOkBinderArm(a1);
  if (okSecond !== undefined && isErrWildcardFalseArm(a0)) {
    return { val: scrutCall.args[0]!, binder: okSecond.binder, body: okSecond.body };
  }
  return undefined;
}

function isSimpleDecimalRefOrLit(expr: Expr): boolean {
  const e = unwrapParen(expr);
  if (e.kind === 'int' || e.kind === 'decimal' || e.kind === 'ref') return true;
  const call = asSimpleCall(e);
  return (
    call !== undefined &&
    call.name === 'decimal_from_int' &&
    call.args.length === 2 &&
    readIntLiteral(call.args[0]!) !== undefined &&
    readIntLiteral(call.args[1]!) !== undefined
  );
}

/** Counts free references to `target` in `expr`, respecting variable shadowing. */
export function countRefOccurrences(expr: Expr, target: string): number {
  let count = 0;
  const scoped = (binder: string, body: Expr, extra?: Expr): void => {
    if (binder !== target) {
      walk(body);
      if (extra !== undefined) walk(extra);
    }
  };
  const walk = (node: Expr): void => {
    switch (node.kind) {
      case 'ref': if (formatQualifiedName(node.name) === target) count++; return;
      case 'paren': case 'labeled': return walk(node.kind === 'paren' ? node.inner : node.expr);
      case 'binary': walk(node.left); walk(node.right); return;
      case 'unary': return walk(node.operand);
      case 'field': case 'tuple_proj': return walk(node.target);
      case 'call': walk(node.callee); node.args.forEach(walk); return;
      case 'builtin': node.args.forEach(walk); return;
      case 'if': walk(node.cond); walk(node.thenExpr); walk(node.elseExpr); return;
      case 'with': walk(node.target); node.fields.forEach(f => walk(f.value)); return;
      case 'record_lit': case 'named_variant_lit': node.fields.forEach(f => walk(f.value)); return;
      case 'list_lit': case 'set_lit': case 'tuple_lit': node.elements.forEach(walk); return;
      case 'map_of':
        if (node.comp !== undefined) {
          walk(node.comp.iter);
          if (node.comp.item.name !== target) {
            walk(node.comp.key);
            scoped(node.comp.item.name, node.comp.value, node.comp.where);
          }
          return;
        }
        node.entries.forEach(en => { walk(en.key); walk(en.value); });
        return;
      case 'list_comp': case 'set_comp': walk(node.iter); scoped(node.item.name, node.expr, node.where); return;
      case 'quantified': walk(node.iter); scoped(node.item.name, node.body); return;
      case 'let': walk(node.value); scoped(node.name.name, node.body); return;
      case 'lambda': if (!node.params.some(p => p.name.name === target)) walk(node.body); return;
      case 'match':
        walk(node.scrutinee);
        node.arms.forEach(arm => { if (!patternBindsName(arm.pattern, target)) walk(arm.expr); });
        return;
      case 'closure': walk(node.roots); scoped(node.item.name, node.step); return;
      case 'terminal': walk(node.start); scoped(node.item.name, node.step); return;
      case 'join_over': walk(node.iter); scoped(node.item.name, node.body); return;
      default: return;
    }
  };
  walk(expr);
  return count;
}

function patternBindsName(pat: MatchArm['pattern'], target: string): boolean {
  switch (pat.kind) {
    case 'binder':
      return pat.name.name === target;
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      return patternBindsName(pat.inner, target);
    case 'any_of':
      return pat.items.some(i => patternBindsName(i, target));
    case 'tuple':
      return pat.elements.some(e => patternBindsName(e, target));
    case 'record':
      return pat.fields.some(f => patternBindsName(f.pattern, target));
    case 'variant':
      if (pat.namedFields !== undefined) {
        return pat.namedFields.some(f => patternBindsName(f.pattern, target));
      }
      return pat.args.some(a => patternBindsName(a, target));
    default:
      return false;
  }
}

/** Verbalizes a `match fit_decimal(val, p, s) { | ok(let x) => BODY | err(_) => false }` idiom cleanly. */
export function verbalizeFitDecimalMatch(
  m: FitDecimalMatch,
  ctx: EnglishContext,
  depth: number,
  verbalize: VerbalizeFn,
): string {
  if (isSimpleDecimalRefOrLit(m.val) && countRefOccurrences(m.body, m.binder) === 1) {
    const subs = new Map(ctx.substitutions);
    subs.set(m.binder, m.val);
    return verbalize(m.body, { ...ctx, substitutions: subs }, depth + 1);
  }
  const valText = wrapNestedExpr(m.val, verbalize(m.val, ctx, depth + 1));
  const bodyText = verbalize(m.body, ctx, depth + 1);
  return `with ${formatIdent(m.binder, ctx)} = ${valText}, ${bodyText}`;
}

/** Detects `list_take(xs, n) == xs` and symmetric `xs == list_take(xs, n)` (or `!=`). */
export function detectListTakeBound(left: Expr, right: Expr): { xs: Expr; n: Expr } | undefined {
  const lc = asSimpleCall(left);
  if (lc !== undefined && lc.name === 'list_take' && lc.args.length === 2 && exprKey(lc.args[0]!) === exprKey(right)) {
    return { xs: lc.args[0]!, n: lc.args[1]! };
  }
  const rc = asSimpleCall(right);
  if (rc !== undefined && rc.name === 'list_take' && rc.args.length === 2 && exprKey(rc.args[0]!) === exprKey(left)) {
    return { xs: rc.args[0]!, n: rc.args[1]! };
  }
  return undefined;
}

/** Detects `len(x) > 0`, `len(x) >= 1`, `len(x) != 0`, `len(x) == 0` (and symmetric forms). */
export function detectLenEmptyCheck(
  op: BinaryOp,
  left: Expr,
  right: Expr,
): { target: Expr; isEmpty: boolean } | undefined {
  const check = (lenExpr: Expr, numExpr: Expr, cmpOp: BinaryOp): { target: Expr; isEmpty: boolean } | undefined => {
    const c = asSimpleCall(lenExpr);
    if (c === undefined || c.name !== 'len' || c.args.length !== 1) return undefined;
    const n = readIntLiteral(numExpr);
    if (n === 0 && (cmpOp === '>' || cmpOp === '!=')) return { target: c.args[0]!, isEmpty: false };
    if (n === 1 && cmpOp === '>=') return { target: c.args[0]!, isEmpty: false };
    if (n === 0 && (cmpOp === '==' || cmpOp === '<=')) return { target: c.args[0]!, isEmpty: true };
    if (n === 1 && cmpOp === '<') return { target: c.args[0]!, isEmpty: true };
    return undefined;
  };
  const direct = check(left, right, op);
  if (direct !== undefined) return direct;
  const flipped: Partial<Record<BinaryOp, BinaryOp>> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' };
  const fop = flipped[op];
  return fop !== undefined ? check(right, left, fop) : undefined;
}

type BoundOp = '>=' | '>' | '<=' | '<';

function extractSelfBound(expr: Expr): { op: BoundOp; bound: Expr } | undefined {
  const e = unwrapParen(expr);
  if (e.kind !== 'binary') return undefined;
  const l = unwrapParen(e.left);
  const r = unwrapParen(e.right);
  if (l.kind === 'self' && (e.op === '>=' || e.op === '>' || e.op === '<=' || e.op === '<')) {
    return { op: e.op, bound: e.right };
  }
  if (r.kind === 'self') {
    if (e.op === '<=') return { op: '>=', bound: e.left };
    if (e.op === '<') return { op: '>', bound: e.left };
    if (e.op === '>=') return { op: '<=', bound: e.left };
    if (e.op === '>') return { op: '<', bound: e.left };
  }
  return undefined;
}

export type SelfConstraintPattern =
  | { readonly kind: 'between'; readonly lo: Expr; readonly hi: Expr }
  | { readonly kind: 'bound'; readonly op: BoundOp; readonly bound: Expr };

/** Detects `self >= lo and self <= hi` or single `self` bound refinements. */
export function detectSelfConstraint(expr: Expr): SelfConstraintPattern | undefined {
  const e = unwrapParen(expr);
  if (e.kind === 'binary' && e.op === 'and') {
    const lb = extractSelfBound(e.left);
    const rb = extractSelfBound(e.right);
    if (lb !== undefined && rb !== undefined) {
      if (lb.op === '>=' && rb.op === '<=') return { kind: 'between', lo: lb.bound, hi: rb.bound };
      if (lb.op === '<=' && rb.op === '>=') return { kind: 'between', lo: rb.bound, hi: lb.bound };
    }
  }
  const single = extractSelfBound(e);
  if (single !== undefined) return { kind: 'bound', op: single.op, bound: single.bound };
  return undefined;
}

/** Verbalizes `not call(...)` cleanly without ugly `not (...)` wrapping. */
export function verbalizeNegatedCall(
  operand: Expr,
  ctx: EnglishContext,
  depth: number,
  verbalize: VerbalizeFn,
): string | undefined {
  const call = asSimpleCall(operand);
  if (call === undefined) return undefined;
  const sub = (e: Expr): string => wrapNestedExpr(e, verbalize(e, ctx, depth + 1));
  if (call.name === 'interval_is_empty' && call.args.length === 1) return `${sub(call.args[0]!)} is not empty`;
  if (call.name === 'interval_overlaps' && call.args.length === 2) {
    return `${sub(call.args[0]!)} and ${sub(call.args[1]!)} do not overlap`;
  }
  if (call.name === 'is_ok' && call.args.length === 1) return `${sub(call.args[0]!)} failed`;
  if (call.name === 'is_err' && call.args.length === 1) return `${sub(call.args[0]!)} succeeded`;
  return `${verbalize(operand, ctx, depth + 1)} is false`;
}

function joinWithAnd(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/** Collapses nested `all(a in S: all(b in S: P))` into `every a and b in S satisfies P`. */
export function verbalizeQuantifiedChain(
  expr: Extract<Expr, { kind: 'quantified' }>,
  ctx: EnglishContext,
  depth: number,
  verbalize: VerbalizeFn,
): string {
  const kind = expr.quantifier;
  const word = kind === 'all' ? 'every' : 'some';
  const bindings: { name: string; iter: Expr; key: string }[] = [
    { name: formatIdent(expr.item.name, ctx), iter: expr.iter, key: exprKey(expr.iter) },
  ];
  let cur: Expr = expr.body;
  while (true) {
    const inner = unwrapParen(cur);
    if (inner.kind !== 'quantified' || inner.quantifier !== kind) break;
    bindings.push({ name: formatIdent(inner.item.name, ctx), iter: inner.iter, key: exprKey(inner.iter) });
    cur = inner.body;
  }
  const bodyText = verbalize(cur, ctx, depth + 1);
  const allSameIter = bindings.every(b => b.key === bindings[0]!.key);
  if (allSameIter) {
    const iterText = verbalize(bindings[0]!.iter, ctx, depth + 1);
    return `${word} ${joinWithAnd(bindings.map(b => b.name))} in ${iterText} satisfies ${bodyText}`;
  }
  const groups = bindings.map(b => `${b.name} in ${verbalize(b.iter, ctx, depth + 1)}`);
  return `${word} ${joinWithAnd(groups)} satisfies ${bodyText}`;
}

/** Extracts lambda parameter names and body from an expression. */
export function verbalizeLambdaBody(arg: Expr): { params: readonly string[]; body: Expr } | undefined {
  const inner = unwrapParen(arg);
  if (inner.kind !== 'lambda') return undefined;
  return { params: inner.params.map(p => p.name.name), body: inner.body };
}

function verbalizeFold(
  listExpr: Expr,
  initExpr: Expr,
  stepExpr: Expr,
  ctx: EnglishContext,
  depth: number,
  verbalize: VerbalizeFn,
): string {
  const src = verbalize(listExpr, ctx, depth);
  const initVal = readIntLiteral(initExpr);
  const lam = verbalizeLambdaBody(stepExpr);
  if (initVal === 0 && lam !== undefined && lam.params.length === 2) {
    const [accName] = lam.params;
    const body = unwrapParen(lam.body);
    if (body.kind === 'binary' && body.op === '+') {
      const l = unwrapParen(body.left);
      const r = unwrapParen(body.right);
      const isAccLeft = l.kind === 'ref' && formatQualifiedName(l.name) === accName;
      const isAccRight = r.kind === 'ref' && formatQualifiedName(r.name) === accName;
      if (isAccLeft || isAccRight) {
        const term = isAccLeft ? r : l;
        if (readIntLiteral(term) === 1) return `counts the items in ${src}`;
        return `sums ${verbalize(term, ctx, depth + 1)} across ${src}`;
      }
    }
    if (body.kind === 'if') {
      const thenExpr = unwrapParen(body.thenExpr);
      const elseExpr = unwrapParen(body.elseExpr);
      const isElseAcc = elseExpr.kind === 'ref' && formatQualifiedName(elseExpr.name) === accName;
      if (isElseAcc && thenExpr.kind === 'binary' && thenExpr.op === '+') {
        const tl = unwrapParen(thenExpr.left);
        const tr = unwrapParen(thenExpr.right);
        const isAcc =
          (tl.kind === 'ref' && formatQualifiedName(tl.name) === accName && readIntLiteral(tr) === 1) ||
          (tr.kind === 'ref' && formatQualifiedName(tr.name) === accName && readIntLiteral(tl) === 1);
        if (isAcc) return `counts items in ${src} where ${verbalize(body.cond, ctx, depth + 1)}`;
      }
    }
  }
  const init = verbalize(initExpr, ctx, depth);
  const step = lam !== undefined ? verbalize(lam.body, ctx, depth) : verbalize(stepExpr, ctx, depth);
  return `folds ${src} starting from ${init} by ${step}`;
}

/** Verbalizes Canon decimal, temporal, collection, and combinator builtin calls. */
export function verbalizeBuiltinCall(
  call: CallView,
  ctx: EnglishContext,
  depth: number,
  verbalize: VerbalizeFn,
): string | undefined {
  const args = call.args;
  const sub = (e: Expr): string => wrapNestedExpr(e, verbalize(e, ctx, depth + 1));

  if (call.name === 'decimal_from_int' && args.length === 2) {
    const n = readIntLiteral(args[0]!);
    const scale = readIntLiteral(args[1]!);
    if (n !== undefined && scale !== undefined && scale >= 0 && scale <= 18) {
      return formatDecimalFromInt(n, scale, ctx);
    }
    if (scale === 0) return verbalize(args[0]!, ctx, depth + 1);
    return `${sub(args[0]!)} (as decimal with ${sub(args[1]!)} decimal places)`;
  }
  if (call.name === 'div_decimal' && args.length === 4) {
    const num = wrapNestedExpr(args[0]!, verbalize(args[0]!, ctx, depth + 1), 11);
    const den = wrapNestedExpr(args[1]!, verbalize(args[1]!, ctx, depth + 1), 12);
    return `${num} divided by ${den} (rounded to ${sub(args[2]!)} decimal places, ${formatRoundingMode(args[3]!, ctx)})`;
  }
  if (call.name === 'round_decimal' && args.length === 3) {
    return `${sub(args[0]!)} rounded to ${sub(args[1]!)} decimal places (${formatRoundingMode(args[2]!, ctx)})`;
  }
  if (call.name === 'fit_decimal' && args.length === 3) {
    const decType =
      ctx.audience === 'dev'
        ? mdInlineCode(`Decimal(${formatExpr(args[1]!)}, ${formatExpr(args[2]!)})`)
        : `Decimal(${sub(args[1]!)}, ${sub(args[2]!)})`;
    return `${sub(args[0]!)} fitted to ${decType}`;
  }
  if (call.name === 'timestamp_of' && args.length === 1) {
    return `timestamp ${sub(args[0]!)}`;
  }
  if (call.name === 'instances' && args.length === 1) {
    return `${sub(args[0]!)} records`;
  }
  if (call.name === 'first' && args.length === 1) {
    const inner = unwrapParen(args[0]!);
    if (inner.kind === 'list_comp' || inner.kind === 'set_comp') {
      const wh = inner.where !== undefined ? ` where ${verbalize(inner.where, ctx, depth + 1)}` : '';
      return `the first ${verbalize(inner.expr, ctx, depth + 1)} for ${formatIdent(inner.item.name, ctx)} in ${sub(inner.iter)}${wh}`;
    }
    return `the first item of ${sub(args[0]!)}`;
  }
  if (call.name === 'len' && args.length === 1) {
    return `the length of ${sub(args[0]!)}`;
  }
  if (call.name === 'int_to_str' && args.length === 1) {
    return `the decimal string of ${sub(args[0]!)}`;
  }
  if (call.name === 'slice_str' && args.length === 3) {
    return `code points ${sub(args[1]!)} to ${sub(args[2]!)} of ${sub(args[0]!)}`;
  }
  if (call.name === 'join_str' && args.length === 2) {
    return `${sub(args[0]!)} joined with ${sub(args[1]!)}`;
  }
  if (call.name === 'index_of_str' && (args.length === 2 || args.length === 3)) {
    const fromSuffix = args[2] !== undefined ? ` starting at code point ${sub(args[2])}` : '';
    return `the first code-point index of ${sub(args[1]!)} in ${sub(args[0]!)}${fromSuffix}`;
  }
  if (call.name === 'list_take' && args.length === 2) {
    return `the first ${sub(args[1]!)} items of ${sub(args[0]!)}`;
  }
  if (call.name === 'list_flat_map' && args.length === 2) {
    const lam = verbalizeLambdaBody(args[1]!);
    const listArg = unwrapParen(args[0]!);
    const isIdentity =
      lam !== undefined &&
      lam.params.length === 1 &&
      unwrapParen(lam.body).kind === 'ref' &&
      formatQualifiedName((unwrapParen(lam.body) as Extract<Expr, { kind: 'ref' }>).name) === lam.params[0];
    if (isIdentity && listArg.kind === 'list_lit' && listArg.elements.length === 2) {
      return `appends ${sub(listArg.elements[1]!)} to ${sub(listArg.elements[0]!)}`;
    }
    const paramText = lam !== undefined && lam.params[0] !== undefined ? formatIdent(lam.params[0], ctx) : 'item';
    const bodyText = lam !== undefined ? verbalize(lam.body, ctx, depth + 1) : sub(args[1]!);
    return `concatenates ${bodyText} for each ${paramText} in ${sub(args[0]!)}`;
  }
  if (call.name === 'interval_of' && args.length === 2) return `${sub(args[0]!)} to ${sub(args[1]!)}`;
  if (call.name === 'duration_of' && args.length === 1) return `${sub(args[0]!)} ms`;
  if (call.name === 'some' && args.length === 1) return ctx.audience === 'user' ? sub(args[0]!) : `some(${sub(args[0]!)})`;
  if (call.name === 'ok' && args.length === 1) return ctx.audience === 'user' ? `success (${sub(args[0]!)})` : `ok(${sub(args[0]!)})`;
  if (call.name === 'err' && args.length === 1) return ctx.audience === 'user' ? `error (${sub(args[0]!)})` : `err(${sub(args[0]!)})`;
  if (call.name === 'interval_is_empty' && args.length === 1) return `${sub(args[0]!)} is empty`;
  if (call.name === 'interval_overlaps' && args.length === 2) return `${sub(args[0]!)} and ${sub(args[1]!)} overlap`;
  if (call.name === 'is_ok' && args.length === 1) return `${sub(args[0]!)} succeeded`;
  if (call.name === 'is_err' && args.length === 1) return `${sub(args[0]!)} failed`;
  if (call.name === 'unwrap_or' && args.length === 2) return `${sub(args[0]!)} (or ${sub(args[1]!)} if absent)`;
  if ((call.name === 'list_len' || call.name === 'set_size' || call.name === 'map_size' || call.name === 'size') && args.length === 1) {
    return `number of items in ${sub(args[0]!)}`;
  }
  if (call.name === 'list_map' && args.length === 2) {
    const innerFilter = asSimpleCall(args[0]!);
    const mapLam = verbalizeLambdaBody(args[1]!);
    const mapParam = mapLam?.params[0] !== undefined ? formatIdent(mapLam.params[0], ctx) : 'item';
    if (innerFilter !== undefined && innerFilter.name === 'list_filter' && innerFilter.args.length === 2) {
      const predLam = verbalizeLambdaBody(innerFilter.args[1]!);
      const src = sub(innerFilter.args[0]!);
      const pred = predLam !== undefined ? verbalize(predLam.body, ctx, depth + 1) : sub(innerFilter.args[1]!);
      const proj = mapLam !== undefined ? verbalize(mapLam.body, ctx, depth + 1) : sub(args[1]!);
      if (predLam?.params[0] !== undefined && mapLam?.params[0] !== undefined && predLam.params[0] !== mapLam.params[0]) {
        const predParam = formatIdent(predLam.params[0], ctx);
        return `collects ${proj} for each ${mapParam} in (items ${predParam} in ${src} where ${pred})`;
      }
      return `collects ${proj} for each ${mapParam} in ${src} where ${pred}`;
    }
    const proj = mapLam !== undefined ? verbalize(mapLam.body, ctx, depth + 1) : sub(args[1]!);
    return `collects ${proj} for each ${mapParam} in ${sub(args[0]!)}`;
  }
  const quantTemplates: Readonly<Record<string, readonly [string, string]>> = {
    list_filter: ['items', 'where'],
    list_find: ['the first', 'where'],
    list_any: ['any', 'satisfies'],
    list_all: ['every', 'satisfies'],
  };
  const qt = quantTemplates[call.name];
  if (qt !== undefined && args.length === 2) {
    const predLam = verbalizeLambdaBody(args[1]!);
    const paramText = predLam?.params[0] !== undefined ? formatIdent(predLam.params[0], ctx) : 'item';
    const bodyText = predLam !== undefined ? verbalize(predLam.body, ctx, depth + 1) : sub(args[1]!);
    return `${qt[0]} ${paramText} in ${sub(args[0]!)} ${qt[1]} ${bodyText}`;
  }
  if (call.name === 'list_fold' && args.length === 3) {
    return verbalizeFold(args[0]!, args[1]!, args[2]!, ctx, depth + 1, verbalize);
  }
  return undefined;
}
