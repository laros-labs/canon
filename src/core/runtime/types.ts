import type { Span } from '../diagnostics.ts';
import type { AreaEnv } from '../env.ts';
import { EvalAbortError, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { unwrapType } from '../types.ts';

export type RuntimeEntityPool = {
  readonly bound: number;
  nextId: number;
  readonly live: Map<number, Map<string, CanonValue>>;
};

export type RuntimeState = {
  readonly atoms: Map<string, readonly CanonValue[]>;
  readonly atomFields: Map<string, Map<number, ReadonlyMap<string, CanonValue>>>;
  readonly entities: Map<string, RuntimeEntityPool>;
  readonly state: Map<string, CanonValue>;
};

export type TentativeInstance = {
  readonly entityKind: string;
  readonly id: number;
  readonly fields: Map<string, CanonValue>;
  readonly span: Span;
};

export type RuntimeStepResult =
  | { readonly status: 'disabled'; readonly reason: 'requires' | 'bound'; readonly detail: string }
  | { readonly status: 'refused'; readonly error: CanonValue; readonly nextState: RuntimeState; readonly createdQueue: readonly CanonValue[] }
  | { readonly status: 'ok'; readonly value: CanonValue; readonly nextState: RuntimeState; readonly createdQueue: readonly CanonValue[] }
  | { readonly status: 'error'; readonly code: 'E407' | 'duplicate_write' | 'eval_error' | 'external_fn'; readonly message: string };

/** Searches `val` recursively for any handle pointing to a destroyed/non-live entity. */
export function findDanglingEntityHandle(
  val: CanonValue,
  area: AreaEnv,
  state: RuntimeState,
): { readonly entityKind: string; readonly id: number } | null {
  switch (val.kind) {
    case 'handle': {
      const tEntry = area.types.get(val.entityKind);
      if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'entity') {
        if (!(state.entities.get(val.entityKind)?.live.has(val.id) ?? false)) {
          return { entityKind: val.entityKind, id: val.id };
        }
      }
      return null;
    }
    case 'option': return val.value === null ? null : findDanglingEntityHandle(val.value, area, state);
    case 'result': return findDanglingEntityHandle(val.value, area, state);
    case 'list': case 'set': return findFirstDangling(val.elements, area, state);
    case 'map':
      for (const entry of val.entries) {
        const hit = findDanglingEntityHandle(entry.key, area, state) ?? findDanglingEntityHandle(entry.value, area, state);
        if (hit !== null) return hit;
      }
      return null;
    case 'record': return findFirstDangling(val.fields.map((f) => f.value), area, state);
    case 'union': return findFirstDangling(val.args, area, state);
    default: return null;
  }
}

function findFirstDangling(vals: readonly CanonValue[], area: AreaEnv, state: RuntimeState): { readonly entityKind: string; readonly id: number } | null {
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
): StateReaderHooks {
  return {
    readStateField: (fieldName) => {
      const v = state.state.get(fieldName);
      if (v === undefined) throw new EvalAbortError(`Unknown state field "state.${fieldName}".`);
      return v;
    },
    readEntityField: (handle, fieldName) => {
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
    },
    instancesOf: (typeName) => {
      const atomList = state.atoms.get(typeName);
      if (atomList !== undefined) return atomList;
      const pool = state.entities.get(typeName);
      if (pool !== undefined) {
        return [...pool.live.keys()].sort((a, b) => a - b).map((id) => ({ kind: 'handle' as const, entityKind: typeName, id }));
      }
      const tEntry = area.types.get(typeName);
      if (tEntry !== undefined && unwrapType(tEntry.semType).kind === 'atom') {
        return state.atoms.get((unwrapType(tEntry.semType) as { name: string }).name) ?? [];
      }
      throw new EvalAbortError(`instances() target "${typeName}" is not an Entity or Atom.`);
    },
    isLive: (handle) => {
      if (state.atoms.has(handle.entityKind)) {
        return (state.atoms.get(handle.entityKind)?.length ?? 0) >= handle.id && handle.id >= 1;
      }
      return state.entities.get(handle.entityKind)?.live.has(handle.id) ?? false;
    },
  };
}
