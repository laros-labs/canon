import type { Expr, LambdaParam } from '../ast.ts';
import { decimalFoldClosed, foldAccRecheckPolicy } from '../canon_core.rules.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr } from '../env.ts';
import { cloneContext, diag, type CheckContext, type SynthOps } from '../expr/context.ts';
import { someSemType } from '../type-walk.ts';
import { containsNeverType, formatSemType, isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import { isDecimalType, isEqType, isKeyableType, isOrdScalarType } from './decimal-check.ts';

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

export type CompositeDecimalFoldClosure =
  | { readonly kind: 'ok' }
  | {
      readonly kind: 'scale_mismatch' | 'e329';
      readonly accDec: Extract<SemType, { kind: 'decimal' }>;
      readonly stepDec: Extract<SemType, { kind: 'decimal' }>;
    };

export function checkCompositeDecimalFoldClosure(
  acc: SemType,
  step: SemType,
  visited: Set<string> = new Set(),
): CompositeDecimalFoldClosure {
  const accU = unwrapType(acc);
  const stepU = unwrapType(step);
  if (accU.kind === 'decimal' && stepU.kind === 'decimal') {
    const closure = decimalFoldClosed(accU.precision, accU.scale, stepU.precision, stepU.scale);
    if (closure === 'fold_reject_scale_mismatch') return { kind: 'scale_mismatch', accDec: accU, stepDec: stepU };
    if (closure === 'fold_reject_e329') return { kind: 'e329', accDec: accU, stepDec: stepU };
    return { kind: 'ok' };
  }
  if (accU.kind === 'tuple' && stepU.kind === 'tuple' && accU.elems.length === stepU.elems.length) {
    for (let i = 0; i < accU.elems.length; i++) {
      const r = checkCompositeDecimalFoldClosure(accU.elems[i]!, stepU.elems[i]!, visited);
      if (r.kind !== 'ok') return r;
    }
    return { kind: 'ok' };
  }
  if (
    (accU.kind === 'option' && stepU.kind === 'option') ||
    (accU.kind === 'list' && stepU.kind === 'list') ||
    (accU.kind === 'set' && stepU.kind === 'set') ||
    (accU.kind === 'interval' && stepU.kind === 'interval')
  ) {
    return checkCompositeDecimalFoldClosure(accU.elem, stepU.elem, visited);
  }
  if (accU.kind === 'result' && stepU.kind === 'result') {
    const okR = checkCompositeDecimalFoldClosure(accU.ok, stepU.ok, visited);
    if (okR.kind !== 'ok') return okR;
    return checkCompositeDecimalFoldClosure(accU.err, stepU.err, visited);
  }
  if (accU.kind === 'map' && stepU.kind === 'map') {
    const keyR = checkCompositeDecimalFoldClosure(accU.key, stepU.key, visited);
    if (keyR.kind !== 'ok') return keyR;
    return checkCompositeDecimalFoldClosure(accU.value, stepU.value, visited);
  }
  if (accU.kind === 'record' && stepU.kind === 'record') {
    const key =
      accU.name !== undefined || stepU.name !== undefined
        ? `rec:${accU.area ?? ''}::${accU.name ?? ''}|${stepU.area ?? ''}::${stepU.name ?? ''}`
        : undefined;
    if (key !== undefined) {
      if (visited.has(key)) return { kind: 'ok' };
      visited.add(key);
    }
    for (const [fn, aFt] of accU.fields) {
      const sFt = stepU.fields.get(fn);
      if (sFt !== undefined) {
        const r = checkCompositeDecimalFoldClosure(aFt, sFt, visited);
        if (r.kind !== 'ok') return r;
      }
    }
    if (accU.restField !== undefined && stepU.restField !== undefined) {
      const kr = checkCompositeDecimalFoldClosure(accU.restField.keyType, stepU.restField.keyType, visited);
      if (kr.kind !== 'ok') return kr;
      return checkCompositeDecimalFoldClosure(accU.restField.valueType, stepU.restField.valueType, visited);
    }
    return { kind: 'ok' };
  }
  if (
    accU.kind === 'union' &&
    stepU.kind === 'union' &&
    accU.area === stepU.area &&
    (accU.genericBaseName ?? accU.name) === (stepU.genericBaseName ?? stepU.name)
  ) {
    const key = `union:${accU.area}::${accU.name}|${stepU.name}`;
    if (visited.has(key)) return { kind: 'ok' };
    visited.add(key);
    for (const [vn, aArgs] of accU.variants) {
      const sArgs = stepU.variants.get(vn);
      if (sArgs !== undefined && sArgs.length === aArgs.length) {
        for (let i = 0; i < aArgs.length; i++) {
          const r = checkCompositeDecimalFoldClosure(aArgs[i]!, sArgs[i]!, visited);
          if (r.kind !== 'ok') return r;
        }
      }
    }
    return { kind: 'ok' };
  }
  return { kind: 'ok' };
}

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

function resolveAnnotatedParamType(
  p: LambdaParam,
  expectedType: SemType,
  ctx: CheckContext,
  targetDiags: Diagnostic[],
  mismatchMsg: (annT: SemType, expT: SemType) => string,
): SemType {
  if (p.type === undefined) return expectedType;
  const annT = resolveTypeExpr(ctx.area, ctx.program, p.type, targetDiags);
  if (expectedType.kind !== 'error' && annT.kind !== 'error' && !isSubtype(expectedType, annT) && !isSubtype(annT, expectedType)) {
    addDiag(targetDiags, 'E205', fileForSpan(ctx.area, p.span), p.span, mismatchMsg(annT, expectedType), { area: ctx.area.areaName });
  }
  return annT;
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
    const bindType = resolveAnnotatedParamType(
      p,
      expectedTypes[i]!,
      ctx,
      ctx.diags,
      (annT, expT) => `Lambda parameter "${p.name.name}" annotation ${formatSemType(annT)} disagrees with ${formatSemType(expT)}.`,
    );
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
    combinatorName === 'list_filter' ||
    combinatorName === 'list_take' ||
    combinatorName === 'list_sort_by' ||
    combinatorName === 'list_dedup_by'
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

function checkListFoldCombinator(
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType {
  if (args.length !== 3) {
    diag(ctx, 'E205', span, `"list_fold" expects 3 argument(s), got ${args.length}.`);
    for (const a of args) ops.synthExpr(a, ctx);
    return { kind: 'error' };
  }
  const elem = checkListReceiver(args[0]!, ctx, ops, 'list_fold', true);
  const accInitT = ops.synthExpr(args[1]!, ctx, expectedHint);
  const lam = expectLambdaArg(args[2]!, ctx, 'list_fold');
  if (elem === null || lam === null) return { kind: 'error' };
  const innerCtx = bindLambdaParams(lam.params, [accInitT, elem], lam.span, ctx, 'list_fold');
  if (innerCtx === null) return { kind: 'error' };
  const bodyHint = someSemType(accInitT, isDecimalType, { unwrap: true }) ? undefined : accInitT;
  const stepT = ops.synthExpr(lam.body, innerCtx, bodyHint);
  if (accInitT.kind === 'error' || stepT.kind === 'error') return { kind: 'error' };
  const foldClosure = checkCompositeDecimalFoldClosure(accInitT, stepT);
  if (foldClosure.kind === 'scale_mismatch') {
    diag(
      ctx,
      'E205',
      lam.body.span,
      `list_fold Decimal scale mismatch: accumulator ${formatSemType(foldClosure.accDec)} cannot accept step type ${formatSemType(foldClosure.stepDec)}.`,
    );
    return { kind: 'error' };
  }
  if (foldClosure.kind === 'e329') {
    diag(
      ctx,
      'E329',
      lam.body.span,
      `list_fold accumulator ${formatSemType(foldClosure.accDec)} is not closed under step type ${formatSemType(foldClosure.stepDec)}; unbounded Decimal precision widening is rejected. Use sum(...) for Decimal(38, S) totals or fit_decimal(..., P, S) within accumulator bounds.`,
    );
    return { kind: 'error' };
  }
  if (isSubtype(stepT, accInitT)) return accInitT;
  let curAcc = lub(accInitT, stepT);
  if (curAcc === null) {
    diag(
      ctx,
      'E205',
      lam.body.span,
      `list_fold lambda return type ${formatSemType(stepT)} is incompatible with accumulator type ${formatSemType(accInitT)}.`,
    );
    return { kind: 'error' };
  }
  for (let iter = 0; iter < 8; iter++) {
    const recheckDiags: Diagnostic[] = [];
    const baseRecheck = cloneContext(ctx, { inCombinatorLambda: true });
    const recheckCtx: CheckContext = { ...baseRecheck, diags: recheckDiags };
    const accParam = lam.params[0]!;
    if (accParam.type !== undefined) {
      const annT = resolveTypeExpr(ctx.area, ctx.program, accParam.type, recheckDiags);
      if (annT.kind !== 'error' && !isSubtype(curAcc, annT)) {
        diag(
          recheckCtx,
          'E205',
          accParam.span,
          `list_fold accumulator parameter "${accParam.name.name}" annotation ${formatSemType(annT)} does not accept widened accumulator type ${formatSemType(curAcc)}.`,
        );
      }
    }
    recheckCtx.locals.set(accParam.name.name, curAcc);
    const elemParam = lam.params[1]!;
    const elemBind = elemParam.type !== undefined ? resolveTypeExpr(ctx.area, ctx.program, elemParam.type, recheckDiags) : elem;
    recheckCtx.locals.set(elemParam.name.name, elemBind);
    const recheckHint = someSemType(curAcc, isDecimalType, { unwrap: true }) ? undefined : curAcc;
    const recheckStepT = ops.synthExpr(lam.body, recheckCtx, recheckHint);
    const helperOk = !recheckDiags.some(d => d.severity === 'error');
    const reClosure = checkCompositeDecimalFoldClosure(curAcc, recheckStepT);
    if (reClosure.kind !== 'ok') {
      ctx.diags.push(...recheckDiags);
      diag(
        ctx,
        reClosure.kind === 'scale_mismatch' ? 'E205' : 'E329',
        lam.body.span,
        reClosure.kind === 'scale_mismatch'
          ? `list_fold Decimal scale mismatch: widened accumulator ${formatSemType(reClosure.accDec)} cannot accept step type ${formatSemType(reClosure.stepDec)}.`
          : `list_fold widened accumulator ${formatSemType(reClosure.accDec)} is not closed under step type ${formatSemType(reClosure.stepDec)}.`,
      );
      return { kind: 'error' };
    }
    const bodyClosed = recheckStepT.kind !== 'error' && isSubtype(recheckStepT, curAcc);
    const verdict = foldAccRecheckPolicy(helperOk, bodyClosed);
    if (verdict === 'fold_recheck_reject_arg_type') {
      ctx.diags.push(...recheckDiags);
      return { kind: 'error' };
    }
    if (verdict === 'fold_recheck_ok') return curAcc;
    const nextAcc = lub(curAcc, recheckStepT);
    if (nextAcc === null) {
      ctx.diags.push(...recheckDiags);
      diag(
        ctx,
        'E205',
        lam.body.span,
        `list_fold lambda return type ${formatSemType(recheckStepT)} is incompatible with widened accumulator type ${formatSemType(curAcc)}.`,
      );
      return { kind: 'error' };
    }
    curAcc = nextAcc;
  }
  diag(
    ctx,
    'E329',
    lam.body.span,
    `list_fold accumulator type failed to stabilize during widening recheck from ${formatSemType(accInitT)}.`,
  );
  return { kind: 'error' };
}

function checkUnaryListCombinator(
  name: string,
  args: readonly Expr[],
  span: Span,
  ctx: CheckContext,
  ops: SynthOps,
  expectedHint?: SemType,
): SemType | undefined {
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
    case 'list_map':
      return { kind: 'list', elem: ops.synthExpr(lam.body, innerCtx) };
    case 'list_filter':
      ops.checkExpr(lam.body, { kind: 'bool' }, innerCtx);
      return { kind: 'list', elem };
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
    case 'list_sort_by':
      checkSortKeyExpr(lam.body, innerCtx, ops);
      return { kind: 'list', elem };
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
  if (name === 'list_fold') return checkListFoldCombinator(args, span, ctx, ops, expectedHint);
  return checkUnaryListCombinator(name, args, span, ctx, ops, expectedHint);
}
