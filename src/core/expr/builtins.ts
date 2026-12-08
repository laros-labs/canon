import type { Expr } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { lookupType, resolveNamedTypeRef } from '../env.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import { checkStdBuiltin } from './builtins-std.ts';
import {
  checkAssumeAtomArea,
  checkStateAccessAllowed,
  clearStateNarrowings,
  cloneContext,
  diag,
  qnameText,
  type CheckContext,
  type SynthOps,
} from './context.ts';
import { findFreeOuterLocal } from './helpers.ts';

export function checkBuiltinOrCall(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType {
  const stdRes = checkStdBuiltin(name, args, span, ctx, ops, expectedHint);
  if (stdRes !== undefined) return stdRes;

  const requireArity = (n: number): boolean => {
    if (args.length !== n) {
      diag(ctx, 'E205', span, `"${name}" expects ${n} argument(s), got ${args.length}.`);
      for (const a of args) ops.synthExpr(a, ctx);
      return false;
    }
    return true;
  };

  switch (name) {
    case 'instances': {
      if (!requireArity(1)) return { kind: 'error' };
      const arg = args[0]!;
      if (arg.kind !== 'ref') {
        diag(ctx, 'E205', arg.span, '"instances(X)" requires an atom or entity type name.');
        ops.synthExpr(arg, ctx);
        return { kind: 'error' };
      }
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : arg.name.segments.length === 1
            ? { name: arg.name.segments[0]!, span: arg.name.span }
            : null;
      if (ref === null) {
        diag(
          ctx,
          'E201',
          arg.span,
          `Invalid type reference "${qnameText(arg.name)}" in instances(...).`,
        );
        return { kind: 'error' };
      }
      const t = resolveNamedTypeRef(ctx.area, ctx.program, ref, ctx.diags);
      if (t.kind === 'error') return { kind: 'error' };
      const tu = unwrapType(t);
      if (tu.kind !== 'atom' && tu.kind !== 'entity') {
        diag(
          ctx,
          'E205',
          arg.span,
          `"instances(X)" requires an atom or entity type, got ${formatSemType(t)}.`,
        );
        return { kind: 'error' };
      }
      if (tu.kind === 'entity') {
        checkStateAccessAllowed(span, ctx, `instances(${tu.name})`);
      } else if (ctx.mode === 'assume') {
        checkAssumeAtomArea(tu, arg.span, ctx);
      }
      return { kind: 'set', elem: t };
    }
    case 'live': {
      if (!requireArity(1)) return { kind: 'bool' };
      checkStateAccessAllowed(span, ctx, 'live(...)');
      const t = unwrapType(ops.synthExpr(args[0]!, ctx));
      if (t.kind !== 'error' && t.kind !== 'entity') {
        diag(
          ctx,
          'E205',
          args[0]!.span,
          `"live(...)" expects an entity value, got ${formatSemType(t)}.`,
        );
      }
      return { kind: 'bool' };
    }
    case 'at': {
      if (!requireArity(2)) return { kind: 'error' };
      if (ctx.inAtState) {
        diag(ctx, 'E218', span, 'Nested "at(s, ...)" calls are not allowed.');
      }
      const sType = ops.synthExpr(args[0]!, ctx);
      if (sType.kind !== 'error' && sType.kind !== 'state') {
        diag(
          ctx,
          'E218',
          args[0]!.span,
          `First argument to "at(s, ...)" must have type "state", got ${formatSemType(sType)}.`,
        );
      }
      const innerCtx = cloneContext(ctx, { inAtState: true });
      return expectedHint !== undefined
        ? ops.checkExpr(args[1]!, expectedHint, innerCtx)
        : ops.synthExpr(args[1]!, innerCtx);
    }
    case 'next': {
      if (!requireArity(1)) return { kind: 'error' };
      ctx.onStateRead?.();
      if (ctx.mode === 'query' || ctx.mode === 'check' || ctx.mode === 'effect') {
        diag(
          ctx,
          'E228',
          span,
          `"next(...)" is not allowed inside "${ctx.mode}"; only actions and step laws may read post-state.`,
        );
      } else {
        if (ctx.inNext) {
          diag(ctx, 'E213', span, 'Nested "next(...)" calls are not allowed.');
        }
        const allowedNext =
          ctx.mode === 'action_return' ||
          (ctx.hasStepQuantifier && (ctx.mode === 'law_reachable' || ctx.mode === 'law_any'));
        if (!allowedNext) {
          diag(
            ctx,
            'E213',
            span,
            '"next(...)" is only valid inside a step law or action return statement.',
          );
        } else if (ctx.mode === 'law_any' && ctx.hasExplicitStateParam && !ctx.inAtState) {
          diag(
            ctx,
            'E218',
            span,
            'Hyperproperty [any] step law must qualify "next(...)" inside at(s, ...).',
          );
        }
      }
      const innerCtx = clearStateNarrowings(ctx, { inNext: true });
      return expectedHint !== undefined
        ? ops.checkExpr(args[0]!, expectedHint, innerCtx)
        : ops.synthExpr(args[0]!, innerCtx);
    }
    case 'once':
    case 'historically': {
      if (!requireArity(1)) return { kind: 'bool' };
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable') {
        diag(
          ctx,
          'E213',
          span,
          `Temporal operator "${name}" is only valid in [reachable] laws.`,
        );
      } else {
        const free = findFreeOuterLocal(args[0]!, ctx.locals, new Set());
        if (free !== null) {
          diag(
            ctx,
            'E213',
            free.span,
            `Temporal operator "${name}" must be a closed state formula (cannot reference outer quantified variable "${free.name}"; move quantification inside "${name}(...)" instead).`,
          );
        }
      }
      const innerCtx = clearStateNarrowings(ctx);
      ops.checkExpr(args[0]!, { kind: 'bool' }, innerCtx);
      return { kind: 'bool' };
    }
    case 'unchanged': {
      if (args.length === 0) {
        diag(
          ctx,
          'E205',
          span,
          '"unchanged(...)" requires at least one entity or state field target.',
        );
        return { kind: 'bool' };
      }
      ctx.onStateRead?.();
      if (ctx.mode !== 'law_reachable' || !ctx.hasStepQuantifier) {
        diag(
          ctx,
          'E213',
          span,
          '"unchanged(...)" is only valid inside a [reachable] step law.',
        );
      }
      for (const a of args) {
        if (a.kind === 'state_field') {
          ops.synthExpr(a, ctx);
        } else if (a.kind === 'ref' && a.name.segments.length <= 2) {
          const tEntry =
            a.name.segments.length === 1
              ? lookupType(ctx.area, a.name.segments[0]!.name)
              : undefined;
          if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'entity') continue;
          const t = unwrapType(ops.synthExpr(a, ctx));
          if (t.kind !== 'error' && t.kind !== 'entity') {
            diag(
              ctx,
              'E205',
              a.span,
              `"unchanged" target must be an entity, entity type, or state field, got ${formatSemType(t)}.`,
            );
          }
        } else {
          const t = unwrapType(ops.synthExpr(a, ctx));
          if (t.kind !== 'error' && t.kind !== 'entity') {
            diag(
              ctx,
              'E205',
              a.span,
              `"unchanged" target must be an entity or state field, got ${formatSemType(t)}.`,
            );
          }
        }
      }
      return { kind: 'bool' };
    }
    default:
      diag(ctx, 'E201', span, `Unknown built-in function "${name}".`);
      for (const a of args) ops.synthExpr(a, ctx);
      return { kind: 'error' };
  }
}
