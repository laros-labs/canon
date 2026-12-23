import type { IrAction, IrEffect, IrStateField } from '../../../core/ir/types.ts';
import { type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compilePreEffectsSequential, emitIrEffects, suppressUnusedBindings } from './pre-effects.ts';
import {
  compileDanglingCheckForType,
  compileParamLivenessCheckForType,
  compileRuntimeRefinementCheck,
  emitPostStateChecks,
} from './refinements.ts';

function actionRunnerName(name: string): string {
  return `$run_${sanitizeIdent(name)}`;
}

/** Emits `ActionCall`, `ActionOutcome`, `ACTION_META`, `StepResult`, and `StepOutcome`. */
export function emitActionTypesAndStepResult(lines: string[], actions: readonly IrAction[], baseCtx: CompileContext): void {
  if (actions.length === 0) {
    lines.push('export type ActionCall = never;');
    lines.push('export type ActionOutcome = never;');
    lines.push('export const ACTION_META: Readonly<Record<string, { readonly isEnv: boolean }>> = {};');
  } else {
    lines.push('export type ActionCall =');
    for (const act of actions) {
      const argFields = act.params.map(p => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ');
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly args: { ${argFields} } }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    lines.push('export type ActionOutcome =');
    for (const act of actions) {
      const retTs = resolveTypeNameTS(act.returnType, baseCtx);
      const resTs = act.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${resolveTypeNameTS(act.errorType, baseCtx)}>` : retTs;
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly result: ${resTs} }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    const metaProps = actions.map(a => `${JSON.stringify(a.name)}: { isEnv: ${a.isEnv} }`).join(', ');
    lines.push(`export const ACTION_META: Readonly<Record<ActionCall['action'], { readonly isEnv: boolean }>> = { ${metaProps} };`);
  }
  lines.push('');
  lines.push('export interface StepResult {');
  lines.push('  readonly nextState: AreaOracleState;');
  lines.push('  readonly outcome: ActionOutcome;');
  lines.push('  readonly createdQueue: readonly EntityHandle[];');
  lines.push('}');
  lines.push('export type StepOutcome = StepResult;');
  lines.push('');
}

/** Emits `canRunAction`, `stepAction`, and per-action executors following §6.1 order. */
export function emitActionRuntimeFunctions(
  lines: string[],
  actions: readonly IrAction[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  if (actions.length > 0) {
    lines.push('type ActionRunResult =');
    lines.push('  | { readonly enabled: true; readonly step?: StepResult }');
    lines.push('  | { readonly enabled: false };');
    lines.push('');
  }

  lines.push('export function canRunAction(state: AreaOracleState, call: ActionCall): boolean {');
  if (actions.length === 0) {
    lines.push('  void state; void call;');
    lines.push('  return false;');
    lines.push('}');
    lines.push('');
    lines.push(
      'export function stepAction(state: AreaOracleState, call: ActionCall, witnesses?: Readonly<Record<string, unknown>>): StepResult {',
    );
    lines.push('  void state; void call; void witnesses;');
    lines.push("  throw new Error('Area declares no actions');");
    lines.push('}');
    lines.push('');
    return;
  }

  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: return ${actionRunnerName(act.name)}(state, call.args, true).enabled;`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push(
    'export function stepAction(state: AreaOracleState, call: ActionCall, witnesses?: Readonly<Record<string, unknown>>): StepResult {',
  );
  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: {`);
    lines.push(`      const res = ${actionRunnerName(act.name)}(state, call.args, false, witnesses);`);
    lines.push(`      if (!res.enabled || res.step === undefined) throw new Error('Action ${act.name} is disabled in current state');`);
    lines.push('      return res.step;');
    lines.push('    }');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');

  for (const act of actions) {
    emitSingleActionRunner(lines, act, localEntities, stateFields, baseCtx);
  }
}

interface ActionEffectInfo {
  readonly hasStateAssign: boolean;
  readonly updatedEntities: readonly string[];
  readonly destroyedEntities: readonly string[];
}

function collectActionEffectInfo(effects: readonly IrEffect[]): ActionEffectInfo {
  let hasStateAssign = false;
  const updated = new Set<string>();
  const destroyed = new Set<string>();
  const walk = (effs: readonly IrEffect[]): void => {
    for (const eff of effs) {
      switch (eff.kind) {
        case 'assign_state':
          hasStateAssign = true;
          break;
        case 'assign_entity':
          updated.add(eff.entityName);
          break;
        case 'destroy':
          destroyed.add(eff.entityName);
          break;
        case 'block':
        case 'for_each':
        case 'for_each_in':
        case 'ghost_block':
          walk(eff.effects);
          break;
        case 'if':
          walk(eff.thenEffects);
          if (eff.elseEffects !== undefined) walk(eff.elseEffects);
          break;
      }
    }
  };
  walk(effects);
  return { hasStateAssign, updatedEntities: [...updated], destroyedEntities: [...destroyed] };
}

/** Emits `args` unpacking plus entity liveness & refinement guards, returning whether any arg was used. */
export function emitCallableParamChecks(
  lines: string[],
  params: readonly { readonly name: string; readonly type: SemType }[],
  fullBodyText: string,
  baseCtx: CompileContext,
  argsExprPrefix = 'args',
  failReturnStmt = 'return { enabled: false };',
): boolean {
  let usedAnyArg = false;
  for (const p of params) {
    const pn = vName(p.name);
    const liveCheck = compileParamLivenessCheckForType(pn, p.type, 'state', failReturnStmt, baseCtx);
    const rf = compileRuntimeRefinementCheck(pn, p.type, `param ${p.name}`, baseCtx);
    const rfCheck = rf !== null ? `try { ${rf} } catch { ${failReturnStmt} }` : null;
    if (liveCheck !== null || rfCheck !== null || hasIdentUsage(fullBodyText, pn)) {
      usedAnyArg = true;
      lines.push(`  const ${pn} = ${argsExprPrefix}.${p.name};`);
      if (liveCheck !== null) lines.push(`  ${liveCheck}`);
      if (rfCheck !== null) lines.push(`  ${rfCheck}`);
    }
  }
  return usedAnyArg;
}

function emitSingleActionRunner(
  lines: string[],
  act: IrAction,
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  const fnName = actionRunnerName(act.name);
  const argsType = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>['args']`;
  lines.push(
    `function ${fnName}(state: AreaOracleState, args: ${argsType}, checkOnly: boolean, witnesses?: Readonly<Record<string, unknown>>): ActionRunResult {`,
  );

  const aVars = new Map<string, string>();
  const aTypes = new Map<string, SemType>();
  for (const p of act.params) {
    aVars.set(p.name, vName(p.name));
    aTypes.set(p.name, p.type);
  }

  const preCtx = cloneCompileCtx(baseCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
  const reqLines = act.requires.map(req => `  if (!(${compileIrExpr(req, preCtx)})) return { enabled: false };`);

  const preLines: string[] = [];
  const stepCtxInit = cloneCompileCtx(baseCtx, { ctxVar: 'stepCtx', vars: new Map(aVars), varTypes: new Map(aTypes) });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    preLines,
    act.preEffects,
    stepCtxInit,
    baseCtx,
    localEntities,
    act.name,
    act.errorType,
    false,
    false,
  );

  const effectLines: string[] = [];
  emitIrEffects(effectLines, act.effects, finalCtx, '  ');
  const effInfo = collectActionEffectInfo(act.effects);

  const retCtx = cloneCompileCtx(finalCtx, { nextCtxVar: 'nextCtx' });
  const rawRet = act.returnExpr !== undefined ? compileIrExpr(act.returnExpr, retCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', act.returnType, `return of ${act.name}`, baseCtx);
  suppressUnusedBindings(preLines, declaredBindings, `${effectLines.join('\n')}\n${rawRet}\n${retRf ?? ''}`);

  const stepText = [...preLines, ...effectLines, rawRet].join('\n');
  const fullBodyText = `${reqLines.join('\n')}\n${stepText}\n${retRf ?? ''}`;

  const usedAnyArg = emitCallableParamChecks(lines, act.params, fullBodyText, baseCtx, 'args');
  if (!usedAnyArg) lines.push('  void args;');
  if (!hasIdentUsage(preLines.join('\n'), 'witnesses')) lines.push('  void witnesses;');
  if (hasIdentUsage(reqLines.join('\n'), 'preCtx')) lines.push('  const preCtx: EvalCtx = { state };');
  lines.push(...reqLines);

  const hasCreates = act.createdEntities.length > 0;
  const usesStepCtx = hasIdentUsage(stepText, 'stepCtx');
  if (hasCreates) {
    lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
    if (!usesStepCtx) lines.push('  void tentative;');
    lines.push('  const nextIdOffset: Record<string, number> = {};');
    lines.push('  const createdQueue: EntityHandle[] = [];');
    for (const e of localEntities) {
      if (hasIdentUsage(stepText, `pendingCreates_${e.name}`)) {
        lines.push(`  const pendingCreates_${e.name}: { readonly handle: ${e.tsName}; readonly fields: ${e.tsName}_Fields }[] = [];`);
      }
    }
  }
  if (usesStepCtx) lines.push(`  const stepCtx: EvalCtx = { state${hasCreates ? ', tentative' : ''} };`);
  lines.push(...preLines);

  for (const entName of act.createdEntities) {
    lines.push(
      `  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return { enabled: false };`,
    );
  }
  lines.push('  if (checkOnly) return { enabled: true };');

  const hasEntityMutations = hasCreates || effInfo.updatedEntities.length > 0 || effInfo.destroyedEntities.length > 0;
  if (effInfo.hasStateAssign) {
    lines.push('  const stateWriteKeys = new Set<string>();');
    lines.push('  const nextStateFields = { ...state.state };');
  }
  if (effInfo.updatedEntities.length > 0) lines.push('  const entityWriteKeys = new Set<string>();');
  if (hasEntityMutations) {
    lines.push(`  const nextEntities = { ${localEntities.map(e => `${e.name}: new Map(state.entities.${e.name})`).join(', ')} };`);
  }
  if (hasCreates) {
    lines.push('  const nextIds = { ...state.nextEntityIds };');
    for (const e of localEntities) {
      if (hasIdentUsage(stepText, `pendingCreates_${e.name}`)) {
        lines.push(
          `  for (const cr of pendingCreates_${e.name}) { nextEntities.${e.name}.set(cr.handle, cr.fields); nextIds.${e.name}++; }`,
        );
      }
    }
  }
  for (const e of effInfo.updatedEntities) {
    const entTs = localEntities.find(le => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const entityUpdates_${e}: { readonly handle: ${entTs}; readonly patch: Partial<${entTs}_Fields> }[] = [];`);
  }
  for (const e of effInfo.destroyedEntities) {
    const entTs = localEntities.find(le => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const destroys_${e}: ${entTs}[] = [];`);
  }

  lines.push(...effectLines);

  for (const e of effInfo.updatedEntities) {
    lines.push(`  for (const upd of entityUpdates_${e}) {`);
    lines.push(`    const cur = nextEntities.${e}.get(upd.handle);`);
    lines.push(`    if (cur !== undefined) nextEntities.${e}.set(upd.handle, { ...cur, ...upd.patch });`);
    lines.push('  }');
  }
  for (const e of effInfo.destroyedEntities) {
    lines.push(`  for (const h of destroys_${e}) nextEntities.${e}.delete(h);`);
  }
  lines.push('  const nextState: AreaOracleState = {');
  lines.push(`    atoms: state.atoms, atomFields: state.atomFields, entities: ${hasEntityMutations ? 'nextEntities' : 'state.entities'},`);
  lines.push(
    `    state: ${effInfo.hasStateAssign ? 'nextStateFields' : 'state.state'}, bounds: state.bounds, nextEntityIds: ${hasCreates ? 'nextIds' : 'state.nextEntityIds'},`,
  );
  if (baseCtx.area.transitiveReadsAreas.size > 0) lines.push('    imported: state.imported,');
  lines.push('  };');

  emitPostStateChecks(lines, localEntities, stateFields, effInfo.destroyedEntities, baseCtx);

  if (hasIdentUsage(rawRet, 'nextCtx')) lines.push('  const nextCtx: EvalCtx = { state: nextState };');
  const cqExpr = hasCreates ? 'createdQueue' : 'createdQueue: []';
  const retDangling = compileDanglingCheckForType('_retVal', act.returnType, `return of ${act.name}`, baseCtx);
  if (retRf !== null || retDangling !== null) {
    lines.push(`  const _retVal: ${resolveTypeNameTS(act.returnType, baseCtx)} = ${rawRet};`);
    if (retRf !== null) lines.push(`  ${retRf}`);
    if (retDangling !== null) lines.push(`  ${retDangling}`);
    const finalRet = act.errorType.kind !== 'never' ? 'ok(_retVal)' : '_retVal';
    lines.push(
      `  return { enabled: true, step: { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, ${cqExpr} } };`,
    );
  } else {
    const finalRet = act.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet;
    lines.push(
      `  return { enabled: true, step: { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, ${cqExpr} } };`,
    );
  }
  lines.push('}');
  lines.push('');
}
