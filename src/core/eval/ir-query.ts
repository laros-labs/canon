import type { AreaEnv, ProgramEnv } from '../env.ts';
import { extractLinearIntBounds } from '../ir/canonical.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrCallTarget, IrPreEffect, IrQuery } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import { enumerateFiniteValues } from './enumerate.ts';
import type { EvalIrExprFn } from './hints.ts';
import { resolveIrExprForPureEval } from './ir-cache.ts';
import { checkValueMatchesType, type EvalRefinementExprFn } from './refinement.ts';
import { EvalAbortError, makeCanonSet, type CanonValue, type StateReaderHooks } from './values.ts';

/** Computes the `<_canon`-sorted candidate list for a `choose` pre-effect. */
export function evalChooseCandidates(
  pe: Extract<IrPreEffect, { kind: 'choose' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): readonly CanonValue[] {
  let raw: readonly CanonValue[];
  if (pe.domain.kind === 'in') {
    const colVal = evalExpr(pe.domain.iter, env, irArea, area, program, undefined, depth, stateReader);
    if (colVal.kind !== 'set' && colVal.kind !== 'list') {
      throw new EvalAbortError(`"choose ... in" expects Set or List, got ${colVal.kind}.`);
    }
    raw = colVal.elements;
  } else {
    const dt = unwrapType(pe.domain.domainType);
    if (dt.kind === 'entity' || dt.kind === 'atom') {
      if (stateReader === undefined) throw new EvalAbortError(`"choose ${pe.binderName} : ${dt.name}" requires state reader.`);
      raw = stateReader.instancesOf(dt.name, dt.area);
    } else if (
      pe.domain.domainType.kind === 'refined' &&
      pe.domain.domainType.base === 'int' &&
      pe.domain.domainType.max - pe.domain.domainType.min <= 256
    ) {
      const ints: CanonValue[] = [];
      for (let v = pe.domain.domainType.min; v <= pe.domain.domainType.max; v++) ints.push({ kind: 'int', value: BigInt(v) });
      raw = ints;
    } else if (pe.domain.domainType.kind === 'refined_alias' && (dt.kind === 'int' || dt.kind === 'timestamp' || dt.kind === 'duration')) {
      const { min, max } = extractLinearIntBounds(pe.domain.domainType.where, area, program);
      if (min <= max && max - min <= 256n) {
        const vals: CanonValue[] = [];
        for (let v = min; v <= max; v++) {
          vals.push(dt.kind === 'int' ? { kind: 'int', value: v } : { kind: dt.kind, ticks: v });
        }
        raw = vals;
      } else {
        raw = [];
      }
    } else {
      raw = enumerateFiniteValues(pe.domain.domainType, area, program, { allowOpaqueLeaf: false, maxSize: 256 }) ?? [];
    }
  }
  const filtered: CanonValue[] = [];
  for (const cand of raw) {
    if (pe.where !== undefined) {
      const wEnv = new Map(env);
      wEnv.set(pe.binderName, cand);
      const keep = evalExpr(pe.where, wEnv, irArea, area, program, undefined, depth, stateReader, { kind: 'bool' });
      if (keep.kind !== 'bool') throw new EvalAbortError('choose "where" guard must be Bool.');
      if (!keep.value) continue;
    }
    filtered.push(cand);
  }
  const canonical = makeCanonSet(filtered);
  return canonical.kind === 'set' ? canonical.elements : [];
}

/** Validates and binds callable parameter values against their declared IR types and entity liveness. */
export function bindAndCheckIrParams(
  params: readonly { readonly name: string; readonly type: import('../types.ts').SemType }[],
  argVals: readonly CanonValue[],
  stateReader: StateReaderHooks,
  checkValue: (v: CanonValue, t: import('../types.ts').SemType) => { readonly ok: true } | { readonly ok: false; readonly message: string },
  formatNotLive: (paramName: string, val: CanonValue) => string,
  formatTypeMismatch: (paramName: string, message: string) => string,
): { readonly ok: true; readonly env: Map<string, CanonValue> } | { readonly ok: false; readonly detail: string } {
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    const v = argVals[i]!;
    const pu = unwrapType(p.type);
    if (pu.kind === 'entity') {
      if (v.kind !== 'handle' || v.entityKind !== pu.name || !stateReader.isLive(v, pu.area)) {
        return { ok: false, detail: formatNotLive(p.name, v) };
      }
    } else {
      const chk = checkValue(v, p.type);
      if (!chk.ok) return { ok: false, detail: formatTypeMismatch(p.name, chk.message) };
    }
    env.set(p.name, v);
  }
  return { ok: true, env };
}

/** Executes a read-only `IrQuery` against `stateReader` in expression or example context. */
export function evalIrQuery(
  irQuery: IrQuery,
  argVals: readonly CanonValue[],
  ownerIrArea: IrArea,
  ownerArea: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
):
  | { readonly status: 'ok'; readonly value: CanonValue }
  | { readonly status: 'refused'; readonly error: CanonValue }
  | { readonly status: 'disabled'; readonly detail: string } {
  if (stateReader === undefined) {
    throw new EvalAbortError(`Query "${irQuery.name}" requires state reader hooks.`);
  }
  const evalRef: EvalRefinementExprFn = (w, ow, prog, sv, h) => {
    const oir = getOrLowerArea(ow, prog);
    const wIr = resolveIrExprForPureEval(w, new Map(), oir, ow, prog, sv, { kind: 'bool' });
    return evalExpr(wIr, new Map(), oir, ow, prog, sv, depth + 1, h, { kind: 'bool' });
  };

  const bound = bindAndCheckIrParams(
    irQuery.params,
    argVals,
    stateReader,
    (v, t) => checkValueMatchesType(v, t, ownerArea, program, stateReader, undefined, evalRef),
    paramName => `Query parameter "${paramName}" is not live.`,
    (paramName, msg) => `Query parameter "${paramName}": ${msg}`,
  );
  if (!bound.ok) return { status: 'disabled', detail: bound.detail };
  const env = bound.env;

  for (const req of irQuery.requires) {
    const r = evalExpr(req, env, ownerIrArea, ownerArea, program, undefined, depth + 1, stateReader, { kind: 'bool' });
    if (r.kind !== 'bool') throw new EvalAbortError(`Query "${irQuery.name}" requires clause must be Bool.`);
    if (!r.value) return { status: 'disabled', detail: `Precondition failed in query "${irQuery.name}".` };
  }

  for (const pe of irQuery.preEffects) {
    if (pe.kind === 'let_expr') {
      const val = evalExpr(pe.value, env, ownerIrArea, ownerArea, program, undefined, depth + 1, stateReader, pe.declaredType);
      if (pe.declaredType !== undefined) {
        const chk = checkValueMatchesType(val, pe.declaredType, ownerArea, program, stateReader, undefined, evalRef);
        if (!chk.ok) throw new EvalAbortError(`let ${pe.name}: ${chk.message}`);
      }
      env.set(pe.name, val);
    } else if (pe.kind === 'refuse') {
      const cond = evalExpr(pe.condition, env, ownerIrArea, ownerArea, program, undefined, depth + 1, stateReader, { kind: 'bool' });
      if (cond.kind !== 'bool') throw new EvalAbortError('refuse condition must be Bool.');
      if (cond.value) {
        const errVal = evalExpr(pe.errorExpr, env, ownerIrArea, ownerArea, program, undefined, depth + 1, stateReader, irQuery.errorType);
        const chk = checkValueMatchesType(errVal, irQuery.errorType, ownerArea, program, stateReader, undefined, evalRef);
        if (!chk.ok) throw new EvalAbortError(`refusal of "${irQuery.name}": ${chk.message}`);
        return { status: 'refused', error: errVal };
      }
    } else if (pe.kind === 'choose') {
      const cands = evalChooseCandidates(pe, env, ownerIrArea, ownerArea, program, depth + 1, stateReader, evalExpr);
      if (cands.length === 0)
        return { status: 'disabled', detail: `Empty choose domain for "${pe.binderName}" in query "${irQuery.name}".` };
      const picked = cands[0]!;
      if (pe.declaredType !== undefined) {
        const chk = checkValueMatchesType(picked, pe.declaredType, ownerArea, program, stateReader, undefined, evalRef);
        if (!chk.ok) throw new EvalAbortError(`choose ${pe.name}: ${chk.message}`);
      }
      env.set(pe.name, picked);
    }
  }

  const retVal =
    irQuery.returnExpr !== undefined
      ? evalExpr(irQuery.returnExpr, env, ownerIrArea, ownerArea, program, undefined, depth + 1, stateReader, irQuery.returnType)
      : ({ kind: 'unit' } as const);
  const retChk = checkValueMatchesType(retVal, irQuery.returnType, ownerArea, program, stateReader, undefined, evalRef);
  if (!retChk.ok) throw new EvalAbortError(`return of "${irQuery.name}": ${retChk.message}`);
  return { status: 'ok', value: retVal };
}

/** Evaluates a `query` call node in pure/expression position. */
export function evalIrQueryExprCall(
  target: IrCallTarget,
  argVals: readonly CanonValue[],
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalExpr: EvalIrExprFn,
): CanonValue {
  const ownerArea = target.area !== undefined ? (program.areas.get(target.area) ?? area) : area;
  const ownerIrArea = getOrLowerArea(ownerArea, program);
  const irQuery = ownerIrArea.queriesByName.get(target.name);
  if (irQuery === undefined) throw new EvalAbortError(`Query "${target.name}" not found in IR.`);
  const res = evalIrQuery(irQuery, argVals, ownerIrArea, ownerArea, program, depth, stateReader, evalExpr);
  if (res.status === 'disabled') throw new EvalAbortError(res.detail);
  if (res.status === 'refused') return { kind: 'result', ok: false, value: res.error };
  return irQuery.errorType.kind !== 'never' ? { kind: 'result', ok: true, value: res.value } : res.value;
}
