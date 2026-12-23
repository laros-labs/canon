import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrBuiltin } from '../eval/builtins.ts';
import { enumerateFiniteValues } from '../eval/enumerate.ts';
import type { EvalIrExprFn } from '../eval/hints.ts';
import { evalIrBinary } from '../eval/ir-binary.ts';
import { evalIrExpr, evalPureExpr } from '../eval/ir-exec.ts';
import { matchIrPattern } from '../eval/patterns.ts';
import { checkValueMatchesType as evalCheckType } from '../eval/refinement.ts';
import {
  canonValueEquals,
  EvalAbortError,
  isExternalCallAbort,
  UnresolvedHoleError,
  type CanonValue,
  type StateReaderHooks,
} from '../eval/values.ts';
import type { IrArea, IrExample, IrExpr, IrLaw, IrQuantItem } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { evalClosureExpr, evalMapOfIrExpr, evalQuantifiedIrExpr } from '../eval/builtins-v06.ts';
import { negDecimal } from '../eval/decimal.ts';
import { evalCombinatorExpr } from '../eval/eval-v09.ts';
import { evalV08BuiltinIrExpr } from '../eval/builtins-v08.ts';
import { unwrapType, type SemType } from '../types.ts';
import { makeStateReaderHooks, type RuntimeEntityPool, type RuntimeState } from './types.ts';

interface TemporalSubExpr {
  readonly op: 'once' | 'historically';
  readonly arg: IrExpr;
}
export interface ExampleTemporalMemory {
  readonly entries: readonly TemporalSubExpr[];
  values: ReadonlyMap<IrExpr, boolean>;
}
const STEP_TEMPORAL_NAMES = new Set(['next', 'once', 'historically', 'unchanged']);
const HAS_STEP_TEMPORAL_CACHE = new WeakMap<IrExpr, boolean>();

function hasStepOrTemporal(expr: IrExpr): boolean {
  const cached = HAS_STEP_TEMPORAL_CACHE.get(expr);
  if (cached !== undefined) return cached;
  let found = false;
  visitIrExpr(expr, node => {
    if (found) return false;
    if (
      node.kind === 'unchanged_all' ||
      (node.kind === 'builtin' && STEP_TEMPORAL_NAMES.has(node.name)) ||
      (node.kind === 'call' && node.target.kind === 'builtin' && STEP_TEMPORAL_NAMES.has(node.target.name))
    ) {
      found = true;
      return false;
    }
  });
  HAS_STEP_TEMPORAL_CACHE.set(expr, found);
  return found;
}

function collectTemporalSubExprs(expr: IrExpr, out: TemporalSubExpr[], seen: Set<IrExpr>): void {
  visitIrExpr(expr, node => {
    if (node.kind !== 'builtin' && node.kind !== 'call') return;
    const name = node.kind === 'builtin' ? node.name : node.target.kind === 'builtin' ? node.target.name : '';
    if ((name === 'once' || name === 'historically') && node.args.length === 1) {
      const arg = node.args[0]!;
      collectTemporalSubExprs(arg, out, seen);
      if (!seen.has(arg)) {
        seen.add(arg);
        out.push({ op: name, arg });
      }
      return false;
    }
  });
}

function fieldMapsEqual(a: ReadonlyMap<string, CanonValue> | undefined, b: ReadonlyMap<string, CanonValue> | undefined): boolean {
  if (a === undefined || b === undefined || a.size !== b.size) return a === b;
  for (const [fn, av] of a) {
    const bv = b.get(fn);
    if (bv === undefined || !canonValueEquals(av, bv)) return false;
  }
  return true;
}
function entityPoolsEqual(a: RuntimeEntityPool | undefined, b: RuntimeEntityPool | undefined): boolean {
  if (a === undefined || b === undefined || a.live.size !== b.live.size) return a === b;
  for (const [id, af] of a.live) if (!fieldMapsEqual(af, b.live.get(id))) return false;
  return true;
}
function runtimeStatesEqual(a: RuntimeState, b: RuntimeState): boolean {
  if (!fieldMapsEqual(a.state, b.state)) return false;
  for (const [ent, poolA] of a.entities) if (!entityPoolsEqual(poolA, b.entities.get(ent))) return false;
  return true;
}

function makeLawEvaluator(
  prevState: RuntimeState,
  nextState: RuntimeState,
  nextHooks: StateReaderHooks,
  mem: ReadonlyMap<IrExpr, boolean>,
): EvalIrExprFn {
  const evalLaw: EvalIrExprFn = (expr, env, irArea, area, program, selfVal, depth = 0, stateReader, expectedHint) => {
    if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
    if (!hasStepOrTemporal(expr)) {
      return evalIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint);
    }
    const ev = (e: IrExpr, nextEnv: ReadonlyMap<string, CanonValue> = env, hint?: SemType): CanonValue =>
      evalLaw(e, nextEnv, irArea, area, program, selfVal, depth + 1, stateReader, hint);

    switch (expr.kind) {
      case 'paren':
        return ev(expr.inner, env, expectedHint);
      case 'labeled':
        return ev(expr.expr, env, expectedHint);
      case 'unchanged_all':
        return { kind: 'bool', value: runtimeStatesEqual(prevState, nextState) };
      case 'unary': {
        const v = ev(expr.operand);
        if (expr.op === 'not') {
          if (v.kind !== 'bool') throw new EvalAbortError('Unary not requires bool.');
          return { kind: 'bool', value: !v.value };
        }
        if (v.kind === 'duration') return { kind: 'duration', ticks: -v.ticks };
        if (v.kind === 'decimal') return negDecimal(v);
        if (v.kind !== 'int') throw new EvalAbortError('Unary - requires int, decimal, or duration.');
        return { kind: 'int', value: -v.value };
      }
      case 'binary':
        return evalIrBinary(expr, env, irArea, area, program, selfVal, depth, stateReader, evalLaw);
      case 'if': {
        const c = ev(expr.cond);
        if (c.kind !== 'bool') throw new EvalAbortError('if condition must be Bool.');
        return c.value ? ev(expr.thenExpr, env, expectedHint) : ev(expr.elseExpr, env, expectedHint);
      }
      case 'let': {
        const boundVal = ev(expr.value, env, expr.declaredType);
        if (expr.needsRefinement && expr.declaredType !== undefined) {
          const r = evalCheckType(boundVal, expr.declaredType, area, program, stateReader, undefined, (w, owner, prog, sv, h) =>
            evalPureExpr(w, new Map(), owner, prog, sv, depth + 1, { kind: 'bool' }, h),
          );
          if (!r.ok) throw new EvalAbortError(`let ${expr.name}: ${r.message}`);
        }
        const nextEnv = new Map(env);
        nextEnv.set(expr.name, boundVal);
        return ev(expr.body, nextEnv, expectedHint);
      }
      case 'quantified': {
        const iterVal = ev(expr.iter);
        if (iterVal.kind !== 'set' && iterVal.kind !== 'list') throw new EvalAbortError('Quantifier expects Set or List.');
        const isAll = expr.quantifier === 'all';
        const nextEnv = new Map(env);
        for (const item of iterVal.elements) {
          nextEnv.set(expr.item, item);
          const b = ev(expr.body, nextEnv);
          if (b.kind !== 'bool') throw new EvalAbortError('Quantifier body must be Bool.');
          if (isAll ? !b.value : b.value) return { kind: 'bool', value: !isAll };
        }
        return { kind: 'bool', value: isAll };
      }
      case 'match': {
        const scrVal = ev(expr.scrutinee);
        for (const arm of expr.arms) {
          const matched = matchIrPattern(arm.pattern, scrVal);
          if (matched !== null) {
            const nextEnv = new Map(env);
            for (const [k, v] of matched) nextEnv.set(k, v);
            return ev(arm.expr, nextEnv, expectedHint);
          }
        }
        throw new EvalAbortError('Non-exhaustive match in law.');
      }
      case 'builtin':
      case 'call': {
        const bName = expr.kind === 'builtin' ? expr.name : expr.target.kind === 'builtin' ? expr.target.name : '';
        if (bName === 'next') return evalLaw(expr.args[0]!, env, irArea, area, program, selfVal, depth + 1, nextHooks, expectedHint);
        if (bName === 'once' || bName === 'historically') return { kind: 'bool', value: mem.get(expr.args[0]!) ?? false };
        if (bName === 'unchanged') {
          for (const a of expr.args) {
            if (a.kind === 'state_field') {
              if (!canonValueEquals(prevState.state.get(a.field)!, nextState.state.get(a.field)!)) return { kind: 'bool', value: false };
            } else if (a.kind === 'type_ref') {
              const u = unwrapType(a.type);
              if (u.kind === 'entity' && !entityPoolsEqual(prevState.entities.get(u.name), nextState.entities.get(u.name))) {
                return { kind: 'bool', value: false };
              }
            } else {
              const h = ev(a);
              if (
                h.kind === 'handle' &&
                !fieldMapsEqual(prevState.entities.get(h.entityKind)?.live.get(h.id), nextState.entities.get(h.entityKind)?.live.get(h.id))
              ) {
                return { kind: 'bool', value: false };
              }
            }
          }
          return { kind: 'bool', value: true };
        }
        if (bName !== '')
          return evalIrBuiltin(bName, expr.args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalLaw);
        if (expr.kind === 'call') {
          if (expr.target.kind === 'union_variant') {
            return {
              kind: 'union',
              typeName: expr.target.typeName ?? '',
              variant: expr.target.name,
              ordinal: expr.target.ordinal ?? 0,
              args: expr.args.map((a, i) => ev(a, env, expr.target.kind === 'union_variant' ? expr.target.paramTypes[i] : undefined)),
            };
          }
          const subEnv = new Map(env);
          const dummyArgs: IrExpr[] = expr.args.map((a, i) => {
            const name = `__law_arg_${i}`;
            subEnv.set(name, ev(a, env, expr.target.paramTypes[i]));
            return { kind: 'local', name, type: a.type, span: a.span };
          });
          return evalIrExpr({ ...expr, args: dummyArgs }, subEnv, irArea, area, program, selfVal, depth + 1, stateReader, expectedHint);
        }
        return evalIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint);
      }
      case 'terminal':
      case 'join_over':
        return evalV08BuiltinIrExpr({ expr, env, irArea, area, program, selfVal, depth, stateReader, evalExpr: evalLaw });
      case 'closure':
        return evalClosureExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalLaw);
      case 'combinator':
        return evalCombinatorExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalLaw);
      case 'map_of':
        return evalMapOfIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, evalLaw);
      default:
        return evalIrExpr(expr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint);
    }
  };
  return evalLaw;
}

/** Creates initial temporal memory (`once`/`historically`) for `[reachable]` laws in `irArea`. */
export function initExampleTemporalMemory(
  state0: RuntimeState,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): ExampleTemporalMemory {
  const entries: TemporalSubExpr[] = [];
  const seen = new Set<IrExpr>();
  for (const law of irArea.laws) {
    if (law.mode !== 'reachable') continue;
    if (law.where !== undefined) collectTemporalSubExprs(law.where, entries, seen);
    collectTemporalSubExprs(law.body, entries, seen);
  }
  const values = new Map<IrExpr, boolean>();
  if (entries.length === 0) return { entries, values };
  const hooks = makeStateReaderHooks(state0, area, undefined, callExternalFn);
  const evalLaw = makeLawEvaluator(state0, state0, hooks, values);
  for (const te of entries) {
    try {
      const v = evalLaw(te.arg, new Map(), irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
      values.set(te.arg, v.kind === 'bool' && v.value);
    } catch {
      values.set(te.arg, false);
    }
  }
  return { entries, values };
}

/** Advances `once`/`historically` temporal memory across a transition to `nextState`. */
export function advanceExampleTemporalMemory(
  mem: ExampleTemporalMemory,
  prevState: RuntimeState,
  nextState: RuntimeState,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): void {
  if (mem.entries.length === 0) return;
  const nextHooks = makeStateReaderHooks(nextState, area, undefined, callExternalFn);
  const nextValues = new Map<IrExpr, boolean>();
  const evalLaw = makeLawEvaluator(prevState, nextState, nextHooks, nextValues);
  for (const te of mem.entries) {
    const prevVal = mem.values.get(te.arg) ?? false;
    let curVal = false;
    try {
      const v = evalLaw(te.arg, new Map(), irArea, area, program, undefined, 0, nextHooks, { kind: 'bool' });
      curVal = v.kind === 'bool' && v.value;
    } catch {
      curVal = false;
    }
    nextValues.set(te.arg, te.op === 'once' ? prevVal || curVal : prevVal && curVal);
  }
  mem.values = nextValues;
}

function enumerateQuantValues(
  q: Extract<IrQuantItem, { kind: 'vars' }>,
  env: ReadonlyMap<string, CanonValue>,
  state: RuntimeState,
  hooks: StateReaderHooks,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  evalLaw: EvalIrExprFn,
): readonly CanonValue[] | null {
  if (q.domainKind === 'state') return null;
  if (q.domainKind === 'permutation' && q.permExpr !== undefined) {
    const base = evalLaw(q.permExpr, env, irArea, area, program, undefined, 0, hooks);
    if (base.kind !== 'list' && base.kind !== 'set') return null;
    const xs = base.elements;
    if (xs.length <= 1) return [{ kind: 'list', elements: [...xs] }];
    const perms: CanonValue[][] = [];
    if (xs.length <= 4) {
      const used = new Array<boolean>(xs.length).fill(false),
        cur: CanonValue[] = [];
      const gen = (): void => {
        if (cur.length === xs.length) {
          perms.push([...cur]);
          return;
        }
        for (let i = 0; i < xs.length; i++) {
          if (used[i]) continue;
          used[i] = true;
          cur.push(xs[i]!);
          gen();
          cur.pop();
          used[i] = false;
        }
      };
      gen();
    } else {
      perms.push([...xs], [...xs].reverse());
      for (let i = 0; i < xs.length - 1 && perms.length < 24; i++) {
        const sw = [...xs];
        [sw[i], sw[i + 1]] = [sw[i + 1]!, sw[i]!];
        perms.push(sw);
      }
    }
    return perms.slice(0, 24).map(elements => ({ kind: 'list', elements }));
  }
  const u = unwrapType(q.varType);
  let raw: readonly CanonValue[] | null = null;
  if (u.kind === 'entity') {
    const ownerState = u.area === area.areaName ? state : state.imported?.get(u.area);
    const pool = ownerState?.entities.get(u.name);
    raw = pool !== undefined ? [...pool.live.keys()].sort((a, b) => a - b).map(id => ({ kind: 'handle', entityKind: u.name, id })) : [];
  } else if (u.kind === 'atom') {
    raw = state.atoms.get(u.name) ?? [];
  } else if (q.varType.kind === 'refined' && q.varType.base === 'int' && q.varType.max - q.varType.min <= 64) {
    const ints: CanonValue[] = [];
    for (let v = q.varType.min; v <= q.varType.max; v++) ints.push({ kind: 'int', value: BigInt(v) });
    raw = ints;
  } else {
    raw = enumerateFiniteValues(q.varType, area, program, { allowOpaqueLeaf: false, maxSize: 64 });
  }
  if (raw === null || q.varType.kind !== 'refined_alias') return raw;
  return raw.filter(
    v =>
      evalCheckType(v, q.varType, area, program, hooks, state, (w, ow, pr, sv, h) =>
        evalPureExpr(w, new Map(), ow, pr, sv, 0, { kind: 'bool' }, h),
      ).ok,
  );
}

function checkSingleLaw(
  law: IrLaw,
  prevState: RuntimeState,
  nextState: RuntimeState,
  mem: ReadonlyMap<IrExpr, boolean>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  stepInfo?: {
    readonly callableKind: 'action' | 'query';
    readonly actionArea: string;
    readonly actionName: string;
    readonly argVals: readonly CanonValue[];
    readonly outcomeVal: CanonValue;
  },
  callExternalFn?: StateReaderHooks['callExternalFn'],
): boolean {
  const prevHooks = makeStateReaderHooks(prevState, area, undefined, callExternalFn);
  const nextHooks = makeStateReaderHooks(nextState, area, undefined, callExternalFn);
  const evalLaw = makeLawEvaluator(prevState, nextState, nextHooks, mem);
  const env = new Map<string, CanonValue>();
  const runQuant = (qi: number): boolean => {
    if (qi >= law.quantifiers.length) {
      if (law.where !== undefined) {
        const w = evalLaw(law.where, env, irArea, area, program, undefined, 0, prevHooks, { kind: 'bool' });
        if (w.kind !== 'bool' || !w.value) return true;
      }
      const b = evalLaw(law.body, env, irArea, area, program, undefined, 0, prevHooks, { kind: 'bool' });
      return b.kind === 'bool' && b.value;
    }
    const q = law.quantifiers[qi]!;
    if (q.kind === 'step') {
      if (stepInfo === undefined) return true;
      let boundParams: readonly { readonly name: string }[] | undefined;
      if (q.targets !== undefined) {
        const hit = q.targets.find(
          t => t.kind === stepInfo.callableKind && t.area === stepInfo.actionArea && t.name === stepInfo.actionName,
        );
        if (hit === undefined) return true;
        boundParams = hit.params;
      } else {
        if (q.actionName !== undefined && (stepInfo.callableKind !== 'action' || q.actionName !== stepInfo.actionName)) return true;
        boundParams = q.args;
      }
      const saved = new Map(env);
      if (boundParams !== undefined) for (let i = 0; i < boundParams.length; i++) env.set(boundParams[i]!.name, stepInfo.argVals[i]!);
      if (q.resultVar !== undefined) env.set(q.resultVar, stepInfo.outcomeVal);
      const ok = runQuant(qi + 1);
      env.clear();
      for (const [k, v] of saved) env.set(k, v);
      return ok;
    }
    const vals = enumerateQuantValues(q, env, prevState, prevHooks, irArea, area, program, evalLaw);
    if (vals === null) return true;
    const bindVar = (vi: number): boolean => {
      if (vi >= q.names.length) return runQuant(qi + 1);
      const vn = q.names[vi]!,
        had = env.has(vn),
        old = env.get(vn);
      for (const v of vals) {
        env.set(vn, v);
        if (!bindVar(vi + 1)) return false;
      }
      if (had) env.set(vn, old!);
      else env.delete(vn);
      return true;
    };
    return bindVar(0);
  };
  try {
    return runQuant(0);
  } catch (err) {
    if (isExternalCallAbort(err) || err instanceof UnresolvedHoleError) return true;
    throw err;
  }
}

function checkInvariantsAndStateLaws(
  state: RuntimeState,
  mem: ReadonlyMap<IrExpr, boolean>,
  ex: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  phaseLabel: string,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
  const evalLaw = makeLawEvaluator(state, state, hooks, mem);
  for (const inv of irArea.invariants) {
    try {
      const res = evalLaw(inv.expr, new Map(), irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
      if (res.kind !== 'bool' || !res.value)
        return { ok: false, message: `Example "${ex.name}" violates invariant "${inv.name}" ${phaseLabel}.` };
    } catch (err) {
      if (isExternalCallAbort(err) || err instanceof UnresolvedHoleError) continue;
      return {
        ok: false,
        message: `Example "${ex.name}" invariant "${inv.name}" error ${phaseLabel}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  for (const law of irArea.laws) {
    if (law.mode !== 'reachable' || law.hasStepQuantifier) continue;
    try {
      if (!checkSingleLaw(law, state, state, mem, irArea, area, program, undefined, callExternalFn)) {
        return { ok: false, message: `Example "${ex.name}" violates law "${law.name}" ${phaseLabel}.` };
      }
    } catch (err) {
      if (isExternalCallAbort(err) || err instanceof UnresolvedHoleError) continue;
      return {
        ok: false,
        message: `Example "${ex.name}" law "${law.name}" error ${phaseLabel}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true };
}

/** Checks invariants and `[reachable]` state laws at initial state `S0`. */
export function checkInitialExampleLaws(
  state0: RuntimeState,
  mem: ReadonlyMap<IrExpr, boolean>,
  ex: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  return checkInvariantsAndStateLaws(state0, mem, ex, irArea, area, program, 'in initial state', callExternalFn);
}

/** Checks invariants, `[reachable]` state laws, and matching `[reachable]` step laws after a `step`. */
export function checkStepExampleLaws(
  prevState: RuntimeState,
  nextState: RuntimeState,
  actionName: string,
  argVals: readonly CanonValue[],
  outcomeVal: CanonValue,
  nextMem: ReadonlyMap<IrExpr, boolean>,
  ex: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  callableKind: 'action' | 'query' = 'action',
  actionArea = area.areaName,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const stRes = checkInvariantsAndStateLaws(nextState, nextMem, ex, irArea, area, program, `after step "${actionName}"`, callExternalFn);
  if (!stRes.ok) return stRes;
  for (const law of irArea.laws) {
    if (law.mode !== 'reachable' || !law.hasStepQuantifier) continue;
    try {
      if (
        !checkSingleLaw(
          law,
          prevState,
          nextState,
          nextMem,
          irArea,
          area,
          program,
          { callableKind, actionArea, actionName, argVals, outcomeVal },
          callExternalFn,
        )
      ) {
        return { ok: false, message: `Example "${ex.name}" violates step law "${law.name}" after step "${actionName}".` };
      }
    } catch (err) {
      if (isExternalCallAbort(err) || err instanceof UnresolvedHoleError) continue;
      return {
        ok: false,
        message: `Example "${ex.name}" step law "${law.name}" error after step "${actionName}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true };
}
