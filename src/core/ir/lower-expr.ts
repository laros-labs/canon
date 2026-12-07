import type { Expr, Pattern, SinglePattern } from '../ast.ts';
import {
  lookupCallable, lookupType, resolveConstructor, resolveNamedTypeRef, resolveTypeExpr,
  type AreaEnv, type ProgramEnv,
} from '../env.ts';
import { BUILTIN_FUNCTION_NAMES, containsNeverType, unwrapType, type SemType } from '../types.ts';
import { hasRefinement } from './canonical.ts';
import type { IrCallTarget, IrExpr, IrFieldInit, IrPat } from './types.ts';
import { isUsableType, optionDepth, unifyBinaryOperands, unifyRelower } from './unify.ts';

export interface LowerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly vars: ReadonlyMap<string, SemType>;
  readonly selfType?: SemType;
  readonly pureCache?: WeakMap<Expr, IrExpr>;
}

const STATE_READER_BUILTINS: ReadonlySet<string> = new Set(['instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged']);

const SIMPLE_BUILTINS: Record<string, readonly [argKind: 'bool' | 'string' | undefined, retKind: 'bool' | 'int']> = {
  is_ok: [undefined, 'bool'], is_err: [undefined, 'bool'], is_empty: [undefined, 'bool'],
  live: [undefined, 'bool'], unchanged: [undefined, 'bool'],
  once: ['bool', 'bool'], historically: ['bool', 'bool'], contains: ['string', 'bool'],
  size: [undefined, 'int'], len: [undefined, 'int'],
};

export function subLowerContext(ctx: LowerContext, extraVars: ReadonlyMap<string, SemType>): LowerContext {
  if (extraVars.size === 0) return ctx;
  const vars = new Map(ctx.vars);
  for (const [k, v] of extraVars) vars.set(k, v);
  return { area: ctx.area, program: ctx.program, vars, ...(ctx.selfType !== undefined ? { selfType: ctx.selfType } : {}), ...(ctx.pureCache !== undefined ? { pureCache: ctx.pureCache } : {}) };
}

function iterElemType(t: SemType): SemType {
  const u = unwrapType(t);
  return u.kind === 'list' || u.kind === 'set' ? u.elem : { kind: 'error' };
}

function mergeInto(dst: Map<string, SemType>, src: ReadonlyMap<string, SemType>): void {
  for (const [k, v] of src) dst.set(k, v);
}

/** Lowers a pattern AST node into an `IrPat` with resolved types and extracts bindings. */
export function lowerPattern(
  pat: Pattern,
  scrType: SemType,
  ctx: LowerContext,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  if (pat.kind === 'any_of') {
    let bindings: ReadonlyMap<string, SemType> = new Map();
    const items = pat.items.map((item, i) => {
      const res = lowerSinglePattern(item, scrType, ctx);
      if (i === 0) bindings = res.bindings;
      return res.irPat;
    });
    return { irPat: { kind: 'any_of', items, type: scrType, span: pat.span }, bindings };
  }
  return lowerSinglePattern(pat, scrType, ctx);
}

function lowerSinglePattern(
  pat: SinglePattern,
  scrType: SemType,
  ctx: LowerContext,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  const u = unwrapType(scrType);
  const empty = new Map<string, SemType>();
  switch (pat.kind) {
    case 'wildcard': case 'none': return { irPat: { kind: pat.kind, type: scrType, span: pat.span }, bindings: empty };
    case 'bool': return { irPat: { kind: 'bool', value: pat.value, type: scrType, span: pat.span }, bindings: empty };
    case 'paren': { const inner = lowerPattern(pat.inner, scrType, ctx); return { irPat: { kind: 'paren', inner: inner.irPat, type: inner.irPat.type, span: pat.span }, bindings: inner.bindings }; }
    case 'in_subset': return { irPat: { kind: 'in_subset', subset: resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []), type: scrType, span: pat.span }, bindings: empty };
    case 'binder': {
      const subset = pat.subset !== undefined ? resolveNamedTypeRef(ctx.area, ctx.program, pat.subset, []) : undefined;
      const boundType = subset ?? scrType;
      return { irPat: { kind: 'binder', name: pat.name.name, ...(subset !== undefined ? { subset } : {}), type: boundType, span: pat.span }, bindings: new Map([[pat.name.name, boundType]]) };
    }
    case 'some': case 'ok': case 'err': {
      const innerT = pat.kind === 'some' ? (u.kind === 'option' ? u.elem : { kind: 'error' as const })
        : pat.kind === 'ok' ? (u.kind === 'result' ? u.ok : { kind: 'error' as const }) : (u.kind === 'result' ? u.err : { kind: 'error' as const });
      const inner = lowerPattern(pat.inner, innerT, ctx);
      return { irPat: { kind: pat.kind, inner: inner.irPat, type: scrType, span: pat.span }, bindings: inner.bindings };
    }
    case 'set': return { irPat: { kind: 'set', items: pat.items.map((i) => i.name), elemType: u.kind === 'set' ? u.elem : { kind: 'error' }, type: scrType, span: pat.span }, bindings: empty };
    case 'record': {
      const recRes = resolveNamedTypeRef(ctx.area, ctx.program, pat.typeRef, []), recU = unwrapType(recRes);
      const fields: ReadonlyMap<string, SemType> = recU.kind === 'record' ? recU.fields : u.kind === 'record' ? u.fields : new Map();
      const typeName = recU.kind === 'record' ? recU.name : u.kind === 'record' ? u.name : pat.typeRef.name.name;
      const bindings = new Map<string, SemType>();
      const fieldPats = pat.fields.map((fp) => {
        const ft = fields.get(fp.name.name) ?? { kind: 'error' as const }, sub = lowerSinglePattern(fp.pattern, ft, ctx);
        mergeInto(bindings, sub.bindings);
        return { name: fp.name.name, pattern: sub.irPat, fieldType: ft, span: fp.span };
      });
      return { irPat: { kind: 'record', ...(typeName !== undefined ? { typeName } : {}), fields, fieldPats, type: recU.kind === 'record' ? recRes : scrType, span: pat.span }, bindings };
    }
    case 'variant': return lowerVariantPattern(pat, scrType, u, ctx);
  }
}

function lowerVariantPattern(
  pat: Extract<SinglePattern, { kind: 'variant' }>,
  scrType: SemType,
  u: SemType,
  ctx: LowerContext,
): { readonly irPat: IrPat; readonly bindings: ReadonlyMap<string, SemType> } {
  const variantName = pat.name.segments[pat.name.segments.length - 1]!.name;
  const empty = new Map<string, SemType>();
  if (u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const ord = (u.kind === 'subset' ? (u.parentMembers ?? u.members) : u.members).indexOf(variantName);
    return { irPat: { kind: 'variant', targetKind: 'enum', typeName: u.kind === 'subset' ? u.parentEnum.name : u.name, variantName, args: [], argTypes: [], ...(ord >= 0 ? { ordinal: ord } : {}), type: scrType, span: pat.span }, bindings: empty };
  }
  const ctor = u.kind === 'union' ? undefined : resolveConstructor(ctx.area, ctx.program, pat.name, scrType).entry;
  const unionSem = u.kind === 'union' ? u : ctor?.kind === 'union_variant' ? unwrapType(ctor.unionType) : undefined;
  if (unionSem?.kind === 'union') {
    const argTypes = unionSem.variants.get(variantName) ?? [];
    const ord = [...unionSem.variants.keys()].indexOf(variantName);
    const bindings = new Map<string, SemType>();
    const args = pat.args.map((a, i) => { const sub = lowerSinglePattern(a, argTypes[i] ?? { kind: 'error' }, ctx); mergeInto(bindings, sub.bindings); return sub.irPat; });
    return { irPat: { kind: 'variant', targetKind: 'union', typeName: unionSem.name, variantName, args, argTypes, ...(ord >= 0 ? { ordinal: ord } : {}), type: scrType, span: pat.span }, bindings };
  }
  if (ctor !== undefined && ctor.kind !== 'union_variant') {
    const cu = unwrapType(ctor.type), ord = cu.kind === 'enum' || cu.kind === 'lattice' ? cu.members.indexOf(variantName) : -1;
    return { irPat: { kind: 'variant', targetKind: 'enum', typeName: ctor.kind === 'enum_member' ? ctor.enumName : ctor.latticeName, variantName, args: [], argTypes: [], ...(ord >= 0 ? { ordinal: ord } : {}), type: ctor.type, span: pat.span }, bindings: empty };
  }
  const bindings = new Map<string, SemType>();
  const args = pat.args.map((a) => { const sub = lowerSinglePattern(a, { kind: 'error' }, ctx); mergeInto(bindings, sub.bindings); return sub.irPat; });
  return { irPat: { kind: 'variant', targetKind: 'unknown', variantName, args, argTypes: [], type: scrType, span: pat.span }, bindings };
}

/** Lowers an expression AST node into a typed, desugared `IrExpr`. */
export function lowerExpr(expr: Expr, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const canCache = ctx.pureCache !== undefined && ctx.vars.size === 0 && ctx.selfType === undefined && expectedHint === undefined;
  if (canCache) { const cached = ctx.pureCache!.get(expr); if (cached !== undefined) return cached; }
  const result = lowerExprUncached(expr, ctx, expectedHint);
  if (canCache) ctx.pureCache!.set(expr, result);
  return result;
}

function lowerExprUncached(expr: Expr, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  switch (expr.kind) {
    case 'unit': return { kind: 'unit', type: { kind: 'unit' }, span: expr.span };
    case 'bool': return { kind: 'bool', value: expr.value, type: { kind: 'bool' }, span: expr.span };
    case 'int': return { kind: 'int', raw: expr.raw, value: BigInt(expr.value), type: { kind: 'int' }, span: expr.span };
    case 'string': return { kind: 'string', value: expr.value, type: { kind: 'string' }, span: expr.span };
    case 'none': return { kind: 'none', type: hintU?.kind === 'option' ? expectedHint! : { kind: 'option', elem: { kind: 'never' } }, span: expr.span };
    case 'self': return { kind: 'self', type: ctx.selfType ?? { kind: 'error' }, span: expr.span };
    case 'unchanged_all': return { kind: 'unchanged_all', type: { kind: 'bool' }, span: expr.span };
    case 'state_field': return { kind: 'state_field', field: expr.field.name, type: ctx.area.stateFields.get(expr.field.name)?.type ?? { kind: 'error' }, span: expr.span };
    case 'ref': return lowerRefExpr(expr, ctx, expectedHint);
    case 'paren': { const inner = lowerExpr(expr.inner, ctx, expectedHint); return { kind: 'paren', inner, type: inner.type, span: expr.span }; }
    case 'labeled': { const inner = lowerExpr(expr.expr, ctx, expectedHint); return { kind: 'labeled', label: expr.label.name, expr: inner, type: inner.type, span: expr.span }; }
    case 'unary': { const t: SemType = { kind: expr.op === 'not' ? 'bool' : 'int' }; return { kind: 'unary', op: expr.op, operand: lowerExpr(expr.operand, ctx, t), type: t, span: expr.span }; }
    case 'binary': return lowerBinaryExpr(expr, ctx, expectedHint);
    case 'field': {
      const target = lowerExpr(expr.target, ctx), tt = unwrapType(target.type), fn = expr.field.name;
      if (tt.kind === 'entity') return { kind: 'field', target, field: fn, targetKind: 'entity', targetName: tt.name, type: tt.fields.get(fn)?.type ?? { kind: 'error' }, span: expr.span };
      if (tt.kind === 'atom' || tt.kind === 'record') return { kind: 'field', target, field: fn, targetKind: tt.kind, ...(tt.name !== undefined ? { targetName: tt.name } : {}), type: tt.fields.get(fn) ?? { kind: 'error' }, span: expr.span };
      return { kind: 'field', target, field: fn, targetKind: 'unknown', type: { kind: 'error' }, span: expr.span };
    }
    case 'record_lit': return lowerRecordLit(expr, ctx, expectedHint);
    case 'with': {
      const target = lowerExpr(expr.target, ctx, expectedHint), u = unwrapType(target.type), schema = u.kind === 'record' ? u.fields : undefined;
      const fields = expr.fields.map((f) => ({ name: f.name.name, value: lowerExpr(f.value, ctx, schema?.get(f.name.name)), span: f.span }));
      return { kind: 'record_update', target, fields, ...(schema !== undefined ? { schema } : {}), type: target.type, span: expr.span };
    }
    case 'set_lit': case 'list_lit': {
      const k = expr.kind === 'set_lit' ? 'set' : 'list';
      const hinted = hintU?.kind === k && isUsableType(hintU.elem) ? hintU.elem : undefined;
      const { type: elemType, items: elements } = unifyRelower(
        expr.elements.map((e) => lowerExpr(e, ctx, hinted)), (el) => el.type,
        (_el, i, t) => lowerExpr(expr.elements[i]!, ctx, t), hinted, hintU?.kind === k ? hintU.elem : { kind: 'never' },
      );
      return { kind: expr.kind, elements, elemType, type: { kind: k, elem: elemType }, span: expr.span };
    }
    case 'map_of': {
      const hKey = hintU?.kind === 'map' && isUsableType(hintU.key) ? hintU.key : undefined;
      const hVal = hintU?.kind === 'map' && isUsableType(hintU.value) ? hintU.value : undefined;
      const { type: keyType, items: keys } = unifyRelower(
        expr.entries.map((e) => lowerExpr(e.key, ctx, hKey)), (k) => k.type,
        (_k, i, t) => lowerExpr(expr.entries[i]!.key, ctx, t), hKey, hintU?.kind === 'map' ? hintU.key : { kind: 'never' },
      );
      const { type: valType, items: vals } = unifyRelower(
        expr.entries.map((e) => lowerExpr(e.value, ctx, hVal)), (v) => v.type,
        (_v, i, t) => lowerExpr(expr.entries[i]!.value, ctx, t), hVal, hintU?.kind === 'map' ? hintU.value : { kind: 'never' },
      );
      const entries = expr.entries.map((e, i) => ({ key: keys[i]!, value: vals[i]!, span: e.span }));
      return { kind: 'map_of', entries, keyType, valType, type: { kind: 'map', key: keyType, value: valType }, span: expr.span };
    }
    case 'list_comp': {
      const iter = lowerExpr(expr.iter, ctx), itemType = iterElemType(iter.type);
      const subCtx = subLowerContext(ctx, new Map([[expr.item.name, itemType]]));
      const where = expr.where !== undefined ? lowerExpr(expr.where, subCtx, { kind: 'bool' }) : undefined;
      const body = lowerExpr(expr.expr, subCtx, hintU?.kind === 'list' ? hintU.elem : undefined);
      return { kind: 'list_comp', expr: body, item: expr.item.name, itemType, iter, ...(where !== undefined ? { where } : {}), type: { kind: 'list', elem: body.type }, span: expr.span };
    }
    case 'quantified': {
      const iter = lowerExpr(expr.iter, ctx), itemType = iterElemType(iter.type);
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'bool' });
      return { kind: 'quantified', quantifier: expr.quantifier, item: expr.item.name, itemType, iter, body, type: { kind: 'bool' }, span: expr.span };
    }
    case 'if': {
      const cond = lowerExpr(expr.cond, ctx, { kind: 'bool' }), rawBranches = [expr.thenExpr, expr.elseExpr];
      const { type, items: [thenExpr, elseExpr] } = unifyRelower(
        rawBranches.map((b) => lowerExpr(b, ctx, expectedHint)), (b) => b.type,
        (_b, i, t) => lowerExpr(rawBranches[i]!, ctx, t), undefined, expectedHint,
      );
      return { kind: 'if', cond, thenExpr: thenExpr!, elseExpr: elseExpr!, type, span: expr.span };
    }
    case 'let': {
      const declaredType = expr.type !== undefined ? resolveTypeExpr(ctx.area, ctx.program, expr.type, []) : undefined;
      const value = lowerExpr(expr.value, ctx, declaredType);
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.name.name, declaredType ?? value.type]])), expectedHint);
      return { kind: 'let', name: expr.name.name, value, body, needsRefinement: declaredType !== undefined && hasRefinement(declaredType), ...(declaredType !== undefined ? { declaredType } : {}), type: body.type, span: expr.span };
    }
    case 'match': {
      const scrutinee = lowerExpr(expr.scrutinee, ctx);
      const lowered = expr.arms.map((arm) => {
        const { irPat, bindings } = lowerPattern(arm.pattern, scrutinee.type, ctx);
        const armCtx = subLowerContext(ctx, bindings);
        return { irPat, armCtx, raw: arm.expr, expr: lowerExpr(arm.expr, armCtx, expectedHint), span: arm.span };
      });
      const { type, items } = unifyRelower(
        lowered, (a) => a.expr.type,
        (a, _i, t) => ({ ...a, expr: lowerExpr(a.raw, a.armCtx, t) }), undefined, expectedHint ?? { kind: 'error' },
      );
      return { kind: 'match', byPriority: expr.byPriority, scrutinee, arms: items.map((a) => ({ pattern: a.irPat, expr: a.expr, span: a.span })), type, span: expr.span };
    }
    case 'builtin': { const { args, type } = lowerBuiltinCall(expr.name, expr.args, ctx, expectedHint); return { kind: 'builtin', name: expr.name, args, type, span: expr.span }; }
    case 'call': return lowerCallExpr(expr, ctx, expectedHint);
  }
}

function lowerRefExpr(expr: Extract<Expr, { kind: 'ref' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const segs = expr.name.segments;
  if (segs.length === 1) { const local = ctx.vars.get(segs[0]!.name); if (local !== undefined) return { kind: 'local', name: segs[0]!.name, type: local, span: expr.span }; }
  const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, expectedHint).entry;
  if (ctor !== undefined) {
    const t = ctor.kind === 'union_variant' ? ctor.unionType : ctor.type, u = unwrapType(t);
    const ctorKind = ctor.kind === 'enum_member' ? 'enum' : ctor.kind === 'lattice_rung' ? 'lattice' : 'union_nullary';
    const typeName = ctor.kind === 'enum_member' ? ctor.enumName : ctor.kind === 'lattice_rung' ? ctor.latticeName : ctor.unionName;
    const ord = u.kind === 'enum' || u.kind === 'lattice' ? u.members.indexOf(ctor.name) : u.kind === 'union' ? [...u.variants.keys()].indexOf(ctor.name) : 0;
    return { kind: 'ctor_ref', ctorKind, typeName, memberOrVariant: ctor.name, ordinal: ord >= 0 ? ord : 0, type: t, span: expr.span };
  }
  const typeEntry = segs.length === 1 ? lookupType(ctx.area, segs[0]!.name) : segs.length === 2 ? ctx.program.areas.get(segs[0]!.name)?.types.get(segs[1]!.name) : undefined;
  if (typeEntry !== undefined) return { kind: 'type_ref', area: typeEntry.area, name: typeEntry.name, type: typeEntry.semType, span: expr.span };
  return { kind: 'unresolved', segments: segs.map((s) => s.name), type: { kind: 'error' }, span: expr.span };
}

function lowerRecordLit(expr: Extract<Expr, { kind: 'record_lit' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  let declType: SemType | undefined;
  let recT: Extract<SemType, { kind: 'record' }> | undefined;
  if (expr.typeRef !== undefined) { declType = resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []); const u = unwrapType(declType); if (u.kind === 'record') recT = u; }
  else if (expectedHint !== undefined) { const u = unwrapType(expectedHint); if (u.kind === 'record') { declType = expectedHint; recT = u; } }
  if (recT !== undefined) {
    const byName = new Map(expr.fields.map((f) => [f.name.name, f] as const));
    const ordered: typeof expr.fields[number][] = [];
    for (const k of recT.fields.keys()) { const f = byName.get(k); if (f !== undefined) { ordered.push(f); byName.delete(k); } }
    for (const extra of byName.values()) ordered.push(extra);
    const fields: IrFieldInit[] = ordered.map((f) => ({ name: f.name.name, value: lowerExpr(f.value, ctx, recT!.fields.get(f.name.name)), span: f.span }));
    return { kind: 'record_lit', ...(recT.name !== undefined ? { typeName: recT.name } : {}), fields, schema: recT.fields, type: declType!, span: expr.span };
  }
  const fields: IrFieldInit[] = expr.fields.map((f) => ({ name: f.name.name, value: lowerExpr(f.value, ctx), span: f.span }));
  const schema = new Map(fields.map((f) => [f.name, f.value.type] as const));
  return { kind: 'record_lit', fields, schema, type: { kind: 'record', area: ctx.area.areaName, fields: schema }, span: expr.span };
}

function lowerBinaryExpr(expr: Extract<Expr, { kind: 'binary' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
    const left = lowerExpr(expr.left, ctx, { kind: 'bool' }), right = lowerExpr(expr.right, ctx, { kind: 'bool' });
    return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type: { kind: 'bool' }, span: expr.span };
  }
  if (expr.op === '+' || expr.op === '-' || expr.op === '*' || expr.op === 'div' || expr.op === 'mod' || expr.op === '..') {
    const left = lowerExpr(expr.left, ctx, { kind: 'int' }), right = lowerExpr(expr.right, ctx, { kind: 'int' });
    return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type: expr.op === '..' ? { kind: 'error' } : { kind: 'int' }, span: expr.span };
  }
  if (expr.op === 'in' || expr.op === 'not in') {
    const right = lowerExpr(expr.right, ctx), rt = unwrapType(right.type);
    const leftHint = right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum') ? right.type : rt.kind === 'set' || rt.kind === 'list' ? rt.elem : rt.kind === 'map' ? rt.key : undefined;
    const left = lowerExpr(expr.left, ctx, leftHint);
    return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type: { kind: 'bool' }, span: expr.span };
  }
  const isSetOp = expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff';
  const seedHint = isSetOp ? expectedHint : undefined;
  const { left, right } = unifyBinaryOperands(expr.left, expr.right, seedHint, (e, h) => lowerExpr(e, ctx, h));
  const type: SemType = isSetOp ? (unwrapType(left.type).kind === 'set' && !containsNeverType(left.type) ? left.type : right.type) : { kind: 'bool' };
  return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type, span: expr.span };
}

function lowerCallExpr(expr: Extract<Expr, { kind: 'call' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  if (expr.callee.kind !== 'ref') {
    const args = expr.args.map((a) => lowerExpr(a, ctx));
    return { kind: 'call', target: { kind: 'unresolved', name: '<expr>', isStateReader: false, paramTypes: args.map((a) => a.type) }, args, type: expectedHint ?? { kind: 'error' }, span: expr.span };
  }
  const qn = expr.callee.name, segs = qn.segments, shortName = segs[segs.length - 1]!.name;
  const cl = lookupCallable(ctx.area, ctx.program, qn).entry;
  if (cl !== undefined) {
    const paramTypes = cl.params.map((p) => p.type), args = expr.args.map((a, i) => lowerExpr(a, ctx, paramTypes[i]));
    const target: IrCallTarget = cl.kind === 'rule' || cl.kind === 'grid' || cl.kind === 'binds_fn'
      ? { kind: cl.kind, area: cl.area, name: cl.name, isStateReader: cl.purity === 'state_reader', paramTypes }
      : { kind: 'unresolved', area: cl.area, name: cl.name, isStateReader: false, paramTypes };
    return { kind: 'call', target, args, type: cl.returnType, span: expr.span };
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, qn, expectedHint).entry;
  if (ctor?.kind === 'union_variant') {
    const u = unwrapType(ctor.unionType), ord = u.kind === 'union' ? [...u.variants.keys()].indexOf(ctor.name) : 0;
    const args = expr.args.map((a, i) => lowerExpr(a, ctx, ctor.argTypes[i]));
    return { kind: 'call', target: { kind: 'union_variant', area: ctor.area, typeName: ctor.unionName, name: ctor.name, isStateReader: false, paramTypes: ctor.argTypes, ordinal: ord >= 0 ? ord : 0 }, args, type: ctor.unionType, span: expr.span };
  }
  if (segs.length === 1 && BUILTIN_FUNCTION_NAMES.has(shortName)) {
    const { args, type } = lowerBuiltinCall(shortName, expr.args, ctx, expectedHint);
    return { kind: 'call', target: { kind: 'builtin', name: shortName, isStateReader: STATE_READER_BUILTINS.has(shortName), paramTypes: args.map((a) => a.type) }, args, type, span: expr.span };
  }
  const args = expr.args.map((a) => lowerExpr(a, ctx));
  return { kind: 'call', target: { kind: 'unresolved', name: segs.map((s) => s.name).join('::'), isStateReader: false, paramTypes: args.map((a) => a.type) }, args, type: expectedHint ?? { kind: 'error' }, span: expr.span };
}

function lowerBuiltinCall(
  name: string,
  rawArgs: readonly Expr[],
  ctx: LowerContext,
  expectedHint?: SemType,
): { readonly args: readonly IrExpr[]; readonly type: SemType } {
  const sig = SIMPLE_BUILTINS[name];
  if (sig !== undefined) return { args: rawArgs.map((a) => lowerExpr(a, ctx, sig[0] !== undefined ? { kind: sig[0] } : undefined)), type: { kind: sig[1] } };
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  switch (name) {
    case 'some': {
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, hintU?.kind === 'option' ? hintU.elem : undefined) : undefined;
      return { args: a0 !== undefined ? [a0] : [], type: { kind: 'option', elem: a0?.type ?? { kind: 'never' } } };
    }
    case 'ok': case 'err': {
      const isOk = name === 'ok', a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, hintU?.kind === 'result' ? (isOk ? hintU.ok : hintU.err) : undefined) : undefined;
      const t = a0?.type ?? { kind: 'never' as const }, other = hintU?.kind === 'result' ? (isOk ? hintU.err : hintU.ok) : { kind: 'never' as const };
      return { args: a0 !== undefined ? [a0] : [], type: { kind: 'result', ok: isOk ? t : other, err: isOk ? other : t } };
    }
    case 'bottom': case 'top': case 'instances': {
      const args = rawArgs.map((a) => lowerExpr(a, ctx)), t0 = args[0]?.type;
      return { args, type: name === 'instances' ? { kind: 'set', elem: t0 ?? { kind: 'error' } } : (t0 ?? expectedHint ?? { kind: 'error' }) };
    }
    case 'min': case 'max': case 'concat': {
      if (rawArgs.length === 0) return { args: [], type: name === 'concat' ? { kind: 'list', elem: { kind: 'never' } } : (expectedHint ?? { kind: 'error' }) };
      const a0 = lowerExpr(rawArgs[0]!, ctx, expectedHint);
      return { args: [a0, ...rawArgs.slice(1).map((a) => lowerExpr(a, ctx, a0.type))], type: a0.type };
    }
    case 'min_of': case 'max_of': {
      if (rawArgs.length === 0) return { args: [], type: expectedHint ?? { kind: 'error' } };
      const a0 = lowerExpr(rawArgs[0]!, ctx), col = unwrapType(a0.type), elemT = col.kind === 'set' || col.kind === 'list' ? col.elem : expectedHint;
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, elemT) : undefined;
      return { args: a1 !== undefined ? [a0, a1] : [a0], type: elemT ?? a1?.type ?? { kind: 'error' } };
    }
    case 'get': case 'put': case 'remove': case 'keys': {
      if (rawArgs.length === 0) return { args: [], type: name === 'get' ? { kind: 'option', elem: { kind: 'error' } } : name === 'keys' ? { kind: 'set', elem: { kind: 'never' } } : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } } };
      const a0 = lowerExpr(rawArgs[0]!, ctx, name === 'put' || name === 'remove' ? expectedHint : undefined), mt = unwrapType(a0.type), args: IrExpr[] = [a0];
      if (rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, mt.kind === 'map' ? mt.key : undefined));
      if (rawArgs[2] !== undefined) args.push(lowerExpr(rawArgs[2], ctx, mt.kind === 'map' ? mt.value : undefined));
      return { args, type: name === 'get' ? { kind: 'option', elem: mt.kind === 'map' ? mt.value : { kind: 'error' } } : name === 'keys' ? { kind: 'set', elem: mt.kind === 'map' ? mt.key : { kind: 'never' } } : a0.type };
    }
    case 'unwrap_or': {
      if (rawArgs.length === 0) return { args: [], type: expectedHint ?? { kind: 'error' } };
      let a0 = lowerExpr(rawArgs[0]!, ctx);
      const ot = unwrapType(a0.type), fbInitial = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, expectedHint) : undefined, fbElemT = expectedHint ?? fbInitial?.type;
      const elemT = ot.kind === 'option' && ot.elem.kind !== 'never' && ot.elem.kind !== 'error' && (fbElemT === undefined || optionDepth(ot.elem) >= optionDepth(fbElemT)) ? ot.elem : fbElemT;
      if (elemT !== undefined && containsNeverType(a0.type)) a0 = lowerExpr(rawArgs[0]!, ctx, { kind: 'option', elem: elemT });
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, elemT) : undefined;
      return { args: a1 !== undefined ? [a0, a1] : [a0], type: elemT ?? { kind: 'error' } };
    }
    case 'map_empty': return { args: [], type: expectedHint ?? { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } } };
    case 'next': case 'at': {
      if (name === 'next') { const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, expectedHint) : undefined; return { args: a0 !== undefined ? [a0] : [], type: a0?.type ?? { kind: 'error' } }; }
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, { kind: 'state' }) : undefined;
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, expectedHint) : undefined;
      return { args: [a0, a1].filter((x): x is IrExpr => x !== undefined), type: a1?.type ?? { kind: 'error' } };
    }
    default: return { args: rawArgs.map((a) => lowerExpr(a, ctx)), type: expectedHint ?? { kind: 'error' } };
  }
}
