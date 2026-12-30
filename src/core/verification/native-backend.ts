/**
 * Default `'native'` {@link VerificationBackend} wrapping Canon's built-in Maranget decision
 * checker, finite domain enumerator, evaluator, and bounded BFS trace explorer.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import {
  beginDecisionCheck,
  enumerateDecisionDomain,
  forEachTuple,
  MAX_PRODUCT_DOMAIN,
} from '../decision/common.ts';
import { checkGridDecision } from '../decision/grid.ts';
import { checkMatchWithMaranget } from '../decision/maranget-witness.ts';
import { checkMatchDecision } from '../decision/match.ts';
import { checkRuleDecision } from '../decision/rule.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { enumerateFiniteValues, evalIrExpr, type CanonValue } from '../evaluator.ts';
import { buildActionArgTuples } from '../runtime/dead-actions.ts';
import { checkValueMatchesType, createRuntimeInitialState } from '../runtime/state.ts';
import { runRuntimeAction } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import { GRID_SET_ELEM_MAX_CARDINALITY, unwrapType } from '../types.ts';
import {
  makeProvedVerdict,
  makeUnknownVerdict,
  makeWitnessVerdict,
  VERIFICATION_CAPABILITY_MEMBERS,
  type CheckDecisionQuestion,
  type ProvePureQuestion,
  type ReachTraceQuestion,
  type SolveGuardQuestion,
  type SolverVerdict,
  type VerificationBackend,
  type VerificationCapability,
  type VerificationQuestion,
  type VerificationTraceStep,
} from './types.ts';

const DEFAULT_PURE_MAX_CANDIDATES = 4_096;
const DEFAULT_BFS_MAX_STEPS = 4;
const DEFAULT_BFS_MAX_NODES = 128;

/**
 * Checks whether a clean (`diags.length === 0`) native decision run actually performed
 * an exhaustive finite/symbolic proof rather than skipping due to a prior error or relying
 * on an unverified syntactic `by priority` catch-all.
 */
function unverifiedCleanDecisionReason(q: CheckDecisionQuestion): string | null {
  const existing = q.existingDiagnostics ?? [];
  if (q.target.kind === 'grid') {
    const decl = q.target.decl;
    if (beginDecisionCheck(decl.span, q.area, existing) === null) return 'Skipped due to prior error in span.';
    const entry = q.area.callables.get(decl.name.name);
    if (entry === undefined || entry.kind !== 'grid' || entry.params.length === 0 || decl.rows.length === 0) {
      return 'Empty or unresolved grid declaration.';
    }
    return null;
  }
  if (q.target.kind === 'rule') {
    const decl = q.target.decl;
    if (decl.body.kind !== 'cases') return 'Non-cases rule declaration.';
    if (beginDecisionCheck(decl.span, q.area, existing) === null) return 'Skipped due to prior error in span.';
    const entry = q.area.callables.get(decl.name.name);
    if (entry === undefined || entry.kind !== 'rule') return 'Unresolved rule declaration.';
    if (entry.purity !== 'pure') {
      return `StateReader rule "${decl.name.name}" passed via syntactic by-priority otherwise fallback (not exhaustively verified).`;
    }
    let product = 1;
    for (const p of entry.params) {
      const vals = enumerateFiniteValues(p.type, q.area, q.program, { maxSize: MAX_PRODUCT_DOMAIN });
      if (vals === null) return `Non-finite rule "${decl.name.name}" passed via syntactic by-priority otherwise fallback.`;
      product *= vals.length;
      if (product > MAX_PRODUCT_DOMAIN) {
        return `Oversized rule "${decl.name.name}" passed via syntactic by-priority otherwise fallback.`;
      }
    }
    return null;
  }
  const { expr, scrutineeType, area } = q.target.match;
  if (beginDecisionCheck(expr.span, area, existing) === null) return 'Skipped due to prior error in span.';
  const rawDomain = enumerateDecisionDomain(scrutineeType, area, q.program, GRID_SET_ELEM_MAX_CARDINALITY, true);
  const domain = rawDomain !== null && rawDomain.length === 1 && rawDomain[0]!.kind === 'opaque' ? null : rawDomain;
  if (domain === null) {
    const sym = checkMatchWithMaranget(
      scrutineeType,
      expr.arms.map(a => a.pattern),
      expr.byPriority,
      area,
      q.program,
      GRID_SET_ELEM_MAX_CARDINALITY,
    );
    if (sym === null) {
      return 'Non-finite match passed via syntactic by-priority wildcard fallback (not exhaustively verified).';
    }
  }
  return null;
}

function classifyNativeDecisionResult(q: CheckDecisionQuestion, diags: readonly Diagnostic[]): SolverVerdict {
  if (diags.length === 0) {
    const unverified = unverifiedCleanDecisionReason(q);
    if (unverified !== null) {
      return makeUnknownVerdict('native', 'unsupported_fragment', {
        fallbackDiagnostics: [],
        detail: unverified,
      });
    }
    return makeProvedVerdict('native', { tag: 'exhaustive_finite' });
  }
  const hasViolation = diags.some(d => d.code === 'E302' || d.code === 'E303' || d.code === 'E304');
  if (hasViolation) {
    const first = diags.find(d => d.code === 'E302' || d.code === 'E303' || d.code === 'E304')!;
    const decisionKind = first.code === 'E302' ? 'uncovered' : first.code === 'E303' ? 'overlap' : 'dead_clause';
    return makeWitnessVerdict('native', {
      kind: 'ir_binding',
      bindings: {},
      decisionKind,
      diagnostics: diags,
    });
  }
  const hasBudgetOverflow = diags.some(
    d => d.code === 'E306' && (d.message.includes(`exceeds ${MAX_PRODUCT_DOMAIN}`) || d.message.includes('non-finite or unbounded')),
  );
  return makeUnknownVerdict('native', hasBudgetOverflow ? 'budget_exhausted' : 'unsupported_fragment', {
    fallbackDiagnostics: diags,
    detail: diags[0]?.message,
  });
}

function runNativeCheckDecision(q: CheckDecisionQuestion): SolverVerdict {
  const diags: Diagnostic[] = [];
  const existing = q.existingDiagnostics ?? [];
  if (q.target.kind === 'grid') {
    checkGridDecision(q.target.decl, q.area, q.program, existing, diags);
  } else if (q.target.kind === 'rule') {
    checkRuleDecision(q.target.decl, q.area, q.program, existing, diags);
  } else {
    checkMatchDecision(q.target.match, q.program, existing, diags);
  }
  return classifyNativeDecisionResult(q, diags);
}

interface EnumeratedQuantifiers {
  readonly status: 'ok';
  readonly names: readonly string[];
  readonly domains: readonly (readonly CanonValue[])[];
}

function enumerateLawQuantifiers(
  q: ProvePureQuestion | SolveGuardQuestion,
): EnumeratedQuantifiers | { readonly status: 'budget_exhausted' | 'unsupported_fragment'; readonly detail: string } {
  const requestedMax = q.budget?.maxCandidates ?? DEFAULT_PURE_MAX_CANDIDATES;
  const maxCandidates = Math.max(1, Math.min(requestedMax, MAX_PRODUCT_DOMAIN));
  const names: string[] = [];
  const domains: (readonly CanonValue[])[] = [];
  let product = 1;

  for (const item of q.law.quantifiers) {
    if (item.kind !== 'vars' || item.domainKind !== 'type') {
      return { status: 'unsupported_fragment', detail: `Law "${q.law.name}" uses non-value quantifier.` };
    }
    let vals = enumerateFiniteValues(item.varType, q.area, q.program, { maxSize: maxCandidates });
    if (vals === null) {
      const u = unwrapType(item.varType);
      if (u.kind === 'refined' && u.base === 'int' && u.min !== undefined && u.max !== undefined) {
        const span = u.max - u.min + 1;
        if (span > maxCandidates) {
          return {
            status: 'budget_exhausted',
            detail: `Law "${q.law.name}" refined Int domain (${span}) exceeds budget (${maxCandidates}).`,
          };
        }
        const out: CanonValue[] = [];
        for (let n = u.min; n <= u.max; n++) {
          const cand: CanonValue = { kind: 'int', value: BigInt(n) };
          if (item.varType.kind === 'refined_alias') {
            if (!checkValueMatchesType(cand, item.varType, q.area, q.program).ok) continue;
          }
          out.push(cand);
        }
        vals = out;
      }
    }
    if (vals === null) {
      return { status: 'unsupported_fragment', detail: `Law "${q.law.name}" quantifier domain is not finitely enumerable.` };
    }
    for (const name of item.names) {
      product *= Math.max(1, vals.length);
      if (product > maxCandidates) {
        return {
          status: 'budget_exhausted',
          detail: `Law "${q.law.name}" finite domain product (${product}) exceeds budget (${maxCandidates}).`,
        };
      }
      names.push(name);
      domains.push(vals);
    }
  }
  return { status: 'ok', names, domains };
}

function evalBindingsMap(names: readonly string[], tuple: readonly CanonValue[]): Map<string, CanonValue> {
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < names.length; i++) env.set(names[i]!, tuple[i]!);
  return env;
}

function recordFromTuple(names: readonly string[], tuple: readonly CanonValue[]): Readonly<Record<string, CanonValue>> {
  const out: Record<string, CanonValue> = {};
  for (let i = 0; i < names.length; i++) out[names[i]!] = tuple[i]!;
  return out;
}

function runNativeProvePure(q: ProvePureQuestion): SolverVerdict {
  if (q.law.mode !== 'pure') {
    return makeUnknownVerdict('native', 'unsupported_fragment', {
      detail: `prove_pure requires a [pure] law; "${q.law.name}" is [${q.law.mode}].`,
    });
  }
  const enumerated = enumerateLawQuantifiers(q);
  if (enumerated.status !== 'ok') {
    return makeUnknownVerdict('native', enumerated.status, { detail: enumerated.detail });
  }
  if (enumerated.names.length === 0) {
    try {
      const env = new Map<string, CanonValue>();
      if (q.law.where !== undefined) {
        const w = evalIrExpr(q.law.where, env, q.irArea, q.area, q.program, undefined, 0, undefined, { kind: 'bool' });
        if (w.kind === 'bool' && !w.value) return makeProvedVerdict('native', { tag: 'exhaustive_finite' });
      }
      const b = evalIrExpr(q.law.body, env, q.irArea, q.area, q.program, undefined, 0, undefined, { kind: 'bool' });
      if (b.kind === 'bool' && !b.value) {
        return makeWitnessVerdict('native', { kind: 'ir_binding', bindings: {} });
      }
      return b.kind === 'bool'
        ? makeProvedVerdict('native', { tag: 'exhaustive_finite' })
        : makeUnknownVerdict('native', 'unsupported_fragment');
    } catch (err) {
      return makeUnknownVerdict('native', 'unsupported_fragment', {
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let foundCounterexample: Readonly<Record<string, CanonValue>> | undefined;
  let evalError: string | undefined;

  const completed = forEachTuple(enumerated.domains, tuple => {
    const env = evalBindingsMap(enumerated.names, tuple);
    try {
      if (q.law.where !== undefined) {
        const w = evalIrExpr(q.law.where, env, q.irArea, q.area, q.program, undefined, 0, undefined, { kind: 'bool' });
        if (w.kind === 'bool' && !w.value) return;
      }
      const b = evalIrExpr(q.law.body, env, q.irArea, q.area, q.program, undefined, 0, undefined, { kind: 'bool' });
      if (b.kind !== 'bool') {
        evalError = `Law "${q.law.name}" did not evaluate to Bool.`;
        return false;
      }
      if (!b.value) {
        foundCounterexample = recordFromTuple(enumerated.names, tuple);
        return false;
      }
    } catch (err) {
      evalError = err instanceof Error ? err.message : String(err);
      return false;
    }
  });

  if (evalError !== undefined) {
    return makeUnknownVerdict('native', 'unsupported_fragment', { detail: evalError });
  }
  if (foundCounterexample !== undefined) {
    return makeWitnessVerdict('native', { kind: 'ir_binding', bindings: foundCounterexample });
  }
  if (!completed) {
    return makeUnknownVerdict('native', 'budget_exhausted', {
      detail: `Law "${q.law.name}" finite tuple enumeration exceeded MAX_PRODUCT_DOMAIN (${MAX_PRODUCT_DOMAIN}).`,
    });
  }
  return makeProvedVerdict('native', { tag: 'exhaustive_finite' });
}

function runNativeSolveGuard(q: SolveGuardQuestion): SolverVerdict {
  if (q.law.mode === 'reachable') {
    return makeUnknownVerdict('native', 'unsupported_fragment', {
      detail: `solve_guard handles pure/value guards; use reach_trace for reachable law "${q.law.name}".`,
    });
  }
  const enumerated = enumerateLawQuantifiers(q);
  if (enumerated.status !== 'ok') {
    return makeUnknownVerdict('native', enumerated.status, { detail: enumerated.detail });
  }
  const conjuncts = q.obligation.conjuncts;
  const checkEnv = (env: ReadonlyMap<string, CanonValue>): boolean | 'error' => {
    try {
      for (const conj of conjuncts) {
        const v = evalIrExpr(conj.expr, env, q.irArea, q.area, q.program, undefined, 0, undefined, { kind: 'bool' });
        if (v.kind !== 'bool') return 'error';
        if (!v.value) return false;
      }
      return true;
    } catch {
      return 'error';
    }
  };

  if (enumerated.names.length === 0) {
    const ok = checkEnv(new Map());
    if (ok === 'error') return makeUnknownVerdict('native', 'unsupported_fragment');
    return ok
      ? makeWitnessVerdict('native', { kind: 'ir_binding', bindings: {} })
      : makeProvedVerdict('native', { tag: 'exhaustive_finite' }, 'Guard unsatisfiable over empty quantifier set.');
  }

  let witness: Readonly<Record<string, CanonValue>> | undefined;
  let hadError = false;
  const completed = forEachTuple(enumerated.domains, tuple => {
    const ok = checkEnv(evalBindingsMap(enumerated.names, tuple));
    if (ok === 'error') {
      hadError = true;
      return false;
    }
    if (ok) {
      witness = recordFromTuple(enumerated.names, tuple);
      return false;
    }
  });
  if (hadError) return makeUnknownVerdict('native', 'unsupported_fragment');
  if (witness !== undefined) return makeWitnessVerdict('native', { kind: 'ir_binding', bindings: witness });
  if (!completed) {
    return makeUnknownVerdict('native', 'budget_exhausted', {
      detail: `Guard search for "${q.law.name}" exceeded MAX_PRODUCT_DOMAIN (${MAX_PRODUCT_DOMAIN}).`,
    });
  }
  return makeProvedVerdict('native', { tag: 'exhaustive_finite' }, 'No finite binding satisfies guard.');
}

function evalStateGuard(q: ReachTraceQuestion, state: RuntimeState): boolean | 'error' {
  const hooks = makeStateReaderHooks(state, q.area);
  const env = new Map<string, CanonValue>();
  try {
    for (const conj of q.obligation.conjuncts) {
      const v = evalIrExpr(conj.expr, env, q.irArea, q.area, q.program, undefined, 0, hooks, { kind: 'bool' });
      if (v.kind !== 'bool') return 'error';
      if (!v.value) return false;
    }
    return true;
  } catch {
    return 'error';
  }
}

function runNativeReachTrace(q: ReachTraceQuestion): SolverVerdict {
  if (q.law.quantifiers.length > 0) {
    return makeUnknownVerdict('native', 'unsupported_fragment', {
      detail: `Native reach_trace fast path supports unquantified state guards; "${q.law.name}" has quantifiers.`,
    });
  }
  const initState =
    q.initialState !== undefined
      ? ({ state: q.initialState } as const)
      : createRuntimeInitialState(q.area, q.program);
  if ('error' in initState) {
    return makeUnknownVerdict('native', 'unsupported_fragment', { detail: initState.error.message });
  }
  const maxSteps = q.maxSteps ?? q.budget?.maxSteps ?? DEFAULT_BFS_MAX_STEPS;
  const maxNodes = q.budget?.maxCandidates ?? DEFAULT_BFS_MAX_NODES;

  const initHit = evalStateGuard(q, initState.state);
  if (initHit === 'error') return makeUnknownVerdict('native', 'unsupported_fragment');
  if (initHit) return makeWitnessVerdict('native', { kind: 'action_trace', steps: [] });

  const actions = [...q.area.callables.values()].filter(
    (c): c is Extract<typeof c, { kind: 'action' }> => c.kind === 'action' && c.area === q.area.areaName,
  );
  const queue: { readonly state: RuntimeState; readonly steps: readonly VerificationTraceStep[] }[] = [
    { state: initState.state, steps: [] },
  ];
  let explored = 0;

  while (queue.length > 0 && explored < maxNodes) {
    const node = queue.shift()!;
    explored += 1;
    if (node.steps.length >= maxSteps) continue;

    for (const action of actions) {
      const { tuples } = buildActionArgTuples(action, q.area, q.program, node.state);
      for (const argTuple of tuples) {
        const res = runRuntimeAction(action, argTuple, node.state, q.area, q.program);
        if (res.status !== 'ok' && res.status !== 'refused') continue;
        const argsRecord: Record<string, CanonValue> = {};
        for (let i = 0; i < action.params.length; i++) argsRecord[action.params[i]!.name] = argTuple[i]!;
        const nextSteps: readonly VerificationTraceStep[] = [...node.steps, { action: action.name, args: argsRecord }];
        const hit = evalStateGuard(q, res.nextState);
        if (hit === true) {
          return makeWitnessVerdict('native', { kind: 'action_trace', steps: nextSteps });
        }
        if (queue.length + explored < maxNodes) {
          queue.push({ state: res.nextState, steps: nextSteps });
        }
      }
    }
  }

  return makeUnknownVerdict('native', 'budget_exhausted', {
    detail: `Native BFS explored ${explored} state(s) up to depth ${maxSteps} without hitting guard for "${q.law.name}".`,
  });
}

const NATIVE_HANDLERS: { readonly [K in VerificationCapability]: (q: Extract<VerificationQuestion, { readonly capability: K }>) => SolverVerdict } = {
  check_decision: runNativeCheckDecision,
  prove_pure: runNativeProvePure,
  solve_guard: runNativeSolveGuard,
  reach_trace: runNativeReachTrace,
};

function dispatchNative(question: VerificationQuestion): SolverVerdict {
  const handler = NATIVE_HANDLERS[question.capability] as (q: VerificationQuestion) => SolverVerdict;
  return handler(question);
}

export const nativeVerificationBackend: VerificationBackend = {
  id: 'native',
  aliases: ['default', 'canon'],
  description: 'Canon native fast-path verification engine (Maranget decision checker, finite evaluator, bounded BFS).',
  capabilities: VERIFICATION_CAPABILITY_MEMBERS,
  verifySync: dispatchNative,
  verify: dispatchNative,
};
