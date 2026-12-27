import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { diag, type CheckContext, type SynthOps } from '../expr/context.ts';
import { requireBuiltinArity } from '../expr/helpers.ts';
import { formatSemType, lub, unwrapType, type SemType } from '../types.ts';

const MAX_DECIMAL_PRECISION = 38;

function joinIntervalElems(
  a: SemType,
  b: SemType,
  span: Span,
  ctx: CheckContext,
  scaleErrMsg: string,
  incompatMsg: string,
  stripRefined: boolean,
): SemType | null {
  const ua = unwrapType(a);
  const ub = unwrapType(b);
  if (ua.kind === 'decimal' && ub.kind === 'decimal') {
    if (ua.scale !== ub.scale) {
      diag(ctx, 'E205', span, scaleErrMsg);
      return null;
    }
    return { kind: 'decimal', precision: Math.max(ua.precision, ub.precision), scale: ua.scale };
  }
  const joined = lub(a, b);
  if (joined === null) {
    diag(ctx, 'E205', span, incompatMsg);
    return null;
  }
  if (!stripRefined) return joined;
  const ju = unwrapType(joined);
  return ju.kind === 'refined' ? { kind: ju.base } : joined;
}

function checkIntervalOf(
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  isOrdScalarType: (t: SemType) => boolean,
): SemType {
  const st = ops.synthExpr(args[0]!, ctx);
  const et = ops.synthExpr(args[1]!, ctx, st.kind !== 'error' && st.kind !== 'never' ? st : undefined);
  if (st.kind === 'error' || et.kind === 'error') return { kind: 'error' };
  if (!isOrdScalarType(st)) {
    diag(ctx, 'E325', args[0]!.span, `Interval element type ${formatSemType(st)} does not satisfy Ord.`);
    return { kind: 'error' };
  }
  if (!isOrdScalarType(et)) {
    diag(ctx, 'E325', args[1]!.span, `Interval element type ${formatSemType(et)} does not satisfy Ord.`);
    return { kind: 'error' };
  }
  const elem = joinIntervalElems(
    st,
    et,
    span,
    ctx,
    `Interval bounds have mismatched Decimal scales: ${formatSemType(unwrapType(st))} vs ${formatSemType(unwrapType(et))}.`,
    `Interval bounds have incompatible types: ${formatSemType(st)} and ${formatSemType(et)}.`,
    true,
  );
  return elem === null ? { kind: 'error' } : { kind: 'interval', elem };
}

function checkIntervalPairRel(name: string, args: readonly Expr[], span: Span, ctx: CheckContext, ops: SynthOps): SemType {
  const at = unwrapType(ops.synthExpr(args[0]!, ctx));
  const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
  if (at.kind !== 'error' && at.kind !== 'interval') {
    diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(at)}.`);
  }
  if (bt.kind !== 'error' && bt.kind !== 'interval') {
    diag(ctx, 'E205', args[1]!.span, `Expected Interval<T>, got ${formatSemType(bt)}.`);
  }
  if (at.kind === 'interval' && bt.kind === 'interval') {
    joinIntervalElems(
      at.elem,
      bt.elem,
      span,
      ctx,
      `"${name}" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`,
      `"${name}" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`,
      false,
    );
  }
  return { kind: 'bool' };
}

function checkIntervalIntersect(args: readonly Expr[], span: Span, ctx: CheckContext, ops: SynthOps): SemType {
  const at = unwrapType(ops.synthExpr(args[0]!, ctx));
  const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
  if (at.kind === 'error' || bt.kind === 'error') return { kind: 'error' };
  if (at.kind !== 'interval' || bt.kind !== 'interval') {
    diag(ctx, 'E205', span, `"interval_intersect" requires two Interval<T> arguments.`);
    return { kind: 'error' };
  }
  const elem = joinIntervalElems(
    at.elem,
    bt.elem,
    span,
    ctx,
    `"interval_intersect" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`,
    `"interval_intersect" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`,
    false,
  );
  return elem === null ? { kind: 'error' } : { kind: 'option', elem: { kind: 'interval', elem } };
}

function checkIntervalSpan(args: readonly Expr[], ctx: CheckContext, ops: SynthOps): SemType {
  const it = unwrapType(ops.synthExpr(args[0]!, ctx));
  if (it.kind === 'error') return { kind: 'error' };
  if (it.kind !== 'interval') {
    diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
    return { kind: 'error' };
  }
  const eu = unwrapType(it.elem);
  if (eu.kind === 'int' || (eu.kind === 'refined' && eu.base === 'int')) return { kind: 'int' };
  if (eu.kind === 'timestamp') return { kind: 'duration' };
  if (eu.kind === 'decimal') {
    return { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, eu.precision + 1), scale: eu.scale };
  }
  diag(
    ctx,
    'E205',
    args[0]!.span,
    `"interval_span" is only supported for Interval<Int>, Interval<Timestamp>, and Interval<Decimal(P, S)>, got ${formatSemType(it)}.`,
  );
  return { kind: 'error' };
}

export function checkIntervalBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  isOrdScalarType: (t: SemType) => boolean,
): SemType | undefined {
  switch (name) {
    case 'interval_of':
      return requireBuiltinArity(name, args, 2, span, ctx, ops) ? checkIntervalOf(args, span, ctx, ops, isOrdScalarType) : { kind: 'error' };
    case 'interval_is_empty': {
      if (!requireBuiltinArity(name, args, 1, span, ctx, ops)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind !== 'error' && it.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
      }
      return { kind: 'bool' };
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent':
      return requireBuiltinArity(name, args, 2, span, ctx, ops) ? checkIntervalPairRel(name, args, span, ctx, ops) : { kind: 'bool' };
    case 'interval_contains_elem': {
      if (!requireBuiltinArity(name, args, 2, span, ctx, ops)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind === 'interval') {
        ops.checkExpr(args[1]!, it.elem, ctx);
      } else {
        if (it.kind !== 'error') diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
        ops.synthExpr(args[1]!, ctx);
      }
      return { kind: 'bool' };
    }
    case 'interval_intersect':
      return requireBuiltinArity(name, args, 2, span, ctx, ops) ? checkIntervalIntersect(args, span, ctx, ops) : { kind: 'error' };
    case 'interval_span':
      return requireBuiltinArity(name, args, 1, span, ctx, ops) ? checkIntervalSpan(args, ctx, ops) : { kind: 'error' };
    default:
      return undefined;
  }
}
