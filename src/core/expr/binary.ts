import type { Expr } from '../ast.ts';
import { containsNeverType, formatSemType, isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import { checkDecimalBinaryOp } from '../checker/decimal-check.ts';
import { diag, type CheckContext, type SynthOps } from './context.ts';
import { isEmptyOrAmbiguousExpr, shareParentEnum, tryResolveSubsetOrEnumRef } from './helpers.ts';
import { narrowCondition } from './narrowing.ts';

export function synthBinaryExpr(expr: Extract<Expr, { kind: 'binary' }>, ctx: CheckContext, ops: SynthOps): SemType {
  switch (expr.op) {
    case 'and': {
      ops.checkExpr(expr.left, { kind: 'bool' }, ctx);
      const narrowed = narrowCondition(expr.left, ctx).thenCtx;
      ops.checkExpr(expr.right, { kind: 'bool' }, narrowed);
      return { kind: 'bool' };
    }
    case 'or': {
      ops.checkExpr(expr.left, { kind: 'bool' }, ctx);
      ops.checkExpr(expr.right, { kind: 'bool' }, ctx);
      return { kind: 'bool' };
    }
    case 'implies': {
      ops.checkExpr(expr.left, { kind: 'bool' }, ctx);
      const narrowed = narrowCondition(expr.left, ctx).thenCtx;
      ops.checkExpr(expr.right, { kind: 'bool' }, narrowed);
      return { kind: 'bool' };
    }

    case '==':
    case '!=': {
      const leftUnknown = isEmptyOrAmbiguousExpr(expr.left, ctx);
      const rightUnknown = isEmptyOrAmbiguousExpr(expr.right, ctx);
      let lt: SemType;
      let rt: SemType;
      if (leftUnknown && !rightUnknown) {
        rt = ops.synthExpr(expr.right, ctx);
        const hint = rt.kind !== 'error' && rt.kind !== 'never' && !containsNeverType(rt) ? rt : undefined;
        lt = ops.synthExpr(expr.left, ctx, hint);
      } else {
        lt = ops.synthExpr(expr.left, ctx);
        const hint = lt.kind !== 'error' && lt.kind !== 'never' && !containsNeverType(lt) ? lt : undefined;
        rt = ops.synthExpr(expr.right, ctx, hint);
      }
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'bool' };
      const ult = unwrapType(lt);
      const urt = unwrapType(rt);
      const anyResultCompat = (ult.kind === 'any_result' && urt.kind === 'result') || (urt.kind === 'any_result' && ult.kind === 'result');
      const decimalCompat = ult.kind === 'decimal' && urt.kind === 'decimal';
      if (!anyResultCompat && !decimalCompat && lub(lt, rt) === null) {
        diag(ctx, 'E205', expr.span, `Cannot compare incompatible types ${formatSemType(lt)} and ${formatSemType(rt)}.`);
      }
      return { kind: 'bool' };
    }

    case '<':
    case '<=':
    case '>':
    case '>=': {
      const lt = unwrapType(ops.synthExpr(expr.left, ctx));
      const rt = unwrapType(
        ops.synthExpr(
          expr.right,
          ctx,
          lt.kind === 'lattice' ||
            ((lt.kind === 'enum' || lt.kind === 'subset') && lt.intValues !== undefined) ||
            (lt.kind === 'set' && lt.elem.kind !== 'never')
            ? lt
            : undefined,
        ),
      );
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'bool' };
      const lIsInt = lt.kind === 'int' || (lt.kind === 'refined' && lt.base === 'int');
      const rIsInt = rt.kind === 'int' || (rt.kind === 'refined' && rt.base === 'int');
      if (lIsInt && rIsInt) return { kind: 'bool' };
      if (lt.kind === 'decimal' && rt.kind === 'decimal') return { kind: 'bool' };
      if (lt.kind === 'bytes' && rt.kind === 'bytes') return { kind: 'bool' };
      if ((lt.kind === 'timestamp' && rt.kind === 'timestamp') || (lt.kind === 'duration' && rt.kind === 'duration')) {
        return { kind: 'bool' };
      }
      if (lt.kind === 'lattice' && rt.kind === 'lattice' && lt.area === rt.area && lt.name === rt.name) {
        return { kind: 'bool' };
      }
      const numEnumOwner = (t: SemType): { area: string; name: string } | undefined => {
        if (t.kind === 'enum' && t.intValues !== undefined) return { area: t.area, name: t.name };
        if (t.kind === 'subset' && t.intValues !== undefined) return t.parentEnum;
        return undefined;
      };
      const lo = numEnumOwner(lt);
      const ro = numEnumOwner(rt);
      if (lo !== undefined && ro !== undefined && lo.area === ro.area && lo.name === ro.name) {
        return { kind: 'bool' };
      }
      if (lt.kind === 'set' && rt.kind === 'set' && lub(lt, rt) !== null) {
        return { kind: 'bool' };
      }
      diag(
        ctx,
        'E205',
        expr.span,
        `Operator "${expr.op}" requires Int, Decimal, Bytes, Timestamp, Duration, same-type lattice, or compatible Set operands, got ${formatSemType(lt)} and ${formatSemType(rt)}.`,
      );
      return { kind: 'bool' };
    }

    case '+':
    case '-':
    case '*':
    case 'div':
    case 'mod': {
      const lt = unwrapType(ops.synthExpr(expr.left, ctx));
      const rt = unwrapType(ops.synthExpr(expr.right, ctx));
      if (lt.kind === 'error' || rt.kind === 'error') {
        return lt.kind === 'timestamp' || rt.kind === 'timestamp'
          ? { kind: 'timestamp' }
          : lt.kind === 'duration' || rt.kind === 'duration'
            ? { kind: 'duration' }
            : { kind: 'int' };
      }
      const lIsInt = lt.kind === 'int' || (lt.kind === 'refined' && lt.base === 'int');
      const rIsInt = rt.kind === 'int' || (rt.kind === 'refined' && rt.base === 'int');
      if (lIsInt && rIsInt) return { kind: 'int' };
      const decRes = checkDecimalBinaryOp(expr.op, lt, rt, expr.span, ctx);
      if (decRes !== null) return decRes;

      if (expr.op === '+') {
        if ((lt.kind === 'timestamp' && rt.kind === 'duration') || (lt.kind === 'duration' && rt.kind === 'timestamp')) {
          return { kind: 'timestamp' };
        }
        if (lt.kind === 'duration' && rt.kind === 'duration') {
          return { kind: 'duration' };
        }
      } else if (expr.op === '-') {
        if (lt.kind === 'timestamp' && rt.kind === 'duration') return { kind: 'timestamp' };
        if (lt.kind === 'timestamp' && rt.kind === 'timestamp') return { kind: 'duration' };
        if (lt.kind === 'duration' && rt.kind === 'duration') return { kind: 'duration' };
      } else if (expr.op === '*' || expr.op === 'div') {
        if (lt.kind === 'duration' && rIsInt) return { kind: 'duration' };
      }

      diag(ctx, 'E205', expr.span, `Operator "${expr.op}" cannot be applied to ${formatSemType(lt)} and ${formatSemType(rt)}.`);
      return { kind: 'error' };
    }

    case '..': {
      ops.checkExpr(expr.left, { kind: 'int' }, ctx);
      ops.checkExpr(expr.right, { kind: 'int' }, ctx);
      diag(ctx, 'E205', expr.span, 'Range ".." is only valid inside type bounds "(...)".');
      return { kind: 'error' };
    }

    case 'in':
    case 'not in': {
      if (expr.right.kind === 'ref' && expr.right.name.segments.length <= 2) {
        const subRes = tryResolveSubsetOrEnumRef(ctx, expr.right.name);
        if (subRes.errorCode !== undefined) {
          diag(ctx, subRes.errorCode, expr.right.span, subRes.error!);
          ops.synthExpr(expr.left, ctx);
          return { kind: 'bool' };
        }
        if (subRes.type !== undefined) {
          const lt = ops.synthExpr(expr.left, ctx, subRes.type);
          if (lt.kind !== 'error' && !shareParentEnum(lt, subRes.type)) {
            diag(
              ctx,
              'E205',
              expr.span,
              `Left operand of "${expr.op} ${formatSemType(subRes.type)}" must share its parent enum, got ${formatSemType(lt)}.`,
            );
          }
          return { kind: 'bool' };
        }
      }
      const rt = unwrapType(ops.synthExpr(expr.right, ctx));
      const elemHint = rt.kind === 'set' || rt.kind === 'list' ? rt.elem : rt.kind === 'map' ? rt.key : undefined;
      const lt = ops.synthExpr(
        expr.left,
        ctx,
        elemHint !== undefined && elemHint.kind !== 'never' && elemHint.kind !== 'error' ? elemHint : undefined,
      );
      if (rt.kind === 'error' || lt.kind === 'error') return { kind: 'bool' };
      if (rt.kind === 'set' || rt.kind === 'list') {
        if (rt.elem.kind !== 'never' && !isSubtype(lt, rt.elem) && lub(lt, rt.elem) === null) {
          diag(ctx, 'E205', expr.left.span, `Element type ${formatSemType(lt)} is incompatible with ${formatSemType(rt)}.`);
        }
      } else if (rt.kind === 'map') {
        if (rt.key.kind !== 'never' && !isSubtype(lt, rt.key) && lub(lt, rt.key) === null) {
          diag(ctx, 'E205', expr.left.span, `Key type ${formatSemType(lt)} is incompatible with ${formatSemType(rt)}.`);
        }
      } else {
        diag(
          ctx,
          'E205',
          expr.right.span,
          `Right side of "${expr.op}" must be a Set, List, Map, or subset type, got ${formatSemType(rt)}.`,
        );
      }
      return { kind: 'bool' };
    }

    case 'union':
    case 'inter':
    case 'diff': {
      const leftUnknown = isEmptyOrAmbiguousExpr(expr.left, ctx);
      const rightUnknown = isEmptyOrAmbiguousExpr(expr.right, ctx);
      let lt: SemType;
      let rt: SemType;
      if (leftUnknown && !rightUnknown) {
        rt = unwrapType(ops.synthExpr(expr.right, ctx));
        lt = unwrapType(ops.synthExpr(expr.left, ctx, rt.kind === 'set' && rt.elem.kind !== 'never' ? rt : undefined));
      } else {
        lt = unwrapType(ops.synthExpr(expr.left, ctx));
        rt = unwrapType(ops.synthExpr(expr.right, ctx, lt.kind === 'set' && lt.elem.kind !== 'never' ? lt : undefined));
      }
      if (lt.kind === 'error' || rt.kind === 'error') return { kind: 'error' };
      if (lt.kind !== 'set') {
        diag(ctx, 'E205', expr.left.span, `Set operator "${expr.op}" requires Set, got ${formatSemType(lt)}.`);
        return { kind: 'error' };
      }
      if (rt.kind !== 'set') {
        diag(ctx, 'E205', expr.right.span, `Set operator "${expr.op}" requires Set, got ${formatSemType(rt)}.`);
        return { kind: 'error' };
      }
      const joined = lub(lt, rt);
      if (joined === null) {
        diag(ctx, 'E205', expr.span, `Incompatible Set types for "${expr.op}": ${formatSemType(lt)} and ${formatSemType(rt)}.`);
        return { kind: 'error' };
      }
      return joined;
    }
  }
}
