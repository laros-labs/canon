import type { Expr } from '../ast.ts';
import { lookupType, resolveConstructor, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import { hasRefinement } from './canonical.ts';
import { lowerBuiltinCall } from './lower-builtins.ts';
import { lowerBinaryExpr, lowerCallExpr, lowerRecordLit } from './lower-expr-helpers.ts';
import { lowerPattern } from './lower-patterns.ts';
import { lowerDecimalLit, resolveTerminalAcyclicMaxHops } from './lower-v09.ts';
import { resolveGenericUnionInst, resolveTypeInCtx, type ProgramMonoState } from './monomorphize.ts';
import type { IrExpr } from './types.ts';
import { isUsableType, unifyRelower } from './unify.ts';

export { lowerPattern } from './lower-patterns.ts';

export interface LowerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly vars: ReadonlyMap<string, SemType>;
  readonly varNames?: ReadonlyMap<string, string>;
  readonly unwrapOptionVars?: ReadonlyMap<string, { readonly optType: SemType; readonly elemType: SemType }>;
  readonly selfType?: SemType;
  readonly selfFieldAliases?: ReadonlyMap<string, SemType>;
  readonly pureCache?: WeakMap<Expr, IrExpr>;
  readonly typeSubst?: ReadonlyMap<string, SemType>;
  readonly monoState?: ProgramMonoState;
  readonly constVisiting?: ReadonlySet<string>;
}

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
    area: ctx.area,
    program: ctx.program,
    vars,
    ...(varNames !== undefined && varNames.size > 0 ? { varNames } : {}),
    ...(unwrapOptionVars !== undefined && unwrapOptionVars.size > 0 ? { unwrapOptionVars } : {}),
    ...(ctx.selfType !== undefined ? { selfType: ctx.selfType } : {}),
    ...(ctx.selfFieldAliases !== undefined ? { selfFieldAliases: ctx.selfFieldAliases } : {}),
    ...(ctx.pureCache !== undefined ? { pureCache: ctx.pureCache } : {}),
    ...(ctx.typeSubst !== undefined ? { typeSubst: ctx.typeSubst } : {}),
    ...(ctx.monoState !== undefined ? { monoState: ctx.monoState } : {}),
    ...(ctx.constVisiting !== undefined ? { constVisiting: ctx.constVisiting } : {}),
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
  const canCache =
    ctx.pureCache !== undefined &&
    ctx.vars.size === 0 &&
    (ctx.varNames?.size ?? 0) === 0 &&
    (ctx.unwrapOptionVars?.size ?? 0) === 0 &&
    ctx.selfType === undefined &&
    ctx.typeSubst === undefined &&
    expectedHint === undefined;
  if (canCache) {
    const cached = ctx.pureCache!.get(expr);
    if (cached !== undefined) return cached;
  }
  const result = lowerExprUncached(expr, ctx, expectedHint);
  if (canCache) ctx.pureCache!.set(expr, result);
  return result;
}

function lowerExprUncached(expr: Expr, ctx: LowerContext, expectedHint?: SemType): IrExpr {
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  switch (expr.kind) {
    case 'unit':
      return { kind: 'unit', type: { kind: 'unit' }, span: expr.span };
    case 'bool':
      return { kind: 'bool', value: expr.value, type: { kind: 'bool' }, span: expr.span };
    case 'int':
      return { kind: 'int', raw: expr.raw, value: BigInt(expr.value), type: { kind: 'int' }, span: expr.span };
    case 'decimal':
      return lowerDecimalLit(expr, expectedHint);
    case 'lambda':
      return { kind: 'unit', type: { kind: 'error' }, span: expr.span };
    case 'string':
      return { kind: 'string', value: expr.value, type: { kind: 'string' }, span: expr.span };
    case 'none':
      return {
        kind: 'none',
        type: hintU?.kind === 'option' ? expectedHint! : { kind: 'option', elem: { kind: 'never' } },
        span: expr.span,
      };
    case 'hole':
      return {
        kind: 'hole',
        ...(expr.question !== undefined ? { question: expr.question.value } : {}),
        type: expectedHint ?? { kind: 'never' },
        span: expr.span,
      };
    case 'self':
      return { kind: 'self', type: ctx.selfType ?? { kind: 'error' }, span: expr.span };
    case 'unchanged_all':
      return { kind: 'unchanged_all', type: { kind: 'bool' }, span: expr.span };
    case 'state_field': {
      const targetAreaName = expr.area?.name ?? ctx.area.areaName;
      const targetArea = targetAreaName === ctx.area.areaName ? ctx.area : ctx.program.areas.get(targetAreaName);
      return {
        kind: 'state_field',
        area: targetAreaName,
        field: expr.field.name,
        type: targetArea?.stateFields.get(expr.field.name)?.type ?? { kind: 'error' },
        span: expr.span,
      };
    }
    case 'ref':
      return lowerRefExpr(expr, ctx, expectedHint);
    case 'paren': {
      const inner = lowerExpr(expr.inner, ctx, expectedHint);
      return { kind: 'paren', inner, type: inner.type, span: expr.span };
    }
    case 'labeled': {
      const inner = lowerExpr(expr.expr, ctx, expectedHint);
      return { kind: 'labeled', label: expr.label.name, expr: inner, type: inner.type, span: expr.span };
    }
    case 'unary': {
      if (expr.op === 'not') {
        return {
          kind: 'unary',
          op: 'not',
          operand: lowerExpr(expr.operand, ctx, { kind: 'bool' }),
          type: { kind: 'bool' },
          span: expr.span,
        };
      }
      const operand = lowerExpr(
        expr.operand,
        ctx,
        hintU?.kind === 'duration' ? { kind: 'duration' } : hintU?.kind === 'decimal' ? expectedHint : undefined,
      );
      const opU = unwrapType(operand.type);
      const t: SemType = opU.kind === 'duration' ? { kind: 'duration' } : opU.kind === 'decimal' ? operand.type : { kind: 'int' };
      return { kind: 'unary', op: '-', operand, type: t, span: expr.span };
    }
    case 'binary':
      return lowerBinaryExpr(expr, ctx, lowerExpr, expectedHint);
    case 'field': {
      let target = lowerExpr(expr.target, ctx);
      let tt = unwrapType(target.type);
      const fn = expr.field.name;
      if (tt.kind === 'option' && ctx.unwrapOptionVars !== undefined) {
        let rawTgt = expr.target;
        while (rawTgt.kind === 'paren') rawTgt = rawTgt.inner;
        const uInfo =
          rawTgt.kind === 'ref' && rawTgt.name.segments.length === 1 ? ctx.unwrapOptionVars.get(rawTgt.name.segments[0]!.name) : undefined;
        if (uInfo !== undefined) {
          target = {
            kind: 'builtin',
            name: '__unwrap_some',
            args: [{ ...target, type: uInfo.optType }],
            type: uInfo.elemType,
            span: target.span,
          };
          tt = unwrapType(uInfo.elemType);
        }
      }
      if (tt.kind === 'entity')
        return {
          kind: 'field',
          target,
          field: fn,
          targetKind: 'entity',
          targetArea: tt.area,
          targetName: tt.name,
          type: tt.fields.get(fn)?.type ?? { kind: 'error' },
          span: expr.span,
        };
      if (tt.kind === 'interval') {
        const type = fn === 'start' || fn === 'end' ? tt.elem : { kind: 'error' as const };
        return { kind: 'field', target, field: fn, targetKind: 'record', type, span: expr.span };
      }
      if (tt.kind === 'atom' || tt.kind === 'record')
        return {
          kind: 'field',
          target,
          field: fn,
          targetKind: tt.kind,
          targetArea: tt.area ?? ctx.area.areaName,
          ...(tt.name !== undefined ? { targetName: tt.name } : {}),
          type: tt.fields.get(fn) ?? { kind: 'error' },
          span: expr.span,
        };
      return { kind: 'field', target, field: fn, targetKind: 'unknown', type: { kind: 'error' }, span: expr.span };
    }
    case 'tuple_proj': {
      const target = lowerExpr(expr.target, ctx),
        tt = unwrapType(target.type);
      const type = tt.kind === 'tuple' ? (tt.elems[expr.index] ?? { kind: 'error' as const }) : { kind: 'error' as const };
      return { kind: 'tuple_proj', target, index: expr.index, type, span: expr.span };
    }
    case 'record_lit':
      return lowerRecordLit(expr, ctx, lowerExpr, expectedHint);
    case 'named_variant_lit': {
      const ctor = resolveConstructor(ctx.area, ctx.program, expr.name, expectedHint).entry;
      if (ctor?.kind !== 'union_variant') {
        return { kind: 'unresolved', segments: expr.name.segments.map(s => s.name), type: { kind: 'error' }, span: expr.span };
      }
      const baseU = unwrapType(ctor.unionType);
      const baseNamed = baseU.kind === 'union' ? baseU.namedVariants?.get(ctor.name) : undefined;
      if (baseNamed === undefined) {
        return { kind: 'unresolved', segments: expr.name.segments.map(s => s.name), type: { kind: 'error' }, span: expr.span };
      }
      const initMap = new Map(expr.fields.map(f => [f.name.name, f.value] as const));
      const ownerArea = ctx.program.areas.get(ctor.area) ?? ctx.area;
      const defaultCtx: LowerContext = {
        area: ownerArea,
        program: ctx.program,
        vars: new Map(),
        ...(ctx.pureCache !== undefined ? { pureCache: ctx.pureCache } : {}),
        ...(ctx.typeSubst !== undefined ? { typeSubst: ctx.typeSubst } : {}),
        ...(ctx.monoState !== undefined ? { monoState: ctx.monoState } : {}),
      };
      const rawArgs = baseNamed.map(nf => {
        const provided = initMap.get(nf.name);
        if (provided !== undefined) return lowerExpr(provided, ctx, nf.type);
        return nf.defaultValue !== undefined
          ? lowerExpr(nf.defaultValue, defaultCtx, nf.type)
          : { kind: 'unit' as const, type: { kind: 'error' as const }, span: expr.span };
      });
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
      const instNamed = u.kind === 'union' ? (u.namedVariants?.get(ctor.name) ?? baseNamed) : baseNamed;
      const paramTypes = instNamed.map(nf => nf.type);
      const args = rawArgs.map((a, i) => {
        const nf = instNamed[i]!;
        const provided = initMap.get(nf.name);
        if (provided !== undefined && !isSubtype(a.type, nf.type)) return lowerExpr(provided, ctx, nf.type);
        if (provided === undefined && nf.defaultValue !== undefined && !isSubtype(a.type, nf.type)) {
          return lowerExpr(nf.defaultValue, defaultCtx, nf.type);
        }
        return a;
      });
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
    case 'with': {
      const target = lowerExpr(expr.target, ctx, expectedHint),
        u = unwrapType(target.type),
        schema = u.kind === 'record' ? u.fields : undefined;
      const fields = expr.fields.map(f => ({ name: f.name.name, value: lowerExpr(f.value, ctx, schema?.get(f.name.name)), span: f.span }));
      return { kind: 'record_update', target, fields, ...(schema !== undefined ? { schema } : {}), type: target.type, span: expr.span };
    }
    case 'set_lit':
    case 'list_lit': {
      const k = expr.kind === 'set_lit' ? 'set' : 'list';
      const hinted = hintU?.kind === k && isUsableType(hintU.elem) ? hintU.elem : undefined;
      const { type: elemType, items: elements } = unifyRelower(
        expr.elements.map(e => lowerExpr(e, ctx, hinted)),
        el => el.type,
        (_el, i, t) => lowerExpr(expr.elements[i]!, ctx, t),
        hinted,
        hintU?.kind === k ? hintU.elem : { kind: 'never' },
      );
      return { kind: expr.kind, elements, elemType, type: { kind: k, elem: elemType }, span: expr.span };
    }
    case 'tuple_lit': {
      const elements = expr.elements.map((el, i) => lowerExpr(el, ctx, hintU?.kind === 'tuple' ? hintU.elems[i] : undefined));
      const elemTypes = elements.map(el => el.type);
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
      const { type: keyType, items: keys } = unifyRelower(
        expr.entries.map(e => lowerExpr(e.key, ctx, hKey)),
        k => k.type,
        (_k, i, t) => lowerExpr(expr.entries[i]!.key, ctx, t),
        hKey,
        hintU?.kind === 'map' ? hintU.key : { kind: 'never' },
      );
      const { type: valType, items: vals } = unifyRelower(
        expr.entries.map(e => lowerExpr(e.value, ctx, hVal)),
        v => v.type,
        (_v, i, t) => lowerExpr(expr.entries[i]!.value, ctx, t),
        hVal,
        hintU?.kind === 'map' ? hintU.value : { kind: 'never' },
      );
      return {
        kind: 'map_of',
        entries: expr.entries.map((e, i) => ({ key: keys[i]!, value: vals[i]!, span: e.span })),
        keyType,
        valType,
        type: { kind: 'map', key: keyType, value: valType },
        span: expr.span,
      };
    }
    case 'set_comp':
    case 'list_comp': {
      const isSet = expr.kind === 'set_comp';
      const iter = lowerExpr(expr.iter, ctx),
        itemType = iterElemType(iter.type);
      const subCtx = subLowerContext(ctx, new Map([[expr.item.name, itemType]]));
      const where = expr.where !== undefined ? lowerExpr(expr.where, subCtx, { kind: 'bool' }) : undefined;
      const body = lowerExpr(expr.expr, subCtx, hintU?.kind === (isSet ? 'set' : 'list') ? hintU.elem : undefined);
      return {
        kind: expr.kind,
        expr: body,
        item: expr.item.name,
        itemType,
        iter,
        ...(where !== undefined ? { where } : {}),
        type: { kind: isSet ? 'set' : 'list', elem: body.type },
        span: expr.span,
      };
    }
    case 'closure': {
      const hintSet = hintU?.kind === 'set' ? hintU : undefined;
      const roots = lowerExpr(expr.roots, ctx, hintSet),
        rootsU = unwrapType(roots.type),
        rootsIsSet = rootsU.kind === 'set';
      const itemType = rootsIsSet ? (rootsU.elem.kind === 'never' && hintSet !== undefined ? hintSet.elem : rootsU.elem) : roots.type;
      const step = lowerExpr(expr.step, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'set', elem: itemType });
      const stepIsSet = unwrapType(step.type).kind === 'set';
      return {
        kind: 'closure',
        inclusive: expr.inclusive,
        item: expr.item.name,
        itemType,
        roots,
        rootsIsSet,
        step,
        stepIsSet,
        type: { kind: 'set', elem: itemType },
        span: expr.span,
      };
    }
    case 'terminal': {
      const elemHint = hintU?.kind === 'option' && hintU.elem.kind !== 'never' ? hintU.elem : undefined;
      let start = lowerExpr(expr.start, ctx, elemHint);
      const initStepElem = elemHint !== undefined ? (lub(start.type, elemHint) ?? elemHint) : start.type;
      let step = lowerExpr(expr.step, subLowerContext(ctx, new Map([[expr.item.name, start.type]])), {
        kind: 'option',
        elem: initStepElem,
      });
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
      const maxHops = resolveTerminalAcyclicMaxHops(expr.item.name, itemType, step);
      return {
        kind: 'terminal',
        item: expr.item.name,
        itemType,
        start,
        step,
        ...(maxHops !== undefined ? { maxHops } : {}),
        type: { kind: 'option', elem: itemType },
        span: expr.span,
      };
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
      const iter = lowerExpr(expr.iter, ctx),
        itemType = iterElemType(iter.type);
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.item.name, itemType]])), { kind: 'bool' });
      return {
        kind: 'quantified',
        quantifier: expr.quantifier,
        item: expr.item.name,
        itemType,
        iter,
        body,
        type: { kind: 'bool' },
        span: expr.span,
      };
    }
    case 'if': {
      const cond = lowerExpr(expr.cond, ctx, { kind: 'bool' }),
        rawBranches = [expr.thenExpr, expr.elseExpr];
      const {
        type,
        items: [thenExpr, elseExpr],
      } = unifyRelower(
        rawBranches.map(b => lowerExpr(b, ctx, expectedHint)),
        b => b.type,
        (_b, i, t) => lowerExpr(rawBranches[i]!, ctx, t),
        undefined,
        expectedHint,
      );
      return { kind: 'if', cond, thenExpr: thenExpr!, elseExpr: elseExpr!, type, span: expr.span };
    }
    case 'let': {
      const declaredType = expr.type !== undefined ? rType(resolveTypeExpr(ctx.area, ctx.program, expr.type, []), ctx) : undefined;
      const value = lowerExpr(expr.value, ctx, declaredType);
      const body = lowerExpr(expr.body, subLowerContext(ctx, new Map([[expr.name.name, declaredType ?? value.type]])), expectedHint);
      return {
        kind: 'let',
        name: expr.name.name,
        value,
        body,
        needsRefinement: declaredType !== undefined && hasRefinement(declaredType),
        ...(declaredType !== undefined ? { declaredType } : {}),
        type: body.type,
        span: expr.span,
      };
    }
    case 'match': {
      const scrutinee = lowerExpr(expr.scrutinee, ctx);
      const lowered = expr.arms.map(arm => {
        const { irPat, bindings } = lowerPattern(arm.pattern, scrutinee.type, ctx);
        const armCtx = subLowerContext(ctx, bindings);
        return { irPat, armCtx, raw: arm.expr, expr: lowerExpr(arm.expr, armCtx, expectedHint), span: arm.span };
      });
      const { type, items } = unifyRelower(
        lowered,
        a => a.expr.type,
        (a, _i, t) => ({ ...a, expr: lowerExpr(a.raw, a.armCtx, t) }),
        undefined,
        expectedHint ?? { kind: 'error' },
      );
      return {
        kind: 'match',
        byPriority: expr.byPriority,
        scrutinee,
        arms: items.map(a => ({ pattern: a.irPat, expr: a.expr, span: a.span })),
        type,
        span: expr.span,
      };
    }
    case 'builtin': {
      const { args, type } = lowerBuiltinCall(expr.name, expr.args, ctx, lowerExpr, expectedHint);
      return { kind: 'builtin', name: expr.name, args, type, span: expr.span };
    }
    case 'call':
      return lowerCallExpr(expr, ctx, lowerExpr, expectedHint);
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
      return uInfo !== undefined &&
        hk !== undefined &&
        hk !== 'option' &&
        hk !== 'error' &&
        hk !== 'never' &&
        hk !== 'type_param' &&
        isSubtype(uInfo.elemType, expectedHint!)
        ? { kind: 'builtin', name: '__unwrap_some', args: [{ ...localNode, type: uInfo.optType }], type: uInfo.elemType, span: expr.span }
        : localNode;
    }
    if (ctx.selfType !== undefined && ctx.selfFieldAliases?.has(segName) === true) {
      return lowerExpr({ kind: 'field', target: { kind: 'self', span: expr.span }, field: segs[0]!, span: expr.span }, ctx, expectedHint);
    }
    const cInfo = ctx.area.consts?.get(segName) ?? ctx.area.importedConsts?.get(segName);
    if (cInfo !== undefined) {
      const cKey = `${cInfo.area}::${cInfo.name}`;
      if (ctx.constVisiting?.has(cKey) !== true) {
        const ownerArea = cInfo.area === ctx.area.areaName ? ctx.area : (ctx.program.areas.get(cInfo.area) ?? ctx.area);
        const nextVisiting = new Set(ctx.constVisiting);
        nextVisiting.add(cKey);
        return lowerExpr(cInfo.decl.value, { ...ctx, area: ownerArea, vars: new Map(), constVisiting: nextVisiting }, cInfo.type);
      }
    }
  } else if (segs.length === 2) {
    const depArea = ctx.program.areas.get(segs[0]!.name);
    const cInfo = depArea?.consts?.get(segs[1]!.name);
    if (cInfo !== undefined && cInfo.isPub && depArea !== undefined) {
      const cKey = `${cInfo.area}::${cInfo.name}`;
      if (ctx.constVisiting?.has(cKey) !== true) {
        const nextVisiting = new Set(ctx.constVisiting);
        nextVisiting.add(cKey);
        return lowerExpr(cInfo.decl.value, { ...ctx, area: depArea, vars: new Map(), constVisiting: nextVisiting }, cInfo.type);
      }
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
    const typeName =
      u.kind === 'union'
        ? u.name
        : ctor.kind === 'enum_member'
          ? ctor.enumName
          : ctor.kind === 'lattice_rung'
            ? ctor.latticeName
            : ctor.unionName;
    const ord =
      u.kind === 'enum' || u.kind === 'lattice'
        ? u.members.indexOf(ctor.name)
        : u.kind === 'union'
          ? [...u.variants.keys()].indexOf(ctor.name)
          : 0;
    return { kind: 'ctor_ref', ctorKind, typeName, memberOrVariant: ctor.name, ordinal: ord >= 0 ? ord : 0, type: t, span: expr.span };
  }
  const typeEntry =
    segs.length === 1
      ? lookupType(ctx.area, segs[0]!.name)
      : segs.length === 2
        ? ctx.program.areas.get(segs[0]!.name)?.types.get(segs[1]!.name)
        : undefined;
  if (typeEntry !== undefined)
    return { kind: 'type_ref', area: typeEntry.area, name: typeEntry.name, type: rType(typeEntry.semType, ctx), span: expr.span };
  return { kind: 'unresolved', segments: segs.map(s => s.name), type: { kind: 'error' }, span: expr.span };
}
