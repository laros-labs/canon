import * as fc from 'fast-check';
import type { OracleModuleLike, OracleStateLike } from '../../core/adapter-step.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { enumerateFiniteValues } from '../../core/eval/enumerate.ts';
import { evalIrExpr } from '../../core/eval/ir-exec.ts';
import {
  formatCanonValue,
  type CanonValue,
  type StateReaderHooks,
} from '../../core/eval/values.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import type { IrArea, IrExpr, IrQuantItem } from '../../core/ir/types.ts';
import { visitIrExpr } from '../../core/ir/visit.ts';
import { makeStateReaderHooks, type RuntimeEntityPool, type RuntimeState } from '../../core/runtime/types.ts';
import { finiteCardinality, unwrapType, type SemType } from '../../core/types.ts';
import { wireToCanonValue } from './codec-marshal.ts';
import { safeSample } from './runner-utils.ts';

/** Converts an `OracleStateLike` snapshot into a `RuntimeState` for Core IR evaluation. */
export function oracleStateToRuntimeState(
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
): RuntimeState {
  const atoms = new Map<string, readonly CanonValue[]>();
  for (const [k, handles] of Object.entries(oracleState.atoms)) {
    const tEntry = area.types.get(k) ?? area.importedTypes.get(k);
    const elemType: SemType = tEntry?.semType ?? { kind: 'atom', area: area.areaName, name: k, fields: new Map() };
    atoms.set(k, handles.map((h) => wireToCanonValue(h, elemType, {}, area, program)));
  }

  const atomFields = new Map<string, Map<number, ReadonlyMap<string, CanonValue>>>();
  if (oracleState.atomFields !== undefined) {
    for (const [aName, fMap] of Object.entries(oracleState.atomFields)) {
      const tEntry = area.types.get(aName) ?? area.importedTypes.get(aName);
      const u = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
      const fieldsSchema = u?.kind === 'atom' ? u.fields : new Map<string, SemType>();
      const outRows = new Map<number, ReadonlyMap<string, CanonValue>>();
      if (fMap instanceof Map) {
        for (const [h, row] of fMap.entries()) {
          const id = Number(String(h).split('#')[1] ?? 1);
          const rowObj = (row ?? {}) as Record<string, unknown>;
          const m = new Map<string, CanonValue>();
          for (const [fn, ft] of fieldsSchema) m.set(fn, wireToCanonValue(rowObj[fn], ft, {}, area, program));
          outRows.set(id, m);
        }
      }
      atomFields.set(aName, outRows);
    }
  }

  const entities = new Map<string, RuntimeEntityPool>();
  for (const [eName, poolMap] of Object.entries(oracleState.entities)) {
    const tEntry = area.types.get(eName) ?? area.importedTypes.get(eName);
    const u = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
    const fieldsSchema = u?.kind === 'entity' ? u.fields : new Map();
    const live = new Map<number, Map<string, CanonValue>>();
    if (poolMap instanceof Map) {
      for (const [h, row] of poolMap.entries()) {
        const id = Number(String(h).split('#')[1] ?? 1);
        const rowObj = (row ?? {}) as Record<string, unknown>;
        const m = new Map<string, CanonValue>();
        for (const [fn, fi] of fieldsSchema) m.set(fn, wireToCanonValue(rowObj[fn], fi.type, {}, area, program));
        live.set(id, m);
      }
    }
    entities.set(eName, {
      bound: Math.max(1, oracleState.bounds[eName] ?? 3),
      nextId: oracleState.nextEntityIds[eName] ?? 1,
      live,
    });
  }

  const irArea = getOrLowerArea(area, program);
  const stateMap = new Map<string, CanonValue>();
  for (const sf of irArea.stateFields) {
    stateMap.set(sf.name, wireToCanonValue(oracleState.state[sf.name], sf.type, {}, area, program));
  }

  let imported: Map<string, RuntimeState> | undefined;
  if (oracleState.imported !== undefined) {
    imported = new Map<string, RuntimeState>();
    for (const [depName, depState] of Object.entries(oracleState.imported)) {
      const depArea = program.areas.get(depName);
      if (depArea !== undefined && depState !== null && typeof depState === 'object') {
        imported.set(depName, oracleStateToRuntimeState(depState as OracleStateLike, depArea, program));
      }
    }
  }

  return { atoms, atomFields, entities, state: stateMap, ...(imported !== undefined ? { imported } : {}) };
}

/** Builds `StateReaderHooks` backed by `oracleState`, attaching an optional `callExternalFn` hook. */
export function makeOracleStateHooks(
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): StateReaderHooks {
  const rt = oracleStateToRuntimeState(oracleState, area, program);
  const base = makeStateReaderHooks(rt, area);
  return callExternalFn !== undefined ? { ...base, callExternalFn } : base;
}

/** Checks whether `expr` contains `next(...)`, `at(...)`, or `unchanged*` nodes. */
export function irExprUsesTemporalOrStateRefs(expr: IrExpr | undefined): boolean {
  if (expr === undefined) return false;
  let found = false;
  visitIrExpr(expr, (node) => {
    if (node.kind === 'unchanged_all') { found = true; return false; }
    if (node.kind === 'builtin' && (node.name === 'next' || node.name === 'at' || node.name === 'unchanged')) {
      found = true;
      return false;
    }
    if (node.kind === 'call' && node.target.kind === 'builtin' && (node.target.name === 'next' || node.target.name === 'at' || node.target.name === 'unchanged')) {
      found = true;
      return false;
    }
  });
  return found;
}

function getBuiltinNameAndArgs(expr: IrExpr): { readonly name: string; readonly args: readonly IrExpr[] } | null {
  if (expr.kind === 'builtin') return { name: expr.name, args: expr.args };
  if (expr.kind === 'call' && expr.target.kind === 'builtin') return { name: expr.target.name, args: expr.args };
  return null;
}

/** Evaluates a law `IrExpr`, switching `StateReaderHooks` on `next(...)` and `at(stateVar, ...)`. */
export function evalLawIrExpr(
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooksPre: StateReaderHooks,
  hooksPost?: StateReaderHooks,
  stateHooksByVar?: ReadonlyMap<string, StateReaderHooks>,
): CanonValue {
  if ((hooksPost === undefined && (stateHooksByVar === undefined || stateHooksByVar.size === 0)) || !irExprUsesTemporalOrStateRefs(expr)) {
    return evalIrExpr(expr, env, irArea, area, program, undefined, 0, hooksPre);
  }
  const bi = getBuiltinNameAndArgs(expr);
  if (bi !== null) {
    if (bi.name === 'next' && bi.args[0] !== undefined) {
      return evalLawIrExpr(bi.args[0], env, irArea, area, program, hooksPost ?? hooksPre, hooksPost, stateHooksByVar);
    }
    if (bi.name === 'at' && bi.args[1] !== undefined) {
      const targetHooks = bi.args[0]?.kind === 'local' ? (stateHooksByVar?.get(bi.args[0].name) ?? hooksPre) : hooksPre;
      return evalLawIrExpr(bi.args[1], env, irArea, area, program, targetHooks, hooksPost, stateHooksByVar);
    }
  }
  if (expr.kind === 'paren') {
    return evalLawIrExpr(expr.inner, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
  }
  if (expr.kind === 'unary' && expr.op === 'not') {
    const v = evalLawIrExpr(expr.operand, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    return { kind: 'bool', value: !(v.kind === 'bool' && v.value) };
  }
  if (expr.kind === 'binary') {
    const lv = evalLawIrExpr(expr.left, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    if (expr.op === 'and' && lv.kind === 'bool' && !lv.value) return { kind: 'bool', value: false };
    if (expr.op === 'or' && lv.kind === 'bool' && lv.value) return { kind: 'bool', value: true };
    if (expr.op === 'implies' && lv.kind === 'bool' && !lv.value) return { kind: 'bool', value: true };
    const rv = evalLawIrExpr(expr.right, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
      return { kind: 'bool', value: rv.kind === 'bool' && rv.value };
    }
    return evalIrExpr(
      { ...expr, left: { kind: 'local', name: '__l', type: expr.leftType, span: expr.span }, right: { kind: 'local', name: '__r', type: expr.rightType, span: expr.span } },
      new Map([...env, ['__l', lv], ['__r', rv]]),
      irArea, area, program, undefined, 0, hooksPre,
    );
  }
  if (expr.kind === 'if') {
    const cond = evalLawIrExpr(expr.cond, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    return evalLawIrExpr(cond.kind === 'bool' && cond.value ? expr.thenExpr : expr.elseExpr, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
  }
  if (expr.kind === 'let') {
    const val = evalLawIrExpr(expr.value, env, irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
    return evalLawIrExpr(expr.body, new Map([...env, [expr.name, val]]), irArea, area, program, hooksPre, hooksPost, stateHooksByVar);
  }
  return evalIrExpr(expr, env, irArea, area, program, undefined, 0, hooksPost ?? hooksPre);
}

export const FINITE_LAW_EXHAUSTIVE_CAP = 1024;

/** Formats bound quantifier witness values as a parenthesized suffix for law failure diagnostics. */
export function formatLawBindingsSuffix(env: ReadonlyMap<string, CanonValue>): string {
  if (env.size === 0) return '';
  return ' (' + [...env.entries()].map(([k, v]) => `${k} = ${formatCanonValue(v)}`).join(', ') + ')';
}

/** Returns `true` when the finite domain product of a quantifier segment exceeds `FINITE_LAW_EXHAUSTIVE_CAP`. */
export function shouldJointSampleFiniteSegment(quantifiers: readonly IrQuantItem[], startIdx: number): boolean {
  let prod = 1;
  for (let i = startIdx; i < quantifiers.length; i++) {
    const q = quantifiers[i]!;
    if (q.kind === 'step' || q.domainKind === 'state') break;
    if (q.kind === 'vars' && q.domainKind === 'type') {
      const card = finiteCardinality(q.varType);
      if (card === null) continue;
      for (let k = 0; k < q.names.length; k++) {
        prod *= card;
        if (prod > FINITE_LAW_EXHAUSTIVE_CAP) return true;
      }
    }
  }
  return false;
}

/** Returns `true` when `q` separates quantifier segments (`step` or `state` domain). */
export function isQuantSegmentSep(q: IrQuantItem): boolean {
  return q.kind === 'step' || q.domainKind === 'state';
}

/** Collects variables in a quantifier segment that require joint sampling (non-finite or capped-finite). */
export function collectSegmentJointVars(
  quantifiers: readonly IrQuantItem[],
  startIdx: number,
): { readonly qIdx: number; readonly name: string; readonly type: SemType }[] {
  const capFinite = shouldJointSampleFiniteSegment(quantifiers, startIdx);
  const out: { readonly qIdx: number; readonly name: string; readonly type: SemType }[] = [];
  for (let i = startIdx; i < quantifiers.length; i++) {
    const qItem = quantifiers[i]!;
    if (isQuantSegmentSep(qItem)) break;
    if (qItem.kind === 'vars' && qItem.domainKind === 'type' && (capFinite || !isFiniteLawVarDomain(qItem.varType))) {
      for (const name of qItem.names) out.push({ qIdx: i, name, type: qItem.varType });
    }
  }
  return out;
}

/** Counts quantifier segments that require joint sampling across `quantifiers`. */
export function countJointSegments(quantifiers: readonly IrQuantItem[]): number {
  let segs = 0;
  for (let i = 0; i < quantifiers.length;) {
    if (isQuantSegmentSep(quantifiers[i]!)) { i++; continue; }
    if (collectSegmentJointVars(quantifiers, i).length > 0) segs++;
    while (i < quantifiers.length && !isQuantSegmentSep(quantifiers[i]!)) i++;
  }
  return segs;
}

/** Returns `true` when `vType` is an entity, atom, bool, enum, subset, or lattice finite domain. */
export function isFiniteLawVarDomain(vType: SemType): boolean {
  const k = unwrapType(vType).kind;
  return k === 'entity' || k === 'atom' || k === 'bool' || k === 'enum' || k === 'subset' || k === 'lattice';
}

function buildFallbackLawArbitrary(
  vType: SemType,
  oracle: OracleModuleLike,
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  seed: number,
): fc.Arbitrary<CanonValue> | null {
  const named = vType.kind === 'refined_alias' ? vType.name : ('name' in unwrapType(vType) ? (unwrapType(vType) as { readonly name?: string }).name : undefined);
  if (named !== undefined && oracle.arbitraries[named] !== undefined) {
    const arb = oracle.arbitraries[named]!(oracleState) as fc.Arbitrary<unknown>;
    return arb.map((raw) => wireToCanonValue(raw, vType, {}, area, program));
  }
  const u = unwrapType(vType);
  if (u.kind === 'int') return fc.bigInt({ min: -1000n, max: 1000n }).map((value) => ({ kind: 'int', value }));
  if (u.kind === 'string') return fc.string({ maxLength: 16 }).map((value) => ({ kind: 'string', value }));
  if (u.kind === 'refined') {
    return u.base === 'int'
      ? fc.bigInt({ min: BigInt(u.min), max: BigInt(u.max) }).map((value) => ({ kind: 'int', value }))
      : fc.string({ minLength: Math.max(0, u.min), maxLength: Math.max(Math.max(0, u.min), u.max) }).map((value) => ({ kind: 'string', value }));
  }
  if (u.kind === 'timestamp' || u.kind === 'duration') {
    const min = u.kind === 'timestamp' ? 0n : -1000n;
    const k = u.kind;
    return fc.bigInt({ min, max: 1000n }).map((ticks) => ({ kind: k, ticks }));
  }
  const sampled = sampleLawVarValues(vType, oracle, oracleState, area, program, 16, seed);
  return sampled.length > 0 ? fc.constantFrom(...sampled) : null;
}

/** Samples non-finite variables jointly as a single `fc.tuple(...)` to avoid `O(numRuns^k)` loops. */
export function sampleJointLawVarTuples(
  bindings: readonly { readonly name: string; readonly type: SemType }[],
  oracle: OracleModuleLike,
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  numRuns: number,
  seed: number,
): readonly (readonly CanonValue[])[] {
  if (bindings.length === 0) return [];
  const arbs = bindings.map((b, i) => buildFallbackLawArbitrary(b.type, oracle, oracleState, area, program, seed + i * 17));
  if (arbs.some((a) => a === null)) return [];
  const validArbs = arbs as fc.Arbitrary<CanonValue>[];
  return safeSample(fc.tuple(...validArbs), numRuns, seed);
}

/** Samples `CanonValue` instances for a quantified variable type `vType`. */
export function sampleLawVarValues(
  vType: SemType,
  oracle: OracleModuleLike,
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  numRuns: number,
  seed: number,
): readonly CanonValue[] {
  const u = unwrapType(vType);
  if (u.kind === 'entity') {
    const src = u.area === area.areaName ? oracleState.entities : (oracleState.imported?.[u.area] as OracleStateLike | undefined)?.entities;
    const pool = src?.[u.name];
    return pool instanceof Map ? [...pool.keys()].map((h) => wireToCanonValue(h, vType, {}, area, program)) : [];
  }
  if (u.kind === 'atom') {
    const src = u.area === area.areaName ? oracleState.atoms : (oracleState.imported?.[u.area] as OracleStateLike | undefined)?.atoms;
    const list = src?.[u.name] ?? [];
    return list.map((h) => wireToCanonValue(h, vType, {}, area, program));
  }
  const named = vType.kind === 'refined_alias' ? vType.name : ('name' in u ? (u as { readonly name?: string }).name : undefined);
  if (named !== undefined && oracle.arbitraries[named] !== undefined) {
    const arb = oracle.arbitraries[named]!(oracleState) as fc.Arbitrary<unknown>;
    return safeSample(arb, numRuns, seed).map((raw) => wireToCanonValue(raw, vType, {}, area, program));
  }
  const finite = enumerateFiniteValues(vType, area, program, { allowOpaqueLeaf: false, maxSize: numRuns });
  if (finite !== null) return finite;
  return samplePrimitiveArbitrary(vType, oracle, oracleState, area, program, numRuns, seed);
}

function samplePrimitiveArbitrary(
  vType: SemType,
  oracle: OracleModuleLike,
  oracleState: OracleStateLike,
  area: AreaEnv,
  program: ProgramEnv,
  numRuns: number,
  seed: number,
): readonly CanonValue[] {
  const u = unwrapType(vType);
  if (u.kind === 'int') {
    return safeSample(fc.bigInt({ min: -1000n, max: 1000n }), numRuns, seed).map((value) => ({ kind: 'int', value }));
  }
  if (u.kind === 'string') {
    return safeSample(fc.string({ maxLength: 16 }), numRuns, seed).map((value) => ({ kind: 'string', value }));
  }
  if (u.kind === 'refined') {
    const arb = u.base === 'int'
      ? fc.bigInt({ min: BigInt(u.min), max: BigInt(u.max) }).map((value): CanonValue => ({ kind: 'int', value }))
      : fc.string({ minLength: Math.max(0, u.min), maxLength: Math.max(Math.max(0, u.min), u.max) }).map((value): CanonValue => ({ kind: 'string', value }));
    return safeSample(arb, numRuns, seed);
  }
  if (u.kind === 'timestamp' || u.kind === 'duration') {
    const min = u.kind === 'timestamp' ? 0n : -1000n;
    return safeSample(fc.bigInt({ min, max: 1000n }), numRuns, seed).map((ticks) => ({ kind: u.kind, ticks }));
  }
  if (u.kind === 'option') {
    const elems = sampleLawVarValues(u.elem, oracle, oracleState, area, program, Math.max(1, numRuns - 1), seed);
    return [{ kind: 'option' as const, value: null }, ...elems.map((value): CanonValue => ({ kind: 'option', value }))].slice(0, numRuns);
  }
  if (u.kind === 'list') {
    const elems = sampleLawVarValues(u.elem, oracle, oracleState, area, program, numRuns, seed);
    return [{ kind: 'list', elements: [] }, { kind: 'list', elements: elems.slice(0, 2) }];
  }
  if (u.kind === 'record') {
    const cols = [...u.fields.entries()].map(([fn, ft]) => ({
      fn,
      vals: sampleLawVarValues(ft, oracle, oracleState, area, program, Math.max(2, Math.min(4, numRuns)), seed),
    }));
    if (cols.some((c) => c.vals.length === 0)) return [];
    const count = Math.min(numRuns, Math.max(...cols.map((c) => c.vals.length), 1));
    return Array.from({ length: count }, (_, i) => ({
      kind: 'record' as const,
      ...(u.name !== undefined ? { typeName: u.name } : {}),
      fields: cols.map((c) => ({ name: c.fn, value: c.vals[i % c.vals.length]! })),
    }));
  }
  return [];
}
