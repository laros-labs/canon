import type { ActionDecl, EffectStmt, Expr, LawDecl, PreEffectStmt, QueryDecl } from '../ast.ts';
import { lookupCallable, resolveNamedTypeRef, resolveTypeExpr, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { callableOutcomeType, containsNeverType, lub, unwrapType, type SemType } from '../types.ts';
import { hasRefinement } from './canonical.ts';
import { lowerCreateFields } from './lower-create.ts';
export { lowerCreateFields } from './lower-create.ts';
import { lowerExpr, subLowerContext, type LowerContext } from './lower-expr.ts';
import type { IrAction, IrEffect, IrExpr, IrLaw, IrPreEffect, IrQuantItem, IrQuery, IrStepTarget } from './types.ts';

type InlineCounter = { value: number };
type TaggedEntry = Extract<CallableEntry, { kind: 'action' | 'query' }>;

function lowerPreEffects(
  preEffects: readonly PreEffectStmt[],
  callerErrorType: SemType,
  baseCtx: LowerContext,
  stepVars: Map<string, SemType>,
  stepVarNames: Map<string, string> | undefined,
  out: IrPreEffect[],
  createdSet: Set<string>,
  state: { inlineId: number; hasChoose: boolean },
  renamePrefix?: string,
): void {
  const mkCtx = (): LowerContext => ({
    area: baseCtx.area,
    program: baseCtx.program,
    vars: stepVars,
    ...(stepVarNames !== undefined ? { varNames: stepVarNames } : {}),
    ...(baseCtx.pureCache !== undefined ? { pureCache: baseCtx.pureCache } : {}),
    ...(baseCtx.monoState !== undefined ? { monoState: baseCtx.monoState } : {}),
  });

  for (const pe of preEffects) {
    const curCtx = mkCtx();
    if (pe.kind === 'let') {
      const ls = pe.stmt;
      const outName = renamePrefix !== undefined ? `${renamePrefix}_${ls.name.name}` : ls.name.name;
      if (ls.value.kind === 'CreateExpr') {
        const { entityArea, entityName, entityType, irFields } = lowerCreateFields(
          ls.value.entityRef,
          ls.value.fields,
          curCtx,
          ls.value.when,
        );
        createdSet.add(entityName);
        const when = ls.value.when !== undefined ? lowerExpr(ls.value.when, curCtx, { kind: 'bool' }) : undefined;
        const resultType: SemType = when !== undefined ? { kind: 'option', elem: entityType } : entityType;
        stepVars.set(ls.name.name, resultType);
        if (stepVarNames !== undefined) stepVarNames.set(ls.name.name, outName);
        out.push({
          kind: 'create',
          name: outName,
          entityArea,
          entityName,
          entityType,
          fields: irFields,
          ...(when !== undefined ? { when } : {}),
          type: resultType,
          span: ls.span,
        });
      } else if (ls.value.kind === 'CreateEachExpr') {
        const iter = lowerExpr(ls.value.iter, curCtx);
        const iterU = unwrapType(iter.type);
        const collectionKind: 'set' | 'list' = iterU.kind === 'list' ? 'list' : 'set';
        const itemType: SemType = iterU.kind === 'set' || iterU.kind === 'list' ? iterU.elem : { kind: 'error' };
        const loopCtx = subLowerContext(curCtx, new Map([[ls.value.item.name, itemType]]));
        const { entityName, entityType, irFields } = lowerCreateFields(ls.value.entityRef, ls.value.fields, loopCtx);
        createdSet.add(entityName);
        const resultType: SemType =
          collectionKind === 'set' ? { kind: 'map', key: itemType, value: entityType } : { kind: 'list', elem: entityType };
        stepVars.set(ls.name.name, resultType);
        if (stepVarNames !== undefined) stepVarNames.set(ls.name.name, outName);
        out.push({
          kind: 'create_each',
          name: outName,
          item: ls.value.item.name,
          itemType,
          iter,
          collectionKind,
          entityName,
          entityType,
          fields: irFields,
          type: resultType,
          span: ls.span,
        });
      } else if (ls.value.kind === 'ChooseExpr') {
        state.hasChoose = true;
        const declaredType = ls.type !== undefined ? resolveTypeExpr(curCtx.area, curCtx.program, ls.type, []) : undefined;
        let itemType: SemType = { kind: 'error' };
        let domain: Extract<IrPreEffect, { kind: 'choose' }>['domain'];
        if (ls.value.domain.kind === 'type') {
          itemType = resolveTypeExpr(curCtx.area, curCtx.program, ls.value.domain.type, []);
          domain = { kind: 'type', domainType: itemType };
        } else {
          const iter = lowerExpr(ls.value.domain.expr, curCtx);
          const iu = unwrapType(iter.type);
          itemType = iu.kind === 'set' || iu.kind === 'list' ? iu.elem : { kind: 'error' };
          domain = { kind: 'in', iter };
        }
        const where =
          ls.value.where !== undefined
            ? lowerExpr(ls.value.where, subLowerContext(curCtx, new Map([[ls.value.item.name, itemType]])), { kind: 'bool' })
            : undefined;
        const finalType = declaredType ?? itemType;
        stepVars.set(ls.name.name, finalType);
        if (stepVarNames !== undefined) stepVarNames.set(ls.name.name, outName);
        out.push({
          kind: 'choose',
          name: outName,
          binderName: ls.value.item.name,
          itemType,
          domain,
          ...(where !== undefined ? { where } : {}),
          ...(declaredType !== undefined ? { declaredType } : {}),
          needsRefinement: declaredType !== undefined && hasRefinement(declaredType),
          span: ls.span,
        });
      } else {
        const declaredType = ls.type !== undefined ? resolveTypeExpr(curCtx.area, curCtx.program, ls.type, []) : undefined;
        const value = lowerExpr(ls.value, curCtx, declaredType);
        const type = declaredType ?? value.type;
        stepVars.set(ls.name.name, type);
        if (stepVarNames !== undefined) stepVarNames.set(ls.name.name, outName);
        out.push({
          kind: 'let_expr',
          name: outName,
          value,
          type,
          ...(declaredType !== undefined ? { declaredType } : {}),
          needsRefinement: declaredType !== undefined && hasRefinement(declaredType),
          span: ls.span,
        });
      }
    } else if (pe.kind === 'refuse') {
      const r = pe.clause;
      out.push({
        kind: 'refuse',
        condition: lowerExpr(r.condition, curCtx, { kind: 'bool' }),
        errorExpr: lowerExpr(r.errorExpr, curCtx, callerErrorType),
        errorNeedsRefinement: hasRefinement(callerErrorType),
        span: r.span,
      });
    } else {
      const lookup = lookupCallable(curCtx.area, curCtx.program, pe.target).entry;
      if (lookup === undefined || lookup.kind !== 'check') continue;
      const chkId = ++state.inlineId;
      const ownerArea = curCtx.program.areas.get(lookup.area) ?? curCtx.area;
      const innerVars = new Map<string, SemType>();
      const innerVarNames = new Map<string, string>();
      for (let i = 0; i < lookup.params.length; i++) {
        const p = lookup.params[i]!;
        const argExprAST = pe.args[i];
        if (argExprAST === undefined) continue;
        const argVal = lowerExpr(argExprAST, curCtx, p.type);
        const uParam = `_chk_${chkId}_${p.name}`;
        out.push({
          kind: 'let_expr',
          name: uParam,
          value: argVal,
          type: p.type,
          declaredType: p.type,
          needsRefinement: hasRefinement(p.type),
          span: pe.span,
        });
        innerVars.set(p.name, p.type);
        innerVarNames.set(p.name, uParam);
      }
      const ownerCtx: LowerContext = {
        area: ownerArea,
        program: curCtx.program,
        vars: innerVars,
        varNames: innerVarNames,
        ...(curCtx.pureCache !== undefined ? { pureCache: curCtx.pureCache } : {}),
        ...(curCtx.monoState !== undefined ? { monoState: curCtx.monoState } : {}),
      };
      lowerPreEffects(lookup.decl.preEffects, callerErrorType, ownerCtx, innerVars, innerVarNames, out, createdSet, state, `_chk_${chkId}`);
    }
  }
}

export function lowerEffects(
  stmts: readonly EffectStmt[],
  ctx: LowerContext,
  effCounter: InlineCounter = { value: 0 },
): readonly IrEffect[] {
  return stmts.map((stmt): IrEffect => {
    switch (stmt.kind) {
      case 'assign': {
        const fn = stmt.target.field.name;
        if (stmt.target.root === 'state') {
          const targetArea = stmt.target.area !== undefined ? (ctx.program.areas.get(stmt.target.area.name) ?? ctx.area) : ctx.area;
          const fieldType = targetArea.stateFields.get(fn)?.type ?? { kind: 'error' as const };
          return { kind: 'assign_state', field: fn, fieldType, value: lowerExpr(stmt.value, ctx, fieldType), span: stmt.span };
        }
        const rawVar = stmt.target.root.name;
        const targetVar = ctx.varNames?.get(rawVar) ?? rawVar;
        const rootU = unwrapType(ctx.vars.get(rawVar) ?? { kind: 'error' });
        const entityName = rootU.kind === 'entity' ? rootU.name : '';
        const fieldType = rootU.kind === 'entity' ? (rootU.fields.get(fn)?.type ?? { kind: 'error' as const }) : { kind: 'error' as const };
        return {
          kind: 'assign_entity',
          targetVar,
          entityName,
          field: fn,
          fieldType,
          value: lowerExpr(stmt.value, ctx, fieldType),
          span: stmt.span,
        };
      }
      case 'destroy': {
        const rawVar = stmt.target.name;
        const targetVar = ctx.varNames?.get(rawVar) ?? rawVar;
        const rootU = unwrapType(ctx.vars.get(rawVar) ?? { kind: 'error' });
        return { kind: 'destroy', targetVar, entityName: rootU.kind === 'entity' ? rootU.name : '', span: stmt.span };
      }
      case 'effect_call': {
        const entry = lookupCallable(ctx.area, ctx.program, stmt.target).entry;
        if (entry === undefined || entry.kind !== 'effect') {
          return { kind: 'block', bindings: [], effects: [], span: stmt.span };
        }
        const eid = ++effCounter.value;
        const ownerArea = ctx.program.areas.get(entry.area) ?? ctx.area;
        const innerVars = new Map<string, SemType>();
        const innerVarNames = new Map<string, string>();
        const bindings: { readonly name: string; readonly value: IrExpr; readonly type: SemType; readonly needsRefinement: boolean }[] = [];
        for (let i = 0; i < entry.params.length; i++) {
          const p = entry.params[i]!;
          const argAst = stmt.args[i];
          if (argAst === undefined) continue;
          const argIr = lowerExpr(argAst, ctx, p.type);
          const uName = `_eff_${eid}_${p.name}`;
          bindings.push({ name: uName, value: argIr, type: p.type, needsRefinement: hasRefinement(p.type) });
          innerVars.set(p.name, p.type);
          innerVarNames.set(p.name, uName);
        }
        const innerCtx: LowerContext = {
          area: ownerArea,
          program: ctx.program,
          vars: innerVars,
          varNames: innerVarNames,
          ...(ctx.pureCache !== undefined ? { pureCache: ctx.pureCache } : {}),
          ...(ctx.monoState !== undefined ? { monoState: ctx.monoState } : {}),
        };
        return { kind: 'block', bindings, effects: lowerEffects(entry.decl.effects, innerCtx, effCounter), span: stmt.span };
      }
      case 'if':
        return {
          kind: 'if',
          condition: lowerExpr(stmt.condition, ctx, { kind: 'bool' }),
          thenEffects: lowerEffects(stmt.thenEffects, ctx, effCounter),
          ...(stmt.elseEffects !== undefined ? { elseEffects: lowerEffects(stmt.elseEffects, ctx, effCounter) } : {}),
          span: stmt.span,
        };
      case 'for_each': {
        const entityType = resolveNamedTypeRef(ctx.area, ctx.program, stmt.entityRef, []);
        const u = unwrapType(entityType);
        const entityName = u.kind === 'entity' ? u.name : stmt.entityRef.name.name;
        const entityArea = u.kind === 'entity' ? u.area : ctx.area.areaName;
        const loopCtx = subLowerContext(ctx, new Map([[stmt.item.name, entityType]]));
        const where = stmt.where !== undefined ? lowerExpr(stmt.where, loopCtx, { kind: 'bool' }) : undefined;
        return {
          kind: 'for_each',
          item: stmt.item.name,
          entityArea,
          entityName,
          entityType,
          ...(where !== undefined ? { where } : {}),
          effects: lowerEffects(stmt.effects, loopCtx, effCounter),
          span: stmt.span,
        };
      }
      case 'for_each_in': {
        const iter = lowerExpr(stmt.iter, ctx);
        const iu = unwrapType(iter.type);
        const itemType: SemType = iu.kind === 'list' || iu.kind === 'set' ? iu.elem : { kind: 'error' };
        const loopCtx = subLowerContext(ctx, new Map([[stmt.item.name, itemType]]));
        return {
          kind: 'for_each_in',
          item: stmt.item.name,
          itemType,
          iter,
          effects: lowerEffects(stmt.effects, loopCtx, effCounter),
          span: stmt.span,
        };
      }
      case 'ghost_block':
        return { kind: 'ghost_block', effects: lowerEffects(stmt.effects, ctx, effCounter), span: stmt.span };
      case 'hole':
        return { kind: 'hole', ...(stmt.question !== undefined ? { question: stmt.question.value } : {}), span: stmt.span };
    }
  });
}

export function lowerActionDecl(decl: ActionDecl, entry: Extract<CallableEntry, { kind: 'action' }>, baseCtx: LowerContext): IrAction {
  const preVars = new Map(entry.params.map(p => [p.name, p.type] as const));
  const requires = decl.requires.map(r => lowerExpr(r, subLowerContext(baseCtx, preVars), { kind: 'bool' }));
  const stepVars = new Map(preVars),
    createdSet = new Set<string>(),
    preEffects: IrPreEffect[] = [];
  const state = { inlineId: 0, hasChoose: false };
  lowerPreEffects(decl.preEffects, entry.errorType, baseCtx, stepVars, undefined, preEffects, createdSet, state);
  const finalCtx = subLowerContext(baseCtx, stepVars);
  const returnExpr = decl.returnExpr !== undefined ? lowerExpr(decl.returnExpr, finalCtx, entry.returnType) : undefined;
  return {
    name: entry.name,
    area: entry.area,
    isEnv: entry.isEnv,
    tags: entry.tags,
    params: entry.params,
    returnType: entry.returnType,
    errorType: entry.errorType,
    requires,
    preEffects,
    createdEntities: [...createdSet],
    hasChoose: state.hasChoose,
    effects: lowerEffects(decl.effects, finalCtx),
    ...(returnExpr !== undefined ? { returnExpr } : {}),
    span: decl.span,
  };
}

export function lowerQueryDecl(decl: QueryDecl, entry: Extract<CallableEntry, { kind: 'query' }>, baseCtx: LowerContext): IrQuery {
  const preVars = new Map(entry.params.map(p => [p.name, p.type] as const));
  const requires = decl.requires.map(r => lowerExpr(r, subLowerContext(baseCtx, preVars), { kind: 'bool' }));
  const stepVars = new Map(preVars),
    createdSet = new Set<string>(),
    preEffects: IrPreEffect[] = [];
  lowerPreEffects(decl.preEffects, entry.errorType, baseCtx, stepVars, undefined, preEffects, createdSet, {
    inlineId: 0,
    hasChoose: false,
  });
  const finalCtx = subLowerContext(baseCtx, stepVars);
  const returnExpr = decl.returnExpr !== undefined ? lowerExpr(decl.returnExpr, finalCtx, entry.returnType) : undefined;
  return {
    name: entry.name,
    area: entry.area,
    tags: entry.tags,
    params: entry.params,
    returnType: entry.returnType,
    errorType: entry.errorType,
    requires,
    preEffects,
    ...(returnExpr !== undefined ? { returnExpr } : {}),
    span: decl.span,
  };
}

export function lowerLawDecl(decl: LawDecl, area: AreaEnv, program: ProgramEnv, baseCtx: LowerContext): IrLaw {
  const vars = new Map<string, SemType>(),
    quantifiers: IrQuantItem[] = [];
  let hasStepQuantifier = false,
    hasStateQuantifier = false;
  const tagNames = decl.tagTargets.map(t => t.name);
  const tagSet = new Set(tagNames);
  const matchedTagEntries: TaggedEntry[] =
    tagSet.size > 0
      ? [...area.callables.values()].filter(
          (c): c is TaggedEntry => (c.kind === 'action' || c.kind === 'query') && c.tags.some(t => tagSet.has(t)),
        )
      : [];

  for (const q of decl.quantifiers) {
    if (q.kind === 'vars') {
      let varType: SemType = { kind: 'error' },
        permExpr: IrExpr | undefined;
      if (q.domain.kind === 'state') {
        hasStateQuantifier = true;
        varType = { kind: 'state' };
      } else if (q.domain.kind === 'permutation') {
        permExpr = lowerExpr(q.domain.expr, subLowerContext(baseCtx, vars));
        const permU = unwrapType(permExpr.type);
        varType = permU.kind === 'list' || permU.kind === 'set' ? { kind: 'list', elem: permU.elem } : { kind: 'error' };
      } else {
        varType = resolveTypeExpr(area, program, q.domain.type, []);
      }
      const names = q.names.map(n => {
        vars.set(n.name, varType);
        return n.name;
      });
      quantifiers.push({
        kind: 'vars',
        names,
        domainKind: q.domain.kind,
        varType,
        ...(permExpr !== undefined ? { permExpr } : {}),
        span: q.span,
      });
    } else {
      hasStepQuantifier = true;
      const namedEntry =
        q.action !== undefined ? (area.callables.get(q.action.name) ?? area.importedCallables.get(q.action.name)) : undefined;
      const named = namedEntry !== undefined && (namedEntry.kind === 'action' || namedEntry.kind === 'query') ? namedEntry : undefined;
      const rawStepParams = q.stepParams ?? [];
      let targets: IrStepTarget[] | undefined;
      if (named !== undefined) {
        targets = [
          {
            kind: named.kind,
            area: named.area,
            name: named.name,
            params: rawStepParams.map((sp, i) => ({
              name: sp.name.name,
              paramName: named.params[i]?.name ?? sp.name.name,
              type: sp.type !== undefined ? resolveTypeExpr(area, program, sp.type, []) : (named.params[i]?.type ?? { kind: 'error' }),
            })),
            resultType: callableOutcomeType(named),
          },
        ];
      } else if (tagSet.size > 0 && matchedTagEntries.length > 0) {
        targets = matchedTagEntries.map(mc => ({
          kind: mc.kind,
          area: mc.area,
          name: mc.name,
          params: rawStepParams.map((sp, i) => ({
            name: sp.name.name,
            paramName: mc.params[i]?.name ?? sp.name.name,
            type: sp.type !== undefined ? resolveTypeExpr(area, program, sp.type, []) : (mc.params[i]?.type ?? { kind: 'error' }),
          })),
          resultType: callableOutcomeType(mc),
        }));
      }
      const args = q.stepParams?.map((sp, i) => {
        let t: SemType = { kind: 'error' };
        if (sp.type !== undefined) t = resolveTypeExpr(area, program, sp.type, []);
        else if (named !== undefined) t = named.params[i]?.type ?? { kind: 'error' };
        else if (targets !== undefined && targets.length > 0) {
          let acc: SemType = targets[0]!.params[i]?.type ?? { kind: 'error' };
          for (let j = 1; j < targets.length; j++) acc = lub(acc, targets[j]!.params[i]?.type ?? { kind: 'error' }) ?? { kind: 'error' };
          t = acc;
        }
        vars.set(sp.name.name, t);
        return { name: sp.name.name, paramName: named?.params[i]?.name ?? sp.name.name, type: t };
      });
      let resultType: SemType | undefined;
      if (q.resultVar !== undefined) {
        if (named !== undefined) resultType = callableOutcomeType(named);
        else if (targets !== undefined && targets.length > 0) {
          let acc: SemType = targets[0]!.resultType;
          let okAll = true;
          for (let i = 1; i < targets.length; i++) {
            const j = lub(acc, targets[i]!.resultType);
            if (j === null) {
              okAll = false;
              break;
            }
            acc = j;
          }
          resultType = okAll && !containsNeverType(acc) ? acc : { kind: 'any_result' };
        } else resultType = { kind: 'any_result' };
        vars.set(q.resultVar.name, resultType);
      }
      quantifiers.push({
        kind: 'step',
        ...(q.action !== undefined ? { actionName: q.action.name } : {}),
        ...(named !== undefined ? { actionArea: named.area } : {}),
        ...(args !== undefined ? { args } : {}),
        ...(targets !== undefined ? { targets } : {}),
        ...(q.resultVar !== undefined ? { resultVar: q.resultVar.name } : {}),
        ...(resultType !== undefined ? { resultType } : {}),
        span: q.span,
      });
    }
  }

  const lawCtx = subLowerContext(baseCtx, vars);
  const where = decl.where !== undefined ? lowerExpr(decl.where, lawCtx, { kind: 'bool' }) : undefined;
  const steps =
    decl.steps !== undefined
      ? { min: decl.steps.min.value, ...(decl.steps.max !== undefined ? { max: decl.steps.max.value } : {}) }
      : undefined;
  return {
    name: decl.name.name,
    area: area.areaName,
    mode: decl.mode,
    inductive: decl.inductive,
    ...(steps !== undefined ? { steps } : {}),
    adapters: decl.adapters.map(a => a.name),
    tagTargets: tagNames,
    quantifiers,
    ...(where !== undefined ? { where } : {}),
    body: lowerExpr(decl.body, lawCtx, { kind: 'bool' }),
    hasStepQuantifier,
    hasStateQuantifier,
    span: decl.span,
  };
}
