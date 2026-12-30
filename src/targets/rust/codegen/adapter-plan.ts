/**
 * Area planning helpers for 100% `std`-only Rust Edition 2024 `SpecAdapter` codegen.
 * Extracts ghost presence (`hasGhostEntity`, `hasGhostState`), actions, queries,
 * and F10 type-directed value remap descriptors (`plain_string` vs `entity_ref` vs containers).
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import type { IrAction, IrArea, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsAdapterRequiresGhostWitness } from '../canon_rust.rules.canon.ts';
import { rsModName, toPascal } from './store-context.ts';

export interface RsAdapterCodegenOptions {
  readonly out_dir?: string;
  readonly exports?: 'auto' | 'pub_only';
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
}

export interface AdapterEntityPlan {
  readonly name: string;
  readonly ghostFields: readonly string[];
  readonly physicalFields: readonly string[];
}

export interface AdapterFieldRemapDesc {
  readonly fieldName: string;
  readonly shapeExpr: string;
}

export interface AdapterAreaPlan {
  readonly area: AreaEnv;
  readonly areaName: string;
  readonly modName: string;
  readonly pascal: string;
  readonly entities: readonly AdapterEntityPlan[];
  readonly ghostStateFields: readonly string[];
  readonly physicalStateFields: readonly string[];
  readonly hasGhostEntity: boolean;
  readonly hasGhostState: boolean;
  readonly hasAnyGhost: boolean;
  readonly actions: readonly IrAction[];
  readonly queries: readonly IrQuery[];
  readonly fallibleActions: readonly string[];
  readonly fallibleQueries: readonly string[];
  readonly handleKinds: readonly string[];
  readonly entityRemapShapes: readonly { readonly entity: string; readonly fields: readonly AdapterFieldRemapDesc[] }[];
  readonly stateRemapShapes: readonly AdapterFieldRemapDesc[];
}

/**
 * Compiles a Canon `SemType` into a Rust `RemapShape` expression so F10 remapping
 * preserves plain `String`s verbatim even when their spelling matches a mapped DB ID,
 * translates entity references by kind, and recurses through `Option`/`Result`/containers.
 */
export function semTypeToRemapShape(t: SemType, depth = 0): string {
  if (depth > 16) return 'RemapShape::Plain';
  const u = unwrapType(t);
  switch (u.kind) {
    case 'entity':
      return `RemapShape::EntityRef(${JSON.stringify(u.name)})`;
    case 'option':
      return `RemapShape::Option(Box::new(${semTypeToRemapShape(u.elem, depth + 1)}))`;
    case 'result':
      return `RemapShape::Result { ok: Box::new(${semTypeToRemapShape(u.ok, depth + 1)}), err: Box::new(${semTypeToRemapShape(u.err, depth + 1)}) }`;
    case 'list':
    case 'set':
      return `RemapShape::List(Box::new(${semTypeToRemapShape(u.elem, depth + 1)}))`;
    case 'map':
      return `RemapShape::Map(Box::new(${semTypeToRemapShape(u.value, depth + 1)}))`;
    case 'tuple':
      return `RemapShape::Tuple(vec![${u.elems.map(el => semTypeToRemapShape(el, depth + 1)).join(', ')}])`;
    case 'record': {
      const entries = [...u.fields.entries()].map(
        ([k, v]) => `(${JSON.stringify(k)}, ${semTypeToRemapShape(v, depth + 1)})`,
      );
      return `RemapShape::Record(vec![${entries.join(', ')}])`;
    }
    case 'refined_alias':
      return semTypeToRemapShape(u.base, depth + 1);
    default:
      return 'RemapShape::Plain';
  }
}

export function collectAdapterAreaPlan(
  area: AreaEnv,
  irArea: IrArea,
  _program: ProgramEnv,
  pubOnly: boolean,
): AdapterAreaPlan {
  const pubNames = new Set<string>();
  if (pubOnly) {
    for (const entry of area.callables.values()) {
      if ((entry.kind === 'action' || entry.kind === 'query') && entry.decl.isPub === true) {
        pubNames.add(entry.name);
      }
    }
  }
  const actions = pubOnly ? irArea.actions.filter(a => pubNames.has(a.name)) : irArea.actions;
  const queries = pubOnly ? irArea.queries.filter(q => pubNames.has(q.name)) : irArea.queries;
  const fallibleActions = actions.filter(a => a.errorType.kind !== 'never').map(a => a.name);
  const fallibleQueries = queries.filter(q => q.errorType.kind !== 'never').map(q => q.name);

  const entities: AdapterEntityPlan[] = [];
  const entityRemapShapes: { entity: string; fields: AdapterFieldRemapDesc[] }[] = [];
  const handleKinds: string[] = [];

  for (const entry of area.types.values()) {
    if (entry.semType.kind !== 'entity') continue;
    const ent = entry.semType;
    handleKinds.push(ent.name);
    const ghostFields: string[] = [];
    const physicalFields: string[] = [];
    const remapFields: AdapterFieldRemapDesc[] = [];
    for (const [fname, f] of ent.fields) {
      if (f.isGhost === true) ghostFields.push(fname);
      else physicalFields.push(fname);
      remapFields.push({ fieldName: fname, shapeExpr: semTypeToRemapShape(f.type) });
    }
    entities.push({ name: ent.name, ghostFields, physicalFields });
    entityRemapShapes.push({ entity: ent.name, fields: remapFields });
  }

  const ghostStateFields: string[] = [];
  const physicalStateFields: string[] = [];
  const stateRemapShapes: AdapterFieldRemapDesc[] = [];
  for (const sf of irArea.stateFields) {
    if (sf.isGhost === true) ghostStateFields.push(sf.name);
    else physicalStateFields.push(sf.name);
    stateRemapShapes.push({ fieldName: sf.name, shapeExpr: semTypeToRemapShape(sf.type) });
  }

  const hasGhostEntity =
    entities.some(e => e.ghostFields.length > 0) ||
    [...area.types.values()].some(
      entry => entry.semType.kind === 'entity' && (entry.semType as unknown as { isGhost?: boolean }).isGhost === true,
    );
  const hasGhostState = ghostStateFields.length > 0;
  const hasAnyGhost = rsAdapterRequiresGhostWitness(hasGhostEntity, hasGhostState);

  return {
    area,
    areaName: area.areaName,
    modName: rsModName(area.areaName),
    pascal: toPascal(area.areaName),
    entities,
    ghostStateFields,
    physicalStateFields,
    hasGhostEntity,
    hasGhostState,
    hasAnyGhost,
    actions,
    queries,
    fallibleActions,
    fallibleQueries,
    handleKinds,
    entityRemapShapes,
    stateRemapShapes,
  };
}
