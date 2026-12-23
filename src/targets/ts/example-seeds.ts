import * as fc from 'fast-check';
import { resolveActionCallForState, type ActionCallLike, type OracleModuleLike, type OracleStateLike } from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import { verifyExamples } from '../../core/runtime/examples.ts';
import { createRuntimeInitialState } from '../../core/runtime/state.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType, type SemType } from '../../core/types.ts';

export interface AreaExampleSeeds {
  readonly prefixes: readonly (readonly ActionCallLike[])[];
  readonly states: readonly OracleStateLike[];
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

/**
 * Extracts passing `example` step prefixes and replayed oracle states for seeding fuzz runs.
 */
export function collectAreaExampleSeeds(
  area: AreaEnv,
  program: ProgramEnv,
  oracle: OracleModuleLike,
  allowEnv: boolean,
  worldsHint?: readonly OracleStateLike[],
): AreaExampleSeeds {
  const initRes = createRuntimeInitialState(area, program);
  if ('error' in initRes) return { prefixes: [], states: [] };

  const seedInfo = verifyExamples(area, program, [], initRes.state, { draft: true });
  const rawTraces = seedInfo.exampleActionTraces ?? [];
  if (rawTraces.length === 0) return { prefixes: [], states: [] };

  const rawTracesAsCalls: ActionCallLike[][] = [];
  for (const steps of rawTraces) {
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
    if (calls.length > 0) rawTracesAsCalls.push(calls);
  }

  const baseStates = collectSeedBaseStates(oracle, worldsHint);
  const seenPrefixes = new Set<string>();
  const prefixEntries: { readonly key: string; readonly seq: ActionCallLike[] }[] = [];
  const states: OracleStateLike[] = [];
  const seenStates = new Set<string>();

  const pushPrefix = (seq: ActionCallLike[]): void => {
    const key = seq.map(c => `${c.action}:${oracle.serializeCanonJson(c.args)}`).join('|');
    if (seenPrefixes.has(key)) return;
    seenPrefixes.add(key);
    prefixEntries.push({ key, seq });
  };

  for (const calls of rawTracesAsCalls) {
    pushPrefix(calls);
    if (calls.length >= 3) {
      for (let len = calls.length - 1; len >= 2; len--) {
        pushPrefix(calls.slice(0, len));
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
      if (states.length >= 24) break;
    }
  }

  prefixEntries.sort((a, b) => b.seq.length - a.seq.length || compareCodePoints(a.key, b.key));
  return { prefixes: prefixEntries.slice(0, 16).map(e => e.seq), states: states.slice(0, 24) };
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
