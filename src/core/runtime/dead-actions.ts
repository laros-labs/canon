import type { Expr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { enumerateFiniteValues } from '../eval/enumerate.ts';
import { formatCanonValue, makeCanonMap, makeCanonSet, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrAction, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { irExprUsesExternalBindsFn } from './examples.ts';
import { checkValueMatchesType, createRuntimeInitialState } from './state.ts';
import { runRuntimeAction } from './step.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

const ACTION_ARG_TUPLE_LIMIT = 64;

function addIntNeighbors(v: bigint, ints: Set<bigint>): void {
  ints.add(v);
  ints.add(v - 1n);
  ints.add(v + 1n);
}

/** Collects integer and string literals from an AST `Expr` for dead-action candidate hints. */
export function collectExprLiterals(expr: Expr, ints: Set<bigint>, strings: Set<string>): void {
  switch (expr.kind) {
    case 'int': addIntNeighbors(BigInt(expr.value), ints); break;
    case 'string': strings.add(expr.value); break;
    case 'paren': case 'labeled': collectExprLiterals(expr.kind === 'paren' ? expr.inner : expr.expr, ints, strings); break;
    case 'unary':
      if (expr.op === '-' && expr.operand.kind === 'int') addIntNeighbors(-BigInt(expr.operand.value), ints);
      else collectExprLiterals(expr.operand, ints, strings);
      break;
    case 'binary': collectExprLiterals(expr.left, ints, strings); collectExprLiterals(expr.right, ints, strings); break;
    case 'field': collectExprLiterals(expr.target, ints, strings); break;
    case 'call': case 'builtin': for (const a of expr.args) collectExprLiterals(a, ints, strings); break;
    case 'if': collectExprLiterals(expr.cond, ints, strings); collectExprLiterals(expr.thenExpr, ints, strings); collectExprLiterals(expr.elseExpr, ints, strings); break;
    case 'let': collectExprLiterals(expr.value, ints, strings); collectExprLiterals(expr.body, ints, strings); break;
    case 'set_lit': case 'list_lit': for (const el of expr.elements) collectExprLiterals(el, ints, strings); break;
    case 'record_lit': case 'with': for (const f of expr.fields) collectExprLiterals(f.value, ints, strings); break;
    case 'match': collectExprLiterals(expr.scrutinee, ints, strings); for (const a of expr.arms) collectExprLiterals(a.expr, ints, strings); break;
    case 'quantified': collectExprLiterals(expr.iter, ints, strings); collectExprLiterals(expr.body, ints, strings); break;
    case 'list_comp':
      collectExprLiterals(expr.expr, ints, strings); collectExprLiterals(expr.iter, ints, strings);
      if (expr.where !== undefined) collectExprLiterals(expr.where, ints, strings);
      break;
    case 'map_of': for (const e of expr.entries) { collectExprLiterals(e.key, ints, strings); collectExprLiterals(e.value, ints, strings); } break;
    default: break;
  }
}

/** Collects integer and string literals from a Core IR `IrExpr` for dead-action candidate hints. */
export function collectIrExprLiterals(expr: IrExpr, ints: Set<bigint>, strings: Set<string>): void {
  switch (expr.kind) {
    case 'int': addIntNeighbors(expr.value, ints); break;
    case 'string': strings.add(expr.value); break;
    case 'paren': case 'labeled': collectIrExprLiterals(expr.kind === 'paren' ? expr.inner : expr.expr, ints, strings); break;
    case 'unary':
      if (expr.op === '-' && expr.operand.kind === 'int') addIntNeighbors(-expr.operand.value, ints);
      else collectIrExprLiterals(expr.operand, ints, strings);
      break;
    case 'binary': collectIrExprLiterals(expr.left, ints, strings); collectIrExprLiterals(expr.right, ints, strings); break;
    case 'field': collectIrExprLiterals(expr.target, ints, strings); break;
    case 'call': case 'builtin': for (const a of expr.args) collectIrExprLiterals(a, ints, strings); break;
    case 'if': collectIrExprLiterals(expr.cond, ints, strings); collectIrExprLiterals(expr.thenExpr, ints, strings); collectIrExprLiterals(expr.elseExpr, ints, strings); break;
    case 'let': collectIrExprLiterals(expr.value, ints, strings); collectIrExprLiterals(expr.body, ints, strings); break;
    case 'set_lit': case 'list_lit': for (const el of expr.elements) collectIrExprLiterals(el, ints, strings); break;
    case 'record_lit': case 'record_update': for (const f of expr.fields) collectIrExprLiterals(f.value, ints, strings); break;
    case 'match': collectIrExprLiterals(expr.scrutinee, ints, strings); for (const a of expr.arms) collectIrExprLiterals(a.expr, ints, strings); break;
    case 'quantified': collectIrExprLiterals(expr.iter, ints, strings); collectIrExprLiterals(expr.body, ints, strings); break;
    case 'list_comp':
      collectIrExprLiterals(expr.expr, ints, strings); collectIrExprLiterals(expr.iter, ints, strings);
      if (expr.where !== undefined) collectIrExprLiterals(expr.where, ints, strings);
      break;
    case 'map_of': for (const e of expr.entries) { collectIrExprLiterals(e.key, ints, strings); collectIrExprLiterals(e.value, ints, strings); } break;
    default: break;
  }
}

/** Generates candidate `CanonValue` inputs for parameter type `type` under `state`. */
export function generateParamCandidates(
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  hintInts: ReadonlySet<bigint>,
  hintStrings: ReadonlySet<string>,
  depth = 0,
): { readonly values: readonly CanonValue[]; readonly truncated: boolean } {
  if (depth > 3) return { values: [], truncated: true };
  const u = unwrapType(type);
  const hooks = makeStateReaderHooks(state, area);
  const filterValid = (vals: readonly CanonValue[]): CanonValue[] =>
    vals.filter((v) => checkValueMatchesType(v, type, area, program, hooks, state).ok);

  if (u.kind === 'entity') {
    const pool = state.entities.get(u.name);
    if (pool === undefined) return { values: [], truncated: false };
    const ids = [...pool.live.keys()].sort((a, b) => a - b);
    return {
      values: ids.slice(0, 4).map((id) => ({ kind: 'handle' as const, entityKind: u.name, id })),
      truncated: ids.length > 4 || pool.bound > 4,
    };
  }
  if (u.kind === 'atom') {
    const atoms = state.atoms.get(u.name) ?? [];
    return { values: atoms.slice(0, 3), truncated: atoms.length > 3 || u.fields.size > 0 };
  }

  const finite = enumerateFiniteValues(type, area, program, { allowOpaqueLeaf: false, maxSize: ACTION_ARG_TUPLE_LIMIT });
  if (finite !== null) {
    return { values: finite.slice(0, ACTION_ARG_TUPLE_LIMIT), truncated: finite.length > ACTION_ARG_TUPLE_LIMIT };
  }

  const sub = (t: SemType) => generateParamCandidates(t, area, program, state, hintInts, hintStrings, depth + 1);
  switch (u.kind) {
    case 'int': {
      const bounds = type.kind === 'refined' && type.base === 'int'
        ? [BigInt(type.min), BigInt(type.max), BigInt(type.min) + 1n] : [];
      const derivedStateInts: bigint[] = [];
      for (const sv of state.state.values()) if (sv.kind === 'int') derivedStateInts.push(sv.value, sv.value + 1n, sv.value - 1n);
      const neighborHints: bigint[] = [];
      for (const hi of hintInts) neighborHints.push(hi, hi + 1n, hi - 1n);
      const seen = new Set<bigint>();
      const unique: bigint[] = [];
      for (const c of [...bounds, ...neighborHints, ...derivedStateInts, 0n, 1n, -1n, 2n, 10n]) {
        if (!seen.has(c)) { seen.add(c); unique.push(c); }
      }
      return { values: filterValid(unique.map((value) => ({ kind: 'int' as const, value }))).slice(0, 24), truncated: true };
    }
    case 'string': {
      const minLen = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
      const alpha = type.kind === 'refined' ? type.alphabet ?? 'utf8' : 'utf8';
      const fill = alpha === 'digits' ? '0' : 'a';
      const unique = [...new Set(['', 'a', '0', fill.repeat(Math.max(minLen, 1)), ...hintStrings])].map((value) => ({ kind: 'string' as const, value }));
      return { values: filterValid(unique).slice(0, 5), truncated: true };
    }
    case 'option': {
      const elemCands = sub(u.elem);
      return {
        values: filterValid([{ kind: 'option', value: null }, ...elemCands.values.slice(0, 2).map((v) => ({ kind: 'option' as const, value: v }))]),
        truncated: elemCands.truncated || elemCands.values.length > 2,
      };
    }
    case 'result': {
      const okCands = sub(u.ok), errCands = sub(u.err);
      return {
        values: filterValid([
          ...okCands.values.slice(0, 2).map((value) => ({ kind: 'result' as const, ok: true, value })),
          ...errCands.values.slice(0, 2).map((value) => ({ kind: 'result' as const, ok: false, value })),
        ]),
        truncated: okCands.truncated || errCands.truncated || okCands.values.length > 2 || errCands.values.length > 2,
      };
    }
    case 'list': {
      const minLen = u.lenBounds?.min ?? 0, elemCands = sub(u.elem), out: CanonValue[] = [];
      if (minLen === 0) out.push({ kind: 'list', elements: [] });
      if (elemCands.values.length > 0) out.push({ kind: 'list', elements: Array.from({ length: Math.max(1, minLen) }, () => elemCands.values[0]!) });
      return { values: filterValid(out), truncated: true };
    }
    case 'set': {
      const elemCands = sub(u.elem), out: CanonValue[] = [makeCanonSet([])];
      if (elemCands.values.length > 0) {
        out.push(makeCanonSet([elemCands.values[0]!]));
        if (elemCands.values.length > 1) out.push(makeCanonSet([elemCands.values[0]!, elemCands.values[1]!]));
      }
      return { values: filterValid(out), truncated: true };
    }
    case 'map': return { values: filterValid([makeCanonMap([])]), truncated: true };
    case 'record': {
      let combos: { name: string; value: CanonValue }[][] = [[]];
      for (const [fName, fType] of u.fields) {
        const vals = sub(fType);
        if (vals.values.length === 0) return { values: [], truncated: true };
        const next: { name: string; value: CanonValue }[][] = [];
        for (const prefix of combos) {
          for (const v of vals.values.slice(0, 2)) {
            next.push([...prefix, { name: fName, value: v }]);
            if (next.length >= 8) break;
          }
          if (next.length >= 8) break;
        }
        combos = next;
      }
      return { values: filterValid(combos.map((fields) => ({ kind: 'record' as const, ...(u.name !== undefined ? { typeName: u.name } : {}), fields }))), truncated: true };
    }
    case 'union': {
      const out: CanonValue[] = [];
      let ordinal = 0;
      for (const [variant, argTypes] of u.variants) {
        if (argTypes.length === 0) {
          out.push({ kind: 'union', typeName: u.name, variant, ordinal, args: [] });
        } else {
          const perArg: (readonly CanonValue[])[] = [];
          let impossible = false;
          for (const at of argTypes) {
            const cands = sub(at);
            if (cands.values.length === 0) { impossible = true; break; }
            perArg.push(cands.values.slice(0, 2));
          }
          if (!impossible) {
            let combos: CanonValue[][] = [[]];
            for (const cands of perArg) {
              const next: CanonValue[][] = [];
              for (const prefix of combos) {
                for (const c of cands) { next.push([...prefix, c]); if (next.length >= 4) break; }
                if (next.length >= 4) break;
              }
              combos = next;
            }
            for (const args of combos) out.push({ kind: 'union', typeName: u.name, variant, ordinal, args });
          }
        }
        ordinal++;
      }
      return { values: filterValid(out), truncated: true };
    }
    default: return { values: [], truncated: true };
  }
}

/** Builds bounded argument tuples for `actionEntry` using Core IR guard literals and state hints. */
export function buildActionArgTuples(
  actionEntry: Extract<CallableEntry, { kind: 'action' }>,
  area: AreaEnv,
  program: ProgramEnv,
  state: RuntimeState,
  limit = ACTION_ARG_TUPLE_LIMIT,
  irAction?: IrAction,
): { readonly tuples: readonly (readonly CanonValue[])[]; readonly exhaustive: boolean } {
  if (actionEntry.params.length === 0) return { tuples: [[]], exhaustive: true };
  const resolvedIr = irAction ?? getOrLowerArea(area, program).actions.find((a) => a.name === actionEntry.name);
  const hintInts = new Set<bigint>(), hintStrings = new Set<string>();
  if (resolvedIr !== undefined) {
    for (const r of resolvedIr.requires) collectIrExprLiterals(r, hintInts, hintStrings);
    for (const r of resolvedIr.refuses) collectIrExprLiterals(r.condition, hintInts, hintStrings);
  }
  for (const p of actionEntry.params) {
    if (p.type.kind === 'refined_alias') collectExprLiterals(p.type.where, hintInts, hintStrings);
    else if (p.type.kind === 'refined' && p.type.base === 'int') { hintInts.add(BigInt(p.type.min)); hintInts.add(BigInt(p.type.max)); }
  }

  let exhaustive = true;
  const perParam: (readonly CanonValue[])[] = [];
  for (const p of actionEntry.params) {
    const cands = generateParamCandidates(p.type, area, program, state, hintInts, hintStrings);
    if (cands.truncated) exhaustive = false;
    if (cands.values.length === 0) return { tuples: [], exhaustive: !cands.truncated };
    if (actionEntry.params.length >= 3 && cands.values.length > 4) { exhaustive = false; perParam.push(cands.values.slice(0, 4)); }
    else perParam.push(cands.values);
  }

  let tuples: CanonValue[][] = [[]];
  for (const cands of perParam) {
    const next: CanonValue[][] = [];
    let hitLimit = false;
    for (const prefix of tuples) {
      for (const c of cands) {
        if (next.length >= limit) { exhaustive = false; hitLimit = true; break; }
        next.push([...prefix, c]);
      }
      if (hitLimit) break;
    }
    tuples = next;
  }
  return { tuples, exhaustive };
}

function fingerprintRuntimeState(state: RuntimeState): string {
  const parts: string[] = [];
  for (const k of [...state.state.keys()].sort()) parts.push(`S:${k}=${formatCanonValue(state.state.get(k)!)}`);
  for (const ent of [...state.entities.keys()].sort()) {
    const pool = state.entities.get(ent)!;
    const idStrs = [...pool.live.keys()].sort((a, b) => a - b).map((id) => {
      const fMap = pool.live.get(id)!;
      return `${id}{${[...fMap.keys()].sort().map((fn) => `${fn}:${formatCanonValue(fMap.get(fn)!)}`).join(',')}}`;
    });
    parts.push(`E:${ent}[${idStrs.join(';')}]`);
  }
  return parts.join('|');
}

/** Runs bounded BFS from initial state to detect dead actions (`E405` exhaustive / `W412` heuristic). */
export function checkDeadActions(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const actions: Extract<CallableEntry, { kind: 'action' }>[] = [];
  for (const c of area.callables.values()) if (c.kind === 'action') actions.push(c);
  if (actions.length === 0) return;

  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return;

  const irArea = getOrLowerArea(area, program);
  const irByName = new Map(irArea.actions.map((a) => [a.name, a] as const));
  const MAX_DEPTH = 10, MAX_STATES = 512;
  const visited = new Set<string>([fingerprintRuntimeState(init.state)]);
  const enabledActions = new Set<string>();
  const actionExhaustive = new Map<string, boolean>(actions.map((a) => [a.name, true]));
  let bfsExhaustive = true;

  for (const act of actions) {
    const irAct = irByName.get(act.name);
    if (irAct !== undefined && irAct.requires.some((r) => irExprUsesExternalBindsFn(r, irArea, program))) {
      enabledActions.add(act.name);
    }
  }
  if (enabledActions.size === actions.length) return;

  const queue: { readonly state: RuntimeState; readonly depth: number }[] = [{ state: init.state, depth: 0 }];
  let head = 0;
  while (head < queue.length && enabledActions.size < actions.length) {
    const { state, depth } = queue[head++]!;
    for (const act of actions) {
      const { tuples: argTuples, exhaustive: argsExhaustive } = buildActionArgTuples(act, area, program, state, ACTION_ARG_TUPLE_LIMIT, irByName.get(act.name));
      if (!argsExhaustive) { actionExhaustive.set(act.name, false); bfsExhaustive = false; }
      for (const args of argTuples) {
        const res = runRuntimeAction(act, args, state, area, program);
        if (res.status === 'error' || res.status === 'refused') { enabledActions.add(act.name); continue; }
        if (res.status === 'ok') {
          enabledActions.add(act.name);
          const fp = fingerprintRuntimeState(res.nextState);
          if (!visited.has(fp)) {
            if (depth < MAX_DEPTH && visited.size < MAX_STATES) { visited.add(fp); queue.push({ state: res.nextState, depth: depth + 1 }); }
            else bfsExhaustive = false;
          }
          if (enabledActions.size === actions.length) break;
        }
      }
      if (enabledActions.size === actions.length) break;
    }
  }

  for (const act of actions) {
    if (enabledActions.has(act.name)) continue;
    const isExhaustive = bfsExhaustive && (actionExhaustive.get(act.name) ?? false);
    if (isExhaustive) {
      addDiag(diags, 'E405', area.file, act.span, `Action "${act.name}" is never enabled within reachable BFS depth ${MAX_DEPTH} (${visited.size} state(s) explored).`, { area: area.areaName, because: act.decl.because.value });
    } else {
      addDiag(diags, 'W412', area.file, act.span, `Action "${act.name}" was not enabled within bounded heuristic search (depth ${MAX_DEPTH}, ${visited.size} state(s)); cannot prove deadness.`, { severity: 'warning', area: area.areaName, because: act.decl.because.value });
    }
  }
}
