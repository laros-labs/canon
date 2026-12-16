import type { Expr, Outcome } from '../ast.ts';
import { resolveTypeExpr } from '../env.ts';
import {
  containsNeverType,
  formatSemType,
  lub,
  type SemType,
} from '../types.ts';
import {
  cloneContext,
  diag,
  type CheckContext,
  type SynthOps,
} from './context.ts';

export function checkLetBinding(
  expr: Extract<Expr, { kind: 'let' }>,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  if (expr.type !== undefined) {
    const annT = resolveTypeExpr(ctx.area, ctx.program, expr.type, ctx.diags);
    ops.checkExpr(expr.value, annT, ctx);
    return annT;
  }
  const valT = ops.synthExpr(expr.value, ctx);
  if (valT.kind !== 'error' && containsNeverType(valT)) {
    diag(
      ctx,
      'E208',
      expr.value.span,
      `Cannot infer complete type for "${expr.name.name}" (${formatSemType(valT)}); add a type annotation.`,
    );
    return { kind: 'error' };
  }
  return valT;
}

export function checkMatchExpr(
  expr: Extract<Expr, { kind: 'match' }>,
  expected: SemType | undefined,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  const scrT = ops.synthExpr(expr.scrutinee, ctx);
  if (scrT.kind !== 'error') {
    ctx.onMatchExpr?.(expr, scrT);
  }
  let resultType: SemType = expected ?? { kind: 'never' };

  for (const arm of expr.arms) {
    const armCtx = cloneContext(ctx);
    const bindings = ops.checkPattern(arm.pattern, scrT, armCtx);
    let nextNonNone: Set<string> | undefined;
    for (const [bName, bType] of bindings) {
      if (ctx.locals.has(bName)) {
        diag(
          armCtx,
          'E202',
          arm.pattern.span,
          `Match binder "${bName}" shadows an existing local binding.`,
        );
      }
      for (const pk of [...armCtx.narrowedPaths.keys()]) {
        if (pk === `v:${bName}` || pk.startsWith(`v:${bName}.`)) {
          armCtx.narrowedPaths.delete(pk);
        }
      }
      if (armCtx.nonNoneOptionVars?.has(bName)) {
        nextNonNone ??= new Set(armCtx.nonNoneOptionVars);
        nextNonNone.delete(bName);
      }
      armCtx.locals.set(bName, bType);
    }
    if (nextNonNone !== undefined) {
      (armCtx as { nonNoneOptionVars?: ReadonlySet<string> }).nonNoneOptionVars = nextNonNone;
    }

    if (expected !== undefined && expected.kind !== 'error') {
      ops.checkExpr(arm.expr, expected, armCtx);
    } else {
      const armT = ops.synthExpr(arm.expr, armCtx);
      const joined = lub(resultType, armT);
      if (joined === null) {
        diag(
          armCtx,
          'E205',
          arm.expr.span,
          `Incompatible match arm type: expected ${formatSemType(resultType)}, got ${formatSemType(armT)}.`,
        );
        resultType = { kind: 'error' };
      } else {
        resultType = joined;
      }
    }
  }
  return resultType;
}

export function checkOutcomeImpl(
  outcome: Outcome,
  expected: SemType,
  ctx: CheckContext,
  ops: SynthOps,
): void {
  if (outcome.kind === 'hole') {
    diag(
      ctx,
      'E305',
      outcome.span,
      outcome.question !== undefined
        ? `Open question: ${outcome.question.value}`
        : 'Open question hole "?" requires resolution before verification.',
    );
    return;
  }
  ops.checkExpr(outcome.expr, expected, ctx);
}
