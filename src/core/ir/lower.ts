import type {
  ActionDecl, EffectStmt, ExampleDecl, Expr, GridDecl, InvariantDecl, LawDecl, Outcome, RuleDecl,
} from '../ast.ts';
import {
  lookupType, resolveNamedTypeRef, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv,
} from '../env.ts';
import { unwrapType, type SemType } from '../types.ts';
import { getLocalHandleKinds, hasRefinement } from './canonical.ts';
import { lowerExpr, lowerPattern, subLowerContext, type LowerContext } from './lower-expr.ts';
import {
  collectAreaGeneratedTypes, createProgramMonoState, resolveTypeInCtx, type ProgramMonoState,
} from './monomorphize.ts';
import type {
  IrAction, IrActionLet, IrArea, IrCaseBranch, IrCreateField, IrEffect, IrExample, IrExampleStmt,
  IrExpr, IrGiven, IrInvariant, IrLaw, IrOutcome, IrPat, IrProgram, IrQuantItem, IrRefuse, IrRule, IrSkip, IrStateField,
} from './types.ts';

const programAreaIrCache = new WeakMap<ProgramEnv, WeakMap<AreaEnv, IrArea>>();

function lowerOutcome(outcome: Outcome, ctx: LowerContext, returnType: SemType): IrOutcome {
  return outcome.kind === 'expr'
    ? { kind: 'expr', expr: lowerExpr(outcome.expr, ctx, returnType), span: outcome.span }
    : { kind: 'hole', ...(outcome.question !== undefined ? { question: outcome.question.value } : {}), type: returnType, span: outcome.span };
}

function lowerSkips(skips: readonly { readonly condition: Expr; readonly because: { readonly value: string }; readonly span: RuleDecl['span'] }[], ctx: LowerContext): IrSkip[] {
  return skips.map((sk) => ({ condition: lowerExpr(sk.condition, ctx, { kind: 'bool' }), because: sk.because.value, span: sk.span }));
}

function lowerRuleDecl(
  decl: RuleDecl,
  entry: Extract<CallableEntry, { kind: 'rule' }>,
  baseCtx: LowerContext,
  nameOverride?: string,
): IrRule {
  const params = entry.params.map((p) => ({
    ...p,
    type: resolveTypeInCtx(p.type, baseCtx.typeSubst, baseCtx.monoState),
  }));
  const returnType = resolveTypeInCtx(entry.returnType, baseCtx.typeSubst, baseCtx.monoState);
  const ctx = subLowerContext(baseCtx, new Map(params.map((p) => [p.name, p.type] as const)));
  const rName = nameOverride ?? entry.name;
  if (decl.body.kind === 'expr') {
    return { sourceKind: 'rule', name: rName, area: entry.area, params, returnType, purity: entry.purity, byPriority: decl.byPriority, body: { kind: 'expr', expr: lowerExpr(decl.body.expr, ctx, returnType) }, span: decl.span };
  }
  const branches: IrCaseBranch[] = decl.body.whens.map((w) => ({
    condition: lowerExpr(w.condition, ctx, { kind: 'bool' }),
    outcome: lowerOutcome(w.outcome, ctx, returnType),
    span: w.span,
  }));
  const otherwise = decl.body.otherwise !== undefined ? lowerOutcome(decl.body.otherwise, ctx, returnType) : undefined;
  return {
    sourceKind: 'rule', name: rName, area: entry.area, params,
    returnType, purity: entry.purity, byPriority: decl.byPriority,
    body: { kind: 'cases', skips: lowerSkips(decl.body.skips, ctx), branches, ...(otherwise !== undefined ? { otherwise } : {}) },
    span: decl.span,
  };
}

function lowerGridDecl(decl: GridDecl, entry: Extract<CallableEntry, { kind: 'grid' }>, baseCtx: LowerContext): IrRule {
  const ctx = subLowerContext(baseCtx, new Map(entry.params.map((p) => [p.name, p.type] as const)));
  const branches: IrCaseBranch[] = decl.rows.map((row) => {
    const rowBindings = new Map<string, SemType>();
    const patterns: IrPat[] = row.patterns.map((pat, i) => {
      const lowered = lowerPattern(pat, entry.params[i]?.type ?? { kind: 'error' }, ctx);
      for (const [k, v] of lowered.bindings) rowBindings.set(k, v);
      return lowered.irPat;
    });
    return { patterns, outcome: lowerOutcome(row.outcome, subLowerContext(ctx, rowBindings), entry.returnType), span: row.span };
  });
  return {
    sourceKind: 'grid', name: entry.name, area: entry.area, params: entry.params,
    returnType: entry.returnType, purity: entry.purity, byPriority: false,
    body: { kind: 'cases', skips: lowerSkips(decl.skips, ctx), branches }, span: decl.span,
  };
}

function lowerCreateFields(
  entityName: string,
  fields: readonly { readonly name: { readonly name: string }; readonly value: Expr; readonly span: ActionDecl['span'] }[],
  ctx: LowerContext,
): { readonly entityType: SemType; readonly irFields: readonly IrCreateField[] } {
  const entityType = lookupType(ctx.area, entityName)?.semType ?? { kind: 'error' };
  const entU = unwrapType(entityType);
  const entFields = entU.kind === 'entity' ? entU.fields : undefined;
  const irFields: IrCreateField[] = fields.map((f) => {
    const fieldType = entFields?.get(f.name.name)?.type ?? { kind: 'error' as const };
    return { name: f.name.name, value: lowerExpr(f.value, ctx, fieldType), fieldType, needsRefinement: hasRefinement(fieldType), span: f.span };
  });
  return { entityType, irFields };
}

function lowerEffects(stmts: readonly EffectStmt[], ctx: LowerContext): readonly IrEffect[] {
  return stmts.map((stmt): IrEffect => {
    switch (stmt.kind) {
      case 'assign': {
        const fn = stmt.target.field.name;
        if (stmt.target.root === 'state') {
          const fieldType = ctx.area.stateFields.get(fn)?.type ?? { kind: 'error' as const };
          return { kind: 'assign_state', field: fn, fieldType, value: lowerExpr(stmt.value, ctx, fieldType), span: stmt.span };
        }
        const targetVar = stmt.target.root.name, rootU = unwrapType(ctx.vars.get(targetVar) ?? { kind: 'error' });
        const entityName = rootU.kind === 'entity' ? rootU.name : '';
        const fieldType = rootU.kind === 'entity' ? (rootU.fields.get(fn)?.type ?? { kind: 'error' as const }) : { kind: 'error' as const };
        return { kind: 'assign_entity', targetVar, entityName, field: fn, fieldType, value: lowerExpr(stmt.value, ctx, fieldType), span: stmt.span };
      }
      case 'destroy': {
        const targetVar = stmt.target.name, rootU = unwrapType(ctx.vars.get(targetVar) ?? { kind: 'error' });
        return { kind: 'destroy', targetVar, entityName: rootU.kind === 'entity' ? rootU.name : '', span: stmt.span };
      }
      case 'if':
        return {
          kind: 'if', condition: lowerExpr(stmt.condition, ctx, { kind: 'bool' }),
          thenEffects: lowerEffects(stmt.thenEffects, ctx),
          ...(stmt.elseEffects !== undefined ? { elseEffects: lowerEffects(stmt.elseEffects, ctx) } : {}),
          span: stmt.span,
        };
      case 'for_each': {
        const entityType = resolveNamedTypeRef(ctx.area, ctx.program, stmt.entityRef, []);
        const u = unwrapType(entityType), entityName = u.kind === 'entity' ? u.name : stmt.entityRef.name.name;
        const loopCtx = subLowerContext(ctx, new Map([[stmt.item.name, entityType]]));
        const where = stmt.where !== undefined ? lowerExpr(stmt.where, loopCtx, { kind: 'bool' }) : undefined;
        return { kind: 'for_each', item: stmt.item.name, entityName, entityType, ...(where !== undefined ? { where } : {}), effects: lowerEffects(stmt.effects, loopCtx), span: stmt.span };
      }
    }
  });
}

function lowerActionDecl(decl: ActionDecl, entry: Extract<CallableEntry, { kind: 'action' }>, baseCtx: LowerContext): IrAction {
  const preVars = new Map(entry.params.map((p) => [p.name, p.type] as const));
  const requires = decl.requires.map((r) => lowerExpr(r, subLowerContext(baseCtx, preVars), { kind: 'bool' }));
  const stepVars = new Map(preVars), createdSet = new Set<string>(), lets: IrActionLet[] = [];

  for (const ls of decl.lets) {
    const stepCtx = subLowerContext(baseCtx, stepVars);
    if (ls.value.kind === 'CreateExpr') {
      const entityName = ls.value.entityName.name;
      createdSet.add(entityName);
      const { entityType, irFields } = lowerCreateFields(entityName, ls.value.fields, stepCtx);
      stepVars.set(ls.name.name, entityType);
      lets.push({ kind: 'create', name: ls.name.name, entityName, entityType, fields: irFields, span: ls.span });
    } else {
      const declaredType = ls.type !== undefined ? resolveTypeExpr(baseCtx.area, baseCtx.program, ls.type, []) : undefined;
      const value = lowerExpr(ls.value, stepCtx, declaredType), type = declaredType ?? value.type;
      stepVars.set(ls.name.name, type);
      lets.push({ kind: 'expr', name: ls.name.name, value, type, ...(declaredType !== undefined ? { declaredType } : {}), needsRefinement: declaredType !== undefined && hasRefinement(declaredType), span: ls.span });
    }
  }

  const finalCtx = subLowerContext(baseCtx, stepVars), errRef = hasRefinement(entry.errorType);
  const refuses: IrRefuse[] = decl.refuses.map((r) => ({
    condition: lowerExpr(r.condition, finalCtx, { kind: 'bool' }),
    errorExpr: lowerExpr(r.errorExpr, finalCtx, entry.errorType),
    errorNeedsRefinement: errRef, span: r.span,
  }));
  const returnExpr = decl.returnExpr !== undefined ? lowerExpr(decl.returnExpr, finalCtx, entry.returnType) : undefined;
  return {
    name: entry.name, area: entry.area, params: entry.params, returnType: entry.returnType, errorType: entry.errorType,
    requires, lets, refuses, createdEntities: [...createdSet], effects: lowerEffects(decl.effects, finalCtx),
    ...(returnExpr !== undefined ? { returnExpr } : {}), span: decl.span,
  };
}

function lowerLawDecl(decl: LawDecl, area: AreaEnv, program: ProgramEnv, baseCtx: LowerContext): IrLaw {
  const vars = new Map<string, SemType>(), quantifiers: IrQuantItem[] = [];
  let hasStepQuantifier = false, hasStateQuantifier = false;

  for (const q of decl.quantifiers) {
    if (q.kind === 'vars') {
      let varType: SemType = { kind: 'error' }, permExpr: IrExpr | undefined;
      if (q.domain.kind === 'state') { hasStateQuantifier = true; varType = { kind: 'state' }; }
      else if (q.domain.kind === 'permutation') {
        permExpr = lowerExpr(q.domain.expr, subLowerContext(baseCtx, vars));
        const permU = unwrapType(permExpr.type);
        varType = permU.kind === 'list' || permU.kind === 'set' ? { kind: 'list', elem: permU.elem } : { kind: 'error' };
      } else { varType = resolveTypeExpr(area, program, q.domain.type, []); }
      const names = q.names.map((n) => { vars.set(n.name, varType); return n.name; });
      quantifiers.push({ kind: 'vars', names, domainKind: q.domain.kind, varType, ...(permExpr !== undefined ? { permExpr } : {}), span: q.span });
    } else {
      hasStepQuantifier = true;
      const actEntry = q.action !== undefined ? (area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name)) : undefined;
      const act = actEntry?.kind === 'action' ? actEntry : undefined;
      const args = q.args?.map((a, i) => {
        const param = act?.params[i], t = param?.type ?? { kind: 'error' as const };
        vars.set(a.name, t);
        return { name: a.name, paramName: param?.name ?? a.name, type: t };
      });
      let resultType: SemType | undefined;
      if (q.resultVar !== undefined) {
        resultType = act !== undefined ? (act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType) : { kind: 'any_result' };
        vars.set(q.resultVar.name, resultType);
      }
      quantifiers.push({
        kind: 'step', ...(q.action !== undefined ? { actionName: q.action.name } : {}),
        ...(act !== undefined ? { actionArea: act.area } : {}), ...(args !== undefined ? { args } : {}),
        ...(q.resultVar !== undefined ? { resultVar: q.resultVar.name } : {}), ...(resultType !== undefined ? { resultType } : {}), span: q.span,
      });
    }
  }

  const lawCtx = subLowerContext(baseCtx, vars);
  const where = decl.where !== undefined ? lowerExpr(decl.where, lawCtx, { kind: 'bool' }) : undefined;
  const steps = decl.steps !== undefined ? { min: decl.steps.min.value, ...(decl.steps.max !== undefined ? { max: decl.steps.max.value } : {}) } : undefined;
  return {
    name: decl.name.name, area: area.areaName, mode: decl.mode, inductive: decl.inductive,
    ...(steps !== undefined ? { steps } : {}), adapters: decl.adapters.map((a) => a.name), quantifiers,
    ...(where !== undefined ? { where } : {}), body: lowerExpr(decl.body, lawCtx, { kind: 'bool' }),
    hasStepQuantifier, hasStateQuantifier, span: decl.span,
  };
}

function lowerExampleDecl(decl: ExampleDecl, area: AreaEnv, program: ProgramEnv, baseCtx: LowerContext): IrExample {
  const vars = new Map<string, SemType>(), givens: IrGiven[] = [], stmts: IrExampleStmt[] = [];

  for (const g of decl.givens) {
    const gCtx = subLowerContext(baseCtx, vars);
    if (g.kind === 'typed') {
      const t = resolveNamedTypeRef(area, program, g.typeRef, []), u = unwrapType(t);
      const fields = g.fields?.map((f) => {
        const fHint = u.kind === 'entity' ? u.fields.get(f.name.name)?.type : (u.kind === 'record' || u.kind === 'atom') ? u.fields.get(f.name.name) : undefined;
        return { name: f.name.name, value: lowerExpr(f.value, gCtx, fHint), span: f.span };
      });
      vars.set(g.name.name, t);
      givens.push({ kind: 'typed', name: g.name.name, type: t, ...(fields !== undefined ? { fields } : {}), span: g.span });
    } else if (g.value.kind === 'CreateExpr') {
      const entityName = g.value.entityName.name, { entityType, irFields } = lowerCreateFields(entityName, g.value.fields, gCtx);
      vars.set(g.name.name, entityType);
      givens.push({ kind: 'create', name: g.name.name, entityName, entityType, fields: irFields, span: g.span });
    } else {
      const value = lowerExpr(g.value, gCtx);
      vars.set(g.name.name, value.type);
      givens.push({ kind: 'assigned', name: g.name.name, value, type: value.type, span: g.span });
    }
  }

  for (const s of decl.stmts) {
    const sCtx = subLowerContext(baseCtx, vars);
    if (s.kind === 'let') {
      const declaredType = s.type !== undefined ? resolveTypeExpr(area, program, s.type, []) : undefined;
      const value = lowerExpr(s.value, sCtx, declaredType), type = declaredType ?? value.type;
      vars.set(s.name.name, type);
      stmts.push({ kind: 'let', name: s.name.name, value, type, ...(declaredType !== undefined ? { declaredType } : {}), needsRefinement: declaredType !== undefined && hasRefinement(declaredType), span: s.span });
    } else if (s.kind === 'step') {
      const actEntry = area.callables.get(s.action.name) ?? area.importedCallables.get(s.action.name);
      const act = actEntry?.kind === 'action' ? actEntry : undefined;
      const args = s.args.map((a, i) => lowerExpr(a, sCtx, act?.params[i]?.type));
      let bind: { readonly kind: 'plain' | 'ok' | 'err'; readonly name: string; readonly type: SemType } | undefined;
      if (s.bind !== undefined) {
        const fullRes: SemType = act !== undefined ? (act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType) : { kind: 'error' };
        const bType = s.bind.kind === 'plain' ? fullRes : fullRes.kind === 'result' ? (s.bind.kind === 'ok' ? fullRes.ok : fullRes.err) : { kind: 'error' as const };
        vars.set(s.bind.name.name, bType);
        bind = { kind: s.bind.kind, name: s.bind.name.name, type: bType };
      }
      stmts.push({ kind: 'step', actionName: s.action.name, ...(act !== undefined ? { actionArea: act.area } : {}), args, ...(bind !== undefined ? { bind } : {}), span: s.span });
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
  const stateFields: IrStateField[] = [...area.stateFields.values()].map((sf) => ({
    name: sf.name, type: sf.type, init: lowerExpr(sf.init, baseCtx, sf.type), needsRefinement: hasRefinement(sf.type), span: sf.span,
  }));
  const rules: IrRule[] = [], actions: IrAction[] = [], invariants: IrInvariant[] = [], laws: IrLaw[] = [], examples: IrExample[] = [];

  for (const decl of area.spec.decls) {
    if (decl.kind === 'RuleDecl') {
      if (decl.typeParams !== undefined && decl.typeParams.length > 0) continue;
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'rule') rules.push(lowerRuleDecl(decl, e, baseCtx));
    } else if (decl.kind === 'GridDecl') {
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'grid') rules.push(lowerGridDecl(decl, e, baseCtx));
    } else if (decl.kind === 'ActionDecl') {
      const e = area.callables.get(decl.name.name);
      if (e?.kind === 'action') actions.push(lowerActionDecl(decl, e, baseCtx));
    } else if (decl.kind === 'InvariantDecl') {
      const inv: InvariantDecl = decl;
      invariants.push({ name: inv.name.name, area: area.areaName, inductive: inv.inductive, expr: lowerExpr(inv.expr, baseCtx, { kind: 'bool' }), span: inv.span });
    } else if (decl.kind === 'LawDecl') { laws.push(lowerLawDecl(decl, area, program, baseCtx)); }
    else if (decl.kind === 'ExampleDecl') { examples.push(lowerExampleDecl(decl, area, program, baseCtx)); }
  }

  if (sharedMono === undefined) {
    drainMonoRules(monoState, program);
    rules.push(...(monoState.monoRulesByArea.get(area.areaName) ?? []));
  }
  const generatedTypes = [...(monoState.generatedByArea.get(area.areaName)?.values() ?? [])];
  return {
    areaName: area.areaName, file: area.file, localHandleKinds: getLocalHandleKinds(area),
    stateFields, rules, rulesByName: new Map(rules.map((r) => [r.name, r])), actions, invariants, laws, examples,
    ...(generatedTypes.length > 0 ? { generatedTypes } : {}),
  };
}

function drainMonoRules(monoState: ProgramMonoState, program: ProgramEnv): void {
  while (monoState.pendingRules.length > 0) {
    const req = monoState.pendingRules.shift()!;
    const ownerArea = program.areas.get(req.areaName);
    if (ownerArea === undefined) continue;
    const reqCtx: LowerContext = {
      area: ownerArea,
      program,
      vars: new Map(),
      pureCache: new WeakMap(),
      typeSubst: req.subst,
      monoState,
    };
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
  const allCached = program.areaOrder.every((a) => byArea!.has(a));
  if (allCached) {
    const areaOrder = program.areaOrder.map((a) => byArea!.get(a)!);
    return { areas: new Map(areaOrder.map((a) => [a.areaName, a])), areaOrder };
  }
  const monoState = createProgramMonoState();
  const rawAreas = program.areaOrder.map((a) => lowerArea(a, program, monoState));
  drainMonoRules(monoState, program);
  const finalOrder: IrArea[] = rawAreas.map((raw, i) => {
    const extraRules = monoState.monoRulesByArea.get(raw.areaName) ?? [];
    const rules = extraRules.length > 0 ? [...raw.rules, ...extraRules] : raw.rules;
    const generatedTypes = [...(monoState.generatedByArea.get(raw.areaName)?.values() ?? [])];
    const done: IrArea = {
      ...raw,
      rules,
      ...(extraRules.length > 0 ? { rulesByName: new Map(rules.map((r) => [r.name, r])) } : {}),
      ...(generatedTypes.length > 0 ? { generatedTypes } : {}),
    };
    byArea!.set(program.areaOrder[i]!, done);
    return done;
  });
  return { areas: new Map(finalOrder.map((a) => [a.areaName, a])), areaOrder: finalOrder };
}
