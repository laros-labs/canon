import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { diag, type CheckContext, type SynthOps } from '../expr/context.ts';
import { requireBuiltinArity } from '../expr/helpers.ts';
import { formatSemType, lub, unwrapType, type SemType } from '../types.ts';

const MAX_DECIMAL_PRECISION = 38;

export function checkIntervalBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  isOrdScalarType: (t: SemType) => boolean,
): SemType | undefined {
  const expectArity = (n: number): boolean => requireBuiltinArity(name, args, n, span, ctx, ops);

  switch (name) {
    case 'interval_of': {
      if (!expectArity(2)) return { kind: 'error' };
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
      const us = unwrapType(st);
      const ue = unwrapType(et);
      if (us.kind === 'decimal' && ue.kind === 'decimal') {
        if (us.scale !== ue.scale) {
          diag(ctx, 'E205', span, `Interval bounds have mismatched Decimal scales: ${formatSemType(us)} vs ${formatSemType(ue)}.`);
          return { kind: 'error' };
        }
        return { kind: 'interval', elem: { kind: 'decimal', precision: Math.max(us.precision, ue.precision), scale: us.scale } };
      }
      const joined = lub(st, et);
      if (joined === null) {
        diag(ctx, 'E205', span, `Interval bounds have incompatible types: ${formatSemType(st)} and ${formatSemType(et)}.`);
        return { kind: 'error' };
      }
      const ju = unwrapType(joined);
      const elem = ju.kind === 'refined' ? { kind: ju.base } : joined;
      return { kind: 'interval', elem };
    }
    case 'interval_is_empty': {
      if (!expectArity(1)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind !== 'error' && it.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
      }
      return { kind: 'bool' };
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent': {
      if (!expectArity(2)) return { kind: 'bool' };
      const at = unwrapType(ops.synthExpr(args[0]!, ctx));
      const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
      if (at.kind !== 'error' && at.kind !== 'interval') {
        diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(at)}.`);
      }
      if (bt.kind !== 'error' && bt.kind !== 'interval') {
        diag(ctx, 'E205', args[1]!.span, `Expected Interval<T>, got ${formatSemType(bt)}.`);
      }
      if (at.kind === 'interval' && bt.kind === 'interval') {
        const ae = unwrapType(at.elem);
        const be = unwrapType(bt.elem);
        if (ae.kind === 'decimal' && be.kind === 'decimal') {
          if (ae.scale !== be.scale) {
            diag(ctx, 'E205', span, `"${name}" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`);
          }
        } else if (lub(at.elem, bt.elem) === null) {
          diag(
            ctx,
            'E205',
            span,
            `"${name}" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`,
          );
        }
      }
      return { kind: 'bool' };
    }
    case 'interval_contains_elem': {
      if (!expectArity(2)) return { kind: 'bool' };
      const it = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (it.kind === 'interval') {
        ops.checkExpr(args[1]!, it.elem, ctx);
      } else {
        if (it.kind !== 'error') diag(ctx, 'E205', args[0]!.span, `Expected Interval<T>, got ${formatSemType(it)}.`);
        ops.synthExpr(args[1]!, ctx);
      }
      return { kind: 'bool' };
    }
    case 'interval_intersect': {
      if (!expectArity(2)) return { kind: 'error' };
      const at = unwrapType(ops.synthExpr(args[0]!, ctx));
      const bt = unwrapType(ops.synthExpr(args[1]!, ctx, at.kind === 'interval' ? at : undefined));
      if (at.kind === 'error' || bt.kind === 'error') return { kind: 'error' };
      if (at.kind !== 'interval' || bt.kind !== 'interval') {
        diag(ctx, 'E205', span, `"interval_intersect" requires two Interval<T> arguments.`);
        return { kind: 'error' };
      }
      const ae = unwrapType(at.elem);
      const be = unwrapType(bt.elem);
      if (ae.kind === 'decimal' && be.kind === 'decimal') {
        if (ae.scale !== be.scale) {
          diag(ctx, 'E205', span, `"interval_intersect" Decimal Interval scales must match: ${formatSemType(at)} vs ${formatSemType(bt)}.`);
          return { kind: 'error' };
        }
        return {
          kind: 'option',
          elem: { kind: 'interval', elem: { kind: 'decimal', precision: Math.max(ae.precision, be.precision), scale: ae.scale } },
        };
      }
      const joined = lub(at.elem, bt.elem);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          span,
          `"interval_intersect" requires compatible Interval element types, got ${formatSemType(at)} and ${formatSemType(bt)}.`,
        );
        return { kind: 'error' };
      }
      return { kind: 'option', elem: { kind: 'interval', elem: joined } };
    }
    case 'interval_span': {
      if (!expectArity(1)) return { kind: 'error' };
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
    default:
      return undefined;
  }
}
