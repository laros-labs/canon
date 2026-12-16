import type { AreaEnv } from '../../../core/env.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { compareCodePoints } from '../../../core/tokens.ts';
import { getAreaAssumes } from '../../../core/runtime/assumes.ts';
import { cloneCompileCtx, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent } from './names.ts';
import { collectLocalHandles, compileAtomDefaultField } from './types-state.ts';
import { emitAssumesHelpers } from './world-solver.ts';

export function importedStateInterfaceName(areaName: string): string {
  return `$ImportedState_${sanitizeIdent(areaName)}`;
}

/** Returns transitive `reads` dependency areas in topological order (roots before dependents). */
export function getTransitiveDepsInOrder(baseCtx: CompileContext): readonly AreaEnv[] {
  if (baseCtx.area.transitiveReadsAreas.size === 0) return [];
  const deps = baseCtx.program.areaOrder
    .filter((a) => baseCtx.area.transitiveReadsAreas.has(a.areaName))
    .sort((a, b) => compareCodePoints(a.areaName, b.areaName));
  const visited = new Set<string>();
  const ordered: AreaEnv[] = [];
  const visit = (a: AreaEnv): void => {
    if (visited.has(a.areaName)) return;
    visited.add(a.areaName);
    for (const sub of deps) {
      if (a.transitiveReadsAreas.has(sub.areaName)) visit(sub);
    }
    ordered.push(a);
  };
  for (const d of deps) visit(d);
  return ordered;
}

/** Returns direct/transitive dependencies of `dep` contained inside `allDeps`. */
export function getSubDeps(dep: AreaEnv, allDeps: readonly AreaEnv[]): readonly AreaEnv[] {
  if (dep.transitiveReadsAreas.size === 0) return [];
  return allDeps.filter((d) => dep.transitiveReadsAreas.has(d.areaName));
}

/** Builds a reader context object mapping `dep` (and its sub-deps) under `state.imported`. */
export function buildDepReaderCtxExpr(
  dep: AreaEnv,
  subDeps: readonly AreaEnv[],
  stateIdent: string,
  includeTentative = false,
): string {
  const entries = [
    ...subDeps.map((sd) => `${sd.areaName}: ${stateIdent}.imported.${sd.areaName}`),
    `${dep.areaName}: ${stateIdent}`,
  ];
  const tentSuffix = includeTentative ? `, tentative, tentativeArea: ${JSON.stringify(dep.areaName)}` : '';
  return `{ state: { imported: { ${entries.join(', ')} } }${tentSuffix} }`;
}

/** Emits `$ImportedState_<dep>` interfaces and `ImportedStates` when `area` has `reads` dependencies. */
export function emitImportedStateTypes(lines: string[], baseCtx: CompileContext): void {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return;

  for (const dep of deps) {
    const depCtx = cloneCompileCtx(baseCtx, { area: dep });
    const { localAtoms, localEntities } = collectLocalHandles(depCtx);
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const subDeps = getSubDeps(dep, deps);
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
    if (subDeps.length > 0) {
      lines.push('  readonly imported: {');
      for (const sd of subDeps) {
        lines.push(`    readonly ${sd.areaName}: ${importedStateInterfaceName(sd.areaName)};`);
      }
      lines.push('  };');
    }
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

/** Emits `$readImportedEntityField` and any referenced `$readDep_*` helpers. */
export function emitImportedReadHelper(
  lines: string[],
  baseCtx: CompileContext,
  usedIdents: ReadonlySet<string>,
): void {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return;

  if (usedIdents.has('$readImportedEntityField')) {
    lines.push('function $readImportedEntityField<');
    lines.push('  A extends keyof ImportedStates,');
    lines.push("  K extends keyof ImportedStates[A]['entities'] & string,");
    lines.push('>(');
    lines.push('  ctx: {');
    lines.push('    readonly state: { readonly imported: Pick<ImportedStates, A> };');
    lines.push('    readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;');
    lines.push('    readonly tentativeArea?: string;');
    lines.push('  },');
    lines.push('  areaName: A,');
    lines.push('  kind: K,');
    lines.push('  handle: EntityHandle<K>,');
    lines.push("): ImportedStates[A]['entities'][K] extends ReadonlyMap<EntityHandle<K>, infer F> ? F : never {");
    lines.push('  if (ctx.tentativeArea === areaName) {');
    lines.push('    const tent = ctx.tentative?.[kind as string]?.get(handle);');
    lines.push("    if (tent !== undefined) return tent as ImportedStates[A]['entities'][K] extends ReadonlyMap<EntityHandle<K>, infer F> ? F : never;");
    lines.push('  }');
    lines.push('  const entitiesMap = ctx.state.imported[areaName].entities as Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;');
    lines.push('  const row = entitiesMap[kind]?.get(handle);');
    lines.push('  if (row === undefined) {');
    lines.push('    throw new SpecDanglingReferenceError(`Imported entity ${String(areaName)}::${String(handle)} is not live`);');
    lines.push('  }');
    lines.push("  return row as ImportedStates[A]['entities'][K] extends ReadonlyMap<EntityHandle<K>, infer F> ? F : never;");
    lines.push('}');
    lines.push('');
  }

  for (const dep of deps) {
    const px = sanitizeIdent(dep.areaName);
    const fnName = `$readDep_${px}`;
    if (!usedIdents.has(fnName)) continue;
    const iface = importedStateInterfaceName(dep.areaName);
    lines.push(`function ${fnName}<K extends keyof ${iface}['entities']>(ctx: { readonly state: ${iface}; readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>> }, kind: K, handle: EntityHandle<K & string>): ${iface}['entities'][K] extends ReadonlyMap<EntityHandle<K & string>, infer F> ? F : never {`);
    lines.push('  const tent = ctx.tentative?.[kind as string]?.get(handle);');
    lines.push('  if (tent !== undefined) return tent as never;');
    lines.push('  const row = (ctx.state.entities[kind] as ReadonlyMap<EntityHandle, unknown>).get(handle);');
    lines.push('  if (row === undefined) throw new SpecDanglingReferenceError(`Entity ${String(handle)} is not live`);');
    lines.push('  return row as never;');
    lines.push('}');
    lines.push('');
  }
}

/** Emits `$checkAssumes_<dep>` / `$solveInitialAtomWorld_<dep>` and `$createImportedStates(bounds?)`. */
export function emitCreateImportedStatesFn(lines: string[], baseCtx: CompileContext): void {
  const deps = getTransitiveDepsInOrder(baseCtx);
  if (deps.length === 0) return;

  const assumesByDep = new Map<string, ReturnType<typeof getAreaAssumes>>();
  for (const dep of deps) {
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const depAssumes = getAreaAssumes(depIr, dep, baseCtx.program);
    assumesByDep.set(dep.areaName, depAssumes);
    if (depAssumes.length === 0) continue;

    const px = sanitizeIdent(dep.areaName);
    const iface = importedStateInterfaceName(dep.areaName);
    const subDeps = getSubDeps(dep, deps);
    const depSolveCtx = cloneCompileCtx(baseCtx, {
      area: dep,
      readEntityFn: `$readDep_${px}`,
      readerCallCtxExpr: '_impCtx',
    });
    const { localAtoms } = collectLocalHandles(depSolveCtx);
    emitAssumesHelpers(lines, localAtoms, depAssumes, depSolveCtx, {
      stateTypeName: iface,
      checkFnName: `$checkAssumes_${px}`,
      solveFnName: `$solveInitialAtomWorld_${px}`,
      evalCtxTypeDecl: `{ readonly state: ${iface} }`,
      readerImpCtxExpr: buildDepReaderCtxExpr(dep, subDeps, 'state'),
    });
  }

  lines.push('function $createImportedStates(bounds?: Partial<Record<string, number>>): ImportedStates {');
  const body: string[] = [];
  let usesBounds = false;
  for (const dep of deps) {
    const depCtx = cloneCompileCtx(baseCtx, { area: dep });
    const { localAtoms, localEntities } = collectLocalHandles(depCtx);
    if (localAtoms.length > 0 || localEntities.length > 0) usesBounds = true;
    const depIr = getOrLowerArea(dep, baseCtx.program);
    const subDeps = getSubDeps(dep, deps);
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
    const initObjCtx = cloneCompileCtx(depCtx, {
      readerCallCtxExpr: subDeps.length > 0
        ? `{ state: { imported: { ${subDeps.map((sd) => `${sd.areaName}: imp_${sanitizeIdent(sd.areaName)}`).join(', ')} } } }`
        : undefined,
    });
    body.push(`  const stateInit_${px} = {`);
    for (const sf of depIr.stateFields) body.push(`    ${sf.name}: ${compileIrExpr(sf.init, initObjCtx)},`);
    body.push('  };');
    const hasAssumes = (assumesByDep.get(dep.areaName)?.length ?? 0) > 0;
    const rawVar = hasAssumes ? `raw_imp_${px}` : `imp_${px}`;
    body.push(`  const ${rawVar}: ${iface} = {`);
    body.push(`    atoms: { ${localAtoms.map((a) => `${a.name}: atoms_${px}_${a.name}`).join(', ')} },`);
    body.push(`    atomFields: { ${localAtoms.map((a) => `${a.name}: atomFields_${px}_${a.name}`).join(', ')} },`);
    body.push(`    entities: { ${localEntities.map((e) => `${e.name}: new Map()`).join(', ')} },`);
    body.push(`    state: stateInit_${px},`);
    body.push(`    bounds: { ${[...localAtoms.map((a) => `${a.name}: bound_${px}_${a.name}`), ...localEntities.map((e) => `${e.name}: bound_${px}_${e.name}`)].join(', ')} },`);
    body.push(`    nextEntityIds: { ${localEntities.map((e) => `${e.name}: 1`).join(', ')} },`);
    if (subDeps.length > 0) {
      body.push(`    imported: { ${subDeps.map((sd) => `${sd.areaName}: imp_${sanitizeIdent(sd.areaName)}`).join(', ')} },`);
    }
    body.push('  };');
    if (hasAssumes) {
      body.push(`  const imp_${px}: ${iface} = $solveInitialAtomWorld_${px}(${rawVar});`);
    }
  }
  if (!usesBounds) lines.push('  void bounds;');
  lines.push(...body);
  lines.push(`  return { ${deps.map((d) => `${d.areaName}: imp_${sanitizeIdent(d.areaName)}`).join(', ')} };`);
  lines.push('}');
  lines.push('');
}
