import type { AreaEnv, ProgramEnv } from '../env.ts';
import { decimalFromIntPrecision } from '../checker/decimal-check.ts';
import type { IrArea, IrCombinatorExpr, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import {
  absDecimal,
  CanonDecimalError,
  decimalFromInt,
  divDecimal,
  fitDecimal,
  roundDecimal,
  type CanonDecimal,
  type RoundingMode,
} from './decimal.ts';
import {
  intervalAdjacent,
  intervalContains,
  intervalContainsElem,
  intervalIntersect,
  intervalIsEmpty,
  intervalOf,
  intervalOverlaps,
  intervalSpanDecimal,
  intervalSpanInt,
  intervalSpanTimestamp,
} from './interval.ts';
import type { EvalIrExprFn } from './hints.ts';
import { canonValueEquals, compareCanonValues, EvalAbortError, makeCanonMap, type CanonValue, type StateReaderHooks } from './values.ts';

function asRoundingMode(v: CanonValue): RoundingMode {
  if (v.kind !== 'enum' || v.name !== 'RoundingMode') {
    throw new EvalAbortError(`Expected RoundingMode enum value, got ${v.kind}.`);
  }
  return v.member as RoundingMode;
}

function asIntNumber(v: CanonValue, label: string): number {
  if (v.kind !== 'int') throw new EvalAbortError(`Expected Int ${label}, got ${v.kind}.`);
  return Number(v.value);
}

function extractConstIrBigInt(expr: IrExpr): bigint | null {
  if (expr.kind === 'int') return expr.value;
  if (expr.kind === 'unary' && expr.op === '-') {
    const inner = extractConstIrBigInt(expr.operand);
    return inner !== null ? -inner : null;
  }
  if (expr.kind === 'paren') return extractConstIrBigInt(expr.inner);
  return null;
}

function wrapDecimalErr<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof CanonDecimalError) throw new EvalAbortError(err.message);
    throw err;
  }
}

export function evalCombinatorExpr(
  expr: IrCombinatorExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  const ev = (e: IrExpr, nextEnv: ReadonlyMap<string, CanonValue> = env, hint?: SemType): CanonValue =>
    evalExpr(e, nextEnv, irArea, area, program, selfVal, depth, stateReader, hint);
  const src = ev(expr.list);
  if (src.kind !== 'list') throw new EvalAbortError(`${expr.combinator} expects List, got ${src.kind}.`);
  const items = src.elements;

  const bindItem = (item: CanonValue): Map<string, CanonValue> => {
    const next = new Map(env);
    next.set(expr.itemParam, item);
    return next;
  };

  switch (expr.combinator) {
    case 'list_map':
      return { kind: 'list', elements: items.map(it => ev(expr.body, bindItem(it))) };
    case 'list_filter': {
      const out: CanonValue[] = [];
      for (const it of items) {
        const keep = ev(expr.body, bindItem(it));
        if (keep.kind === 'bool' && keep.value) out.push(it);
      }
      return { kind: 'list', elements: out };
    }
    case 'list_flat_map': {
      const out: CanonValue[] = [];
      for (const it of items) {
        const res = ev(expr.body, bindItem(it));
        if (res.kind !== 'list') throw new EvalAbortError(`list_flat_map lambda must return List, got ${res.kind}.`);
        out.push(...res.elements);
      }
      return { kind: 'list', elements: out };
    }
    case 'list_fold': {
      let acc = ev(expr.init!, env, expr.accType);
      const accParam = expr.accParam!;
      for (const it of items) {
        const next = new Map(env);
        next.set(accParam, acc);
        next.set(expr.itemParam, it);
        acc = ev(expr.body, next, expr.accType);
      }
      return acc;
    }
    case 'list_any': {
      for (const it of items) {
        const b = ev(expr.body, bindItem(it));
        if (b.kind === 'bool' && b.value) return { kind: 'bool', value: true };
      }
      return { kind: 'bool', value: false };
    }
    case 'list_all': {
      for (const it of items) {
        const b = ev(expr.body, bindItem(it));
        if (b.kind !== 'bool' || !b.value) return { kind: 'bool', value: false };
      }
      return { kind: 'bool', value: true };
    }
    case 'list_count': {
      let count = 0n;
      for (const it of items) {
        const b = ev(expr.body, bindItem(it));
        if (b.kind === 'bool' && b.value) count += 1n;
      }
      return { kind: 'int', value: count };
    }
    case 'list_find': {
      for (const it of items) {
        const b = ev(expr.body, bindItem(it));
        if (b.kind === 'bool' && b.value) return { kind: 'option', value: it };
      }
      return { kind: 'option', value: null };
    }
    case 'list_partition': {
      const yes: CanonValue[] = [];
      const no: CanonValue[] = [];
      for (const it of items) {
        const b = ev(expr.body, bindItem(it));
        if (b.kind === 'bool' && b.value) yes.push(it);
        else no.push(it);
      }
      return {
        kind: 'tuple',
        elements: [
          { kind: 'list', elements: yes },
          { kind: 'list', elements: no },
        ],
      };
    }
    case 'list_dedup_by': {
      const seenKeys: CanonValue[] = [];
      const out: CanonValue[] = [];
      for (const it of items) {
        const k = ev(expr.body, bindItem(it));
        if (!seenKeys.some(sk => canonValueEquals(sk, k))) {
          seenKeys.push(k);
          out.push(it);
        }
      }
      return { kind: 'list', elements: out };
    }
    case 'list_group_by': {
      const groups: { key: CanonValue; values: CanonValue[] }[] = [];
      for (const it of items) {
        const k = ev(expr.body, bindItem(it));
        const hit = groups.find(g => canonValueEquals(g.key, k));
        if (hit !== undefined) hit.values.push(it);
        else groups.push({ key: k, values: [it] });
      }
      return makeCanonMap(groups.map(g => ({ key: g.key, value: { kind: 'list', elements: g.values } })));
    }
    case 'list_sort_by': {
      const sortKeys = expr.sortKeys ?? [
        { direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? { kind: 'error' as const }, span: expr.span },
      ];
      const decorated = items.map((item, idx) => {
        const bEnv = bindItem(item);
        return { item, idx, keys: sortKeys.map(sk => ev(sk.expr, bEnv)) };
      });
      decorated.sort((a, b) => {
        for (let i = 0; i < sortKeys.length; i++) {
          const cmp = compareCanonValues(a.keys[i]!, b.keys[i]!);
          if (cmp !== 0) return sortKeys[i]!.direction === 'desc' ? -cmp : cmp;
        }
        return a.idx - b.idx;
      });
      return { kind: 'list', elements: decorated.map(d => d.item) };
    }
    case 'list_min_by':
    case 'list_max_by': {
      if (items.length === 0) return { kind: 'option', value: null };
      let bestItem = items[0]!;
      let bestKey = ev(expr.body, bindItem(bestItem));
      for (let i = 1; i < items.length; i++) {
        const it = items[i]!;
        const k = ev(expr.body, bindItem(it));
        const cmp = compareCanonValues(k, bestKey);
        if (expr.combinator === 'list_min_by' ? cmp < 0 : cmp > 0) {
          bestItem = it;
          bestKey = k;
        }
      }
      return { kind: 'option', value: bestItem };
    }
  }
}

export function evalV09Builtin(
  name: string,
  args: readonly IrExpr[],
  ev: (e: IrExpr, hint?: SemType) => CanonValue,
  _expectedHint?: SemType,
): CanonValue | undefined {
  switch (name) {
    case 'list_take': {
      const xs = ev(args[0]!);
      const n = ev(args[1]!);
      if (xs.kind !== 'list' || n.kind !== 'int') throw new EvalAbortError('list_take expects (List, Int).');
      if (n.value <= 0n) return { kind: 'list', elements: [] };
      const limit = n.value >= BigInt(xs.elements.length) ? xs.elements.length : Number(n.value);
      return { kind: 'list', elements: xs.elements.slice(0, limit) };
    }
    case 'div_decimal': {
      const num = ev(args[0]!);
      const den = ev(args[1]!);
      const scale = asIntNumber(ev(args[2]!), 'scale');
      const mode = asRoundingMode(ev(args[3]!));
      if (num.kind !== 'decimal' || den.kind !== 'decimal') throw new EvalAbortError('div_decimal expects Decimal operands.');
      return wrapDecimalErr(() => divDecimal(num, den, scale, mode));
    }
    case 'round_decimal': {
      const val = ev(args[0]!);
      const scale = asIntNumber(ev(args[1]!), 'scale');
      const mode = asRoundingMode(ev(args[2]!));
      if (val.kind !== 'decimal') throw new EvalAbortError('round_decimal expects Decimal value.');
      return wrapDecimalErr(() => roundDecimal(val, scale, mode));
    }
    case 'fit_decimal': {
      const val = ev(args[0]!);
      const p = asIntNumber(ev(args[1]!), 'precision');
      const s = asIntNumber(ev(args[2]!), 'scale');
      if (val.kind !== 'decimal') throw new EvalAbortError('fit_decimal expects Decimal value.');
      const res = fitDecimal(val, p, s);
      return res.ok
        ? { kind: 'result', ok: true, value: res.value }
        : { kind: 'result', ok: false, value: { kind: 'string', value: res.error } };
    }
    case 'decimal_from_int': {
      const val = ev(args[0]!);
      const scale = asIntNumber(ev(args[1]!), 'scale');
      if (val.kind !== 'int') throw new EvalAbortError('decimal_from_int expects Int value.');
      const maxPrecision = decimalFromIntPrecision(extractConstIrBigInt(args[0]!), scale);
      return wrapDecimalErr(() => decimalFromInt(val.value, scale, maxPrecision));
    }
    case 'abs_decimal': {
      const val = ev(args[0]!);
      if (val.kind !== 'decimal') throw new EvalAbortError('abs_decimal expects Decimal value.');
      return absDecimal(val);
    }
    case 'interval_of': {
      const start = ev(args[0]!);
      const end = ev(args[1]!);
      try {
        return intervalOf(start, end, compareCanonValues);
      } catch (err) {
        throw new EvalAbortError(err instanceof Error ? err.message : String(err));
      }
    }
    case 'interval_is_empty': {
      const i = ev(args[0]!);
      if (i.kind !== 'interval') throw new EvalAbortError('interval_is_empty expects Interval.');
      return { kind: 'bool', value: intervalIsEmpty(i, compareCanonValues) };
    }
    case 'interval_overlaps': {
      const a = ev(args[0]!);
      const b = ev(args[1]!);
      if (a.kind !== 'interval' || b.kind !== 'interval') throw new EvalAbortError('interval_overlaps expects Interval operands.');
      return { kind: 'bool', value: intervalOverlaps(a, b, compareCanonValues) };
    }
    case 'interval_contains_elem': {
      const i = ev(args[0]!);
      const x = ev(args[1]!);
      if (i.kind !== 'interval') throw new EvalAbortError('interval_contains_elem expects Interval.');
      return { kind: 'bool', value: intervalContainsElem(i, x, compareCanonValues) };
    }
    case 'interval_contains': {
      const outer = ev(args[0]!);
      const inner = ev(args[1]!);
      if (outer.kind !== 'interval' || inner.kind !== 'interval') throw new EvalAbortError('interval_contains expects Interval operands.');
      return { kind: 'bool', value: intervalContains(outer, inner, compareCanonValues) };
    }
    case 'interval_adjacent': {
      const a = ev(args[0]!);
      const b = ev(args[1]!);
      if (a.kind !== 'interval' || b.kind !== 'interval') throw new EvalAbortError('interval_adjacent expects Interval operands.');
      return { kind: 'bool', value: intervalAdjacent(a, b, compareCanonValues) };
    }
    case 'interval_intersect': {
      const a = ev(args[0]!);
      const b = ev(args[1]!);
      if (a.kind !== 'interval' || b.kind !== 'interval') throw new EvalAbortError('interval_intersect expects Interval operands.');
      return { kind: 'option', value: intervalIntersect(a, b, compareCanonValues) };
    }
    case 'interval_span': {
      const i = ev(args[0]!);
      if (i.kind !== 'interval') throw new EvalAbortError('interval_span expects Interval.');
      const argT = unwrapType(args[0]!.type);
      const eu = argT.kind === 'interval' ? unwrapType(argT.elem) : undefined;
      if (i.start.kind === 'int' && i.end.kind === 'int') {
        return { kind: 'int', value: intervalSpanInt({ kind: 'interval', start: i.start.value, end: i.end.value }) };
      }
      if (i.start.kind === 'timestamp' && i.end.kind === 'timestamp') {
        return { kind: 'duration', ticks: intervalSpanTimestamp({ kind: 'interval', start: i.start.ticks, end: i.end.ticks }) };
      }
      if (i.start.kind === 'decimal' && i.end.kind === 'decimal') {
        return wrapDecimalErr(() => intervalSpanDecimal({ kind: 'interval', start: i.start as CanonDecimal, end: i.end as CanonDecimal }));
      }
      throw new EvalAbortError(`Unsupported interval_span element type: ${eu?.kind ?? i.start.kind}.`);
    }
    default:
      return undefined;
  }
}
