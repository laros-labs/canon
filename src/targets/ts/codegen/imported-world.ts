import type { AreaEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import type { IrAction, IrEffect, IrInvariant } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { compileTypeArbitrary, entityAtomGuards } from './arbitraries.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { emitDepExampleSeedsFn } from './imported-seeds.ts';
import { buildDepReaderCtxExpr, getSubDeps, getTransitiveDepsInOrder, importedStateInterfaceName } from './imported-state.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compilePreEffectsSequential, emitIrEffects, suppressUnusedBindings } from './pre-effects.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';
import { collectLocalHandles } from './types-state.ts';

function collectEffectFlags(effects: readonly IrEffect[]): { hasStateAssign: boolean; updated: Set<string>; destroyed: Set<string> } {
  let hasStateAssign = false;
  const updated = new Set<string>();
  const destroyed = new Set<string>();
  const walk = (effs: readonly IrEffect[]): void => {
    for (const eff of effs) {
      if (eff.kind === 'assign_state') hasStateAssign = true;
      else if (eff.kind === 'assign_entity') updated.add(eff.entityName);
      else if (eff.kind === 'destroy') destroyed.add(eff.entityName);
      else if (eff.kind === 'block' || eff.kind === 'for_each') walk(eff.effects);
      else if (eff.kind === 'if') {
        walk(eff.thenEffects);
        if (eff.elseEffects) walk(eff.elseEffects);
      }
    }
  };
  walk(effects);
  return { hasStateAssign, updated, destroyed };
}

function emitDepStepRunner(
  lines: string[],
  dep: AreaEnv,
  subDeps: readonly AreaEnv[],
  act: IrAction,
  invariants: readonly IrInvariant[],
  iface: string,
  baseCtx: CompileContext,
): string {
  const px = sanitizeIdent(dep.areaName);
  const fnName = `$stepDep_${px}_${sanitizeIdent(act.name)}`;
  const hasCreates = act.createdEntities.length > 0;
  const readEntityFn = `$readDep_${px}`;
  const baseDepCtx = cloneCompileCtx(baseCtx, { area: dep, readEntityFn });
  const { localEntities } = collectLocalHandles(baseDepCtx);
  const argsFields = act.params.map(p => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseDepCtx)}`).join('; ');
  lines.push(`function ${fnName}(state: ${iface}, args: { ${argsFields} }): ${iface} | null {`);

  const aVars = new Map<string, string>();
  const aTypes = new Map<string, ReturnType<typeof unwrapType>>();
  for (const p of act.params) {
    aVars.set(p.name, vName(p.name));
    aTypes.set(p.name, p.type);
  }
  const preCtx = cloneCompileCtx(baseDepCtx, { ctxVar: 'preCtx', vars: aVars, varTypes: aTypes, readerCallCtxExpr: 'preImpCtx' });
  const reqLines = act.requires.map(r => `  if (!(${compileIrExpr(r, preCtx)})) return null;`);
  const stepLines: string[] = [];
  const stepCtxInit = cloneCompileCtx(baseDepCtx, {
    ctxVar: 'stepCtx',
    vars: new Map(aVars),
    varTypes: new Map(aTypes),
    readerCallCtxExpr: 'stepImpCtx',
  });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    stepLines,
    act.preEffects,
    stepCtxInit,
    baseDepCtx,
    localEntities,
    act.name,
    act.errorType,
    false,
    true,
  );
  const effLines: string[] = [];
  emitIrEffects(effLines, act.effects, finalCtx, '  ');
  suppressUnusedBindings(stepLines, declaredBindings, effLines.join('\n'));
  const stepText = [...stepLines, ...effLines].join('\n');

  let usedArgs = false;
  for (const p of act.params) {
    const pn = vName(p.name);
    const pu = unwrapType(p.type);
    const chk =
      pu.kind === 'entity'
        ? pu.area === dep.areaName
          ? `  if (!state.entities.${pu.name}.has(${pn})) return null;`
          : `  if (!state.imported.${pu.area}.entities.${pu.name}.has(${pn})) return null;`
        : (() => {
            const rf = compileRuntimeRefinementCheck(pn, p.type, p.name, baseDepCtx);
            return rf !== null ? `  try { ${rf} } catch { return null; }` : null;
          })();
    if (chk !== null || hasIdentUsage(`${reqLines.join('\n')}\n${stepText}`, pn)) {
      usedArgs = true;
      lines.push(`  const ${pn} = args.${p.name};`);
      if (chk !== null) lines.push(chk);
    }
  }
  if (!usedArgs) lines.push('  void args;');
  const reqBody = reqLines.join('\n');
  if (hasIdentUsage(reqBody, 'preCtx')) lines.push('  const preCtx = { state };');
  if (hasIdentUsage(reqBody, 'preImpCtx')) {
    lines.push(`  const preImpCtx = ${buildDepReaderCtxExpr(dep, subDeps, 'state')};`);
  }
  lines.push(...reqLines);

  const usesStepCtx = hasIdentUsage(stepText, 'stepCtx');
  const usesStepImpCtx = hasIdentUsage(stepText, 'stepImpCtx');
  if (hasIdentUsage(stepText, 'witnesses')) {
    lines.push('  const witnesses = undefined;');
    lines.push('  void witnesses;');
  }
  if (hasCreates) {
    lines.push('  const nextIdOffset: Record<string, number> = {};');
    lines.push('  const createdQueue: EntityHandle[] = []; void createdQueue;');
    lines.push('  const tentative: Record<string, Map<EntityHandle, unknown>> = {};');
    if (!usesStepCtx && !usesStepImpCtx && !hasIdentUsage(stepText, 'tentative')) lines.push('  void tentative;');
    for (const e of localEntities) {
      if (hasIdentUsage(stepText, `pendingCreates_${e.name}`)) {
        lines.push(`  const pendingCreates_${e.name}: { readonly handle: ${e.tsName}; readonly fields: ${e.tsName}_Fields }[] = [];`);
      }
    }
  }
  if (usesStepCtx) lines.push(`  const stepCtx = { state${hasCreates ? ', tentative' : ''} };`);
  if (usesStepImpCtx) {
    lines.push(`  const stepImpCtx = ${buildDepReaderCtxExpr(dep, subDeps, 'state', hasCreates)};`);
  }
  lines.push(...stepLines);
  for (const entName of act.createdEntities) {
    lines.push(
      `  if (state.entities.${entName}.size + (nextIdOffset[${JSON.stringify(entName)}] ?? 0) > state.bounds.${entName}) return null;`,
    );
  }
  const effInfo = collectEffectFlags(act.effects);
  const hasEntMut = hasCreates || effInfo.updated.size > 0 || effInfo.destroyed.size > 0;
  if (effInfo.hasStateAssign || hasIdentUsage(stepText, 'stateWriteKeys') || hasIdentUsage(stepText, 'nextStateFields')) {
    lines.push('  const stateWriteKeys = new Set<string>();');
    lines.push('  const nextStateFields = { ...state.state };');
  }
  if (effInfo.updated.size > 0) lines.push('  const entityWriteKeys = new Set<string>();');
  if (hasEntMut) {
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
  for (const e of effInfo.updated) {
    const entTs = localEntities.find(le => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const entityUpdates_${e}: { readonly handle: ${entTs}; readonly patch: Partial<${entTs}_Fields> }[] = [];`);
  }
  for (const e of effInfo.destroyed) {
    const entTs = localEntities.find(le => le.name === e)?.tsName ?? sanitizeIdent(e);
    lines.push(`  const destroys_${e}: ${entTs}[] = [];`);
  }
  lines.push(...effLines);
  for (const e of effInfo.updated) {
    lines.push(
      `  for (const u of entityUpdates_${e}) { const cur = nextEntities.${e}.get(u.handle); if (cur !== undefined) nextEntities.${e}.set(u.handle, { ...cur, ...u.patch }); }`,
    );
  }
  for (const e of effInfo.destroyed) {
    lines.push(`  for (const h of destroys_${e}) nextEntities.${e}.delete(h);`);
  }
  const importedPart = subDeps.length > 0 ? ', imported: state.imported' : '';
  lines.push(
    `  const nextState: ${iface} = { atoms: state.atoms, atomFields: state.atomFields, entities: ${hasEntMut ? 'nextEntities' : 'state.entities'}, state: ${effInfo.hasStateAssign ? 'nextStateFields' : 'state.state'}, bounds: state.bounds, nextEntityIds: ${hasCreates ? 'nextIds' : 'state.nextEntityIds'}${importedPart} };`,
  );
  if (invariants.length > 0) {
    const invCtx = cloneCompileCtx(baseDepCtx, { ctxVar: 'invCtx', readerCallCtxExpr: 'invImpCtx' });
    const invConds = invariants.map(inv => compileIrExpr(inv.expr, invCtx));
    const invBody = invConds.join('\n');
    if (hasIdentUsage(invBody, 'invCtx')) lines.push('  const invCtx = { state: nextState };');
    if (hasIdentUsage(invBody, 'invImpCtx')) {
      lines.push(`  const invImpCtx = ${buildDepReaderCtxExpr(dep, subDeps, 'nextState')};`);
    }
    for (const c of invConds) lines.push(`  if (!(${c})) return null;`);
  }
  lines.push('  return nextState;');
  lines.push('}');
  lines.push('');
  return fnName;
}

/**
 * Emits `$stepDep_*`, `$arbDep_*`, and `$arbImportedStates` in topological order
 * (supporting N-hop transitive `reads` dependencies). Returns true when `$arbImportedStates` was emitted.
 */
export function emitImportedWorldHelpers(lines: string[], baseCtx: CompileContext): boolean {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return false;

  const arbByDep = new Map<string, string>();
  for (const dep of deps) {
    const px = sanitizeIdent(dep.areaName);
    const iface = importedStateInterfaceName(dep.areaName);
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const subDeps = getSubDeps(dep, deps);
    const depCtx = cloneCompileCtx(baseCtx, { area: dep, readEntityFn: `$readDep_${px}` });
    const seedFnName = emitDepExampleSeedsFn(lines, dep, subDeps, iface, baseCtx);
    if (depIr.actions.length === 0) {
      if (seedFnName !== null) {
        const arbName = `$arbDep_${px}`;
        lines.push(`function ${arbName}(init: ${iface}): fc.Arbitrary<${iface}> {`);
        lines.push(`  return fc.constantFrom(init, ...${seedFnName}(init));`);
        lines.push('}');
        lines.push('');
        arbByDep.set(dep.areaName, `${arbName}(%INIT%)`);
      } else {
        arbByDep.set(dep.areaName, 'fc.constant(%INIT%)');
      }
      continue;
    }
    const runnerNames = depIr.actions.map(act => emitDepStepRunner(lines, dep, subDeps, act, depIr.invariants, iface, baseCtx));
    const arbName = `$arbDep_${px}`;
    lines.push(`function ${arbName}(init: ${iface}): fc.Arbitrary<${iface}> {`);
    lines.push(`  const stepOne = (s: ${iface}): fc.Arbitrary<${iface}> => {`);
    lines.push(`    const arbs: fc.Arbitrary<${iface}>[] = [];`);
    for (let i = 0; i < depIr.actions.length; i++) {
      const act = depIr.actions[i]!;
      const guards: string[] = [];
      for (const p of act.params) {
        for (const g of entityAtomGuards(p.type, 's', false, dep.areaName)) {
          if (!guards.includes(g)) guards.push(g);
        }
      }
      const argEnts = act.params.map(p => `${p.name}: ${compileTypeArbitrary(p.type, depCtx, 's')}`).join(', ');
      const argsArb = act.params.length === 0 ? 'fc.constant({})' : `fc.record({ ${argEnts} })`;
      const branch = `${argsArb}.map((_a) => ${runnerNames[i]!}(s, _a) ?? s)`;
      if (guards.length > 0) lines.push(`    if (${guards.join(' && ')}) arbs.push(${branch});`);
      else lines.push(`    arbs.push(${branch});`);
    }
    lines.push('    return arbs.length > 0 ? fc.oneof(...arbs) : fc.constant(s);');
    lines.push('  };');
    const seedsExpr = seedFnName !== null ? `[init, ...${seedFnName}(init)]` : '[init]';
    lines.push(`  const seeds = ${seedsExpr};`);
    lines.push('  return fc.tuple(fc.constantFrom(...seeds), fc.integer({ min: 0, max: 10 })).chain(([_start, _depth]) => {');
    lines.push(`    let _cur: fc.Arbitrary<${iface}> = fc.constant(_start);`);
    lines.push('    for (let _i = 0; _i < _depth; _i++) _cur = _cur.chain(stepOne);');
    lines.push('    return _cur;');
    lines.push('  });');
    lines.push('}');
    lines.push('');
    arbByDep.set(dep.areaName, `${arbName}(%INIT%)`);
  }

  lines.push('function $arbImportedStates(base: ImportedStates): fc.Arbitrary<ImportedStates> {');
  const hasNested = deps.some(d => getSubDeps(d, deps).length > 0);
  if (!hasNested) {
    const recFields = deps.map(d => {
      const tpl = arbByDep.get(d.areaName)!;
      return `${d.areaName}: ${tpl.replace('%INIT%', `base.${d.areaName}`)}`;
    });
    lines.push(`  return fc.record({ ${recFields.join(', ')} });`);
  } else {
    const buildChain = (idx: number, indent: string): void => {
      if (idx >= deps.length) {
        lines.push(`${indent}return fc.constant({ ${deps.map(d => `${d.areaName}: imp_${sanitizeIdent(d.areaName)}`).join(', ')} });`);
        return;
      }
      const d = deps[idx]!;
      const px = sanitizeIdent(d.areaName);
      const subDeps = getSubDeps(d, deps);
      const initExpr =
        subDeps.length === 0
          ? `base.${d.areaName}`
          : `{ ...base.${d.areaName}, imported: { ${subDeps.map(sd => `${sd.areaName}: imp_${sanitizeIdent(sd.areaName)}`).join(', ')} } }`;
      const arbExpr = arbByDep.get(d.areaName)!.replace('%INIT%', initExpr);
      lines.push(`${indent}return (${arbExpr}).chain((imp_${px}) => {`);
      buildChain(idx + 1, `${indent}  `);
      lines.push(`${indent}});`);
    };
    buildChain(0, '  ');
  }
  lines.push('}');
  lines.push('');
  return true;
}
