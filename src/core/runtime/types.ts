import type { Span } from '../diagnostics.ts';
import type { AreaEnv } from '../env.ts';
import { EvalAbortError, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { unwrapType } from '../types.ts';

export type RuntimeEntityPool = { readonly bound: number; nextId: number; readonly live: Map<number, Map<string, CanonValue>> };

export type RuntimeState = {
  readonly atoms: Map<string, readonly CanonValue[]>;
  readonly atomFields: Map<string, Map<number, ReadonlyMap<string, CanonValue>>>;
  readonly entities: Map<string, RuntimeEntityPool>;
  readonly state: Map<string, CanonValue>;
  readonly imported?: ReadonlyMap<string, RuntimeState>;
};

export type TentativeInstance = {
  readonly entityKind: string;
  readonly id: number;
  readonly fields: Map<string, CanonValue>;
  readonly span: Span;
};

export type RuntimeStepResult =
  | { readonly status: 'disabled'; readonly reason: 'requires' | 'bound'; readonly detail: string }
  | {
      readonly status: 'refused';
      readonly error: CanonValue;
      readonly nextState: RuntimeState;
      readonly createdQueue: readonly CanonValue[];
    }
  | { readonly status: 'ok'; readonly value: CanonValue; readonly nextState: RuntimeState; readonly createdQueue: readonly CanonValue[] }
  | {
      readonly status: 'error';
      readonly code: 'E407' | 'duplicate_write' | 'eval_error' | 'external_fn' | 'unresolved_hole';
      readonly message: string;
    };

/** Searches `val` recursively for any handle pointing to a destroyed/non-live entity. */
export function findDanglingEntityHandle(
  val: CanonValue,
  area: AreaEnv,
  state: RuntimeState,
): { readonly entityKind: string; readonly id: number } | null {
  switch (val.kind) {
    case 'handle': {
      const tEntry = area.types.get(val.entityKind) ?? area.importedTypes.get(val.entityKind);
      if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'entity') {
        const ownerState = tEntry.area === area.areaName ? state : state.imported?.get(tEntry.area);
        if (ownerState !== undefined && !(ownerState.entities.get(val.entityKind)?.live.has(val.id) ?? false)) {
          return { entityKind: val.entityKind, id: val.id };
        }
      }
      return null;
    }
    case 'option':
      return val.value === null ? null : findDanglingEntityHandle(val.value, area, state);
    case 'result':
      return findDanglingEntityHandle(val.value, area, state);
    case 'list':
    case 'set':
      return findFirstDangling(val.elements, area, state);
    case 'map':
      for (const entry of val.entries) {
        const hit = findDanglingEntityHandle(entry.key, area, state) ?? findDanglingEntityHandle(entry.value, area, state);
        if (hit !== null) return hit;
      }
      return null;
    case 'record':
      return findFirstDangling(
        val.fields.map(f => f.value),
        area,
        state,
      );
    case 'union':
      return findFirstDangling(val.args, area, state);
    default:
      return null;
  }
}

function findFirstDangling(
  vals: readonly CanonValue[],
  area: AreaEnv,
  state: RuntimeState,
): { readonly entityKind: string; readonly id: number } | null {
  for (const v of vals) {
    const hit = findDanglingEntityHandle(v, area, state);
    if (hit !== null) return hit;
  }
  return null;
}

/** Builds `StateReaderHooks` backed by `state` and optional tentative entity instances. */
export function makeStateReaderHooks(
  state: RuntimeState,
  area: AreaEnv,
  tentative?: ReadonlyMap<string, Map<number, Map<string, CanonValue>>>,
  callExternalFn?: StateReaderHooks['callExternalFn'],
  nextSeq?: StateReaderHooks['nextSeq'],
  onTraceHit?: StateReaderHooks['onTraceHit'],
): StateReaderHooks {
  const resolveTargetState = (areaName?: string): RuntimeState => {
    if (areaName === undefined || areaName === area.areaName) return state;
    const imp = state.imported?.get(areaName);
    if (imp === undefined) throw new EvalAbortError(`No imported runtime state for area "${areaName}".`);
    return imp;
  };
  const resolveTypeArea = (typeName: string, explicitArea?: string): string => {
    if (explicitArea !== undefined) return explicitArea;
    const local = area.types.get(typeName);
    if (local !== undefined) return local.area;
    const imp = area.importedTypes.get(typeName);
    return imp !== undefined ? imp.area : area.areaName;
  };
  return {
    ...(onTraceHit !== undefined ? { onTraceHit } : {}),
    readStateField: (fieldName, areaName) => {
      const targetState = resolveTargetState(areaName);
      const v = targetState.state.get(fieldName);
      if (v === undefined) throw new EvalAbortError(`Unknown state field "state.${fieldName}".`);
      return v;
    },
    readEntityField: (handle, fieldName, areaName) => {
      const effArea = resolveTypeArea(handle.entityKind, areaName);
      if (effArea === area.areaName) {
        const atomMap = state.atomFields.get(handle.entityKind)?.get(handle.id);
        if (atomMap !== undefined) {
          const v = atomMap.get(fieldName);
          if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
          return v;
        }
        const tentFields = tentative?.get(handle.entityKind)?.get(handle.id);
        if (tentFields !== undefined) {
          const v = tentFields.get(fieldName);
          if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on tentative ${handle.entityKind}#${handle.id}.`);
          return v;
        }
        const liveFields = state.entities.get(handle.entityKind)?.live.get(handle.id);
        if (liveFields === undefined) throw new EvalAbortError(`Entity ${handle.entityKind}#${handle.id} is not live.`);
        const v = liveFields.get(fieldName);
        if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
        return v;
      }
      const impState = state.imported?.get(effArea);
      const atomMap =
        impState?.atomFields.get(handle.entityKind)?.get(handle.id) ?? state.atomFields.get(handle.entityKind)?.get(handle.id);
      if (atomMap !== undefined) {
        const v = atomMap.get(fieldName);
        if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
        return v;
      }
      const targetState = resolveTargetState(effArea);
      const liveFields = targetState.entities.get(handle.entityKind)?.live.get(handle.id);
      if (liveFields === undefined) throw new EvalAbortError(`Entity ${handle.entityKind}#${handle.id} in "${effArea}" is not live.`);
      const v = liveFields.get(fieldName);
      if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
      return v;
    },
    instancesOf: (typeName, areaName) => {
      const effArea = resolveTypeArea(typeName, areaName);
      const impState = effArea === area.areaName ? state : state.imported?.get(effArea);
      const atomList = impState?.atoms.get(typeName) ?? state.atoms.get(typeName);
      if (atomList !== undefined) return atomList;
      const tEntry = area.types.get(typeName) ?? area.importedTypes.get(typeName);
      if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'atom') {
        const aName = (unwrapType(tEntry.semType) as { name: string }).name;
        const fromImp = impState?.atoms.get(aName) ?? state.atoms.get(aName);
        if (fromImp !== undefined) return fromImp;
      }
      const targetState = resolveTargetState(effArea);
      const pool = targetState.entities.get(typeName);
      if (pool !== undefined) {
        return [...pool.live.keys()].sort((a, b) => a - b).map(id => ({ kind: 'handle' as const, entityKind: typeName, id }));
      }
      throw new EvalAbortError(`instances() target "${typeName}" is not an Entity or Atom.`);
    },
    isLive: (handle, areaName) => {
      const effArea = resolveTypeArea(handle.entityKind, areaName);
      const impState = effArea === area.areaName ? state : state.imported?.get(effArea);
      if (impState !== undefined && impState.atoms.has(handle.entityKind)) {
        return (impState.atoms.get(handle.entityKind)?.length ?? 0) >= handle.id && handle.id >= 1;
      }
      if (state.atoms.has(handle.entityKind)) {
        return (state.atoms.get(handle.entityKind)?.length ?? 0) >= handle.id && handle.id >= 1;
      }
      const targetState = resolveTargetState(effArea);
      return targetState.entities.get(handle.entityKind)?.live.has(handle.id) ?? false;
    },
    ...(nextSeq !== undefined ? { nextSeq } : {}),
    ...(callExternalFn !== undefined ? { callExternalFn } : {}),
  };
}
