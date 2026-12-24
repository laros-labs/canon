import type { AreaEnv, ProgramEnv } from '../env.ts';
import { divInt, modInt } from '../ir/canonical.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { addDecimal, cmpDecimal, mulDecimal, subDecimal } from './decimal.ts';
import { canonValueToSemTypeHint, evalIrBalancedPair, isIrPotentiallyAmbiguous, type EvalIrExprFn } from './hints.ts';
import { canonValueEquals, EvalAbortError, makeCanonSet, type CanonValue, type StateReaderHooks } from './values.ts';

function unwrapIrParens(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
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
      if (l.kind === 'decimal' && r.kind === 'decimal') {
        const c = cmpDecimal(l, r);
        const v = expr.op === '<' ? c < 0 : expr.op === '<=' ? c <= 0 : expr.op === '>' ? c > 0 : c >= 0;
        return { kind: 'bool', value: v };
      }
      if (l.kind === 'int' && r.kind === 'int') {
        const v =
          expr.op === '<'
            ? l.value < r.value
            : expr.op === '<='
              ? l.value <= r.value
              : expr.op === '>'
                ? l.value > r.value
                : l.value >= r.value;
        return { kind: 'bool', value: v };
      }
      if ((l.kind === 'timestamp' && r.kind === 'timestamp') || (l.kind === 'duration' && r.kind === 'duration')) {
        const v =
          expr.op === '<'
            ? l.ticks < r.ticks
            : expr.op === '<='
              ? l.ticks <= r.ticks
              : expr.op === '>'
                ? l.ticks > r.ticks
                : l.ticks >= r.ticks;
        return { kind: 'bool', value: v };
      }
      if (l.kind === 'enum' && r.kind === 'enum' && l.intValue !== undefined && r.intValue !== undefined) {
        const v =
          expr.op === '<'
            ? l.intValue < r.intValue
            : expr.op === '<='
              ? l.intValue <= r.intValue
              : expr.op === '>'
                ? l.intValue > r.intValue
                : l.intValue >= r.intValue;
        return { kind: 'bool', value: v };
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
      let contains = false;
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
