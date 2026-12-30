/**
 * Pure Core IR call dispatch helper split out of `ir-exec.ts`.
 */

import { lookupCallable, resolveConstructor, type AreaEnv, type CallableEntry, type ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExpr, IrRule } from '../ir/types.ts';
import type { IrView } from '../ir/types-v010.ts';
import { BUILTIN_FUNCTION_NAMES, unwrapType, type SemType } from '../types.ts';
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

function resolveViewTargetForCall(
  segs: readonly string[],
  area: AreaEnv,
  program: ProgramEnv,
): { readonly view: IrView; readonly ownerArea: AreaEnv; readonly ownerIrArea: IrArea } | null {
  if (segs.length !== 1 && segs.length !== 2) return null;
  const rawName = segs[segs.length - 1]!;
  const viewName = rawName.startsWith('project_') ? rawName.slice('project_'.length) : rawName;
  let ownerArea: AreaEnv | undefined;
  if (segs.length === 2) {
    ownerArea = program.areas.get(segs[0]!);
  } else if (area.views?.has(viewName) || area.views?.has(rawName)) {
    ownerArea = area;
  } else {
    const imp = area.importedTypes.get(viewName) ?? area.importedTypes.get(rawName);
    if (imp !== undefined) ownerArea = program.areas.get(imp.area);
  }
  if (ownerArea === undefined) return null;
  const ownerIrArea = getOrLowerArea(ownerArea, program);
  const view = ownerIrArea.views?.find(v => v.name === viewName || v.name === rawName);
  return view !== undefined ? { view, ownerArea, ownerIrArea } : null;
}

function evalIrViewProjection(
  view: IrView,
  ownerArea: AreaEnv,
  ownerIrArea: IrArea,
  argVals: readonly CanonValue[],
  program: ProgramEnv,
  depth: number,
  stateReader: StateReaderHooks | undefined,
  evalIrExpr: EvalIrExprFn,
): CanonValue {
  if (depth > 256) throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  if (argVals.length !== 1 + view.params.length) {
    throw new EvalAbortError(`View "${view.name}" expects ${1 + view.params.length} argument(s), got ${argVals.length}.`);
  }
  const sourceVal = argVals[0]!;
  const viewEnv = new Map<string, CanonValue>();
  for (let i = 0; i < view.params.length; i++) viewEnv.set(view.params[i]!.name, argVals[i + 1]!);

  const readSourceField = (fieldName: string): CanonValue => {
    if (sourceVal.kind === 'record') {
      const f = sourceVal.fields.find(entry => entry.name === fieldName);
      if (f === undefined) throw new EvalAbortError(`Field "${fieldName}" missing on source record for view "${view.name}".`);
      return f.value;
    }
    if (sourceVal.kind === 'handle' && stateReader !== undefined) {
      const sourceU = unwrapType(view.sourceType);
      const entityArea = sourceU.kind === 'entity' ? sourceU.area : ownerArea.areaName;
      return stateReader.readEntityField(sourceVal, fieldName, entityArea);
    }
    throw new EvalAbortError(`View "${view.name}" source must be a record or live entity handle (got ${sourceVal.kind}).`);
  };

  const outFields: { readonly name: string; readonly value: CanonValue }[] = [];
  for (const cl of view.clauses) {
    if (cl.kind === 'drop') continue;
    if (cl.kind === 'keep') {
      outFields.push({ name: cl.field, value: readSourceField(cl.field) });
    } else if (cl.kind === 'redact') {
      const gVal = evalIrExpr(cl.whenExpr, viewEnv, ownerIrArea, ownerArea, program, sourceVal, depth + 1, stateReader, { kind: 'bool' });
      if (gVal.kind !== 'bool') throw new EvalAbortError(`View "${view.name}" redact guard for "${cl.field}" did not evaluate to Bool.`);
      const chosen = gVal.value ? cl.thenExpr : cl.elseExpr;
      const val = evalIrExpr(chosen, viewEnv, ownerIrArea, ownerArea, program, sourceVal, depth + 1, stateReader, cl.outType);
      outFields.push({ name: cl.field, value: val });
    } else {
      const val = evalIrExpr(cl.expr, viewEnv, ownerIrArea, ownerArea, program, sourceVal, depth + 1, stateReader, cl.type);
      outFields.push({ name: cl.name, value: val });
    }
  }
  return { kind: 'record', typeName: view.name, fields: outFields };
}

/** Dispatches a lowered `call` IR expression to builtins, constructors, views, rules, queries, or external binds. */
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
    const viewTarget = resolveViewTargetForCall(segs, area, program);
    if (viewTarget !== null) {
      const argHints: readonly (SemType | undefined)[] = [viewTarget.view.sourceType, ...viewTarget.view.params.map(p => p.type)];
      const argVals = expr.args.map((a, i) => ev(a, argHints[i]));
      return evalIrViewProjection(
        viewTarget.view,
        viewTarget.ownerArea,
        viewTarget.ownerIrArea,
        argVals,
        program,
        depth,
        stateReader,
        evalIrExpr,
      );
    }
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
