/**
 * `fast-check` arbitraries for Canon v0.9 types:
 * - `Decimal(P, S)` with bigint mantissa boundary bias (`0`, `±1`, `±(10^P - 1)`) and optional linear `where` bounds
 * - `Interval<T>` with ordered endpoints (`start <= end`) and empty-interval bias (`start === end`)
 */

import { pow10, roundBigIntRatio } from '../../../core/eval/decimal.ts';
import type { Expr } from '../../../core/ast-expr.ts';
import { isSelfExpr, unwrapParen, flipComparisonOp } from '../../../core/refinement-atoms.ts';
import type { SemType } from '../../../core/types.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { resolveTypeNameTS } from './names.ts';

function decimalLitOf(e: Expr): { readonly mantissa: bigint; readonly scale: number } | null {
  const u = unwrapParen(e);
  if (u.kind === 'decimal') return { mantissa: BigInt(u.unscaled), scale: u.scale };
  if (u.kind === 'int') return { mantissa: BigInt(u.value), scale: 0 };
  if (u.kind === 'unary' && u.op === '-') {
    const inner = decimalLitOf(u.operand);
    return inner !== null ? { mantissa: -inner.mantissa, scale: inner.scale } : null;
  }
  return null;
}

/** Extracts exact scaled mantissa `[min, max]` bounds from a `Decimal(P, S)` `where` expression. */
export function extractLinearDecimalBounds(
  where: Expr,
  precision: number,
  scale: number,
): { readonly min: bigint; readonly max: bigint; readonly hasNonLinear: boolean } {
  const maxMag = pow10(precision) - 1n;
  let min = -maxMag;
  let max = maxMag;
  let hasNonLinear = false;

  const apply = (op: '<' | '<=' | '>' | '>=' | '==', lit: { readonly mantissa: bigint; readonly scale: number }): void => {
    const diff = scale - lit.scale;
    if (diff >= 0) {
      const v = lit.mantissa * pow10(diff);
      if (op === '>=') {
        if (v > min) min = v;
      } else if (op === '>') {
        if (v + 1n > min) min = v + 1n;
      } else if (op === '<=') {
        if (v < max) max = v;
      } else if (op === '<') {
        if (v - 1n < max) max = v - 1n;
      } else {
        if (v > min) min = v;
        if (v < max) max = v;
      }
      return;
    }
    const factor = pow10(-diff);
    const exact = lit.mantissa % factor === 0n;
    const lo = roundBigIntRatio(lit.mantissa, factor, 'ceil');
    const hi = roundBigIntRatio(lit.mantissa, factor, 'floor');
    if (op === '>=') {
      if (lo > min) min = lo;
    } else if (op === '>') {
      const b = exact ? hi + 1n : lo;
      if (b > min) min = b;
    } else if (op === '<=') {
      if (hi < max) max = hi;
    } else if (op === '<') {
      const b = exact ? lo - 1n : hi;
      if (b < max) max = b;
    } else if (exact) {
      if (lo > min) min = lo;
      if (hi < max) max = hi;
    } else {
      min = 1n;
      max = 0n;
    }
  };

  const queue: Expr[] = [where];
  while (queue.length > 0) {
    const cur = unwrapParen(queue.pop()!);
    if (cur.kind === 'binary' && cur.op === 'and') {
      queue.push(cur.right, cur.left);
      continue;
    }
    if (cur.kind === 'binary' && (cur.op === '<' || cur.op === '<=' || cur.op === '>' || cur.op === '>=' || cur.op === '==')) {
      if (isSelfExpr(cur.left)) {
        const lit = decimalLitOf(cur.right);
        if (lit !== null) {
          apply(cur.op, lit);
          continue;
        }
      }
      if (isSelfExpr(cur.right)) {
        const lit = decimalLitOf(cur.left);
        if (lit !== null) {
          apply(flipComparisonOp(cur.op), lit);
          continue;
        }
      }
    }
    hasNonLinear = true;
  }
  return { min, max, hasNonLinear };
}

/** Emits a `fast-check` arbitrary for `Decimal(P, S)` with boundary bias and optional scaled mantissa bounds. */
export function compileDecimalArbitrary(
  t: Extract<SemType, { kind: 'decimal' }>,
  ctx: CompileContext,
  bounds?: { readonly min?: bigint; readonly max?: bigint },
): string {
  const maxMag = 10n ** BigInt(t.precision) - 1n;
  const lo = bounds?.min !== undefined && bounds.min > -maxMag ? bounds.min : -maxMag;
  const hi = bounds?.max !== undefined && bounds.max < maxMag ? bounds.max : maxMag;
  const mapBody =
    ctx.decimalRuntime === 'metior'
      ? `(m: bigint): Dec => { const _neg = m < 0n; const _d = (_neg ? -m : m).toString(); const _s = ${t.scale} === 0 ? _d : _d.length <= ${t.scale} ? '0.' + '0'.repeat(${t.scale} - _d.length) + _d : _d.slice(0, _d.length - ${t.scale}) + '.' + _d.slice(_d.length - ${t.scale}); return parseCanonDecimalFixed(_neg ? '-' + _s : _s, ${t.precision}, ${t.scale}); }`
      : `(m: bigint): CanonDecimal => makeCanonDecimal(m, ${t.scale})`;
  const boundaryCandidates = [0n, 1n, -1n, lo, hi].filter(v => v >= lo && v <= hi);
  const uniq = [...new Set(boundaryCandidates)];
  const baseArb = `fc.bigInt({ min: ${lo}n, max: ${hi}n })`;
  const biasedArb =
    uniq.length > 0
      ? `fc.oneof({ arbitrary: fc.constantFrom(${uniq.map(v => `${v}n`).join(', ')}), weight: 1 }, { arbitrary: ${baseArb}, weight: 4 })`
      : baseArb;
  return `${biasedArb}.map(${mapBody})`;
}

/** Emits a `fast-check` arbitrary for `Interval<T>` with `start <= end` and empty-interval bias. */
export function compileIntervalArbitrary(t: Extract<SemType, { kind: 'interval' }>, ctx: CompileContext, elemArb: string): string {
  const elTs = resolveTypeNameTS(t.elem, ctx);
  const cmp = compareFnExprForType(t.elem, ctx);
  const nonEmptyOrOrdered = `fc.tuple(${elemArb}, ${elemArb}).map(([a, b]): CanonInterval<${elTs}> => (${cmp})(a, b) <= 0 ? intervalOf(a, b, ${cmp}) : intervalOf(b, a, ${cmp}))`;
  const emptyBias = `${elemArb}.map((a): CanonInterval<${elTs}> => intervalOf(a, a, ${cmp}))`;
  return `fc.oneof({ arbitrary: ${emptyBias}, weight: 1 }, { arbitrary: ${nonEmptyOrOrdered}, weight: 4 })`;
}
