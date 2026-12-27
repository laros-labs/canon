import { AdapterDiagnosticError, HandleTable, type EntityHandle } from '../adapter.ts';
import {
  executeVerifiedAdapterStep,
  type ActionCallLike,
  type AnySpecAdapter,
  type OracleModuleLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../adapter-step.ts';
import { makeDiagnostic, type Diagnostic } from '../diagnostics.ts';
import type { AreaEnv } from '../env.ts';

export interface CanonicalTraceStep {
  readonly kind?: 'action' | 'query';
  readonly action?: string;
  readonly query?: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly witnesses?: Readonly<Record<string, unknown>>;
  readonly expectedOutcome?: unknown;
}

export interface CanonicalTrace {
  readonly version?: number | string;
  readonly area: string;
  readonly bounds?: Readonly<Record<string, number>>;
  readonly atomFields?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly initialState?: {
    readonly entities?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    readonly state?: Readonly<Record<string, unknown>>;
    readonly nextEntityIds?: Readonly<Record<string, number>>;
  };
  readonly imported?: Readonly<Record<string, unknown>>;
  readonly steps: readonly CanonicalTraceStep[];
  readonly expectLawFailure?: string;
}

export interface WitnessFileInput {
  readonly path: string;
  readonly trace: CanonicalTrace;
}

export interface WitnessReplayResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly stepsReplayed: number;
}

export class WitnessParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WitnessParseError';
  }
}

/** Revives `{ $int: "<digits>" }` objects inside Canon JSON payloads back to `bigint`. */
export function deserializeCanonJsonValue(raw: unknown): unknown {
  if (raw === null || typeof raw !== 'object') return raw;
  if (Array.isArray(raw)) return raw.map(deserializeCanonJsonValue);
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 1 && keys[0] === '$int' && typeof rec['$int'] === 'string') {
    return BigInt(rec['$int']);
  }
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    out[k] = deserializeCanonJsonValue(rec[k]);
  }
  return out;
}

/** Parses and validates a committed `CanonicalTrace` JSON document (`7F`). */
export function parseCanonicalTraceJson(jsonText: string, filePath: string): CanonicalTrace {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new WitnessParseError(`Invalid witness JSON in "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new WitnessParseError(`Witness "${filePath}" must be a JSON object.`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj['version'] !== undefined && obj['version'] !== 1) {
    throw new WitnessParseError(`Witness "${filePath}" has unsupported version ${JSON.stringify(obj['version'])}; expected 1.`);
  }
  if (typeof obj['area'] !== 'string' || obj['area'].length === 0) {
    throw new WitnessParseError(`Witness "${filePath}" is missing required non-empty "area" string.`);
  }
  if (!Array.isArray(obj['steps'])) {
    throw new WitnessParseError(`Witness "${filePath}" is missing required "steps" array.`);
  }
  return parsed as CanonicalTrace;
}

function reviveEntityPoolMap(
  base: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>,
  rawOverlay: Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined,
): Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>> {
  if (rawOverlay === undefined) return base;
  const out: Record<string, ReadonlyMap<EntityHandle, unknown>> = { ...base };
  for (const [kind, rowsObj] of Object.entries(rawOverlay)) {
    const m = new Map<EntityHandle, unknown>();
    for (const [handle, row] of Object.entries(rowsObj)) {
      m.set(handle as EntityHandle, deserializeCanonJsonValue(row));
    }
    out[kind] = m;
  }
  return out;
}

function computeBumpedNextEntityIds(
  baseNextIds: Readonly<Record<string, number>> | undefined,
  entities: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>,
  explicitNextIds: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> {
  const out: Record<string, number> = { ...(baseNextIds ?? {}), ...(explicitNextIds ?? {}) };
  for (const [kind, pool] of Object.entries(entities)) {
    let minNext = out[kind] ?? 1;
    for (const handle of pool.keys()) {
      const hashIdx = handle.lastIndexOf('#');
      if (hashIdx === -1) continue;
      const n = Number(handle.slice(hashIdx + 1));
      if (Number.isInteger(n) && n >= minNext) {
        minNext = n + 1;
      }
    }
    out[kind] = minNext;
  }
  return out;
}

function relinkDiamondImported(root: Record<string, unknown>): Record<string, unknown> {
  const canonical = new Map<string, Record<string, unknown>>();
  const queue: Record<string, unknown>[] = [root];
  for (let qi = 0; qi < queue.length; qi++) {
    for (const [name, v] of Object.entries(queue[qi]!)) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      if (!canonical.has(name)) canonical.set(name, { ...rec });
      if (rec['imported'] !== null && typeof rec['imported'] === 'object' && !Array.isArray(rec['imported'])) {
        queue.push(rec['imported'] as Record<string, unknown>);
      }
    }
  }
  const rewrite = (m: Record<string, unknown>, visiting: Set<string>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [name, v] of Object.entries(m)) {
      const t = canonical.get(name);
      if (t === undefined) {
        out[name] = v;
        continue;
      }
      if (!visiting.has(name) && t['imported'] !== null && typeof t['imported'] === 'object' && !Array.isArray(t['imported'])) {
        visiting.add(name);
        t['imported'] = rewrite(t['imported'] as Record<string, unknown>, visiting);
        visiting.delete(name);
      }
      out[name] = t;
    }
    return out;
  };
  return rewrite(root, new Set());
}

function reviveImportedStates(
  baseImported: Readonly<Record<string, unknown>> | undefined,
  rawImported: Readonly<Record<string, unknown>> | undefined,
  isTopLevel = true,
): Readonly<Record<string, unknown>> | undefined {
  if (rawImported === undefined) return baseImported;
  const out: Record<string, unknown> = { ...(baseImported ?? {}) };
  for (const [depName, rawVal] of Object.entries(rawImported)) {
    if (rawVal === null || typeof rawVal !== 'object' || Array.isArray(rawVal)) {
      out[depName] = deserializeCanonJsonValue(rawVal);
      continue;
    }
    const rawDep = rawVal as Record<string, unknown>;
    const baseDep = (out[depName] !== null && typeof out[depName] === 'object' ? out[depName] : {}) as Record<string, unknown>;
    const baseEntities = (baseDep['entities'] ?? {}) as Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;
    const baseAtomFields = (baseDep['atomFields'] ?? {}) as Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;
    const baseState = (baseDep['state'] ?? {}) as Readonly<Record<string, unknown>>;
    const baseNextIds = (baseDep['nextEntityIds'] ?? {}) as Readonly<Record<string, number>>;
    const rawEntities = rawDep['entities'] as Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
    const rawAtomFields = rawDep['atomFields'] as Readonly<Record<string, Readonly<Record<string, unknown>>>> | undefined;
    const rawState = rawDep['state'] as Readonly<Record<string, unknown>> | undefined;
    const rawNextIds = rawDep['nextEntityIds'] as Readonly<Record<string, number>> | undefined;
    const rawSubImported = rawDep['imported'] as Readonly<Record<string, unknown>> | undefined;
    const revivedEntities = reviveEntityPoolMap(baseEntities, rawEntities);
    out[depName] = {
      ...baseDep,
      ...(rawDep['atoms'] !== undefined ? { atoms: deserializeCanonJsonValue(rawDep['atoms']) } : {}),
      atomFields: reviveEntityPoolMap(baseAtomFields, rawAtomFields),
      entities: revivedEntities,
      nextEntityIds: computeBumpedNextEntityIds(baseNextIds, revivedEntities, rawNextIds),
      state: rawState !== undefined ? { ...baseState, ...(deserializeCanonJsonValue(rawState) as Record<string, unknown>) } : baseState,
      ...(rawSubImported !== undefined || baseDep['imported'] !== undefined
        ? { imported: reviveImportedStates(baseDep['imported'] as Readonly<Record<string, unknown>> | undefined, rawSubImported, false) }
        : {}),
    };
  }
  return isTopLevel ? relinkDiamondImported(out) : out;
}

export function buildInitialTraceState(
  trace: CanonicalTrace,
  oracle: OracleModuleLike,
): { readonly state: OracleStateLike; readonly hasCustomLocalOrAtomState: boolean; readonly hasCustomImported: boolean } {
  let state = oracle.createInitialState(trace.bounds);
  let hasCustomLocalOrAtomState = false;
  let hasCustomImported = false;
  if (trace.imported !== undefined) {
    state = { ...state, imported: reviveImportedStates(state.imported, trace.imported) };
    hasCustomImported = true;
  }

  if (trace.atomFields !== undefined && state.atomFields !== undefined) {
    state = { ...state, atomFields: reviveEntityPoolMap(state.atomFields, trace.atomFields) };
    hasCustomLocalOrAtomState = true;
  }
  if (trace.initialState !== undefined) {
    const init = trace.initialState;
    hasCustomLocalOrAtomState = true;
    const nextEntities = init.entities !== undefined ? reviveEntityPoolMap(state.entities, init.entities) : state.entities;
    state = {
      ...state,
      entities: nextEntities,
      ...(init.state !== undefined
        ? { state: { ...state.state, ...(deserializeCanonJsonValue(init.state) as Record<string, unknown>) } }
        : {}),
      nextEntityIds: computeBumpedNextEntityIds(state.nextEntityIds, nextEntities, init.nextEntityIds),
    };
  }
  return { state, hasCustomLocalOrAtomState, hasCustomImported };
}

function countLiveEntities(state: OracleStateLike): number {
  let count = 0;
  for (const pool of Object.values(state.entities)) count += pool.size;
  return count;
}

/**
 * Replays a `CanonicalTrace` JSON witness deterministically against the TS oracle
 * and optionally a real `SpecAdapter`, with zero JVM dependency.
 */
export async function replayCanonicalTrace(params: {
  readonly trace: CanonicalTrace;
  readonly filePath: string;
  readonly area: AreaEnv;
  readonly oracle: OracleModuleLike;
  readonly adapter?: AnySpecAdapter;
}): Promise<WitnessReplayResult> {
  const { trace, filePath, area, oracle, adapter } = params;
  const diags: Diagnostic[] = [];
  const pushE506 = (msg: string) => diags.push(makeDiagnostic('E506', area.file, area.header.span, msg, { area: area.areaName }));
  const pushCode = (code: 'E506' | 'E509' | 'E510', msg: string, hint?: string) =>
    diags.push(makeDiagnostic(code, area.file, area.header.span, msg, { area: area.areaName, ...(hint !== undefined ? { hint } : {}) }));

  const { state: s0, hasCustomLocalOrAtomState, hasCustomImported } = buildInitialTraceState(trace, oracle);
  const handles = new HandleTable();
  let driver: unknown;
  let active = false;
  let stepsReplayed = 0;

  try {
    if (adapter !== undefined) {
      const needsHydrate = hasCustomLocalOrAtomState || countLiveEntities(s0) > 0;
      if (needsHydrate) {
        if (typeof adapter.hydrate !== 'function') {
          pushCode('E510', `Adapter "${adapter.name}" cannot replay custom/non-empty witness "${filePath}" without hydrate().`);
          return { diagnostics: diags, stepsReplayed: 0 };
        }
        driver = await adapter.hydrate(s0, handles.createInitHandles(s0));
        handles.finalizeHydrate(s0);
      } else if (hasCustomImported && typeof adapter.hydrate === 'function') {
        driver = await adapter.hydrate(s0, handles.createInitHandles(s0));
        handles.finalizeHydrate(s0);
      } else {
        driver = await adapter.init(s0.atoms, handles.createInitHandles(s0), s0.imported);
        handles.finalizeInit(s0);
      }
      active = true;
    }

    let curState = s0;
    let curMem = oracle.initLawMemory(s0);
    let observedFailureLaw: string | null =
      oracle.checkInitialLaws(curState, curMem, adapter !== undefined ? { adapter: adapter.name } : undefined)?.law ?? null;

    if (observedFailureLaw !== null && trace.expectLawFailure === undefined) {
      pushE506(`Witness "${filePath}" violated initial law "${observedFailureLaw}".`);
      return { diagnostics: diags, stepsReplayed };
    }

    for (let i = 0; i < trace.steps.length; i++) {
      const step = trace.steps[i]!;
      const revArgs = deserializeCanonJsonValue(step.args ?? {}) as Readonly<Record<string, unknown>>;
      const revWitnesses =
        step.witnesses !== undefined ? (deserializeCanonJsonValue(step.witnesses) as Readonly<Record<string, unknown>>) : undefined;

      if (step.kind === 'query' || step.query !== undefined) {
        const qName = step.query ?? step.action ?? '';
        const qCall: QueryCallLike = { query: qName, args: revArgs };
        if (oracle.canRunQuery === undefined || oracle.runQuery === undefined || !oracle.canRunQuery(curState, qCall)) {
          pushE506(`Witness "${filePath}" step ${i}: query "${qName}" is disabled or unknown.`);
          return { diagnostics: diags, stepsReplayed };
        }
        const oracleQOut = oracle.runQuery(curState, qCall);
        if (step.expectedOutcome !== undefined && !oracle.canonEq(oracleQOut, deserializeCanonJsonValue(step.expectedOutcome))) {
          pushE506(`Witness "${filePath}" step ${i}: query "${qName}" outcome did not match expectedOutcome.`);
          return { diagnostics: diags, stepsReplayed };
        }
        if (adapter !== undefined) {
          if (typeof adapter.query !== 'function') {
            pushCode(
              'E510',
              `Adapter "${adapter.name}" cannot replay query "${qName}" in witness "${filePath}" step ${i} without query().`,
            );
            return { diagnostics: diags, stepsReplayed };
          }
          const actualQOut = await adapter.query(driver, qCall, handles.asQueryHandles());
          if (!oracle.canonEq(actualQOut, oracleQOut)) {
            pushE506(`Witness "${filePath}" step ${i}: adapter "${adapter.name}" query "${qName}" diverged from oracle.`);
            return { diagnostics: diags, stepsReplayed };
          }
        }
        stepsReplayed++;
        continue;
      }

      const actName = step.action ?? '';
      const call: ActionCallLike = { action: actName, args: revArgs };
      if (!oracle.canRunAction(curState, call)) {
        pushE506(`Witness "${filePath}" step ${i}: action "${actName}" is disabled in current state.`);
        return { diagnostics: diags, stepsReplayed };
      }

      const stepRes =
        adapter !== undefined
          ? await executeVerifiedAdapterStep({
              oracle,
              adapter,
              driver,
              state: curState,
              handles,
              call,
              ...(revWitnesses !== undefined ? { presetWitnesses: revWitnesses } : {}),
              traceHint: `Witness "${filePath}" step ${i}`,
            })
          : oracle.stepAction(curState, call, revWitnesses);

      if (step.expectedOutcome !== undefined) {
        const expected = deserializeCanonJsonValue(step.expectedOutcome);
        if (!oracle.canonEq(stepRes.outcome, expected)) {
          pushE506(`Witness "${filePath}" step ${i}: outcome differed from expectedOutcome.`);
          return { diagnostics: diags, stepsReplayed };
        }
      }

      curMem = oracle.advanceLawMemory(curMem, stepRes.nextState);
      const stepFailure = oracle.checkStepLaws(
        curState,
        call,
        stepRes.nextState,
        stepRes.outcome,
        curMem,
        adapter !== undefined ? { adapter: adapter.name } : undefined,
      );
      if (stepFailure !== null) {
        observedFailureLaw ??= stepFailure.law;
        if (trace.expectLawFailure === undefined) {
          pushE506(`Witness "${filePath}" step ${i} violated law "${stepFailure.law}".`);
          return { diagnostics: diags, stepsReplayed: stepsReplayed + 1 };
        }
      }
      curState = stepRes.nextState;
      stepsReplayed++;
    }

    if (trace.expectLawFailure !== undefined && observedFailureLaw !== trace.expectLawFailure) {
      pushE506(`Witness "${filePath}" expected law failure "${trace.expectLawFailure}", but observed ${observedFailureLaw ?? 'none'}.`);
    }
  } catch (err) {
    if (err instanceof AdapterDiagnosticError) {
      pushCode(err.code, err.message, err.hint);
    } else {
      throw err;
    }
  } finally {
    if (active && adapter?.teardown !== undefined) {
      await adapter.teardown(driver);
    }
  }

  return { diagnostics: diags, stepsReplayed };
}
