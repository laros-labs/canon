/**
 * Pure offline `given fn` stub evaluator for Canon 1.0 `extern fn` calls during `example` execution.
 * Evaluates stub args/results and `requires`/`ensures` contracts strictly along taken branches,
 * emitting `E820` (missing), `E824` (contradictory duplicate), or `E506` (contract violation).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { ensureAreaExternPlans } from '../checker/extern-check.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import { evalIrExpr, EvalAbortError } from '../evaluator.ts';
import type { CanonValue } from '../eval/values.ts';
import type { IrArea, IrExample } from '../ir/types.ts';
import { canonicalStubValueKey, evaluateOfflineExternStub } from './extern-plan.ts';
import type { ContractSpecPlan } from './contracts.ts';
import { checkValueMatchesType } from '../runtime/state.ts';

function canonValueToPlain(val: CanonValue): unknown {
  if (val.kind === 'int') return val.value;
  if (val.kind === 'decimal') return `decimal:${val.mantissa}/${val.scale}`;
  if (val.kind === 'bool' || val.kind === 'string') return val.value;
  if (val.kind === 'bytes') return new Uint8Array(val.value);
  if (val.kind === 'unit') return null;
  if (val.kind === 'option') return val.value === null ? null : { some: canonValueToPlain(val.value) };
  if (val.kind === 'result') return val.ok ? { ok: canonValueToPlain(val.value) } : { err: canonValueToPlain(val.value) };
  if (val.kind === 'list') return val.elements.map(canonValueToPlain);
  if (val.kind === 'set') return new Set(val.elements.map(canonValueToPlain));
  if (val.kind === 'tuple') return val.elements.map(canonValueToPlain);
  if (val.kind === 'map') return new Map(val.entries.map(e => [canonValueToPlain(e.key), canonValueToPlain(e.value)]));
  if (val.kind === 'record') {
    const out: Record<string, unknown> = {};
    for (const f of val.fields) out[f.name] = canonValueToPlain(f.value);
    return out;
  }
  if (val.kind === 'enum') return `${val.name}.${val.member}`;
  if (val.kind === 'union') return { variant: `${val.typeName}.${val.variant}`, args: val.args.map(canonValueToPlain) };
  return val.kind;
}

function checkPlanContractOnCall(
  plan: ContractSpecPlan,
  args: readonly CanonValue[],
  answer: CanonValue,
  area: AreaEnv,
  irArea: IrArea,
  program: ProgramEnv,
): boolean {
  const ownerArea = program.areas.get(plan.area) ?? area;
  // 1. Input refinements
  for (let i = 0; i < plan.params.length; i++) {
    const p = plan.params[i]!;
    const a = args[i];
    if (a !== undefined && !checkValueMatchesType(a, p.type, ownerArea, program).ok) return false;
  }
  // 2. Output shape / refinement
  if (!checkValueMatchesType(answer, plan.returnType, ownerArea, program).ok) return false;

  // 3. `requires` predicates
  const env = new Map<string, CanonValue>();
  for (let i = 0; i < plan.params.length; i++) {
    if (args[i] !== undefined) env.set(plan.params[i]!.name, args[i]!);
  }
  for (const req of plan.requires) {
    const irPred = lowerExpr(req.expr, { area: ownerArea, program, vars: new Map(plan.params.map(p => [p.name, p.type])) });
    const res = evalIrExpr(irPred, env, irArea, ownerArea, program);
    if (res.kind !== 'bool' || !res.value) return false;
  }
  // 4. `ensures` predicates
  for (const ens of plan.ensures) {
    const ensEnv = new Map(env);
    ensEnv.set(ens.binder, answer);
    const vars = new Map(plan.params.map(p => [p.name, p.type]));
    vars.set(ens.binder, plan.returnType);
    const irPred = lowerExpr(ens.expr, { area: ownerArea, program, vars });
    const res = evalIrExpr(irPred, ensEnv, irArea, ownerArea, program);
    if (res.kind !== 'bool' || !res.value) return false;
  }
  return true;
}

/** Special error carrying a structured offline-stub diagnostic (`E820`/`E824`/`E506`). */
export class OfflineStubDiagError extends EvalAbortError {
  readonly diagnostic: Diagnostic;
  constructor(diagnostic: Diagnostic) {
    super(diagnostic.message);
    this.diagnostic = diagnostic;
  }
}

function inferCanonValueTypeArg(val: CanonValue): string {
  switch (val.kind) {
    case 'int':
      return 'Int';
    case 'string':
      return 'String';
    case 'bool':
      return 'Bool';
    case 'bytes':
      return 'Bytes';
    case 'decimal':
      return `Decimal(${val.scale})`;
    case 'unit':
      return 'Unit';
    case 'enum':
      return val.name;
    case 'union':
      return val.typeName;
    case 'record':
      return val.typeName ?? 'Record';
    case 'list':
      return val.elements.length > 0 ? `List<${inferCanonValueTypeArg(val.elements[0]!)}>` : 'List';
    case 'set':
      return val.elements.length > 0 ? `Set<${inferCanonValueTypeArg(val.elements[0]!)}>` : 'Set';
    case 'option':
      return val.value !== null ? `Option<${inferCanonValueTypeArg(val.value)}>` : 'Option';
    case 'tuple':
      return `(${val.elements.map(inferCanonValueTypeArg).join(',')})`;
    default:
      return val.kind;
  }
}

function inferCallTypeArgs(plan: ContractSpecPlan | undefined, args: readonly CanonValue[]): readonly string[] {
  if (plan === undefined || plan.typeParams.length === 0) return [];
  const bindings = new Map<string, string>();
  const unify = (t: import('../types.ts').SemType, v: CanonValue): void => {
    if (t.kind === 'type_param') {
      if (!bindings.has(t.name)) bindings.set(t.name, inferCanonValueTypeArg(v));
      return;
    }
    if (t.kind === 'option' && v.kind === 'option' && v.value !== null) {
      unify(t.elem, v.value);
    } else if (t.kind === 'list' && v.kind === 'list' && v.elements.length > 0) {
      unify(t.elem, v.elements[0]!);
    } else if (t.kind === 'set' && v.kind === 'set' && v.elements.length > 0) {
      unify(t.elem, v.elements[0]!);
    } else if (t.kind === 'map' && v.kind === 'map' && v.entries.length > 0) {
      unify(t.key, v.entries[0]!.key);
      unify(t.value, v.entries[0]!.value);
    } else if (t.kind === 'tuple' && v.kind === 'tuple') {
      for (let i = 0; i < t.elems.length && i < v.elements.length; i++) unify(t.elems[i]!, v.elements[i]!);
    } else if (t.kind === 'result' && v.kind === 'result') {
      unify(v.ok ? t.ok : t.err, v.value);
    } else if (t.kind === 'record' && v.kind === 'record') {
      for (const f of v.fields) {
        const ft = t.fields.get(f.name);
        if (ft !== undefined) unify(ft, f.value);
      }
    } else if (t.kind === 'union' && v.kind === 'union') {
      const vt = t.variants.get(v.variant);
      if (vt !== undefined) {
        for (let i = 0; i < vt.length && i < v.args.length; i++) unify(vt[i]!, v.args[i]!);
      }
    } else if (t.kind === 'refined_alias') {
      unify(t.base, v);
    }
  };
  for (let i = 0; i < plan.params.length && i < args.length; i++) unify(plan.params[i]!.type, args[i]!);
  return plan.typeParams.map(tp => bindings.get(tp) ?? tp);
}

export interface RecordedExternFixtureEntry {
  readonly response: unknown;
  readonly validated: boolean;
}

export type RecordedExternFixtureMap = ReadonlyMap<string, RecordedExternFixtureEntry>;

function plainJsonToCanonValue(val: unknown): CanonValue {
  if (val === null || val === undefined) return { kind: 'unit' };
  if (typeof val === 'boolean') return { kind: 'bool', value: val };
  if (typeof val === 'bigint') return { kind: 'int', value: val };
  if (typeof val === 'number' && Number.isInteger(val)) return { kind: 'int', value: BigInt(val) };
  if (typeof val === 'string') return { kind: 'string', value: val };
  if (val instanceof Uint8Array) return { kind: 'bytes', value: new Uint8Array(val) };
  if (Array.isArray(val)) return { kind: 'list', elements: val.map(plainJsonToCanonValue) };
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (typeof rec.ok === 'boolean' && Object.keys(rec).length <= 2) {
      return rec.ok
        ? { kind: 'result', ok: true, value: plainJsonToCanonValue(rec.value) }
        : { kind: 'result', ok: false, value: plainJsonToCanonValue(rec.error) };
    }
    return { kind: 'record', fields: Object.entries(rec).map(([name, v]) => ({ name, value: plainJsonToCanonValue(v) })) };
  }
  return { kind: 'string', value: String(val) };
}

/**
 * Builds a runtime fixture dispatcher for `--replay-mode recorded_response`.
 * Routes calls against validated fixture entries and fails closed with `E506` on any missing entry.
 */
export function buildRecordedResponseDispatcher(
  fixtures: RecordedExternFixtureMap,
  file: string,
  span: Span,
  ownerAreaName: string,
  diags: Diagnostic[],
): (areaName: string, fnName: string, args: readonly CanonValue[]) => CanonValue {
  return (areaName: string, fnName: string, args: readonly CanonValue[]): CanonValue => {
    const qual = `${areaName}::${fnName}`;
    const argsKey = args.map(a => canonicalStubValueKey(canonValueToPlain(a))).join(',');
    const candidates = [`${qual}(${argsKey})`, `${fnName}(${argsKey})`, qual, fnName];
    for (const key of candidates) {
      const hit = fixtures.get(key);
      if (hit !== undefined && hit.validated) {
        return plainJsonToCanonValue(hit.response);
      }
    }
    const diag = makeDiagnostic(
      'E506',
      file,
      span,
      `Recorded-response replay missing validated fixture entry for "${qual}(${argsKey})" (failing closed).`,
      { area: ownerAreaName },
    );
    addDiag(diags, diag.code, diag.file, diag.span, diag.message, { area: ownerAreaName });
    throw new OfflineStubDiagError(diag);
  };
}

/**
 * Builds a live offline stub dispatcher for an `IrExample`.
 * Returns `undefined` if the area declares no `extern fn` and the example has no `given fn` stubs.
 */
export function buildExampleOfflineExternDispatcher(
  ex: IrExample,
  exFile: string,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): ((areaName: string, fnName: string, args: readonly CanonValue[]) => CanonValue) | undefined {
  const hasExternInProgram = program.areaOrder.some(a =>
    [...a.callables.values()].some(c => c.kind === 'binds_fn' && c.isExternFn === true),
  );
  const rawStubs = ex.givens.filter((g): g is Extract<typeof g, { kind: 'given_fn' }> => g.kind === 'given_fn');
  if (!hasExternInProgram && rawStubs.length === 0) return undefined;

  const evaledStubs: Array<{
    readonly qualifiedName: string;
    readonly typeArgs: readonly string[];
    readonly args: readonly unknown[];
    readonly answerPlain: unknown;
    readonly answerVal: CanonValue;
    readonly argVals: readonly CanonValue[];
    readonly ownerArea: string;
    readonly fnName: string;
    readonly span: IrExample['span'];
  }> = [];

  for (const s of rawStubs) {
    let argVals: CanonValue[];
    let answerVal: CanonValue;
    try {
      argVals = s.args.map(a => evalIrExpr(a, new Map(), irArea, area, program));
      answerVal = evalIrExpr(s.value, new Map(), irArea, area, program);
    } catch (err) {
      const msg = `Failed to evaluate "given fn" stub for "${s.targetArea}::${s.fnName}": ${err instanceof Error ? err.message : String(err)}`;
      addDiag(diags, 'E824', exFile, s.span, msg, { area: area.areaName });
      continue;
    }
    evaledStubs.push({
      qualifiedName: `${s.targetArea}::${s.fnName}`,
      typeArgs: s.typeArgs,
      args: argVals.map(canonValueToPlain),
      answerPlain: canonValueToPlain(answerVal),
      answerVal,
      argVals,
      ownerArea: s.targetArea,
      fnName: s.fnName,
      span: s.span,
    });
  }

  return (areaName: string, fnName: string, args: readonly CanonValue[]): CanonValue => {
    const owner = program.areas.get(areaName) ?? area;
    const callable = owner.callables.get(fnName);
    const qual = `${areaName}::${fnName}`;
    const isExternFn = callable?.kind === 'binds_fn' && callable.isExternFn === true;
    if (!isExternFn && !evaledStubs.some(st => st.ownerArea === areaName && st.fnName === fnName)) {
      throw new EvalAbortError(`Callable "${qual}" is not a pure Canon rule/grid.`);
    }
    const plan = ensureAreaExternPlans(owner, program).get(fnName);
    const plainArgs = args.map(canonValueToPlain);
    const stubRecords = evaledStubs.map(st => {
      let ok = true;
      if (st.ownerArea === areaName && st.fnName === fnName && plan !== undefined) {
        try {
          ok = checkPlanContractOnCall(plan, st.argVals, st.answerVal, owner, irArea, program);
        } catch {
          ok = false;
        }
      }
      return { qualifiedName: st.qualifiedName, typeArgs: st.typeArgs, args: st.args, answer: st.answerPlain, answerSatisfiesContract: ok };
    });

    let callTypeArgs = inferCallTypeArgs(plan, args);
    // #1: If empty List/Set/Map left a generic type param unresolved, match the single unique stub specialization when unambiguous.
    if (plan !== undefined && plan.typeParams.length > 0 && callTypeArgs.some((ta, i) => ta === plan.typeParams[i])) {
      const argSig = plainArgs.map(canonicalStubValueKey).join(',');
      const matchingSpecs = new Set(
        evaledStubs
          .filter(st => st.qualifiedName === qual && st.args.map(canonicalStubValueKey).join(',') === argSig)
          .map(st => st.typeArgs.join(',')),
      );
      if (matchingSpecs.size === 1) {
        const spec = [...matchingSpecs][0]!;
        callTypeArgs = spec.length > 0 ? spec.split(',') : [];
      }
    }
    const match = evaluateOfflineExternStub({
      qualifiedName: qual,
      typeArgs: callTypeArgs,
      args: plainArgs,
      stubs: stubRecords,
      file: exFile,
      span: ex.span,
      area: area.areaName,
    });
    if (match.diagnostic !== null) {
      addDiag(diags, match.diagnostic.code, match.diagnostic.file, match.diagnostic.span, match.diagnostic.message, {
        area: area.areaName,
      });
      throw new OfflineStubDiagError(match.diagnostic);
    }
    const callKey = `${qual}<${callTypeArgs.join(',')}>(${plainArgs.map(canonicalStubValueKey).join(',')})`;
    const found = evaledStubs.find(
      st => `${st.qualifiedName}<${st.typeArgs.join(',')}>(${st.args.map(canonicalStubValueKey).join(',')})` === callKey,
    );
    if (found === undefined) {
      throw new OfflineStubDiagError(match.diagnostic!);
    }
    return found.answerVal;
  };
}
