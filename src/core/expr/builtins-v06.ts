import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { isOrdScalarType } from '../checker/decimal-check.ts';
import { formatSemType, lub, unwrapType, type SemType } from '../types.ts';
import { diag, type CheckContext, type SynthOps } from './context.ts';
import { isEmptyOrAmbiguousExpr, requireBuiltinArity } from './helpers.ts';

function isIntOrDuration(t: SemType): 'int' | 'duration' | null {
  const u = unwrapType(t);
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) return 'int';
  if (u.kind === 'duration') return 'duration';
  return null;
}

export function checkV06Builtin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType | undefined {
  const requireArity = (n: number): boolean => requireBuiltinArity(name, args, n, span, ctx, ops);
  const hintUnwrapped = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'join':
    case 'meet': {
      if (!requireArity(2)) return { kind: 'error' };
      const t1 = ops.synthExpr(args[0]!, ctx, expectedHint);
      const t2 = ops.synthExpr(args[1]!, ctx, unwrapType(t1).kind === 'lattice' ? t1 : expectedHint);
      const joined = lub(t1, t2);
      if (joined === null) {
        diag(ctx, 'E205', span, `Incompatible operands to "${name}": ${formatSemType(t1)} and ${formatSemType(t2)}.`);
        return { kind: 'error' };
      }
      const ju = unwrapType(joined);
      if (ju.kind !== 'error' && ju.kind !== 'lattice') {
        diag(ctx, 'E205', span, `"${name}" requires lattice values, got ${formatSemType(joined)}.`);
        return { kind: 'error' };
      }
      return joined;
    }
    case 'join_of':
    case 'meet_of': {
      if (!requireArity(2)) return { kind: 'error' };
      const colT = unwrapType(ops.synthExpr(args[0]!, ctx));
      let elemHint: SemType | undefined;
      if (colT.kind === 'set' || colT.kind === 'list') {
        elemHint = colT.elem;
      } else if (colT.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"${name}" first argument must be Set or List, got ${formatSemType(colT)}.`);
      }
      const defT =
        elemHint !== undefined && elemHint.kind !== 'never' && elemHint.kind !== 'error'
          ? ops.checkExpr(args[1]!, elemHint, ctx)
          : ops.synthExpr(args[1]!, ctx, expectedHint);
      const targetT = elemHint !== undefined && elemHint.kind !== 'never' ? (lub(elemHint, defT) ?? { kind: 'error' as const }) : defT;
      const tu = unwrapType(targetT);
      if (tu.kind !== 'error' && tu.kind !== 'never' && tu.kind !== 'lattice') {
        diag(ctx, 'E205', span, `"${name}" element type must be a lattice, got ${formatSemType(targetT)}.`);
        return { kind: 'error' };
      }
      return targetT;
    }
    case 'count': {
      if (!requireArity(1)) return { kind: 'int' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'set' && t.kind !== 'map') {
        diag(ctx, 'E205', args[0]!.span, `"count" expects Set or Map, got ${formatSemType(t)}.`);
      }
      return { kind: 'int' };
    }
    case 'union_all': {
      if (!requireArity(1)) return { kind: 'error' };
      const colHint = hintUnwrapped?.kind === 'set' ? ({ kind: 'set', elem: hintUnwrapped } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, colHint));
      if (t.kind === 'error') return { kind: 'error' };
      if (t.kind !== 'set' && t.kind !== 'list') {
        diag(ctx, 'E205', args[0]!.span, `"union_all" expects Set<Set<T>> or List<Set<T>>, got ${formatSemType(t)}.`);
        return { kind: 'error' };
      }
      const inner = unwrapType(t.elem);
      if (inner.kind === 'never') return { kind: 'set', elem: { kind: 'never' } };
      if (inner.kind === 'set') return t.elem;
      if (inner.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"union_all" element type must be Set<T>, got ${formatSemType(t.elem)}.`);
      }
      return { kind: 'error' };
    }
    case 'disjoint':
    case 'subset_of': {
      if (!requireArity(2)) return { kind: 'bool' };
      const lEmpty = isEmptyOrAmbiguousExpr(args[0]!, ctx);
      const rEmpty = isEmptyOrAmbiguousExpr(args[1]!, ctx);
      let s1: SemType;
      let s2: SemType;
      if (lEmpty && !rEmpty) {
        s2 = unwrapType(ops.synthExpr(args[1]!, ctx));
        s1 = unwrapType(ops.synthExpr(args[0]!, ctx, s2.kind === 'set' ? s2 : undefined));
      } else {
        s1 = unwrapType(ops.synthExpr(args[0]!, ctx));
        s2 = unwrapType(ops.synthExpr(args[1]!, ctx, s1.kind === 'set' ? s1 : undefined));
      }
      if (s1.kind === 'error' || s2.kind === 'error') return { kind: 'bool' };
      if (s1.kind !== 'set' || s2.kind !== 'set') {
        diag(ctx, 'E205', span, `"${name}" expects two Sets, got ${formatSemType(s1)} and ${formatSemType(s2)}.`);
        return { kind: 'bool' };
      }
      if (lub(s1, s2) === null) {
        diag(ctx, 'E205', span, `Incompatible Set types in "${name}": ${formatSemType(s1)} and ${formatSemType(s2)}.`);
      }
      return { kind: 'bool' };
    }
    case 'to_set': {
      if (!requireArity(1)) return { kind: 'error' };
      const argHint = hintUnwrapped?.kind === 'set' ? ({ kind: 'list', elem: hintUnwrapped.elem } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, argHint));
      if (t.kind === 'list') return { kind: 'set', elem: t.elem };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"to_set" expects List<T>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'to_list': {
      if (!requireArity(1)) return { kind: 'error' };
      const argHint = hintUnwrapped?.kind === 'list' ? ({ kind: 'set', elem: hintUnwrapped.elem } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, argHint));
      if (t.kind === 'set') {
        const elemU = unwrapType(t.elem);
        const isKeyedEntity = elemU.kind === 'entity' && elemU.keyField !== undefined;
        if (
          ctx.enforceToListOrd === true &&
          t.elem.kind !== 'error' &&
          t.elem.kind !== 'never' &&
          !isOrdScalarType(t.elem) &&
          !isKeyedEntity
        ) {
          diag(ctx, 'E327', span, `to_list(${formatSemType(t)}) requires an Ord element type in exported/effect runtime code.`);
        }
        return { kind: 'list', elem: t.elem };
      }
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"to_list" expects Set<T>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'sum': {
      if (!requireArity(1)) return { kind: 'error' };
      const elemHint: SemType =
        hintUnwrapped?.kind === 'duration' ? { kind: 'duration' } : hintUnwrapped?.kind === 'decimal' ? hintUnwrapped : { kind: 'int' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, { kind: 'list', elem: elemHint }));
      if (t.kind === 'error') return { kind: 'error' };
      if (t.kind !== 'set' && t.kind !== 'list') {
        diag(ctx, 'E205', args[0]!.span, `"sum" expects Set or List, got ${formatSemType(t)}.`);
        return { kind: 'error' };
      }
      const eu = unwrapType(t.elem);
      if (eu.kind === 'error') return { kind: 'error' };
      if (eu.kind === 'never') {
        return hintUnwrapped?.kind === 'duration'
          ? { kind: 'duration' }
          : hintUnwrapped?.kind === 'decimal'
            ? { kind: 'decimal', precision: 38, scale: hintUnwrapped.scale }
            : { kind: 'int' };
      }
      if (eu.kind === 'decimal') {
        return { kind: 'decimal', precision: 38, scale: eu.scale };
      }
      const scalar = isIntOrDuration(eu);
      if (scalar === null) {
        diag(ctx, 'E205', args[0]!.span, `"sum" expects elements of Int, Decimal, or Duration, got ${formatSemType(t.elem)}.`);
        return { kind: 'error' };
      }
      return { kind: scalar };
    }
    case 'first':
    case 'last': {
      if (!requireArity(1)) return { kind: 'error' };
      const argHint = hintUnwrapped?.kind === 'option' ? ({ kind: 'list', elem: hintUnwrapped.elem } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, argHint));
      if (t.kind === 'list') return { kind: 'option', elem: t.elem };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"${name}" expects List<T>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'nth': {
      if (!requireArity(2)) return { kind: 'error' };
      const argHint = hintUnwrapped?.kind === 'option' ? ({ kind: 'list', elem: hintUnwrapped.elem } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, argHint));
      ops.checkExpr(args[1]!, { kind: 'int' }, ctx);
      if (t.kind === 'list') return { kind: 'option', elem: t.elem };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"nth" expects List<T>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'slice': {
      if (!requireArity(3)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, hintUnwrapped?.kind === 'list' ? expectedHint : undefined));
      ops.checkExpr(args[1]!, { kind: 'int' }, ctx);
      ops.checkExpr(args[2]!, { kind: 'int' }, ctx);
      if (t.kind === 'list') return { kind: 'list', elem: t.elem };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"slice" expects List<T>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'flatten': {
      if (!requireArity(1)) return { kind: 'error' };
      const argHint = hintUnwrapped?.kind === 'list' ? ({ kind: 'list', elem: hintUnwrapped } satisfies SemType) : undefined;
      const t = unwrapType(ops.synthExpr(args[0]!, ctx, argHint));
      if (t.kind === 'error') return { kind: 'error' };
      if (t.kind !== 'list') {
        diag(ctx, 'E205', args[0]!.span, `"flatten" expects List<List<T>>, got ${formatSemType(t)}.`);
        return { kind: 'error' };
      }
      const inner = unwrapType(t.elem);
      if (inner.kind === 'never') return { kind: 'list', elem: { kind: 'never' } };
      if (inner.kind === 'list') return { kind: 'list', elem: inner.elem };
      if (inner.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"flatten" expects List<List<T>>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'starts_with':
    case 'ends_with': {
      if (!requireArity(2)) return { kind: 'bool' };
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      ops.checkExpr(args[1]!, { kind: 'string' }, ctx);
      return { kind: 'bool' };
    }
    case 'concat_str': {
      if (!requireArity(2)) return { kind: 'string' };
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      ops.checkExpr(args[1]!, { kind: 'string' }, ctx);
      return { kind: 'string' };
    }
    case 'int_to_str': {
      if (!requireArity(1)) return { kind: 'string' };
      ops.checkExpr(args[0]!, { kind: 'int' }, ctx);
      return { kind: 'string' };
    }
    case 'slice_str': {
      if (!requireArity(3)) return { kind: 'string' };
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      ops.checkExpr(args[1]!, { kind: 'int' }, ctx);
      ops.checkExpr(args[2]!, { kind: 'int' }, ctx);
      return { kind: 'string' };
    }
    case 'join_str': {
      if (!requireArity(2)) return { kind: 'string' };
      ops.checkExpr(args[0]!, { kind: 'list', elem: { kind: 'string' } }, ctx);
      ops.checkExpr(args[1]!, { kind: 'string' }, ctx);
      return { kind: 'string' };
    }
    case 'index_of_str': {
      if (args.length !== 2 && args.length !== 3) {
        diag(ctx, 'E205', span, `"index_of_str" expects 2 or 3 arguments, got ${args.length}.`);
        for (const a of args) ops.synthExpr(a, ctx);
        return { kind: 'option', elem: { kind: 'int' } };
      }
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      ops.checkExpr(args[1]!, { kind: 'string' }, ctx);
      if (args[2] !== undefined) ops.checkExpr(args[2], { kind: 'int' }, ctx);
      return { kind: 'option', elem: { kind: 'int' } };
    }
    case 'trim':
    case 'lower_ascii':
    case 'upper_ascii': {
      if (!requireArity(1)) return { kind: 'string' };
      ops.checkExpr(args[0]!, { kind: 'string' }, ctx);
      return { kind: 'string' };
    }
    case 'timestamp_of': {
      if (!requireArity(1)) return { kind: 'timestamp' };
      ops.checkExpr(args[0]!, { kind: 'int' }, ctx);
      return { kind: 'timestamp' };
    }
    case 'duration_of': {
      if (!requireArity(1)) return { kind: 'duration' };
      ops.checkExpr(args[0]!, { kind: 'int' }, ctx);
      return { kind: 'duration' };
    }
    case 'ticks_of': {
      if (!requireArity(1)) return { kind: 'int' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'timestamp' && t.kind !== 'duration') {
        diag(ctx, 'E205', args[0]!.span, `"ticks_of" expects Timestamp or Duration, got ${formatSemType(t)}.`);
      }
      return { kind: 'int' };
    }
    case 'value_of': {
      if (!requireArity(1)) return { kind: 'int' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      const isNumericEnum = (t.kind === 'enum' || t.kind === 'subset' || t.kind === 'lattice') && t.intValues !== undefined;
      if (t.kind !== 'error' && !isNumericEnum) {
        diag(ctx, 'E205', args[0]!.span, `"value_of" expects a numeric enum (: Int), got ${formatSemType(t)}.`);
      }
      return { kind: 'int' };
    }
    case 'values': {
      if (!requireArity(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind === 'map') return { kind: 'set', elem: t.value };
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"values" expects Map<K, V>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    case 'entries': {
      if (!requireArity(1)) return { kind: 'error' };
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind === 'map') {
        return { kind: 'list', elem: { kind: 'tuple', elems: [t.key, t.value] } };
      }
      if (t.kind !== 'error') {
        diag(ctx, 'E205', args[0]!.span, `"entries" expects Map<K, V>, got ${formatSemType(t)}.`);
      }
      return { kind: 'error' };
    }
    default:
      return undefined;
  }
}
