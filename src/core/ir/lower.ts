import type { ExampleDecl, Expr, GridDecl, InvariantDecl, Outcome, RuleDecl } from '../ast.ts';
import { compareCodePoints } from '../tokens.ts';
import { resolveNamedTypeRef, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { getLocalHandleKinds, hasRefinement } from './canonical.ts';
import { lowerActionDecl, lowerCreateFields, lowerLawDecl, lowerQueryDecl } from './lower-actions.ts';
import { lowerExpr, lowerPattern, subLowerContext, type LowerContext } from './lower-expr.ts';
import { lowerAreaConsts, lowerAreaViews, lowerAreaWorkflows } from './lower-v010.ts';
import { collectAreaGeneratedTypes, createProgramMonoState, resolveTypeInCtx, type ProgramMonoState } from './monomorphize.ts';
import { areaHasKeyedEntity } from './store-reach.ts';
import type {
  IrAction,
  IrArea,
  IrCaseBranch,
  IrExample,
  IrExampleStmt,
  IrGiven,
  IrInvariant,
  IrLaw,
  IrOutcome,
  IrPat,
  IrProgram,
  IrQuery,
  IrRule,
  IrSkip,
  IrStateField,
} from './types.ts';

const programAreaIrCache = new WeakMap<ProgramEnv, WeakMap<AreaEnv, IrArea>>();

function lowerOutcome(outcome: Outcome, ctx: LowerContext, returnType: SemType): IrOutcome {
  return outcome.kind === 'expr'
    ? { kind: 'expr', expr: lowerExpr(outcome.expr, ctx, returnType), span: outcome.span }
    : {
        kind: 'hole',
        ...(outcome.question !== undefined ? { question: outcome.question.value } : {}),
        type: returnType,
        span: outcome.span,
      };
}

function lowerSkips(
  skips: readonly { readonly condition: Expr; readonly because: { readonly value: string }; readonly span: RuleDecl['span'] }[],
  ctx: LowerContext,
): IrSkip[] {
  return skips.map(sk => ({ condition: lowerExpr(sk.condition, ctx, { kind: 'bool' }), because: sk.because.value, span: sk.span }));
}

function lowerRuleDecl(
  decl: RuleDecl,
  entry: Extract<CallableEntry, { kind: 'rule' }>,
  baseCtx: LowerContext,
  nameOverride?: string,
): IrRule {
  const params = entry.params.map(p => ({ ...p, type: resolveTypeInCtx(p.type, baseCtx.typeSubst, baseCtx.monoState) }));
  const returnType = resolveTypeInCtx(entry.returnType, baseCtx.typeSubst, baseCtx.monoState);
  const ctx = subLowerContext(baseCtx, new Map(params.map(p => [p.name, p.type] as const)));
  const rName = nameOverride ?? entry.name;
  const recMeta = {
    ...(entry.isRec ? { isRec: true } : {}),
    ...(entry.maxDepth !== undefined ? { maxDepth: entry.maxDepth } : {}),
    ...(entry.recScc !== undefined ? { recScc: nameOverride !== undefined ? [rName] : entry.recScc } : {}),
  };
  if (decl.body.kind === 'expr') {
    return {
      sourceKind: 'rule',
      name: rName,
      area: entry.area,
      ...(decl.isGhost ? { isGhost: true } : {}),
      ...recMeta,
      params,
      returnType,
      purity: entry.purity,
      byPriority: decl.byPriority,
      body: { kind: 'expr', expr: lowerExpr(decl.body.expr, ctx, returnType) },
      span: decl.span,
    };
  }
  const branches: IrCaseBranch[] = decl.body.whens.map(w => ({
    condition: lowerExpr(w.condition, ctx, { kind: 'bool' }),
    outcome: lowerOutcome(w.outcome, ctx, returnType),
    span: w.span,
  }));
  const otherwise = decl.body.otherwise !== undefined ? lowerOutcome(decl.body.otherwise, ctx, returnType) : undefined;
  return {
    sourceKind: 'rule',
    name: rName,
    area: entry.area,
    ...(decl.isGhost ? { isGhost: true } : {}),
    ...recMeta,
    params,
    returnType,
    purity: entry.purity,
    byPriority: decl.byPriority,
    body: { kind: 'cases', skips: lowerSkips(decl.body.skips, ctx), branches, ...(otherwise !== undefined ? { otherwise } : {}) },
    span: decl.span,
  };
}

function lowerGridDecl(decl: GridDecl, entry: Extract<CallableEntry, { kind: 'grid' }>, baseCtx: LowerContext): IrRule {
  const ctx = subLowerContext(baseCtx, new Map(entry.params.map(p => [p.name, p.type] as const)));
  const branches: IrCaseBranch[] = decl.rows.map(row => {
    const rowBindings = new Map<string, SemType>();
    const patterns: IrPat[] = row.patterns.map((pat, i) => {
      const lowered = lowerPattern(pat, entry.params[i]?.type ?? { kind: 'error' }, ctx);
      for (const [k, v] of lowered.bindings) rowBindings.set(k, v);
      return lowered.irPat;
    });
    return { patterns, outcome: lowerOutcome(row.outcome, subLowerContext(ctx, rowBindings), entry.returnType), span: row.span };
  });
  return {
    sourceKind: 'grid',
    name: entry.name,
    area: entry.area,
    params: entry.params,
    returnType: entry.returnType,
    purity: entry.purity,
    byPriority: false,
    body: { kind: 'cases', skips: lowerSkips(decl.skips, ctx), branches },
    span: decl.span,
  };
}

function lowerExampleDecl(decl: ExampleDecl, area: AreaEnv, program: ProgramEnv, baseCtx: LowerContext): IrExample {
  const vars = new Map<string, SemType>(),
    givens: IrGiven[] = [],
    stmts: IrExampleStmt[] = [];

  for (const g of decl.givens) {
    const gCtx = subLowerContext(baseCtx, vars);
    if (g.kind === 'typed') {
      const t = resolveNamedTypeRef(area, program, g.typeRef, []),
        u = unwrapType(t);
      const fields = g.fields?.map(f => {
        const fHint =
          u.kind === 'entity'
            ? u.fields.get(f.name.name)?.type
            : u.kind === 'record' || u.kind === 'atom'
              ? u.fields.get(f.name.name)
              : undefined;
        return { name: f.name.name, value: lowerExpr(f.value, gCtx, fHint), span: f.span };
      });
      vars.set(g.name.name, t);
      givens.push({ kind: 'typed', name: g.name.name, type: t, ...(fields !== undefined ? { fields } : {}), span: g.span });
    } else if (g.kind === 'given_fn') {
      const segs = g.target.segments;
      const targetArea = segs.length >= 2 ? segs[0]!.name : area.areaName;
      const fnName = segs[segs.length - 1]!.name;
      const target = segs.map(s => s.name).join('::');
      const formatTypeArg = (t: import('../ast.ts').TypeExpr): string => {
        if (t.kind === 'named') {
          const base = t.ref.name.name;
          return t.typeArgs.length > 0 ? `${base}<${t.typeArgs.map(formatTypeArg).join(',')}>` : base;
        }
        if (t.kind === 'tuple') return `(${t.elems.map(formatTypeArg).join(',')})`;
        if (t.kind === 'inline_record') return `{${t.fields.map(f => `${f.name.name}:${formatTypeArg(f.type)}`).join(',')}}`;
        return t.kind;
      };
      const typeArgs = (g.typeArgs ?? []).map(formatTypeArg);
      const extEntry = program.areas.get(targetArea)?.callables.get(fnName);
      const paramHints = extEntry !== undefined ? extEntry.params.map(p => p.type) : [];
      const retHint = extEntry !== undefined && 'returnType' in extEntry ? extEntry.returnType : undefined;
      givens.push({
        kind: 'given_fn',
        target,
        targetArea,
        fnName,
        typeArgs,
        args: g.args.map((a, i) => lowerExpr(a, gCtx, paramHints[i])),
        value: lowerExpr(g.value, gCtx, retHint),
        span: g.span,
      });
    } else if (g.kind === 'state') {
      const targetArea = g.area !== undefined ? program.areas.get(g.area.name) : area;
      const sf = targetArea?.stateFields.get(g.field.name);
      const value = lowerExpr(g.value, gCtx, sf?.type);
      const fieldType = sf?.type ?? value.type;
      givens.push({
        kind: 'state',
        ...(g.area !== undefined ? { area: g.area.name } : {}),
        field: g.field.name,
        value,
        type: fieldType,
        needsRefinement: hasRefinement(fieldType),
        span: g.span,
      });
    } else if (g.value.kind === 'CreateExpr') {
      const { entityArea, entityName, entityType, irFields } = lowerCreateFields(g.value.entityRef, g.value.fields, gCtx);
      vars.set(g.name.name, entityType);
      givens.push({ kind: 'create', name: g.name.name, entityArea, entityName, entityType, fields: irFields, span: g.span });
    } else {
      const value = lowerExpr(g.value, gCtx);
      vars.set(g.name.name, value.type);
      givens.push({ kind: 'assigned', name: g.name.name, value, type: value.type, span: g.span });
    }
  }

  const lowerStepBind = (pat: import('../ast.ts').StepBind, t: SemType): import('./types-examples.ts').IrStepBind => {
    if (pat.kind === 'plain') {
      vars.set(pat.name.name, t);
      return { kind: 'plain', name: pat.name.name, type: t };
    }
    const u = unwrapType(t);
    if (pat.kind === 'ok' || pat.kind === 'err') {
      const innerT = u.kind === 'result' ? (pat.kind === 'ok' ? u.ok : u.err) : { kind: 'error' as const };
      return { kind: pat.kind, inner: lowerStepBind(pat.inner, innerT) };
    }
    if (pat.kind === 'some') {
      const innerT = u.kind === 'option' ? u.elem : { kind: 'error' as const };
      return { kind: 'some', inner: lowerStepBind(pat.inner, innerT) };
    }
    return { kind: 'none' };
  };

  for (const s of decl.stmts) {
    const sCtx = subLowerContext(baseCtx, vars);
    if (s.kind === 'let') {
      if (s.bind !== undefined) {
        const value = lowerExpr(s.value, sCtx);
        const bind = lowerStepBind(s.bind, value.type);
        stmts.push({ kind: 'let', name: s.name.name, bind, value, type: value.type, needsRefinement: false, span: s.span });
      } else {
        const declaredType = s.type !== undefined ? resolveTypeExpr(area, program, s.type, []) : undefined;
        const value = lowerExpr(s.value, sCtx, declaredType),
          type = declaredType ?? value.type;
        vars.set(s.name.name, type);
        stmts.push({
          kind: 'let',
          name: s.name.name,
          value,
          type,
          ...(declaredType !== undefined ? { declaredType } : {}),
          needsRefinement: declaredType !== undefined && hasRefinement(declaredType),
          span: s.span,
        });
      }
    } else if (s.kind === 'step') {
      const callEntry = area.callables.get(s.action.name) ?? area.importedCallables.get(s.action.name);
      const callable = callEntry !== undefined && (callEntry.kind === 'action' || callEntry.kind === 'query') ? callEntry : undefined;
      const callableKind: 'action' | 'query' = callable?.kind === 'query' ? 'query' : 'action';
      const args = s.args.map((a, i) => lowerExpr(a, sCtx, callable?.params[i]?.type));
      let bind: import('./types-examples.ts').IrStepBind | undefined;
      if (s.bind !== undefined) {
        const fullRes: SemType =
          callable !== undefined
            ? callable.errorType.kind !== 'never'
              ? { kind: 'result', ok: callable.returnType, err: callable.errorType }
              : callable.returnType
            : { kind: 'error' };
        bind = lowerStepBind(s.bind, fullRes);
      }
      stmts.push({
        kind: 'step',
        callableKind,
        actionName: s.action.name,
        ...(callable !== undefined ? { actionArea: callable.area } : {}),
        args,
        ...(bind !== undefined ? { bind } : {}),
        span: s.span,
      });
    } else {
      stmts.push({ kind: 'expect', expr: lowerExpr(s.expr, sCtx, { kind: 'bool' }), span: s.span });
    }
  }
  return { name: decl.name.value, area: area.areaName, givens, stmts, span: decl.span };
}

/** Lowers an entire checked `AreaEnv` into a typed, desugared `IrArea`. */
export function lowerArea(area: AreaEnv, program: ProgramEnv, sharedMono?: ProgramMonoState): IrArea {
  const monoState = sharedMono ?? createProgramMonoState();
  collectAreaGeneratedTypes(area, monoState);
  const baseCtx: LowerContext = { area, program, vars: new Map(), pureCache: new WeakMap(), monoState };
  const stateFields: IrStateField[] = [...area.stateFields.values()].map(sf => ({
    name: sf.name,
    type: sf.type,
    init: lowerExpr(sf.init, baseCtx, sf.type),
    ...(sf.isGhost ? { isGhost: true } : {}),
    needsRefinement: hasRefinement(sf.type),
    span: sf.span,
  }));
  const rules: IrRule[] = [],
    queries: IrQuery[] = [],
    actions: IrAction[] = [],
    invariants: IrInvariant[] = [],
    laws: IrLaw[] = [],
    examples: IrExample[] = [];

  for (const decl of area.spec.decls) {
    if (decl.kind === 'RuleDecl') {
      if (decl.typeParams !== undefined && decl.typeParams.length > 0) continue;
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'rule') rules.push(lowerRuleDecl(decl, e, baseCtx));
    } else if (decl.kind === 'GridDecl') {
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'grid') rules.push(lowerGridDecl(decl, e, baseCtx));
    } else if (decl.kind === 'QueryDecl') {
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'query') queries.push(lowerQueryDecl(decl, e, baseCtx));
    } else if (decl.kind === 'ActionDecl') {
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'action') actions.push(lowerActionDecl(decl, e, baseCtx));
    } else if (decl.kind === 'InvariantDecl') {
      const inv: InvariantDecl = decl;
      invariants.push({
        name: inv.name.name,
        area: area.areaName,
        inductive: inv.inductive,
        expr: lowerExpr(inv.expr, baseCtx, { kind: 'bool' }),
        span: inv.span,
      });
    } else if (decl.kind === 'LawDecl') {
      laws.push(lowerLawDecl(decl, area, program, baseCtx));
    } else if (decl.kind === 'ExampleDecl') {
      examples.push(lowerExampleDecl(decl, area, program, baseCtx));
    }
  }

  if (sharedMono === undefined) {
    drainMonoRules(monoState, program);
    rules.push(...(monoState.monoRulesByArea.get(area.areaName) ?? []));
  }
  stateFields.sort((a, b) => compareCodePoints(a.name, b.name));
  rules.sort((a, b) => compareCodePoints(a.name, b.name));
  queries.sort((a, b) => compareCodePoints(a.name, b.name));
  actions.sort((a, b) => compareCodePoints(a.name, b.name));
  invariants.sort((a, b) => compareCodePoints(a.name, b.name));
  laws.sort((a, b) => compareCodePoints(a.name, b.name));
  examples.sort((a, b) => compareCodePoints(a.name, b.name) || a.span.start.offset - b.span.start.offset);
  const generatedTypes = [...(monoState.generatedByArea.get(area.areaName)?.values() ?? [])];
  const consts = lowerAreaConsts(baseCtx);
  const views = lowerAreaViews(baseCtx);
  const workflows = lowerAreaWorkflows(baseCtx);
  return {
    areaName: area.areaName,
    file: area.file,
    localHandleKinds: getLocalHandleKinds(area),
    ...(areaHasKeyedEntity(area) ? { isStorePort: true } : {}),
    stateFields,
    rules,
    rulesByName: new Map(rules.map(r => [r.name, r])),
    queries,
    queriesByName: new Map(queries.map(q => [q.name, q])),
    actions,
    invariants,
    laws,
    examples,
    ...(consts.length > 0 ? { consts } : {}),
    ...(views.length > 0 ? { views } : {}),
    ...(workflows.length > 0 ? { workflows } : {}),
    ...(generatedTypes.length > 0 ? { generatedTypes } : {}),
  };
}

export { createProgramMonoState };

export function drainMonoRules(monoState: ProgramMonoState, program: ProgramEnv): void {
  while (monoState.pendingRules.length > 0) {
    const req = monoState.pendingRules.shift()!;
    const ownerArea = program.areas.get(req.areaName);
    if (ownerArea === undefined) continue;
    const reqCtx: LowerContext = { area: ownerArea, program, vars: new Map(), pureCache: new WeakMap(), typeSubst: req.subst, monoState };
    const irRule = lowerRuleDecl(req.decl, req.entry, reqCtx, req.mangledName);
    let list = monoState.monoRulesByArea.get(req.areaName);
    if (list === undefined) {
      list = [];
      monoState.monoRulesByArea.set(req.areaName, list);
    }
    list.push(irRule);
  }
}

/** Returns the cached `IrArea` for `(program, area)`, lowering and caching it on first access. */
export function getOrLowerArea(area: AreaEnv, program: ProgramEnv): IrArea {
  let byArea = programAreaIrCache.get(program);
  if (byArea === undefined) {
    byArea = new WeakMap<AreaEnv, IrArea>();
    programAreaIrCache.set(program, byArea);
  }
  let cached = byArea.get(area);
  if (cached === undefined) {
    if (program.areaOrder.includes(area)) {
      lowerProgram(program);
      cached = byArea.get(area);
    }
    if (cached === undefined) {
      cached = lowerArea(area, program);
      byArea.set(area, cached);
    }
  }
  return cached;
}

/** Lowers every area in `program` (sharing the `WeakMap` cache via `getOrLowerArea`). */
export function lowerProgram(program: ProgramEnv): IrProgram {
  let byArea = programAreaIrCache.get(program);
  if (byArea === undefined) {
    byArea = new WeakMap<AreaEnv, IrArea>();
    programAreaIrCache.set(program, byArea);
  }
  const allCached = program.areaOrder.every(a => byArea!.has(a));
  if (allCached) {
    const areaOrder = program.areaOrder.map(a => byArea!.get(a)!);
    return { areas: new Map(areaOrder.map(a => [a.areaName, a])), areaOrder };
  }
  const monoState = createProgramMonoState();
  const rawAreas = program.areaOrder.map(a => lowerArea(a, program, monoState));
  drainMonoRules(monoState, program);
  const finalOrder: IrArea[] = rawAreas.map((raw, i) => {
    const extraRules = monoState.monoRulesByArea.get(raw.areaName) ?? [];
    const rules = extraRules.length > 0 ? [...raw.rules, ...extraRules].sort((a, b) => compareCodePoints(a.name, b.name)) : raw.rules;
    const generatedTypes = [...(monoState.generatedByArea.get(raw.areaName)?.values() ?? [])];
    const done: IrArea = {
      ...raw,
      rules,
      ...(extraRules.length > 0 ? { rulesByName: new Map(rules.map(r => [r.name, r])) } : {}),
      ...(generatedTypes.length > 0 ? { generatedTypes } : {}),
    };
    byArea!.set(program.areaOrder[i]!, done);
    return done;
  });
  return { areas: new Map(finalOrder.map(a => [a.areaName, a])), areaOrder: finalOrder };
}
