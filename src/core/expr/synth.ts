import type { Expr } from '../ast.ts';
import { ctorType, resolveConstructor } from '../env.ts';
import {
  containsNeverType,
  formatSemType,
  lub,
  unwrapType,
  type SemType,
} from '../types.ts';
import { synthBinaryExpr } from './binary.ts';
import { checkBuiltinOrCall } from './builtins.ts';
import { synthCallExpr } from './calls.ts';
import {
  bindLocal,
  checkAssumeAtomArea,
  checkStateAccessAllowed,
  cloneContext,
  diag,
  qnameText,
  recordLabel,
  type CheckContext,
  type SynthOps,
} from './context.ts';
import { checkLetBinding, checkMatchExpr } from './forms.ts';
import {
  inferCollectionElemFromItems,
  pathKeyForExpr,
} from './helpers.ts';
import { narrowCondition } from './narrowing.ts';
import {
  synthFieldExpr,
  synthRecordLitExpr,
  synthWithExpr,
} from './records.ts';

export function synthExprImpl(
  expr: Expr,
  ctx: CheckContext,
  expectedHint: SemType | undefined,
  ops: SynthOps,
): SemType {
  switch (expr.kind) {
    case 'int':
      return { kind: 'int' };
    case 'string':
      return { kind: 'string' };
    case 'bool':
      return { kind: 'bool' };
    case 'unit':
      return { kind: 'unit' };
    case 'none':
      return { kind: 'option', elem: { kind: 'never' } };
    case 'self': {
      if (ctx.selfType !== undefined) {
        return ctx.selfType;
      }
      diag(ctx, 'E201', expr.span, '"self" is only valid inside "where" type refinements.');
      return { kind: 'error' };
    }
    case 'unchanged_all': {
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable' || !ctx.hasStepQuantifier) {
        diag(
          ctx,
          'E213',
          expr.span,
          '"unchanged_all" is only valid inside a [reachable] step law.',
        );
      }
      return { kind: 'bool' };
    }
    case 'state_field': {
      checkStateAccessAllowed(expr.span, ctx, `state.${expr.field.name}`);
      const sf = ctx.area.stateFields.get(expr.field.name);
      if (sf === undefined) {
        diag(
          ctx,
          'E201',
          expr.field.span,
          `Unknown state field "${expr.field.name}" in area "${ctx.area.areaName}".`,
        );
        return { kind: 'error' };
      }
      const pk = pathKeyForExpr(expr);
      return (pk !== null ? ctx.narrowedPaths.get(pk) : undefined) ?? sf.type;
    }

    case 'ref': {
      const pk = pathKeyForExpr(expr);
      if (pk !== null) {
        const narrowed = ctx.narrowedPaths.get(pk);
        if (narrowed !== undefined) return narrowed;
      }
      if (expr.name.segments.length === 1) {
        const name = expr.name.segments[0]!.name;
        const localT = ctx.locals.get(name);
        if (localT !== undefined) {
          const u = unwrapType(localT);
          if (ctx.mode === 'assume' && u.kind === 'atom') {
            checkAssumeAtomArea(u, expr.span, ctx);
          }
          return localT;
        }
      }
      const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, expectedHint);
      if (ctor.entry !== undefined) {
        if (ctor.entry.kind === 'union_variant' && ctor.entry.argTypes.length > 0) {
          diag(
            ctx,
            'E205',
            expr.span,
            `Union variant "${ctor.entry.name}" expects ${ctor.entry.argTypes.length} argument(s).`,
          );
          return { kind: 'error' };
        }
        return ctorType(ctor.entry);
      }
      if (ctor.code === 'E504') {
        diag(ctx, 'E504', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      if (ctor.ambiguous) {
        diag(ctx, 'E204', expr.span, ctor.error!);
        return { kind: 'error' };
      }
      diag(
        ctx,
        'E201',
        expr.span,
        ctor.error ?? `Unresolved identifier "${qnameText(expr.name)}".`,
      );
      return { kind: 'error' };
    }

    case 'paren':
      return synthExprImpl(expr.inner, ctx, expectedHint, ops);

    case 'labeled': {
      recordLabel(expr.label, ctx);
      return synthExprImpl(expr.expr, ctx, expectedHint, ops);
    }

    case 'builtin':
      return checkBuiltinOrCall(expr.name, expr.args, expr.span, ctx, ops, expectedHint);

    case 'call':
      return synthCallExpr(expr, ctx, ops, expectedHint);

    case 'field':
      return synthFieldExpr(expr, ctx, ops);

    case 'record_lit':
      return synthRecordLitExpr(expr, ctx, ops);

    case 'with':
      return synthWithExpr(expr, ctx, ops);

    case 'set_lit': {
      const probeElem = inferCollectionElemFromItems(expr.elements, ctx, expectedHint);
      let elemT: SemType = { kind: 'never' };
      for (const el of expr.elements) {
        const t = synthExprImpl(el, ctx, probeElem, ops);
        const j = lub(elemT, t);
        if (j === null) {
          diag(
            ctx,
            'E205',
            el.span,
            `Set elements have incompatible types: ${formatSemType(elemT)} and ${formatSemType(t)}.`,
          );
          elemT = { kind: 'error' };
        } else {
          elemT = j;
        }
      }
      return { kind: 'set', elem: elemT };
    }

    case 'list_lit': {
      const probeElem = inferCollectionElemFromItems(expr.elements, ctx, expectedHint);
      let elemT: SemType = { kind: 'never' };
      for (const el of expr.elements) {
        const t = synthExprImpl(el, ctx, probeElem, ops);
        const j = lub(elemT, t);
        if (j === null) {
          diag(
            ctx,
            'E205',
            el.span,
            `List elements have incompatible types: ${formatSemType(elemT)} and ${formatSemType(t)}.`,
          );
          elemT = { kind: 'error' };
        } else {
          elemT = j;
        }
      }
      return { kind: 'list', elem: elemT };
    }

    case 'map_of': {
      let kT: SemType = { kind: 'never' };
      let vT: SemType = { kind: 'never' };
      for (const e of expr.entries) {
        const ek = synthExprImpl(e.key, ctx, undefined, ops);
        const ev = synthExprImpl(e.value, ctx, undefined, ops);
        const jk = lub(kT, ek);
        const jv = lub(vT, ev);
        if (jk === null) {
          diag(
            ctx,
            'E205',
            e.key.span,
            `Incompatible map key types: ${formatSemType(kT)} and ${formatSemType(ek)}.`,
          );
          kT = { kind: 'error' };
        } else {
          kT = jk;
        }
        if (jv === null) {
          diag(
            ctx,
            'E205',
            e.value.span,
            `Incompatible map value types: ${formatSemType(vT)} and ${formatSemType(ev)}.`,
          );
          vT = { kind: 'error' };
        } else {
          vT = jv;
        }
      }
      return { kind: 'map', key: kT, value: vT };
    }

    case 'list_comp': {
      const srcT = unwrapType(synthExprImpl(expr.iter, ctx, undefined, ops));
      let itemT: SemType = { kind: 'error' };
      if (srcT.kind === 'list' || srcT.kind === 'set') {
        itemT = srcT.elem;
      } else if (srcT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          expr.iter.span,
          `List comprehension source must be a List or Set, got ${formatSemType(srcT)}.`,
        );
      }
      const compCtx = cloneContext(ctx);
      bindLocal(compCtx, expr.item, itemT, 'Comprehension variable');
      let bodyCtx = compCtx;
      if (expr.where !== undefined) {
        ops.checkExpr(expr.where, { kind: 'bool' }, compCtx);
        bodyCtx = narrowCondition(expr.where, compCtx).thenCtx;
      }
      const elemT = synthExprImpl(expr.expr, bodyCtx, undefined, ops);
      return { kind: 'list', elem: elemT };
    }

    case 'unary': {
      if (expr.op === 'not') {
        ops.checkExpr(expr.operand, { kind: 'bool' }, ctx);
        return { kind: 'bool' };
      }
      const opT = unwrapType(synthExprImpl(expr.operand, ctx, undefined, ops));
      if (opT.kind !== 'error' && opT.kind !== 'int' && !(opT.kind === 'refined' && opT.base === 'int')) {
        diag(
          ctx,
          'E205',
          expr.operand.span,
          `Unary "-" requires Int, got ${formatSemType(opT)}.`,
        );
        return { kind: 'error' };
      }
      return { kind: 'int' };
    }

    case 'binary':
      return synthBinaryExpr(expr, ctx, ops);

    case 'quantified': {
      const iterT = unwrapType(synthExprImpl(expr.iter, ctx, undefined, ops));
      let domT: SemType = { kind: 'error' };
      if (iterT.kind === 'set' || iterT.kind === 'list') {
        domT = iterT.elem;
      } else if (iterT.kind !== 'error') {
        diag(
          ctx,
          'E205',
          expr.iter.span,
          `Quantifier domain must be a Set or List, got ${formatSemType(iterT)}.`,
        );
      }
      const qCtx = cloneContext(ctx);
      bindLocal(qCtx, expr.item, domT, 'Quantified variable');
      ops.checkExpr(expr.body, { kind: 'bool' }, qCtx);
      return { kind: 'bool' };
    }

    case 'if': {
      ops.checkExpr(expr.cond, { kind: 'bool' }, ctx);
      const { thenCtx, elseCtx } = narrowCondition(expr.cond, ctx);
      const t1 = synthExprImpl(expr.thenExpr, thenCtx, expectedHint, ops);
      const t2 = synthExprImpl(
        expr.elseExpr,
        elseCtx,
        expectedHint ??
          (t1.kind !== 'error' && t1.kind !== 'never' && !containsNeverType(t1) ? t1 : undefined),
        ops,
      );
      const joined = lub(t1, t2);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          expr.span,
          `Incompatible "if" branch types: ${formatSemType(t1)} and ${formatSemType(t2)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }

    case 'let': {
      const valT = checkLetBinding(expr, ctx, ops);
      const bodyCtx = cloneContext(ctx);
      bindLocal(bodyCtx, expr.name, valT, 'Local variable');
      return synthExprImpl(expr.body, bodyCtx, expectedHint, ops);
    }

    case 'match':
      return checkMatchExpr(expr, expectedHint, ctx, ops);
  }
}
