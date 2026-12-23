import type { Expr } from '../ast.ts';
import { lookupCallable, lookupType, resolveConstructor, resolveNamedTypeRef, resolveTypeExpr } from '../env.ts';
import { containsTypeParam, inferTypeParams } from '../resolver/generics.ts';
import { BUILTIN_FUNCTION_NAMES, containsNeverType, isSubtype, unwrapType, type SemType } from '../types.ts';
import { lowerBuiltinCall } from './lower-builtins.ts';
import type { LowerContext } from './lower-expr.ts';
import { subLowerContext } from './lower-expr.ts';
import { tryLowerCombinator, tryLowerTrack3SpecialCall } from './lower-v09.ts';
import { MAX_DECIMAL_PRECISION } from '../checker/decimal-check.ts';
import { requestMonoRule, resolveGenericRecordInst, resolveGenericUnionInst, resolveTypeInCtx } from './monomorphize.ts';
import type { IrCallTarget, IrExpr, IrFieldInit } from './types.ts';
import { unifyBinaryOperands } from './unify.ts';

export type LowerExprFn = (expr: Expr, ctx: LowerContext, expectedHint?: SemType) => IrExpr;

const STATE_READER_BUILTINS: ReadonlySet<string> = new Set(['instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged']);

function rType(t: SemType, ctx: LowerContext): SemType {
  return resolveTypeInCtx(t, ctx.typeSubst, ctx.monoState);
}

export function lowerRecordLit(
  expr: Extract<Expr, { kind: 'record_lit' }>,
  ctx: LowerContext,
  lowerExpr: LowerExprFn,
  expectedHint?: SemType,
): IrExpr {
  let declType: SemType | undefined;
  let recT: Extract<SemType, { kind: 'record' }> | undefined;
  if (expr.typeRef !== undefined) {
    const tEntry =
      expr.typeRef.area !== undefined
        ? ctx.program.areas.get(expr.typeRef.area.name)?.types.get(expr.typeRef.name.name)
        : lookupType(ctx.area, expr.typeRef.name.name);
    if (tEntry?.typeParams !== undefined && tEntry.typeParams.length > 0 && unwrapType(tEntry.semType).kind === 'record') {
      const explicitArgs = expr.typeArgs?.map(ta => rType(resolveTypeExpr(ctx.area, ctx.program, ta, []), ctx));
      const baseFields = (unwrapType(tEntry.semType) as Extract<SemType, { kind: 'record' }>).fields;
      const loweredRaw = expr.fields.map(f => ({ name: f.name.name, ir: lowerExpr(f.value, ctx), rawField: baseFields.get(f.name.name) }));
      const inst = resolveGenericRecordInst(
        tEntry,
        explicitArgs,
        expectedHint,
        loweredRaw.flatMap(x => (x.rawField !== undefined ? [x.rawField] : [])),
        loweredRaw.flatMap(x => (x.rawField !== undefined ? [x.ir.type] : [])),
        ctx.program,
        ctx.monoState,
      );
      if (inst !== null && unwrapType(inst).kind === 'record') {
        declType = inst;
        recT = unwrapType(inst) as Extract<SemType, { kind: 'record' }>;
      }
    }
    if (recT === undefined) {
      declType = rType(resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []), ctx);
      const u = unwrapType(declType);
      if (u.kind === 'record') recT = u;
    }
  } else if (expectedHint !== undefined) {
    const u = unwrapType(expectedHint);
    if (u.kind === 'record') {
      declType = expectedHint;
      recT = u;
    }
  }
  if (recT !== undefined) {
    const byName = new Map(expr.fields.map(f => [f.name.name, f] as const));
    const ordered: (typeof expr.fields)[number][] = [];
    for (const k of recT.fields.keys()) {
      const f = byName.get(k);
      if (f !== undefined) {
        ordered.push(f);
        byName.delete(k);
      }
    }
    for (const extra of byName.values()) ordered.push(extra);
    const fields: IrFieldInit[] = ordered.map(f => ({
      name: f.name.name,
      value: lowerExpr(f.value, ctx, recT!.fields.get(f.name.name)),
      span: f.span,
    }));
    return {
      kind: 'record_lit',
      ...(recT.name !== undefined ? { typeName: recT.name } : {}),
      fields,
      schema: recT.fields,
      type: declType!,
      span: expr.span,
    };
  }
  const fields: IrFieldInit[] = expr.fields.map(f => ({ name: f.name.name, value: lowerExpr(f.value, ctx), span: f.span }));
  const schema = new Map(fields.map(f => [f.name, f.value.type] as const));
  return { kind: 'record_lit', fields, schema, type: { kind: 'record', area: ctx.area.areaName, fields: schema }, span: expr.span };
}

export function lowerBinaryExpr(
  expr: Extract<Expr, { kind: 'binary' }>,
  ctx: LowerContext,
  lowerExpr: LowerExprFn,
  expectedHint?: SemType,
): IrExpr {
  if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
    const left = lowerExpr(expr.left, ctx, { kind: 'bool' });
    const right = lowerExpr(expr.right, ctx, { kind: 'bool' });
    return {
      kind: 'binary',
      op: expr.op,
      left,
      right,
      leftType: left.type,
      rightType: right.type,
      type: { kind: 'bool' },
      span: expr.span,
    };
  }
  if (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === 'div' || expr.op === 'mod' || expr.op === '..') {
    const left = lowerExpr(expr.left, ctx);
    const right = lowerExpr(expr.right, ctx);
    const lu = unwrapType(left.type);
    const ru = unwrapType(right.type);
    let type: SemType = expr.op === '..' ? { kind: 'error' } : { kind: 'int' };
    if (lu.kind === 'decimal' && ru.kind === 'decimal') {
      if (expr.op === '*') {
        type = { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, lu.precision + ru.precision), scale: lu.scale + ru.scale };
      } else if (expr.op === '+' || expr.op === '-') {
        const scale = Math.max(lu.scale, ru.scale);
        const intDigits = Math.max(lu.precision - lu.scale, ru.precision - ru.scale) + 1;
        type = { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, intDigits + scale), scale };
      } else {
        type = { kind: 'error' };
      }
    } else if (expr.op === '+') {
      if (lu.kind === 'timestamp' || ru.kind === 'timestamp') type = { kind: 'timestamp' };
      else if (lu.kind === 'duration' && ru.kind === 'duration') type = { kind: 'duration' };
    } else if (expr.op === '-') {
      if (lu.kind === 'timestamp' && ru.kind === 'duration') type = { kind: 'timestamp' };
      else if (lu.kind === 'timestamp' || lu.kind === 'duration') type = { kind: 'duration' };
    } else if ((expr.op === '*' || expr.op === 'div') && lu.kind === 'duration') {
      type = { kind: 'duration' };
    }
    return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type, span: expr.span };
  }
  if (expr.op === 'in' || expr.op === 'not in') {
    const right = lowerExpr(expr.right, ctx);
    const rt = unwrapType(right.type);
    const leftHint =
      right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum')
        ? right.type
        : rt.kind === 'set' || rt.kind === 'list'
          ? rt.elem
          : rt.kind === 'map'
            ? rt.key
            : undefined;
    const left = lowerExpr(expr.left, ctx, leftHint);
    return {
      kind: 'binary',
      op: expr.op,
      left,
      right,
      leftType: left.type,
      rightType: right.type,
      type: { kind: 'bool' },
      span: expr.span,
    };
  }
  const isSetOp = expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff';
  const { left, right } = unifyBinaryOperands(expr.left, expr.right, isSetOp ? expectedHint : undefined, (e, h) => lowerExpr(e, ctx, h));
  const type: SemType = isSetOp
    ? unwrapType(left.type).kind === 'set' && !containsNeverType(left.type)
      ? left.type
      : right.type
    : { kind: 'bool' };
  return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type, span: expr.span };
}

export function lowerCallExpr(
  expr: Extract<Expr, { kind: 'call' }>,
  ctx: LowerContext,
  lowerExpr: LowerExprFn,
  expectedHint?: SemType,
): IrExpr {
  if (expr.callee.kind !== 'ref') {
    const args = expr.args.map(a => lowerExpr(a, ctx));
    return {
      kind: 'call',
      target: { kind: 'unresolved', name: '<expr>', isStateReader: false, paramTypes: args.map(a => a.type) },
      args,
      type: expectedHint ?? { kind: 'error' },
      span: expr.span,
    };
  }
  if (
    expr.callee.kind === 'ref' &&
    expr.callee.name.segments.length === 1 &&
    !ctx.area.callables.has(expr.callee.name.segments[0]!.name) &&
    !ctx.area.importedCallables.has(expr.callee.name.segments[0]!.name)
  ) {
    const comb = tryLowerCombinator(
      expr.callee.name.segments[0]!.name,
      expr.args,
      expr.span,
      ctx,
      lowerExpr,
      subLowerContext,
      expectedHint,
    );
    if (comb !== null) return comb;
  }
  const qn = expr.callee.name;
  const segs = qn.segments;
  const shortName = segs[segs.length - 1]!.name;
  const cl = lookupCallable(ctx.area, ctx.program, qn).entry;
  if (cl !== undefined) {
    if (cl.kind === 'rule' && cl.typeParams !== undefined && cl.typeParams.length > 0) {
      let args = expr.args.map((a, i) =>
        lowerExpr(a, ctx, cl.params[i] && !containsTypeParam(cl.params[i]!.type) ? rType(cl.params[i]!.type, ctx) : undefined),
      );
      const inferred = inferTypeParams(
        cl.typeParams,
        cl.params.map(p => p.type),
        args.map(a => a.type),
        expectedHint !== undefined ? { pat: cl.returnType, expected: expectedHint } : undefined,
      );
      if (inferred !== null) {
        const subst = new Map<string, SemType>(cl.typeParams.map((tp, i) => [tp, inferred[i]!]));
        const paramTypes = cl.params.map(p => resolveTypeInCtx(p.type, subst, ctx.monoState));
        args = args.map((a, i) =>
          paramTypes[i] !== undefined && (containsNeverType(a.type) || !isSubtype(a.type, paramTypes[i]!))
            ? lowerExpr(expr.args[i]!, ctx, paramTypes[i])
            : a,
        );
        const monoName = requestMonoRule(ctx.monoState, ctx.program, cl, inferred);
        return {
          kind: 'call',
          target: { kind: 'rule', area: cl.area, name: monoName, isStateReader: cl.purity === 'state_reader', paramTypes },
          args,
          type: resolveTypeInCtx(cl.returnType, subst, ctx.monoState),
          span: expr.span,
        };
      }
    }
    const paramTypes = cl.params.map(p => rType(p.type, ctx));
    const args = expr.args.map((a, i) => lowerExpr(a, ctx, paramTypes[i]));
    if (cl.kind === 'query') {
      const retT = rType(cl.returnType, ctx);
      const errT = rType(cl.errorType, ctx);
      const fullT: SemType = errT.kind !== 'never' ? { kind: 'result', ok: retT, err: errT } : retT;
      return {
        kind: 'call',
        target: { kind: 'query', area: cl.area, name: cl.name, isStateReader: true, paramTypes, errorType: errT },
        args,
        type: fullT,
        span: expr.span,
      };
    }
    const target: IrCallTarget =
      cl.kind === 'rule' || cl.kind === 'grid' || cl.kind === 'binds_fn'
        ? { kind: cl.kind, area: cl.area, name: cl.name, isStateReader: cl.purity === 'state_reader', paramTypes }
        : { kind: 'unresolved', area: cl.area, name: cl.name, isStateReader: false, paramTypes };
    const retT = 'returnType' in cl ? rType(cl.returnType, ctx) : { kind: 'error' as const };
    return { kind: 'call', target, args, type: retT, span: expr.span };
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, qn, expectedHint).entry;
  if (ctor?.kind === 'union_variant') {
    const rawArgs = expr.args.map((a, i) =>
      lowerExpr(a, ctx, ctor.argTypes[i] && !containsTypeParam(ctor.argTypes[i]!) ? ctor.argTypes[i] : undefined),
    );
    const instUnion =
      resolveGenericUnionInst(
        ctor,
        expectedHint,
        rawArgs.map(a => a.type),
        ctx.program,
        ctx.monoState,
      ) ?? ctor.unionType;
    const u = unwrapType(instUnion);
    const ord = u.kind === 'union' ? [...u.variants.keys()].indexOf(ctor.name) : 0;
    const paramTypes = u.kind === 'union' ? (u.variants.get(ctor.name) ?? ctor.argTypes) : ctor.argTypes;
    const args = rawArgs.map((a, i) =>
      paramTypes[i] !== undefined && (containsNeverType(a.type) || !isSubtype(a.type, paramTypes[i]!))
        ? lowerExpr(expr.args[i]!, ctx, paramTypes[i])
        : a,
    );
    return {
      kind: 'call',
      target: {
        kind: 'union_variant',
        area: ctor.area,
        typeName: u.kind === 'union' ? u.name : ctor.unionName,
        name: ctor.name,
        isStateReader: false,
        paramTypes,
        ordinal: ord >= 0 ? ord : 0,
      },
      args,
      type: instUnion,
      span: expr.span,
    };
  }
  if (segs.length === 1 && !ctx.area.callables.has(shortName) && !ctx.area.importedCallables.has(shortName)) {
    const t3 = tryLowerTrack3SpecialCall(shortName, expr.args, expr.span, ctx, lowerExpr);
    if (t3 !== null) return t3;
  }
  if (segs.length === 1 && BUILTIN_FUNCTION_NAMES.has(shortName)) {
    const { args, type } = lowerBuiltinCall(shortName, expr.args, ctx, lowerExpr, expectedHint);
    return {
      kind: 'call',
      target: { kind: 'builtin', name: shortName, isStateReader: STATE_READER_BUILTINS.has(shortName), paramTypes: args.map(a => a.type) },
      args,
      type,
      span: expr.span,
    };
  }
  const args = expr.args.map(a => lowerExpr(a, ctx));
  return {
    kind: 'call',
    target: { kind: 'unresolved', name: segs.map(s => s.name).join('::'), isStateReader: false, paramTypes: args.map(a => a.type) },
    args,
    type: expectedHint ?? { kind: 'error' },
    span: expr.span,
  };
}
