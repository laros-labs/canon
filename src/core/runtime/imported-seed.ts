import type { Expr } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { AreaEnv, CallableEntry, ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrAction, IrExpr } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';
import { evaluateRuntimeAssumes } from './assumes.ts';
import { createRuntimeInitialState } from './state.ts';
import { runRuntimeAction } from './step.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

function addIntNeighbors(v: bigint, ints: Set<bigint>): void {
  ints.add(v);
  ints.add(v - 1n);
  ints.add(v + 1n);
}

/** Collects integer and string literals from an AST `Expr` for dead-action candidate hints. */
export function collectExprLiterals(expr: Expr, ints: Set<bigint>, strings: Set<string>): void {
  visitExpr(expr, node => {
    if (node.kind === 'int') addIntNeighbors(BigInt(node.value), ints);
    else if (node.kind === 'string') strings.add(node.value);
    else if (node.kind === 'unary' && node.op === '-' && node.operand.kind === 'int') {
      addIntNeighbors(-BigInt(node.operand.value), ints);
      return false;
    }
  });
}

/** Collects integer and string literals from a Core IR `IrExpr` for dead-action candidate hints. */
export function collectIrExprLiterals(expr: IrExpr, ints: Set<bigint>, strings: Set<string>): void {
  visitIrExpr(expr, node => {
    if (node.kind === 'int') addIntNeighbors(node.value, ints);
    else if (node.kind === 'string') strings.add(node.value);
    else if (node.kind === 'unary' && node.op === '-' && node.operand.kind === 'int') {
      addIntNeighbors(-node.operand.value, ints);
      return false;
    }
  });
}

/** Validates `assume` clauses, `WF` post-state constraints, and `invariant`s across every read area in `state.imported`. */
export function validateImportedRuntimeStates(
  state: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
  validateStateFn: (s: RuntimeState, a: AreaEnv, p: ProgramEnv) => { ok: true } | { ok: false; message: string },
): { ok: true } | { ok: false; code: 'E401' | 'E407'; message: string } {
  if (state.imported === undefined || state.imported.size === 0) return { ok: true };
  for (const depArea of program.areaOrder) {
    if (!area.transitiveReadsAreas.has(depArea.areaName)) continue;
    const depState = state.imported.get(depArea.areaName);
    if (depState === undefined) continue;
    const depWf = validateStateFn(depState, depArea, program);
    if (!depWf.ok) {
      return { ok: false, code: 'E407', message: `Imported read area "${depArea.areaName}": ${depWf.message}` };
    }
    const depIr = getOrLowerArea(depArea, program);
    const assumeRes = evaluateRuntimeAssumes(depState, depIr, depArea, program);
    if (!assumeRes.ok) {
      return {
        ok: false,
        code: 'E401',
        message: `Imported read area "${depArea.areaName}" violates assume "${assumeRes.assumeName}": ${assumeRes.message}`,
      };
    }
    const depHooks = makeStateReaderHooks(depState, depArea);
    for (const inv of depIr.invariants) {
      try {
        const res = evalIrExpr(inv.expr, new Map(), depIr, depArea, program, undefined, 0, depHooks, { kind: 'bool' });
        if (res.kind !== 'bool' || !res.value) {
          return {
            ok: false,
            code: 'E401',
            message: `Imported read area "${depArea.areaName}" violates invariant "${inv.name}": got ${formatCanonValue(res)}.`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          code: 'E401',
          message: `Imported read area "${depArea.areaName}" invariant "${inv.name}" error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  return { ok: true };
}

function scoreEntityPopulation(s: RuntimeState): number {
  let score = 0;
  for (const pool of s.entities.values()) {
    if (pool.live.size > 0) score += 100 + pool.live.size;
  }
  return score;
}

const SEEDED_IMPORT_CACHE = new WeakMap<ProgramEnv, Map<string, RuntimeState>>();

/** Runs bounded BFS on read dependencies in topological order so `dead-actions` sees reachable foreign entities. */
export function buildSeededImportedStates(
  area: AreaEnv,
  program: ProgramEnv,
  fingerprintFn: (s: RuntimeState) => string,
  buildTuplesFn: (
    act: Extract<CallableEntry, { kind: 'action' }>,
    ownerArea: AreaEnv,
    prog: ProgramEnv,
    s: RuntimeState,
    limit: number,
    irAct?: IrAction,
  ) => { readonly tuples: readonly (readonly CanonValue[])[] },
): ReadonlyMap<string, RuntimeState> | undefined {
  if (area.transitiveReadsAreas.size === 0) return undefined;
  let progCache = SEEDED_IMPORT_CACHE.get(program);
  if (progCache === undefined) {
    progCache = new Map();
    SEEDED_IMPORT_CACHE.set(program, progCache);
  }
  const seeded = new Map<string, RuntimeState>();
  for (const depArea of program.areaOrder) {
    if (!area.transitiveReadsAreas.has(depArea.areaName)) continue;
    const cached = progCache.get(depArea.areaName);
    if (cached !== undefined) {
      seeded.set(depArea.areaName, cached);
      continue;
    }
    const initRes = createRuntimeInitialState(depArea, program, seeded);
    if ('error' in initRes) continue;
    const actions: Extract<CallableEntry, { kind: 'action' }>[] = [];
    for (const c of depArea.callables.values()) if (c.kind === 'action') actions.push(c);
    if (actions.length === 0) {
      seeded.set(depArea.areaName, initRes.state);
      progCache.set(depArea.areaName, initRes.state);
      continue;
    }
    const depIr = getOrLowerArea(depArea, program);
    const irByName = new Map(depIr.actions.map(a => [a.name, a] as const));
    const visited = new Set<string>([fingerprintFn(initRes.state)]);
    const queue: { readonly state: RuntimeState; readonly depth: number }[] = [{ state: initRes.state, depth: 0 }];
    let best = initRes.state;
    let bestScore = scoreEntityPopulation(best);
    let head = 0;
    while (head < queue.length) {
      const { state: cur, depth } = queue[head++]!;
      if (depth >= 4) continue;
      for (const act of actions) {
        const { tuples } = buildTuplesFn(act, depArea, program, cur, 16, irByName.get(act.name));
        for (const args of tuples) {
          const res = runRuntimeAction(act, args, cur, depArea, program);
          if (res.status !== 'ok') continue;
          const sc = scoreEntityPopulation(res.nextState);
          if (sc > bestScore) {
            bestScore = sc;
            best = res.nextState;
          }
          const fp = fingerprintFn(res.nextState);
          if (!visited.has(fp) && visited.size < 16) {
            visited.add(fp);
            queue.push({ state: res.nextState, depth: depth + 1 });
          }
        }
      }
    }
    seeded.set(depArea.areaName, best);
    progCache.set(depArea.areaName, best);
  }
  return seeded;
}
