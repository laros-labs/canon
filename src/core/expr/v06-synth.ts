import type { Expr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { formatSemType, lub, typeEquals, unwrapType, type SemType } from '../types.ts';
import { bindLocal, cloneContext, diag, type CheckContext, type SynthOps } from './context.ts';
import { narrowCondition } from './narrowing.ts';

export function synthTupleProjExpr(
  expr: Extract<Expr, { kind: 'tuple_proj' }>,
  ctx: CheckContext,
  ops: SynthOps,
): SemType {
  const rawTgt = ops.synthExpr(expr.target, ctx);
  if (rawTgt.kind === 'error') return { kind: 'error' };
  const tgt = unwrapType(rawTgt);
  if (tgt.kind !== 'tuple') {
    diag(
      ctx,
      'E205',
      expr.indexSpan,
      `Tuple projection ".${expr.rawIndex}" requires a tuple, got ${formatSemType(rawTgt)}.`,
    );
    return { kind: 'error' };
  }
  if (expr.index < 0 || expr.index >= tgt.elems.length) {
    diag(
      ctx,
      'E205',
      expr.indexSpan,
      `Tuple index ${expr.index} is out of bounds for tuple of length ${tgt.elems.length}.`,
    );
    return { kind: 'error' };
  }
  return tgt.elems[expr.index]!;
}

export function synthCompExpr(
  expr: Extract<Expr, { kind: 'list_comp' | 'set_comp' }>,
  ctx: CheckContext,
  expectedHint: SemType | undefined,
  ops: SynthOps,
): SemType {
  const isSet = expr.kind === 'set_comp';
  const srcT = unwrapType(ops.synthExpr(expr.iter, ctx));
  let itemT: SemType = { kind: 'error' };
  if (srcT.kind === 'list' || srcT.kind === 'set') {
    itemT = srcT.elem;
  } else if (srcT.kind !== 'error') {
    diag(
      ctx,
      'E205',
      expr.iter.span,
      `${isSet ? 'Set' : 'List'} comprehension source must be a List or Set, got ${formatSemType(srcT)}.`,
    );
  }
  const compCtx = cloneContext(ctx);
  bindLocal(compCtx, expr.item, itemT, 'Comprehension variable');
  let bodyCtx = compCtx;
  if (expr.where !== undefined) {
    ops.checkExpr(expr.where, { kind: 'bool' }, compCtx);
    bodyCtx = narrowCondition(expr.where, compCtx).thenCtx;
  }
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  const elemHint =
    hintU !== undefined && hintU.kind === (isSet ? 'set' : 'list') ? hintU.elem : undefined;
  const elemT = ops.synthExpr(expr.expr, bodyCtx, elemHint);
  return { kind: isSet ? 'set' : 'list', elem: elemT };
}

export function synthMapCompExpr(
  expr: Extract<Expr, { kind: 'map_of' }>,
  ctx: CheckContext,
  expectedHint: SemType | undefined,
  ops: SynthOps,
): SemType {
  const comp = expr.comp!;
  const srcT = unwrapType(ops.synthExpr(comp.iter, ctx));
  let itemT: SemType = { kind: 'error' };
  if (srcT.kind === 'list' || srcT.kind === 'set') {
    itemT = srcT.elem;
  } else if (srcT.kind !== 'error') {
    diag(ctx, 'E205', comp.iter.span, `Map comprehension source must be a List or Set, got ${formatSemType(srcT)}.`);
  }
  const compCtx = cloneContext(ctx);
  bindLocal(compCtx, comp.item, itemT, 'Comprehension variable');
  let bodyCtx = compCtx;
  if (comp.where !== undefined) {
    ops.checkExpr(comp.where, { kind: 'bool' }, compCtx);
    bodyCtx = narrowCondition(comp.where, compCtx).thenCtx;
  }
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  if (hintU !== undefined && hintU.kind === 'map') {
    const kT = ops.checkExpr(comp.key, hintU.key, bodyCtx);
    const vT = ops.checkExpr(comp.value, hintU.value, bodyCtx);
    return { kind: 'map', key: kT, value: vT };
  }
  const kT = ops.synthExpr(comp.key, bodyCtx);
  const vT = ops.synthExpr(comp.value, bodyCtx);
  return { kind: 'map', key: kT, value: vT };
}

export function synthClosureExpr(
  expr: Extract<Expr, { kind: 'closure' }>,
  ctx: CheckContext,
  expectedHint: SemType | undefined,
  ops: SynthOps,
): SemType {
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  const hintSet = hintU?.kind === 'set' ? hintU : undefined;
  const rootsRaw = ops.synthExpr(expr.roots, ctx, hintSet);
  if (rootsRaw.kind === 'error') return { kind: 'error' };
  const rootsU = unwrapType(rootsRaw);
  const elemT =
    rootsU.kind === 'set'
      ? rootsU.elem.kind === 'never' && hintSet !== undefined
        ? hintSet.elem
        : rootsU.elem
      : rootsRaw;
  if (elemT.kind === 'error' || elemT.kind === 'never') {
    if (elemT.kind === 'never') {
      diag(ctx, 'E208', expr.roots.span, 'Cannot infer element type of empty "closure" roots.');
    }
    return { kind: 'error' };
  }
  const stepCtx = cloneContext(ctx);
  bindLocal(stepCtx, expr.item, elemT, 'Closure variable');
  const stepRaw = ops.synthExpr(expr.step, stepCtx, { kind: 'set', elem: elemT });
  const stepU = unwrapType(stepRaw);
  if (stepU.kind !== 'error') {
    if (stepU.kind !== 'option' && stepU.kind !== 'set') {
      diag(
        ctx,
        'E205',
        expr.step.span,
        `Closure step expression must have type Option<T> or Set<T>, got ${formatSemType(stepRaw)}.`,
      );
      return { kind: 'error' };
    }
    if (stepU.elem.kind !== 'never' && stepU.elem.kind !== 'error' && lub(elemT, stepU.elem) === null) {
      diag(
        ctx,
        'E205',
        expr.step.span,
        `Closure step element type ${formatSemType(stepU.elem)} is incompatible with root type ${formatSemType(elemT)}.`,
      );
      return { kind: 'error' };
    }
  }
  return { kind: 'set', elem: elemT };
}

export function synthV08Expr(
  kind: 'terminal' | 'join_over',
  expr: Extract<Expr, { kind: 'terminal' | 'join_over' }>,
  ctx: CheckContext,
  expectedHint: SemType | undefined,
  ops: SynthOps,
): SemType {
  if (kind === 'terminal' && expr.kind === 'terminal') {
    const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
    const elemHint = hintU?.kind === 'option' && hintU.elem.kind !== 'never' ? hintU.elem : undefined;
    const startRaw = ops.synthExpr(expr.start, ctx, elemHint);
    if (startRaw.kind === 'error') return { kind: 'error' };
    if (startRaw.kind === 'never') {
      diag(ctx, 'E208', expr.start.span, 'Cannot infer element type of "terminal" start expression.');
      return { kind: 'error' };
    }
    const probeDiags: Diagnostic[] = [];
    const probeMatches: [Extract<Expr, { kind: 'match' }>, SemType][] = [];
    const probeLabels = new Set(ctx.seenLabels);
    const flushProbe = () => {
      ctx.diags.push(...probeDiags);
      for (const lbl of probeLabels) ctx.seenLabels.add(lbl);
      for (const [mExpr, mScrutinee] of probeMatches) ctx.onMatchExpr?.(mExpr, mScrutinee);
    };
    const probeCtx: CheckContext = {
      ...cloneContext(ctx),
      diags: probeDiags,
      seenLabels: probeLabels,
      onMatchExpr: (mExpr, mScrutinee) => probeMatches.push([mExpr, mScrutinee]),
    };
    bindLocal(probeCtx, expr.item, startRaw, 'Terminal variable');
    const stepHint = elemHint !== undefined ? { kind: 'option' as const, elem: lub(startRaw, elemHint) ?? elemHint } : undefined;
    const stepRaw = ops.synthExpr(expr.step, probeCtx, stepHint);
    const stepU = unwrapType(stepRaw);
    if (stepU.kind === 'error') {
      flushProbe();
      return { kind: 'error' };
    }
    if (stepU.kind !== 'option') {
      flushProbe();
      diag(
        ctx,
        'E205',
        expr.step.span,
        `Terminal step expression must have type Option<T>, got ${formatSemType(stepRaw)}.`,
      );
      return { kind: 'error' };
    }
    if (stepU.elem.kind !== 'never' && stepU.elem.kind !== 'error') {
      const unified = lub(startRaw, stepU.elem);
      if (unified === null) {
        flushProbe();
        diag(
          ctx,
          'E205',
          expr.step.span,
          `Terminal step element type ${formatSemType(stepU.elem)} is incompatible with start type ${formatSemType(startRaw)}.`,
        );
        return { kind: 'error' };
      }
      if (!typeEquals(unified, startRaw)) {
        const stepCtx2 = cloneContext(ctx);
        bindLocal(stepCtx2, expr.item, unified, 'Terminal variable');
        ops.checkExpr(expr.step, { kind: 'option', elem: unified }, stepCtx2);
        return { kind: 'option', elem: unified };
      }
      flushProbe();
      return { kind: 'option', elem: unified };
    }
    flushProbe();
    return { kind: 'option', elem: startRaw };
  }

  const jExpr = expr as Extract<Expr, { kind: 'join_over' }>;
  const iterRaw = ops.synthExpr(jExpr.iter, ctx);
  let elemT: SemType = { kind: 'error' };
  if (iterRaw.kind !== 'error') {
    const iterU = unwrapType(iterRaw);
    if (iterU.kind === 'set' || iterU.kind === 'list') {
      if (iterU.elem.kind === 'never') {
        diag(ctx, 'E208', jExpr.iter.span, 'Cannot infer element type of empty "join_over" iterable.');
        return { kind: 'error' };
      }
      elemT = iterU.elem;
    } else {
      diag(
        ctx,
        'E205',
        jExpr.iter.span,
        `"join_over" requires a Set or List iterable, got ${formatSemType(iterRaw)}.`,
      );
    }
  }
  const bodyCtx = cloneContext(ctx);
  bindLocal(bodyCtx, jExpr.item, elemT, 'Join variable');
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  const bodyHint = hintU?.kind === 'lattice' ? expectedHint : undefined;
  const bodyRaw = ops.synthExpr(jExpr.body, bodyCtx, bodyHint);
  if (bodyRaw.kind === 'error') return { kind: 'error' };
  const bodyU = unwrapType(bodyRaw);
  if (bodyU.kind !== 'lattice') {
    diag(
      ctx,
      'E205',
      jExpr.body.span,
      `"join_over" body must have a Lattice type, got ${formatSemType(bodyRaw)}.`,
    );
    return { kind: 'error' };
  }
  return bodyRaw;
}
