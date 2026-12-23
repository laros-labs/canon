import { collectAreaHandleDecls, extractLinearIntBounds, needsBoxedOption } from '../../../core/ir/canonical.ts';
import { resolveStringSamplePool } from '../../../core/string-formats.ts';
import { lowerExpr } from '../../../core/ir/lower-expr.ts';
import type { IrStateField } from '../../../core/ir/types.ts';
import type { IrAssumeEntry } from '../../../core/runtime/assumes.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, type CompileContext, type LocalAtomInfo, type LocalEntityInfo } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey, type OrderedTypeEntry } from './names.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';
import { emitAssumesHelpers } from './world-solver.ts';

export interface TreeShakableItem {
  readonly exported: boolean;
  readonly name: string;
  readonly lines: readonly string[];
}

/** Collects local atom and entity handle declarations in declaration order. */
export function collectLocalHandles(ctx: CompileContext): {
  readonly localAtoms: readonly LocalAtomInfo[];
  readonly localEntities: readonly LocalEntityInfo[];
} {
  const { localAtoms, localEntities } = collectAreaHandleDecls(ctx.area);
  const nameOf = (area: string, name: string) => ctx.tsNameByKey.get(typeKey(area, name)) ?? sanitizeIdent(name);
  return {
    localAtoms: localAtoms.map(a => ({ name: a.name, bound: a.bound, sem: a.sem, tsName: nameOf(a.area, a.name) })),
    localEntities: localEntities.map(e => ({ name: e.name, bound: e.bound, sem: e.sem, tsName: nameOf(e.area, e.name) })),
  };
}

/** Builds individual type-declaration items so unexported imported helpers can be tree-shaken. */
export function buildTypeDeclItems(orderedTypes: readonly OrderedTypeEntry[], baseCtx: CompileContext): TreeShakableItem[] {
  const items: TreeShakableItem[] = [];
  for (const td of orderedTypes) {
    const exp = td.exported ? 'export ' : '';
    const u = unwrapType(td.semType);
    if (td.isAlias && td.aliasWhere !== undefined && td.semType.kind === 'refined_alias') {
      items.push({
        exported: td.exported,
        name: td.tsName,
        lines: [`${exp}type ${td.tsName} = ${resolveTypeNameTS(td.semType.base, baseCtx)};`],
      });
      const ownerArea = baseCtx.program.areas.get(td.areaName) ?? baseCtx.area;
      const whereIr = lowerExpr(
        td.aliasWhere,
        { area: ownerArea, program: baseCtx.program, vars: new Map(), selfType: td.semType.base },
        { kind: 'bool' },
      );
      const pred = compileIrExpr(whereIr, cloneCompileCtx(baseCtx, { vars: new Map([['self', 'v_self']]), selfType: td.semType.base }));
      items.push({
        exported: td.exported,
        name: `wf_${td.tsName}`,
        lines: [`${exp}function wf_${td.tsName}(v_self: ${td.tsName}): boolean { return ${pred}; }`],
      });
    } else if (td.isAlias) {
      items.push({
        exported: td.exported,
        name: td.tsName,
        lines: [`${exp}type ${td.tsName} = ${resolveTypeNameTS(td.semType, baseCtx)};`],
      });
    } else if (u.kind === 'enum') {
      const unionLit = u.members.map(m => JSON.stringify(m)).join(' | ');
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} = ${unionLit};`] });
      items.push({
        exported: td.exported,
        name: `MEMBERS_${td.tsName}`,
        lines: [`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map(m => JSON.stringify(m)).join(', ')}];`],
      });
      const ords = u.members.map((m, i) => `${m}: ${i}`).join(', ');
      items.push({
        exported: td.exported,
        name: `ORDINAL_${td.tsName}`,
        lines: [`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}, number>> = { ${ords} };`],
      });
      items.push({
        exported: td.exported,
        name: `is_${td.tsName}`,
        lines: [
          `${exp}function is_${td.tsName}(v: unknown): v is ${td.tsName} { return (MEMBERS_${td.tsName} as readonly unknown[]).includes(v); }`,
        ],
      });
    } else if (u.kind === 'subset') {
      const unionLit = u.members.map(m => JSON.stringify(m)).join(' | ');
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} = ${unionLit};`] });
      items.push({
        exported: td.exported,
        name: `MEMBERS_${td.tsName}`,
        lines: [`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map(m => JSON.stringify(m)).join(', ')}];`],
      });
      items.push({
        exported: td.exported,
        name: `is_${td.tsName}`,
        lines: [
          `${exp}function is_${td.tsName}(v: unknown): v is ${td.tsName} { return (MEMBERS_${td.tsName} as readonly unknown[]).includes(v); }`,
        ],
      });
    } else if (u.kind === 'lattice') {
      const unionLit = u.members.map(m => JSON.stringify(m)).join(' | ');
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} = ${unionLit};`] });
      items.push({
        exported: td.exported,
        name: `MEMBERS_${td.tsName}`,
        lines: [`${exp}const MEMBERS_${td.tsName}: readonly ${td.tsName}[] = [${u.members.map(m => JSON.stringify(m)).join(', ')}];`],
      });
      const ords = u.members.map((m, i) => `${m}: ${i}`).join(', ');
      items.push({
        exported: td.exported,
        name: `ORDINAL_${td.tsName}`,
        lines: [`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}, number>> = { ${ords} };`],
      });
      const botIdx = u.bottomOrdinal ?? 0;
      const topIdx = u.topOrdinal ?? u.members.length - 1;
      items.push({
        exported: td.exported,
        name: `BOTTOM_${td.tsName}`,
        lines: [`${exp}const BOTTOM_${td.tsName}: ${td.tsName} = MEMBERS_${td.tsName}[${botIdx}]!;`],
      });
      items.push({
        exported: td.exported,
        name: `TOP_${td.tsName}`,
        lines: [`${exp}const TOP_${td.tsName}: ${td.tsName} = MEMBERS_${td.tsName}[${topIdx}]!;`],
      });
      if (u.leqMatrix !== undefined) {
        items.push({
          exported: td.exported,
          name: `LATTICE_LEQ_${td.tsName}`,
          lines: [`${exp}const LATTICE_LEQ_${td.tsName}: readonly (readonly boolean[])[] = ${JSON.stringify(u.leqMatrix)};`],
        });
      }
      if (u.joinMatrix !== undefined) {
        items.push({
          exported: td.exported,
          name: `LATTICE_JOIN_${td.tsName}`,
          lines: [`${exp}const LATTICE_JOIN_${td.tsName}: readonly (readonly number[])[] = ${JSON.stringify(u.joinMatrix)};`],
        });
      }
      if (u.meetMatrix !== undefined) {
        items.push({
          exported: td.exported,
          name: `LATTICE_MEET_${td.tsName}`,
          lines: [`${exp}const LATTICE_MEET_${td.tsName}: readonly (readonly number[])[] = ${JSON.stringify(u.meetMatrix)};`],
        });
      }
    } else if (u.kind === 'opaque') {
      items.push({
        exported: td.exported,
        name: td.tsName,
        lines: [`${exp}type ${td.tsName} = string & { readonly __brand: ${JSON.stringify(td.origName)} };`],
      });
    } else if (u.kind === 'atom') {
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} = EntityHandle<'${u.name}'>;`] });
      const fieldLines = [...u.fields.entries()].map(([fn, ft]) => `  readonly ${fn}: ${resolveTypeNameTS(ft, baseCtx)};`);
      items.push({
        exported: td.exported,
        name: `${td.tsName}_Fields`,
        lines: [`${exp}interface ${td.tsName}_Fields {${fieldLines.length > 0 ? '\n' + fieldLines.join('\n') + '\n' : ''}}`],
      });
    } else if (u.kind === 'entity') {
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} = EntityHandle<'${u.name}'>;`] });
      const fieldLines: string[] = [];
      for (const [fn, fi] of u.fields) {
        if (baseCtx.stripGhost && fi.isGhost) continue;
        fieldLines.push(`  readonly ${fn}: ${resolveTypeNameTS(fi.type, baseCtx)};`);
      }
      items.push({
        exported: td.exported,
        name: `${td.tsName}_Fields`,
        lines: [`${exp}interface ${td.tsName}_Fields {${fieldLines.length > 0 ? '\n' + fieldLines.join('\n') + '\n' : ''}}`],
      });
    } else if (u.kind === 'record') {
      const recLines = [`${exp}interface ${td.tsName} {`];
      for (const [fn, ft] of u.fields) recLines.push(`  readonly ${fn}: ${resolveTypeNameTS(ft, baseCtx)};`);
      recLines.push('}');
      items.push({ exported: td.exported, name: td.tsName, lines: recLines });
      if (u.where !== undefined) {
        const ownerArea = baseCtx.program.areas.get(td.areaName) ?? baseCtx.area;
        const whereIr = lowerExpr(
          u.where,
          { area: ownerArea, program: baseCtx.program, vars: new Map(), selfType: u },
          { kind: 'bool' },
        );
        const pred = compileIrExpr(whereIr, cloneCompileCtx(baseCtx, { vars: new Map([['self', 'v_self']]), selfType: u }));
        items.push({
          exported: td.exported,
          name: `wf_${td.tsName}`,
          lines: [`${exp}function wf_${td.tsName}(v_self: ${td.tsName}): boolean { return ${pred}; }`],
        });
      }
    } else if (u.kind === 'union') {
      const variants: string[] = [];
      const ords: string[] = [];
      let ord = 0;
      for (const [vn, argTs] of u.variants) {
        ords.push(`${vn}: ${ord++}`);
        if (argTs.length === 0) {
          variants.push(`  | { readonly kind: ${JSON.stringify(vn)} }`);
        } else {
          const tupleTs = argTs.map(at => resolveTypeNameTS(at, baseCtx)).join(', ');
          variants.push(`  | { readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${tupleTs}] }`);
        }
      }
      items.push({ exported: td.exported, name: td.tsName, lines: [`${exp}type ${td.tsName} =`, variants.join('\n') + ';'] });
      items.push({
        exported: td.exported,
        name: `ORDINAL_${td.tsName}`,
        lines: [`${exp}const ORDINAL_${td.tsName}: Readonly<Record<${td.tsName}['kind'], number>> = { ${ords.join(', ')} };`],
      });
    }
  }
  return items;
}

/** Emits TypeScript type declarations and refinement predicates for all types in scope. */
export function emitTypeDeclarations(lines: string[], orderedTypes: readonly OrderedTypeEntry[], baseCtx: CompileContext): void {
  for (const item of buildTypeDeclItems(orderedTypes, baseCtx)) {
    lines.push(...item.lines);
  }
  if (orderedTypes.length > 0) lines.push('');
}

/** Emits `AreaOracleState`, `ProjectedAreaState`, and `EvalCtx` interfaces. */
export function emitStateTypes(
  lines: string[],
  localAtoms: readonly LocalAtomInfo[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  lines.push('export interface AreaOracleState {');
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
  for (const sf of stateFields) lines.push(`    readonly ${sf.name}: ${resolveTypeNameTS(sf.type, baseCtx)};`);
  lines.push('  };');
  lines.push('  readonly bounds: {');
  for (const a of localAtoms) lines.push(`    readonly ${a.name}: number;`);
  for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
  lines.push('  };');
  lines.push('  readonly nextEntityIds: {');
  for (const e of localEntities) lines.push(`    readonly ${e.name}: number;`);
  lines.push('  };');
  if (baseCtx.area.transitiveReadsAreas.size > 0) {
    lines.push('  readonly imported: ImportedStates;');
  }
  lines.push('}');
  lines.push('');
  lines.push("export type ProjectedAreaState = Pick<AreaOracleState, 'entities' | 'state'>;");
  lines.push('');
  lines.push('interface EvalCtx {');
  lines.push('  readonly state: AreaOracleState;');
  lines.push('  readonly mem?: ReadonlyArray<boolean>;');
  lines.push('  readonly tentative?: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>;');
  lines.push('}');
  lines.push('');
}

/** Emits internal state helpers (`readEntityField`, `entityPoolEqual`, `statesEqual`, `checkRefinement`) when referenced. */
export function emitStateHelpers(lines: string[], localEntities: readonly LocalEntityInfo[], usedIdents?: ReadonlySet<string>): void {
  const need = (name: string): boolean => usedIdents === undefined || usedIdents.has(name);
  const needStatesEqual = need('statesEqual');
  const needPoolEqual = need('entityPoolEqual') || (needStatesEqual && localEntities.length > 0);
  if (need('readEntityField')) {
    lines.push(
      "function readEntityField<K extends keyof AreaOracleState['entities']>(\n  ctx: EvalCtx,\n  kind: K,\n  handle: EntityHandle<K & string>,\n): AreaOracleState['entities'][K] extends ReadonlyMap<EntityHandle<K & string>, infer F> ? F : never {",
    );
    lines.push('  const tent = ctx.tentative?.[kind as string]?.get(handle);');
    lines.push('  if (tent !== undefined) return tent as never;');
    lines.push('  const liveMap = ctx.state.entities[kind] as ReadonlyMap<EntityHandle, unknown>;');
    lines.push('  const row = liveMap.get(handle);');
    lines.push('  if (row === undefined) {');
    lines.push('    throw new SpecDanglingReferenceError(`Entity ${String(handle)} is not live`);');
    lines.push('  }');
    lines.push('  return row as never;');
    lines.push('}');
    lines.push('');
  }
  if (needPoolEqual) {
    lines.push('function entityPoolEqual<K extends EntityHandle, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {');
    lines.push('  if (a.size !== b.size) return false;');
    lines.push('  for (const [k, v] of a) {');
    lines.push('    const bv = b.get(k);');
    lines.push('    if (bv === undefined || !canonEq(v, bv)) return false;');
    lines.push('  }');
    lines.push('  return true;');
    lines.push('}');
    lines.push('');
  }
  if (needStatesEqual) {
    lines.push('function statesEqual(a: AreaOracleState, b: AreaOracleState): boolean {');
    lines.push('  if (!canonEq(a.state, b.state)) return false;');
    for (const e of localEntities) {
      lines.push(`  if (!entityPoolEqual(a.entities.${e.name}, b.entities.${e.name})) return false;`);
    }
    lines.push('  return true;');
    lines.push('}');
    lines.push('');
  }
  if (need('checkRefinement')) {
    lines.push('function checkRefinement(okCond: boolean, message: string): void {');
    lines.push('  if (!okCond) throw new SpecRefinementError(message);');
    lines.push('}');
    lines.push('');
  }
}

/** Emits `createInitialState` (and `$checkAssumes` / `$solveInitialAtomWorld` when `assumes` exist) for `area`. */
export function emitCreateInitialState(
  lines: string[],
  localAtoms: readonly LocalAtomInfo[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
  assumes: readonly IrAssumeEntry[] = [],
): void {
  const hasReads = baseCtx.area.transitiveReadsAreas.size > 0;
  emitAssumesHelpers(lines, localAtoms, assumes, baseCtx);
  lines.push(
    hasReads
      ? 'export function createInitialState(bounds?: Partial<Record<string, number>>, imported?: Partial<ImportedStates>): AreaOracleState {'
      : 'export function createInitialState(bounds?: Partial<Record<string, number>>): AreaOracleState {',
  );
  if (localAtoms.length === 0 && localEntities.length === 0 && !hasReads) lines.push('  void bounds;');
  // Pass 1: Declare and populate handle arrays for all local atoms first (supports atom-in-atom defaults).
  for (const a of localAtoms) {
    lines.push(`  const bound_${a.name} = Math.max(1, bounds?.[${JSON.stringify(a.name)}] ?? ${a.bound});`);
    lines.push(`  const atoms_${a.name}: ${a.tsName}[] = [];`);
    lines.push(`  for (let i = 1; i <= bound_${a.name}; i++) {`);
    lines.push(`    atoms_${a.name}.push(\`${a.name}#\${i}\` as ${a.tsName});`);
    lines.push('  }');
  }
  // Pass 2: Initialize atom field maps after all atom handle arrays are declared.
  for (const a of localAtoms) {
    lines.push(`  const atomFields_${a.name} = new Map<${a.tsName}, ${a.tsName}_Fields>();`);
    lines.push(`  for (let i = 1; i <= bound_${a.name}; i++) {`);
    lines.push(`    const h = atoms_${a.name}[i - 1]!;`);
    if (a.sem.fields.size === 0) {
      lines.push(`    atomFields_${a.name}.set(h, {});`);
    } else {
      const fDefaults = [...a.sem.fields.entries()].map(([fn, ft]) => `${fn}: ${compileAtomDefaultField(ft, baseCtx, 'i')}`).join(', ');
      lines.push(`    atomFields_${a.name}.set(h, { ${fDefaults} });`);
    }
    lines.push('  }');
  }
  for (const e of localEntities) {
    lines.push(`  const bound_${e.name} = Math.max(1, bounds?.[${JSON.stringify(e.name)}] ?? ${e.bound});`);
  }
  lines.push('  const stateInit = {');
  for (const sf of stateFields) {
    lines.push(`    ${sf.name}: ${compileIrExpr(sf.init, baseCtx)},`);
  }
  lines.push('  };');
  for (const sf of stateFields) {
    if (!sf.needsRefinement) continue;
    const rf = compileRuntimeRefinementCheck(`stateInit.${sf.name}`, sf.type, `state.${sf.name}`, baseCtx);
    if (rf !== null) lines.push(`  ${rf}`);
  }
  const retKeyword = assumes.length > 0 ? '  const _initState: AreaOracleState = {' : '  return {';
  if (hasReads) {
    lines.push('  const _baseImported = $createImportedStates(bounds);');
    lines.push('  const _imported: ImportedStates = imported !== undefined ? { ..._baseImported, ...imported } : _baseImported;');
  }
  lines.push(retKeyword);
  lines.push(`    atoms: { ${localAtoms.map(a => `${a.name}: atoms_${a.name}`).join(', ')} },`);
  lines.push(`    atomFields: { ${localAtoms.map(a => `${a.name}: atomFields_${a.name}`).join(', ')} },`);
  lines.push(`    entities: { ${localEntities.map(e => `${e.name}: new Map()`).join(', ')} },`);
  lines.push('    state: stateInit,');
  lines.push(
    `    bounds: { ${[...localAtoms.map(a => `${a.name}: bound_${a.name}`), ...localEntities.map(e => `${e.name}: bound_${e.name}`)].join(', ')} },`,
  );
  lines.push(`    nextEntityIds: { ${localEntities.map(e => `${e.name}: 1`).join(', ')} },`);
  if (hasReads) lines.push('    imported: _imported,');
  lines.push('  };');
  if (assumes.length > 0) {
    lines.push('  return $solveInitialAtomWorld(_initState);');
  }
  lines.push('}');
  lines.push('');
}

/** Emits `AreaOracleState`, `ProjectedAreaState`, `EvalCtx`, state equality, and `createInitialState`. */
export function emitStateAndInit(
  lines: string[],
  localAtoms: readonly LocalAtomInfo[],
  localEntities: readonly LocalEntityInfo[],
  stateFields: readonly IrStateField[],
  baseCtx: CompileContext,
): void {
  emitStateTypes(lines, localAtoms, localEntities, stateFields, baseCtx);
  emitStateHelpers(lines, localEntities);
  emitCreateInitialState(lines, localAtoms, localEntities, stateFields, baseCtx);
}

export function compileAtomDefaultField(t: SemType, ctx: CompileContext, indexExpr: string, atomPrefix = 'atoms_'): string {
  if (t.kind === 'refined') {
    if (t.base === 'int') {
      const span = Math.min(16, Math.max(1, t.max - t.min + 1));
      return `(BigInt(${t.min}) + BigInt(((${indexExpr}) - 1) % ${span}))`;
    }
    const pool = resolveStringSamplePool(t);
    if (pool !== undefined && pool.length > 0) return JSON.stringify(pool[0]!);
    const len = Math.max(0, t.min);
    const ch = t.alphabet === 'digits' || t.alphabet === 'hex' ? '0' : 'a';
    return JSON.stringify(ch.repeat(len));
  }
  if (t.kind === 'refined_alias') {
    const bk = unwrapType(t.base).kind;
    if (bk === 'int' || bk === 'timestamp' || bk === 'duration') {
      const { min, max } = extractLinearIntBounds(t.where, ctx.area, ctx.program);
      if (min <= max) {
        const range = max - min + 1n;
        const span = Number(range > 16n ? 16n : range);
        return `(${min}n + BigInt(((${indexExpr}) - 1) % ${span}))`;
      }
    }
    return compileAtomDefaultField(t.base, ctx, indexExpr);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return `((((${indexExpr}) - 1) % 2) === 1)`;
    case 'int':
    case 'timestamp':
    case 'duration':
      return '0n';
    case 'decimal':
      return ctx.decimalRuntime === 'metior' ? `decimalFromInt(0n, ${u.scale})` : `makeCanonDecimal(0n, ${u.scale})`;
    case 'interval': {
      const elDef = compileAtomDefaultField(u.elem, ctx, indexExpr, atomPrefix);
      return `{ start: ${elDef}, end: ${elDef} }`;
    }
    case 'string':
      return JSON.stringify('');
    case 'opaque': {
      const tsName = resolveTypeNameTS(u, ctx);
      return `(${JSON.stringify(`${u.name}#1`)} as ${tsName})`;
    }
    case 'tuple':
      return `[${u.elems.map(e => compileAtomDefaultField(e, ctx, indexExpr)).join(', ')}] as const`;
    case 'enum':
    case 'lattice':
    case 'subset': {
      const tsName = ctx.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
      return `MEMBERS_${tsName}[((${indexExpr}) - 1) % MEMBERS_${tsName}.length]!`;
    }
    case 'atom':
      return `${atomPrefix}${u.name}[(((${indexExpr}) - 1) % ${atomPrefix}${u.name}.length)]!`;
    case 'option':
      return needsBoxedOption(u.elem) ? 'canonNone()' : 'null';
    case 'list':
    case 'set':
    case 'map':
      return '[]';
    case 'record':
      return `{ ${[...u.fields.entries()].map(([k, ft]) => `${k}: ${compileAtomDefaultField(ft, ctx, indexExpr)}`).join(', ')} }`;
    case 'union': {
      const entries = [...u.variants.entries()];
      const leaf = entries.find(([, ats]) => ats.length === 0) ?? entries[0]!;
      if (leaf[1].length === 0) return `{ kind: ${JSON.stringify(leaf[0])} as const }`;
      return `{ kind: ${JSON.stringify(leaf[0])} as const, args: [${leaf[1].map(at => compileAtomDefaultField(at, ctx, indexExpr)).join(', ')}] as const }`;
    }
    default:
      return 'undefined as never';
  }
}
