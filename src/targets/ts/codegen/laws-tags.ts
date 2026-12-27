import { resolveIrStepTargetParams } from '../../../core/ir/params.ts';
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

/** Checks whether a reachable law has any `@tag` step quantifier referencing a `query`. */
export function hasStepQueryTargets(law: IrLaw): boolean {
  return law.quantifiers.some(q => q.kind === 'step' && q.targets?.some(t => t.kind === 'query') === true);
}

function queryFnNameForTarget(tgt: IrStepTarget, baseCtx: CompileContext): string {
  const fnKey = callableKey(tgt.area, tgt.name);
  return baseCtx.ruleFnByKey.get(fnKey) ?? `fn_${sanitizeIdent(tgt.name)}`;
}

function actionToStepTarget(act: IrAction): IrStepTarget {
  return {
    kind: 'action',
    area: act.area,
    name: act.name,
    params: act.params.map(p => ({ name: p.name, paramName: p.name, type: p.type })),
    resultType: act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType,
  };
}

function resolveAnyTargets(q: StepQuantItem, actions: readonly IrAction[]): readonly IrStepTarget[] {
  if (q.targets !== undefined) return q.targets;
  if (q.actionName !== undefined) {
    const found = actions.find(a => a.name === q.actionName);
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
  const fullParams = resolveIrStepTargetParams(tgt, baseCtx.area, baseCtx.program);
  const guards = [...new Set(fullParams.flatMap(p => entityAtomGuards(p.type, `${prevCtxVar}.state`, true, baseCtx.area.areaName)))];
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
    const entries = fullParams.map(p => `${p.paramName}: ${compileTypeArbitrary(p.type, baseCtx, `${prevCtxVar}.state`)}`).join(', ');
    const rowTs = `{ ${fullParams.map(p => `readonly ${p.paramName}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ')} }`;
    const arrVar = nextTmp(baseCtx, '_qArgs');
    const rowVar = nextTmp(baseCtx, '_qa');
    lines.push(`${innerPad}let ${arrVar}: ${rowTs}[] = [];`);
    lines.push(
      `${innerPad}try { ${arrVar} = fc.sample(fc.record<${rowTs}>({ ${entries} }), { numRuns: 4, seed: ${seedExpr} }); } catch { ${arrVar} = []; }`,
    );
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
  lines.push(
    `${innerPad}try { ${resTmp} = ${fnName}(${[prevCtxVar, ...argExprs].join(', ')}); } catch (_e) { if (_e instanceof SpecExecutionAbortError) ${okVar} = false; else throw _e; }`,
  );
  lines.push(`${innerPad}if (${okVar}) {`);
  const resPad = innerPad + '  ';
  emitStepResultAndRecurse(
    lines,
    resPad,
    q,
    tgt.resultType,
    `${resTmp}!`,
    nextVars,
    nextTypes,
    nextWitnesses,
    recurse,
    idx,
    prevCtxVar,
    prevCtxVar,
    true,
  );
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

function emitStepResultAndRecurse(
  lines: string[],
  pad: string,
  q: StepQuantItem,
  fallbackType: SemType,
  resExpr: string,
  vars: Map<string, string>,
  varTypes: Map<string, SemType>,
  witnessFields: string[],
  recurse: StepRecurseFn,
  idx: number,
  prevCtxVar: string,
  nextCtxVar: string,
  emitVoid = false,
): void {
  if (q.resultVar !== undefined) {
    const rn = vName(q.resultVar);
    vars.set(q.resultVar, rn);
    varTypes.set(q.resultVar, q.resultType ?? fallbackType);
    witnessFields.push(`${q.resultVar}: ${rn}`);
    lines.push(`${pad}const ${rn} = ${resExpr};`);
    if (emitVoid) lines.push(`${pad}void ${rn};`);
  }
  recurse(idx + 1, pad, prevCtxVar, nextCtxVar, vars, varTypes, witnessFields);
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
    const qTargets = (q.targets ?? []).filter(t => t.kind === 'query');
    for (const tgt of qTargets) {
      emitQueryTargetSample(lines, tgt, q, idx, pad, prevCtxVar, seedExpr, baseCtx, vars, varTypes, witnessFields, recurse);
    }
    return;
  }

  if (stepMode === 'any_sample') {
    const targets = resolveAnyTargets(q, actions);
    for (const tgt of targets) {
      if (tgt.kind === 'query') {
        emitQueryTargetSample(lines, tgt, q, idx, pad, prevCtxVar, seedExpr, baseCtx, vars, varTypes, witnessFields, recurse);
        continue;
      }
      const fullParams = resolveIrStepTargetParams(tgt, baseCtx.area, baseCtx.program);
      const guards = [...new Set(fullParams.flatMap(p => entityAtomGuards(p.type, `${prevCtxVar}.state`, true, baseCtx.area.areaName)))];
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
        const entries = fullParams.map(p => `${p.paramName}: ${compileTypeArbitrary(p.type, baseCtx, `${prevCtxVar}.state`)}`).join(', ');
        lines.push(`${innerPad}let ${argsListVar}: ${argsTs}[] = [];`);
        lines.push(
          `${innerPad}try { ${argsListVar} = fc.sample(fc.record<${argsTs}>({ ${entries} }), { numRuns: 4, seed: ${seedExpr} }); } catch { ${argsListVar} = []; }`,
        );
      }
      lines.push(`${innerPad}for (const ${argsRowVar} of ${argsListVar}) {`);
      const loopPad = innerPad + '  ';
      const callVar = nextTmp(baseCtx, '_call');
      const srVar = nextTmp(baseCtx, '_sr');
      const nxtCtxVar = nextTmp(baseCtx, '_anyNext');
      lines.push(`${loopPad}const ${callVar}: ActionCall = { action: ${JSON.stringify(tgt.name)}, args: ${argsRowVar} };`);
      lines.push(`${loopPad}if (!canRunAction(${prevCtxVar}.state, ${callVar})) continue;`);
      lines.push(`${loopPad}let ${srVar}: StepResult;`);
      lines.push(
        `${loopPad}try { ${srVar} = stepAction(${prevCtxVar}.state, ${callVar}); } catch (_e) { if (_e instanceof SpecExecutionAbortError) continue; throw _e; }`,
      );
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
      emitStepResultAndRecurse(
        lines,
        loopPad,
        q,
        tgt.resultType,
        `${srVar}.outcome.result`,
        nextVars,
        nextTypes,
        nextWitnesses,
        recurse,
        idx,
        prevCtxVar,
        nxtCtxVar,
        true,
      );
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
  const emitActionCallBranch = (
    actionName: string,
    bindings: readonly { readonly name: string; readonly paramName: string; readonly type: SemType }[],
    resultFallbackType: SemType,
  ): void => {
    lines.push(`${pad}if (call.action === ${JSON.stringify(actionName)}) {`);
    const innerPad = pad + '  ';
    const nextVars = new Map(vars);
    const nextTypes = new Map(varTypes);
    const nextWitnesses = [...witnessFields];
    for (const b of bindings) {
      const vn = vName(b.name);
      nextVars.set(b.name, vn);
      nextTypes.set(b.name, b.type);
      nextWitnesses.push(`${b.name}: ${vn}`);
      lines.push(`${innerPad}const ${vn} = call.args.${b.paramName};`);
    }
    if (q.resultVar !== undefined) {
      const rn = vName(q.resultVar);
      nextVars.set(q.resultVar, rn);
      nextTypes.set(q.resultVar, q.resultType ?? resultFallbackType);
      nextWitnesses.push(`${q.resultVar}: ${rn}`);
      lines.push(`${innerPad}const ${rn} = outcome.result;`);
    }
    recurse(idx + 1, innerPad, prevCtxVar, nextCtxVar, nextVars, nextTypes, nextWitnesses);
    lines.push(`${pad}}`);
  };

  if (q.targets !== undefined) {
    for (const tgt of q.targets) {
      if (tgt.kind !== 'action') continue;
      emitActionCallBranch(tgt.name, tgt.params, tgt.resultType);
    }
    return;
  }

  if (q.actionName !== undefined) {
    emitActionCallBranch(q.actionName, q.args ?? [], { kind: 'any_result' });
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
