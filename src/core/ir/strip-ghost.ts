import { forEachSemType, unwrapType, type SemType } from '../types.ts';
import type { IrAction, IrArea, IrCreateField, IrEffect, IrExpr, IrPat, IrPreEffect, IrProgram, IrQuery, IrRule, IrStateField } from './types.ts';

interface GhostSymbols {
  readonly stateFields: ReadonlyMap<string, ReadonlySet<string>>;
  readonly rules: ReadonlyMap<string, ReadonlySet<string>>;
  readonly entityFields: ReadonlyMap<string, ReadonlySet<string>>;
}

function addPatBinders(pat: IrPat, out: Set<string>): void {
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

function withoutErased(erased: ReadonlySet<string>, ...names: readonly (string | undefined)[]): ReadonlySet<string> {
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

function exprRefsGhost(
  expr: IrExpr,
  areaName: string,
  symbols: GhostSymbols,
  erasedLocals: ReadonlySet<string>,
): boolean {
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

function entityKey(area: string, name: string): string {
  return `${area}::${name}`;
}

function isGhostEntityField(
  entityArea: string,
  entityName: string,
  fieldName: string,
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  return ghostEntityFields.get(entityKey(entityArea, entityName))?.has(fieldName) === true;
}

function collectGhostEntityFieldsFromType(t: SemType, out: Map<string, Set<string>>): void {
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

function collectGhostEntityFieldsFromArea(area: IrArea, out: Map<string, Set<string>>): void {
  for (const sf of area.stateFields) collectGhostEntityFieldsFromType(sf.type, out);
  for (const act of area.actions) {
    for (const p of act.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(act.returnType, out);
    collectGhostEntityFieldsFromType(act.errorType, out);
    for (const pe of act.preEffects) {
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
    collectGhostEntityFieldsFromEffects(act.effects, out);
  }
  for (const q of area.queries) {
    for (const p of q.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(q.returnType, out);
    collectGhostEntityFieldsFromType(q.errorType, out);
  }
  for (const r of area.rules) {
    for (const p of r.params) collectGhostEntityFieldsFromType(p.type, out);
    collectGhostEntityFieldsFromType(r.returnType, out);
  }
}

function stripCreateFields(
  fields: readonly IrCreateField[],
  entityArea: string,
  entityName: string,
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
): IrCreateField[] {
  return fields.filter(f => !isGhostEntityField(entityArea, entityName, f.name, ghostEntityFields));
}

function stripPreEffects(
  preEffects: readonly IrPreEffect[],
  areaName: string,
  symbols: GhostSymbols,
  erasedLocals: Set<string>,
): IrPreEffect[] {
  const out: IrPreEffect[] = [];
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      if (exprRefsGhost(pe.value, areaName, symbols, erasedLocals)) {
        erasedLocals.add(pe.name);
        continue;
      }
      erasedLocals.delete(pe.name);
      out.push(pe);
    } else if (pe.kind === 'create') {
      out.push({ ...pe, fields: stripCreateFields(pe.fields, pe.entityArea, pe.entityName, symbols.entityFields) });
    } else if (pe.kind === 'create_each') {
      const u = unwrapType(pe.entityType);
      const eArea = u.kind === 'entity' ? u.area : areaName;
      out.push({ ...pe, fields: stripCreateFields(pe.fields, eArea, pe.entityName, symbols.entityFields) });
    } else {
      out.push(pe);
    }
  }
  return out;
}

function stripEffects(
  effects: readonly IrEffect[],
  areaName: string,
  ghostStateFields: ReadonlySet<string>,
  symbols: GhostSymbols,
  erasedLocals: ReadonlySet<string>,
): IrEffect[] {
  const out: IrEffect[] = [];
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        continue;
      case 'assign_state':
        if (ghostStateFields.has(eff.field)) continue;
        out.push(eff);
        break;
      case 'assign_entity':
        if (isGhostEntityField(areaName, eff.entityName, eff.field, symbols.entityFields)) continue;
        out.push(eff);
        break;
      case 'block': {
        const nextErased = new Set(erasedLocals);
        const bindings = eff.bindings.filter(b => {
          if (exprRefsGhost(b.value, areaName, symbols, nextErased)) {
            nextErased.add(b.name);
            return false;
          }
          nextErased.delete(b.name);
          return true;
        });
        const inner = stripEffects(eff.effects, areaName, ghostStateFields, symbols, nextErased);
        if (inner.length > 0) out.push({ ...eff, bindings, effects: inner });
        break;
      }
      case 'if': {
        const thenEffects = stripEffects(eff.thenEffects, areaName, ghostStateFields, symbols, erasedLocals);
        const elseEffects =
          eff.elseEffects !== undefined ? stripEffects(eff.elseEffects, areaName, ghostStateFields, symbols, erasedLocals) : undefined;
        if (thenEffects.length > 0 || (elseEffects !== undefined && elseEffects.length > 0)) {
          out.push({
            ...eff,
            thenEffects,
            ...(elseEffects !== undefined ? { elseEffects } : {}),
          });
        }
        break;
      }
      case 'for_each':
      case 'for_each_in': {
        const inner = stripEffects(eff.effects, areaName, ghostStateFields, symbols, withoutErased(erasedLocals, eff.item));
        if (inner.length > 0) out.push({ ...eff, effects: inner });
        break;
      }
      case 'destroy':
      case 'hole':
        out.push(eff);
        break;
    }
  }
  return out;
}

function stripAction(
  action: IrAction,
  areaName: string,
  ghostStateFields: ReadonlySet<string>,
  symbols: GhostSymbols,
): IrAction {
  const erasedLocals = new Set<string>();
  const preEffects = stripPreEffects(action.preEffects, areaName, symbols, erasedLocals);
  const effects = stripEffects(action.effects, areaName, ghostStateFields, symbols, erasedLocals);
  return { ...action, preEffects, effects };
}

function stripQuery(query: IrQuery, areaName: string, symbols: GhostSymbols): IrQuery {
  const erasedLocals = new Set<string>();
  const preEffects = stripPreEffects(query.preEffects, areaName, symbols, erasedLocals);
  return { ...query, preEffects };
}

function collectAreaGhostStateAndRules(
  area: IrArea,
  stateFields: Map<string, Set<string>>,
  rules: Map<string, Set<string>>,
): void {
  const gs = new Set<string>();
  for (const sf of area.stateFields) if (sf.isGhost) gs.add(sf.name);
  if (gs.size > 0) stateFields.set(area.areaName, gs);
  const gr = new Set<string>();
  for (const r of area.rules) if (r.isGhost) gr.add(r.name);
  if (gr.size > 0) rules.set(area.areaName, gr);
}

/**
 * Purely erases all ghost declarations, fields, rules, `ghost { ... }` blocks,
 * ghost assignments, ghost-only `let` pre-effects, and ghost `create` field
 * initializers from a single `IrArea`.
 */
export function stripGhostAreaIr(
  area: IrArea,
  sharedGhostEntityFields?: ReadonlyMap<string, ReadonlySet<string>>,
  sharedSymbols?: GhostSymbols,
): IrArea {
  const symbols: GhostSymbols =
    sharedSymbols ??
    (() => {
      const entityFields = new Map<string, Set<string>>();
      if (sharedGhostEntityFields === undefined) collectGhostEntityFieldsFromArea(area, entityFields);
      const stateMap = new Map<string, Set<string>>();
      const ruleMap = new Map<string, Set<string>>();
      collectAreaGhostStateAndRules(area, stateMap, ruleMap);
      return {
        stateFields: stateMap,
        rules: ruleMap,
        entityFields: sharedGhostEntityFields ?? entityFields,
      };
    })();
  const ghostStateFields = symbols.stateFields.get(area.areaName) ?? new Set<string>();
  const stateFields: IrStateField[] = area.stateFields.filter(sf => !sf.isGhost);
  const rules: IrRule[] = area.rules.filter(r => !r.isGhost);
  const actions: IrAction[] = area.actions.map(a => stripAction(a, area.areaName, ghostStateFields, symbols));
  const queries: IrQuery[] = area.queries.map(q => stripQuery(q, area.areaName, symbols));
  return {
    ...area,
    stateFields,
    rules,
    rulesByName: new Map(rules.map(r => [r.name, r])),
    actions,
    queries,
    queriesByName: new Map(queries.map(q => [q.name, q])),
  };
}

/**
 * Purely erases all ghost fields, rules, `ghost { ... }` blocks, ghost
 * assignments, ghost-only `let` pre-effects, and ghost `create` field
 * initializers from an `IrProgram`.
 * Does NOT mutate the input program or its cached unstripped IR.
 */
export function stripGhostIr(program: IrProgram): IrProgram {
  const entityFields = new Map<string, Set<string>>();
  const stateFields = new Map<string, Set<string>>();
  const rules = new Map<string, Set<string>>();
  for (const area of program.areaOrder) {
    collectGhostEntityFieldsFromArea(area, entityFields);
    collectAreaGhostStateAndRules(area, stateFields, rules);
  }
  const symbols: GhostSymbols = { stateFields, rules, entityFields };
  const areaOrder = program.areaOrder.map(a => stripGhostAreaIr(a, entityFields, symbols));
  return {
    areas: new Map(areaOrder.map(a => [a.areaName, a])),
    areaOrder,
  };
}
