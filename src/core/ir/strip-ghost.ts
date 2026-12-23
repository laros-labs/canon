import { forEachSemType, unwrapType, type SemType } from '../types.ts';
import type { IrAction, IrArea, IrCreateField, IrEffect, IrPreEffect, IrProgram, IrRule, IrStateField } from './types.ts';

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

function stripPreEffect(
  pe: IrPreEffect,
  areaName: string,
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
): IrPreEffect {
  if (pe.kind === 'create') {
    return { ...pe, fields: stripCreateFields(pe.fields, pe.entityArea, pe.entityName, ghostEntityFields) };
  }
  if (pe.kind === 'create_each') {
    const u = unwrapType(pe.entityType);
    const eArea = u.kind === 'entity' ? u.area : areaName;
    return { ...pe, fields: stripCreateFields(pe.fields, eArea, pe.entityName, ghostEntityFields) };
  }
  return pe;
}

function stripEffects(
  effects: readonly IrEffect[],
  areaName: string,
  ghostStateFields: ReadonlySet<string>,
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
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
        if (isGhostEntityField(areaName, eff.entityName, eff.field, ghostEntityFields)) continue;
        out.push(eff);
        break;
      case 'block': {
        const inner = stripEffects(eff.effects, areaName, ghostStateFields, ghostEntityFields);
        if (inner.length > 0) out.push({ ...eff, effects: inner });
        break;
      }
      case 'if': {
        const thenEffects = stripEffects(eff.thenEffects, areaName, ghostStateFields, ghostEntityFields);
        const elseEffects =
          eff.elseEffects !== undefined ? stripEffects(eff.elseEffects, areaName, ghostStateFields, ghostEntityFields) : undefined;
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
        const inner = stripEffects(eff.effects, areaName, ghostStateFields, ghostEntityFields);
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
  ghostEntityFields: ReadonlyMap<string, ReadonlySet<string>>,
): IrAction {
  return {
    ...action,
    preEffects: action.preEffects.map(pe => stripPreEffect(pe, areaName, ghostEntityFields)),
    effects: stripEffects(action.effects, areaName, ghostStateFields, ghostEntityFields),
  };
}

/**
 * Purely erases all ghost declarations, fields, rules, `ghost { ... }` blocks,
 * ghost assignments, and ghost `create` field initializers from a single `IrArea`.
 */
export function stripGhostAreaIr(
  area: IrArea,
  sharedGhostEntityFields?: ReadonlyMap<string, ReadonlySet<string>>,
): IrArea {
  const ghostEntityFields =
    sharedGhostEntityFields ??
    (() => {
      const m = new Map<string, Set<string>>();
      collectGhostEntityFieldsFromArea(area, m);
      return m;
    })();
  const ghostStateFields = new Set<string>();
  const stateFields: IrStateField[] = [];
  for (const sf of area.stateFields) {
    if (sf.isGhost) ghostStateFields.add(sf.name);
    else stateFields.push(sf);
  }
  const rules: IrRule[] = area.rules.filter(r => !r.isGhost);
  const actions: IrAction[] = area.actions.map(a => stripAction(a, area.areaName, ghostStateFields, ghostEntityFields));
  return {
    ...area,
    stateFields,
    rules,
    rulesByName: new Map(rules.map(r => [r.name, r])),
    actions,
  };
}

/**
 * Purely erases all ghost fields, rules, `ghost { ... }` blocks, ghost
 * assignments, and ghost `create` field initializers from an `IrProgram`.
 * Does NOT mutate the input program or its cached unstripped IR.
 */
export function stripGhostIr(program: IrProgram): IrProgram {
  const ghostEntityFields = new Map<string, Set<string>>();
  for (const area of program.areaOrder) {
    collectGhostEntityFieldsFromArea(area, ghostEntityFields);
  }
  const areaOrder = program.areaOrder.map(a => stripGhostAreaIr(a, ghostEntityFields));
  return {
    areas: new Map(areaOrder.map(a => [a.areaName, a])),
    areaOrder,
  };
}
