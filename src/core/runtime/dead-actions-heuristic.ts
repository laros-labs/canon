/**
 * Pure Core heuristic helpers for bounded forward reachability (`W412`) in `dead-actions.ts`:
 * - Guard-equality hint extraction from `requires` and negated `refuse when` clauses
 * - Diverse entity-handle selection when pools exceed 4 live instances
 * - Deterministic pairwise / Latin-stride argument tuple sampling (avoids prefix starvation)
 * - Novelty scoring for prioritizing frontier states that unlock downstream relational chains
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { formatCanonValue, type CanonValue } from '../eval/values.ts';
import type { IrAction, IrExpr } from '../ir/types.ts';
import type { CallableEntry } from '../env.ts';
import type { RuntimeState } from './types.ts';

export interface GuardTargetAtom {
  readonly scope: 'entity' | 'state';
  readonly owner: string;
  readonly field: string;
  readonly valueKey: string;
}

export interface ActionGuardHints {
  readonly ints: ReadonlySet<bigint>;
  readonly strings: ReadonlySet<string>;
  readonly paramEnums: ReadonlyMap<string, ReadonlySet<string>>;
  readonly paramBools: ReadonlyMap<string, ReadonlySet<boolean>>;
  readonly targets: readonly GuardTargetAtom[];
}

function addToSetMap<K, V>(map: Map<K, Set<V>>, key: K, val: V): void {
  let set = map.get(key);
  if (set === undefined) {
    set = new Set<V>();
    map.set(key, set);
  }
  set.add(val);
}

function extractLiteralKey(
  expr: IrExpr,
): { readonly key: string; readonly kind: 'enum' | 'bool' | 'int' | 'string'; readonly raw: unknown } | null {
  if (expr.kind === 'bool') return { key: String(expr.value), kind: 'bool', raw: expr.value };
  if (expr.kind === 'int') return { key: String(expr.value), kind: 'int', raw: expr.value };
  if (expr.kind === 'string') return { key: JSON.stringify(expr.value), kind: 'string', raw: expr.value };
  if (expr.kind === 'ctor_ref' && expr.ctorKind === 'enum') {
    return { key: expr.memberOrVariant, kind: 'enum', raw: expr.memberOrVariant };
  }
  return null;
}

function extractEqualityTarget(
  lhs: IrExpr,
  rhs: IrExpr,
  paramNames: ReadonlySet<string>,
  paramEnums: Map<string, Set<string>>,
  paramBools: Map<string, Set<boolean>>,
  targets: GuardTargetAtom[],
): void {
  const lit = extractLiteralKey(rhs);
  if (lit === null) return;

  if (lhs.kind === 'local' && paramNames.has(lhs.name)) {
    if (lit.kind === 'enum') addToSetMap(paramEnums, lhs.name, lit.raw as string);
    else if (lit.kind === 'bool') addToSetMap(paramBools, lhs.name, lit.raw as boolean);
    return;
  }
  if (lhs.kind === 'state_field') {
    targets.push({ scope: 'state', owner: lhs.area ?? '', field: lhs.field, valueKey: lit.key });
    return;
  }
  if (lhs.kind === 'field' && lhs.target.type.kind === 'entity') {
    targets.push({ scope: 'entity', owner: lhs.target.type.name, field: lhs.field, valueKey: lit.key });
  }
}

/** Walks an IR guard expression (negated when coming from `refuse when`) to extract value & target hints. */
export function collectIrGuardEqualityHints(
  expr: IrExpr,
  negated: boolean,
  paramNames: ReadonlySet<string>,
  paramEnums: Map<string, Set<string>>,
  paramBools: Map<string, Set<boolean>>,
  targets: GuardTargetAtom[],
): void {
  switch (expr.kind) {
    case 'paren':
      collectIrGuardEqualityHints(expr.inner, negated, paramNames, paramEnums, paramBools, targets);
      return;
    case 'unary':
      if (expr.op === 'not') {
        collectIrGuardEqualityHints(expr.operand, !negated, paramNames, paramEnums, paramBools, targets);
      }
      return;
    case 'binary':
      if (expr.op === 'and' || expr.op === 'or') {
        collectIrGuardEqualityHints(expr.left, negated, paramNames, paramEnums, paramBools, targets);
        collectIrGuardEqualityHints(expr.right, negated, paramNames, paramEnums, paramBools, targets);
        return;
      }
      if ((expr.op === '==' && !negated) || (expr.op === '!=' && negated)) {
        extractEqualityTarget(expr.left, expr.right, paramNames, paramEnums, paramBools, targets);
        extractEqualityTarget(expr.right, expr.left, paramNames, paramEnums, paramBools, targets);
      }
      return;
    case 'field':
      if (expr.target.type.kind === 'entity' && expr.type.kind === 'bool') {
        targets.push({ scope: 'entity', owner: expr.target.type.name, field: expr.field, valueKey: negated ? 'false' : 'true' });
      }
      return;
    case 'state_field':
      if (expr.type.kind === 'bool') {
        targets.push({ scope: 'state', owner: expr.area ?? '', field: expr.field, valueKey: negated ? 'false' : 'true' });
      }
      return;
    case 'local':
      if (paramNames.has(expr.name) && expr.type.kind === 'bool') {
        addToSetMap(paramBools, expr.name, !negated);
      }
      return;
    default:
      return;
  }
}

/** Prioritizes parameter candidates matching guard-extracted enum/bool literals. */
export function prioritizeGuardedParamCandidates(
  paramName: string,
  values: readonly CanonValue[],
  hints: Pick<ActionGuardHints, 'paramEnums' | 'paramBools'>,
): readonly CanonValue[] {
  const prefEnums = hints.paramEnums.get(paramName);
  const prefBools = hints.paramBools.get(paramName);
  if ((prefEnums === undefined || prefEnums.size === 0) && (prefBools === undefined || prefBools.size === 0)) {
    return values;
  }
  const preferred: CanonValue[] = [];
  const rest: CanonValue[] = [];
  for (const v of values) {
    const isPref = (v.kind === 'enum' && prefEnums?.has(v.member) === true) || (v.kind === 'bool' && prefBools?.has(v.value) === true);
    if (isPref) preferred.push(v);
    else rest.push(v);
  }
  return preferred.length > 0 ? [...preferred, ...rest] : values;
}

/** Selects up to `maxHandles` live entity handles covering distinct field-value signatures first. */
export function selectDiverseEntityHandles(
  entityName: string,
  pool: { readonly live: ReadonlyMap<number, ReadonlyMap<string, CanonValue>> },
  maxHandles = 6,
): readonly CanonValue[] {
  const ids = [...pool.live.keys()].sort((a, b) => a - b);
  if (ids.length <= maxHandles) {
    return ids.map(id => ({ kind: 'handle' as const, entityKind: entityName, id }));
  }
  const chosen: number[] = [];
  const chosenSet = new Set<number>();
  const seenSigs = new Set<string>();
  // Pass 1: one representative per distinct field-value signature.
  for (const id of ids) {
    if (chosen.length >= maxHandles) break;
    const fields = pool.live.get(id)!;
    const sig = [...fields.keys()]
      .sort()
      .map(fn => `${fn}:${formatCanonValue(fields.get(fn)!)}`)
      .join(',');
    if (!seenSigs.has(sig)) {
      seenSigs.add(sig);
      chosen.push(id);
      chosenSet.add(id);
    }
  }
  // Pass 2: fill remaining slots deterministically by ascending ID.
  for (const id of ids) {
    if (chosen.length >= maxHandles) break;
    if (!chosenSet.has(id)) {
      chosen.push(id);
      chosenSet.add(id);
    }
  }
  return chosen.map(id => ({ kind: 'handle' as const, entityKind: entityName, id }));
}

function tupleKey(tuple: readonly CanonValue[]): string {
  return tuple.map(formatCanonValue).join('\u0001');
}

/**
 * Deterministic pairwise + Latin-stride covering tuple sampler.
 * Ensures every individual parameter variant and every `(param_i, param_j)` pair appears
 * early instead of stalling on lexicographic prefixes of `limit`.
 */
export function sampleActionArgTuples(perParam: readonly (readonly CanonValue[])[], limit: number): readonly (readonly CanonValue[])[] {
  const k = perParam.length;
  if (k === 0) return [[]];
  const out: CanonValue[][] = [];
  const seen = new Set<string>();

  const pushUnique = (indices: readonly number[]): boolean => {
    const t = indices.map((vi, pi) => perParam[pi]![vi]!);
    const key = tupleKey(t);
    if (seen.has(key)) return false;
    seen.add(key);
    out.push(t);
    return true;
  };

  // Pass 1: Latin diagonal sweep guaranteeing every candidate value of every param appears at least once.
  const maxLen = Math.max(...perParam.map(c => c.length));
  for (let d = 0; d < maxLen && out.length < limit; d++) {
    const idx = perParam.map((c, p) => (d + p) % c.length);
    pushUnique(idx);
  }

  // Pass 2: Pairwise covering across all `(i, j)` parameter pairs.
  for (let i = 0; i < k && out.length < limit; i++) {
    const ci = perParam[i]!;
    for (let j = i + 1; j < k && out.length < limit; j++) {
      const cj = perParam[j]!;
      for (let vi = 0; vi < ci.length && out.length < limit; vi++) {
        for (let vj = 0; vj < cj.length && out.length < limit; vj++) {
          const seed = vi * 3 + vj * 5;
          const idx = perParam.map((c, p) => (p === i ? vi : p === j ? vj : (seed + p) % c.length));
          pushUnique(idx);
        }
      }
    }
  }

  // Pass 3: Strided fill if pairwise coverage stayed under `limit`.
  for (let stride = 2; stride < limit * 2 && out.length < limit; stride++) {
    for (let s = 0; s < maxLen && out.length < limit; s++) {
      const idx = perParam.map((c, p) => (s + p * stride) % c.length);
      pushUnique(idx);
    }
  }
  return out;
}

export interface FrontierNoveltyTracker {
  readonly seenLiveEntities: Set<string>;
  readonly seenEntityFieldVals: Set<string>;
  readonly seenStateFieldVals: Set<string>;
  readonly targetAtomsByAction: ReadonlyMap<string, readonly GuardTargetAtom[]>;
}

/** Creates a novelty tracker initialized from the starting state and static action guard atoms. */
export function createFrontierNoveltyTracker(
  actions: readonly Extract<CallableEntry, { kind: 'action' }>[],
  hintsByName: ReadonlyMap<string, ActionGuardHints>,
  initialState: RuntimeState,
): FrontierNoveltyTracker {
  const targetAtomsByAction = new Map<string, readonly GuardTargetAtom[]>();
  for (const a of actions) {
    const h = hintsByName.get(a.name);
    if (h !== undefined && h.targets.length > 0) targetAtomsByAction.set(a.name, h.targets);
  }
  const tracker: FrontierNoveltyTracker = {
    seenLiveEntities: new Set(),
    seenEntityFieldVals: new Set(),
    seenStateFieldVals: new Set(),
    targetAtomsByAction,
  };
  scoreAndRecordStateNovelty(tracker, initialState, new Set());
  return tracker;
}

function atomMatchesState(atom: GuardTargetAtom, state: RuntimeState): boolean {
  if (atom.scope === 'state') {
    const sv = state.state.get(atom.field);
    return sv !== undefined && formatCanonValue(sv) === atom.valueKey;
  }
  const pool = state.entities.get(atom.owner);
  if (pool === undefined) return false;
  for (const fields of pool.live.values()) {
    const fv = fields.get(atom.field);
    if (fv !== undefined && formatCanonValue(fv) === atom.valueKey) return true;
  }
  return false;
}

/**
 * Scores a newly discovered state for frontier prioritization and records its newly observed features.
 * Higher score = higher priority:
 * - New live entity kind (`0 -> 1` instance): +100
 * - New `(Entity.field = enum/bool)` or `(state.field = enum/bool)`: +10 each
 * - Satisfies a target guard atom of a still-unenabled action: +4 per newly satisfied target
 */
export function scoreAndRecordStateNovelty(
  tracker: FrontierNoveltyTracker,
  state: RuntimeState,
  enabledActions: ReadonlySet<string>,
): number {
  let score = 0;
  for (const [entName, pool] of state.entities) {
    if (pool.live.size > 0 && !tracker.seenLiveEntities.has(entName)) {
      tracker.seenLiveEntities.add(entName);
      score += 100;
    }
    for (const fields of pool.live.values()) {
      for (const [fn, fv] of fields) {
        if (fv.kind === 'enum' || fv.kind === 'bool') {
          const key = `${entName}.${fn}=${formatCanonValue(fv)}`;
          if (!tracker.seenEntityFieldVals.has(key)) {
            tracker.seenEntityFieldVals.add(key);
            score += 10;
          }
        }
      }
    }
  }
  for (const [fn, fv] of state.state) {
    if (fv.kind === 'enum' || fv.kind === 'bool') {
      const key = `state.${fn}=${formatCanonValue(fv)}`;
      if (!tracker.seenStateFieldVals.has(key)) {
        tracker.seenStateFieldVals.add(key);
        score += 10;
      }
    }
  }
  for (const [actName, atoms] of tracker.targetAtomsByAction) {
    if (enabledActions.has(actName)) continue;
    for (const atom of atoms) {
      if (atomMatchesState(atom, state)) score += 4;
    }
  }
  return score;
}

/** Builds a guard-hint object for one action combining literal hints and guard equality atoms. */
export function collectActionGuardHintsFromIr(
  actionEntry: Extract<CallableEntry, { kind: 'action' }>,
  irAction: IrAction | undefined,
  ints: ReadonlySet<bigint>,
  strings: ReadonlySet<string>,
): ActionGuardHints {
  const paramNames = new Set(actionEntry.params.map(p => p.name));
  const paramEnums = new Map<string, Set<string>>();
  const paramBools = new Map<string, Set<boolean>>();
  const targets: GuardTargetAtom[] = [];
  if (irAction !== undefined) {
    for (const r of irAction.requires) {
      collectIrGuardEqualityHints(r, false, paramNames, paramEnums, paramBools, targets);
    }
    for (const pe of irAction.preEffects) {
      if (pe.kind === 'refuse') {
        collectIrGuardEqualityHints(pe.condition, true, paramNames, paramEnums, paramBools, targets);
      }
    }
  }
  return { ints, strings, paramEnums, paramBools, targets };
}
