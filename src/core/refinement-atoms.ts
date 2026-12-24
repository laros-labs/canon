/**
 * Shared pure AST helpers for decomposing `where` refinements across target emitters.
 *
 * Pure module (zero `node:*`, `bun:*`, or `typescript` imports).
 */

import type { Expr } from './ast-expr.ts';

export type ComparisonOp = '<' | '<=' | '>' | '>=' | '==';

export function unwrapParen(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

export function asIntLiteral(e: Expr): number | null {
  const u = unwrapParen(e);
  if (u.kind === 'int') {
    const n = Number(u.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (u.kind === 'unary' && u.op === '-') {
    const op = unwrapParen(u.operand);
    if (op.kind === 'int') {
      const n = -Number(op.value);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

export function isSelfExpr(e: Expr): boolean {
  return unwrapParen(e).kind === 'self';
}

export function isLenOfSelf(e: Expr, names: readonly string[] = ['len', 'size', 'count']): boolean {
  const u = unwrapParen(e);
  if (u.kind === 'builtin' && names.includes(u.name) && u.args.length === 1) {
    return isSelfExpr(u.args[0]!);
  }
  if (u.kind === 'call') {
    const c = unwrapParen(u.callee);
    if (c.kind === 'ref' && c.name.segments.length === 1 && names.includes(c.name.segments[0]!.name) && u.args.length === 1) {
      return isSelfExpr(u.args[0]!);
    }
  }
  return false;
}

export function extractSelfModK(e: Expr): number | null {
  const u = unwrapParen(e);
  if (u.kind === 'binary' && u.op === 'mod' && isSelfExpr(u.left)) {
    const k = asIntLiteral(u.right);
    return k !== null && k > 0 ? k : null;
  }
  return null;
}

export function flipComparisonOp(op: ComparisonOp): ComparisonOp {
  if (op === '<') return '>';
  if (op === '<=') return '>=';
  if (op === '>') return '<';
  if (op === '>=') return '<=';
  return '==';
}

export function unwrapSomeExpr(expr: Expr): Expr | null {
  const e = unwrapParen(expr);
  if (e.kind === 'builtin' && e.name === 'some' && e.args.length === 1) return e.args[0]!;
  if (
    e.kind === 'call' &&
    e.args.length === 1 &&
    e.callee.kind === 'ref' &&
    e.callee.name.segments.length === 1 &&
    e.callee.name.segments[0]!.name === 'some'
  ) {
    return e.args[0]!;
  }
  return null;
}
