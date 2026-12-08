import type { AreaEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrAction, IrEffect, IrInvariant } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import { compileTypeArbitrary } from './arbitraries.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compilePreEffectsSequential, emitIrEffects, suppressUnusedBindings } from './pre-effects.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';
import { collectLocalHandles, compileAtomDefaultField } from './types-state.ts';

function importedStateInterfaceName(areaName: string): string {
  return `$ImportedState_${sanitizeIdent(areaName)}`;
}

function getTransitiveDepsInOrder(baseCtx: CompileContext): readonly AreaEnv[] {
  if (baseCtx.area.transitiveReadsAreas.size === 0) return [];
  return baseCtx.program.areaOrder.filter((a) => baseCtx.area.transitiveReadsAreas.has(a.areaName));
}

/** Emits `$ImportedState_<dep>` interfaces and `ImportedStates` when `area` has `reads` dependencies. */
export function emitImportedStateTypes(lines: string[], baseCtx: CompileContext): void {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return;

  for (const dep of deps) {
    const depCtx = cloneCompileCtx(baseCtx, { area: dep });
    const { localAtoms, localEntities } = collectLocalHandles(depCtx);
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const iface = importedStateInterfaceName(dep.areaName);
    lines.push(`export interface ${iface} {`);
    lines.push('  readonly atoms: {');
    for (const a of localAtoms) lines.push(`    readonly ${a.name}: readonly ${a.tsName}[];`);
    lines.push('  };');
    lines.push('  readonly atomFields: {');
    for (const a of localAtoms) lines.push(`    readonly ${a.name}: ReadonlyMap<${a.tsName}, ${a.tsName}_Fields>;`);
    lines.push('  };');
    lines.push('  readonly entities: {');
    for (const e of localEntities) lines.push(`    readonly ${e.name}: ReadonlyMap<${e.tsName}, ${e.tsName}_Fields>;`);
    lines.push('  };');
    lines.push('  readonly state: {');
    for (const sf of depIr.stateFields) lines.push(`    readonly ${sf.name}: ${resolveTypeNameTS(sf.type, depCtx)};`);
    lines.push('  };');
    lines.push('  readonly bounds: {');
    for (const a of localAtoms) lines.push(`    readonly ${a.name}: number;`);
    for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
    lines.push('  };');
    lines.push('  readonly nextEntityIds: {');
    for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
    lines.push('  };');
    lines.push('}');
    lines.push('');
  }

  lines.push('export interface ImportedStates {');
  for (const dep of deps) {
    lines.push(`  readonly ${dep.areaName}: ${importedStateInterfaceName(dep.areaName)};`);
  }
  lines.push('}');
  lines.push('');
}

/** Emits `$readImportedEntityField` helper if referenced. */
export function emitImportedReadHelper(
  lines: string[],
  baseCtx: CompileContext,
  usedIdents: ReadonlySet<string>,
): void {
  if (baseCtx.area.transitiveReadsAreas.size === 0 || !usedIdents.has('$readImportedEntityField')) return;
  lines.push('function $readImportedEntityField<');
  lines.push('  A extends keyof ImportedStates,');
  lines.push("  K extends keyof ImportedStates[A]['entities'] & string,");
  lines.push('>(');
  lines.push('  ctx: EvalCtx,');
  lines.push('  areaName: A,');
  lines.push('  kind: K,');
  lines.push('  handle: EntityHandle<K>,');
  lines.push("): ImportedStates[A]['entities'][K] extends ReadonlyMap<EntityHandle<K>, infer F> ? F : never {");
  lines.push('  const entitiesMap = ctx.state.imported[areaName].entities as Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;');
  lines.push('  const row = entitiesMap[kind]?.get(handle);');
  lines.push('  if (row === undefined) {');
  lines.push('    throw new SpecDanglingReferenceError(`Imported entity ${String(areaName)}::${String(handle)} is not live`);');
  lines.push('  }');
  lines.push("  return row as ImportedStates[A]['entities'][K] extends ReadonlyMap<EntityHandle<K>, infer F> ? F : never;");
  lines.push('}');
  lines.push('');
}

/** Emits `$createImportedStates(bounds?)` constructing default states for all transitive `reads` areas. */
export function emitCreateImportedStatesFn(lines: string[], baseCtx: CompileContext): void {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return;

  lines.push('function $createImportedStates(bounds?: Partial<Record<string, number>>): ImportedStates {');
  const body: string[] = [];
  for (const dep of deps) {
    const depCtx = cloneCompileCtx(baseCtx, { area: dep });
    const { localAtoms, localEntities } = collectLocalHandles(depCtx);
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const iface = importedStateInterfaceName(dep.areaName);
    const px = sanitizeIdent(dep.areaName);
    for (const a of localAtoms) {
      body.push(`  const bound_${px}_${a.name} = Math.max(1, bounds?.[${JSON.stringify(a.name)}] ?? ${a.bound});`);
      body.push(`  const atoms_${px}_${a.name}: ${a.tsName}[] = [];`);
      body.push(`  for (let i = 1; i <= bound_${px}_${a.name}; i++) atoms_${px}_${a.name}.push(\`${a.name}#\${i}\` as ${a.tsName});`);
    }
    for (const a of localAtoms) {
      body.push(`  const atomFields_${px}_${a.name} = new Map<${a.tsName}, ${a.tsName}_Fields>();`);
      body.push(`  for (let i = 1; i <= bound_${px}_${a.name}; i++) {`);
      body.push(`    const h = atoms_${px}_${a.name}[i - 1]!;`);
      if (a.sem.fields.size === 0) {
        body.push(`    atomFields_${px}_${a.name}.set(h, {});`);
      } else {
        const defs = [...a.sem.fields.entries()]
          .map(([fn, ft]) => `${fn}: ${compileAtomDefaultField(ft, depCtx, 'i', `atoms_${px}_`)}`)
          .join(', ');
        body.push(`    atomFields_${px}_${a.name}.set(h, { ${defs} });`);
      }
      body.push('  }');
    }
    for (const e of localEntities) {
      body.push(`  const bound_${px}_${e.name} = Math.max(1, bounds?.[${JSON.stringify(e.name)}] ?? ${e.bound});`);
    }
    body.push(`  const stateInit_${px} = {`);
    for (const sf of depIr.stateFields) body.push(`    ${sf.name}: ${compileIrExpr(sf.init, depCtx)},`);
    body.push('  };');
    body.push(`  const imp_${px}: ${iface} = {`);
    body.push(`    atoms: { ${localAtoms.map((a) => `${a.name}: atoms_${px}_${a.name}`).join(', ')} },`);
    body.push(`    atomFields: { ${localAtoms.map((a) => `${a.name}: atomFields_${px}_${a.name}`).join(', ')} },`);
    body.push(`    entities: { ${localEntities.map((e) => `${e.name}: new Map()`).join(', ')} },`);
    body.push(`    state: stateInit_${px},`);
    body.push(`    bounds: { ${[...localAtoms.map((a) => `${a.name}: bound_${px}_${a.name}`), ...localEntities.map((e) => `${e.name}: bound_${px}_${e.name}`)].join(', ')} },`);
    body.push(`    nextEntityIds: { ${localEntities.map((e) => `${e.name}: 1`).join(', ')} },`);
    body.push('  };');
  }
  if (!hasIdentUsage(body.join('\n'), 'bounds')) lines.push('  void bounds;');
  lines.push(...body);
  lines.push(`  return { ${deps.map((d) => `${d.areaName}: imp_${sanitizeIdent(d.areaName)}`).join(', ')} };`);
  lines.push('}');
  lines.push('');
}

function collectEffectFlags(effects: readonly IrEffect[]): { hasStateAssign: boolean; updated: Set<string>; destroyed: Set<string> } {
  let hasStateAssign = false;
  const updated = new Set<string>(), destroyed = new Set<string>();
  const walk = (effs: readonly IrEffect[]): void => {
    for (const eff of effs) {
      if (eff.kind === 'assign_state') hasStateAssign = true;
      else if (eff.kind === 'assign_entity') updated.add(eff.entityName);
      else if (eff.kind === 'destroy') destroyed.add(eff.entityName);
      else if (eff.kind === 'block' || eff.kind === 'for_each') walk(eff.effects);
      else if (eff.kind === 'if') { walk(eff.thenEffects); if (eff.elseEffects) walk(eff.elseEffects); }
    }
  };
  walk(effects);
  return { hasStateAssign, updated, destroyed };
}

function emitDepStepRunner(
  lines: string[],
  dep: AreaEnv,
  act: IrAction,
  invariants: readonly IrInvariant[],
  iface: string,
  baseCtx: CompileContext,
): string {
  const px = sanitizeIdent(dep.areaName);
  const fnName = `$stepDep_${px}_${sanitizeIdent(act.name)}`;
  const depCtx = cloneCompileCtx(baseCtx, { area: dep, readEntityFn: `$readDep_${px}` });
  const { localEntities } = collectLocalHandles(depCtx);
  const argsFields = act.params.map((p) => `readonly ${p.name}: ${resolveTypeNameTS(p.type, depCtx)}`).join('; ');
  lines.push(`function ${fnName}(state: ${iface}, args: { ${argsFields} }): ${iface} | null {`);

  const aVars = new Map<string, string>();
  const aTypes = new Map<string, ReturnType<typeof unwrapType>>();
  for (const p of act.params) { aVars.set(p.name, vName(p.name)); aTypes.set(p.name, p.type); }
  const preCtx = cloneCompileCtx(depCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes });
  const reqLines = act.requires.map((r) => `  if (!(${compileIrExpr(r, preCtx)})) return null;`);
  const stepLines: string[] = [];
  const stepCtxInit = cloneCompileCtx(depCtx, { ctxVar: 'stepCtx', vars: new Map(aVars), varTypes: new Map(aTypes) });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    stepLines, act.preEffects, stepCtxInit, depCtx, localEntities, act.name, act.errorType, false, true,
  );
  const effLines: string[] = [];
  emitIrEffects(effLines, act.effects, finalCtx, '  ');
  suppressUnusedBindings(stepLines, declaredBindings, effLines.join('\n'));
  const stepText = [...stepLines, ...effLines].join('\n');

  let usedArgs = false;
  for (const p of act.params) {
    const pn = vName(p.name), pu = unwrapType(p.type);
    const chk = pu.kind === 'entity'
      ? `  if (!state.entities.${pu.name}.has(${pn})) return null;`
      : (() => { const rf = compileRuntimeRefinementCheck(pn, p.type, p.name, depCtx); return rf !== null ? `  try { ${rf} } catch { return null; }` : null; })();
    if (chk !== null || hasIdentUsage(`${reqLines.join('\n')}\n${stepText}`, pn)) {
      usedArgs = true;
      lines.push(`  const ${pn} = args.${p.name};`);
      if (chk !== null) lines.push(chk);
    }
  }
  if (!usedArgs) lines.push('  void args;');
  if (hasIdentUsage(reqLines.join('\n'), 'preCtx')) lines.push('  const preCtx = { state };');
  lines.push(...reqLines);

  const hasCreates = act.createdEntities.length > 0;
  const usesStepCtx = hasIdentUsage(stepText, 'stepCtx');
  if (hasIdentUsage(stepText, 'witnesses')) {
    lines.push('  const witnesses = undefined;');
    lines.push('  void witnesses;');
  }
  if (hasCreates) {
    lines.push('  const nextIdOffset: Record<string, number> = {};');
    lines.push('  const createdQueue: EntityHandle[] = []; void createdQueue;');
    lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
    if (!usesStepCtx) lines.push('  void tentative;');
    for (const e of localEntities) {
      if (hasIdentUsage(stepText, `pendingCreates_${e.name}`)) {
        lines.push(`  const pendingCreates_${e.name}: { readonly handle: ${e.tsName}; readonly fields: ${e.tsName}_Fields }[] = [];`);
      }
    }
  }
  if (usesStepCtx) lines.push(`  const stepCtx = { state${hasCreates ? ', tentative' : ''} };`);
  lines.push(...stepLines);
  for (const entName of act.createdEntities) {
    lines.push(`  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return null;`);
  }
  const effInfo = collectEffectFlags(act.effects);
  const hasEntMut = hasCreates || effInfo.updated.size > 0 || effInfo.destroyed.size > 0;
  if (effInfo.hasStateAssign) { lines.push('  const stateWriteKeys = new Set<string>();'); lines.push('  const nextStateFields = { ...state.state };'); }
  if (effInfo.updated.size > 0) lines.push('  const entityWriteKeys = new Set<string>();');
  if (hasEntMut) lines.push(`  const nextEntities = { ${localEntities.map((e) => `${e.name}: new Map(state.entities.${e.name})`).join(', ')} };`);
  if (hasCreates) {
    lines.push('  const nextIds = { ...state.nextEntityIds };');
    for (const e of localEntities) {
      if (hasIdentUsage(stepText, `pendingCreates_${e.name}`)) {
        lines.push(`  for (const cr of pendingCreates_${e.name}) { nextEntities.${e.name}.set(cr.handle, cr.fields); nextIds.${e.name}++; }`);
      }
    }
  }
  for (const e of effInfo.updated) {
    const entTs = localEntities.find((le) => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const entityUpdates_${e}: { readonly handle: ${entTs}; readonly patch: Partial<${entTs}_Fields> }[] = [];`);
  }
  for (const e of effInfo.destroyed) {
    const entTs = localEntities.find((le) => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const destroys_${e}: ${entTs}[] = [];`);
  }
  lines.push(...effLines);
  for (const e of effInfo.updated) {
    lines.push(`  for (const u of entityUpdates_${e}) { const cur = nextEntities.${e}.get(u.handle); if (cur !== undefined) nextEntities.${e}.set(u.handle, { ...cur, ...u.patch }); }`);
  }
  for (const e of effInfo.destroyed) lines.push(`  for (const h of destroys_${e}) nextEntities.${e}.delete(h);`);
  lines.push(`  const nextState: ${iface} = { atoms: state.atoms, atomFields: state.atomFields, entities: ${hasEntMut ? 'nextEntities' : 'state.entities'}, state: ${effInfo.hasStateAssign ? 'nextStateFields' : 'state.state'}, bounds: state.bounds, nextEntityIds: ${hasCreates ? 'nextIds' : 'state.nextEntityIds'} };`);
  if (invariants.length > 0) {
    const invCtx = cloneCompileCtx(depCtx, { ctxVar: 'invCtx' });
    const invConds = invariants.map((inv) => compileIrExpr(inv.expr, invCtx));
    if (hasIdentUsage(invConds.join('\n'), 'invCtx')) lines.push('  const invCtx = { state: nextState };');
    for (const c of invConds) lines.push(`  if (!(${c})) return null;`);
  }
  lines.push('  return nextState;');
  lines.push('}');
  lines.push('');
  return fnName;
}

/** Emits top-level `$arbDep_*` helpers before `arbValidWorld`, returning per-dep arbitrary call entries. */
export function emitImportedWorldHelpers(
  lines: string[],
  baseCtx: CompileContext,
): readonly { readonly depName: string; readonly arbCall: string }[] {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return [];
  const arbFns: { readonly depName: string; readonly arbCall: string }[] = [];
  for (const dep of deps) {
    const px = sanitizeIdent(dep.areaName);
    const iface = importedStateInterfaceName(dep.areaName);
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const depCtx = cloneCompileCtx(baseCtx, { area: dep, readEntityFn: `$readDep_${px}` });
    if (depIr.actions.length === 0) {
      arbFns.push({ depName: dep.areaName, arbCall: `fc.constant(base.imported.${dep.areaName})` });
      continue;
    }
    const runnerStart = lines.length;
    const runnerNames = depIr.actions.map((act) => emitDepStepRunner(lines, dep, act, depIr.invariants, iface, baseCtx));
    const depBodyText = lines.slice(runnerStart).join('\n');
    if (hasIdentUsage(depBodyText, `$readDep_${px}`)) {
      lines.push(`function $readDep_${px}<K extends keyof ${iface}['entities']>(ctx: { readonly state: ${iface}; readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>> }, kind: K, handle: EntityHandle<K & string>): ${iface}['entities'][K] extends ReadonlyMap<EntityHandle<K & string>, infer F> ? F : never {`);
      lines.push('  const tent = ctx.tentative?.[kind as string]?.get(handle);');
      lines.push('  if (tent !== undefined) return tent as never;');
      lines.push('  const row = (ctx.state.entities[kind] as ReadonlyMap<EntityHandle, unknown>).get(handle);');
      lines.push('  if (row === undefined) throw new SpecDanglingReferenceError(`Entity ${String(handle)} is not live`);');
      lines.push('  return row as never;');
      lines.push('}');
      lines.push('');
    }
    const arbName = `$arbDep_${px}`;
    lines.push(`function ${arbName}(init: ${iface}): fc.Arbitrary<${iface}> {`);
    lines.push(`  const stepOne = (s: ${iface}): fc.Arbitrary<${iface}> => {`);
    lines.push(`    const arbs: fc.Arbitrary<${iface}>[] = [];`);
    for (let i = 0; i < depIr.actions.length; i++) {
      const act = depIr.actions[i]!;
      const reqE = new Set<string>(), reqA = new Set<string>();
      for (const p of act.params) {
        const u = unwrapType(p.type);
        if (u.kind === 'entity') reqE.add(u.name);
        else if (u.kind === 'atom') reqA.add(u.name);
      }
      const guards = [...[...reqE].map((e) => `s.entities.${e}.size > 0`), ...[...reqA].map((a) => `s.atoms.${a}.length > 0`)];
      const argEnts = act.params.map((p) => `${p.name}: ${compileTypeArbitrary(p.type, depCtx, 's')}`).join(', ');
      const argsArb = act.params.length === 0 ? 'fc.constant({})' : `fc.record({ ${argEnts} })`;
      const branch = `${argsArb}.map((_a) => ${runnerNames[i]!}(s, _a) ?? s)`;
      if (guards.length > 0) lines.push(`    if (${guards.join(' && ')}) arbs.push(${branch});`);
      else lines.push(`    arbs.push(${branch});`);
    }
    lines.push('    return arbs.length > 0 ? fc.oneof(...arbs) : fc.constant(s);');
    lines.push('  };');
    lines.push('  return fc.constant(init).chain(stepOne).chain(stepOne).chain(stepOne);');
    lines.push('}');
    lines.push('');
    arbFns.push({ depName: dep.areaName, arbCall: `${arbName}(base.imported.${dep.areaName})` });
  }
  return arbFns;
}
