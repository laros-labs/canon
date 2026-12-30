import * as fc from 'fast-check';
import { type EntityHandle } from '../../core/adapter.ts';
import {
  resolveActionCallForState,
  resolveQueryCallForState,
  type ActionCallLike,
  type OracleModuleLike,
  type OracleStateLike,
  type QueryCallLike,
} from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import type { QueryCoverageTracker } from '../../core/query-schedule.ts';
import { verifyExamples, type ExecutedExampleStep } from '../../core/runtime/examples.ts';
import { createRuntimeInitialState } from '../../core/runtime/state.ts';
import type { RuntimeState } from '../../core/runtime/types.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType, type SemType } from '../../core/types.ts';

export interface HydrateExampleTrace {
  readonly initialState: OracleStateLike;
  readonly steps: readonly ActionCallLike[];
}

export type OracleReplayStep =
  | { readonly kind: 'action'; readonly call: ActionCallLike }
  | { readonly kind: 'query'; readonly call: QueryCallLike };

export interface ExampleQueryReplay {
  readonly exampleName: string;
  readonly hasCustomSetup: boolean;
  readonly initialState?: OracleStateLike;
  readonly steps: readonly OracleReplayStep[];
}

export interface AreaExampleSeeds {
  readonly prefixes: readonly (readonly ActionCallLike[])[];
  readonly states: readonly OracleStateLike[];
  readonly hydrateStates: readonly OracleStateLike[];
  readonly hydrateTraces: readonly HydrateExampleTrace[];
  readonly queryReplays: readonly ExampleQueryReplay[];
}

export interface AdaptiveCandidateBatch {
  readonly calls: readonly ActionCallLike[];
  readonly offset: number;
}

/** Converts a runtime `CanonValue` into the compiled TS oracle argument representation. */
export function canonValueToOracleArg(val: CanonValue, semType: SemType): unknown {
  const t = unwrapType(semType);
  switch (val.kind) {
    case 'unit':
      return undefined;
    case 'bool':
      return val.value;
    case 'int':
      return val.value;
    case 'timestamp':
    case 'duration':
      return val.ticks;
    case 'decimal':
      return { kind: 'decimal', mantissa: val.mantissa, scale: val.scale };
    case 'interval': {
      const elT = t.kind === 'interval' ? t.elem : { kind: 'unit' as const };
      return { start: canonValueToOracleArg(val.start, elT), end: canonValueToOracleArg(val.end, elT) };
    }
    case 'string':
      return val.value;
    case 'enum':
    case 'lattice':
      return val.member;
    case 'opaque':
      return undefined;
    case 'opaque_val':
      return val.id;
    case 'handle':
      return `${val.entityKind}#${val.id}`;
    case 'option': {
      if (t.kind !== 'option') return null;
      if (needsBoxedOption(t.elem)) {
        return val.value === null ? { tag: 'none' as const } : { tag: 'some' as const, value: canonValueToOracleArg(val.value, t.elem) };
      }
      return val.value === null ? null : canonValueToOracleArg(val.value, t.elem);
    }
    case 'list':
    case 'set': {
      const elemT = t.kind === 'list' || t.kind === 'set' ? t.elem : { kind: 'unit' as const };
      return val.elements.map(el => canonValueToOracleArg(el, elemT));
    }
    case 'map': {
      const kT = t.kind === 'map' ? t.key : { kind: 'unit' as const };
      const vT = t.kind === 'map' ? t.value : { kind: 'unit' as const };
      return val.entries.map(e => [canonValueToOracleArg(e.key, kT), canonValueToOracleArg(e.value, vT)] as const);
    }
    case 'tuple': {
      const elemsT = t.kind === 'tuple' ? t.elems : [];
      return val.elements.map((el, i) => canonValueToOracleArg(el, elemsT[i] ?? { kind: 'unit' as const }));
    }
    case 'record': {
      const out: Record<string, unknown> = {};
      const fTypes = t.kind === 'record' ? t.fields : new Map<string, SemType>();
      for (const f of val.fields) {
        out[f.name] = canonValueToOracleArg(f.value, fTypes.get(f.name) ?? { kind: 'unit' as const });
      }
      return out;
    }
    case 'union': {
      const argsT = t.kind === 'union' ? (t.variants.get(val.variant) ?? []) : [];
      if (val.args.length === 0) return { kind: val.variant };
      return { kind: val.variant, args: val.args.map((a, i) => canonValueToOracleArg(a, argsT[i] ?? { kind: 'unit' as const })) };
    }
    case 'result':
      return val.ok
        ? { ok: true, value: canonValueToOracleArg(val.value, t.kind === 'result' ? t.ok : { kind: 'unit' }) }
        : { ok: false, value: canonValueToOracleArg(val.value, t.kind === 'result' ? t.err : { kind: 'unit' }) };
  }
}

function runtimeStateToOracleState(rs: RuntimeState, targetArea: AreaEnv, program: ProgramEnv, depth = 0): OracleStateLike {
  const atoms: Record<string, EntityHandle[]> = {};
  for (const [k, vals] of rs.atoms) {
    atoms[k] = vals.map(v => (v.kind === 'handle' ? (`${v.entityKind}#${v.id}` as EntityHandle) : (`${k}#${String(v)}` as EntityHandle)));
  }
  const atomFields: Record<string, Map<EntityHandle, unknown>> = {};
  for (const [k, rows] of rs.atomFields) {
    const tEntry = targetArea.types.get(k) ?? targetArea.importedTypes.get(k);
    const tU = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
    const fMap = tU?.kind === 'atom' ? tU.fields : undefined;
    const out = new Map<EntityHandle, unknown>();
    for (const [id, fields] of rows) {
      const rec: Record<string, unknown> = {};
      for (const [fn, fv] of fields) rec[fn] = canonValueToOracleArg(fv, fMap?.get(fn) ?? { kind: 'unit' });
      out.set(`${k}#${id}` as EntityHandle, rec);
    }
    atomFields[k] = out;
  }
  const entities: Record<string, Map<EntityHandle, unknown>> = {};
  const bounds: Record<string, number> = {};
  const nextEntityIds: Record<string, number> = {};
  for (const [ek, pool] of rs.entities) {
    bounds[ek] = pool.bound;
    nextEntityIds[ek] = pool.nextId;
    const tEntry = targetArea.types.get(ek) ?? targetArea.importedTypes.get(ek);
    const tU = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
    const fMap = tU?.kind === 'entity' ? tU.fields : undefined;
    const out = new Map<EntityHandle, unknown>();
    for (const [id, fields] of pool.live) {
      const rec: Record<string, unknown> = {};
      for (const [fn, fv] of fields) rec[fn] = canonValueToOracleArg(fv, fMap?.get(fn)?.type ?? { kind: 'unit' });
      out.set(`${ek}#${id}` as EntityHandle, rec);
    }
    entities[ek] = out;
  }
  const state: Record<string, unknown> = {};
  for (const [sn, sv] of rs.state) {
    state[sn] = canonValueToOracleArg(sv, targetArea.stateFields.get(sn)?.type ?? { kind: 'unit' });
  }
  let imported: Record<string, unknown> | undefined;
  if (rs.imported !== undefined && depth < 16) {
    imported = {};
    for (const [impName, impState] of rs.imported) {
      const impArea = program.areas.get(impName);
      if (impArea !== undefined) imported[impName] = runtimeStateToOracleState(impState, impArea, program, depth + 1);
    }
  }
  return {
    atoms,
    ...(Object.keys(atomFields).length > 0 ? { atomFields } : {}),
    entities,
    state,
    bounds,
    nextEntityIds,
    ...(imported !== undefined ? { imported } : {}),
  };
}

function collectSeedBaseStates(oracle: OracleModuleLike, worldsHint?: readonly OracleStateLike[]): OracleStateLike[] {
  const out: OracleStateLike[] = [];
  if (worldsHint !== undefined && worldsHint.length > 0) out.push(...worldsHint.slice(0, 3));
  try {
    out.push(oracle.createInitialState());
  } catch {
    // Ignore if createInitialState requires populated imported atoms
  }
  return out;
}

function executedStepsToActionCalls(
  steps: readonly ExecutedExampleStep[],
  area: AreaEnv,
  oracle: OracleModuleLike,
  allowEnv: boolean,
): ActionCallLike[] {
  const calls: ActionCallLike[] = [];
  for (const st of steps) {
    if (!allowEnv && (oracle.ACTION_META[st.action]?.isEnv ?? false)) break;
    const callable = area.callables.get(st.action);
    if (callable === undefined) break;
    const args: Record<string, unknown> = {};
    for (let i = 0; i < callable.params.length; i++) {
      const p = callable.params[i]!;
      const v = st.argVals[i];
      if (v !== undefined) args[p.name] = canonValueToOracleArg(v, p.type);
    }
    calls.push({ action: st.action, args });
  }
  return calls;
}

/**
 * Extracts passing `example` step prefixes, replayed oracle states, and `given`-seeded hydrate states/traces for fuzz runs.
 */
export function collectAreaExampleSeeds(
  area: AreaEnv,
  program: ProgramEnv,
  oracle: OracleModuleLike,
  allowEnv: boolean,
  worldsHint?: readonly OracleStateLike[],
): AreaExampleSeeds {
  const initRes = createRuntimeInitialState(area, program);
  if ('error' in initRes) return { prefixes: [], states: [], hydrateStates: [], hydrateTraces: [], queryReplays: [] };

  const seedInfo = verifyExamples(area, program, [], initRes.state, { draft: true, seedCollection: true });
  const rawTraces = seedInfo.exampleActionTraces ?? [];
  const customExamples = seedInfo.customSetupExamples ?? [];
  const rawQueryPlans = seedInfo.queryReplayPlans ?? [];
  if (rawTraces.length === 0 && customExamples.length === 0 && rawQueryPlans.length === 0) {
    return { prefixes: [], states: [], hydrateStates: [], hydrateTraces: [], queryReplays: [] };
  }

  const rawTracesAsCalls: ActionCallLike[][] = [];
  for (const steps of rawTraces) {
    const calls = executedStepsToActionCalls(steps, area, oracle, allowEnv);
    if (calls.length > 0) rawTracesAsCalls.push(calls);
  }

  const baseStates = collectSeedBaseStates(oracle, worldsHint);
  const seenPrefixes = new Map<string, { readonly key: string; readonly seq: ActionCallLike[]; isFull: boolean }>();
  const states: OracleStateLike[] = [];
  const seenStates = new Set<string>();

  const pushPrefix = (seq: ActionCallLike[], isFull: boolean): void => {
    const key = seq.map(c => `${c.action}:${oracle.serializeCanonJson(c.args)}`).join('|');
    const existing = seenPrefixes.get(key);
    if (existing !== undefined) {
      if (isFull) existing.isFull = true;
      return;
    }
    seenPrefixes.set(key, { key, seq, isFull });
  };

  for (const calls of rawTracesAsCalls) {
    pushPrefix(calls, true);
    if (calls.length >= 3) {
      for (let len = calls.length - 1; len >= 2; len--) {
        pushPrefix(calls.slice(0, len), false);
      }
    }
    for (const base of baseStates) {
      let cur = base;
      for (const rawCall of calls) {
        const eff = resolveActionCallForState(rawCall, cur, area, program, oracle.canonEq);
        if (!oracle.canRunAction(cur, eff)) break;
        try {
          const stepRes = oracle.stepAction(cur, eff);
          cur = stepRes.nextState;
          const sk = oracle.serializeCanonJson({ e: cur.entities, s: cur.state });
          if (!seenStates.has(sk)) {
            seenStates.add(sk);
            states.push(cur);
          }
        } catch {
          break;
        }
      }
      if (states.length >= 64) break;
    }
  }

  const hydrateStates: OracleStateLike[] = [];
  const seenHydrate = new Set<string>();
  const hydrateTraces: HydrateExampleTrace[] = [];
  const seenHydrateTraces = new Set<string>();
  const pushHydrate = (rs: RuntimeState): OracleStateLike | null => {
    try {
      const os = runtimeStateToOracleState(rs, area, program);
      if (hydrateStates.length < 64) {
        const hk = oracle.serializeCanonJson({ e: os.entities, s: os.state, i: os.imported ?? null });
        if (!seenHydrate.has(hk)) {
          seenHydrate.add(hk);
          hydrateStates.push(os);
        }
      }
      return os;
    } catch {
      return null;
    }
  };
  for (const ex of customExamples) {
    const initOs = pushHydrate(ex.initialState);
    if (initOs !== null && hydrateTraces.length < 64 && ex.steps.length > 0) {
      const calls = executedStepsToActionCalls(ex.steps, area, oracle, allowEnv);
      if (calls.length > 0) {
        const tk = oracle.serializeCanonJson({
          e: initOs.entities,
          s: initOs.state,
          i: initOs.imported ?? null,
          steps: calls.map(c => ({ a: c.action, args: c.args })),
        });
        if (!seenHydrateTraces.has(tk)) {
          seenHydrateTraces.add(tk);
          hydrateTraces.push({ initialState: initOs, steps: calls });
        }
      }
    }
    for (const rs of ex.reachedStates) pushHydrate(rs);
    if (hydrateStates.length >= 64 && hydrateTraces.length >= 64) break;
  }

  const queryReplays: ExampleQueryReplay[] = [];
  const seenQueryReplays = new Set<string>();
  for (const qp of rawQueryPlans) {
    if (queryReplays.length >= 128) break;
    const steps: OracleReplayStep[] = [];
    let envBlocked = false;
    for (const st of qp.steps) {
      if (st.kind === 'action') {
        if (!allowEnv && (oracle.ACTION_META[st.name]?.isEnv ?? false)) {
          envBlocked = true;
          break;
        }
        const callable = area.callables.get(st.name);
        if (callable === undefined) {
          envBlocked = true;
          break;
        }
        const args: Record<string, unknown> = {};
        for (let i = 0; i < callable.params.length; i++) {
          const p = callable.params[i]!;
          const v = st.argVals[i];
          if (v !== undefined) args[p.name] = canonValueToOracleArg(v, p.type);
        }
        steps.push({ kind: 'action', call: { action: st.name, args } });
      } else {
        const callable = area.callables.get(st.name);
        if (callable === undefined) continue;
        const args: Record<string, unknown> = {};
        for (let i = 0; i < callable.params.length; i++) {
          const p = callable.params[i]!;
          const v = st.argVals[i];
          if (v !== undefined) args[p.name] = canonValueToOracleArg(v, p.type);
        }
        steps.push({ kind: 'query', call: { query: st.name, args } });
      }
    }
    if (envBlocked || !steps.some(s => s.kind === 'query')) continue;
    let initOs: OracleStateLike | undefined;
    if (qp.hasCustomSetup) {
      if (qp.initialState === undefined) continue;
      try {
        initOs = runtimeStateToOracleState(qp.initialState, area, program);
      } catch {
        continue;
      }
    }
    const qk = oracle.serializeCanonJson({
      h: qp.hasCustomSetup,
      e: initOs?.entities ?? null,
      s: initOs?.state ?? null,
      i: initOs?.imported ?? null,
      steps: steps.map(s => (s.kind === 'action' ? { k: 'a', n: s.call.action, args: s.call.args } : { k: 'q', n: s.call.query, args: s.call.args })),
    });
    if (seenQueryReplays.has(qk)) continue;
    seenQueryReplays.add(qk);
    queryReplays.push({
      exampleName: qp.exampleName,
      hasCustomSetup: qp.hasCustomSetup,
      ...(initOs !== undefined ? { initialState: initOs } : {}),
      steps,
    });
  }

  const prefixEntries = [...seenPrefixes.values()];
  prefixEntries.sort((a, b) =>
    a.isFull !== b.isFull ? (a.isFull ? -1 : 1) : b.seq.length - a.seq.length || compareCodePoints(a.key, b.key),
  );
  return { prefixes: prefixEntries.slice(0, 64).map(e => e.seq), states: states.slice(0, 64), hydrateStates, hydrateTraces, queryReplays };
}

const UNIFORM_OFFSETS = Array.from({ length: 120 }, (_, i) => i) as [number, ...number[]];

/** Builds a candidate batch drawing uniformly across every runnable action without disabled-action rejections. */
export function buildAdaptiveCandidateBatchArb(
  oracle: OracleModuleLike,
  template: OracleStateLike,
  runnableActionNames: readonly string[],
  fallbackArb: fc.Arbitrary<ActionCallLike>,
): fc.Arbitrary<AdaptiveCandidateBatch> | null {
  const byName = oracle.arbActionByName;
  if (byName === undefined || runnableActionNames.length === 0) {
    return fallbackArb.map(c => ({ calls: [c], offset: 0 }));
  }

  const perAction: fc.Arbitrary<ActionCallLike>[] = [];
  for (const name of runnableActionNames) {
    if (oracle.canSampleAction?.[name]?.(template) === false) continue;
    const factory = byName[name];
    if (factory === undefined) continue;
    try {
      perAction.push(factory(template) as fc.Arbitrary<ActionCallLike>);
    } catch {
      // Imported atom/entity pool empty in this world; exclude safely.
    }
  }
  if (perAction.length === 0) {
    return null;
  }

  const repeat = perAction.length <= 4 ? 2 : 1;
  const tupleItems: fc.Arbitrary<ActionCallLike>[] = [];
  for (let r = 0; r < repeat; r++) tupleItems.push(...perAction);
  return fc.record({
    calls: fc.tuple(...(tupleItems as [fc.Arbitrary<ActionCallLike>, ...fc.Arbitrary<ActionCallLike>[]])),
    offset: fc.constantFrom(...UNIFORM_OFFSETS),
  });
}

/** Selects a uniformly enabled candidate call from `calls` without wrap-around bias onto low-index actions. */
export function pickFirstEnabledCall(
  calls: readonly ActionCallLike[],
  offset: number,
  state: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  oracle: OracleModuleLike,
): ActionCallLike | null {
  const enabled: ActionCallLike[] = [];
  for (const raw of calls) {
    const eff = resolveActionCallForState(raw, state, area, program, oracle.canonEq);
    if (oracle.canRunAction(state, eff)) enabled.push(eff);
  }
  if (enabled.length === 0) return null;
  return enabled[offset % enabled.length]!;
}

/**
 * Picks a runnable query prioritizing uncovered queries round-robin before falling back to `fallback`.
 * Returns the chosen `QueryCallLike` and the next cursor value.
 */
export function pickCoverageFirstQueryCall(params: {
  readonly tracker: QueryCoverageTracker;
  readonly cursor: number;
  readonly state: OracleStateLike;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly oracle: OracleModuleLike;
  readonly seed: number;
  readonly fallback?: QueryCallLike;
}): { readonly call: QueryCallLike | undefined; readonly nextCursor: number } {
  const { tracker, cursor, state, area, program, oracle, seed, fallback } = params;
  const byName = oracle.arbQueryByName;
  if (byName !== undefined && tracker.uncoveredCount > 0) {
    const pending = tracker.pendingQueries();
    for (let i = 0; i < pending.length; i++) {
      const idx = ((cursor + i) % pending.length + pending.length) % pending.length;
      const qn = pending[idx]!;
      if (oracle.canSampleQuery?.[qn]?.(state) === false) continue;
      const factory = byName[qn];
      if (factory === undefined) continue;
      try {
        const arb = factory(state) as fc.Arbitrary<QueryCallLike>;
        const samples = fc.sample(arb, { numRuns: 4, seed: seed + cursor + i + 1 });
        for (const raw of samples) {
          const eff = resolveQueryCallForState(raw, state, area, program, oracle.canonEq);
          if (oracle.canRunQuery?.(state, eff)) {
            return { call: eff, nextCursor: cursor + i + 1 };
          }
        }
      } catch {
        // Pool empty or precondition unsat in current state; try next uncovered query.
      }
    }
  }
  return { call: fallback, nextCursor: cursor };
}
