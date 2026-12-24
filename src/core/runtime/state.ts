import type { Span } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv, TypeDeclEntry } from '../env.ts';
import { defaultPlaceholderValue, enumerateFiniteValues } from '../eval/enumerate.ts';
import { evalIrExpr, evalPureExpr } from '../eval/ir-exec.ts';
import { checkValueMatchesType as checkValueMatchesTypeWithEval, type EvalRefinementExprFn } from '../eval/refinement.ts';
import { canonValueEquals, UnresolvedHoleError, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrCreateField } from '../ir/types.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import { collectForeignAtomAreas, solveRuntimeAtomAssumes } from './assumes.ts';
import {
  findDanglingEntityHandle,
  makeStateReaderHooks,
  type RuntimeEntityPool,
  type RuntimeState,
  type TentativeInstance,
} from './types.ts';

export function cloneRuntimeState(
  s: RuntimeState,
  cloneAtomFields = false,
  cloneImported = false,
  memo: Map<RuntimeState, RuntimeState> = new Map(),
): RuntimeState {
  const cached = memo.get(s);
  if (cached !== undefined) return cached;
  const entities = new Map<string, RuntimeEntityPool>();
  for (const [k, pool] of s.entities) {
    const live = new Map<number, Map<string, CanonValue>>();
    for (const [id, fields] of pool.live) live.set(id, new Map(fields));
    entities.set(k, { bound: pool.bound, nextId: pool.nextId, live });
  }
  const atomFields = cloneAtomFields ? new Map([...s.atomFields].map(([k, rows]) => [k, new Map(rows)])) : s.atomFields;
  const nextImp = cloneImported && s.imported !== undefined ? new Map<string, RuntimeState>() : undefined;
  const cloned: RuntimeState = {
    atoms: s.atoms,
    atomFields,
    entities,
    state: new Map(s.state),
    ...(nextImp !== undefined ? { imported: nextImp } : s.imported !== undefined ? { imported: s.imported } : {}),
  };
  memo.set(s, cloned);
  if (nextImp !== undefined && s.imported !== undefined) {
    for (const [k, dep] of s.imported) {
      nextImp.set(k, cloneRuntimeState(dep, cloneAtomFields, true, memo));
    }
  }
  return cloned;
}

const evalRefinementExpr: EvalRefinementExprFn = (expr, ownerArea, program, selfVal, stateReader) =>
  evalPureExpr(expr, new Map(), ownerArea, program, selfVal, 0, { kind: 'bool' }, stateReader);

/** Validates a runtime `CanonValue` against `type` (including dynamic refinements & live entities). */
export function checkValueMatchesType(
  val: CanonValue,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  stateReader?: StateReaderHooks,
  state?: RuntimeState,
): { ok: true } | { ok: false; message: string } {
  return checkValueMatchesTypeWithEval(val, type, area, program, stateReader, state, evalRefinementExpr);
}

/** Initializes the runtime state for `area` by populating atom/entity pools, imported `reads` states, and Core IR initializers. */
export function createRuntimeInitialState(
  area: AreaEnv,
  program: ProgramEnv,
  providedImported?: ReadonlyMap<string, RuntimeState>,
): { readonly state: RuntimeState } | { readonly error: { code: 'E407'; message: string; span: Span; unresolvedHole?: true } } {
  const importedMap = new Map<string, RuntimeState>();
  if (area.transitiveReadsAreas.size > 0) {
    for (const depArea of program.areaOrder) {
      if (!area.transitiveReadsAreas.has(depArea.areaName)) continue;
      const provided = providedImported?.get(depArea.areaName);
      if (provided !== undefined) {
        importedMap.set(depArea.areaName, provided);
        continue;
      }
      const depInit = createRuntimeInitialState(depArea, program, importedMap);
      if ('error' in depInit) return depInit;
      importedMap.set(depArea.areaName, depInit.state);
    }
  }
  const atoms = new Map<string, readonly CanonValue[]>();
  const atomFields = new Map<string, Map<number, ReadonlyMap<string, CanonValue>>>();
  const entities = new Map<string, RuntimeEntityPool>();
  const stateMap = new Map<string, CanonValue>();

  const atomEntries: { readonly entry: TypeDeclEntry; readonly ownerArea: AreaEnv }[] = [];
  const seenAtoms = new Set<string>();
  const addAtomEntry = (entry: TypeDeclEntry, ownerArea: AreaEnv): void => {
    const u = unwrapType(entry.semType);
    if (u.kind !== 'atom' || seenAtoms.has(u.name)) return;
    seenAtoms.add(u.name);
    atomEntries.push({ entry, ownerArea });
  };

  for (const tEntry of area.types.values()) {
    const u = unwrapType(tEntry.semType);
    if (u.kind === 'atom' && tEntry.area === area.areaName) {
      addAtomEntry(tEntry, area);
    } else if (u.kind === 'entity' && tEntry.area === area.areaName) {
      const bound = tEntry.decl.kind === 'EntityDecl' && tEntry.decl.bound !== undefined ? Math.max(1, Number(tEntry.decl.bound.value)) : 3;
      entities.set(u.name, { bound, nextId: 1, live: new Map() });
    }
  }
  for (const tEntry of area.importedTypes.values()) {
    addAtomEntry(tEntry, program.areas.get(tEntry.area) ?? area);
  }
  for (const foreignName of collectForeignAtomAreas(area)) {
    const foreignArea = program.areas.get(foreignName);
    if (foreignArea === undefined) continue;
    for (const tEntry of foreignArea.types.values()) {
      if (tEntry.area === foreignName) addAtomEntry(tEntry, foreignArea);
    }
  }

  // Pass 1: Populate atom handles for all atoms first (supports atom-in-atom fields).
  for (const { entry } of atomEntries) {
    const u = unwrapType(entry.semType);
    if (u.kind !== 'atom') continue;
    const bound = entry.decl.kind === 'AtomDecl' && entry.decl.bound !== undefined ? Math.max(1, Number(entry.decl.bound.value)) : 3;
    const handles: CanonValue[] = [];
    for (let i = 1; i <= bound; i++) {
      handles.push({ kind: 'handle', entityKind: u.name, id: i });
    }
    atoms.set(u.name, handles);
  }

  // Pass 2: Populate atom field defaults across all atoms.
  for (const { entry, ownerArea } of atomEntries) {
    const u = unwrapType(entry.semType);
    if (u.kind !== 'atom') continue;
    const handles = atoms.get(u.name) ?? [];
    const fMap = new Map<number, ReadonlyMap<string, CanonValue>>();
    for (let i = 1; i <= handles.length; i++) {
      const instFields = new Map<string, CanonValue>();
      for (const [fName, fType] of u.fields) {
        const finite = enumerateFiniteValues(fType, ownerArea, program, { allowOpaqueLeaf: false, maxSize: 16 });
        const picked =
          finite !== null && finite.length > 0
            ? finite[(i - 1) % finite.length]!
            : (defaultPlaceholderValue(fType, ownerArea, program, { atoms }) ?? { kind: 'opaque', typeLabel: formatSemType(fType) });
        instFields.set(fName, picked);
      }
      fMap.set(i, instFields);
    }
    atomFields.set(u.name, fMap);
  }

  const irArea = getOrLowerArea(area, program);
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'EntityDecl') continue;
    const entity = area.types.get(decl.name.name)?.semType;
    if (entity?.kind !== 'entity') continue;
    for (const field of decl.fields) {
      if (field.defaultValue === undefined) continue;
      const type = entity.fields.get(field.name.name)?.type;
      if (type === undefined) continue;
      try {
        const value = evalPureExpr(field.defaultValue, new Map(), area, program, undefined, 0, type);
        const valid = checkValueMatchesType(value, type, area, program);
        if (!valid.ok)
          return {
            error: {
              code: 'E407',
              message: `Default of ${decl.name.name}.${field.name.name} violates type/refinement: ${valid.message}`,
              span: field.defaultValue.span,
            },
          };
      } catch (err) {
        return {
          error: {
            code: 'E407',
            message: `Cannot evaluate default of ${decl.name.name}.${field.name.name}: ${err instanceof Error ? err.message : String(err)}`,
            span: field.defaultValue.span,
            ...(err instanceof UnresolvedHoleError ? { unresolvedHole: true } : {}),
          },
        };
      }
    }
  }
  for (const sField of irArea.stateFields) {
    try {
      const val = evalIrExpr(sField.init, new Map(), irArea, area, program, undefined, 0, undefined, sField.type);
      const valid = checkValueMatchesType(val, sField.type, area, program);
      if (!valid.ok) {
        return {
          error: {
            code: 'E407',
            message: `Initial value of state.${sField.name} violates type/refinement: ${valid.message}`,
            span: sField.span,
          },
        };
      }
      stateMap.set(sField.name, val);
    } catch (err) {
      return {
        error: {
          code: 'E407',
          message: `Cannot evaluate initial value of state.${sField.name}: ${err instanceof Error ? err.message : String(err)}`,
          span: sField.span,
          ...(err instanceof UnresolvedHoleError ? { unresolvedHole: true } : {}),
        },
      };
    }
  }

  const runtimeState: RuntimeState = {
    atoms,
    atomFields,
    entities,
    state: stateMap,
    ...(importedMap.size > 0 ? { imported: importedMap } : {}),
  };
  const assumeRes = solveRuntimeAtomAssumes(runtimeState, irArea, area, program);
  if (!assumeRes.ok) {
    return {
      error: { code: 'E407', message: `Cannot satisfy area assume "${assumeRes.assumeName}": ${assumeRes.message}`, span: assumeRes.span },
    };
  }
  return { state: runtimeState };
}

/** Validates all state fields and live entity fields in `state` for dangling handles and refinements. */
export function validatePostState(state: RuntimeState, area: AreaEnv, program: ProgramEnv): { ok: true } | { ok: false; message: string } {
  const hooks = makeStateReaderHooks(state, area);
  for (const [fName, sEntry] of area.stateFields) {
    const val = state.state.get(fName)!;
    const dangling = findDanglingEntityHandle(val, area, state);
    if (dangling !== null)
      return { ok: false, message: `Dangling entity reference ${dangling.entityKind}#${dangling.id} stored in state.${fName}.` };
    const valid = checkValueMatchesType(val, sEntry.type, area, program, hooks, state);
    if (!valid.ok) return { ok: false, message: `state.${fName}: ${valid.message}` };
  }
  for (const [entName, pool] of state.entities) {
    const tEntry = area.types.get(entName);
    if (tEntry === undefined) continue;
    const entSem = unwrapType(tEntry.semType);
    if (entSem.kind !== 'entity') continue;
    for (const [id, fields] of pool.live) {
      for (const [fName, fInfo] of entSem.fields) {
        const val = fields.get(fName);
        if (val === undefined) return { ok: false, message: `Missing field ${entName}#${id}.${fName}.` };
        const dangling = findDanglingEntityHandle(val, area, state);
        if (dangling !== null)
          return {
            ok: false,
            message: `Dangling entity reference ${dangling.entityKind}#${dangling.id} stored in ${entName}#${id}.${fName}.`,
          };
        const valid = checkValueMatchesType(val, fInfo.type, area, program, hooks, state);
        if (!valid.ok) return { ok: false, message: `${entName}#${id}.${fName}: ${valid.message}` };
      }
    }
    const rows = [...pool.live.entries()];
    if (entSem.keyField !== undefined) {
      const kf = entSem.keyField;
      for (let i = 0; i < rows.length; i++) {
        const [idA, fA] = rows[i]!;
        const vA = fA.get(kf)!;
        for (let j = i + 1; j < rows.length; j++) {
          const [idB, fB] = rows[j]!;
          if (canonValueEquals(vA, fB.get(kf)!)) {
            return { ok: false, message: `Duplicate key "${kf}" on entity "${entName}" (${entName}#${idA} and ${entName}#${idB}).` };
          }
        }
      }
    }
    for (const idx of entSem.indexes ?? []) {
      if (idx.kind !== 'unique') continue;
      for (let i = 0; i < rows.length; i++) {
        const [idA, fA] = rows[i]!;
        for (let j = i + 1; j < rows.length; j++) {
          const [idB, fB] = rows[j]!;
          if (idx.fields.every(fn => canonValueEquals(fA.get(fn)!, fB.get(fn)!))) {
            return {
              ok: false,
              message: `Duplicate unique index "${idx.name}" on entity "${entName}" (${entName}#${idA} and ${entName}#${idB}).`,
            };
          }
        }
      }
    }
    for (const ac of entSem.acyclics ?? []) {
      for (const [startId, startFields] of rows) {
        const visited = new Set<number>([startId]);
        let curOpt = startFields.get(ac.field);
        let hops = 0;
        while (curOpt !== undefined && curOpt.kind === 'option' && curOpt.value !== null) {
          const nextHandle = curOpt.value;
          if (nextHandle.kind !== 'handle') break;
          hops += 1;
          if (visited.has(nextHandle.id)) {
            return { ok: false, message: `Cycle detected on acyclic field "${entName}.${ac.field}" starting at ${entName}#${startId}.` };
          }
          if (hops > ac.maxHops) {
            return {
              ok: false,
              message: `Acyclic chain on "${entName}.${ac.field}" starting at ${entName}#${startId} exceeds max_hops (${ac.maxHops}).`,
            };
          }
          visited.add(nextHandle.id);
          curOpt = pool.live.get(nextHandle.id)?.get(ac.field);
        }
      }
    }
  }
  return { ok: true };
}

/** Evaluates a Core IR `create` expression into a tentative entity instance. */
export function evalIrCreateExpr(
  entityName: string,
  createFields: readonly IrCreateField[],
  span: Span,
  nextIdOffset: Map<string, number>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  hooks: StateReaderHooks,
  entityArea?: string,
): { instance: TentativeInstance } | { error: string } {
  const pool = state.entities.get(entityName);
  const tEntry =
    (entityArea !== undefined ? program.areas.get(entityArea)?.types.get(entityName) : undefined) ??
    area.types.get(entityName) ??
    area.importedTypes.get(entityName);
  const entSem = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
  if (pool === undefined || entSem === undefined || entSem.kind !== 'entity') {
    return { error: `Unknown entity "${entityName}" in create.` };
  }
  const offset = nextIdOffset.get(entityName) ?? 0;
  const id = pool.nextId + offset;
  nextIdOffset.set(entityName, offset + 1);
  const fields = new Map<string, CanonValue>();
  for (const init of createFields) {
    fields.set(init.name, evalIrExpr(init.value, env, irArea, area, program, undefined, 0, hooks, init.fieldType));
  }
  return { instance: { entityKind: entityName, id, fields, span } };
}
