import type { Expr } from '../ast.ts';
import {
  lookupCallable, lookupType, resolveConstructor, resolveNamedTypeRef, resolveTypeExpr,
  type AreaEnv, type ProgramEnv,
} from '../env.ts';
import { containsTypeParam, inferTypeParams } from '../resolver/generics.ts';
import { BUILTIN_FUNCTION_NAMES, containsNeverType, isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import { hasRefinement } from './canonical.ts';
import { lowerBuiltinCall } from './lower-builtins.ts';
import { lowerPattern } from './lower-patterns.ts';
import {
  requestMonoRule, resolveGenericRecordInst, resolveGenericUnionInst, resolveTypeInCtx,
  type ProgramMonoState,
} from './monomorphize.ts';
import type { IrCallTarget, IrExpr, IrFieldInit } from './types.ts';
import { isUsableType, unifyBinaryOperands, unifyRelower } from './unify.ts';

export { lowerPattern } from './lower-patterns.ts';

export interface LowerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly vars: ReadonlyMap<string, SemType>;
  readonly varNames?: ReadonlyMap<string, string>;
  readonly unwrapOptionVars?: ReadonlyMap<string, { readonly optType: SemType; readonly elemType: SemType }>;
  readonly selfType?: SemType;
  readonly pureCache?: WeakMap<Expr, IrExpr>;
  readonly typeSubst?: ReadonlyMap<string, SemType>;
  readonly monoState?: ProgramMonoState;
}

const STATE_READER_BUILTINS: ReadonlySet<string> = new Set([
  'instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged',
]);

export function subLowerContext(ctx: LowerContext, extraVars: ReadonlyMap<string, SemType>): LowerContext {
  if (extraVars.size === 0) return ctx;
  const vars = new Map(ctx.vars);
  const varNames = ctx.varNames !== undefined ? new Map(ctx.varNames) : undefined;
  const unwrapOptionVars = ctx.unwrapOptionVars !== undefined ? new Map(ctx.unwrapOptionVars) : undefined;
  for (const [k, v] of extraVars) {
    vars.set(k, v);
    varNames?.delete(k);
    unwrapOptionVars?.delete(k);
  }
  return {
    area: ctx.area, program: ctx.program, vars,
    ...(varNames !== undefined && varNames.size > 0 ? { varNames } : {}),
    ...(unwrapOptionVars !== undefined && unwrapOptionVars.size > 0 ? { unwrapOptionVars } : {}),
    ...(ctx.selfType !== undefined ? { selfType: ctx.selfType } : {}),
    ...(ctx.pureCache !== undefined ? { pureCache: ctx.pureCache } : {}),
    ...(ctx.typeSubst !== undefined ? { typeSubst: ctx.typeSubst } : {}),
    ...(ctx.monoState !== undefined ? { monoState: ctx.monoState } : {}),
  };
}

function rType(t: SemType, ctx: LowerContext): SemType {
  return resolveTypeInCtx(t, ctx.typeSubst, ctx.monoState);
}

function iterElemType(t: SemType): SemType {
  const u = unwrapType(t);
  return u.kind === 'list' || u.kind === 'set' ? u.elem : { kind: 'error' };
}

/** Lowers an expression AST node into a typed, desugared `IrExpr`. */
export function lowerExpr(expr: Expr, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const canCache = ctx.pureCache !== undefined && ctx.vars.size === 0 && (ctx.varNames?.size ?? 0) === 0 && (ctx.unwrapOptionVars?.size ?? 0) === 0 && ctx.selfType === undefined && ctx.typeSubst === undefined && expectedHint === undefined;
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
    case 'hole': return { kind: 'hole', ...(expr.question !== undefined ? { question: expr.question.value } : {}), type: expectedHint ?? { kind: 'never' }, span: expr.span };
    case 'self': return { kind: 'self', type: ctx.selfType ?? { kind: 'error' }, span: expr.span };
    case 'unchanged_all': return { kind: 'unchanged_all', type: { kind: 'bool' }, span: expr.span };
    case 'state_field': {
      const targetAreaName = expr.area?.name ?? ctx.area.areaName;
      const targetArea = targetAreaName === ctx.area.areaName ? ctx.area : ctx.program.areas.get(targetAreaName);
      return { kind: 'state_field', area: targetAreaName, field: expr.field.name, type: targetArea?.stateFields.get(expr.field.name)?.type ?? { kind: 'error' }, span: expr.span };
    }
    case 'ref': return lowerRefExpr(expr, ctx, expectedHint);
    case 'paren': { const inner = lowerExpr(expr.inner, ctx, expectedHint); return { kind: 'paren', inner, type: inner.type, span: expr.span }; }
    case 'labeled': { const inner = lowerExpr(expr.expr, ctx, expectedHint); return { kind: 'labeled', label: expr.label.name, expr: inner, type: inner.type, span: expr.span }; }
    case 'unary': {
      if (expr.op === 'not') {
        return { kind: 'unary', op: 'not', operand: lowerExpr(expr.operand, ctx, { kind: 'bool' }), type: { kind: 'bool' }, span: expr.span };
      }
      const operand = lowerExpr(expr.operand, ctx, hintU?.kind === 'duration' ? { kind: 'duration' } : undefined);
      const t: SemType = unwrapType(operand.type).kind === 'duration' ? { kind: 'duration' } : { kind: 'int' };
      return { kind: 'unary', op: '-', operand, type: t, span: expr.span };
    }
    case 'binary': return lowerBinaryExpr(expr, ctx, expectedHint);
    case 'field': {
      let target = lowerExpr(expr.target, ctx), tt = unwrapType(target.type), fn = expr.field.name;
      if (tt.kind === 'option' && ctx.unwrapOptionVars !== undefined) {
        let rawTgt = expr.target;
        while (rawTgt.kind === 'paren') rawTgt = rawTgt.inner;
        const uInfo = rawTgt.kind === 'ref' && rawTgt.name.segments.length === 1 ? ctx.unwrapOptionVars.get(rawTgt.name.segments[0]!.name) : undefined;
        if (uInfo !== undefined) { target = { kind: 'builtin', name: '__unwrap_some', args: [{ ...target, type: uInfo.optType }], type: uInfo.elemType, span: target.span }; tt = unwrapType(uInfo.elemType); }
      }
      if (tt.kind === 'entity') return { kind: 'field', target, field: fn, targetKind: 'entity', targetArea: tt.area, targetName: tt.name, type: tt.fields.get(fn)?.type ?? { kind: 'error' }, span: expr.span };
      if (tt.kind === 'atom' || tt.kind === 'record') return { kind: 'field', target, field: fn, targetKind: tt.kind, targetArea: tt.area ?? ctx.area.areaName, ...(tt.name !== undefined ? { targetName: tt.name } : {}), type: tt.fields.get(fn) ?? { kind: 'error' }, span: expr.span };
      return { kind: 'field', target, field: fn, targetKind: 'unknown', type: { kind: 'error' }, span: expr.span };
    }
    case 'tuple_proj': {
      const target = lowerExpr(expr.target, ctx), tt = unwrapType(target.type);
      const type = tt.kind === 'tuple' ? (tt.elems[expr.index] ?? { kind: 'error' as const }) : { kind: 'error' as const };
      return { kind: 'tuple_proj', target, index: expr.index, type, span: expr.span };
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
    case 'tuple_lit': {
      const elements = expr.elements.map((el, i) => lowerExpr(el, ctx, hintU?.kind === 'tuple' ? hintU.elems[i] : undefined));
      const elemTypes = elements.map((el) => el.type);
      return { kind: 'tuple_lit', elements, elemTypes, type: { kind: 'tuple', elems: elemTypes }, span: expr.span };
    }
    case 'map_of': {
      const hKey = hintU?.kind === 'map' && isUsableType(hintU.key) ? hintU.key : undefined;
      const hVal = hintU?.kind === 'map' && isUsableType(hintU.value) ? hintU.value : undefined;
      if (expr.comp !== undefined) {
        const iter = lowerExpr(expr.comp.iter, ctx);
        const itemType = iterElemType(iter.type);
        const subCtx = subLowerContext(ctx, new Map([[expr.comp.item.name, itemType]]));
        const where = expr.comp.where !== undefined ? lowerExpr(expr.comp.where, subCtx, { kind: 'bool' }) : undefined;
        const key = lowerExpr(expr.comp.key, subCtx, hKey);
        const value = lowerExpr(expr.comp.value, subCtx, hVal);
        return {
          kind: 'map_of',
          entries: [],
          comp: { key, value, item: expr.comp.item.name, itemType, iter, ...(where !== undefined ? { where } : {}) },
          keyType: key.type,
          valType: value.type,
          type: { kind: 'map', key: key.type, value: value.type },
          span: expr.span,
        };
      }
      const { type: keyType, items: keys } = unifyRelower(expr.entries.map((e) => lowerExpr(e.key, ctx, hKey)), (k) => k.type, (_k, i, t) => lowerExpr(expr.entries[i]!.key, ctx, t), hKey, hintU?.kind === 'map' ? hintU.key : { kind: 'never' });
      const { type: valType, items: vals } = unifyRelower(expr.entries.map((e) => lowerExpr(e.value, ctx, hVal)), (v) => v.type, (_v, i, t) => lowerExpr(expr.entries[i]!.value, ctx, t), hVal, hintU?.kind === 'map' ? hintU.value : { kind: 'never' });
      return { kind: 'map_of', entries: expr.entries.map((e, i) => ({ key: keys[i]!, value: vals[i]!, span: e.span })), keyType, valType, type: { kind: 'map', key: keyType, value: valType }, span: expr.span };
    }
    case 'set_comp':
    case 'list_comp': {
      const isSet = expr.kind === 'set_comp';
      const iter = lowerExpr(expr.iter, ctx), itemType = iterElemType(iter.type);
      const subCtx = subLowerContext(ctx, new Map([[expr.item.name, itemType]]));
      const where = expr.where !== undefined ? lowerExpr(expr.where, subCtx, { kind: 'bool' }) : undefined;
      const body = lowerExpr(expr.expr, subCtx, hintU?.kind === (isSet ? 'set' : 'list') ? hintU.elem : undefined);
      return { kind: expr.kind, expr: body, item: expr.item.name, itemType, iter, ...(where !== undefined ? { where } : {}), type: { kind: isSet ? 'set' : 'list', elem: body.type }, span: expr.span };
    }
    case 'closure': {
      const hintSet = hintU?.kind === 'set' ? hintU : undefined;
      const roots = lowerExpr(expr.roots, ctx, hintSet), rootsU = unwrapType(roots.type), rootsIsSet = rootsU.kind === 'set';
      const itemType = rootsIsSet ? (rootsU.elem.kind === 'never' && hintSet !== undefined ? hintSet.elem : rootsU.elem) : roots.type;
      const step = lowerExpr(expr.step, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'set', elem: itemType });
      const stepIsSet = unwrapType(step.type).kind === 'set';
      return { kind: 'closure', inclusive: expr.inclusive, item: expr.item.name, itemType, roots, rootsIsSet, step, stepIsSet, type: { kind: 'set', elem: itemType }, span: expr.span };
    }
    case 'terminal': {
      const elemHint = hintU?.kind === 'option' && hintU.elem.kind !== 'never' ? hintU.elem : undefined;
      let start = lowerExpr(expr.start, ctx, elemHint);
      const initStepElem = elemHint !== undefined ? (lub(start.type, elemHint) ?? elemHint) : start.type;
      let step = lowerExpr(expr.step, subLowerContext(ctx, new Map([[expr.item.name, start.type]])), { kind: 'option', elem: initStepElem });
      const stepU = unwrapType(step.type);
      let itemType = start.type;
      if (stepU.kind === 'option' && stepU.elem.kind !== 'never' && stepU.elem.kind !== 'error') {
        const unified = lub(start.type, stepU.elem);
        if (unified !== null && unified.kind !== 'error') {
          start = lowerExpr(expr.start, ctx, unified);
          itemType = unified;
          step = lowerExpr(expr.step, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'option', elem: itemType });
        }
      }
      return { kind: 'terminal', item: expr.item.name, itemType, start, step, type: { kind: 'option', elem: itemType }, span: expr.span };
    }
    case 'join_over': {
      const iter = lowerExpr(expr.iter, ctx);
      const iterU = unwrapType(iter.type);
      const itemType = iterElemType(iter.type);
      const iterKind = iterU.kind === 'list' ? 'list' : 'set';
      const bodyHint = hintU?.kind === 'lattice' ? expectedHint : undefined;
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), bodyHint);
      return { kind: 'join_over', item: expr.item.name, itemType, iter, iterKind, body, type: body.type, span: expr.span };
    }
    case 'quantified': {
      const iter = lowerExpr(expr.iter, ctx), itemType = iterElemType(iter.type);
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'bool' });
      return { kind: 'quantified', quantifier: expr.quantifier, item: expr.item.name, itemType, iter, body, type: { kind: 'bool' }, span: expr.span };
    }
    case 'if': {
      const cond = lowerExpr(expr.cond, ctx, { kind: 'bool' }), rawBranches = [expr.thenExpr, expr.elseExpr];
      const { type, items: [thenExpr, elseExpr] } = unifyRelower(rawBranches.map((b) => lowerExpr(b, ctx, expectedHint)), (b) => b.type, (_b, i, t) => lowerExpr(rawBranches[i]!, ctx, t), undefined, expectedHint);
      return { kind: 'if', cond, thenExpr: thenExpr!, elseExpr: elseExpr!, type, span: expr.span };
    }
    case 'let': {
      const declaredType = expr.type !== undefined ? rType(resolveTypeExpr(ctx.area, ctx.program, expr.type, []), ctx) : undefined;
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
      const { type, items } = unifyRelower(lowered, (a) => a.expr.type, (a, _i, t) => ({ ...a, expr: lowerExpr(a.raw, a.armCtx, t) }), undefined, expectedHint ?? { kind: 'error' });
      return { kind: 'match', byPriority: expr.byPriority, scrutinee, arms: items.map((a) => ({ pattern: a.irPat, expr: a.expr, span: a.span })), type, span: expr.span };
    }
    case 'builtin': {
      const { args, type } = lowerBuiltinCall(expr.name, expr.args, ctx, lowerExpr, expectedHint);
      return { kind: 'builtin', name: expr.name, args, type, span: expr.span };
    }
    case 'call': return lowerCallExpr(expr, ctx, expectedHint);
  }
}

function lowerRefExpr(expr: Extract<Expr, { kind: 'ref' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const segs = expr.name.segments;
  if (segs.length === 1) {
    const segName = segs[0]!.name;
    const local = ctx.vars.get(segName);
    if (local !== undefined) {
      const localNode: IrExpr = { kind: 'local', name: ctx.varNames?.get(segName) ?? segName, type: local, span: expr.span };
      const uInfo = ctx.unwrapOptionVars?.get(segName);
      const hk = expectedHint !== undefined ? unwrapType(expectedHint).kind : undefined;
      return uInfo !== undefined && hk !== undefined && hk !== 'option' && hk !== 'error' && hk !== 'never' && hk !== 'type_param' && isSubtype(uInfo.elemType, expectedHint!)
        ? { kind: 'builtin', name: '__unwrap_some', args: [{ ...localNode, type: uInfo.optType }], type: uInfo.elemType, span: expr.span }
        : localNode;
    }
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, expectedHint).entry;
  if (ctor !== undefined) {
    let t = ctor.kind === 'union_variant' ? ctor.unionType : ctor.type;
    if (ctor.kind === 'union_variant') {
      const inst = resolveGenericUnionInst(ctor, expectedHint, undefined, ctx.program, ctx.monoState);
      if (inst !== null) t = inst;
    }
    const u = unwrapType(t);
    const ctorKind = ctor.kind === 'enum_member' ? 'enum' : ctor.kind === 'lattice_rung' ? 'lattice' : 'union_nullary';
    const typeName = u.kind === 'union' ? u.name : ctor.kind === 'enum_member' ? ctor.enumName : ctor.kind === 'lattice_rung' ? ctor.latticeName : ctor.unionName;
    const ord = u.kind === 'enum' || u.kind === 'lattice' ? u.members.indexOf(ctor.name) : u.kind === 'union' ? [...u.variants.keys()].indexOf(ctor.name) : 0;
    return { kind: 'ctor_ref', ctorKind, typeName, memberOrVariant: ctor.name, ordinal: ord >= 0 ? ord : 0, type: t, span: expr.span };
  }
  const typeEntry = segs.length === 1 ? lookupType(ctx.area, segs[0]!.name) : segs.length === 2 ? ctx.program.areas.get(segs[0]!.name)?.types.get(segs[1]!.name) : undefined;
  if (typeEntry !== undefined) return { kind: 'type_ref', area: typeEntry.area, name: typeEntry.name, type: rType(typeEntry.semType, ctx), span: expr.span };
  return { kind: 'unresolved', segments: segs.map((s) => s.name), type: { kind: 'error' }, span: expr.span };
}

function lowerRecordLit(expr: Extract<Expr, { kind: 'record_lit' }>, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  let declType: SemType | undefined;
  let recT: Extract<SemType, { kind: 'record' }> | undefined;
  if (expr.typeRef !== undefined) {
    const tEntry = expr.typeRef.area !== undefined
      ? ctx.program.areas.get(expr.typeRef.area.name)?.types.get(expr.typeRef.name.name)
      : lookupType(ctx.area, expr.typeRef.name.name);
    if (tEntry?.typeParams !== undefined && tEntry.typeParams.length > 0 && unwrapType(tEntry.semType).kind === 'record') {
      const explicitArgs = expr.typeArgs?.map((ta) => rType(resolveTypeExpr(ctx.area, ctx.program, ta, []), ctx));
      const baseFields = (unwrapType(tEntry.semType) as Extract<SemType, { kind: 'record' }>).fields;
      const loweredRaw = expr.fields.map((f) => ({ name: f.name.name, ir: lowerExpr(f.value, ctx), rawField: baseFields.get(f.name.name) }));
      const inst = resolveGenericRecordInst(
        tEntry, explicitArgs, expectedHint,
        loweredRaw.flatMap((x) => x.rawField !== undefined ? [x.rawField] : []),
        loweredRaw.flatMap((x) => x.rawField !== undefined ? [x.ir.type] : []),
        ctx.program, ctx.monoState,
      );
      if (inst !== null && unwrapType(inst).kind === 'record') { declType = inst; recT = unwrapType(inst) as Extract<SemType, { kind: 'record' }>; }
    }
    if (recT === undefined) {
      declType = rType(resolveNamedTypeRef(ctx.area, ctx.program, expr.typeRef, []), ctx);
      const u = unwrapType(declType);
      if (u.kind === 'record') recT = u;
    }
  } else if (expectedHint !== undefined) {
    const u = unwrapType(expectedHint);
    if (u.kind === 'record') { declType = expectedHint; recT = u; }
  }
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
    const left = lowerExpr(expr.left, ctx), right = lowerExpr(expr.right, ctx);
    const lu = unwrapType(left.type), ru = unwrapType(right.type);
    let type: SemType = expr.op === '..' ? { kind: 'error' } : { kind: 'int' };
    if (expr.op === '+') {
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
    const right = lowerExpr(expr.right, ctx), rt = unwrapType(right.type);
    const leftHint = right.kind === 'type_ref' && (rt.kind === 'subset' || rt.kind === 'enum') ? right.type : rt.kind === 'set' || rt.kind === 'list' ? rt.elem : rt.kind === 'map' ? rt.key : undefined;
    const left = lowerExpr(expr.left, ctx, leftHint);
    return { kind: 'binary', op: expr.op, left, right, leftType: left.type, rightType: right.type, type: { kind: 'bool' }, span: expr.span };
  }
  const isSetOp = expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff';
  const { left, right } = unifyBinaryOperands(expr.left, expr.right, isSetOp ? expectedHint : undefined, (e, h) => lowerExpr(e, ctx, h));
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
    if (cl.kind === 'rule' && cl.typeParams !== undefined && cl.typeParams.length > 0) {
      let args = expr.args.map((a, i) => lowerExpr(a, ctx, cl.params[i] && !containsTypeParam(cl.params[i]!.type) ? rType(cl.params[i]!.type, ctx) : undefined));
      const inferred = inferTypeParams(cl.typeParams, cl.params.map((p) => p.type), args.map((a) => a.type), expectedHint !== undefined ? { pat: cl.returnType, expected: expectedHint } : undefined);
      if (inferred !== null) {
        const subst = new Map<string, SemType>(cl.typeParams.map((tp, i) => [tp, inferred[i]!]));
        const paramTypes = cl.params.map((p) => resolveTypeInCtx(p.type, subst, ctx.monoState));
        args = args.map((a, i) => paramTypes[i] !== undefined && (containsNeverType(a.type) || !isSubtype(a.type, paramTypes[i]!)) ? lowerExpr(expr.args[i]!, ctx, paramTypes[i]) : a);
        const monoName = requestMonoRule(ctx.monoState, ctx.program, cl, inferred);
        return { kind: 'call', target: { kind: 'rule', area: cl.area, name: monoName, isStateReader: cl.purity === 'state_reader', paramTypes }, args, type: resolveTypeInCtx(cl.returnType, subst, ctx.monoState), span: expr.span };
      }
    }
    const paramTypes = cl.params.map((p) => rType(p.type, ctx)), args = expr.args.map((a, i) => lowerExpr(a, ctx, paramTypes[i]));
    if (cl.kind === 'query') {
      const retT = rType(cl.returnType, ctx);
      const errT = rType(cl.errorType, ctx);
      const fullT: SemType = errT.kind !== 'never' ? { kind: 'result', ok: retT, err: errT } : retT;
      return { kind: 'call', target: { kind: 'query', area: cl.area, name: cl.name, isStateReader: true, paramTypes, errorType: errT }, args, type: fullT, span: expr.span };
    }
    const target: IrCallTarget = cl.kind === 'rule' || cl.kind === 'grid' || cl.kind === 'binds_fn'
      ? { kind: cl.kind, area: cl.area, name: cl.name, isStateReader: cl.purity === 'state_reader', paramTypes }
      : { kind: 'unresolved', area: cl.area, name: cl.name, isStateReader: false, paramTypes };
    const retT = 'returnType' in cl ? rType(cl.returnType, ctx) : { kind: 'error' as const };
    return { kind: 'call', target, args, type: retT, span: expr.span };
  }
  const ctor = resolveConstructor(ctx.area, ctx.program, qn, expectedHint).entry;
  if (ctor?.kind === 'union_variant') {
    const rawArgs = expr.args.map((a, i) => lowerExpr(a, ctx, ctor.argTypes[i] && !containsTypeParam(ctor.argTypes[i]!) ? ctor.argTypes[i] : undefined));
    const instUnion = resolveGenericUnionInst(ctor, expectedHint, rawArgs.map((a) => a.type), ctx.program, ctx.monoState) ?? ctor.unionType;
    const u = unwrapType(instUnion), ord = u.kind === 'union' ? [...u.variants.keys()].indexOf(ctor.name) : 0;
    const paramTypes = u.kind === 'union' ? (u.variants.get(ctor.name) ?? ctor.argTypes) : ctor.argTypes;
    const args = rawArgs.map((a, i) => paramTypes[i] !== undefined && (containsNeverType(a.type) || !isSubtype(a.type, paramTypes[i]!)) ? lowerExpr(expr.args[i]!, ctx, paramTypes[i]) : a);
    return { kind: 'call', target: { kind: 'union_variant', area: ctor.area, typeName: u.kind === 'union' ? u.name : ctor.unionName, name: ctor.name, isStateReader: false, paramTypes, ordinal: ord >= 0 ? ord : 0 }, args, type: instUnion, span: expr.span };
  }
  if (segs.length === 1 && BUILTIN_FUNCTION_NAMES.has(shortName)) {
    const { args, type } = lowerBuiltinCall(shortName, expr.args, ctx, lowerExpr, expectedHint);
    return { kind: 'call', target: { kind: 'builtin', name: shortName, isStateReader: STATE_READER_BUILTINS.has(shortName), paramTypes: args.map((a) => a.type) }, args, type, span: expr.span };
  }
  const args = expr.args.map((a) => lowerExpr(a, ctx));
  return { kind: 'call', target: { kind: 'unresolved', name: segs.map((s) => s.name).join('::'), isStateReader: false, paramTypes: args.map((a) => a.type) }, args, type: expectedHint ?? { kind: 'error' }, span: expr.span };
}
