import { forEachSemType, unwrapType, type SemType } from '../types.ts';
import type { IrArea, IrEffect, IrExpr, IrPat, IrPreEffect, IrProgram, IrRuleBody } from './types.ts';
import { visitIrExpr } from './visit.ts';

export interface GhostSymbols {
  readonly stateFields: ReadonlyMap<string, ReadonlySet<string>>;
  readonly rules: ReadonlyMap<string, ReadonlySet<string>>;
  readonly entityFields: ReadonlyMap<string, ReadonlySet<string>>;
}

export function addPatBinders(pat: IrPat, out: Set<string>): void {
  switch (pat.kind) {
    case 'binder':
      out.add(pat.name);
      return;
    case 'some':
    case 'ok':
    case 'err':
    case 'paren':
      addPatBinders(pat.inner, out);
      return;
    case 'record':
      for (const fp of pat.fieldPats) addPatBinders(fp.pattern, out);
      return;
    case 'tuple':
      for (const el of pat.elements) addPatBinders(el, out);
      return;
    case 'variant':
      for (const a of pat.args) addPatBinders(a, out);
      return;
    case 'any_of':
      for (const item of pat.items) addPatBinders(item, out);
      return;
    case 'wildcard':
    case 'bool':
    case 'none':
    case 'in_subset':
    case 'set':
      return;
  }
}

export function withoutErased(erased: ReadonlySet<string>, ...names: readonly (string | undefined)[]): ReadonlySet<string> {
  if (erased.size === 0) return erased;
  let next: Set<string> | undefined;
  for (const n of names) {
    if (n !== undefined && erased.has(n)) {
      if (next === undefined) next = new Set(erased);
      next.delete(n);
    }
  }
  return next ?? erased;
}

function ruleBodyObservableEffect(
  body: IrRuleBody,
  ownerArea: IrArea,
  program: IrProgram | undefined,
  visited: Set<string>,
): IrExpr | null {
  if (body.kind === 'expr') return findObservableEffectNode(body.expr, ownerArea, program, visited);
  for (const sk of body.skips) {
    const hit = findObservableEffectNode(sk.condition, ownerArea, program, visited);
    if (hit !== null) return hit;
  }
  for (const br of body.branches) {
    if (br.condition !== undefined) {
      const hit = findObservableEffectNode(br.condition, ownerArea, program, visited);
      if (hit !== null) return hit;
    }
    if (br.outcome.kind === 'expr') {
      const hit = findObservableEffectNode(br.outcome.expr, ownerArea, program, visited);
      if (hit !== null) return hit;
    }
  }
  if (body.otherwise?.kind === 'expr') {
    return findObservableEffectNode(body.otherwise.expr, ownerArea, program, visited);
  }
  return null;
}

export function findObservableEffectNode(
  expr: IrExpr,
  currentArea: IrArea,
  program: IrProgram | undefined,
  visited: Set<string> = new Set(),
): IrExpr | null {
  let found: IrExpr | null = null;
  visitIrExpr(expr, node => {
    if (found !== null) return false;
    if (node.kind === 'builtin' && (node.name === 'next_seq' || node.name === 'div_decimal')) {
      found = node;
      return false;
    }
    if (node.kind === 'binary' && (node.op === 'div' || node.op === 'mod')) {
      found = node;
      return false;
    }
    if (node.kind === 'call' && node.target.kind === 'binds_fn') {
      found = node;
      return false;
    }
    if (node.kind === 'call' && node.target.kind === 'builtin' && (node.target.name === 'next_seq' || node.target.name === 'div_decimal')) {
      found = node;
      return false;
    }
    if (node.kind === 'call' && node.target.kind === 'rule') {
      const ownerName = node.target.area ?? currentArea.areaName;
      const key = `${ownerName}::${node.target.name}`;
      if (visited.has(key)) return;
      const ownerArea = ownerName === currentArea.areaName ? currentArea : program?.areas.get(ownerName);
      const rule = ownerArea?.rulesByName.get(node.target.name);
      if (ownerArea !== undefined && rule !== undefined) {
        visited.add(key);
        if (ruleBodyObservableEffect(rule.body, ownerArea, program, visited) !== null) {
          found = node;
          return false;
        }
      }
    }
  });
  return found;
}

export function findEffectInEffects(effects: readonly IrEffect[], currentArea: IrArea, program: IrProgram | undefined): IrExpr | null {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block': {
        const hit = findEffectInEffects(eff.effects, currentArea, program);
        if (hit !== null) return hit;
        break;
      }
      case 'assign_state':
      case 'assign_entity': {
        const hit = findObservableEffectNode(eff.value, currentArea, program);
        if (hit !== null) return hit;
        break;
      }
      case 'block': {
        for (const b of eff.bindings) {
          const hit = findObservableEffectNode(b.value, currentArea, program);
          if (hit !== null) return hit;
        }
        const hit = findEffectInEffects(eff.effects, currentArea, program);
        if (hit !== null) return hit;
        break;
      }
      case 'if': {
        const condHit = findObservableEffectNode(eff.condition, currentArea, program);
        if (condHit !== null) return condHit;
        const thenHit = findEffectInEffects(eff.thenEffects, currentArea, program);
        if (thenHit !== null) return thenHit;
        if (eff.elseEffects !== undefined) {
          const elseHit = findEffectInEffects(eff.elseEffects, currentArea, program);
          if (elseHit !== null) return elseHit;
        }
        break;
      }
      case 'for_each': {
        if (eff.where !== undefined) {
          const wHit = findObservableEffectNode(eff.where, currentArea, program);
          if (wHit !== null) return wHit;
        }
        const hit = findEffectInEffects(eff.effects, currentArea, program);
        if (hit !== null) return hit;
        break;
      }
      case 'for_each_in': {
        const iHit = findObservableEffectNode(eff.iter, currentArea, program);
        if (iHit !== null) return iHit;
        const hit = findEffectInEffects(eff.effects, currentArea, program);
        if (hit !== null) return hit;
        break;
      }
      case 'destroy':
      case 'hole':
        break;
    }
  }
  return null;
}

export function entityKey(area: string, name: string): string {
  return `${area}::${name}`;
}

export function isGhostEntityField(
  entityArea: string,
  entityName: string,
  fieldName: string,
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return ghostEntityFields.get(entityKey(entityArea, entityName))?.has(fieldName) === true;
}

export function exprRefsGhost(expr: IrExpr, areaName: string, symbols: GhostSymbols, erasedLocals: ReadonlySet<string>): boolean {
  const rec = (e: IrExpr, er: ReadonlySet<string> = erasedLocals): boolean => exprRefsGhost(e, areaName, symbols, er);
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
      return false;
    case 'local':
      return erasedLocals.has(expr.name);
    case 'state_field': {
      const owner = expr.area ?? areaName;
      return symbols.stateFields.get(owner)?.has(expr.field) === true;
    }
    case 'labeled':
      return rec(expr.expr);
    case 'paren':
      return rec(expr.inner);
    case 'field': {
      if (
        expr.targetKind === 'entity' &&
        expr.targetName !== undefined &&
        isGhostEntityField(expr.targetArea ?? areaName, expr.targetName, expr.field, symbols.entityFields)
      ) {
        return true;
      }
      return rec(expr.target);
    }
    case 'tuple_proj':
      return rec(expr.target);
    case 'record_lit':
      return expr.fields.some(f => rec(f.value));
    case 'record_update':
      return rec(expr.target) || expr.fields.some(f => rec(f.value));
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      return expr.elements.some(el => rec(el));
    case 'map_of': {
      if (expr.comp !== undefined) {
        const inner = withoutErased(erasedLocals, expr.comp.item);
        return (
          rec(expr.comp.iter) ||
          rec(expr.comp.key, inner) ||
          rec(expr.comp.value, inner) ||
          (expr.comp.where !== undefined && rec(expr.comp.where, inner))
        );
      }
      return expr.entries.some(e => rec(e.key) || rec(e.value));
    }
    case 'set_comp':
    case 'list_comp': {
      const inner = withoutErased(erasedLocals, expr.item);
      return rec(expr.iter) || rec(expr.expr, inner) || (expr.where !== undefined && rec(expr.where, inner));
    }
    case 'closure':
      return rec(expr.roots) || rec(expr.step, withoutErased(erasedLocals, expr.item));
    case 'terminal':
      return rec(expr.start) || rec(expr.step, withoutErased(erasedLocals, expr.item));
    case 'join_over':
      return rec(expr.iter) || rec(expr.body, withoutErased(erasedLocals, expr.item));
    case 'quantified': {
      const inner = withoutErased(erasedLocals, expr.item);
      return rec(expr.iter) || rec(expr.body, inner);
    }
    case 'unary':
      return rec(expr.operand);
    case 'binary':
      return rec(expr.left) || rec(expr.right);
    case 'if':
      return rec(expr.cond) || rec(expr.thenExpr) || rec(expr.elseExpr);
    case 'let':
      return rec(expr.value) || rec(expr.body, withoutErased(erasedLocals, expr.name));
    case 'match': {
      if (rec(expr.scrutinee)) return true;
      for (const arm of expr.arms) {
        const bound = new Set<string>();
        addPatBinders(arm.pattern, bound);
        if (rec(arm.expr, withoutErased(erasedLocals, ...bound))) return true;
      }
      return false;
    }
    case 'builtin':
      return expr.args.some(a => rec(a));
    case 'call': {
      if (expr.target.kind === 'rule') {
        const owner = expr.target.area ?? areaName;
        if (symbols.rules.get(owner)?.has(expr.target.name) === true) return true;
      }
      return expr.args.some(a => rec(a));
    }
    case 'combinator': {
      if (rec(expr.list)) return true;
      if (expr.init !== undefined && rec(expr.init)) return true;
      const inner = withoutErased(erasedLocals, expr.itemParam, expr.accParam);
      if (expr.sortKeys !== undefined) return expr.sortKeys.some(sk => rec(sk.expr, inner));
      return rec(expr.body, inner);
    }
  }
}

export function collectGhostEntityFieldsFromType(t: SemType, out: Map<string, Set<string>>): void {
  forEachSemType(
    t,
    node => {
      const u = unwrapType(node);
      if (u.kind !== 'entity') return;
      const key = entityKey(u.area, u.name);
      for (const [fn, fd] of u.fields) {
        if (!fd.isGhost) continue;
        let set = out.get(key);
        if (set === undefined) {
          set = new Set();
          out.set(key, set);
        }
        set.add(fn);
      }
    },
    { enterNamedRecord: true, enterUnion: true, enterEntity: true },
  );
}

function collectGhostEntityFieldsFromEffects(effects: readonly IrEffect[], out: Map<string, Set<string>>): void {
  for (const eff of effects) {
    if (eff.kind === 'for_each') {
      collectGhostEntityFieldsFromType(eff.entityType, out);
      collectGhostEntityFieldsFromEffects(eff.effects, out);
    } else if (eff.kind === 'for_each_in') {
      collectGhostEntityFieldsFromType(eff.itemType, out);
      collectGhostEntityFieldsFromEffects(eff.effects, out);
    } else if (eff.kind === 'if') {
      collectGhostEntityFieldsFromEffects(eff.thenEffects, out);
      if (eff.elseEffects !== undefined) collectGhostEntityFieldsFromEffects(eff.elseEffects, out);
    } else if (eff.kind === 'block') {
      for (const b of eff.bindings) collectGhostEntityFieldsFromType(b.type, out);
      collectGhostEntityFieldsFromEffects(eff.effects, out);
    } else if (eff.kind === 'ghost_block') {
      collectGhostEntityFieldsFromEffects(eff.effects, out);
    } else if (eff.kind === 'assign_state' || eff.kind === 'assign_entity') {
      collectGhostEntityFieldsFromType(eff.fieldType, out);
    }
  }
}

function collectGhostEntityFieldsFromPreEffects(preEffects: readonly IrPreEffect[], out: Map<string, Set<string>>): void {
  for (const pe of preEffects) {
    if (pe.kind === 'create' || pe.kind === 'create_each') {
      collectGhostEntityFieldsFromType(pe.entityType, out);
      if (pe.kind === 'create_each') collectGhostEntityFieldsFromType(pe.itemType, out);
      for (const f of pe.fields) collectGhostEntityFieldsFromType(f.fieldType, out);
    } else if (pe.kind === 'let_expr') {
      collectGhostEntityFieldsFromType(pe.type, out);
    } else if (pe.kind === 'choose') {
      collectGhostEntityFieldsFromType(pe.itemType, out);
      if (pe.domain.kind === 'type') collectGhostEntityFieldsFromType(pe.domain.domainType, out);
    }
  }
}

export function collectGhostEntityFieldsFromArea(area: IrArea, out: Map<string, Set<string>>): void {
  for (const sf of area.stateFields) collectGhostEntityFieldsFromType(sf.type, out);
  for (const act of area.actions) {
    for (const p of act.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(act.returnType, out);
    collectGhostEntityFieldsFromType(act.errorType, out);
    collectGhostEntityFieldsFromPreEffects(act.preEffects, out);
    collectGhostEntityFieldsFromEffects(act.effects, out);
  }
  for (const q of area.queries) {
    for (const p of q.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(q.returnType, out);
    collectGhostEntityFieldsFromType(q.errorType, out);
    collectGhostEntityFieldsFromPreEffects(q.preEffects, out);
  }
  for (const r of area.rules) {
    for (const p of r.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(r.returnType, out);
  }
}

export function collectAreaGhostStateAndRules(area: IrArea, stateFields: Map<string, Set<string>>, rules: Map<string, Set<string>>): void {
  const gs = new Set<string>();
  for (const sf of area.stateFields) if (sf.isGhost) gs.add(sf.name);
  if (gs.size > 0) stateFields.set(area.areaName, gs);
  const gr = new Set<string>();
  for (const r of area.rules) if (r.isGhost) gr.add(r.name);
  if (gr.size > 0) rules.set(area.areaName, gr);
}

export function collectProgramGhostSymbols(program: IrProgram): GhostSymbols {
  const entityFields = new Map<string, Set<string>>();
  const stateFields = new Map<string, Set<string>>();
  const rules = new Map<string, Set<string>>();
  for (const area of program.areaOrder) {
    collectGhostEntityFieldsFromArea(area, entityFields);
    collectAreaGhostStateAndRules(area, stateFields, rules);
  }
  return { stateFields, rules, entityFields };
}
