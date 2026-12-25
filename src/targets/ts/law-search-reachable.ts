/**
 * Bounded BFS + conjunct-progress priority search for `[reachable]` conditional laws,
 * plus shared antecedent evaluation and trace replay helpers (split from `law-search.ts`).
 */

import type * as fc from 'fast-check';
import {
  buildFullPoolTemplateState,
  resolveActionCallForState,
  type ActionCallLike,
  type OracleModuleLike,
  type OracleStateLike,
} from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonValue, StateReaderHooks } from '../../core/eval/values.ts';
import type { IrArea, IrLaw } from '../../core/ir/types.ts';
import { classifyConjunctOutcome, type LawAntecedentPlan, type LawConjunctCoverageDetail } from '../../core/law-coverage.ts';
import type { StateOrigin } from '../../core/law-obligations.ts';
import { deserializeCanonJsonValue, type CanonicalTraceStep } from '../../core/runtime/witness-replay.ts';
import { makeActionTraceStep } from '../../core/runtime/witness-trace.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { evalLawIrExpr, makeOracleStateHooks } from './eval-bridge.ts';
import { collectAreaExampleSeeds } from './example-seeds.ts';
import { safeSample } from './runner-utils.ts';

export interface LawSearchResult {
  readonly status: 'hit_ok' | 'hit_failed' | 'no_hit';
  readonly stateOrigin: StateOrigin;
  readonly seed: number;
  readonly attempts: number;
  readonly guardHits: number;
  readonly conjuncts: readonly LawConjunctCoverageDetail[];
  readonly witnessWireArgs?: readonly unknown[];
  readonly witnessEnv?: ReadonlyMap<string, CanonValue>;
  readonly counterexample?: unknown;
  readonly trace?: readonly CanonicalTraceStep[];
  readonly guardStepIndex?: number;
  readonly initialState?: OracleStateLike;
  readonly message?: string;
}

export interface ConjunctEval {
  readonly fullHit: boolean;
  readonly score: number;
  readonly evals: readonly boolean[];
  readonly hits: readonly boolean[];
}

export function evalConjuncts(
  plan: LawAntecedentPlan,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooksPre: StateReaderHooks,
  hooksPost?: StateReaderHooks,
): ConjunctEval {
  const evals: boolean[] = [];
  const hits: boolean[] = [];
  let score = 0;
  for (const c of plan.conjuncts) {
    evals.push(true);
    const v = evalLawIrExpr(c.expr, env, irArea, area, program, hooksPre, hooksPost);
    const ok = v.kind === 'bool' && v.value;
    hits.push(ok);
    if (!ok) {
      while (evals.length < plan.conjuncts.length) {
        evals.push(false);
        hits.push(false);
      }
      return { fullHit: false, score, evals, hits };
    }
    score++;
  }
  return { fullHit: true, score, evals, hits };
}

export function buildConjunctDetails(
  plan: LawAntecedentPlan,
  attempts: number,
  evals: readonly number[],
  hits: readonly number[],
): LawConjunctCoverageDetail[] {
  return plan.conjuncts.map((c, i) => {
    const ev = evals[i] ?? 0;
    const h = hits[i] ?? 0;
    const code = classifyConjunctOutcome(attempts, ev, h);
    const status =
      code === 'conj_no_bindings'
        ? 'no_bindings'
        : code === 'conj_short_circuited'
          ? 'short_circuited'
          : code === 'conj_eval_false'
            ? 'always_false'
            : 'satisfied';
    return { text: c.text, span: c.span, hits: h, evals: ev, status };
  });
}

function collectEnabledCalls(
  state: OracleStateLike,
  oracle: OracleModuleLike,
  area: AreaEnv,
  program: ProgramEnv,
  allowEnv: boolean,
  seed: number,
  maxSteps: number,
): ActionCallLike[] {
  const out: ActionCallLike[] = [];
  const seen = new Set<string>();
  const add = (raw: ActionCallLike): void => {
    const mapped = resolveActionCallForState(raw, state, area, program, oracle.canonEq);
    if (!allowEnv && oracle.ACTION_META[mapped.action]?.isEnv === true) return;
    if (!oracle.canRunAction(state, mapped)) return;
    const key = `${mapped.action}:${oracle.serializeCanonJson(mapped.args)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(mapped);
    }
  };
  if (oracle.arbActionByName !== undefined) {
    for (const [ai, name] of Object.keys(oracle.arbActionByName).sort(compareCodePoints).entries()) {
      if (oracle.canSampleAction?.[name]?.(state) === false) continue;
      const fn = oracle.arbActionByName[name];
      if (fn === undefined) continue;
      try {
        for (const c of safeSample(fn(state) as fc.Arbitrary<ActionCallLike>, 6, (seed + ai * 17) | 0)) add(c);
      } catch {
        /* empty pool */
      }
    }
  }
  if (out.length === 0) {
    try {
      for (const c of safeSample(oracle.arbActionCall(state) as fc.Arbitrary<ActionCallLike>, 12, seed)) add(c);
    } catch {
      try {
        for (const c of safeSample(
          oracle.arbActionCall(buildFullPoolTemplateState(state, maxSteps)) as fc.Arbitrary<ActionCallLike>,
          12,
          seed,
        ))
          add(c);
      } catch {
        /* no actions */
      }
    }
  }
  return out;
}

/** Replays an action trace on the oracle to check whether `lawName`'s guard fired or failed. */
export function replayOracleTraceForLaw(
  oracle: OracleModuleLike,
  initialState: OracleStateLike,
  steps: readonly CanonicalTraceStep[],
  lawName: string,
): { readonly hitGuard: boolean; readonly failed: boolean; readonly guardStepIndex: number; readonly valid: boolean } {
  let cur = initialState;
  let mem = oracle.initLawMemory(cur);
  let hitGuard = false;
  let guardStepIndex = -1;
  const initHits: Record<string, number> = {};
  const initFail = oracle.checkInitialLaws(cur, mem, { hits: initHits });
  if ((initHits[lawName] ?? 0) > 0) {
    hitGuard = true;
    guardStepIndex = 0;
  }
  if (initFail !== null && initFail.law === lawName) return { hitGuard: true, failed: true, guardStepIndex: 0, valid: true };
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]!;
    const call: ActionCallLike = {
      action: st.action ?? '',
      args: (deserializeCanonJsonValue(st.args ?? {}) ?? {}) as Readonly<Record<string, unknown>>,
    };
    if (!oracle.canRunAction(cur, call)) return { hitGuard, failed: false, guardStepIndex, valid: false };
    const stepRes = oracle.stepAction(cur, call);
    const nextMem = oracle.advanceLawMemory(mem, stepRes.nextState);
    const stepHits: Record<string, number> = {};
    const fail = oracle.checkStepLaws(cur, call, stepRes.nextState, stepRes.outcome, nextMem, { hits: stepHits });
    if ((stepHits[lawName] ?? 0) > 0 && !hitGuard) {
      hitGuard = true;
      guardStepIndex = i;
    }
    if (fail !== null && fail.law === lawName) return { hitGuard: true, failed: true, guardStepIndex: i, valid: true };
    cur = stepRes.nextState;
    mem = nextMem;
  }
  return { hitGuard, failed: false, guardStepIndex, valid: true };
}

/**
 * Bounded BFS + conjunct-progress priority search for `[reachable]` conditional laws.
 * Searches fresh worlds (`stateOrigin: 'reached'`) first; skips mid-example `exRoots`
 * and constructed worlds when `supportsHydrate === false` so every witness replays from `init()`.
 */
export function searchReachableLawWitness(params: {
  readonly irLaw: IrLaw;
  readonly plan: LawAntecedentPlan;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly oracle: OracleModuleLike;
  readonly seed: number;
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly allowEnv: boolean;
  readonly supportsHydrate?: boolean;
  readonly allowConstructed?: boolean;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
}): LawSearchResult {
  const { irLaw, plan, irArea, area, program, oracle, seed, maxDepth, maxNodes, allowEnv, callExternalFn } = params;
  const allowHydrateRoots = params.supportsHydrate !== false;
  const evalsCount = Array.from({ length: plan.conjuncts.length }, () => 0);
  const hitsCount = Array.from({ length: plan.conjuncts.length }, () => 0);
  let attempts = 0;

  const scoreConj = (pre: OracleStateLike, next: OracleStateLike): ConjunctEval => {
    attempts++;
    try {
      const r = evalConjuncts(
        plan,
        new Map(),
        irArea,
        area,
        program,
        makeOracleStateHooks(pre, area, program, callExternalFn),
        makeOracleStateHooks(next, area, program, callExternalFn),
      );
      for (let i = 0; i < plan.conjuncts.length; i++) {
        if (r.evals[i]) evalsCount[i] = (evalsCount[i] ?? 0) + 1;
        if (r.hits[i]) hitsCount[i] = (hitsCount[i] ?? 0) + 1;
      }
      return r;
    } catch {
      return { fullHit: false, score: 0, evals: plan.conjuncts.map(() => false), hits: plan.conjuncts.map(() => false) };
    }
  };

  interface Node {
    root: OracleStateLike;
    state: OracleStateLike;
    mem: readonly boolean[];
    trace: readonly CanonicalTraceStep[];
    score: number;
    depth: number;
    seq: number;
  }
  const cmpNode = (a: Node, b: Node): number =>
    b.score !== a.score ? b.score - a.score : a.depth !== b.depth ? a.depth - b.depth : a.seq - b.seq;
  const heapPush = (heap: Node[], item: Node): void => {
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (cmpNode(heap[i]!, heap[p]!) >= 0) break;
      const tmp = heap[p]!;
      heap[p] = heap[i]!;
      heap[i] = tmp;
      i = p;
    }
  };
  const heapPop = (heap: Node[]): Node => {
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = (i << 1) + 1;
        const r = l + 1;
        let best = i;
        if (l < heap.length && cmpNode(heap[l]!, heap[best]!) < 0) best = l;
        if (r < heap.length && cmpNode(heap[r]!, heap[best]!) < 0) best = r;
        if (best === i) break;
        const tmp = heap[i]!;
        heap[i] = heap[best]!;
        heap[best] = tmp;
        i = best;
      }
    }
    return top;
  };
  const runBfs = (roots: readonly OracleStateLike[], origin: StateOrigin, extraNodes: readonly Node[] = []): LawSearchResult | null => {
    const visited = new Set<string>();
    const frontier: Node[] = [];
    let seq = 0;
    for (const root of roots) {
      const key = oracle.serializeCanonJson(root);
      if (visited.has(key)) continue;
      visited.add(key);
      const mem0 = oracle.initLawMemory(root);
      const initHits: Record<string, number> = {};
      const initFail = oracle.checkInitialLaws(root, mem0, { hits: initHits });
      const initScore = scoreConj(root, root);
      if (initFail !== null && initFail.law === irLaw.name) {
        return {
          status: 'hit_failed',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [],
          initialState: root,
          counterexample: initFail.witness,
          message: `Reachable law "${irLaw.name}" failed at initial state`,
        };
      }
      if ((initHits[irLaw.name] ?? 0) > 0) {
        return {
          status: 'hit_ok',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [],
          initialState: root,
        };
      }
      heapPush(frontier, { root, state: root, mem: mem0, trace: [], score: initScore.score, depth: 0, seq: seq++ });
    }
    for (const node of extraNodes) {
      const key = oracle.serializeCanonJson(node.state);
      if (visited.has(key)) continue;
      visited.add(key);
      heapPush(frontier, { ...node, seq: seq++ });
    }
    let expanded = 0;
    while (frontier.length > 0 && expanded < maxNodes) {
      const node = heapPop(frontier);
      if (node.depth >= maxDepth) continue;
      expanded++;
      for (const call of collectEnabledCalls(node.state, oracle, area, program, allowEnv, (seed + expanded * 131) | 0, maxDepth)) {
        let stepRes;
        try {
          stepRes = oracle.stepAction(node.state, call);
        } catch {
          continue;
        }
        const nextMem = oracle.advanceLawMemory(node.mem, stepRes.nextState);
        const nextTrace = [...node.trace, makeActionTraceStep(call)];
        const stepHits: Record<string, number> = {};
        const stepFail = oracle.checkStepLaws(node.state, call, stepRes.nextState, stepRes.outcome, nextMem, { hits: stepHits });
        const conj = scoreConj(node.state, stepRes.nextState);
        if (stepFail !== null && stepFail.law === irLaw.name) {
          return {
            status: 'hit_failed',
            stateOrigin: origin,
            seed,
            attempts,
            guardHits: 1,
            conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
            trace: nextTrace,
            guardStepIndex: nextTrace.length - 1,
            initialState: node.root,
            counterexample: stepFail.witness,
            message: `Reachable law "${irLaw.name}" failed after ${nextTrace.length} step(s)`,
          };
        }
        if ((stepHits[irLaw.name] ?? 0) > 0) {
          return {
            status: 'hit_ok',
            stateOrigin: origin,
            seed,
            attempts,
            guardHits: 1,
            conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
            trace: nextTrace,
            guardStepIndex: nextTrace.length - 1,
            initialState: node.root,
          };
        }
        const sk = oracle.serializeCanonJson(stepRes.nextState);
        if (!visited.has(sk) && visited.size < maxNodes * 4) {
          visited.add(sk);
          heapPush(frontier, {
            root: node.root,
            state: stepRes.nextState,
            mem: nextMem,
            trace: nextTrace,
            score: Math.max(node.score, conj.score),
            depth: node.depth + 1,
            seq: seq++,
          });
        }
      }
    }
    return null;
  };

  const freshRoots: OracleStateLike[] = [oracle.createInitialState()];
  const freshImportedRoots: OracleStateLike[] = [];
  if (allowHydrateRoots && area.transitiveReadsAreas.size > 0) {
    const baseLocal = freshRoots[0]!;
    for (const w of safeSample(oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>, 4, seed)) {
      freshImportedRoots.push({
        ...baseLocal,
        atoms: w.atoms,
        ...(w.atomFields !== undefined ? { atomFields: w.atomFields } : {}),
        ...(w.imported !== undefined ? { imported: w.imported } : {}),
      });
    }
  }
  const replayStepsFromRoot = (
    root: OracleStateLike,
    steps: readonly ActionCallLike[],
    origin: StateOrigin,
    outNodes: Node[],
    checkInitial = false,
  ): LawSearchResult | null => {
    let curState = root;
    let curMem = oracle.initLawMemory(root);
    if (checkInitial) {
      const initHits: Record<string, number> = {};
      const initFail = oracle.checkInitialLaws(root, curMem, { hits: initHits });
      scoreConj(root, root);
      if (initFail !== null && initFail.law === irLaw.name) {
        return {
          status: 'hit_failed',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [],
          initialState: root,
          counterexample: initFail.witness,
          message: `Reachable law "${irLaw.name}" failed at initial state`,
        };
      }
      if ((initHits[irLaw.name] ?? 0) > 0) {
        return {
          status: 'hit_ok',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [],
          initialState: root,
        };
      }
    }
    const curTrace: CanonicalTraceStep[] = [];
    for (const rawCall of steps) {
      if (!allowEnv && oracle.ACTION_META[rawCall.action]?.isEnv === true) break;
      const call = resolveActionCallForState(rawCall, curState, area, program, oracle.canonEq);
      if (!oracle.canRunAction(curState, call)) break;
      let stepRes;
      try {
        stepRes = oracle.stepAction(curState, call);
      } catch {
        break;
      }
      const nextMem = oracle.advanceLawMemory(curMem, stepRes.nextState);
      curTrace.push(makeActionTraceStep(call));
      const stepHits: Record<string, number> = {};
      const stepFail = oracle.checkStepLaws(curState, call, stepRes.nextState, stepRes.outcome, nextMem, { hits: stepHits });
      const conj = scoreConj(curState, stepRes.nextState);
      if (stepFail !== null && stepFail.law === irLaw.name) {
        return {
          status: 'hit_failed',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [...curTrace],
          guardStepIndex: curTrace.length - 1,
          initialState: root,
          counterexample: stepFail.witness,
          message: `Reachable law "${irLaw.name}" failed after ${curTrace.length} step(s)`,
        };
      }
      if ((stepHits[irLaw.name] ?? 0) > 0) {
        return {
          status: 'hit_ok',
          stateOrigin: origin,
          seed,
          attempts,
          guardHits: 1,
          conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
          trace: [...curTrace],
          guardStepIndex: curTrace.length - 1,
          initialState: root,
        };
      }
      curState = stepRes.nextState;
      curMem = nextMem;
      outNodes.push({ root, state: curState, mem: curMem, trace: [...curTrace], score: conj.score, depth: curTrace.length, seq: 0 });
    }
    return null;
  };

  const exSeeds = collectAreaExampleSeeds(area, program, oracle, allowEnv, freshRoots);
  const prefixNodes: Node[] = [];
  const initRoot = freshRoots[0]!;
  for (const prefix of exSeeds.prefixes) {
    const hit = replayStepsFromRoot(initRoot, prefix, 'reached', prefixNodes, false);
    if (hit !== null) return hit;
  }
  const reached = runBfs(allowHydrateRoots ? [...freshRoots, ...exSeeds.states] : freshRoots, 'reached', prefixNodes);
  if (reached !== null) return reached;
  if (allowHydrateRoots) {
    const hydratePrefixNodes: Node[] = [];
    for (const ht of exSeeds.hydrateTraces) {
      const hit = replayStepsFromRoot(ht.initialState, ht.steps, 'constructed', hydratePrefixNodes, true);
      if (hit !== null) return hit;
    }
    if (params.allowConstructed === true) {
      const built = safeSample(oracle.arbValidWorld() as fc.Arbitrary<OracleStateLike>, 8, seed);
      const constructedRoots = [...exSeeds.hydrateStates, ...freshImportedRoots, ...built];
      if (constructedRoots.length > 0 || hydratePrefixNodes.length > 0) {
        const cRes = runBfs(constructedRoots, 'constructed', hydratePrefixNodes);
        if (cRes !== null) return cRes;
      }
    }
  }
  return {
    status: 'no_hit',
    stateOrigin: 'reached',
    seed,
    attempts,
    guardHits: 0,
    conjuncts: buildConjunctDetails(plan, attempts, evalsCount, hitsCount),
  };
}
