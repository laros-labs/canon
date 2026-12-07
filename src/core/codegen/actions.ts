import type { IrAction, IrEffect, IrStateField } from '../ir/types.ts';
import { unwrapType, type SemType } from '../types.ts';
import { cloneCompileCtx, type CompileContext, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compileDanglingCheckForType, compileRuntimeRefinementCheck } from './refinements.ts';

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

/** Emits `canRunAction`, `stepAction`, and per-action `run_*` executors following §6.1 order. */
export function emitActionRuntimeFunctions(
  lines: string[],
  actions: readonly IrAction[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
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
    lines.push(`    case ${JSON.stringify(act.name)}: return run_${sanitizeIdent(act.name)}(state, call.args, true) !== null;`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  lines.push('export function stepAction(state: AreaOracleState, call: ActionCall): StepResult {');
  lines.push('  switch (call.action) {');
  for (const act of actions) {
    lines.push(`    case ${JSON.stringify(act.name)}: {`);
    lines.push(`      const res = run_${sanitizeIdent(act.name)}(state, call.args, false);`);
    lines.push(`      if (res === null) throw new Error('Action ${act.name} is disabled in current state');`);
    lines.push('      return res;');
    lines.push('    }');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');

  for (const act of actions) {
    emitSingleActionRunner(lines, act, localEntities, stateFields, baseCtx);
  }
}

function emitSingleActionRunner(
  lines: string[],
  act: IrAction,
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  const fnName = `run_${sanitizeIdent(act.name)}`;
  const argsType = `Extract<ActionCall, { action: ${JSON.stringify(act.name)} }>['args']`;
  lines.push(`function ${fnName}(state: AreaOracleState, args: ${argsType}, checkOnly: boolean): StepResult | null {`);

  const aVars = new Map<string, string>();
  const aTypes = new Map<string, SemType>();
  for (const p of act.params) {
    const pn = vName(p.name);
    aVars.set(p.name, pn);
    aTypes.set(p.name, p.type);
    lines.push(`  const ${pn} = args.${p.name};`);
    const pu = unwrapType(p.type);
    if (pu.kind === 'entity') {
      lines.push(`  if (!state.entities.${pu.name}.has(${pn})) return null;`);
    } else {
      const rf = compileRuntimeRefinementCheck(pn, p.type, `param ${p.name}`, baseCtx);
      if (rf !== null) lines.push(`  try { ${rf} } catch { return null; }`);
    }
  }

  const preCtx = cloneCompileCtx(baseCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
  lines.push('  const preCtx: EvalCtx = { state };');
  lines.push('  void preCtx;');

  // Step 1 — Preconditions (requires)
  for (const req of act.requires) {
    lines.push(`  if (!(${compileIrExpr(req, preCtx)})) return null;`);
  }

  // Step 2 — Local bindings & tentative allocations (let / create)
  const stepVars = new Map(aVars);
  const stepTypes = new Map(aTypes);
  lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
  lines.push('  const nextIdOffset: Record<string, number> = {};');
  lines.push('  const createdQueue: EntityHandle[] = [];');
  lines.push('  const createdRows: { readonly kind: string; readonly handle: EntityHandle; readonly fields: unknown }[] = [];');
  lines.push('  const stepCtx: EvalCtx = { state, tentative };');
  lines.push('  void stepCtx; void nextIdOffset;');

  const stepCtx = cloneCompileCtx(baseCtx, { ctxVar: 'stepCtx', vars: stepVars, varTypes: stepTypes });
  for (const letStmt of act.lets) {
    const vn = vName(letStmt.name);
    if (letStmt.kind === 'create') {
      const entName = letStmt.entityName;
      const entEntry = localEntities.find((e) => e.name === entName);
      const entTs = entEntry?.tsName ?? sanitizeIdent(entName);
      lines.push(`  const _off_${vn} = nextIdOffset[${JSON.stringify(entName)}] ?? 0;`);
      lines.push(`  nextIdOffset[${JSON.stringify(entName)}] = _off_${vn} + 1;`);
      lines.push(`  const ${vn} = \`${entName}#\${state.nextEntityIds.${entName} + _off_${vn}}\` as ${entTs};`);
      const fieldsCode = letStmt.fields
        .map((fi) => `${fi.name}: ${compileIrExpr(fi.value, stepCtx)}`)
        .join(', ');
      lines.push(`  const _row_${vn}: ${entTs}_Fields = { ${fieldsCode} };`);
      for (const fi of letStmt.fields) {
        if (!fi.needsRefinement) continue;
        const rf = compileRuntimeRefinementCheck(`_row_${vn}.${fi.name}`, fi.fieldType, `create ${entName}.${fi.name}`, baseCtx);
        if (rf !== null) lines.push(`  ${rf}`);
      }
      lines.push(`  let _tmap_${vn} = tentative[${JSON.stringify(entName)}];`);
      lines.push(`  if (_tmap_${vn} === undefined) { _tmap_${vn} = new Map(); tentative[${JSON.stringify(entName)}] = _tmap_${vn}; }`);
      lines.push(`  _tmap_${vn}.set(${vn}, _row_${vn});`);
      lines.push(`  createdQueue.push(${vn});`);
      lines.push(`  createdRows.push({ kind: ${JSON.stringify(entName)}, handle: ${vn}, fields: _row_${vn} });`);
      stepVars.set(letStmt.name, vn);
      stepTypes.set(letStmt.name, letStmt.entityType);
    } else {
      lines.push(`  const ${vn} = ${compileIrExpr(letStmt.value, stepCtx)};`);
      if (letStmt.needsRefinement && letStmt.declaredType !== undefined) {
        const rf = compileRuntimeRefinementCheck(vn, letStmt.declaredType, `let ${letStmt.name}`, baseCtx);
        if (rf !== null) lines.push(`  ${rf}`);
      }
      stepVars.set(letStmt.name, vn);
      stepTypes.set(letStmt.name, letStmt.type);
    }
  }

  // Step 3 — Domain refusals (refuse when) — executes BEFORE pool bound check per §6.1
  for (const ref of act.refuses) {
    const condCode = compileIrExpr(ref.condition, stepCtx);
    const errCode = compileIrExpr(ref.errorExpr, stepCtx);
    lines.push(`  if (${condCode}) {`);
    lines.push('    if (checkOnly) return { nextState: state, outcome: undefined as unknown as ActionOutcome, createdQueue: [] };');
    const errRf = ref.errorNeedsRefinement
      ? compileRuntimeRefinementCheck('_errVal', act.errorType, `refusal of ${act.name}`, baseCtx)
      : null;
    if (errRf !== null) {
      lines.push(`    const _errVal = ${errCode};`);
      lines.push(`    ${errRf}`);
      lines.push(`    return { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(_errVal) }, createdQueue: [] };`);
    } else {
      lines.push(`    return { nextState: state, outcome: { action: ${JSON.stringify(act.name)}, result: err(${errCode}) }, createdQueue: [] };`);
    }
    lines.push('  }');
  }

  // Step 4a — Bounded capacity guard
  for (const entName of act.createdEntities) {
    lines.push(`  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return null;`);
  }
  lines.push('  if (checkOnly) return { nextState: state, outcome: undefined as unknown as ActionOutcome, createdQueue: [] };');

  // Step 4b — Simultaneous effects & implicit frame
  lines.push('  const stateWriteKeys = new Set<string>();');
  lines.push('  const entityWriteKeys = new Set<string>();');
  lines.push('  const nextStateFields = { ...state.state };');
  lines.push(`  const nextEntities = { ${localEntities.map((e) => `${e.name}: new Map(state.entities.${e.name})`).join(', ')} };`);
  lines.push('  const nextIds = { ...state.nextEntityIds };');
  lines.push('  for (const cr of createdRows) {');
  lines.push('    (nextEntities as unknown as Record<string, Map<EntityHandle, unknown>>)[cr.kind]!.set(cr.handle, { ...(cr.fields as Record<string, unknown>) });');
  lines.push('    (nextIds as unknown as Record<string, number>)[cr.kind]!++;');
  lines.push('  }');
  lines.push('  const entityUpdates: { readonly kind: string; readonly handle: EntityHandle; readonly field: string; readonly value: unknown }[] = [];');
  lines.push('  const destroys: { readonly kind: string; readonly handle: EntityHandle }[] = [];');

  emitEffects(lines, act.effects, stepCtx, '  ');

  lines.push('  for (const upd of entityUpdates) {');
  lines.push('    const pool = (nextEntities as unknown as Record<string, Map<EntityHandle, Record<string, unknown>>>)[upd.kind]!;');
  lines.push('    const cur = pool.get(upd.handle);');
  lines.push('    if (cur !== undefined) pool.set(upd.handle, { ...cur, [upd.field]: upd.value });');
  lines.push('  }');
  lines.push('  for (const d of destroys) {');
  lines.push('    (nextEntities as unknown as Record<string, Map<EntityHandle, unknown>>)[d.kind]!.delete(d.handle);');
  lines.push('  }');
  lines.push('  const nextState: AreaOracleState = {');
  lines.push('    atoms: state.atoms, atomFields: state.atomFields, entities: nextEntities,');
  lines.push('    state: nextStateFields, bounds: state.bounds, nextEntityIds: nextIds,');
  lines.push('  };');

  emitPostStateChecks(lines, localEntities, stateFields, baseCtx);

  // Step 5 — Return
  const rawRet = act.returnExpr !== undefined ? compileIrExpr(act.returnExpr, stepCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', act.returnType, `return of ${act.name}`, baseCtx);
  if (retRf !== null) {
    lines.push(`  const _retVal = ${rawRet};`);
    lines.push(`  ${retRf}`);
    const finalRet = act.errorType.kind !== 'never' ? 'ok(_retVal)' : '_retVal';
    lines.push(`  return { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, createdQueue };`);
  } else {
    const finalRet = act.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet;
    lines.push(`  return { nextState, outcome: { action: ${JSON.stringify(act.name)}, result: ${finalRet} }, createdQueue };`);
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
        lines.push(`${pad}{ const _lk = \`\${${rootCode}}.${eff.field}\`; if (entityWriteKeys.has(_lk)) throw new SpecDuplicateWriteError(\`Duplicate write to \${_lk}\`); entityWriteKeys.add(_lk); entityUpdates.push({ kind: ${JSON.stringify(eff.entityName)}, handle: ${rootCode}, field: ${JSON.stringify(eff.field)}, value: ${valCode} }); }`);
        break;
      }
      case 'destroy': {
        const tCode = eCtx.vars.get(eff.targetVar) ?? vName(eff.targetVar);
        lines.push(`${pad}destroys.push({ kind: ${JSON.stringify(eff.entityName)}, handle: ${tCode} });`);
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
        if (eff.where !== undefined) {
          lines.push(`${pad}  if (!(${compileIrExpr(eff.where, loopCtx)})) continue;`);
        }
        emitEffects(lines, eff.effects, loopCtx, pad + '  ');
        lines.push(`${pad}}`);
        break;
      }
    }
  }
}

function emitPostStateChecks(
  lines: string[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  const danglingChecks: string[] = [];
  for (const sf of stateFields) {
    const dc = compileDanglingCheckForType(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
    if (dc !== null) danglingChecks.push(`    ${dc}`);
  }
  for (const e of localEntities) {
    const rowChecks: string[] = [];
    for (const [fn, fi] of e.sem.fields) {
      const dc = compileDanglingCheckForType(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
      if (dc !== null) rowChecks.push(dc);
    }
    if (rowChecks.length > 0) {
      danglingChecks.push(`    for (const [, row] of nextState.entities.${e.name}) { ${rowChecks.join(' ')} }`);
    }
  }
  if (danglingChecks.length > 0) {
    lines.push('  if (destroys.length > 0) {');
    lines.push(...danglingChecks);
    lines.push('  }');
  }
  for (const sf of stateFields) {
    if (!sf.needsRefinement) continue;
    const rf = compileRuntimeRefinementCheck(`nextState.state.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
    if (rf !== null) lines.push(`  ${rf}`);
  }
  for (const e of localEntities) {
    const entChecks: string[] = [];
    for (const [fn, fi] of e.sem.fields) {
      const rf = compileRuntimeRefinementCheck(`row.${fn}`, fi.type, `${e.name}.${fn}`, baseCtx);
      if (rf !== null) entChecks.push(rf);
    }
    if (entChecks.length > 0) {
      lines.push(`  for (const [, row] of nextState.entities.${e.name}) { ${entChecks.join(' ')} }`);
    }
  }
}
