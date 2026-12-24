/**
 * Directed conditional-law search for `[pure]`, `[any]`, and `[reachable]` laws.
 *
 * - Extracts literal boundaries, thresholds (`c - 1`, `c`, `c + 1`), finite domains,
 *   empty containers, `none`/`some(...)`, and aliased vs distinct same-type pairs
 *   for `[pure]`/`[any]` laws, then continues with random exploration after the first hit.
 * - Uses bounded BFS with conjunct-progress priority frontier from fresh worlds
 *   (`stateOrigin: 'reached'`) for `[reachable]` laws; constructed worlds only on opt-in.
 */

import type { OracleModuleLike, OracleStateLike } from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { enumerateFiniteValues } from '../../core/eval/enumerate.ts';
import { UnresolvedHoleError, type CanonValue, type StateReaderHooks } from '../../core/eval/values.ts';
import type { IrArea, IrExpr, IrLaw } from '../../core/ir/types.ts';
import type { LawAntecedentPlan } from '../../core/law-coverage.ts';
import { checkValueMatchesType } from '../../core/runtime/state.ts';
import { resolveStringSamplePool } from '../../core/string-formats.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { canonValueToWire } from './codec-marshal.ts';
import { evalLawIrExpr, makeOracleStateHooks, sampleLawVarValues } from './eval-bridge.ts';
import {
  buildConjunctDetails,
  evalConjuncts,
  replayOracleTraceForLaw,
  searchReachableLawWitness,
  type ConjunctEval,
  type LawSearchResult,
} from './law-search-reachable.ts';

export { replayOracleTraceForLaw, searchReachableLawWitness, type LawSearchResult };

export interface AntecedentSeedHints {
  readonly ints: readonly bigint[];
  readonly decimals: readonly { readonly mantissa: bigint; readonly scale: number }[];
  readonly strings: readonly string[];
  readonly hasNone: boolean;
  readonly hasEmptyContainer: boolean;
  readonly eqPairs: readonly (readonly [string, string])[];
  readonly neqPairs: readonly (readonly [string, string])[];
  readonly fieldHints: ReadonlyMap<string, AntecedentSeedHints>;
}

interface MutableHints {
  ints: Set<string>;
  decimals: Map<string, { readonly mantissa: bigint; readonly scale: number }>;
  strings: Set<string>;
  hasNone: boolean;
  hasEmptyContainer: boolean;
  eqPairs: Map<string, readonly [string, string]>;
  neqPairs: Map<string, readonly [string, string]>;
  fieldHints: Map<string, MutableHints>;
}

const makeHints = (): MutableHints => ({
  ints: new Set(),
  decimals: new Map(),
  strings: new Set(),
  hasNone: false,
  hasEmptyContainer: false,
  eqPairs: new Map(),
  neqPairs: new Map(),
  fieldHints: new Map(),
});

function freezeHints(m: MutableHints): AntecedentSeedHints {
  const fieldHints = new Map<string, AntecedentSeedHints>();
  for (const [k, v] of m.fieldHints) fieldHints.set(k, freezeHints(v));
  return {
    ints: [...m.ints].map(s => BigInt(s)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    decimals: [...m.decimals.values()],
    strings: [...m.strings].sort(compareCodePoints),
    hasNone: m.hasNone,
    hasEmptyContainer: m.hasEmptyContainer,
    eqPairs: [...m.eqPairs.values()],
    neqPairs: [...m.neqPairs.values()],
    fieldHints,
  };
}

const unwrapExpr = (expr: IrExpr): IrExpr => {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur;
};

const addIntB = (t: MutableHints, v: bigint): void => {
  t.ints.add((v - 1n).toString());
  t.ints.add(v.toString());
  t.ints.add((v + 1n).toString());
};

const addDecB = (t: MutableHints, m: bigint, s: number): void => {
  for (const dm of [m - 1n, m, m + 1n]) t.decimals.set(`${dm}:${s}`, { mantissa: dm, scale: s });
};

function bucketFor(root: MutableHints, expr: IrExpr): MutableHints {
  const e = unwrapExpr(expr);
  if (e.kind !== 'field') return root;
  const ex = root.fieldHints.get(e.field) ?? makeHints();
  root.fieldHints.set(e.field, ex);
  return ex;
}

function walkSeeds(expr: IrExpr, out: MutableHints): void {
  const e = unwrapExpr(expr);
  switch (e.kind) {
    case 'int':
      addIntB(out, e.value);
      return;
    case 'decimal':
      addDecB(out, e.mantissa, e.scale);
      return;
    case 'string':
      out.strings.add(e.value);
      return;
    case 'none':
      out.hasNone = true;
      return;
    case 'list_lit':
    case 'set_lit':
      if (e.elements.length === 0) out.hasEmptyContainer = true;
      for (const el of e.elements) walkSeeds(el, out);
      return;
    case 'map_of':
      if (e.entries.length === 0 && e.comp === undefined) out.hasEmptyContainer = true;
      for (const en of e.entries) {
        walkSeeds(en.key, out);
        walkSeeds(en.value, out);
      }
      if (e.comp !== undefined) {
        walkSeeds(e.comp.key, out);
        walkSeeds(e.comp.value, out);
        walkSeeds(e.comp.iter, out);
        if (e.comp.where !== undefined) walkSeeds(e.comp.where, out);
      }
      return;
    case 'binary': {
      const l = unwrapExpr(e.left);
      const r = unwrapExpr(e.right);
      if ((e.op === '==' || e.op === '!=') && l.kind === 'local' && r.kind === 'local' && l.name !== r.name) {
        const pair: readonly [string, string] = compareCodePoints(l.name, r.name) <= 0 ? [l.name, r.name] : [r.name, l.name];
        (e.op === '==' ? out.eqPairs : out.neqPairs).set(`${pair[0]}\0${pair[1]}`, pair);
      }
      if (['==', '!=', '<', '<=', '>', '>='].includes(e.op)) {
        if (r.kind === 'int') addIntB(bucketFor(out, l), r.value);
        if (l.kind === 'int') addIntB(bucketFor(out, r), l.value);
        if (r.kind === 'decimal') addDecB(bucketFor(out, l), r.mantissa, r.scale);
        if (l.kind === 'decimal') addDecB(bucketFor(out, r), l.mantissa, l.scale);
        if (r.kind === 'string') bucketFor(out, l).strings.add(r.value);
        if (l.kind === 'string') bucketFor(out, r).strings.add(l.value);
      }
      walkSeeds(l, out);
      walkSeeds(r, out);
      return;
    }
    case 'unary':
      walkSeeds(e.operand, out);
      return;
    case 'field':
    case 'tuple_proj':
      walkSeeds(e.target, out);
      return;
    case 'if':
      walkSeeds(e.cond, out);
      walkSeeds(e.thenExpr, out);
      walkSeeds(e.elseExpr, out);
      return;
    case 'let':
      walkSeeds(e.value, out);
      walkSeeds(e.body, out);
      return;
    case 'call':
    case 'builtin':
      if (e.kind === 'builtin' && e.name === 'some') out.hasNone = true;
      for (const a of e.args) walkSeeds(a, out);
      return;
    case 'match':
      walkSeeds(e.scrutinee, out);
      for (const arm of e.arms) walkSeeds(arm.expr, out);
      return;
    case 'record_lit':
    case 'record_update':
      if (e.kind === 'record_update') walkSeeds(e.target, out);
      for (const f of e.fields) walkSeeds(f.value, out);
      return;
    case 'tuple_lit':
      for (const el of e.elements) walkSeeds(el, out);
      return;
    default:
      return;
  }
}

/** Extracts literal boundaries, empty containers, `none`/`some`, and aliasing hints from a law's antecedent. */
export function extractAntecedentSeeds(plan: LawAntecedentPlan): AntecedentSeedHints {
  const out = makeHints();
  for (const c of plan.conjuncts) walkSeeds(c.expr, out);
  return freezeHints(out);
}

function buildCandidates(
  vType: SemType,
  hints: AntecedentSeedHints,
  oracle: OracleModuleLike,
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  numRandom: number,
  seed: number,
): CanonValue[] {
  const u = unwrapType(vType);
  const hooks = makeOracleStateHooks(oracleState, area, program);
  const out: CanonValue[] = [];
  const seen = new Set<string>();
  const push = (v: CanonValue): void => {
    if (!checkValueMatchesType(v, vType, area, program, hooks).ok) return;
    const key = JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? { $int: val.toString() } : val));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(v);
    }
  };
  if (u.kind === 'int' || (u.kind === 'refined' && u.base === 'int')) {
    const min = u.kind === 'refined' ? BigInt(u.min) : undefined;
    const max = u.kind === 'refined' ? BigInt(u.max) : undefined;
    for (const v of [...hints.ints, 0n, 1n, -1n]) {
      if ((min === undefined || v >= min) && (max === undefined || v <= max)) push({ kind: 'int', value: v });
    }
  } else if (u.kind === 'decimal') {
    for (const d of hints.decimals) if (d.scale === u.scale) push({ kind: 'decimal', mantissa: d.mantissa, scale: u.scale });
    push({ kind: 'decimal', mantissa: 0n, scale: u.scale });
  } else if (u.kind === 'string' || (u.kind === 'refined' && u.base === 'string')) {
    const curated = u.kind === 'refined' ? resolveStringSamplePool(u) : undefined;
    if (curated !== undefined) {
      for (const s of [...curated, ...hints.strings]) push({ kind: 'string', value: s });
    } else {
      for (const s of [...hints.strings, '', 'a']) push({ kind: 'string', value: s });
    }
  } else if (u.kind === 'bool' || u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset') {
    const fin = enumerateFiniteValues(vType, area, program, { allowOpaqueLeaf: false, maxSize: 64 });
    if (fin !== null) for (const v of fin) push(v);
  } else if (u.kind === 'option') {
    push({ kind: 'option', value: null });
    for (const el of buildCandidates(u.elem, hints, oracle, oracleState, area, program, Math.min(numRandom, 8), seed))
      push({ kind: 'option', value: el });
  } else if (u.kind === 'list') {
    push({ kind: 'list', elements: [] });
    const elems = buildCandidates(u.elem, hints, oracle, oracleState, area, program, 4, seed);
    if (elems[0] !== undefined) push({ kind: 'list', elements: [elems[0]] });
  } else if (u.kind === 'set') push({ kind: 'set', elements: [] });
  else if (u.kind === 'map') push({ kind: 'map', entries: [] });
  else if (u.kind === 'record') {
    const cols = [...u.fields.entries()].map(([fn, ft]) => ({
      fn,
      vals: buildCandidates(ft, hints.fieldHints.get(fn) ?? hints, oracle, oracleState, area, program, 4, seed),
    }));
    if (cols.every(c => c.vals.length > 0)) {
      const maxLen = Math.min(12, Math.max(...cols.map(c => c.vals.length)));
      for (let i = 0; i < maxLen; i++) {
        push({
          kind: 'record',
          ...(u.name !== undefined ? { typeName: u.name } : {}),
          fields: cols.map(c => ({ name: c.fn, value: c.vals[i % c.vals.length]! })),
        });
      }
    }
  }
  for (const s of sampleLawVarValues(vType, oracle, oracleState, area, program, numRandom, seed)) push(s);
  return out;
}

/** Directed witness search for `[pure]` and `[any]` conditional laws (boundaries + aliasing + random tail). */
export function searchPureOrAnyLawWitness(params: {
  readonly irLaw: IrLaw;
  readonly plan: LawAntecedentPlan;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly oracle: OracleModuleLike;
  readonly states: readonly OracleStateLike[];
  readonly seed: number;
  readonly runs: number;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
}): LawSearchResult {
  const { irLaw, plan, irArea, area, program, oracle, seed, runs, callExternalFn } = params;
  const hints = extractAntecedentSeeds(plan);
  const vars: { readonly name: string; readonly type: SemType }[] = [];
  for (const q of irLaw.quantifiers) {
    if (q.kind === 'vars' && q.domainKind === 'type') for (const name of q.names) vars.push({ name, type: q.varType });
  }
  const evalsCount = Array.from({ length: plan.conjuncts.length }, () => 0);
  const hitsCount = Array.from({ length: plan.conjuncts.length }, () => 0);
  let attempts = 0;
  let guardHits = 0;
  let firstHitArgs: readonly unknown[] | undefined;
  let firstHitEnv: ReadonlyMap<string, CanonValue> | undefined;
  let firstHitState: OracleStateLike | undefined;
  const targetStates = params.states.length > 0 ? params.states : [oracle.createInitialState()];

  const tryCandidate = (st: OracleStateLike, vals: readonly CanonValue[]): LawSearchResult | null => {
    const env = new Map<string, CanonValue>();
    for (let i = 0; i < vars.length; i++) env.set(vars[i]!.name, vals[i]!);
    const hooks = makeOracleStateHooks(st, area, program, callExternalFn);
    attempts++;
    let conj: ConjunctEval;
    try {
      conj = evalConjuncts(plan, env, irArea, area, program, hooks);
    } catch (err) {
      if (err instanceof UnresolvedHoleError) return null;
      throw err;
    }
    for (let i = 0; i < plan.conjuncts.length; i++) {
      if (conj.evals[i]) evalsCount[i] = (evalsCount[i] ?? 0) + 1;
      if (conj.hits[i]) hitsCount[i] = (hitsCount[i] ?? 0) + 1;
    }
    if (!conj.fullHit) return null;
    guardHits++;
    const wireArgs = vals.map((v, i) => canonValueToWire(v, vars[i]!.type, {}, area, program));
    if (firstHitArgs === undefined) {
      firstHitArgs = wireArgs;
      firstHitEnv = new Map(env);
      firstHitState = st;
    }
    const cons = evalLawIrExpr(plan.consequentExpr, env, irArea, area, program, hooks);
    if (cons.kind === 'bool' && cons.value) return null;
    return {
      status: 'hit_failed',
      stateOrigin: 'constructed',
      seed,
      attempts,
      guardHits,
      conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
      witnessWireArgs: wireArgs,
      witnessEnv: env,
      counterexample: wireArgs,
      initialState: st,
      message: `Law "${irLaw.name}" failed consequent on witness`,
    };
  };

  const budget = Math.max(64, runs * 2);
  const st0 = targetStates[0]!;
  const pools = vars.map((v, i) =>
    buildCandidates(v.type, hints, oracle, st0, area, program, Math.min(24, Math.max(8, runs)), (seed + i * 31) | 0),
  );
  const hooks0 = makeOracleStateHooks(st0, area, program, callExternalFn);
  const parent = vars.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  for (const [a, b] of hints.eqPairs) {
    const ia = vars.findIndex(v => v.name === a);
    const ib = vars.findIndex(v => v.name === b);
    if (ia >= 0 && ib >= 0 && ia !== ib) {
      const [ra, rb] = [find(ia), find(ib)];
      if (ra !== rb) parent[ra < rb ? rb : ra] = ra < rb ? ra : rb;
    }
  }
  const eqMembers = new Map<number, number[]>();
  for (let i = 0; i < vars.length; i++) {
    const r = find(i);
    const list = eqMembers.get(r) ?? [];
    list.push(i);
    eqMembers.set(r, list);
  }
  const eqTarget = new Map<number, number>();
  const activeClassPools = new Map<number, CanonValue[]>();
  for (const [root, members] of eqMembers) {
    if (members.length < 2) continue;
    const seen = new Set<string>();
    const valid: CanonValue[] = [];
    for (const m of members)
      for (const v of pools[m]!) {
        if (!members.every(j => checkValueMatchesType(v, vars[j]!.type, area, program, hooks0).ok)) continue;
        const key = JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? { $int: val.toString() } : val));
        if (!seen.has(key)) {
          seen.add(key);
          valid.push(v);
        }
      }
    if (valid.length > 0) {
      activeClassPools.set(root, valid);
      for (const m of members) if (m !== root) eqTarget.set(m, root);
    }
  }

  if (vars.length === 0) {
    for (const st of targetStates.slice(0, Math.max(1, Math.min(runs, 16)))) {
      const fail = tryCandidate(st, []);
      if (fail !== null) return fail;
    }
  } else if (pools.every(p => p.length > 0)) {
    const maxPerVar = Math.max(2, Math.min(8, Math.ceil(Math.pow(budget, 1 / Math.max(1, vars.length - eqTarget.size)))));
    const trimmed = pools.map(p => p.slice(0, maxPerVar));
    const trimmedClass = new Map([...activeClassPools.entries()].map(([k, v]) => [k, v.slice(0, maxPerVar)]));
    let used = 0;
    const dfs = (idx: number, acc: CanonValue[]): LawSearchResult | null => {
      if (used >= budget) return null;
      if (idx === vars.length) {
        used++;
        return tryCandidate(st0, acc);
      }
      const aliasIdx = eqTarget.get(idx);
      if (aliasIdx !== undefined) {
        acc.push(acc[aliasIdx]!);
        const f = dfs(idx + 1, acc);
        acc.pop();
        return f;
      }
      for (const cand of trimmedClass.get(idx) ?? trimmed[idx]!) {
        acc.push(cand);
        const f = dfs(idx + 1, acc);
        acc.pop();
        if (f !== null) return f;
      }
      return null;
    };
    const fail = dfs(0, []);
    if (fail !== null) return fail;

    // Random exploration continues after first hit so bugs beyond the first witness are still caught.
    let rng = seed >>> 0 || 1;
    const nextIdx = (n: number): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng % n;
    };
    for (let r = 0; r < Math.max(16, runs); r++) {
      const st = targetStates[r % targetStates.length]!;
      const tuple: CanonValue[] = [];
      const aliasedDraw = r % 2 === 0;
      for (let i = 0; i < vars.length; i++) {
        const aliasIdx = eqTarget.get(i);
        if (aliasedDraw && aliasIdx !== undefined) tuple.push(tuple[aliasIdx]!);
        else {
          const src = aliasedDraw ? (activeClassPools.get(i) ?? pools[i]!) : pools[i]!;
          tuple.push(src[nextIdx(src.length)]!);
        }
      }
      const randFail = tryCandidate(st, tuple);
      if (randFail !== null) return randFail;
    }
  }

  return {
    status: firstHitArgs !== undefined ? 'hit_ok' : 'no_hit',
    stateOrigin: 'constructed',
    seed,
    attempts,
    guardHits,
    conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
    ...(firstHitArgs !== undefined ? { witnessWireArgs: firstHitArgs } : {}),
    ...(firstHitEnv !== undefined ? { witnessEnv: firstHitEnv } : {}),
    ...(firstHitState !== undefined ? { initialState: firstHitState } : {}),
  };
}
