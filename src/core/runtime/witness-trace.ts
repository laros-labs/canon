/**
 * Pure failure witness serialization and replay hint helpers.
 *
 * Zero Node/Bun/TypeScript imports.
 */

import type { ActionCallLike, OracleModuleLike, OracleStateLike, QueryCallLike } from '../adapter-step.ts';
import type { CanonicalTrace, CanonicalTraceStep } from './witness-replay.ts';

/** Recursively converts an oracle runtime value into CanonicalTrace JSON (`{ $int }` for `bigint`, plain objects for `Map`). */
export function serializeOracleValueForTrace(val: unknown): unknown {
  if (typeof val === 'bigint') return { $int: val.toString() };
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(serializeOracleValueForTrace);
  if (val instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of val.entries()) {
      if (v !== undefined) out[String(k)] = serializeOracleValueForTrace(v);
    }
    return out;
  }
  if (val instanceof Set) {
    return [...val].map(serializeOracleValueForTrace);
  }
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (v !== undefined) out[k] = serializeOracleValueForTrace(v);
  }
  return out;
}

/** Builds a serializable `CanonicalTraceStep` for an action execution. */
export function makeActionTraceStep(
  call: ActionCallLike,
  witnesses?: Readonly<Record<string, unknown>>,
): CanonicalTraceStep {
  const args = serializeOracleValueForTrace(call.args) as Readonly<Record<string, unknown>>;
  const hasWitnesses = witnesses !== undefined && Object.keys(witnesses).length > 0;
  return {
    action: call.action,
    args,
    ...(hasWitnesses ? { witnesses: serializeOracleValueForTrace(witnesses) as Readonly<Record<string, unknown>> } : {}),
  };
}

/** Builds a serializable `CanonicalTraceStep` for a live query probe. */
export function makeQueryTraceStep(call: QueryCallLike): CanonicalTraceStep {
  return {
    kind: 'query',
    query: call.query,
    args: serializeOracleValueForTrace(call.args) as Readonly<Record<string, unknown>>,
  };
}

function serializePoolMap(
  pools: Readonly<Record<string, ReadonlyMap<string, unknown>>> | undefined,
  includeEmpty = false,
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  if (pools === undefined) return {};
  const out: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [kind, pool] of Object.entries(pools)) {
    if (!includeEmpty && pool.size === 0) continue;
    const rows: Record<string, unknown> = {};
    for (const [h, row] of pool.entries()) {
      rows[h] = serializeOracleValueForTrace(row);
    }
    out[kind] = rows;
  }
  return out;
}

function serializeImportedTree(imported: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [depName, depVal] of Object.entries(imported)) {
    if (depVal === null || typeof depVal !== 'object') {
      out[depName] = serializeOracleValueForTrace(depVal);
      continue;
    }
    const dep = depVal as Record<string, unknown>;
    const depOut: Record<string, unknown> = {};
    if (dep['atoms'] !== undefined) depOut['atoms'] = serializeOracleValueForTrace(dep['atoms']);
    if (dep['atomFields'] !== undefined) depOut['atomFields'] = serializePoolMap(dep['atomFields'] as Readonly<Record<string, ReadonlyMap<string, unknown>>>);
    if (dep['entities'] !== undefined) depOut['entities'] = serializePoolMap(dep['entities'] as Readonly<Record<string, ReadonlyMap<string, unknown>>>, true);
    if (dep['state'] !== undefined) depOut['state'] = serializeOracleValueForTrace(dep['state']);
    if (dep['nextEntityIds'] !== undefined) depOut['nextEntityIds'] = serializeOracleValueForTrace(dep['nextEntityIds']);
    if (dep['imported'] !== undefined && dep['imported'] !== null && typeof dep['imported'] === 'object') {
      depOut['imported'] = serializeImportedTree(dep['imported'] as Readonly<Record<string, unknown>>);
    }
    out[depName] = depOut;
  }
  return out;
}

/**
 * Constructs a minimal replayable `CanonicalTrace` from a failing run's initial world and shrunk steps,
 * omitting `atomFields`, `imported`, and `initialState` when they match `createInitialState(bounds)`.
 */
export function buildFailureCanonicalTrace(params: {
  readonly areaName: string;
  readonly world: OracleStateLike;
  readonly oracle: OracleModuleLike;
  readonly steps: readonly CanonicalTraceStep[];
}): CanonicalTrace {
  const { areaName, world, oracle, steps } = params;
  let defaultS0: OracleStateLike | undefined;
  try {
    defaultS0 = oracle.createInitialState(world.bounds);
  } catch {
    defaultS0 = undefined;
  }

  const hasBounds = Object.keys(world.bounds).length > 0;
  const includeAtomFields =
    world.atomFields !== undefined &&
    (defaultS0 === undefined || defaultS0.atomFields === undefined || !oracle.canonEq(world.atomFields, defaultS0.atomFields));
  const includeImported =
    world.imported !== undefined &&
    (defaultS0 === undefined || defaultS0.imported === undefined || !oracle.canonEq(world.imported, defaultS0.imported));
  const entitiesDiffer = defaultS0 === undefined || !oracle.canonEq(world.entities, defaultS0.entities);
  const stateDiffer = defaultS0 === undefined || !oracle.canonEq(world.state, defaultS0.state);
  const nextIdsDiffer = defaultS0 === undefined || !oracle.canonEq(world.nextEntityIds, defaultS0.nextEntityIds);

  const initialState =
    entitiesDiffer || stateDiffer || nextIdsDiffer
      ? {
          ...(entitiesDiffer ? { entities: serializePoolMap(world.entities, true) } : {}),
          ...(stateDiffer ? { state: serializeOracleValueForTrace(world.state) as Readonly<Record<string, unknown>> } : {}),
          ...((entitiesDiffer || nextIdsDiffer) && Object.keys(world.nextEntityIds).length > 0
            ? { nextEntityIds: world.nextEntityIds }
            : {}),
        }
      : undefined;

  return {
    version: '0.8',
    area: areaName,
    ...(hasBounds ? { bounds: world.bounds } : {}),
    ...(includeAtomFields ? { atomFields: serializePoolMap(world.atomFields) } : {}),
    ...(initialState !== undefined ? { initialState } : {}),
    ...(includeImported ? { imported: serializeImportedTree(world.imported!) } : {}),
    steps,
  };
}

/** Deterministic witness file basename for an adapter failure under `<gen_dir>/witnesses/`. */
export function failureWitnessFileName(areaName: string, adapterName: string): string {
  const safeArea = areaName.replace(/[^A-Za-z0-9_-]/g, '_');
  const safeAdapter = adapterName.replace(/[^A-Za-z0-9_-]/g, '_');
  return `${safeArea}.${safeAdapter}.failure.witness.json`;
}

/** Formats diagnostic hint pointing users to the saved failure witness and single-file replay command. */
export function formatWitnessReplayHint(
  existingHint: string | undefined,
  relWitnessPath: string,
  areaName: string,
  adapterName: string,
): string {
  const witnessNote = `Witness saved to ${relWitnessPath} (replay: canon test --area ${areaName} --adapter ${adapterName} --replay-witnesses ${relWitnessPath})`;
  return existingHint !== undefined && existingHint.length > 0 ? `${existingHint}; ${witnessNote}` : witnessNote;
}
