import { ghostEffectPolicy, ghostSinkAllowed, taintJoin } from '../canon_core.rules.canon.ts';
import type { EffectKind, ErasedContextKind, GhostEffectVerdict, GhostSink, TaintLevel } from '../canon_core.types.canon.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env-state.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { addPatBinders } from '../ir/strip-ghost-symbols.ts';
import type { IrEffect, IrExpr, IrRuleBody } from '../ir/types.ts';
import { unwrapType } from '../types.ts';

export type GhostTaintLevel = TaintLevel;
export { taintJoin };

export const GHOST_SINK_CHECK = (level: TaintLevel, sink: GhostSink): boolean => !ghostSinkAllowed(level, sink);

const withoutTaint = (
  localTaint: ReadonlyMap<string, GhostTaintLevel>,
  ...names: readonly (string | undefined)[]
): ReadonlyMap<string, GhostTaintLevel> => {
  const drop = new Set(names.filter((n): n is string => n !== undefined));
  if (drop.size === 0 || ![...drop].some(n => localTaint.has(n))) return localTaint;
  return new Map([...localTaint].filter(([k]) => !drop.has(k)));
};

export function isGhostAreaSymbol(
  kind: 'state' | 'rule',
  area: AreaEnv,
  program: ProgramEnv,
  targetAreaName: string | undefined,
  name: string,
): boolean {
  const owner = targetAreaName !== undefined ? program.areas.get(targetAreaName) : area;
  if (kind === 'state') return owner?.stateFields.get(name)?.isGhost === true;
  const c = owner?.callables.get(name);
  return c?.kind === 'rule' && c.isGhost === true;
}

export function isGhostEntityField(
  area: AreaEnv,
  program: ProgramEnv,
  entityArea: string | undefined,
  entityName: string | undefined,
  field: string,
): boolean {
  if (entityName === undefined) return false;
  const owner = entityArea !== undefined ? program.areas.get(entityArea) : area;
  const t = owner?.types.get(entityName)?.semType ?? area.types.get(entityName)?.semType ?? area.importedTypes.get(entityName)?.semType;
  if (t === undefined) return false;
  const u = unwrapType(t);
  return u.kind === 'entity' && u.fields.get(field)?.isGhost === true;
}

export function reportLeak(diags: Diagnostic[], area: AreaEnv, span: Span, message: string): void {
  addDiag(diags, 'E320', fileForSpan(area, span), span, message, { area: area.areaName });
}

export function irExprTaint(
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
      return isGhostAreaSymbol('state', area, program, expr.area, expr.field) ? 'ghost_taint' : 'runtime';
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
        const inner = withoutTaint(localTaint, expr.comp.item);
        let t = taintJoin(rec(expr.comp.iter), rec(expr.comp.key, inner));
        t = taintJoin(t, rec(expr.comp.value, inner));
        if (expr.comp.where !== undefined) t = taintJoin(t, rec(expr.comp.where, inner));
        return t;
      }
      let t: GhostTaintLevel = 'runtime';
      for (const e of expr.entries) t = taintJoin(t, taintJoin(rec(e.key), rec(e.value)));
      return t;
    }
    case 'set_comp':
    case 'list_comp': {
      const inner = withoutTaint(localTaint, expr.item);
      let t = taintJoin(rec(expr.iter), rec(expr.expr, inner));
      if (expr.where !== undefined) t = taintJoin(t, rec(expr.where, inner));
      return t;
    }
    case 'closure':
      return taintJoin(rec(expr.roots), rec(expr.step, withoutTaint(localTaint, expr.item)));
    case 'terminal':
      return taintJoin(rec(expr.start), rec(expr.step, withoutTaint(localTaint, expr.item)));
    case 'join_over':
    case 'quantified':
      return taintJoin(rec(expr.iter), rec(expr.body, withoutTaint(localTaint, expr.item)));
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
      for (const arm of expr.arms) {
        const bound = new Set<string>();
        addPatBinders(arm.pattern, bound);
        t = taintJoin(t, rec(arm.expr, withoutTaint(localTaint, ...bound)));
      }
      return t;
    }
    case 'builtin': {
      let t: GhostTaintLevel = 'runtime';
      for (const a of expr.args) t = taintJoin(t, rec(a));
      return t;
    }
    case 'call': {
      let t: GhostTaintLevel =
        expr.target.kind === 'rule' && isGhostAreaSymbol('rule', area, program, expr.target.area, expr.target.name)
          ? 'ghost_taint'
          : 'runtime';
      for (const a of expr.args) t = taintJoin(t, rec(a));
      return t;
    }
    case 'combinator': {
      let t = rec(expr.list);
      if (expr.init !== undefined) t = taintJoin(t, rec(expr.init));
      const inner = withoutTaint(localTaint, expr.itemParam, expr.accParam);
      if (expr.sortKeys !== undefined) {
        for (const sk of expr.sortKeys) t = taintJoin(t, rec(sk.expr, inner));
      } else {
        t = taintJoin(t, rec(expr.body, inner));
      }
      return t;
    }
  }
}

export interface ObservableEffectHit {
  readonly kind: EffectKind;
  readonly span: Span;
  readonly detail: string;
}

function joinEffect(a: ObservableEffectHit | null, b: ObservableEffectHit | null): ObservableEffectHit | null {
  if (a === null) return b;
  if (b === null) return a;
  if (a.kind === 'effect_direct_observable') return a;
  if (b.kind === 'effect_direct_observable') return b;
  return a;
}

function ruleBodyObservableEffect(body: IrRuleBody, area: AreaEnv, program: ProgramEnv, visited: Set<string>): ObservableEffectHit | null {
  if (body.kind === 'expr') return findObservableEffect(body.expr, area, program, visited);
  let hit: ObservableEffectHit | null = null;
  for (const sk of body.skips) hit = joinEffect(hit, findObservableEffect(sk.condition, area, program, visited));
  for (const br of body.branches) {
    if (br.condition !== undefined) hit = joinEffect(hit, findObservableEffect(br.condition, area, program, visited));
    if (br.outcome.kind === 'expr') hit = joinEffect(hit, findObservableEffect(br.outcome.expr, area, program, visited));
  }
  if (body.otherwise?.kind === 'expr') hit = joinEffect(hit, findObservableEffect(body.otherwise.expr, area, program, visited));
  return hit;
}

/**
 * Finds direct (`next_seq`) or transitive (via rule calls) observable effects
 * inside an IR expression before ghost erasure runs.
 */
export function findObservableEffect(
  expr: IrExpr,
  area: AreaEnv,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
): ObservableEffectHit | null {
  const rec = (e: IrExpr): ObservableEffectHit | null => findObservableEffect(e, area, program, visited);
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
    case 'local':
    case 'state_field':
      return null;
    case 'labeled':
      return rec(expr.expr);
    case 'paren':
      return rec(expr.inner);
    case 'field':
    case 'tuple_proj':
      return rec(expr.target);
    case 'unary':
      return rec(expr.operand);
    case 'binary':
      if (expr.op === 'div' || expr.op === 'mod') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: `fallible "${expr.op}" operation` };
      }
      return joinEffect(rec(expr.left), rec(expr.right));
    case 'if':
      return joinEffect(rec(expr.cond), joinEffect(rec(expr.thenExpr), rec(expr.elseExpr)));
    case 'let':
      return joinEffect(rec(expr.value), rec(expr.body));
    case 'record_lit': {
      let hit: ObservableEffectHit | null = null;
      for (const f of expr.fields) hit = joinEffect(hit, rec(f.value));
      return hit;
    }
    case 'record_update': {
      let hit = rec(expr.target);
      for (const f of expr.fields) hit = joinEffect(hit, rec(f.value));
      return hit;
    }
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit': {
      let hit: ObservableEffectHit | null = null;
      for (const el of expr.elements) hit = joinEffect(hit, rec(el));
      return hit;
    }
    case 'map_of': {
      if (expr.comp !== undefined) {
        let hit = joinEffect(rec(expr.comp.iter), rec(expr.comp.key));
        hit = joinEffect(hit, rec(expr.comp.value));
        if (expr.comp.where !== undefined) hit = joinEffect(hit, rec(expr.comp.where));
        return hit;
      }
      let hit: ObservableEffectHit | null = null;
      for (const e of expr.entries) hit = joinEffect(hit, joinEffect(rec(e.key), rec(e.value)));
      return hit;
    }
    case 'set_comp':
    case 'list_comp': {
      let hit = joinEffect(rec(expr.iter), rec(expr.expr));
      if (expr.where !== undefined) hit = joinEffect(hit, rec(expr.where));
      return hit;
    }
    case 'closure':
      return joinEffect(rec(expr.roots), rec(expr.step));
    case 'terminal':
      return joinEffect(rec(expr.start), rec(expr.step));
    case 'join_over':
    case 'quantified':
      return joinEffect(rec(expr.iter), rec(expr.body));
    case 'match': {
      let hit = rec(expr.scrutinee);
      for (const arm of expr.arms) hit = joinEffect(hit, rec(arm.expr));
      return hit;
    }
    case 'builtin': {
      if (expr.name === 'next_seq') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: 'next_seq(...)' };
      }
      if (expr.name === 'div_decimal') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: 'fallible div_decimal(...)' };
      }
      let hit: ObservableEffectHit | null = null;
      for (const a of expr.args) hit = joinEffect(hit, rec(a));
      return hit;
    }
    case 'call': {
      if (expr.target.kind === 'binds_fn') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: `binds_fn call "${expr.target.name}"` };
      }
      if (expr.target.kind === 'builtin' && expr.target.name === 'next_seq') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: 'next_seq(...)' };
      }
      if (expr.target.kind === 'builtin' && expr.target.name === 'div_decimal') {
        return { kind: 'effect_direct_observable', span: expr.span, detail: 'fallible div_decimal(...)' };
      }
      let hit: ObservableEffectHit | null = null;
      for (const a of expr.args) hit = joinEffect(hit, rec(a));
      if (hit !== null) return hit;
      if (expr.target.kind === 'rule') {
        const ownerName = expr.target.area ?? area.areaName;
        const ruleKey = `${ownerName}::${expr.target.name}`;
        if (!visited.has(ruleKey)) {
          const ownerArea = program.areas.get(ownerName);
          if (ownerArea !== undefined) {
            visited.add(ruleKey);
            const irOwner = getOrLowerArea(ownerArea, program);
            const rule = irOwner.rulesByName.get(expr.target.name);
            if (rule !== undefined) {
              const inner = ruleBodyObservableEffect(rule.body, ownerArea, program, visited);
              if (inner !== null) {
                return {
                  kind: 'effect_transitive_observable',
                  span: expr.span,
                  detail: `call to "${expr.target.name}" (transitively invokes ${inner.detail})`,
                };
              }
            }
          }
        }
      }
      return null;
    }
    case 'combinator': {
      let hit = rec(expr.list);
      if (expr.init !== undefined) hit = joinEffect(hit, rec(expr.init));
      if (expr.sortKeys !== undefined) {
        for (const sk of expr.sortKeys) hit = joinEffect(hit, rec(sk.expr));
      } else {
        hit = joinEffect(hit, rec(expr.body));
      }
      return hit;
    }
  }
}

export function checkNoEffectInErasedContext(
  expr: IrExpr,
  ctxKind: ErasedContextKind,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  contextLabel: string,
): GhostEffectVerdict {
  const hit = findObservableEffect(expr, area, program);
  const effectKind: EffectKind = hit !== null ? hit.kind : 'effect_pure';
  const verdict = ghostEffectPolicy(ctxKind, effectKind);
  if (verdict === 'ghost_effect_reject_e320' && hit !== null) {
    reportLeak(diags, area, hit.span, `Erased ${contextLabel} cannot contain observable effect ${hit.detail}.`);
  }
  return verdict;
}

export function isEffectsAllGhost(effects: readonly IrEffect[], area: AreaEnv, program: ProgramEnv): boolean {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        break;
      case 'assign_state':
        if (!isGhostAreaSymbol('state', area, program, area.areaName, eff.field)) return false;
        break;
      case 'assign_entity':
        if (!isGhostEntityField(area, program, area.areaName, eff.entityName, eff.field)) return false;
        break;
      case 'block':
        if (!isEffectsAllGhost(eff.effects, area, program)) return false;
        break;
      case 'if':
        if (!isEffectsAllGhost(eff.thenEffects, area, program)) return false;
        if (eff.elseEffects !== undefined && !isEffectsAllGhost(eff.elseEffects, area, program)) return false;
        break;
      case 'for_each':
      case 'for_each_in':
        if (!isEffectsAllGhost(eff.effects, area, program)) return false;
        break;
      case 'destroy':
      case 'hole':
        return false;
    }
  }
  return true;
}
