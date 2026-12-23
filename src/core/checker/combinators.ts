import type { Expr, LambdaParam } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import { resolveTypeExpr } from '../env.ts';
import { cloneContext, diag, type CheckContext, type SynthOps } from '../expr/context.ts';
import { containsNeverType, formatSemType, isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import { isEqType, isKeyableType, isOrdScalarType } from './decimal-check.ts';

export const LIST_COMBINATOR_NAMES: ReadonlySet<string> = new Set([
  'list_map',
  'list_filter',
  'list_flat_map',
  'list_fold',
  'list_any',
  'list_all',
  'list_count',
  'list_find',
  'list_partition',
  'list_dedup_by',
  'list_group_by',
  'list_take',
  'list_sort_by',
  'list_min_by',
  'list_max_by',
]);

function checkSortKeyComponent(expr: Expr, ctx: CheckContext, ops: SynthOps): SemType {
  if (expr.kind === 'paren') return checkSortKeyComponent(expr.inner, ctx, ops);
  if (expr.kind === 'call' && expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1) {
    const fnName = expr.callee.name.segments[0]!.name;
    if (fnName === 'asc' || fnName === 'desc') {
      if (expr.args.length !== 1) {
        diag(ctx, 'E205', expr.span, `"${fnName}" expects 1 argument, got ${expr.args.length}.`);
        for (const a of expr.args) ops.synthExpr(a, ctx);
        return { kind: 'error' };
      }
      const innerT = ops.synthExpr(expr.args[0]!, ctx);
      if (innerT.kind !== 'error' && !isOrdScalarType(innerT)) {
        diag(ctx, 'E325', expr.args[0]!.span, `Sort key type ${formatSemType(innerT)} does not satisfy Ord.`);
        return { kind: 'error' };
      }
      return innerT;
    }
  }
  const t = ops.synthExpr(expr, ctx);
  if (t.kind !== 'error' && !isOrdScalarType(t)) {
    diag(ctx, 'E325', expr.span, `Sort key type ${formatSemType(t)} does not satisfy Ord.`);
    return { kind: 'error' };
  }
  return t;
}

function checkSortKeyExpr(expr: Expr, ctx: CheckContext, ops: SynthOps): SemType {
  if (expr.kind === 'paren') return checkSortKeyExpr(expr.inner, ctx, ops);
  if (expr.kind === 'tuple_lit') {
    const elems = expr.elements.map(el => checkSortKeyComponent(el, ctx, ops));
    return { kind: 'tuple', elems };
  }
  return checkSortKeyComponent(expr, ctx, ops);
}

function bindLambdaParams(
  params: readonly LambdaParam[],
  expectedTypes: readonly SemType[],
  span: Span,
  ctx: CheckContext,
  combinatorName: string,
): CheckContext | null {
  if (params.length !== expectedTypes.length) {
    diag(ctx, 'E205', span, `"${combinatorName}" lambda expects ${expectedTypes.length} parameter(s), got ${params.length}.`);
    return null;
  }
  const innerCtx = cloneContext(ctx, { inCombinatorLambda: true });
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    let bindType = expectedTypes[i]!;
    if (p.type !== undefined) {
      const annT = resolveTypeExpr(ctx.area, ctx.program, p.type, ctx.diags);
      if (bindType.kind !== 'error' && annT.kind !== 'error' && !isSubtype(bindType, annT) && !isSubtype(annT, bindType)) {
        diag(ctx, 'E205', p.span, `Lambda parameter "${p.name.name}" annotation ${formatSemType(annT)} disagrees with ${formatSemType(bindType)}.`);
      }
      bindType = annT;
    }
    innerCtx.locals.set(p.name.name, bindType);
  }
  return innerCtx;
}

function expectLambdaArg(expr: Expr, ctx: CheckContext, combinatorName: string): Extract<Expr, { kind: 'lambda' }> | null {
  if (expr.kind === 'paren') return expectLambdaArg(expr.inner, ctx, combinatorName);
  if (expr.kind !== 'lambda') {
    diag(ctx, 'E205', expr.span, `"${combinatorName}" expects a lambda "fn(...) => ..." argument.`);
    return null;
  }
  return expr;
}

function checkListReceiver(
  xsExpr: Expr,
  ctx: CheckContext,
  ops: SynthOps,
  combinatorName: string,
  requiresKnownElem: boolean,
  expectedHint?: SemType,
): SemType | null {
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  const listHint =
    combinatorName === 'list_filter' || combinatorName === 'list_take' || combinatorName === 'list_sort_by' || combinatorName === 'list_dedup_by'
      ? hintU?.kind === 'list'
        ? hintU
        : undefined
      : undefined;
  const xt = unwrapType(ops.synthExpr(xsExpr, ctx, listHint));
  if (xt.kind === 'error') return { kind: 'error' };
  if (xt.kind !== 'list') {
    diag(ctx, 'E205', xsExpr.span, `"${combinatorName}" first argument must be a List, got ${formatSemType(xt)}.`);
    return null;
  }
  if (requiresKnownElem && (xt.elem.kind === 'never' || containsNeverType(xt.elem))) {
    diag(
      ctx,
      'E323',
      xsExpr.span,
      `Cannot infer element type for "${combinatorName}" receiver before checking lambda body; add a type annotation.`,
    );
    return null;
  }
  return xt.elem;
}

export function checkCombinatorBuiltin(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType | undefined {
  if (name === 'asc' || name === 'desc') {
    diag(ctx, 'E326', span, `"${name}(...)" is only valid inside a list_sort_by key lambda.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  if (!LIST_COMBINATOR_NAMES.has(name)) return undefined;

  if (name === 'list_take') {
    if (args.length !== 2) {
      diag(ctx, 'E205', span, `"list_take" expects 2 argument(s), got ${args.length}.`);
      for (const a of args) ops.synthExpr(a, ctx);
      return { kind: 'error' };
    }
    const elem = checkListReceiver(args[0]!, ctx, ops, name, false, expectedHint);
    ops.checkExpr(args[1]!, { kind: 'int' }, ctx);
    return elem === null ? { kind: 'error' } : { kind: 'list', elem };
  }

  if (name === 'list_fold') {
    if (args.length !== 3) {
      diag(ctx, 'E205', span, `"list_fold" expects 3 argument(s), got ${args.length}.`);
      for (const a of args) ops.synthExpr(a, ctx);
      return { kind: 'error' };
    }
    const elem = checkListReceiver(args[0]!, ctx, ops, name, true);
    const accInitT = ops.synthExpr(args[1]!, ctx, expectedHint);
    const lam = expectLambdaArg(args[2]!, ctx, name);
    if (elem === null || lam === null) return { kind: 'error' };
    const innerCtx = bindLambdaParams(lam.params, [accInitT, elem], lam.span, ctx, name);
    if (innerCtx === null) return { kind: 'error' };
    const stepT = ops.synthExpr(lam.body, innerCtx, accInitT);
    if (accInitT.kind === 'error' || stepT.kind === 'error') return { kind: 'error' };
    const accU = unwrapType(accInitT);
    const stepU = unwrapType(stepT);
    if (accU.kind === 'decimal' && stepU.kind === 'decimal' && accU.scale === stepU.scale) {
      return { kind: 'decimal', precision: Math.max(accU.precision, stepU.precision), scale: accU.scale };
    }
    if (!isSubtype(stepT, accInitT)) {
      const joined = lub(accInitT, stepT);
      if (joined === null) {
        diag(
          ctx,
          'E205',
          lam.body.span,
          `list_fold lambda return type ${formatSemType(stepT)} is incompatible with accumulator type ${formatSemType(accInitT)}.`,
        );
        return { kind: 'error' };
      }
      return joined;
    }
    return accInitT;
  }

  if (args.length !== 2) {
    diag(ctx, 'E205', span, `"${name}" expects 2 argument(s), got ${args.length}.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }

  const elem = checkListReceiver(args[0]!, ctx, ops, name, true, expectedHint);
  const lam = expectLambdaArg(args[1]!, ctx, name);
  if (elem === null || lam === null) return { kind: 'error' };
  const innerCtx = bindLambdaParams(lam.params, [elem], lam.span, ctx, name);
  if (innerCtx === null) return { kind: 'error' };

  switch (name) {
    case 'list_map': {
      const b = ops.synthExpr(lam.body, innerCtx);
      return { kind: 'list', elem: b };
    }
    case 'list_filter': {
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'list', elem };
    }
    case 'list_flat_map': {
      const b = unwrapType(ops.synthExpr(lam.body, innerCtx));
      if (b.kind === 'error') return { kind: 'error' };
      if (b.kind !== 'list') {
        diag(ctx, 'E205', lam.body.span, `list_flat_map lambda must return a List, got ${formatSemType(b)}.`);
        return { kind: 'error' };
      }
      return b;
    }
    case 'list_any':
    case 'list_all':
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'bool' };
    case 'list_count':
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'int' };
    case 'list_find':
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'option', elem };
    case 'list_partition':
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'tuple', elems: [{ kind: 'list', elem }, { kind: 'list', elem }] };
    case 'list_dedup_by': {
      const k = ops.synthExpr(lam.body, innerCtx);
      if (k.kind !== 'error' && !isEqType(k)) {
        diag(ctx, 'E324', lam.body.span, `list_dedup_by key type ${formatSemType(k)} does not satisfy Eq.`);
        return { kind: 'error' };
      }
      return { kind: 'list', elem };
    }
    case 'list_group_by': {
      const k = ops.synthExpr(lam.body, innerCtx);
      if (k.kind !== 'error' && (!isEqType(k) || !isKeyableType(k))) {
        diag(ctx, 'E324', lam.body.span, `list_group_by key type ${formatSemType(k)} does not satisfy Eq & Keyable.`);
        return { kind: 'error' };
      }
      return { kind: 'map', key: k, value: { kind: 'list', elem } };
    }
    case 'list_sort_by': {
      checkSortKeyExpr(lam.body, innerCtx, ops);
      return { kind: 'list', elem };
    }
    case 'list_min_by':
    case 'list_max_by': {
      const k = ops.synthExpr(lam.body, innerCtx);
      if (k.kind !== 'error' && !isOrdScalarType(k)) {
        diag(ctx, 'E325', lam.body.span, `${name} key type ${formatSemType(k)} does not satisfy Ord.`);
        return { kind: 'error' };
      }
      return { kind: 'option', elem };
    }
    default:
      return undefined;
  }
}
