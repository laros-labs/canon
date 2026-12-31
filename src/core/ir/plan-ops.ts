import type { AreaEnv } from '../env.ts';
import { compareCodePoints } from '../tokens.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { ClosedDefaultEntry, EnumOrderDescriptor, OperationId, PlanOpUsage, PlanSourceRef } from './plan-types.ts';
import {
  collectAreaGhostStateAndRules,
  collectGhostEntityFieldsFromArea,
  exprRefsGhost,
  isGhostEntityField,
  withoutErased,
  type GhostSymbols,
} from './strip-ghost-symbols.ts';
import type { IrArea, IrEffect, IrExpr, IrPreEffect, IrRuleBody, IrWorkflowStmt } from './types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from './visit.ts';

function collectErasedLocalsFromPreEffects(unstripped: readonly IrPreEffect[], stripped: readonly IrPreEffect[], out: Set<string>): void {
  const surviving = new Set<string>();
  for (const pe of stripped) {
    if (pe.kind === 'let_expr') surviving.add(pe.name);
  }
  for (const pe of unstripped) {
    if (pe.kind === 'let_expr' && !surviving.has(pe.name)) out.add(pe.name);
  }
}

function collectErasedLocalsFromEffects(unstripped: readonly IrEffect[], stripped: readonly IrEffect[], out: Set<string>): void {
  const walk = (effs: readonly IrEffect[], bag: Set<string>): void => {
    for (const eff of effs) {
      if (eff.kind === 'block') {
        for (const b of eff.bindings) bag.add(b.name);
        walk(eff.effects, bag);
      } else if (eff.kind === 'if') {
        walk(eff.thenEffects, bag);
        if (eff.elseEffects !== undefined) walk(eff.elseEffects, bag);
      } else if (eff.kind === 'for_each' || eff.kind === 'for_each_in' || eff.kind === 'ghost_block') {
        walk(eff.effects, bag);
      }
    }
  };
  const before = new Set<string>();
  const after = new Set<string>();
  walk(unstripped, before);
  walk(stripped, after);
  for (const name of before) {
    if (!after.has(name)) out.add(name);
  }
}

export function detectGhostLeak(irArea: IrArea, ghostSymbols?: GhostSymbols, unstrippedArea?: IrArea): boolean {
  const isStripped = ghostSymbols !== undefined;
  const symbols: GhostSymbols =
    ghostSymbols ??
    (() => {
      const entityFields = new Map<string, Set<string>>();
      const stateFields = new Map<string, Set<string>>();
      const rules = new Map<string, Set<string>>();
      collectGhostEntityFieldsFromArea(irArea, entityFields);
      collectAreaGhostStateAndRules(irArea, stateFields, rules);
      return { stateFields, rules, entityFields };
    })();

  if (isStripped) {
    if (irArea.stateFields.some(sf => sf.isGhost) || irArea.rules.some(r => r.isGhost)) return true;
  }

  if (symbols.stateFields.size === 0 && symbols.rules.size === 0 && symbols.entityFields.size === 0) return false;

  const areaName = irArea.areaName;
  const emptyErased: ReadonlySet<string> = new Set();

  const hasEffectLeak = (effect: IrEffect, erased: ReadonlySet<string>): boolean => {
    switch (effect.kind) {
      case 'ghost_block':
        return isStripped;
      case 'assign_state': {
        if (symbols.stateFields.get(areaName)?.has(effect.field) === true) return isStripped;
        return exprRefsGhost(effect.value, areaName, symbols, erased);
      }
      case 'assign_entity': {
        if (isGhostEntityField(areaName, effect.entityName, effect.field, symbols.entityFields)) return isStripped;
        return exprRefsGhost(effect.value, areaName, symbols, erased);
      }
      case 'block': {
        let curErased = erased;
        for (const b of effect.bindings) {
          if (exprRefsGhost(b.value, areaName, symbols, curErased)) return true;
          curErased = withoutErased(curErased, b.name);
        }
        return effect.effects.some(e => hasEffectLeak(e, curErased));
      }
      case 'if':
        return (
          exprRefsGhost(effect.condition, areaName, symbols, erased) ||
          effect.thenEffects.some(e => hasEffectLeak(e, erased)) ||
          (effect.elseEffects !== undefined && effect.elseEffects.some(e => hasEffectLeak(e, erased)))
        );
      case 'for_each': {
        const inner = withoutErased(erased, effect.item);
        return (
          (effect.where !== undefined && exprRefsGhost(effect.where, areaName, symbols, inner)) ||
          effect.effects.some(e => hasEffectLeak(e, inner))
        );
      }
      case 'for_each_in': {
        const inner = withoutErased(erased, effect.item);
        return exprRefsGhost(effect.iter, areaName, symbols, erased) || effect.effects.some(e => hasEffectLeak(e, inner));
      }
      case 'destroy':
      case 'hole':
        return false;
    }
  };

  const hasPreEffectLeak = (pre: IrPreEffect, erased: ReadonlySet<string>): boolean => {
    switch (pre.kind) {
      case 'let_expr':
        return exprRefsGhost(pre.value, areaName, symbols, erased);
      case 'create': {
        for (const f of pre.fields) {
          if (isGhostEntityField(pre.entityArea, pre.entityName, f.name, symbols.entityFields)) {
            if (isStripped) return true;
            continue;
          }
          if (exprRefsGhost(f.value, areaName, symbols, erased)) return true;
        }
        return pre.when !== undefined && exprRefsGhost(pre.when, areaName, symbols, erased);
      }
      case 'create_each': {
        if (exprRefsGhost(pre.iter, areaName, symbols, erased)) return true;
        const u = unwrapType(pre.entityType);
        const eArea = u.kind === 'entity' ? u.area : areaName;
        const inner = withoutErased(erased, pre.item);
        for (const f of pre.fields) {
          if (isGhostEntityField(eArea, pre.entityName, f.name, symbols.entityFields)) {
            if (isStripped) return true;
            continue;
          }
          if (exprRefsGhost(f.value, areaName, symbols, inner)) return true;
        }
        return false;
      }
      case 'choose': {
        if (pre.domain.kind === 'in' && exprRefsGhost(pre.domain.iter, areaName, symbols, erased)) return true;
        const inner = withoutErased(erased, pre.binderName);
        return pre.where !== undefined && exprRefsGhost(pre.where, areaName, symbols, inner);
      }
      case 'refuse':
        return exprRefsGhost(pre.condition, areaName, symbols, erased) || exprRefsGhost(pre.errorExpr, areaName, symbols, erased);
      default: {
        const _exhaustive: never = pre;
        void _exhaustive;
        return false;
      }
    }
  };

  const hasRuleBodyLeak = (body: IrRuleBody): boolean => {
    if (body.kind === 'expr') return exprRefsGhost(body.expr, areaName, symbols, emptyErased);
    for (const skip of body.skips) if (exprRefsGhost(skip.condition, areaName, symbols, emptyErased)) return true;
    for (const branch of body.branches) {
      if (branch.condition !== undefined && exprRefsGhost(branch.condition, areaName, symbols, emptyErased)) return true;
      if (branch.outcome.kind === 'expr' && exprRefsGhost(branch.outcome.expr, areaName, symbols, emptyErased)) return true;
    }
    return body.otherwise?.kind === 'expr' && exprRefsGhost(body.otherwise.expr, areaName, symbols, emptyErased);
  };

  for (const sf of irArea.stateFields) {
    if (!sf.isGhost && exprRefsGhost(sf.init, areaName, symbols, emptyErased)) return true;
  }
  for (const rule of irArea.rules) {
    if (!rule.isGhost && hasRuleBodyLeak(rule.body)) return true;
  }
  for (const query of irArea.queries) {
    const erased = new Set<string>();
    const origQuery = unstrippedArea?.queriesByName.get(query.name);
    if (origQuery !== undefined) collectErasedLocalsFromPreEffects(origQuery.preEffects, query.preEffects, erased);
    for (const req of query.requires) if (exprRefsGhost(req, areaName, symbols, erased)) return true;
    for (const pre of query.preEffects) if (hasPreEffectLeak(pre, erased)) return true;
    if (query.returnExpr !== undefined && exprRefsGhost(query.returnExpr, areaName, symbols, erased)) return true;
  }
  const origActionsByName = unstrippedArea !== undefined ? new Map(unstrippedArea.actions.map(a => [a.name, a])) : undefined;
  for (const action of irArea.actions) {
    const erased = new Set<string>();
    const origAction = origActionsByName?.get(action.name);
    if (origAction !== undefined) {
      collectErasedLocalsFromPreEffects(origAction.preEffects, action.preEffects, erased);
      collectErasedLocalsFromEffects(origAction.effects, action.effects, erased);
    }
    for (const req of action.requires) if (exprRefsGhost(req, areaName, symbols, erased)) return true;
    for (const pre of action.preEffects) if (hasPreEffectLeak(pre, erased)) return true;
    for (const eff of action.effects) if (hasEffectLeak(eff, erased)) return true;
    if (action.returnExpr !== undefined && exprRefsGhost(action.returnExpr, areaName, symbols, erased)) return true;
  }
  const hasWorkflowStmtLeak = (stmt: IrWorkflowStmt, erased: ReadonlySet<string>): boolean => {
    switch (stmt.kind) {
      case 'wf_let':
        return exprRefsGhost(stmt.value, areaName, symbols, erased);
      case 'wf_step_action':
      case 'wf_step_query':
      case 'wf_step_port':
      case 'wf_step_workflow':
        return stmt.args.some(a => exprRefsGhost(a, areaName, symbols, erased));
      case 'wf_for':
        return exprRefsGhost(stmt.iter, areaName, symbols, erased) || stmt.body.some(s => hasWorkflowStmtLeak(s, erased));
      case 'wf_if':
        return (
          exprRefsGhost(stmt.cond, areaName, symbols, erased) ||
          stmt.thenStmts.some(s => hasWorkflowStmtLeak(s, erased)) ||
          stmt.elseStmts.some(s => hasWorkflowStmtLeak(s, erased))
        );
      case 'wf_match':
        return (
          exprRefsGhost(stmt.scrutinee, areaName, symbols, erased) ||
          stmt.arms.some(a => a.stmts.some(s => hasWorkflowStmtLeak(s, erased)))
        );
      case 'wf_step_sleep':
        return exprRefsGhost(stmt.duration, areaName, symbols, erased);
      case 'wf_return':
        return exprRefsGhost(stmt.value, areaName, symbols, erased);
    }
  };
  for (const wf of irArea.workflows ?? []) {
    for (const req of wf.requires) if (exprRefsGhost(req, areaName, symbols, emptyErased)) return true;
    for (const ref of wf.refuses) {
      if (exprRefsGhost(ref.cond, areaName, symbols, emptyErased) || exprRefsGhost(ref.error, areaName, symbols, emptyErased)) return true;
    }
    for (const ens of wf.ensures) if (exprRefsGhost(ens.pred, areaName, symbols, emptyErased)) return true;
    if (wf.body.some(s => hasWorkflowStmtLeak(s, emptyErased))) return true;
  }
  for (const view of irArea.views ?? []) {
    for (const clause of view.clauses) {
      if (clause.kind === 'redact') {
        if (
          exprRefsGhost(clause.whenExpr, areaName, symbols, emptyErased) ||
          exprRefsGhost(clause.thenExpr, areaName, symbols, emptyErased) ||
          exprRefsGhost(clause.elseExpr, areaName, symbols, emptyErased)
        ) {
          return true;
        }
      } else if (clause.kind === 'compute' && exprRefsGhost(clause.expr, areaName, symbols, emptyErased)) {
        return true;
      }
    }
    for (const dec of view.declassifyExprs ?? []) {
      if (exprRefsGhost(dec.expr, areaName, symbols, emptyErased)) return true;
    }
  }
  return false;
}

const DECIMAL_BUILTINS = new Set<string>(['div_decimal', 'round_decimal', 'fit_decimal', 'decimal_from_int', 'abs_decimal', 'sum']);

export function collectUsedOps(
  irArea: IrArea,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
  closedDefaults: readonly ClosedDefaultEntry[],
  area?: AreaEnv,
): PlanOpUsage[] {
  const seen = new Map<OperationId, PlanSourceRef>();
  const mark = (op: OperationId, source: PlanSourceRef): void => {
    if (!seen.has(op)) seen.set(op, source);
  };
  const fallback: PlanSourceRef = {
    area: irArea.areaName,
    symbol: irArea.areaName,
    span: irArea.stateFields[0]?.span ?? { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
  };
  if (enumOrders.size > 0) mark('enum_ordering', enumOrders.values().next().value!.source);
  if (closedDefaults.length > 0) mark('closed_default_eval', closedDefaults[0]!.source);

  const scanType = (t: SemType, source: PlanSourceRef): void => {
    if (t.kind === 'decimal') mark('decimal_arithmetic', source);
    else if (t.kind === 'timestamp' || t.kind === 'duration') mark('temporal_iso_codec', source);
    else if (t.kind === 'option' || t.kind === 'set' || t.kind === 'list' || t.kind === 'interval') scanType(t.elem, source);
    else if (t.kind === 'result') {
      scanType(t.ok, source);
      scanType(t.err, source);
    } else if (t.kind === 'map') {
      scanType(t.key, source);
      scanType(t.value, source);
    } else if (t.kind === 'tuple') for (const el of t.elems) scanType(el, source);
  };
  const scanExpr =
    (source: PlanSourceRef) =>
    (expr: IrExpr): void => {
      if (expr.kind === 'decimal') mark('decimal_arithmetic', { ...source, span: expr.span });
      else if (expr.kind === 'match') mark('pattern_projection', { ...source, span: expr.span });
      else if (expr.kind === 'combinator' && expr.combinator === 'list_fold') mark('decimal_fold', { ...source, span: expr.span });
      else if (expr.kind === 'builtin' && DECIMAL_BUILTINS.has(expr.name)) {
        mark('decimal_arithmetic', { ...source, span: expr.span });
      }
      scanType(expr.type, source);
    };
  const scanPre = (pre: IrPreEffect, source: PlanSourceRef): void => {
    const v = scanExpr(source);
    if (pre.kind === 'let_expr') visitIrExpr(pre.value, v);
    else if (pre.kind === 'create') {
      for (const f of pre.fields) visitIrExpr(f.value, v);
      if (pre.when !== undefined) visitIrExpr(pre.when, v);
    } else if (pre.kind === 'create_each') {
      visitIrExpr(pre.iter, v);
      for (const f of pre.fields) visitIrExpr(f.value, v);
    } else if (pre.kind === 'choose') {
      mark('store_choose', source);
      if (pre.domain.kind === 'in') visitIrExpr(pre.domain.iter, v);
      if (pre.where !== undefined) visitIrExpr(pre.where, v);
    } else if (pre.kind === 'refuse') {
      visitIrExpr(pre.condition, v);
      visitIrExpr(pre.errorExpr, v);
    }
  };
  for (const sf of irArea.stateFields) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: `state.${sf.name}`, span: sf.span };
    if (sf.isGhost) mark('ghost_erasure', src);
    scanType(sf.type, src);
    visitIrExpr(sf.init, scanExpr(src));
  }
  for (const rule of irArea.rules) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: rule.name, span: rule.span };
    if (rule.isGhost) mark('ghost_erasure', src);
    if (rule.body.kind === 'expr') visitIrExpr(rule.body.expr, scanExpr(src));
    else {
      for (const sk of rule.body.skips) visitIrExpr(sk.condition, scanExpr(src));
      for (const br of rule.body.branches) {
        if (br.condition !== undefined) visitIrExpr(br.condition, scanExpr(src));
        visitIrOutcome(br.outcome, scanExpr(src));
      }
      if (rule.body.otherwise !== undefined) visitIrOutcome(rule.body.otherwise, scanExpr(src));
    }
  }
  for (const q of irArea.queries) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: q.name, span: q.span };
    for (const req of q.requires) visitIrExpr(req, scanExpr(src));
    for (const pre of q.preEffects) scanPre(pre, src);
    if (q.returnExpr !== undefined) visitIrExpr(q.returnExpr, scanExpr(src));
  }
  for (const act of irArea.actions) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: act.name, span: act.span };
    if (act.hasChoose) mark('store_choose', src);
    for (const req of act.requires) visitIrExpr(req, scanExpr(src));
    for (const pre of act.preEffects) scanPre(pre, src);
    for (const eff of act.effects) {
      if (eff.kind === 'ghost_block') mark('ghost_erasure', src);
      visitIrEffect(eff, scanExpr(src));
    }
    if (act.returnExpr !== undefined) visitIrExpr(act.returnExpr, scanExpr(src));
  }
  if (area !== undefined) {
    for (const decl of area.spec.decls) {
      if (decl.kind === 'PortDecl') {
        mark('port_contract', { area: irArea.areaName, symbol: decl.name.name, span: decl.span });
      }
    }
  }
  const scanWorkflowStmt = (stmt: IrWorkflowStmt, src: PlanSourceRef): void => {
    const v = scanExpr(src);
    switch (stmt.kind) {
      case 'wf_let':
        scanType(stmt.type, src);
        visitIrExpr(stmt.value, v);
        break;
      case 'wf_step_port':
        mark('port_contract', { ...src, span: stmt.span });
        scanType(stmt.resultType, src);
        for (const a of stmt.args) visitIrExpr(a, v);
        break;
      case 'wf_step_action':
      case 'wf_step_query':
      case 'wf_step_workflow':
        scanType(stmt.resultType, src);
        for (const a of stmt.args) visitIrExpr(a, v);
        break;
      case 'wf_for':
        scanType(stmt.itemType, src);
        visitIrExpr(stmt.iter, v);
        for (const s of stmt.body) scanWorkflowStmt(s, src);
        break;
      case 'wf_if':
        visitIrExpr(stmt.cond, v);
        for (const s of stmt.thenStmts) scanWorkflowStmt(s, src);
        for (const s of stmt.elseStmts) scanWorkflowStmt(s, src);
        break;
      case 'wf_match':
        visitIrExpr(stmt.scrutinee, v);
        for (const a of stmt.arms) for (const s of a.stmts) scanWorkflowStmt(s, src);
        break;
      case 'wf_step_sleep':
        visitIrExpr(stmt.duration, v);
        break;
      case 'wf_return':
        visitIrExpr(stmt.value, v);
        break;
    }
  };
  for (const wf of irArea.workflows ?? []) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: wf.name, span: wf.span };
    mark('workflow_step', src);
    for (const p of wf.params) scanType(p.type, src);
    scanType(wf.returnType, src);
    for (const req of wf.requires) visitIrExpr(req, scanExpr(src));
    for (const ref of wf.refuses) {
      visitIrExpr(ref.cond, scanExpr(src));
      visitIrExpr(ref.error, scanExpr(src));
    }
    for (const ens of wf.ensures) visitIrExpr(ens.pred, scanExpr(src));
    for (const stmt of wf.body) scanWorkflowStmt(stmt, src);
  }
  for (const view of irArea.views ?? []) {
    const src: PlanSourceRef = { area: irArea.areaName, symbol: view.name, span: view.span };
    mark('view_projection', src);
    scanType(view.sourceType, src);
    for (const p of view.params) scanType(p.type, src);
    for (const clause of view.clauses) {
      if (clause.kind === 'keep') {
        scanType(clause.type, src);
      } else if (clause.kind === 'redact') {
        scanType(clause.outType, src);
        visitIrExpr(clause.whenExpr, scanExpr(src));
        visitIrExpr(clause.thenExpr, scanExpr(src));
        visitIrExpr(clause.elseExpr, scanExpr(src));
      } else if (clause.kind === 'compute') {
        scanType(clause.type, src);
        visitIrExpr(clause.expr, scanExpr(src));
      }
    }
    for (const dec of view.declassifyExprs ?? []) visitIrExpr(dec.expr, scanExpr(src));
  }
  return [...seen.entries()].sort((a, b) => compareCodePoints(a[0], b[0])).map(([op, source]) => ({ op, source: source ?? fallback }));
}
