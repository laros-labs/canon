import { ghostSinkAllowed, pubGhostAllowed, taintJoin } from '../canon_core.rules.canon.ts';
import type { GhostSink, TaintLevel } from '../canon_core.types.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env-state.ts';
import { lowerEffects } from '../ir/lower-actions.ts';
import { lowerExpr, type LowerContext } from '../ir/lower-expr.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrExpr } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { unwrapType } from '../types.ts';

export type GhostTaintLevel = TaintLevel;
export { taintJoin };

const GHOST_SINK_CHECK = (level: TaintLevel, sink: GhostSink): boolean => !ghostSinkAllowed(level, sink);

function isGhostStateField(area: AreaEnv, program: ProgramEnv, targetAreaName: string | undefined, field: string): boolean {
  const targetArea = targetAreaName !== undefined ? program.areas.get(targetAreaName) : area;
  return targetArea?.stateFields.get(field)?.isGhost === true;
}

function isGhostEntityField(area: AreaEnv, program: ProgramEnv, entityArea: string | undefined, entityName: string | undefined, field: string): boolean {
  if (entityName === undefined) return false;
  const owner = entityArea !== undefined ? program.areas.get(entityArea) : area;
  const t = owner?.types.get(entityName)?.semType ?? area.types.get(entityName)?.semType ?? area.importedTypes.get(entityName)?.semType;
  if (t === undefined) return false;
  const u = unwrapType(t);
  return u.kind === 'entity' && u.fields.get(field)?.isGhost === true;
}

function isGhostRuleCall(area: AreaEnv, program: ProgramEnv, targetAreaName: string | undefined, ruleName: string): boolean {
  const owner = targetAreaName !== undefined ? program.areas.get(targetAreaName) : area;
  const c = owner?.callables.get(ruleName);
  return c?.kind === 'rule' && c.isGhost === true;
}

function irExprTaint(
  expr: IrExpr,
  area: AreaEnv,
  program: ProgramEnv,
  localTaint: ReadonlyMap<string, GhostTaintLevel>,
): GhostTaintLevel {
  const rec = (e: IrExpr, lt: ReadonlyMap<string, GhostTaintLevel> = localTaint): GhostTaintLevel => irExprTaint(e, area, program, lt);

  switch (expr.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'none':
    case 'self':
    case 'unchanged_all':
    case 'ctor_ref':
    case 'type_ref':
    case 'unresolved':
    case 'hole':
      return 'runtime';
    case 'local':
      return localTaint.get(expr.name) ?? 'runtime';
    case 'state_field':
      return isGhostStateField(area, program, expr.area, expr.field) ? 'ghost_taint' : 'runtime';
    case 'labeled':
      return rec(expr.expr);
    case 'paren':
      return rec(expr.inner);
    case 'field': {
      const tt = rec(expr.target);
      if (expr.targetKind === 'entity' && isGhostEntityField(area, program, expr.targetArea, expr.targetName, expr.field)) {
        return 'ghost_taint';
      }
      return tt;
    }
    case 'tuple_proj':
      return rec(expr.target);
    case 'record_lit': {
      let t: GhostTaintLevel = 'runtime';
      for (const f of expr.fields) t = taintJoin(t, rec(f.value));
      return t;
    }
    case 'record_update': {
      let t = rec(expr.target);
      for (const f of expr.fields) t = taintJoin(t, rec(f.value));
      return t;
    }
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit': {
      let t: GhostTaintLevel = 'runtime';
      for (const el of expr.elements) t = taintJoin(t, rec(el));
      return t;
    }
    case 'map_of': {
      if (expr.comp !== undefined) {
        let t = taintJoin(rec(expr.comp.iter), rec(expr.comp.key));
        t = taintJoin(t, rec(expr.comp.value));
        if (expr.comp.where !== undefined) t = taintJoin(t, rec(expr.comp.where));
        return t;
      }
      let t: GhostTaintLevel = 'runtime';
      for (const e of expr.entries) t = taintJoin(t, taintJoin(rec(e.key), rec(e.value)));
      return t;
    }
    case 'set_comp':
    case 'list_comp': {
      let t = taintJoin(rec(expr.iter), rec(expr.expr));
      if (expr.where !== undefined) t = taintJoin(t, rec(expr.where));
      return t;
    }
    case 'closure':
      return taintJoin(rec(expr.roots), rec(expr.step));
    case 'terminal':
      return taintJoin(rec(expr.start), rec(expr.step));
    case 'join_over':
    case 'quantified':
      return taintJoin(rec(expr.iter), rec(expr.body));
    case 'unary':
      return rec(expr.operand);
    case 'binary':
      return taintJoin(rec(expr.left), rec(expr.right));
    case 'if':
      return taintJoin(rec(expr.cond), taintJoin(rec(expr.thenExpr), rec(expr.elseExpr)));
    case 'let': {
      const vt = rec(expr.value);
      const next = new Map(localTaint);
      next.set(expr.name, vt);
      return taintJoin(vt, rec(expr.body, next));
    }
    case 'match': {
      let t = rec(expr.scrutinee);
      for (const arm of expr.arms) t = taintJoin(t, rec(arm.expr));
      return t;
    }
    case 'builtin': {
      let t: GhostTaintLevel = 'runtime';
      for (const a of expr.args) t = taintJoin(t, rec(a));
      return t;
    }
    case 'call': {
      let t: GhostTaintLevel =
        expr.target.kind === 'rule' && isGhostRuleCall(area, program, expr.target.area, expr.target.name) ? 'ghost_taint' : 'runtime';
      for (const a of expr.args) t = taintJoin(t, rec(a));
      return t;
    }
    case 'combinator': {
      let t = rec(expr.list);
      if (expr.init !== undefined) t = taintJoin(t, rec(expr.init));
      if (expr.sortKeys !== undefined) {
        for (const sk of expr.sortKeys) t = taintJoin(t, rec(sk.expr));
      } else {
        t = taintJoin(t, rec(expr.body));
      }
      return t;
    }
  }
}

function reportLeak(diags: Diagnostic[], area: AreaEnv, span: Span, message: string): void {
  addDiag(diags, 'E320', fileForSpan(area, span), span, message, { area: area.areaName });
}

function checkNoNextSeqInGhost(expr: IrExpr, area: AreaEnv, diags: Diagnostic[], pcTaint: GhostTaintLevel): void {
  if (pcTaint !== 'ghost_taint') return;
  visitIrExpr(expr, node => {
    if (node.kind === 'builtin' && node.name === 'next_seq') {
      reportLeak(diags, area, node.span, 'Ghost control flow cannot call "next_seq(...)" because it mutates runtime state.');
    }
  });
}

function checkIrEffectsGhostTaint(
  effects: readonly IrEffect[],
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  localTaint: ReadonlyMap<string, GhostTaintLevel>,
  pcTaint: GhostTaintLevel,
): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, 'ghost_taint');
        break;
      case 'assign_state': {
        const isTargetGhost = isGhostStateField(area, program, area.areaName, eff.field);
        checkNoNextSeqInGhost(eff.value, area, diags, isTargetGhost ? 'ghost_taint' : pcTaint);
        const valTaint = irExprTaint(eff.value, area, program, localTaint);
        if (!isTargetGhost) {
          if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.span, `Ghost control flow cannot mutate runtime field "state.${eff.field}".`);
          } else if (GHOST_SINK_CHECK(valTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.value.span, `Cannot assign ghost value to runtime field "state.${eff.field}".`);
          }
        }
        break;
      }
      case 'assign_entity': {
        const isTargetGhost = isGhostEntityField(area, program, area.areaName, eff.entityName, eff.field);
        checkNoNextSeqInGhost(eff.value, area, diags, isTargetGhost ? 'ghost_taint' : pcTaint);
        const valTaint = irExprTaint(eff.value, area, program, localTaint);
        if (!isTargetGhost) {
          if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.span, `Ghost control flow cannot mutate runtime field "${eff.entityName}.${eff.field}".`);
          } else if (GHOST_SINK_CHECK(valTaint, 'runtime_mutation')) {
            reportLeak(diags, area, eff.value.span, `Cannot assign ghost value to runtime field "${eff.entityName}.${eff.field}".`);
          }
        }
        break;
      }
      case 'destroy':
        if (GHOST_SINK_CHECK(pcTaint, 'runtime_mutation')) {
          reportLeak(diags, area, eff.span, `Ghost control flow cannot destroy runtime entity "${eff.targetVar}".`);
        }
        break;
      case 'block': {
        const nextTaint = new Map(localTaint);
        for (const b of eff.bindings) {
          const bt = irExprTaint(b.value, area, program, nextTaint);
          checkNoNextSeqInGhost(b.value, area, diags, taintJoin(pcTaint, bt));
          nextTaint.set(b.name, bt);
        }
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, nextTaint, pcTaint);
        break;
      }
      case 'if': {
        checkNoNextSeqInGhost(eff.condition, area, diags, pcTaint);
        const nextPc = taintJoin(pcTaint, irExprTaint(eff.condition, area, program, localTaint));
        checkIrEffectsGhostTaint(eff.thenEffects, area, program, diags, localTaint, nextPc);
        if (eff.elseEffects !== undefined) {
          checkIrEffectsGhostTaint(eff.elseEffects, area, program, diags, localTaint, nextPc);
        }
        break;
      }
      case 'for_each': {
        if (eff.where !== undefined) checkNoNextSeqInGhost(eff.where, area, diags, pcTaint);
        const wt = eff.where !== undefined ? irExprTaint(eff.where, area, program, localTaint) : 'runtime';
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, taintJoin(pcTaint, wt));
        break;
      }
      case 'for_each_in': {
        checkNoNextSeqInGhost(eff.iter, area, diags, pcTaint);
        const it = irExprTaint(eff.iter, area, program, localTaint);
        checkIrEffectsGhostTaint(eff.effects, area, program, diags, localTaint, taintJoin(pcTaint, it));
        break;
      }
      case 'hole':
        break;
    }
  }
}

function checkPreEffectsGhostTaint(
  preEffects: readonly import('../ir/types.ts').IrPreEffect[],
  ownerName: string,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  localTaint: Map<string, GhostTaintLevel>,
): void {
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      const vt = irExprTaint(pe.value, area, program, localTaint);
      if (vt === 'ghost_taint') checkNoNextSeqInGhost(pe.value, area, diags, 'ghost_taint');
      localTaint.set(pe.name, vt);
    } else if (pe.kind === 'create') {
      for (const f of pe.fields) {
        const isTargetGhost = isGhostEntityField(area, program, pe.entityArea, pe.entityName, f.name);
        if (isTargetGhost) checkNoNextSeqInGhost(f.value, area, diags, 'ghost_taint');
        const ft = irExprTaint(f.value, area, program, localTaint);
        if (GHOST_SINK_CHECK(ft, 'runtime_mutation') && !isTargetGhost) {
          reportLeak(diags, area, f.value.span, `Cannot initialize runtime field "${pe.entityName}.${f.name}" with a ghost value.`);
        }
      }
      if (pe.when !== undefined && GHOST_SINK_CHECK(irExprTaint(pe.when, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.when.span, `create ... when guard in "${ownerName}" cannot reference ghost values.`);
      }
    } else if (pe.kind === 'create_each') {
      const iterT = irExprTaint(pe.iter, area, program, localTaint);
      if (GHOST_SINK_CHECK(iterT, 'action_guard')) {
        reportLeak(diags, area, pe.iter.span, `create_each source in "${ownerName}" cannot reference ghost values.`);
      }
      const u = unwrapType(pe.entityType);
      const eArea = u.kind === 'entity' ? u.area : area.areaName;
      for (const f of pe.fields) {
        const isTargetGhost = isGhostEntityField(area, program, eArea, pe.entityName, f.name);
        if (isTargetGhost) checkNoNextSeqInGhost(f.value, area, diags, 'ghost_taint');
        const ft = irExprTaint(f.value, area, program, localTaint);
        if (GHOST_SINK_CHECK(ft, 'runtime_mutation') && !isTargetGhost) {
          reportLeak(diags, area, f.value.span, `Cannot initialize runtime field "${pe.entityName}.${f.name}" with a ghost value.`);
        }
      }
    } else if (pe.kind === 'choose') {
      if (pe.domain.kind === 'in' && GHOST_SINK_CHECK(irExprTaint(pe.domain.iter, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.domain.iter.span, `choose ... in domain in "${ownerName}" cannot reference ghost values.`);
      }
      if (pe.where !== undefined && GHOST_SINK_CHECK(irExprTaint(pe.where, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.where.span, `choose ... where guard in "${ownerName}" cannot reference ghost values.`);
      }
    } else if (pe.kind === 'refuse') {
      if (GHOST_SINK_CHECK(irExprTaint(pe.condition, area, program, localTaint), 'action_guard')) {
        reportLeak(diags, area, pe.condition.span, `"refuse when" guard in "${ownerName}" cannot reference ghost values.`);
      }
      if (GHOST_SINK_CHECK(irExprTaint(pe.errorExpr, area, program, localTaint), 'action_return')) {
        reportLeak(diags, area, pe.errorExpr.span, `"refuse" error payload in "${ownerName}" cannot reference ghost values.`);
      }
    }
  }
}

export function checkAreaGhostTaint(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  // Always report E310 (`pub ghost rule`) directly from AST declarations
  for (const decl of area.spec.decls) {
    if (decl.kind === 'RuleDecl' && !pubGhostAllowed(Boolean(decl.isPub), Boolean(decl.isGhost))) {
      addDiag(diags, 'E310', fileForSpan(area, decl.span), decl.name.span, `Ghost rule "${decl.name.name}" cannot be declared "pub".`, {
        area: area.areaName,
      });
    }
  }

  const irArea = getOrLowerArea(area, program);
  const emptyTaint = new Map<string, GhostTaintLevel>();
  const baseLowerCtx: LowerContext = { area, program, vars: new Map() };

  // Non-ghost rules & grids
  for (const rule of irArea.rules) {
    if (rule.isGhost) continue;
    if (rule.body.kind === 'expr') {
      if (GHOST_SINK_CHECK(irExprTaint(rule.body.expr, area, program, emptyTaint), 'runtime_expr')) {
        reportLeak(diags, area, rule.body.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot read or return ghost values.`);
      }
    } else {
      for (const sk of rule.body.skips) {
        if (GHOST_SINK_CHECK(irExprTaint(sk.condition, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, sk.condition.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot branch on ghost values.`);
        }
      }
      for (const br of rule.body.branches) {
        if (br.condition !== undefined && GHOST_SINK_CHECK(irExprTaint(br.condition, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, br.condition.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot branch on ghost values.`);
        }
        if (br.outcome.kind === 'expr' && GHOST_SINK_CHECK(irExprTaint(br.outcome.expr, area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, br.outcome.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot return ghost values.`);
        }
      }
      if (rule.body.otherwise?.kind === 'expr' && GHOST_SINK_CHECK(irExprTaint(rule.body.otherwise.expr, area, program, emptyTaint), 'runtime_expr')) {
        reportLeak(diags, area, rule.body.otherwise.expr.span, `Non-ghost ${rule.sourceKind} "${rule.name}" cannot return ghost values.`);
      }
    }
  }

  // State field initializers
  for (const sf of irArea.stateFields) {
    if (sf.isGhost) {
      checkNoNextSeqInGhost(sf.init, area, diags, 'ghost_taint');
      continue;
    }
    if (GHOST_SINK_CHECK(irExprTaint(sf.init, area, program, emptyTaint), 'runtime_expr')) {
      reportLeak(diags, area, sf.init.span, `Non-ghost state field "${sf.name}" initializer cannot depend on ghost values.`);
    }
  }

  // Queries
  for (const q of irArea.queries) {
    const lt = new Map<string, GhostTaintLevel>();
    for (const req of q.requires) {
      if (GHOST_SINK_CHECK(irExprTaint(req, area, program, lt), 'action_guard')) {
        reportLeak(diags, area, req.span, `"requires" clause in query "${q.name}" cannot reference ghost values.`);
      }
    }
    checkPreEffectsGhostTaint(q.preEffects, q.name, area, program, diags, lt);
    if (q.returnExpr !== undefined && GHOST_SINK_CHECK(irExprTaint(q.returnExpr, area, program, lt), 'action_return')) {
      reportLeak(diags, area, q.returnExpr.span, `"return" expression in query "${q.name}" cannot reference ghost values.`);
    }
  }

  // Actions
  for (const act of irArea.actions) {
    const lt = new Map<string, GhostTaintLevel>();
    for (const req of act.requires) {
      if (GHOST_SINK_CHECK(irExprTaint(req, area, program, lt), 'action_guard')) {
        reportLeak(diags, area, req.span, `"requires" clause in action "${act.name}" cannot reference ghost values.`);
      }
    }
    checkPreEffectsGhostTaint(act.preEffects, act.name, area, program, diags, lt);
    checkIrEffectsGhostTaint(act.effects, area, program, diags, lt, 'runtime');
    if (act.returnExpr !== undefined && GHOST_SINK_CHECK(irExprTaint(act.returnExpr, area, program, lt), 'action_return')) {
      reportLeak(diags, area, act.returnExpr.span, `"return" expression in action "${act.name}" cannot reference ghost values.`);
    }
  }

  // Standalone EffectDecl, CheckDecl, EntityDecl defaults, RecordDecl.where, TypeDecl (alias.where & variant defaults)
  for (const decl of area.spec.decls) {
    if (decl.kind === 'EffectDecl') {
      const c = area.callables.get(decl.name.name);
      if (c?.kind !== 'effect') continue;
      const ctx: LowerContext = { area, program, vars: new Map(c.params.map(p => [p.name, p.type] as const)) };
      checkIrEffectsGhostTaint(lowerEffects(decl.effects, ctx), area, program, diags, emptyTaint, 'runtime');
    } else if (decl.kind === 'CheckDecl') {
      const c = area.callables.get(decl.name.name);
      if (c?.kind !== 'check') continue;
      const ctx: LowerContext = { area, program, vars: new Map(c.params.map(p => [p.name, p.type] as const)) };
      for (const pe of decl.preEffects) {
        if (pe.kind === 'refuse') {
          if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(pe.clause.condition, ctx, { kind: 'bool' }), area, program, emptyTaint), 'action_guard')) {
            reportLeak(diags, area, pe.clause.condition.span, `"refuse when" guard in check "${decl.name.name}" cannot reference ghost values.`);
          }
          if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(pe.clause.errorExpr, ctx), area, program, emptyTaint), 'action_return')) {
            reportLeak(diags, area, pe.clause.errorExpr.span, `"refuse" error payload in check "${decl.name.name}" cannot reference ghost values.`);
          }
        }
      }
    } else if (decl.kind === 'EntityDecl') {
      for (const f of decl.fields) {
        if (f.defaultValue === undefined) continue;
        if (f.isGhost) {
          checkNoNextSeqInGhost(lowerExpr(f.defaultValue, baseLowerCtx), area, diags, 'ghost_taint');
          continue;
        }
        if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(f.defaultValue, baseLowerCtx), area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, f.defaultValue.span, `Non-ghost entity field "${decl.name.name}.${f.name.name}" default cannot depend on ghost values.`);
        }
      }
    } else if (decl.kind === 'RecordDecl' && decl.where !== undefined) {
      const selfType = area.types.get(decl.name.name)?.semType;
      const wCtx: LowerContext = { area, program, vars: new Map(), ...(selfType !== undefined ? { selfType } : {}) };
      if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(decl.where, wCtx, { kind: 'bool' }), area, program, emptyTaint), 'runtime_expr')) {
        reportLeak(diags, area, decl.where.span, `Record "${decl.name.name}" where clause cannot reference ghost values.`);
      }
    } else if (decl.kind === 'TypeDecl') {
      if (decl.def.kind === 'alias' && decl.def.where !== undefined) {
        const selfType = area.types.get(decl.name.name)?.semType;
        const wCtx: LowerContext = { area, program, vars: new Map(), ...(selfType !== undefined ? { selfType } : {}) };
        if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(decl.def.where, wCtx, { kind: 'bool' }), area, program, emptyTaint), 'runtime_expr')) {
          reportLeak(diags, area, decl.def.where.span, `Type "${decl.name.name}" where clause cannot reference ghost values.`);
        }
      } else if (decl.def.kind === 'union') {
        for (const v of decl.def.variants) {
          for (const nf of v.namedFields ?? []) {
            if (nf.defaultValue === undefined) continue;
            if (GHOST_SINK_CHECK(irExprTaint(lowerExpr(nf.defaultValue, baseLowerCtx), area, program, emptyTaint), 'runtime_expr')) {
              reportLeak(diags, area, nf.defaultValue.span, `Variant field "${v.name.name}.${nf.name.name}" default cannot depend on ghost values.`);
            }
          }
        }
      }
    }
  }
}
