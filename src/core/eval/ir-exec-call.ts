/**
 * Pure Core IR call dispatch helper split out of `ir-exec.ts`.
 */

import { lookupCallable, resolveConstructor, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrRule } from '../ir/types.ts';
import { BUILTIN_FUNCTION_NAMES, type SemType } from '../types.ts';
import { evalIrBuiltin } from './builtins.ts';
import { evalIrQueryExprCall } from './ir-query.ts';
import { EvalAbortError, type CanonValue, type StateReaderHooks } from './values.ts';

export type EvalIrExprFn = (
  expr: IrExpr,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal?: CanonValue,
  depth?: number,
  stateReader?: StateReaderHooks,
  expectedHint?: SemType,
) => CanonValue;

export type EvalIrRuleFn = (
  rule: IrRule,
  argVals: readonly CanonValue[],
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
) => CanonValue;

/** Dispatches a lowered `call` IR expression to builtins, constructors, rules, queries, or external binds. */
export function evalIrCall(
  expr: Extract<IrExpr, { kind: 'call' }>,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  expectedHint: SemType | undefined,
  evalIrExpr: EvalIrExprFn,
  evalIrRule: EvalIrRuleFn,
): CanonValue {
  const ev = (e: IrExpr, hint?: SemType): CanonValue => evalIrExpr(e, env, irArea, area, program, selfVal, depth, stateReader, hint);
  const t = expr.target;
  if (t.kind === 'builtin') {
    return evalIrBuiltin(t.name, expr.args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalIrExpr);
  }
  if (t.kind === 'union_variant') {
    return {
      kind: 'union',
      typeName: t.typeName ?? '',
      variant: t.name,
      ordinal: t.ordinal ?? 0,
      args: expr.args.map((a, i) => ev(a, t.paramTypes[i])),
    };
  }
  if (t.kind === 'rule' || t.kind === 'grid') {
    const ownerArea = t.area !== undefined ? (program.areas.get(t.area) ?? area) : area;
    const ownerIrArea = getOrLowerArea(ownerArea, program);
    const targetRule = ownerIrArea.rulesByName.get(t.name);
    if (targetRule === undefined || (targetRule.purity !== 'pure' && stateReader === undefined)) {
      throw new EvalAbortError(`Callable "${t.name}" is not a pure Canon rule/grid.`);
    }
    return evalIrRule(
      targetRule,
      expr.args.map((a, i) => ev(a, t.paramTypes[i])),
      ownerIrArea,
      ownerArea,
      program,
      depth + 1,
      stateReader,
    );
  }
  if (t.kind === 'query') {
    return evalIrQueryExprCall(
      t,
      expr.args.map((a, i) => ev(a, t.paramTypes[i])),
      area,
      program,
      depth,
      stateReader,
      evalIrExpr,
    );
  }
  if (t.kind === 'binds_fn') {
    if (stateReader?.callExternalFn !== undefined) {
      const argVals = expr.args.map((a, i) => ev(a, t.paramTypes[i]));
      return stateReader.callExternalFn(t.area ?? area.areaName, t.name, argVals);
    }
    throw new EvalAbortError(`Callable "${t.name}" is not a pure Canon rule/grid.`);
  }
  if (t.name !== '<expr>') {
    const segs = t.name.split('::');
    const qname = {
      kind: 'qname' as const,
      segments: segs.map(name => ({ kind: 'ident' as const, name, span: expr.span })),
      span: expr.span,
    };
    const cl: CallableEntry | undefined = lookupCallable(area, program, qname).entry;
    if (cl !== undefined) throw new EvalAbortError(`Callable "${cl.name}" is not a pure Canon rule/grid.`);
    const ctor = resolveConstructor(area, program, qname, expectedHint);
    if (ctor.entry?.kind === 'union_variant') {
      const c = ctor.entry;
      const variants = c.unionType.kind === 'union' ? [...c.unionType.variants.keys()] : [];
      const ord = variants.indexOf(c.name);
      return {
        kind: 'union',
        typeName: c.unionName,
        variant: c.name,
        ordinal: ord >= 0 ? ord : 0,
        args: expr.args.map((a, i) => ev(a, c.argTypes[i])),
      };
    }
    if (segs.length === 1 && BUILTIN_FUNCTION_NAMES.has(segs[0]!)) {
      return evalIrBuiltin(segs[0]!, expr.args, env, irArea, area, program, selfVal, depth, expectedHint, stateReader, evalIrExpr);
    }
    throw new EvalAbortError(`Unresolved call "${t.name}".`);
  }
  throw new EvalAbortError('Unsupported non-ref callee in evaluator.');
}
