import type { IrAction, IrEffect, IrStateField } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compileDanglingCheckForType, compileRuntimeRefinementCheck, emitPostStateChecks } from './refinements.ts';

// The '$' prefix keeps private runners distinct from all valid Canon names.
function actionRunnerName(name: string): string {
  return `$run_${sanitizeIdent(name)}`;
}

/** Emits `ActionCall`, `ActionOutcome`, and `StepResult` type declarations. */
export function emitActionTypesAndStepResult(
  lines: string[],
  actions: readonly IrAction[],
  baseCtx: CompileContext,
): void {
  if (actions.length === 0) {
    lines.push('export type ActionCall = never;');
    lines.push('export type ActionOutcome = never;');
  } else {
    lines.push('export type ActionCall =');
    for (const act of actions) {
      const argFields = act.params.map((p) => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ');
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly args: { ${argFields} } }`);
    }
    lines[lines.length - 1] += ';';
    lines.push('');
    lines.push('export type ActionOutcome =');
    for (const act of actions) {
      const retTs = resolveTypeNameTS(act.returnType, baseCtx);
      const resTs =
        act.errorType.kind !== 'never'
          ? `CanonResult<${retTs}, ${resolveTypeNameTS(act.errorType, baseCtx)}>`
          : retTs;
      lines.push(`  | { readonly action: ${JSON.stringify(act.name)}; readonly result: ${resTs} }`);
    }
    lines[lines.length - 1] += ';';
  }
  lines.push('');
  lines.push('export interface StepResult {');
  lines.push('  readonly nextState: AreaOracleState;');
  lines.push('  readonly outcome: ActionOutcome;');
  lines.push('  readonly createdQueue: readonly EntityHandle[];');
  lines.push('}');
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
    lines.push('export function stepAction(state: AreaOracleState, call: ActionCall): StepResult {');
    lines.push('  void state; void call;');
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
  lines.push('export function stepAction(state: AreaOracleState, call: ActionCall): StepResult {');
  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: {`);
    lines.push(`      const res = ${actionRunnerName(act.name)}(state, call.args, false);`);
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
        case 'assign_state': hasStateAssign = true; break;
        case 'assign_entity': updated.add(eff.entityName); break;
        case 'destroy': destroyed.add(eff.entityName); break;
        case 'if':
          walk(eff.thenEffects);
          if (eff.elseEffects !== undefined) walk(eff.elseEffects);
          break;
        case 'for_each':
          walk(eff.effects);
          break;
      }
    }
  };
  walk(effects);
  return { hasStateAssign, updatedEntities: [...updated], destroyedEntities: [...destroyed] };
}

type CompiledLet =
  | { readonly kind: 'create'; readonly entName: string; readonly entTs: string; readonly vn: string; readonly fieldsCode: string; readonly refChecks: readonly string[] }
  | { readonly kind: 'let'; readonly vn: string; readonly valCode: string; readonly rf: string | null };

function emitSingleActionRunner(
  lines: string[],
  act: IrAction,
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  const fnName = actionRunnerName(act.name);
  const argsType = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>['args']`;
  lines.push(`function ${fnName}(state: AreaOracleState, args: ${argsType}, checkOnly: boolean): ActionRunResult {`);

  const aVars = new Map<string, string>();
  const aTypes = new Map<string, SemType>();
  for (const p of act.params) {
    aVars.set(p.name, vName(p.name));
    aTypes.set(p.name, p.type);
  }

  // Pre-compile sections into buffers so unused locals can be omitted
  const preCtx = cloneCompileCtx(baseCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
  const reqLines = act.requires.map((req) => `  if (!(${compileIrExpr(req, preCtx)})) return { enabled: false };`);

  const stepVars = new Map(aVars);
  const stepTypes = new Map(aTypes);
  const stepCtx = cloneCompileCtx(baseCtx, { ctxVar: 'stepCtx', vars: stepVars, varTypes: stepTypes });
  const letCompiled: CompiledLet[] = [];
  const refuseLines: string[] = [];
  for (const pe of act.preEffects) {
    if (pe.kind === 'create') {
      const vn = vName(pe.name);
      const entName = pe.entityName;
      const entTs = localEntities.find((e) => e.name === entName)?.tsName ?? sanitizeIdent(entName);
      const fieldsCode = pe.fields.map((fi) => `${fi.name}: ${compileIrExpr(fi.value, stepCtx)}`).join(', ');
      const refChecks: string[] = [];
      for (const fi of pe.fields) {
        if (!fi.needsRefinement) continue;
        const rf = compileRuntimeRefinementCheck(`_row_${vn}.${fi.name}`, fi.fieldType, `create ${entName}.${fi.name}`, baseCtx);
        if (rf !== null) refChecks.push(rf);
      }
      letCompiled.push({ kind: 'create', entName, entTs, vn, fieldsCode, refChecks });
      stepVars.set(pe.name, vn);
      stepTypes.set(pe.name, pe.entityType);
    } else if (pe.kind === 'let_expr') {
      const vn = vName(pe.name);
      const valCode = compileIrExpr(pe.value, stepCtx);
      const rf = pe.needsRefinement && pe.declaredType !== undefined
        ? compileRuntimeRefinementCheck(vn, pe.declaredType, `let ${pe.name}`, baseCtx)
        : null;
      letCompiled.push({ kind: 'let', vn, valCode, rf });
      stepVars.set(pe.name, vn);
      stepTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'refuse') {
      const condCode = compileIrExpr(pe.condition, stepCtx);
      const errCode = compileIrExpr(pe.errorExpr, stepCtx);
      refuseLines.push(`  if (${condCode}) {`);
      refuseLines.push('    if (checkOnly) return { enabled: true };');
      const errRf = pe.errorNeedsRefinement ? compileRuntimeRefinementCheck('_errVal', act.errorType, `refusal of ${act.name}`, baseCtx) : null;
      if (errRf !== null) {
        refuseLines.push(`    const _errVal = ${errCode};`);
        refuseLines.push(`    ${errRf}`);
        refuseLines.push(`    return { enabled: true, step: { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(_errVal) }, createdQueue: [] } };`);
      } else {
        refuseLines.push(`    return { enabled: true, step: { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(${errCode}) }, createdQueue: [] } };`);
      }
      refuseLines.push('  }');
    }
  }

  const effectLines: string[] = [];
  emitEffects(effectLines, act.effects, stepCtx, '  ');
  const effInfo = collectActionEffectInfo(act.effects);

  const rawRet = act.returnExpr !== undefined ? compileIrExpr(act.returnExpr, stepCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', act.returnType, `return of ${act.name}`, baseCtx);

  const letExprText = (l: CompiledLet): string => (l.kind === 'create' ? `${l.fieldsCode}\n${l.refChecks.join('\n')}` : `${l.valCode}\n${l.rf ?? ''}`);
  const stepText = [...letCompiled.map(letExprText), ...refuseLines, ...effectLines, rawRet].join('\n');
  const fullBodyText = `${reqLines.join('\n')}\n${stepText}\n${retRf ?? ''}`;

  let usedAnyArg = false;
  for (const p of act.params) {
    const pn = vName(p.name);
    const pu = unwrapType(p.type);
    const checkLine = pu.kind === 'entity'
      ? `  if (!state.entities.${pu.name}.has(${pn})) return { enabled: false };`
      : (() => {
          const rf = compileRuntimeRefinementCheck(pn, p.type, `param ${p.name}`, baseCtx);
          return rf !== null ? `  try { ${rf} } catch { return { enabled: false }; }` : null;
        })();
    if (checkLine !== null || hasIdentUsage(fullBodyText, pn)) {
      usedAnyArg = true;
      lines.push(`  const ${pn} = args.${p.name};`);
      if (checkLine !== null) lines.push(checkLine);
    }
  }
  if (!usedAnyArg) lines.push('  void args;');

  if (hasIdentUsage(reqLines.join('\n'), 'preCtx')) lines.push('  const preCtx: EvalCtx = { state };');
  lines.push(...reqLines);

  const creates = letCompiled.filter((l): l is Extract<CompiledLet, { kind: 'create' }> => l.kind === 'create');
  const hasCreates = creates.length > 0;
  const usesStepCtx = hasIdentUsage(stepText, 'stepCtx');
  if (hasCreates && usesStepCtx) lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
  if (hasCreates) {
    lines.push('  const nextIdOffset: Record<string, number> = {};');
    lines.push('  const createdQueue: EntityHandle[] = [];');
  }
  if (usesStepCtx) lines.push(`  const stepCtx: EvalCtx = { state${hasCreates ? ', tentative' : ''} };`);

  for (let i = 0; i < letCompiled.length; i++) {
    const lc = letCompiled[i]!;
    if (lc.kind === 'create') {
      lines.push(`  const _off_${lc.vn} = nextIdOffset[${JSON.stringify(lc.entName)}] ?? 0;`);
      lines.push(`  nextIdOffset[${JSON.stringify(lc.entName)}] = _off_${lc.vn} + 1;`);
      lines.push(`  const ${lc.vn} = \`${lc.entName}#\${state.nextEntityIds.${lc.entName} + _off_${lc.vn}}\` as ${lc.entTs};`);
      lines.push(`  const _row_${lc.vn}: ${lc.entTs}_Fields = { ${lc.fieldsCode} };`);
      for (const rc of lc.refChecks) lines.push(`  ${rc}`);
      if (usesStepCtx) {
        lines.push(`  let _tmap_${lc.vn} = tentative[${JSON.stringify(lc.entName)}];`);
        lines.push(`  if (_tmap_${lc.vn} === undefined) { _tmap_${lc.vn} = new Map(); tentative[${JSON.stringify(lc.entName)}] = _tmap_${lc.vn}; }`);
        lines.push(`  _tmap_${lc.vn}.set(${lc.vn}, _row_${lc.vn});`);
      }
      lines.push(`  createdQueue.push(${lc.vn});`);
    } else {
      lines.push(`  const ${lc.vn} = ${lc.valCode};`);
      if (lc.rf !== null) {
        lines.push(`  ${lc.rf}`);
      } else {
        const tailText = [...letCompiled.slice(i + 1).map(letExprText), ...refuseLines, ...effectLines, rawRet].join('\n');
        if (!hasIdentUsage(tailText, lc.vn)) lines.push(`  void ${lc.vn};`);
      }
    }
  }

  lines.push(...refuseLines);
  for (const entName of act.createdEntities) {
    lines.push(`  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return { enabled: false };`);
  }
  lines.push('  if (checkOnly) return { enabled: true };');

  const hasEntityMutations = hasCreates || effInfo.updatedEntities.length > 0 || effInfo.destroyedEntities.length > 0;
  if (effInfo.hasStateAssign) {
    lines.push('  const stateWriteKeys = new Set<string>();');
    lines.push('  const nextStateFields = { ...state.state };');
  }
  if (effInfo.updatedEntities.length > 0) lines.push('  const entityWriteKeys = new Set<string>();');
  if (hasEntityMutations) {
    lines.push(`  const nextEntities = { ${localEntities.map((e) => `${e.name}: new Map(state.entities.${e.name})`).join(', ')} };`);
  }
  if (hasCreates) lines.push('  const nextIds = { ...state.nextEntityIds };');
  for (const cr of creates) {
    lines.push(`  nextEntities.${cr.entName}.set(${cr.vn}, { ..._row_${cr.vn} });`);
    lines.push(`  nextIds.${cr.entName}++;`);
  }
  for (const e of effInfo.updatedEntities) {
    const entTs = localEntities.find((le) => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const entityUpdates_${e}: { readonly handle: ${entTs}; readonly patch: Partial<${entTs}_Fields> }[] = [];`);
  }
  for (const e of effInfo.destroyedEntities) {
    const entTs = localEntities.find((le) => le.name === e)?.tsName ?? sanitizeIdent(e);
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
  lines.push(`    state: ${effInfo.hasStateAssign ? 'nextStateFields' : 'state.state'}, bounds: state.bounds, nextEntityIds: ${hasCreates ? 'nextIds' : 'state.nextEntityIds'},`);
  lines.push('  };');

  emitPostStateChecks(lines, localEntities, stateFields, effInfo.destroyedEntities, baseCtx);

  const cqExpr = hasCreates ? 'createdQueue' : 'createdQueue: []';
  const retDangling = compileDanglingCheckForType('_retVal', act.returnType, `return of ${act.name}`, baseCtx);
  if (retRf !== null || retDangling !== null) {
    lines.push(`  const _retVal = ${rawRet};`);
    if (retRf !== null) lines.push(`  ${retRf}`);
    if (retDangling !== null) lines.push(`  ${retDangling}`);
    const finalRet = act.errorType.kind !== 'never' ? 'ok(_retVal)' : '_retVal';
    lines.push(`  return { enabled: true, step: { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, ${cqExpr} } };`);
  } else {
    const finalRet = act.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet;
    lines.push(`  return { enabled: true, step: { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, ${cqExpr} } };`);
  }
  lines.push('}');
  lines.push('');
}

function emitEffects(
  lines: string[],
  effects: readonly IrEffect[],
  eCtx: CompileContext,
  pad: string,
): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state': {
        const valCode = compileIrExpr(eff.value, eCtx);
        lines.push(`${pad}if (stateWriteKeys.has(${JSON.stringify(eff.field)})) throw new SpecDuplicateWriteError(${JSON.stringify(`Duplicate write to state.${eff.field}`)});`);
        lines.push(`${pad}stateWriteKeys.add(${JSON.stringify(eff.field)});`);
        lines.push(`${pad}nextStateFields.${eff.field} = ${valCode};`);
        break;
      }
      case 'assign_entity': {
        const rootCode = eCtx.vars.get(eff.targetVar) ?? vName(eff.targetVar);
        const valCode = compileIrExpr(eff.value, eCtx);
        lines.push(`${pad}{ const _lk = \`\${${rootCode}}.${eff.field}\`; if (entityWriteKeys.has(_lk)) throw new SpecDuplicateWriteError(\`Duplicate write to \${_lk}\`); entityWriteKeys.add(_lk); entityUpdates_${eff.entityName}.push({ handle: ${rootCode}, patch: { ${eff.field}: ${valCode} } }); }`);
        break;
      }
      case 'destroy': {
        const tCode = eCtx.vars.get(eff.targetVar) ?? vName(eff.targetVar);
        lines.push(`${pad}destroys_${eff.entityName}.push(${tCode});`);
        break;
      }
      case 'if': {
        lines.push(`${pad}if (${compileIrExpr(eff.condition, eCtx)}) {`);
        emitEffects(lines, eff.thenEffects, eCtx, pad + '  ');
        if (eff.elseEffects !== undefined) {
          lines.push(`${pad}} else {`);
          emitEffects(lines, eff.elseEffects, eCtx, pad + '  ');
        }
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each': {
        const iv = vName(eff.item);
        const subVars = new Map(eCtx.vars);
        subVars.set(eff.item, iv);
        const subTypes = new Map(eCtx.varTypes);
        subTypes.set(eff.item, eff.entityType);
        const loopCtx = cloneCompileCtx(eCtx, { vars: subVars, varTypes: subTypes });
        lines.push(`${pad}for (const ${iv} of canonSort([...state.entities.${eff.entityName}.keys()], compareHandles)) {`);
        const whereCode = eff.where !== undefined ? compileIrExpr(eff.where, loopCtx) : null;
        const bodyLines: string[] = [];
        emitEffects(bodyLines, eff.effects, loopCtx, pad + '  ');
        if (!hasIdentUsage(`${whereCode ?? ''}\n${bodyLines.join('\n')}`, iv)) {
          lines.push(`${pad}  void ${iv};`);
        }
        if (whereCode !== null) lines.push(`${pad}  if (!(${whereCode})) continue;`);
        lines.push(...bodyLines);
        lines.push(`${pad}}`);
        break;
      }
    }
  }
}
