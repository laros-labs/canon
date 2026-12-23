import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getAreaAssumes } from '../runtime/assumes.ts';
import type { SemType } from '../types.ts';
import { getOrLowerArea } from './lower.ts';
import type { IrArea, IrEffect, IrExpr, IrOutcome, IrPat, IrQuery, IrRule } from './types.ts';
import { visitIrExpr, visitIrOutcome } from './visit.ts';

export interface WalkerDeps {
  readonly program: ProgramEnv;
  readonly ensureType: (t: SemType) => void;
  readonly enqueueRule: (areaName: string, fnName: string) => void;
  readonly enqueueQuery: (areaName: string, qName: string) => void;
}

export interface IrWalker {
  readonly walkPat: (pat: IrPat) => void;
  readonly walkExpr: (expr: IrExpr, defaultArea: string) => void;
  readonly walkRule: (irRule: IrRule) => void;
  readonly walkQuery: (irQuery: IrQuery) => void;
  readonly walkEffect: (eff: IrEffect, defaultArea: string) => void;
  readonly walkLocalArea: (irArea: IrArea, area: AreaEnv) => void;
}

/** Walks `IrQuery`, `IrEffect` (`block`), and transitive `reads` dependencies to register types and callables. */
export function walkQueriesEffectsAndReads(
  area: AreaEnv,
  program: ProgramEnv,
  ensureType: (t: SemType) => void,
  walkExpr: (e: IrExpr, defaultArea: string) => void,
  walkEffect: (eff: IrEffect, defaultArea: string) => void,
  enqueueQuery: (areaName: string, qName: string) => void,
  enqueueRule: (areaName: string, fnName: string) => void,
): void {
  const irArea = getOrLowerArea(area, program);
  for (const asEntry of getAreaAssumes(irArea, area, program)) walkExpr(asEntry.expr, area.areaName);
  for (const q of irArea.queries) {
    enqueueQuery(q.area, q.name);
    for (const p of q.params) ensureType(p.type);
    ensureType(q.returnType);
    ensureType(q.errorType);
    for (const req of q.requires) walkExpr(req, q.area);
    for (const pe of q.preEffects) {
      if (pe.kind === 'let_expr') {
        ensureType(pe.type);
        walkExpr(pe.value, q.area);
      } else if (pe.kind === 'choose') {
        ensureType(pe.itemType);
        if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
        else walkExpr(pe.domain.iter, q.area);
        if (pe.where !== undefined) walkExpr(pe.where, q.area);
      } else if (pe.kind === 'refuse') {
        walkExpr(pe.condition, q.area);
        walkExpr(pe.errorExpr, q.area);
      }
    }
    if (q.returnExpr !== undefined) walkExpr(q.returnExpr, q.area);
  }

  for (const depArea of program.areaOrder) {
    if (!area.transitiveReadsAreas.has(depArea.areaName)) continue;
    const depIr = getOrLowerArea(depArea, program);
    for (const te of depArea.types.values()) {
      if (te.typeParams === undefined || te.typeParams.length === 0) ensureType(te.semType);
    }
    for (const sf of depIr.stateFields) {
      ensureType(sf.type);
      walkExpr(sf.init, depArea.areaName);
    }
    for (const inv of depIr.invariants) walkExpr(inv.expr, depArea.areaName);
    for (const asEntry of getAreaAssumes(depIr, depArea, program)) walkExpr(asEntry.expr, depArea.areaName);
    for (const act of depIr.actions) {
      for (const p of act.params) ensureType(p.type);
      ensureType(act.returnType);
      ensureType(act.errorType);
      for (const req of act.requires) walkExpr(req, depArea.areaName);
      for (const pe of act.preEffects) {
        if (pe.kind === 'create' || pe.kind === 'create_each') {
          ensureType(pe.entityType);
          if (pe.kind === 'create_each') {
            ensureType(pe.itemType);
            walkExpr(pe.iter, depArea.areaName);
          } else if (pe.when !== undefined) walkExpr(pe.when, depArea.areaName);
          for (const f of pe.fields) {
            ensureType(f.fieldType);
            walkExpr(f.value, depArea.areaName);
          }
        } else if (pe.kind === 'let_expr') {
          ensureType(pe.type);
          walkExpr(pe.value, depArea.areaName);
        } else if (pe.kind === 'choose') {
          ensureType(pe.itemType);
          if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
          else walkExpr(pe.domain.iter, depArea.areaName);
          if (pe.where !== undefined) walkExpr(pe.where, depArea.areaName);
        } else {
          walkExpr(pe.condition, depArea.areaName);
          walkExpr(pe.errorExpr, depArea.areaName);
        }
      }
      for (const eff of act.effects) walkEffect(eff, depArea.areaName);
      if (act.returnExpr !== undefined) walkExpr(act.returnExpr, depArea.areaName);
    }
    for (const q of depIr.queries) {
      for (const p of q.params) ensureType(p.type);
      ensureType(q.returnType);
      ensureType(q.errorType);
    }
    for (const r of depIr.rules) {
      if (depArea.areaName === area.areaName) enqueueRule(r.area, r.name);
    }
  }
}

/** Walks IR ASTs to enqueue referenced types, rules, and queries for target codegen. */
export function createIrWalker(deps: WalkerDeps): IrWalker {
  const { program, ensureType, enqueueRule, enqueueQuery } = deps;

  const walkPat = (pat: IrPat): void => {
    ensureType(pat.type);
    switch (pat.kind) {
      case 'in_subset':
        ensureType(pat.subset);
        return;
      case 'binder':
        if (pat.subset !== undefined) ensureType(pat.subset);
        return;
      case 'some':
      case 'ok':
      case 'err':
      case 'paren':
        walkPat(pat.inner);
        return;
      case 'set':
        ensureType(pat.elemType);
        return;
      case 'record':
        for (const ft of pat.fields.values()) ensureType(ft);
        for (const fp of pat.fieldPats) {
          ensureType(fp.fieldType);
          walkPat(fp.pattern);
        }
        return;
      case 'variant':
        for (const at of pat.argTypes) ensureType(at);
        for (const a of pat.args) walkPat(a);
        return;
      case 'any_of':
        for (const item of pat.items) walkPat(item);
        return;
    }
  };

  const visitExprNode = (node: IrExpr, defaultArea: string): boolean | void => {
    ensureType(node.type);
    switch (node.kind) {
      case 'record_lit':
      case 'record_update':
        if (node.schema !== undefined) for (const ft of node.schema.values()) ensureType(ft);
        return;
      case 'set_lit':
      case 'list_lit':
        ensureType(node.elemType);
        return;
      case 'map_of':
        ensureType(node.keyType);
        ensureType(node.valType);
        return;
      case 'list_comp':
      case 'quantified':
        ensureType(node.itemType);
        return;
      case 'combinator':
        ensureType(node.elemType);
        if (node.accType !== undefined) ensureType(node.accType);
        if (node.keyType !== undefined) ensureType(node.keyType);
        if (node.sortKeys !== undefined) for (const sk of node.sortKeys) ensureType(sk.keyType);
        return;
      case 'binary':
        ensureType(node.leftType);
        ensureType(node.rightType);
        return;
      case 'let':
        if (node.declaredType !== undefined) ensureType(node.declaredType);
        return;
      case 'match':
        walkExpr(node.scrutinee, defaultArea);
        for (const arm of node.arms) {
          walkPat(arm.pattern);
          walkExpr(arm.expr, defaultArea);
        }
        return false;
      case 'call':
        for (const pt of node.target.paramTypes) ensureType(pt);
        if (node.target.kind === 'rule' || node.target.kind === 'grid') {
          enqueueRule(node.target.area ?? defaultArea, node.target.name);
        } else if (node.target.kind === 'query') {
          enqueueQuery(node.target.area ?? defaultArea, node.target.name);
        }
        return;
      case 'type_ref': {
        const te = program.areas.get(node.area)?.types.get(node.name);
        if (te !== undefined) ensureType(te.semType);
        return;
      }
    }
  };

  const walkExpr = (expr: IrExpr, defaultArea: string): void => {
    visitIrExpr(expr, node => visitExprNode(node, defaultArea));
  };

  const walkOutcome = (o: IrOutcome, defaultArea: string): void => {
    visitIrOutcome(o, node => visitExprNode(node, defaultArea));
  };

  const walkRule = (irRule: IrRule): void => {
    for (const p of irRule.params) ensureType(p.type);
    ensureType(irRule.returnType);
    if (irRule.body.kind === 'expr') {
      walkExpr(irRule.body.expr, irRule.area);
      return;
    }
    for (const sk of irRule.body.skips) walkExpr(sk.condition, irRule.area);
    for (const br of irRule.body.branches) {
      if (br.patterns !== undefined) for (const p of br.patterns) walkPat(p);
      if (br.condition !== undefined) walkExpr(br.condition, irRule.area);
      walkOutcome(br.outcome, irRule.area);
    }
    if (irRule.body.otherwise !== undefined) walkOutcome(irRule.body.otherwise, irRule.area);
  };

  const walkEffect = (eff: IrEffect, defaultArea: string): void => {
    if (eff.kind === 'assign_state' || eff.kind === 'assign_entity') {
      ensureType(eff.fieldType);
      walkExpr(eff.value, defaultArea);
    } else if (eff.kind === 'block') {
      for (const b of eff.bindings) {
        ensureType(b.type);
        walkExpr(b.value, defaultArea);
      }
      for (const e of eff.effects) walkEffect(e, defaultArea);
    } else if (eff.kind === 'if') {
      walkExpr(eff.condition, defaultArea);
      for (const e of eff.thenEffects) walkEffect(e, defaultArea);
      if (eff.elseEffects !== undefined) for (const e of eff.elseEffects) walkEffect(e, defaultArea);
    } else if (eff.kind === 'for_each') {
      ensureType(eff.entityType);
      if (eff.where !== undefined) walkExpr(eff.where, defaultArea);
      for (const e of eff.effects) walkEffect(e, defaultArea);
    } else if (eff.kind === 'for_each_in') {
      ensureType(eff.itemType);
      walkExpr(eff.iter, defaultArea);
      for (const e of eff.effects) walkEffect(e, defaultArea);
    } else if (eff.kind === 'ghost_block') {
      for (const e of eff.effects) walkEffect(e, defaultArea);
    }
  };

  const walkQuery = (iq: IrQuery): void => {
    for (const p of iq.params) ensureType(p.type);
    ensureType(iq.returnType);
    ensureType(iq.errorType);
    for (const req of iq.requires) walkExpr(req, iq.area);
    for (const pe of iq.preEffects) {
      if (pe.kind === 'let_expr') {
        ensureType(pe.type);
        walkExpr(pe.value, iq.area);
      } else if (pe.kind === 'choose') {
        ensureType(pe.itemType);
        if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
        else walkExpr(pe.domain.iter, iq.area);
        if (pe.where !== undefined) walkExpr(pe.where, iq.area);
      } else if (pe.kind === 'refuse') {
        walkExpr(pe.condition, iq.area);
        walkExpr(pe.errorExpr, iq.area);
      }
    }
    if (iq.returnExpr !== undefined) walkExpr(iq.returnExpr, iq.area);
  };

  const walkLocalArea = (irArea: IrArea, area: AreaEnv): void => {
    for (const sf of irArea.stateFields) {
      ensureType(sf.type);
      walkExpr(sf.init, area.areaName);
    }
    for (const inv of irArea.invariants) walkExpr(inv.expr, area.areaName);
    for (const law of irArea.laws) {
      for (const q of law.quantifiers) {
        if (q.kind === 'vars') {
          ensureType(q.varType);
          if (q.permExpr !== undefined) walkExpr(q.permExpr, area.areaName);
        } else {
          if (q.args !== undefined) for (const a of q.args) ensureType(a.type);
          if (q.targets !== undefined) {
            for (const tgt of q.targets) {
              for (const tp of tgt.params) ensureType(tp.type);
              ensureType(tgt.resultType);
              if (tgt.kind === 'query') enqueueQuery(tgt.area, tgt.name);
            }
          }
          if (q.resultType !== undefined) ensureType(q.resultType);
        }
      }
      if (law.where !== undefined) walkExpr(law.where, area.areaName);
      walkExpr(law.body, area.areaName);
    }
    walkQueriesEffectsAndReads(area, program, ensureType, walkExpr, walkEffect, enqueueQuery, enqueueRule);
    for (const act of irArea.actions) {
      for (const p of act.params) ensureType(p.type);
      ensureType(act.returnType);
      ensureType(act.errorType);
      for (const req of act.requires) walkExpr(req, area.areaName);
      for (const pe of act.preEffects) {
        if (pe.kind === 'create' || pe.kind === 'create_each') {
          ensureType(pe.entityType);
          if (pe.kind === 'create_each') {
            ensureType(pe.itemType);
            walkExpr(pe.iter, area.areaName);
          } else if (pe.when !== undefined) walkExpr(pe.when, area.areaName);
          for (const f of pe.fields) {
            ensureType(f.fieldType);
            walkExpr(f.value, area.areaName);
          }
        } else if (pe.kind === 'let_expr') {
          ensureType(pe.type);
          if (pe.declaredType !== undefined) ensureType(pe.declaredType);
          walkExpr(pe.value, area.areaName);
        } else if (pe.kind === 'choose') {
          ensureType(pe.itemType);
          if (pe.declaredType !== undefined) ensureType(pe.declaredType);
          if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
          else walkExpr(pe.domain.iter, area.areaName);
          if (pe.where !== undefined) walkExpr(pe.where, area.areaName);
        } else {
          walkExpr(pe.condition, area.areaName);
          walkExpr(pe.errorExpr, area.areaName);
        }
      }
      for (const eff of act.effects) walkEffect(eff, area.areaName);
      if (act.returnExpr !== undefined) walkExpr(act.returnExpr, area.areaName);
    }
  };

  return { walkPat, walkExpr, walkRule, walkQuery, walkEffect, walkLocalArea };
}
