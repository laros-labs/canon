import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { evalLatticeJoinMeet } from './builtins-v06.ts';
import type { EvalIrExprFn } from './hints.ts';
import { canonValueEquals, EvalAbortError, type CanonValue, type StateReaderHooks } from './values.ts';

const TERMINAL_MAX_STEPS = 10_000;

export interface V08BuiltinEvalArgs {
  readonly expr: Extract<IrExpr, { kind: 'terminal' | 'join_over' }>;
  readonly env: ReadonlyMap<string, CanonValue>;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly selfVal: CanonValue | undefined;
  readonly depth: number;
  readonly stateReader: StateReaderHooks | undefined;
  readonly evalExpr: EvalIrExprFn;
}

/** Evaluates `terminal(...)` and `join_over(...)` built-ins with cycle-safe step caps and lattice folding. */
export function evalV08BuiltinIrExpr(args: V08BuiltinEvalArgs): CanonValue {
  const { expr, env, irArea, area, program, selfVal, depth, stateReader, evalExpr } = args;
  const ev = (e: IrExpr, curEnv = env, hint?: SemType) => evalExpr(e, curEnv, irArea, area, program, selfVal, depth, stateReader, hint);

  if (expr.kind === 'terminal') {
    const maxSteps = expr.maxHops ?? TERMINAL_MAX_STEPS;
    let cur = ev(expr.start);
    const visited: CanonValue[] = [cur];
    let steps = 0;

    while (true) {
      const nextEnv = new Map(env);
      nextEnv.set(expr.item, cur);
      const stepVal = ev(expr.step, nextEnv);
      if (stepVal.kind !== 'option') {
        throw new EvalAbortError(`terminal step expected Option, got ${stepVal.kind}.`);
      }
      if (stepVal.value === null) {
        return { kind: 'option', value: cur };
      }
      const nxt = stepVal.value;
      steps += 1;
      if (steps > maxSteps || visited.some(v => canonValueEquals(v, nxt))) {
        return { kind: 'option', value: null };
      }
      visited.push(nxt);
      cur = nxt;
    }
  }

  const lt = unwrapType(expr.type);
  if (lt.kind !== 'lattice' || lt.members.length === 0) {
    throw new EvalAbortError(`join_over requires Lattice type, got ${lt.kind}.`);
  }
  const botIdx = lt.bottomOrdinal ?? 0;
  let acc: CanonValue = { kind: 'lattice', area: lt.area, name: lt.name, member: lt.members[botIdx]!, ordinal: botIdx };
  const iterVal = ev(expr.iter);
  if (iterVal.kind !== 'set' && iterVal.kind !== 'list') {
    throw new EvalAbortError(`join_over iterable expected Set or List, got ${iterVal.kind}.`);
  }
  for (const el of iterVal.elements) {
    const nextEnv = new Map(env);
    nextEnv.set(expr.item, el);
    const bodyVal = ev(expr.body, nextEnv, expr.type);
    acc = evalLatticeJoinMeet('join', acc, bodyVal, area, program);
  }
  return acc;
}
