/**
 * Pure live-handle rebinding for property-test command streams whose entities undergo destroy -> recreate.
 *
 * Zero Node/Bun/TypeScript imports.
 */

import type { EntityHandle } from './adapter.ts';
import type { ActionCallLike, OracleStateLike, QueryCallLike } from './adapter-step.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
import { unwrapType, type SemType } from './types.ts';

function parseHandleSuffix(handle: string): number {
  const idx = handle.lastIndexOf('#');
  if (idx === -1) return 0;
  const n = Number(handle.slice(idx + 1));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function compareEntityHandles(a: string, b: string): number {
  const ka = a.slice(0, Math.max(0, a.lastIndexOf('#')));
  const kb = b.slice(0, Math.max(0, b.lastIndexOf('#')));
  if (ka !== kb) return ka < kb ? -1 : 1;
  const sa = parseHandleSuffix(a);
  const sb = parseHandleSuffix(b);
  return sa !== sb ? sa - sb : a < b ? -1 : a > b ? 1 : 0;
}

function getEntityPoolForArea(
  state: OracleStateLike,
  targetArea: string,
  kind: string,
  localArea: string,
): ReadonlyMap<EntityHandle, unknown> | undefined {
  if (targetArea === localArea) return state.entities[kind];
  const dep = state.imported?.[targetArea];
  if (dep === null || typeof dep !== 'object') return undefined;
  const depEntities = (dep as { readonly entities?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>> }).entities;
  return depEntities?.[kind];
}

function hasUnliveEntity(val: unknown, type: SemType, state: OracleStateLike, localArea: string): boolean {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'entity': {
      if (typeof val !== 'string') return false;
      const pool = getEntityPoolForArea(state, u.area, u.name, localArea);
      return pool === undefined || !pool.has(val as EntityHandle);
    }
    case 'option': {
      if (val === null || val === undefined) return false;
      if (typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Readonly<Record<string, unknown>>;
        if (rec['tag'] === 'none') return false;
        if (rec['tag'] === 'some') return hasUnliveEntity(rec['value'], u.elem, state, localArea);
      }
      return hasUnliveEntity(val, u.elem, state, localArea);
    }
    case 'list':
    case 'set':
      return Array.isArray(val) && val.some(el => hasUnliveEntity(el, u.elem, state, localArea));
    case 'map':
      return (
        Array.isArray(val) &&
        (val as readonly (readonly [unknown, unknown])[]).some(
          ([k, v]) => hasUnliveEntity(k, u.key, state, localArea) || hasUnliveEntity(v, u.value, state, localArea),
        )
      );
    case 'tuple':
      return Array.isArray(val) && u.elems.some((et, i) => hasUnliveEntity(val[i], et, state, localArea));
    case 'record': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
      const rec = val as Readonly<Record<string, unknown>>;
      for (const [fn, ft] of u.fields) {
        if (Object.prototype.hasOwnProperty.call(rec, fn) && hasUnliveEntity(rec[fn], ft, state, localArea)) return true;
      }
      return false;
    }
    case 'union': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
      const rec = val as { readonly kind?: string; readonly args?: readonly unknown[] };
      const argTs = typeof rec.kind === 'string' && Array.isArray(rec.args) ? u.variants.get(rec.kind) : undefined;
      return argTs !== undefined && rec.args!.some((a, i) => argTs[i] !== undefined && hasUnliveEntity(a, argTs[i]!, state, localArea));
    }
    case 'result': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
      const rec = val as Readonly<Record<string, unknown>>;
      if (typeof rec['ok'] !== 'boolean' || !Object.prototype.hasOwnProperty.call(rec, 'value')) return false;
      return hasUnliveEntity(rec['value'], rec['ok'] ? u.ok : u.err, state, localArea);
    }
    default:
      return false;
  }
}

function remapValueToLiveEntities(
  val: unknown,
  type: SemType,
  state: OracleStateLike,
  localArea: string,
  canonEq: (a: unknown, b: unknown) => boolean,
): unknown {
  const u = unwrapType(type);
  switch (u.kind) {
    case 'entity': {
      if (typeof val !== 'string') return val;
      const pool = getEntityPoolForArea(state, u.area, u.name, localArea);
      if (pool === undefined || pool.size === 0 || pool.has(val as EntityHandle)) return val;
      const liveKeys = [...pool.keys()].sort(compareEntityHandles);
      const slot = Math.max(1, parseHandleSuffix(val)) - 1;
      return liveKeys[slot % liveKeys.length]!;
    }
    case 'option': {
      if (val === null || val === undefined) return val;
      if (typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Readonly<Record<string, unknown>>;
        if (rec['tag'] === 'none') return val;
        if (rec['tag'] === 'some') {
          const nextV = remapValueToLiveEntities(rec['value'], u.elem, state, localArea, canonEq);
          if (hasUnliveEntity(nextV, u.elem, state, localArea)) return { tag: 'none' };
          return nextV === rec['value'] ? val : { tag: 'some', value: nextV };
        }
      }
      const nextV = remapValueToLiveEntities(val, u.elem, state, localArea, canonEq);
      return hasUnliveEntity(nextV, u.elem, state, localArea) ? null : nextV;
    }
    case 'list': {
      if (!Array.isArray(val)) return val;
      let changed = false;
      const dropDead = (u.lenBounds?.min ?? 0) === 0;
      const out: unknown[] = [];
      for (const el of val) {
        const nextEl = remapValueToLiveEntities(el, u.elem, state, localArea, canonEq);
        if (dropDead && hasUnliveEntity(nextEl, u.elem, state, localArea)) {
          changed = true;
          continue;
        }
        if (nextEl !== el) changed = true;
        out.push(nextEl);
      }
      return changed ? out : val;
    }
    case 'set': {
      if (!Array.isArray(val)) return val;
      const out: unknown[] = [];
      let changed = false;
      for (const el of val) {
        const nextEl = remapValueToLiveEntities(el, u.elem, state, localArea, canonEq);
        if (hasUnliveEntity(nextEl, u.elem, state, localArea)) {
          changed = true;
          continue;
        }
        if (nextEl !== el) changed = true;
        if (!out.some(prev => canonEq(prev, nextEl))) out.push(nextEl);
        else changed = true;
      }
      if (!changed) return val;
      const eu = unwrapType(u.elem);
      if (eu.kind === 'entity' || eu.kind === 'atom') out.sort((a, b) => compareEntityHandles(String(a), String(b)));
      return out;
    }
    case 'map': {
      if (!Array.isArray(val)) return val;
      const out: (readonly [unknown, unknown])[] = [];
      let changed = false;
      for (const pair of val as readonly (readonly [unknown, unknown])[]) {
        const nextK = remapValueToLiveEntities(pair[0], u.key, state, localArea, canonEq);
        const nextV = remapValueToLiveEntities(pair[1], u.value, state, localArea, canonEq);
        if (hasUnliveEntity(nextK, u.key, state, localArea) || hasUnliveEntity(nextV, u.value, state, localArea)) {
          changed = true;
          continue;
        }
        if (nextK !== pair[0] || nextV !== pair[1]) changed = true;
        const existingIdx = out.findIndex(([prevK]) => canonEq(prevK, nextK));
        if (existingIdx >= 0) {
          out[existingIdx] = [nextK, nextV];
          changed = true;
        } else {
          out.push([nextK, nextV]);
        }
      }
      if (!changed) return val;
      const ku = unwrapType(u.key);
      if (ku.kind === 'entity' || ku.kind === 'atom') out.sort((a, b) => compareEntityHandles(String(a[0]), String(b[0])));
      return out;
    }
    case 'tuple': {
      if (!Array.isArray(val)) return val;
      let changed = false;
      const out = val.map((el, idx) => {
        const pt = u.elems[idx];
        const nextEl = pt !== undefined ? remapValueToLiveEntities(el, pt, state, localArea, canonEq) : el;
        if (nextEl !== el) changed = true;
        return nextEl;
      });
      return changed ? out : val;
    }
    case 'record': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val;
      const rec = val as Readonly<Record<string, unknown>>;
      const out: Record<string, unknown> = { ...rec };
      let changed = false;
      for (const [fn, ft] of u.fields) {
        if (!Object.prototype.hasOwnProperty.call(rec, fn)) continue;
        const nextFv = remapValueToLiveEntities(rec[fn], ft, state, localArea, canonEq);
        if (nextFv !== rec[fn]) {
          out[fn] = nextFv;
          changed = true;
        }
      }
      return changed ? out : val;
    }
    case 'union': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val;
      const rec = val as { readonly kind?: string; readonly args?: readonly unknown[] };
      if (typeof rec.kind !== 'string' || !Array.isArray(rec.args)) return val;
      const varArgTypes = u.variants.get(rec.kind);
      if (varArgTypes === undefined) return val;
      let changed = false;
      const nextArgs = rec.args.map((argVal, idx) => {
        const at = varArgTypes[idx];
        const nextVal = at !== undefined ? remapValueToLiveEntities(argVal, at, state, localArea, canonEq) : argVal;
        if (nextVal !== argVal) changed = true;
        return nextVal;
      });
      return changed ? { ...rec, args: nextArgs } : val;
    }
    case 'result': {
      if (val === null || typeof val !== 'object' || Array.isArray(val)) return val;
      const rec = val as Readonly<Record<string, unknown>>;
      if (typeof rec['ok'] !== 'boolean' || !Object.prototype.hasOwnProperty.call(rec, 'value')) return val;
      const sub = rec['ok'] ? u.ok : u.err;
      const nextV = remapValueToLiveEntities(rec['value'], sub, state, localArea, canonEq);
      return nextV === rec['value'] ? val : { ...rec, value: nextV };
    }
    default:
      return val;
  }
}

function remapCallArgs(
  args: Readonly<Record<string, unknown>>,
  params: readonly { readonly name: string; readonly type: SemType }[],
  state: OracleStateLike,
  localArea: string,
  canonEq: (a: unknown, b: unknown) => boolean,
): Readonly<Record<string, unknown>> | null {
  let changed = false;
  const nextArgs: Record<string, unknown> = { ...args };
  for (const p of params) {
    if (!Object.prototype.hasOwnProperty.call(args, p.name)) continue;
    const mapped = remapValueToLiveEntities(args[p.name], p.type, state, localArea, canonEq);
    if (mapped !== args[p.name]) {
      nextArgs[p.name] = mapped;
      changed = true;
    }
  }
  return changed ? nextArgs : null;
}

function resolveCallableArgs(
  kind: 'actions' | 'queries',
  name: string,
  args: Readonly<Record<string, unknown>>,
  state: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  canonEq: (a: unknown, b: unknown) => boolean,
): Readonly<Record<string, unknown>> | null {
  const irArea = getOrLowerArea(area, program);
  const decl = kind === 'actions' ? irArea.actions.find(a => a.name === name) : irArea.queries.find(q => q.name === name);
  if (decl === undefined) return null;
  return remapCallArgs(args, decl.params, state, area.areaName, canonEq);
}

/** Rebinds dead template entity arguments on `call` onto currently live handles in `state`. */
export function resolveActionCallForState(
  call: ActionCallLike,
  state: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  canonEq: (a: unknown, b: unknown) => boolean,
): ActionCallLike {
  const nextArgs = resolveCallableArgs('actions', call.action, call.args, state, area, program, canonEq);
  return nextArgs !== null ? { action: call.action, args: nextArgs } : call;
}

/** Rebinds dead template entity arguments on `call` onto currently live handles in `state`. */
export function resolveQueryCallForState(
  call: QueryCallLike,
  state: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  canonEq: (a: unknown, b: unknown) => boolean,
): QueryCallLike {
  const nextArgs = resolveCallableArgs('queries', call.query, call.args, state, area, program, canonEq);
  return nextArgs !== null ? { query: call.query, args: nextArgs } : call;
}
