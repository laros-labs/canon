import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrAction, IrLaw, IrQuantItem, IrStepTarget } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { compileTypeArbitrary, entityAtomGuards } from './arbitraries.ts';
import { nextTmp, type CompileContext } from './context.ts';
import { callableKey, resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';

export type StepRecurseFn = (
  idx: number,
  pad: string,
  prevCtxVar: string,
  nextCtxVar: string,
  vars: Map<string, string>,
  varTypes: Map<string, SemType>,
  witnessFields: string[],
) => void;

export type StepQuantItem = Extract<IrQuantItem, { kind: 'step' }>;

interface FullStepParam {
  readonly paramName: string;
  readonly bindName?: string;
  readonly type: SemType;
}

/** Checks whether a reachable law has any `@tag` step quantifier referencing a `query`. */
export function hasStepQueryTargets(law: IrLaw): boolean {
  return law.quantifiers.some(
    (q) => q.kind === 'step' && q.targets?.some((t) => t.kind === 'query') === true,
  );
}

function queryFnNameForTarget(tgt: IrStepTarget, baseCtx: CompileContext): string {
  const fnKey = callableKey(tgt.area, tgt.name);
  return baseCtx.ruleFnByKey.get(fnKey) ?? `fn_${sanitizeIdent(tgt.name)}`;
}

function resolveFullParams(tgt: IrStepTarget, baseCtx: CompileContext): readonly FullStepParam[] {
  const ownerArea = baseCtx.program.areas.get(tgt.area) ?? baseCtx.area;
  const ownerIr = getOrLowerArea(ownerArea, baseCtx.program);
  const irCallable = tgt.kind === 'query'
    ? ownerIr.queriesByName.get(tgt.name)
    : ownerIr.actions.find((a) => a.name === tgt.name);
  if (irCallable === undefined) {
    return tgt.params.map((p) => ({ paramName: p.paramName, bindName: p.name, type: p.type }));
  }
  const boundByParam = new Map(tgt.params.map((p) => [p.paramName, p.name] as const));
  return irCallable.params.map((p) => ({
    paramName: p.name,
    bindName: boundByParam.get(p.name),
    type: p.type,
  }));
}

function actionToStepTarget(act: IrAction): IrStepTarget {
  return {
    kind: 'action',
    area: act.area,
    name: act.name,
    params: act.params.map((p) => ({ name: p.name, paramName: p.name, type: p.type })),
    resultType: act.errorType.kind !== 'never'
      ? { kind: 'result', ok: act.returnType, err: act.errorType }
      : act.returnType,
  };
}

function resolveAnyTargets(
  q: StepQuantItem,
  actions: readonly IrAction[],
): readonly IrStepTarget[] {
  if (q.targets !== undefined) return q.targets;
  if (q.actionName !== undefined) {
    const found = actions.find((a) => a.name === q.actionName);
    if (found !== undefined) return [actionToStepTarget(found)];
  }
  return actions.map(actionToStepTarget);
}

function emitQueryTargetSample(
  lines: string[],
  tgt: IrStepTarget,
  q: StepQuantItem,
  idx: number,
  pad: string,
  prevCtxVar: string,
  seedExpr: string,
  baseCtx: CompileContext,
  vars: ReadonlyMap<string, string>,
  varTypes: ReadonlyMap<string, SemType>,
  witnessFields: readonly string[],
  recurse: StepRecurseFn,
): void {
  const fullParams = resolveFullParams(tgt, baseCtx);
  const guards = [...new Set(
    fullParams.flatMap((p) => entityAtomGuards(p.type, `${prevCtxVar}.state`, true, baseCtx.area.areaName)),
  )];
  const fnName = queryFnNameForTarget(tgt, baseCtx);
  lines.push(`${pad}{`);
  let innerPad = pad + '  ';
  if (guards.length > 0) {
    lines.push(`${innerPad}if (${guards.join(' && ')}) {`);
    innerPad += '  ';
  }
  const argExprs: string[] = [];
  const nextVars = new Map(vars);
  const nextTypes = new Map(varTypes);
  const nextWitnesses = [...witnessFields, `target: ${JSON.stringify(tgt.name)}`];
  if (fullParams.length > 0) {
    const entries = fullParams
      .map((p) => `${p.paramName}: ${compileTypeArbitrary(p.type, baseCtx, `${prevCtxVar}.state`)}`)
      .join(', ');
    const rowTs = `{ ${fullParams.map((p) => `readonly ${p.paramName}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ')} }`;
    const arrVar = nextTmp(baseCtx, '_qArgs');
    const rowVar = nextTmp(baseCtx, '_qa');
    lines.push(`${innerPad}let ${arrVar}: ${rowTs}[] = [];`);
    lines.push(`${innerPad}try { ${arrVar} = fc.sample(fc.record<${rowTs}>({ ${entries} }), { numRuns: 4, seed: ${seedExpr} }); } catch { ${arrVar} = []; }`);
    lines.push(`${innerPad}for (const ${rowVar} of ${arrVar}) {`);
    innerPad += '  ';
    for (const p of fullParams) {
      const argAccess = `${rowVar}.${p.paramName}`;
      if (p.bindName !== undefined) {
        const vn = vName(p.bindName);
        nextVars.set(p.bindName, vn);
        nextTypes.set(p.bindName, p.type);
        nextWitnesses.push(`${p.bindName}: ${vn}`);
        lines.push(`${innerPad}const ${vn} = ${argAccess};`);
        argExprs.push(vn);
      } else {
        argExprs.push(argAccess);
      }
    }
  }
  const resTmp = nextTmp(baseCtx, '_qRes');
  const okVar = nextTmp(baseCtx, '_qOk');
  const resTs = resolveTypeNameTS(tgt.resultType, baseCtx);
  lines.push(`${innerPad}let ${resTmp}: ${resTs} | undefined = undefined;`);
  lines.push(`${innerPad}let ${okVar} = true;`);
  lines.push(`${innerPad}try { ${resTmp} = ${fnName}(${[prevCtxVar, ...argExprs].join(', ')}); } catch (_e) { if (_e instanceof SpecExecutionAbortError) ${okVar} = false; else throw _e; }`);
  lines.push(`${innerPad}if (${okVar}) {`);
  const resPad = innerPad + '  ';
  if (q.resultVar !== undefined) {
    const rn = vName(q.resultVar);
    nextVars.set(q.resultVar, rn);
    nextTypes.set(q.resultVar, q.resultType ?? tgt.resultType);
    nextWitnesses.push(`${q.resultVar}: ${rn}`);
    lines.push(`${resPad}const ${rn} = ${resTmp}!;`);
    lines.push(`${resPad}void ${rn};`);
  }
  recurse(idx + 1, resPad, prevCtxVar, prevCtxVar, nextVars, nextTypes, nextWitnesses);
  lines.push(`${innerPad}}`);
  if (fullParams.length > 0) {
    innerPad = innerPad.slice(0, -2);
    lines.push(`${innerPad}}`);
  }
  if (guards.length > 0) {
    innerPad = innerPad.slice(0, -2);
    lines.push(`${innerPad}}`);
  }
  lines.push(`${pad}}`);
}

/** Emits `step` quantifier code across `'action'`, `'query'`, and `'any_sample'` modes. */
export function emitStepQuantifierBranches(
  lines: string[],
  q: StepQuantItem,
  idx: number,
  pad: string,
  prevCtxVar: string,
  nextCtxVar: string,
  seedExpr: string,
  stepMode: 'action' | 'query' | 'any_sample',
  actions: readonly IrAction[],
  baseCtx: CompileContext,
  vars: ReadonlyMap<string, string>,
  varTypes: ReadonlyMap<string, SemType>,
  witnessFields: readonly string[],
  recurse: StepRecurseFn,
): void {
  if (stepMode === 'query') {
    const qTargets = (q.targets ?? []).filter((t) => t.kind === 'query');
    for (const tgt of qTargets) {
      emitQueryTargetSample(
        lines, tgt, q, idx, pad, prevCtxVar, seedExpr, baseCtx, vars, varTypes, witnessFields, recurse,
      );
    }
    return;
  }

  if (stepMode === 'any_sample') {
    const targets = resolveAnyTargets(q, actions);
    for (const tgt of targets) {
      if (tgt.kind === 'query') {
        emitQueryTargetSample(
          lines, tgt, q, idx, pad, prevCtxVar, seedExpr, baseCtx, vars, varTypes, witnessFields, recurse,
        );
        continue;
      }
      const fullParams = resolveFullParams(tgt, baseCtx);
      const guards = [...new Set(
        fullParams.flatMap((p) => entityAtomGuards(p.type, `${prevCtxVar}.state`, true, baseCtx.area.areaName)),
      )];
      lines.push(`${pad}{`);
      let innerPad = pad + '  ';
      if (guards.length > 0) {
        lines.push(`${innerPad}if (${guards.join(' && ')}) {`);
        innerPad += '  ';
      }
      const variantTs = `Extract<ActionCall, { action: ${JSON.stringify(tgt.name)} }>`;
      const argsTs = `${variantTs}['args']`;
      const argsListVar = nextTmp(baseCtx, '_actArgs');
      const argsRowVar = nextTmp(baseCtx, '_aa');
      if (fullParams.length === 0) {
        lines.push(`${innerPad}const ${argsListVar}: readonly ${argsTs}[] = [{}];`);
      } else {
        const entries = fullParams
          .map((p) => `${p.paramName}: ${compileTypeArbitrary(p.type, baseCtx, `${prevCtxVar}.state`)}`)
          .join(', ');
        lines.push(`${innerPad}let ${argsListVar}: ${argsTs}[] = [];`);
        lines.push(`${innerPad}try { ${argsListVar} = fc.sample(fc.record<${argsTs}>({ ${entries} }), { numRuns: 4, seed: ${seedExpr} }); } catch { ${argsListVar} = []; }`);
      }
      lines.push(`${innerPad}for (const ${argsRowVar} of ${argsListVar}) {`);
      const loopPad = innerPad + '  ';
      const callVar = nextTmp(baseCtx, '_call');
      const srVar = nextTmp(baseCtx, '_sr');
      const nxtCtxVar = nextTmp(baseCtx, '_anyNext');
      lines.push(`${loopPad}const ${callVar}: ActionCall = { action: ${JSON.stringify(tgt.name)}, args: ${argsRowVar} };`);
      lines.push(`${loopPad}if (!canRunAction(${prevCtxVar}.state, ${callVar})) continue;`);
      lines.push(`${loopPad}let ${srVar}: StepResult;`);
      lines.push(`${loopPad}try { ${srVar} = stepAction(${prevCtxVar}.state, ${callVar}); } catch (_e) { if (_e instanceof SpecExecutionAbortError) continue; throw _e; }`);
      lines.push(`${loopPad}const ${nxtCtxVar}: EvalCtx = { state: ${srVar}.nextState };`);
      lines.push(`${loopPad}void ${nxtCtxVar};`);
      const nextVars = new Map(vars);
      const nextTypes = new Map(varTypes);
      const nextWitnesses = [...witnessFields, `call: ${callVar}`, `outcome: ${srVar}.outcome`];
      for (const p of fullParams) {
        if (p.bindName === undefined) continue;
        const vn = vName(p.bindName);
        nextVars.set(p.bindName, vn);
        nextTypes.set(p.bindName, p.type);
        nextWitnesses.push(`${p.bindName}: ${vn}`);
        lines.push(`${loopPad}const ${vn} = ${argsRowVar}.${p.paramName};`);
      }
      if (q.resultVar !== undefined) {
        const rn = vName(q.resultVar);
        nextVars.set(q.resultVar, rn);
        nextTypes.set(q.resultVar, q.resultType ?? tgt.resultType);
        nextWitnesses.push(`${q.resultVar}: ${rn}`);
        lines.push(`${loopPad}const ${rn} = ${srVar}.outcome.result;`);
        lines.push(`${loopPad}void ${rn};`);
      }
      recurse(idx + 1, loopPad, prevCtxVar, nxtCtxVar, nextVars, nextTypes, nextWitnesses);
      lines.push(`${innerPad}}`);
      if (guards.length > 0) {
        innerPad = innerPad.slice(0, -2);
        lines.push(`${innerPad}}`);
      }
      lines.push(`${pad}}`);
    }
    return;
  }

  // Default reachable step mode ('action')
  if (q.targets !== undefined) {
    for (const tgt of q.targets) {
      if (tgt.kind !== 'action') continue;
      lines.push(`${pad}if (call.action === ${JSON.stringify(tgt.name)}) {`);
      const innerPad = pad + '  ';
      const nextVars = new Map(vars);
      const nextTypes = new Map(varTypes);
      const nextWitnesses = [...witnessFields];
      for (const p of tgt.params) {
        const vn = vName(p.name);
        nextVars.set(p.name, vn);
        nextTypes.set(p.name, p.type);
        nextWitnesses.push(`${p.name}: ${vn}`);
        lines.push(`${innerPad}const ${vn} = call.args.${p.paramName};`);
      }
      if (q.resultVar !== undefined) {
        const rn = vName(q.resultVar);
        nextVars.set(q.resultVar, rn);
        nextTypes.set(q.resultVar, q.resultType ?? tgt.resultType);
        nextWitnesses.push(`${q.resultVar}: ${rn}`);
        lines.push(`${innerPad}const ${rn} = outcome.result;`);
      }
      recurse(idx + 1, innerPad, prevCtxVar, nextCtxVar, nextVars, nextTypes, nextWitnesses);
      lines.push(`${pad}}`);
    }
    return;
  }

  if (q.actionName !== undefined) {
    lines.push(`${pad}if (call.action === ${JSON.stringify(q.actionName)}) {`);
    const innerPad = pad + '  ';
    const nextVars = new Map(vars);
    const nextTypes = new Map(varTypes);
    const nextWitnesses = [...witnessFields];
    if (q.args !== undefined) {
      for (const a of q.args) {
        const vn = vName(a.name);
        nextVars.set(a.name, vn);
        nextTypes.set(a.name, a.type);
        nextWitnesses.push(`${a.name}: ${vn}`);
        lines.push(`${innerPad}const ${vn} = call.args.${a.paramName};`);
      }
    }
    if (q.resultVar !== undefined) {
      const rn = vName(q.resultVar);
      nextVars.set(q.resultVar, rn);
      nextTypes.set(q.resultVar, q.resultType ?? { kind: 'any_result' });
      nextWitnesses.push(`${q.resultVar}: ${rn}`);
      lines.push(`${innerPad}const ${rn} = outcome.result;`);
    }
    recurse(idx + 1, innerPad, prevCtxVar, nextCtxVar, nextVars, nextTypes, nextWitnesses);
    lines.push(`${pad}}`);
    return;
  }

  const nextVars = new Map(vars);
  const nextTypes = new Map(varTypes);
  const nextWitnesses = [...witnessFields];
  if (q.resultVar !== undefined) {
    const rn = vName(q.resultVar);
    nextVars.set(q.resultVar, rn);
    nextTypes.set(q.resultVar, q.resultType ?? { kind: 'any_result' });
    nextWitnesses.push(`${q.resultVar}: ${rn}`);
    lines.push(`${pad}const ${rn} = outcome.result;`);
  }
  recurse(idx + 1, pad, prevCtxVar, nextCtxVar, nextVars, nextTypes, nextWitnesses);
}
