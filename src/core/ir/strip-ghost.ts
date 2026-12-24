import { ghostBranchErasurePolicy } from '../canon_core.rules.canon.ts';
import { unwrapType } from '../types.ts';
import {
  collectAreaGhostStateAndRules,
  collectGhostEntityFieldsFromArea,
  exprRefsGhost,
  findEffectInEffects,
  findObservableEffectNode,
  isGhostEntityField,
  withoutErased,
  type GhostSymbols,
} from './strip-ghost-symbols.ts';
import type { IrAction, IrArea, IrCreateField, IrEffect, IrPreEffect, IrProgram, IrQuery, IrRule, IrStateField } from './types.ts';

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
  area: IrArea,
  program: IrProgram | undefined,
  symbols: GhostSymbols,
  erasedLocals: Set<string>,
): IrPreEffect[] {
  const areaName = area.areaName;
  const out: IrPreEffect[] = [];
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      if (exprRefsGhost(pe.value, areaName, symbols, erasedLocals)) {
        const action = ghostBranchErasurePolicy(true, findObservableEffectNode(pe.value, area, program) !== null);
        if (action === 'branch_reject_effectful') {
          throw new Error(`E320: Cannot erase ghost-only binding "${pe.name}" in "${areaName}" with observable effect.`);
        }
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
  area: IrArea,
  program: IrProgram | undefined,
  ghostStateFields: ReadonlySet<string>,
  symbols: GhostSymbols,
  erasedLocals: ReadonlySet<string>,
): IrEffect[] {
  const areaName = area.areaName;
  const out: IrEffect[] = [];
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        if (ghostBranchErasurePolicy(true, findEffectInEffects(eff.effects, area, program) !== null) === 'branch_reject_effectful') {
          throw new Error(`E320: Cannot erase ghost block in "${areaName}" with observable effect.`);
        }
        continue;
      case 'assign_state':
        if (ghostStateFields.has(eff.field)) {
          if (ghostBranchErasurePolicy(true, findObservableEffectNode(eff.value, area, program) !== null) === 'branch_reject_effectful') {
            throw new Error(`E320: Cannot erase ghost assignment to "state.${eff.field}" in "${areaName}" with observable effect.`);
          }
          continue;
        }
        out.push(eff);
        break;
      case 'assign_entity':
        if (isGhostEntityField(areaName, eff.entityName, eff.field, symbols.entityFields)) {
          if (ghostBranchErasurePolicy(true, findObservableEffectNode(eff.value, area, program) !== null) === 'branch_reject_effectful') {
            throw new Error(`E320: Cannot erase ghost assignment to "${eff.entityName}.${eff.field}" in "${areaName}" with observable effect.`);
          }
          continue;
        }
        out.push(eff);
        break;
      case 'block': {
        const nextErased = new Set(erasedLocals);
        const bindings = eff.bindings.filter(b => {
          if (exprRefsGhost(b.value, areaName, symbols, nextErased)) {
            if (ghostBranchErasurePolicy(true, findObservableEffectNode(b.value, area, program) !== null) === 'branch_reject_effectful') {
              throw new Error(`E320: Cannot erase ghost binding "${b.name}" in "${areaName}" with observable effect.`);
            }
            nextErased.add(b.name);
            return false;
          }
          nextErased.delete(b.name);
          return true;
        });
        const inner = stripEffects(eff.effects, area, program, ghostStateFields, symbols, nextErased);
        if (inner.length > 0) out.push({ ...eff, bindings, effects: inner });
        break;
      }
      case 'if': {
        const thenEffects = stripEffects(eff.thenEffects, area, program, ghostStateFields, symbols, erasedLocals);
        const elseEffects =
          eff.elseEffects !== undefined ? stripEffects(eff.elseEffects, area, program, ghostStateFields, symbols, erasedLocals) : undefined;
        const allGhost = thenEffects.length === 0 && (elseEffects === undefined || elseEffects.length === 0);
        const action = ghostBranchErasurePolicy(allGhost, findObservableEffectNode(eff.condition, area, program) !== null);
        if (action === 'branch_reject_effectful') {
          throw new Error(`E320: Cannot erase ghost-only branch in "${areaName}" whose condition has an observable effect.`);
        }
        if (action === 'branch_keep') {
          out.push({
            ...eff,
            thenEffects,
            ...(elseEffects !== undefined ? { elseEffects } : {}),
          });
        }
        break;
      }
      case 'for_each': {
        const inner = stripEffects(eff.effects, area, program, ghostStateFields, symbols, withoutErased(erasedLocals, eff.item));
        const hasEff = eff.where !== undefined && findObservableEffectNode(eff.where, area, program) !== null;
        const action = ghostBranchErasurePolicy(inner.length === 0, hasEff);
        if (action === 'branch_reject_effectful') {
          throw new Error(`E320: Cannot erase ghost-only loop in "${areaName}" whose filter has an observable effect.`);
        }
        if (action === 'branch_keep') out.push({ ...eff, effects: inner });
        break;
      }
      case 'for_each_in': {
        const inner = stripEffects(eff.effects, area, program, ghostStateFields, symbols, withoutErased(erasedLocals, eff.item));
        const action = ghostBranchErasurePolicy(inner.length === 0, findObservableEffectNode(eff.iter, area, program) !== null);
        if (action === 'branch_reject_effectful') {
          throw new Error(`E320: Cannot erase ghost-only loop in "${areaName}" whose iterator has an observable effect.`);
        }
        if (action === 'branch_keep') out.push({ ...eff, effects: inner });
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
  area: IrArea,
  program: IrProgram | undefined,
  ghostStateFields: ReadonlySet<string>,
  symbols: GhostSymbols,
): IrAction {
  const erasedLocals = new Set<string>();
  const preEffects = stripPreEffects(action.preEffects, area, program, symbols, erasedLocals);
  const effects = stripEffects(action.effects, area, program, ghostStateFields, symbols, erasedLocals);
  return { ...action, preEffects, effects };
}

function stripQuery(query: IrQuery, area: IrArea, program: IrProgram | undefined, symbols: GhostSymbols): IrQuery {
  const erasedLocals = new Set<string>();
  const preEffects = stripPreEffects(query.preEffects, area, program, symbols, erasedLocals);
  return { ...query, preEffects };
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
  program?: IrProgram,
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
  const actions: IrAction[] = area.actions.map(a => stripAction(a, area, program, ghostStateFields, symbols));
  const queries: IrQuery[] = area.queries.map(q => stripQuery(q, area, program, symbols));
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
  const areaOrder = program.areaOrder.map(a => stripGhostAreaIr(a, entityFields, symbols, program));
  return {
    areas: new Map(areaOrder.map(a => [a.areaName, a])),
    areaOrder,
  };
}
