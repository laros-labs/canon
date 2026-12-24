import { compareCodePoints } from '../tokens.ts';
import type { SemType } from '../types.ts';
import type { ClosedDefaultEntry, EnumOrderDescriptor, OperationId, PlanOpUsage, PlanSourceRef } from './plan-types.ts';
import type { IrArea, IrEffect, IrExpr, IrPreEffect, IrRuleBody } from './types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from './visit.ts';

export function detectGhostLeak(irArea: IrArea): boolean {
  const ghostState = new Set(irArea.stateFields.filter(sf => sf.isGhost).map(sf => sf.name));
  const ghostRules = new Set(irArea.rules.filter(r => r.isGhost).map(r => r.name));
  if (ghostState.size === 0 && ghostRules.size === 0) return false;
  let leaked = false;
  const checkExpr = (expr: IrExpr): boolean | void => {
    if (leaked) return false;
    if (expr.kind === 'state_field' && (expr.area ?? irArea.areaName) === irArea.areaName && ghostState.has(expr.field)) {
      leaked = true;
      return false;
    }
    if (
      expr.kind === 'call' &&
      expr.target.kind === 'rule' &&
      (expr.target.area ?? irArea.areaName) === irArea.areaName &&
      ghostRules.has(expr.target.name)
    ) {
      leaked = true;
      return false;
    }
  };
  const checkEffect = (effect: IrEffect): void => {
    if (leaked || effect.kind === 'ghost_block') return;
    if (effect.kind === 'assign_state' && ghostState.has(effect.field)) return;
    visitIrEffect(effect, checkExpr);
  };
  const checkPreEffect = (pre: IrPreEffect): void => {
    if (leaked) return;
    switch (pre.kind) {
      case 'let_expr':
        visitIrExpr(pre.value, checkExpr);
        return;
      case 'create':
        for (const f of pre.fields) visitIrExpr(f.value, checkExpr);
        if (pre.when !== undefined) visitIrExpr(pre.when, checkExpr);
        return;
      case 'create_each':
        visitIrExpr(pre.iter, checkExpr);
        for (const f of pre.fields) visitIrExpr(f.value, checkExpr);
        return;
      case 'choose':
        if (pre.domain.kind === 'in') visitIrExpr(pre.domain.iter, checkExpr);
        if (pre.where !== undefined) visitIrExpr(pre.where, checkExpr);
        return;
      case 'refuse':
        visitIrExpr(pre.condition, checkExpr);
        visitIrExpr(pre.errorExpr, checkExpr);
        return;
      default: {
        const _exhaustive: never = pre;
        void _exhaustive;
      }
    }
  };
  const checkRuleBody = (body: IrRuleBody): void => {
    if (leaked) return;
    if (body.kind === 'expr') {
      visitIrExpr(body.expr, checkExpr);
      return;
    }
    for (const skip of body.skips) visitIrExpr(skip.condition, checkExpr);
    for (const branch of body.branches) {
      if (branch.condition !== undefined) visitIrExpr(branch.condition, checkExpr);
      visitIrOutcome(branch.outcome, checkExpr);
    }
    if (body.otherwise !== undefined) visitIrOutcome(body.otherwise, checkExpr);
  };
  for (const sf of irArea.stateFields) if (!sf.isGhost) visitIrExpr(sf.init, checkExpr);
  for (const rule of irArea.rules) {
    if (!rule.isGhost) checkRuleBody(rule.body);
  }
  for (const query of irArea.queries) {
    for (const req of query.requires) visitIrExpr(req, checkExpr);
    for (const pre of query.preEffects) checkPreEffect(pre);
    if (query.returnExpr !== undefined) visitIrExpr(query.returnExpr, checkExpr);
  }
  for (const action of irArea.actions) {
    for (const req of action.requires) visitIrExpr(req, checkExpr);
    for (const pre of action.preEffects) checkPreEffect(pre);
    for (const eff of action.effects) checkEffect(eff);
    if (action.returnExpr !== undefined) visitIrExpr(action.returnExpr, checkExpr);
  }
  return leaked;
}

const DECIMAL_BUILTINS = new Set<string>(['div_decimal', 'round_decimal', 'fit_decimal', 'decimal_from_int', 'abs_decimal', 'sum']);

export function collectUsedOps(
  irArea: IrArea,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
  closedDefaults: readonly ClosedDefaultEntry[],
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
  return [...seen.entries()].sort((a, b) => compareCodePoints(a[0], b[0])).map(([op, source]) => ({ op, source: source ?? fallback }));
}
