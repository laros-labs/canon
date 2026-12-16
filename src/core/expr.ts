import type { Expr, FieldInit, Outcome } from './ast.ts';
import type { Span } from './diagnostics.ts';
import { checkExprImpl } from './expr/check.ts';
import {
  type CheckContext,
  type SynthOps,
} from './expr/context.ts';
import { checkOutcomeImpl } from './expr/forms.ts';
import { checkPattern } from './expr/patterns.ts';
import { checkRecordFieldsWithOps } from './expr/records.ts';
import { synthExprImpl } from './expr/synth.ts';
import type { SemType } from './types.ts';

export {
  bindLocal,
  checkBuiltinShadowing,
  checkStateAccessAllowed,
  cloneContext,
  diag,
  makeBaseContext,
  qnameText,
  resolveNamedTypeRefForExpr,
  type CheckContext,
  type CheckMode,
  type NarrowingMap,
} from './expr/context.ts';
export { findFreeOuterLocal } from './expr/helpers.ts';
export { extractNonNoneVarNames, narrowCondition } from './expr/narrowing.ts';
export { checkPattern } from './expr/patterns.ts';

const ops: SynthOps = {
  synthExpr: (expr, ctx, expectedHint) => synthExprImpl(expr, ctx, expectedHint, ops),
  checkExpr: (expr, expected, ctx) => checkExprImpl(expr, expected, ctx, ops),
  checkPattern,
};

export function checkExpr(
  expr: Expr,
  expected: SemType,
  ctx: CheckContext,
): SemType {
  return checkExprImpl(expr, expected, ctx, ops);
}

export function synthExpr(
  expr: Expr,
  ctx: CheckContext,
  expectedHint?: SemType,
): SemType {
  return synthExprImpl(expr, ctx, expectedHint, ops);
}

export function checkRecordFields(
  inits: readonly FieldInit[],
  schemaFields: ReadonlyMap<string, SemType>,
  ownerType: SemType,
  span: Span,
  ctx: CheckContext,
): void {
  checkRecordFieldsWithOps(inits, schemaFields, ownerType, span, ctx, ops);
}

export function checkOutcome(
  outcome: Outcome,
  expected: SemType,
  ctx: CheckContext,
): void {
  checkOutcomeImpl(outcome, expected, ctx, ops);
}
