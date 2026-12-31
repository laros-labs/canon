import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { IrArea, IrExpr } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { indexOfCodePoints, sliceCodePoints } from './codepoint.ts';
import { sumDecimals, type CanonDecimal } from './decimal.ts';
import { evalIrBalancedPair, type EvalIrExprFn } from './hints.ts';
import {
  canonValueEquals,
  compareCanonValues,
  EvalAbortError,
  makeCanonMap,
  makeCanonSet,
  type CanonValue,
  type StateReaderHooks,
} from './values.ts';

function lookupLatticeSem(area: AreaEnv, program: ProgramEnv, lArea: string, lName: string) {
  const owner = program.areas.get(lArea) ?? area;
  const raw = owner.types.get(lName);
  const u = raw !== undefined ? unwrapType(raw.semType) : undefined;
  return u?.kind === 'lattice' ? u : undefined;
}

export function evalLatticeJoinMeet(op: 'join' | 'meet', a: CanonValue, b: CanonValue, area: AreaEnv, program: ProgramEnv): CanonValue {
  if (a.kind !== 'lattice' || b.kind !== 'lattice') {
    throw new EvalAbortError(`${op} requires lattice operands, got ${a.kind} and ${b.kind}.`);
  }
  const lt = lookupLatticeSem(area, program, a.area, a.name);
  if (lt === undefined) {
    throw new EvalAbortError(`Unknown lattice ${a.area}::${a.name}.`);
  }
  const matrix = op === 'join' ? lt.joinMatrix : lt.meetMatrix;
  const idx =
    matrix !== undefined ? matrix[a.ordinal]![b.ordinal]! : op === 'join' ? Math.max(a.ordinal, b.ordinal) : Math.min(a.ordinal, b.ordinal);
  return { kind: 'lattice', area: a.area, name: a.name, member: lt.members[idx]!, ordinal: idx };
}

/** Evaluates `closure(...)` and `closure_inclusive(...)` via fixed-point BFS. */
export function evalClosureExpr(
  expr: Extract<IrExpr, { kind: 'closure' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  const ev = (e: IrExpr, curEnv = env, hint?: SemType) => evalExpr(e, curEnv, irArea, area, program, selfVal, depth, stateReader, hint);
  const rootsVal = ev(expr.roots);
  const rawRoots = expr.rootsIsSet
    ? rootsVal.kind === 'set'
      ? rootsVal.elements
      : (() => {
          throw new EvalAbortError(`closure roots expected Set, got ${rootsVal.kind}.`);
        })()
    : [rootsVal];
  const contains = (arr: readonly CanonValue[], v: CanonValue) => arr.some(x => canonValueEquals(x, v));
  const reached: CanonValue[] = [];
  const frontier: CanonValue[] = [];
  const expanded: CanonValue[] = [];
  for (const r of rawRoots) {
    if (!contains(frontier, r)) {
      frontier.push(r);
      expanded.push(r);
    }
    if (expr.inclusive && !contains(reached, r)) reached.push(r);
  }
  while (frontier.length > 0) {
    const cur = frontier.shift()!;
    const nextEnv = new Map(env);
    nextEnv.set(expr.item, cur);
    const stepVal = ev(expr.step, nextEnv);
    let nextItems: readonly CanonValue[];
    if (expr.stepIsSet) {
      if (stepVal.kind !== 'set') throw new EvalAbortError(`closure step expected Set, got ${stepVal.kind}.`);
      nextItems = stepVal.elements;
    } else {
      if (stepVal.kind !== 'option') throw new EvalAbortError(`closure step expected Option, got ${stepVal.kind}.`);
      nextItems = stepVal.value !== null ? [stepVal.value] : [];
    }
    for (const nxt of nextItems) {
      if (!contains(reached, nxt)) reached.push(nxt);
      if (!contains(expanded, nxt)) {
        expanded.push(nxt);
        frontier.push(nxt);
      }
    }
  }
  return makeCanonSet(reached);
}

/** Evaluates Wave 2 v0.6 built-in calls; returns `undefined` if `name` is handled elsewhere. */
export function evalV06Builtin(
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
  evalExpr: EvalIrExprFn,
): CanonValue | undefined {
  const ev = (e: IrExpr, hint?: SemType): CanonValue => evalExpr(e, env, irArea, area, program, selfVal, depth, stateReader, hint);
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'join':
    case 'meet': {
      const [a, b] = evalIrBalancedPair(args[0]!, args[1]!, env, irArea, area, program, selfVal, depth, stateReader, evalExpr);
      return evalLatticeJoinMeet(name, a, b, area, program);
    }
    case 'join_of':
    case 'meet_of': {
      const col = ev(args[0]!);
      if (col.kind !== 'set' && col.kind !== 'list') throw new EvalAbortError(`${name} expects Set or List.`);
      if (col.elements.length === 0) return ev(args[1]!, expectedHint);
      const op = name === 'join_of' ? 'join' : 'meet';
      let acc = col.elements[0]!;
      for (let i = 1; i < col.elements.length; i++) {
        acc = evalLatticeJoinMeet(op, acc, col.elements[i]!, area, program);
      }
      return acc;
    }
    case 'count': {
      const col = ev(args[0]!);
      if (col.kind === 'set') return { kind: 'int', value: BigInt(col.elements.length) };
      if (col.kind === 'map') return { kind: 'int', value: BigInt(col.entries.length) };
      throw new EvalAbortError(`count expects Set or Map, got ${col.kind}.`);
    }
    case 'union_all': {
      const col = ev(args[0]!);
      if (col.kind !== 'set' && col.kind !== 'list') throw new EvalAbortError('union_all expects Set or List of Sets.');
      const all: CanonValue[] = [];
      for (const el of col.elements) {
        if (el.kind !== 'set') throw new EvalAbortError(`union_all element must be Set, got ${el.kind}.`);
        all.push(...el.elements);
      }
      return makeCanonSet(all);
    }
    case 'disjoint':
    case 'subset_of': {
      const [s1, s2] = evalIrBalancedPair(args[0]!, args[1]!, env, irArea, area, program, selfVal, depth, stateReader, evalExpr);
      if (s1.kind !== 'set' || s2.kind !== 'set') throw new EvalAbortError(`${name} expects two Sets.`);
      const ok =
        name === 'disjoint'
          ? !s1.elements.some(x => s2.elements.some(y => canonValueEquals(x, y)))
          : s1.elements.every(x => s2.elements.some(y => canonValueEquals(x, y)));
      return { kind: 'bool', value: ok };
    }
    case 'to_set': {
      const xs = ev(args[0]!);
      if (xs.kind !== 'list') throw new EvalAbortError(`to_set expects List, got ${xs.kind}.`);
      return makeCanonSet(xs.elements);
    }
    case 'to_list': {
      const s = ev(args[0]!);
      if (s.kind !== 'set') throw new EvalAbortError(`to_list expects Set, got ${s.kind}.`);
      const argColT = unwrapType(args[0]!.type);
      const elemU = argColT.kind === 'set' ? unwrapType(argColT.elem) : undefined;
      if (elemU?.kind === 'entity' && elemU.keyField !== undefined && stateReader !== undefined) {
        const kf = elemU.keyField;
        const sorted = [...s.elements].sort((a, b) => {
          if (a.kind !== 'handle' || b.kind !== 'handle') return compareCanonValues(a, b);
          return compareCanonValues(stateReader.readEntityField(a, kf, elemU.area), stateReader.readEntityField(b, kf, elemU.area));
        });
        return { kind: 'list', elements: sorted };
      }
      return { kind: 'list', elements: [...s.elements].sort(compareCanonValues) };
    }
    case 'sum': {
      const col = ev(args[0]!);
      if (col.kind !== 'set' && col.kind !== 'list') throw new EvalAbortError(`sum expects Set or List, got ${col.kind}.`);
      const argColT = unwrapType(args[0]!.type);
      const argElemU = argColT.kind === 'set' || argColT.kind === 'list' ? unwrapType(argColT.elem) : undefined;
      if (argElemU?.kind === 'decimal') {
        const decs = col.elements.map(el => {
          if (el.kind !== 'decimal') throw new EvalAbortError(`sum element must be Decimal, got ${el.kind}.`);
          return el as CanonDecimal;
        });
        return sumDecimals(decs, argElemU.scale);
      }
      if (col.elements.length > 0 && col.elements[0]!.kind === 'decimal') {
        const decs = col.elements as readonly CanonDecimal[];
        const maxScale = decs.reduce((m, d) => Math.max(m, d.scale), 0);
        return sumDecimals(decs, maxScale);
      }
      const isDur = argElemU?.kind === 'duration' || hintU?.kind === 'duration';
      if (col.elements.length === 0) return isDur ? { kind: 'duration', ticks: 0n } : { kind: 'int', value: 0n };
      let total = 0n;
      let kind: 'int' | 'duration' = isDur ? 'duration' : 'int';
      for (const el of col.elements) {
        if (el.kind === 'duration') {
          kind = 'duration';
          total += el.ticks;
        } else if (el.kind === 'int') {
          total += el.value;
        } else {
          throw new EvalAbortError(`sum element must be Int, Decimal, or Duration, got ${el.kind}.`);
        }
      }
      return kind === 'duration' ? { kind: 'duration', ticks: total } : { kind: 'int', value: total };
    }
    case 'first':
    case 'last': {
      const xs = ev(args[0]!);
      if (xs.kind !== 'list') throw new EvalAbortError(`${name} expects List, got ${xs.kind}.`);
      if (xs.elements.length === 0) return { kind: 'option', value: null };
      const idx = name === 'first' ? 0 : xs.elements.length - 1;
      return { kind: 'option', value: xs.elements[idx]! };
    }
    case 'nth': {
      const xs = ev(args[0]!),
        idxVal = ev(args[1]!);
      if (xs.kind !== 'list' || idxVal.kind !== 'int') throw new EvalAbortError('nth expects List and Int.');
      if (idxVal.value < 0n || idxVal.value >= BigInt(xs.elements.length)) return { kind: 'option', value: null };
      return { kind: 'option', value: xs.elements[Number(idxVal.value)]! };
    }
    case 'slice': {
      const xs = ev(args[0]!),
        startV = ev(args[1]!),
        endV = ev(args[2]!);
      if (xs.kind !== 'list' || startV.kind !== 'int' || endV.kind !== 'int') {
        throw new EvalAbortError('slice expects List, Int, Int.');
      }
      const s = startV.value < 0n ? 0 : Number(startV.value);
      const e = endV.value < 0n ? 0 : Number(endV.value);
      return { kind: 'list', elements: xs.elements.slice(s, e) };
    }
    case 'flatten': {
      const xss = ev(args[0]!);
      if (xss.kind !== 'list') throw new EvalAbortError(`flatten expects List<List<T>>, got ${xss.kind}.`);
      const out: CanonValue[] = [];
      for (const el of xss.elements) {
        if (el.kind !== 'list') throw new EvalAbortError(`flatten element must be List, got ${el.kind}.`);
        out.push(...el.elements);
      }
      return { kind: 'list', elements: out };
    }
    case 'starts_with':
    case 'ends_with': {
      const a = ev(args[0]!),
        b = ev(args[1]!);
      if (a.kind !== 'string' || b.kind !== 'string') throw new EvalAbortError(`${name} expects two Strings.`);
      return { kind: 'bool', value: name === 'starts_with' ? a.value.startsWith(b.value) : a.value.endsWith(b.value) };
    }
    case 'concat_str': {
      const a = ev(args[0]!),
        b = ev(args[1]!);
      if (a.kind !== 'string' || b.kind !== 'string') throw new EvalAbortError('concat_str expects two Strings.');
      return { kind: 'string', value: a.value + b.value };
    }
    case 'int_to_str': {
      const n = ev(args[0]!);
      if (n.kind !== 'int') throw new EvalAbortError('int_to_str expects Int.');
      return { kind: 'string', value: n.value.toString() };
    }
    case 'slice_str': {
      const s = ev(args[0]!),
        st = ev(args[1]!),
        en = ev(args[2]!);
      if (s.kind !== 'string' || st.kind !== 'int' || en.kind !== 'int') {
        throw new EvalAbortError('slice_str expects (String, Int, Int).');
      }
      return { kind: 'string', value: sliceCodePoints(s.value, st.value, en.value) };
    }
    case 'join_str': {
      const parts = ev(args[0]!),
        sep = ev(args[1]!);
      if (parts.kind !== 'list' || sep.kind !== 'string') {
        throw new EvalAbortError('join_str expects (List<String>, String).');
      }
      const strs: string[] = [];
      for (const el of parts.elements) {
        if (el.kind !== 'string') throw new EvalAbortError(`join_str element must be String, got ${el.kind}.`);
        strs.push(el.value);
      }
      return { kind: 'string', value: strs.join(sep.value) };
    }
    case 'index_of_str': {
      const s = ev(args[0]!),
        sub = ev(args[1]!);
      const fromV = args[2] !== undefined ? ev(args[2]) : undefined;
      if (s.kind !== 'string' || sub.kind !== 'string' || (fromV !== undefined && fromV.kind !== 'int')) {
        throw new EvalAbortError('index_of_str expects (String, String[, Int]).');
      }
      const idx = indexOfCodePoints(s.value, sub.value, fromV !== undefined ? fromV.value : 0n);
      return idx === null ? { kind: 'option', value: null } : { kind: 'option', value: { kind: 'int', value: idx } };
    }
    case 'trim':
    case 'lower_ascii':
    case 'upper_ascii': {
      const s = ev(args[0]!);
      if (s.kind !== 'string') throw new EvalAbortError(`${name} expects String.`);
      const value = name === 'trim' ? s.value.trim() : name === 'lower_ascii' ? s.value.toLowerCase() : s.value.toUpperCase();
      return { kind: 'string', value };
    }
    case 'timestamp_of': {
      const n = ev(args[0]!);
      if (n.kind !== 'int') throw new EvalAbortError('timestamp_of expects Int.');
      return { kind: 'timestamp', ticks: n.value };
    }
    case 'duration_of': {
      const n = ev(args[0]!);
      if (n.kind !== 'int') throw new EvalAbortError('duration_of expects Int.');
      return { kind: 'duration', ticks: n.value };
    }
    case 'ticks_of': {
      const td = ev(args[0]!);
      if (td.kind !== 'timestamp' && td.kind !== 'duration') throw new EvalAbortError('ticks_of expects Timestamp or Duration.');
      return { kind: 'int', value: td.ticks };
    }
    case 'value_of': {
      const v = ev(args[0]!);
      if (v.kind === 'enum' && v.intValue !== undefined) {
        return { kind: 'int', value: BigInt(v.intValue) };
      }
      if (v.kind === 'enum' || v.kind === 'lattice') {
        const rawT = (program.areas.get(v.area) ?? area).types.get(v.name)?.semType;
        const u = rawT !== undefined ? unwrapType(rawT) : undefined;
        const iv = u !== undefined && (u.kind === 'enum' || u.kind === 'lattice') ? u.intValues?.get(v.member) : undefined;
        if (iv !== undefined) return { kind: 'int', value: BigInt(iv) };
      }
      throw new EvalAbortError(`value_of expects a numeric enum (: Int), got ${v.kind}.`);
    }
    case 'values': {
      const m = ev(args[0]!);
      if (m.kind !== 'map') throw new EvalAbortError(`values expects Map, got ${m.kind}.`);
      return makeCanonSet(m.entries.map(e => e.value));
    }
    case 'entries': {
      const m = ev(args[0]!);
      if (m.kind !== 'map') throw new EvalAbortError(`entries expects Map, got ${m.kind}.`);
      return { kind: 'list', elements: m.entries.map(e => ({ kind: 'tuple', elements: [e.key, e.value] })) };
    }
    default:
      return undefined;
  }
}

/** Evaluates `map_of` literals and `map_of([k -> v for x in iter where ...])` comprehensions. */
export function evalMapOfIrExpr(
  expr: Extract<IrExpr, { kind: 'map_of' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  if (expr.comp === undefined) {
    return makeCanonMap(
      expr.entries.map(e => ({
        key: evalExpr(e.key, env, irArea, area, program, selfVal, depth, stateReader),
        value: evalExpr(e.value, env, irArea, area, program, selfVal, depth, stateReader),
      })),
    );
  }
  const c = expr.comp;
  const src = evalExpr(c.iter, env, irArea, area, program, selfVal, depth, stateReader);
  if (src.kind !== 'list' && src.kind !== 'set') {
    throw new EvalAbortError(`Map comprehension source is not List/Set (${src.kind}).`);
  }
  const pairs: { key: CanonValue; value: CanonValue }[] = [];
  for (const item of src.elements) {
    const nextEnv = new Map(env);
    nextEnv.set(c.item, item);
    if (c.where !== undefined) {
      const keep = evalExpr(c.where, nextEnv, irArea, area, program, selfVal, depth, stateReader);
      if (keep.kind !== 'bool' || !keep.value) continue;
    }
    pairs.push({
      key: evalExpr(c.key, nextEnv, irArea, area, program, selfVal, depth, stateReader),
      value: evalExpr(c.value, nextEnv, irArea, area, program, selfVal, depth, stateReader),
    });
  }
  return makeCanonMap(pairs);
}

/** Evaluates `all(x in iter: body)` and `exists(x in iter: body)`. */
export function evalQuantifiedIrExpr(
  expr: Extract<IrExpr, { kind: 'quantified' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  const iterVal = evalExpr(expr.iter, env, irArea, area, program, selfVal, depth, stateReader);
  if (iterVal.kind !== 'set' && iterVal.kind !== 'list') {
    throw new EvalAbortError(`Quantifier iterable is not Set/List (${iterVal.kind}).`);
  }
  const isAll = expr.quantifier === 'all';
  const trace = stateReader?.onTraceHit;
  let hits = 0;
  let result = isAll;
  for (const item of iterVal.elements) {
    const nextEnv = new Map(env);
    nextEnv.set(expr.item, item);
    let b: CanonValue;
    try {
      b = evalExpr(expr.body, nextEnv, irArea, area, program, selfVal, depth, stateReader);
    } catch (err) {
      if (err instanceof EvalAbortError && !isAll && result) break;
      throw err;
    }
    if (b.kind !== 'bool') {
      if (!isAll && result) break;
      throw new EvalAbortError('Quantifier body must be Bool.');
    }
    if (trace === undefined) {
      if (isAll ? !b.value : b.value) return { kind: 'bool', value: !isAll };
      continue;
    }
    if (b.value) hits++;
    if (isAll ? !b.value : b.value) {
      result = !isAll;
      if (!isAll && hits >= 2) break;
      if (isAll) break;
    }
  }
  if (trace !== undefined) {
    const mult = hits === 0 ? '0' : hits === 1 ? '1' : '2+';
    trace(`q:${expr.span.start.line}:${expr.span.start.col}:${mult}`);
  }
  return { kind: 'bool', value: result };
}
