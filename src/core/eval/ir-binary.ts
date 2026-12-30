import { bytesCompare } from '../expr/builtins-bytes.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { divInt, modInt } from '../ir/canonical.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { addDecimal, cmpDecimal, mulDecimal, negDecimal, subDecimal } from './decimal.ts';
import { canonValueToSemTypeHint, evalIrBalancedPair, isIrPotentiallyAmbiguous, type EvalIrExprFn } from './hints.ts';
import { canonValueEquals, EvalAbortError, makeCanonSet, type CanonValue, type StateReaderHooks } from './values.ts';
import { matchIrPattern } from './patterns.ts';

function unwrapIrParens(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
}

/** Evaluates a non-builtin IR `call` by pre-evaluating its arguments under `evalArg`, then delegating to `evalIrExpr`. */
export function evalIrCallWithOverlayArgs(
  expr: Extract<IrExpr, { kind: 'call' }>,
  env: ReadonlyMap<string, CanonValue>,
  prefix: string,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  expectedHint: SemType | undefined,
  evalArg: (a: IrExpr, hint?: SemType) => CanonValue,
  evalBase: EvalIrExprFn,
): CanonValue {
  const subEnv = new Map(env);
  const dummyArgs: IrExpr[] = expr.args.map((a, i) => {
    const name = `${prefix}${i}`;
    subEnv.set(name, evalArg(a, expr.target.paramTypes[i]));
    return { kind: 'local', name, type: a.type, span: a.span };
  });
  return evalBase({ ...expr, args: dummyArgs }, subEnv, irArea, area, program, selfVal, depth + 1, stateReader, expectedHint);
}

/** Dispatches a `builtin` or `call` node inside an overlay evaluator (`evalLaw`/`evalRet`). */
export function evalIrOverlayCallOrBuiltin(
  expr: Extract<IrExpr, { kind: 'builtin' | 'call' }>,
  env: ReadonlyMap<string, CanonValue>,
  prefix: string,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  expectedHint: SemType | undefined,
  evalRec: EvalIrExprFn,
  evalBase: EvalIrExprFn,
  evalBuiltin: (
    name: string,
    args: readonly IrExpr[],
    env: ReadonlyMap<string, CanonValue>,
    irArea: IrArea,
    area: AreaEnv,
    program: ProgramEnv,
    selfVal: CanonValue | undefined,
    depth: number,
    expectedHint: SemType | undefined,
    stateReader: StateReaderHooks | undefined,
    evalRec: EvalIrExprFn,
  ) => CanonValue,
  handleSpecialBuiltin: (bName: string) => CanonValue | null,
  handleUnionVariant?: (t: Extract<IrExpr, { kind: 'call' }>['target']) => CanonValue,
): CanonValue {
  const bName = expr.kind === 'builtin' ? expr.name : expr.target.kind === 'builtin' ? expr.target.name : '';
  if (bName !== '') {
    const special = handleSpecialBuiltin(bName);
    if (special !== null) return special;
    return evalBuiltin(bName, expr.args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalRec);
  }
  if (expr.kind === 'call') {
    if (expr.target.kind === 'union_variant' && handleUnionVariant !== undefined) {
      return handleUnionVariant(expr.target);
    }
    return evalIrCallWithOverlayArgs(
      expr,
      env,
      prefix,
      irArea,
      area,
      program,
      selfVal,
      depth,
      stateReader,
      expectedHint,
      (a, h) => evalRec(a, env, irArea, area, program, selfVal, depth + 1, stateReader, h),
      evalBase,
    );
  }
  return evalBase(expr, env, irArea, area, program, selfVal, depth, stateReader, expectedHint);
}

/** Evaluates shared overlay control-flow IR nodes (`paren`/`labeled`/`unary`/`binary`/`if`/`let`/`match`). */
export function evalIrOverlayNode(
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  expectedHint: SemType | undefined,
  evalRec: EvalIrExprFn,
  exhaustMsg: string,
  onLetBound?: (val: CanonValue, letExpr: Extract<IrExpr, { kind: 'let' }>) => void,
): CanonValue | null {
  const ev = (e: IrExpr, nextEnv: ReadonlyMap<string, CanonValue> = env, hint?: SemType): CanonValue =>
    evalRec(e, nextEnv, irArea, area, program, selfVal, depth + 1, stateReader, hint);
  switch (expr.kind) {
    case 'paren':
      return ev(expr.inner, env, expectedHint);
    case 'labeled':
      return ev(expr.expr, env, expectedHint);
    case 'unary':
      return evalUnaryCanonValue(expr.op, ev(expr.operand));
    case 'binary':
      return evalIrBinary(expr, env, irArea, area, program, selfVal, depth, stateReader, evalRec);
    case 'if':
      return evalIrIfWith(
        ev(expr.cond),
        () => ev(expr.thenExpr, env, expectedHint),
        () => ev(expr.elseExpr, env, expectedHint),
      );
    case 'let': {
      const bound = ev(expr.value, env, expr.declaredType);
      onLetBound?.(bound, expr);
      const nextEnv = new Map(env);
      nextEnv.set(expr.name, bound);
      return ev(expr.body, nextEnv, expectedHint);
    }
    case 'match':
      return evalIrMatchWith(ev(expr.scrutinee), expr.arms, env, (armExpr, nextEnv) => ev(armExpr, nextEnv, expectedHint), exhaustMsg);
    default:
      return null;
  }
}

/** Evaluates a Core IR `if` node using the caller's recursive operand evaluator. */
export function evalIrIfWith<T>(cond: CanonValue, evalThen: () => T, evalElse: () => T): T {
  if (cond.kind !== 'bool') throw new EvalAbortError('if condition must be Bool.');
  return cond.value ? evalThen() : evalElse();
}

/** Evaluates a unary `not` or `-` operation over a `CanonValue`. */
export function evalUnaryCanonValue(op: 'not' | '-', val: CanonValue): CanonValue {
  if (op === 'not') {
    if (val.kind !== 'bool') throw new EvalAbortError('Unary not requires bool.');
    return { kind: 'bool', value: !val.value };
  }
  if (val.kind === 'duration') return { kind: 'duration', ticks: -val.ticks };
  if (val.kind === 'decimal') return negDecimal(val);
  if (val.kind !== 'int') throw new EvalAbortError('Unary - requires int, decimal, or duration.');
  return { kind: 'int', value: -val.value };
}

/** Evaluates a Core IR `match` arm binding using `matchIrPattern` and `evalArm`. */
export function evalIrMatchWith<T>(
  sv: CanonValue,
  arms: readonly Extract<IrExpr, { kind: 'match' }>['arms'][number][],
  baseEnv: ReadonlyMap<string, CanonValue>,
  evalArm: (armExpr: IrExpr, nextEnv: ReadonlyMap<string, CanonValue>) => T,
  exhaustMsg: string,
): T {
  for (const arm of arms) {
    const m = matchIrPattern(arm.pattern, sv);
    if (m !== null) {
      const nextEnv = new Map(baseEnv);
      for (const [k, v] of m) nextEnv.set(k, v);
      return evalArm(arm.expr, nextEnv);
    }
  }
  throw new EvalAbortError(exhaustMsg);
}

/** Evaluates a Core IR binary expression using `divInt`/`modInt` and balanced hint propagation. */
export function evalIrBinary(
  expr: Extract<IrExpr, { kind: 'binary' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  const ev = (e: IrExpr, hint?: SemType): CanonValue => evalExpr(e, env, irArea, area, program, selfVal, depth, stateReader, hint);
  const pair = (): readonly [CanonValue, CanonValue] =>
    evalIrBalancedPair(expr.left, expr.right, env, irArea, area, program, selfVal, depth, stateReader, evalExpr);

  switch (expr.op) {
    case 'and': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"and" expects Bool.');
      if (!l.value) return { kind: 'bool', value: false };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"and" expects Bool.');
      return r;
    }
    case 'or': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"or" expects Bool.');
      if (l.value) return { kind: 'bool', value: true };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"or" expects Bool.');
      return r;
    }
    case 'implies': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"implies" expects Bool.');
      if (!l.value) return { kind: 'bool', value: true };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"implies" expects Bool.');
      return r;
    }
    case '==': {
      const [l, r] = pair();
      return { kind: 'bool', value: canonValueEquals(l, r) };
    }
    case '!=': {
      const [l, r] = pair();
      return { kind: 'bool', value: !canonValueEquals(l, r) };
    }
    case '<':
    case '<=':
    case '>':
    case '>=': {
      const [l, r] = pair();
      if (l.kind === 'set' && r.kind === 'set') {
        const isSub = l.elements.every(el => r.elements.some(rel => canonValueEquals(el, rel)));
        const isSup = r.elements.every(rel => l.elements.some(el => canonValueEquals(el, rel)));
        if (expr.op === '<=') return { kind: 'bool', value: isSub };
        if (expr.op === '<') return { kind: 'bool', value: isSub && l.elements.length < r.elements.length };
        if (expr.op === '>=') return { kind: 'bool', value: isSup };
        return { kind: 'bool', value: isSup && l.elements.length > r.elements.length };
      }
      const cmpOrdered = (a: bigint | number, b: bigint | number): CanonValue => ({
        kind: 'bool',
        value: expr.op === '<' ? a < b : expr.op === '<=' ? a <= b : expr.op === '>' ? a > b : a >= b,
      });
      if (l.kind === 'decimal' && r.kind === 'decimal') return cmpOrdered(cmpDecimal(l, r), 0);
      if (l.kind === 'bytes' && r.kind === 'bytes') return cmpOrdered(bytesCompare(l.value, r.value), 0);
      if (l.kind === 'int' && r.kind === 'int') return cmpOrdered(l.value, r.value);
      if ((l.kind === 'timestamp' && r.kind === 'timestamp') || (l.kind === 'duration' && r.kind === 'duration')) {
        return cmpOrdered(l.ticks, r.ticks);
      }
      if (l.kind === 'enum' && r.kind === 'enum' && l.intValue !== undefined && r.intValue !== undefined) {
        return cmpOrdered(l.intValue, r.intValue);
      }
      if (l.kind === 'lattice' && r.kind === 'lattice') {
        const rawT = (program.areas.get(l.area) ?? area).types.get(l.name);
        const lu = rawT !== undefined ? unwrapType(rawT.semType) : undefined;
        if (lu?.kind === 'lattice' && lu.leqMatrix !== undefined) {
          const leq = (a: number, b: number) => lu.leqMatrix![a]![b]!;
          const v =
            expr.op === '<='
              ? leq(l.ordinal, r.ordinal)
              : expr.op === '<'
                ? l.ordinal !== r.ordinal && leq(l.ordinal, r.ordinal)
                : expr.op === '>='
                  ? leq(r.ordinal, l.ordinal)
                  : l.ordinal !== r.ordinal && leq(r.ordinal, l.ordinal);
          return { kind: 'bool', value: v };
        }
        const v =
          expr.op === '<'
            ? l.ordinal < r.ordinal
            : expr.op === '<='
              ? l.ordinal <= r.ordinal
              : expr.op === '>'
                ? l.ordinal > r.ordinal
                : l.ordinal >= r.ordinal;
        return { kind: 'bool', value: v };
      }
      throw new EvalAbortError(`Unsupported comparison "${expr.op}" on ${l.kind} and ${r.kind}.`);
    }
    case '+':
    case '-':
    case '*':
    case 'div':
    case 'mod': {
      const l = ev(expr.left),
        r = ev(expr.right);
      if (l.kind === 'decimal' && r.kind === 'decimal') {
        try {
          if (expr.op === '+') return addDecimal(l, r);
          if (expr.op === '-') return subDecimal(l, r);
          if (expr.op === '*') return mulDecimal(l, r);
        } catch (err) {
          throw new EvalAbortError(err instanceof Error ? err.message : String(err));
        }
        throw new EvalAbortError(`Operator "${expr.op}" is not allowed on Decimal values.`);
      }
      if (expr.op === '+') {
        if ((l.kind === 'timestamp' && r.kind === 'duration') || (l.kind === 'duration' && r.kind === 'timestamp')) {
          return { kind: 'timestamp', ticks: l.ticks + r.ticks };
        }
        if (l.kind === 'duration' && r.kind === 'duration') return { kind: 'duration', ticks: l.ticks + r.ticks };
      } else if (expr.op === '-') {
        if (l.kind === 'timestamp' && r.kind === 'duration') return { kind: 'timestamp', ticks: l.ticks - r.ticks };
        if (l.kind === 'timestamp' && r.kind === 'timestamp') return { kind: 'duration', ticks: l.ticks - r.ticks };
        if (l.kind === 'duration' && r.kind === 'duration') return { kind: 'duration', ticks: l.ticks - r.ticks };
      } else if (expr.op === '*') {
        if (l.kind === 'duration' && r.kind === 'int') return { kind: 'duration', ticks: l.ticks * r.value };
        if (l.kind === 'int' && r.kind === 'duration') return { kind: 'duration', ticks: l.value * r.ticks };
      } else if (expr.op === 'div' && l.kind === 'duration' && r.kind === 'int') {
        try {
          return { kind: 'duration', ticks: divInt(l.ticks, r.value) };
        } catch (err) {
          throw new EvalAbortError(err instanceof Error ? err.message : String(err));
        }
      }
      if (l.kind !== 'int' || r.kind !== 'int') throw new EvalAbortError(`Arithmetic "${expr.op}" expects Int.`);
      if (expr.op === '+') return { kind: 'int', value: l.value + r.value };
      if (expr.op === '-') return { kind: 'int', value: l.value - r.value };
      if (expr.op === '*') return { kind: 'int', value: l.value * r.value };
      try {
        return { kind: 'int', value: expr.op === 'div' ? divInt(l.value, r.value) : modInt(l.value, r.value) };
      } catch (err) {
        throw new EvalAbortError(err instanceof Error ? err.message : String(err));
      }
    }
    case '..':
      throw new EvalAbortError('Standalone range ".." cannot be evaluated.');
    case 'in':
    case 'not in': {
      const rightInner = unwrapIrParens(expr.right);
      if (rightInner.kind === 'type_ref') {
        const subT = unwrapType(rightInner.type);
        if (subT.kind === 'subset' || subT.kind === 'enum') {
          const l = ev(expr.left, rightInner.type);
          if (l.kind !== 'enum') throw new EvalAbortError(`"in ${subT.name}" requires an enum value.`);
          const has = subT.members.includes(l.member);
          return { kind: 'bool', value: expr.op === 'in' ? has : !has };
        }
      }
      const r = ev(expr.right);
      let contains: boolean;
      if (r.kind === 'set' || r.kind === 'list') {
        if (r.elements.length === 0 && isIrPotentiallyAmbiguous(expr.left)) return { kind: 'bool', value: expr.op === 'not in' };
        const hint = r.elements.length > 0 ? canonValueToSemTypeHint(r.elements[0]!, area, program) : undefined;
        const l = ev(expr.left, hint);
        contains = r.elements.some(el => canonValueEquals(l, el));
      } else if (r.kind === 'map') {
        if (r.entries.length === 0 && isIrPotentiallyAmbiguous(expr.left)) return { kind: 'bool', value: expr.op === 'not in' };
        const hint = r.entries.length > 0 ? canonValueToSemTypeHint(r.entries[0]!.key, area, program) : undefined;
        const l = ev(expr.left, hint);
        contains = r.entries.some(entry => canonValueEquals(l, entry.key));
      } else {
        throw new EvalAbortError(`Right operand of "${expr.op}" is not iterable.`);
      }
      return { kind: 'bool', value: expr.op === 'in' ? contains : !contains };
    }
    case 'union':
    case 'inter':
    case 'diff': {
      const [l, r] = pair();
      if (l.kind !== 'set' || r.kind !== 'set') throw new EvalAbortError(`Set operation "${expr.op}" expects sets.`);
      if (expr.op === 'union') return makeCanonSet([...l.elements, ...r.elements]);
      if (expr.op === 'inter') return makeCanonSet(l.elements.filter(el => r.elements.some(rel => canonValueEquals(el, rel))));
      return makeCanonSet(l.elements.filter(el => !r.elements.some(rel => canonValueEquals(el, rel))));
    }
  }
}
