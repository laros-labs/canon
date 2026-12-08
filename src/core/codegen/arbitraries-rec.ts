import { needsBoxedOption } from '../ir/canonical.ts';
import { unwrapType, type SemType } from '../types.ts';
import type { CompileContext } from './context.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

export function collectReferencedEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity': outEntities.add(`${t.area}::${t.name}`); return;
    case 'atom': outAtoms.add(`${t.area}::${t.name}`); return;
    case 'refined_alias': collectReferencedEntityOrAtomParams(t.base, outEntities, outAtoms, visited); return;
    case 'option':
    case 'list':
    case 'set':
      collectReferencedEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      return;
    case 'result':
      collectReferencedEntityOrAtomParams(t.ok, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.err, outEntities, outAtoms, visited);
      return;
    case 'map':
      collectReferencedEntityOrAtomParams(t.key, outEntities, outAtoms, visited);
      collectReferencedEntityOrAtomParams(t.value, outEntities, outAtoms, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectReferencedEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      return;
    case 'tuple':
      for (const el of t.elems) collectReferencedEntityOrAtomParams(el, outEntities, outAtoms, visited);
      return;
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) collectReferencedEntityOrAtomParams(at, outEntities, outAtoms, visited);
      }
      return;
    default: return;
  }
}

export function collectMandatoryEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity': outEntities.add(`${t.area}::${t.name}`); return;
    case 'atom': outAtoms.add(`${t.area}::${t.name}`); return;
    case 'refined_alias': collectMandatoryEntityOrAtomParams(t.base, outEntities, outAtoms, visited); return;
    case 'option':
    case 'set':
    case 'map':
      return;
    case 'list':
      if ((t.lenBounds?.min ?? 0) > 0) collectMandatoryEntityOrAtomParams(t.elem, outEntities, outAtoms, visited);
      return;
    case 'record':
      for (const ft of t.fields.values()) collectMandatoryEntityOrAtomParams(ft, outEntities, outAtoms, visited);
      return;
    case 'tuple':
      for (const el of t.elems) collectMandatoryEntityOrAtomParams(el, outEntities, outAtoms, visited);
      return;
    case 'result': {
      const okEnt = new Set<string>(), okAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.ok, okEnt, okAtom, new Set(visited));
      const errEnt = new Set<string>(), errAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.err, errEnt, errAtom, new Set(visited));
      for (const e of okEnt) if (errEnt.has(e)) outEntities.add(e);
      for (const a of okAtom) if (errAtom.has(a)) outAtoms.add(a);
      return;
    }
    case 'union': {
      let first = true;
      let interEnt = new Set<string>();
      let interAtom = new Set<string>();
      for (const args of t.variants.values()) {
        const vEnt = new Set<string>(), vAtom = new Set<string>();
        for (const at of args) collectMandatoryEntityOrAtomParams(at, vEnt, vAtom, new Set(visited));
        if (first) {
          interEnt = vEnt;
          interAtom = vAtom;
          first = false;
        } else {
          interEnt = new Set([...interEnt].filter((e) => vEnt.has(e)));
          interAtom = new Set([...interAtom].filter((a) => vAtom.has(a)));
        }
      }
      for (const e of interEnt) outEntities.add(e);
      for (const a of interAtom) outAtoms.add(a);
      return;
    }
    default: return;
  }
}

export function entityAtomGuards(
  t: SemType,
  stateVar: string,
  mandatoryOnly = false,
  localAreaName?: string,
): string[] {
  const reqEntities = new Set<string>();
  const reqAtoms = new Set<string>();
  if (mandatoryOnly) collectMandatoryEntityOrAtomParams(t, reqEntities, reqAtoms);
  else collectReferencedEntityOrAtomParams(t, reqEntities, reqAtoms);
  const guards: string[] = [];
  for (const key of reqEntities) {
    const [aName, eName] = key.split('::') as [string, string];
    const px = localAreaName !== undefined && aName !== localAreaName ? `imported.${aName}.` : '';
    guards.push(`${stateVar}.${px}entities.${eName}.size > 0`);
  }
  for (const key of reqAtoms) {
    const [aName, atName] = key.split('::') as [string, string];
    const px = localAreaName !== undefined && aName !== localAreaName ? `imported.${aName}.` : '';
    guards.push(`${stateVar}.${px}atoms.${atName}.length > 0`);
  }
  return guards;
}

function ctxAreaFallback(targetKey: string): string {
  const idx = targetKey.indexOf('::');
  return idx >= 0 ? targetKey.slice(0, idx) : '';
}

function typeReferencesKey(
  t: SemType,
  targetKey: string,
  visited: Set<SemType> = new Set(),
): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'union': {
      if (typeKey(u.area, u.name) === targetKey) return true;
      for (const args of u.variants.values()) {
        for (const at of args) {
          if (typeReferencesKey(at, targetKey, visited)) return true;
        }
      }
      return false;
    }
    case 'option':
    case 'list':
    case 'set':
      return typeReferencesKey(u.elem, targetKey, visited);
    case 'result':
      return typeReferencesKey(u.ok, targetKey, visited) || typeReferencesKey(u.err, targetKey, visited);
    case 'map':
      return typeReferencesKey(u.key, targetKey, visited) || typeReferencesKey(u.value, targetKey, visited);
    case 'tuple':
      return u.elems.some((e) => typeReferencesKey(e, targetKey, visited));
    case 'record':
      if (u.name !== undefined && typeKey(u.area ?? ctxAreaFallback(targetKey), u.name) === targetKey) return true;
      for (const ft of u.fields.values()) {
        if (typeReferencesKey(ft, targetKey, visited)) return true;
      }
      return false;
    default:
      return false;
  }
}

export type CompileArbFn = (
  t: SemType,
  ctx: CompileContext,
  stateVar: string,
  recBindings?: ReadonlyMap<string, string>,
) => string;

/** Compiles a depth-bounded fast-check arbitrary for a `rec type ... depth N` union. */
export function compileRecUnionArbitrary(
  t: Extract<SemType, { kind: 'union' }>,
  ctx: CompileContext,
  stateVar: string,
  entityAtomGuards: (sub: SemType, sVar: string, mandatoryOnly: boolean) => string[],
  compileArb: CompileArbFn,
): string {
  const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
  const selfKey = typeKey(t.area, t.name);
  const maxDepth = Math.max(0, t.maxDepth ?? 4);
  const recMap = new Map<string, string>([[selfKey, '_rec(d - 1)']]);
  const leafFallbackMap = new Map<string, string>([[selfKey, `fc.constant(null as never)`]]);

  const mkBranch = (vn: string, argTs: readonly SemType[], bindings: ReadonlyMap<string, string>) => {
    const expr =
      argTs.length === 0
        ? `fc.constant({ kind: ${JSON.stringify(vn)} as const } as ${tsName})`
        : `fc.tuple(${argTs.map((at) => compileArb(at, ctx, stateVar, bindings)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vn)} as const, args } as ${tsName}))`;
    const guards = [...new Set(argTs.flatMap((at) => entityAtomGuards(at, stateVar, true)))];
    return { expr, guards, isBase: !argTs.some((at) => typeReferencesKey(at, selfKey)) };
  };

  const allBranches = [...t.variants.entries()].map(([vn, argTs]) => mkBranch(vn, argTs, recMap));
  const baseBranches = allBranches.filter((b) => b.isBase);
  const leafList =
    baseBranches.length > 0
      ? baseBranches
      : [...t.variants.entries()].map(([vn, argTs]) => mkBranch(vn, argTs, leafFallbackMap));

  const pickExpr = (list: readonly { readonly expr: string; readonly guards: readonly string[] }[]): string => {
    if (list.some((b) => b.guards.length > 0)) {
      const pushLines = list
        .map((b) => (b.guards.length > 0 ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});` : `_bs.push(${b.expr});`))
        .join(' ');
      return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${list.map((b) => b.expr).join(', ')}); })()`;
    }
    return list.length === 1 ? list[0]!.expr : `fc.oneof(${list.map((b) => b.expr).join(', ')})`;
  };

  return `((() => { const _rec = (d: number): fc.Arbitrary<${tsName}> => { if (d <= 0) return ${pickExpr(leafList)}; return ${pickExpr(allBranches)}; }; return _rec(${maxDepth}); })())`;
}

function compileLeafRecField(
  t: SemType,
  selfKey: string,
  ctx: CompileContext,
  stateVar: string,
  compileArb: CompileArbFn,
): string {
  if (!typeReferencesKey(t, selfKey)) return compileArb(t, ctx, stateVar);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'option': {
      const fallback = needsBoxedOption(u.elem)
        ? `canonNone<${resolveTypeNameTS(u.elem, ctx)}>()`
        : `(null as ${resolveTypeNameTS(t, ctx)})`;
      return `fc.constant(${fallback})`;
    }
    case 'list':
      if ((u.lenBounds?.min ?? 0) === 0) {
        return `fc.constant([] as readonly (${resolveTypeNameTS(u.elem, ctx)})[])`;
      }
      return `fc.array(${compileLeafRecField(u.elem, selfKey, ctx, stateVar, compileArb)}, { minLength: ${u.lenBounds!.min}, maxLength: ${Math.max(u.lenBounds!.min, u.lenBounds!.max)} })`;
    case 'set':
    case 'map':
      return `fc.constant([] as ${resolveTypeNameTS(t, ctx)})`;
    case 'result': {
      const okTs = resolveTypeNameTS(u.ok, ctx);
      const errTs = resolveTypeNameTS(u.err, ctx);
      if (!typeReferencesKey(u.ok, selfKey)) {
        return `${compileArb(u.ok, ctx, stateVar)}.map((v) => ok<${okTs}, ${errTs}>(v))`;
      }
      return `${compileLeafRecField(u.err, selfKey, ctx, stateVar, compileArb)}.map((e) => err<${errTs}, ${okTs}>(e))`;
    }
    case 'tuple':
      return `fc.tuple(${u.elems.map((e) => compileLeafRecField(e, selfKey, ctx, stateVar, compileArb)).join(', ')})`;
    case 'record': {
      const entries = [...u.fields.entries()]
        .map(([fn, ft]) => `${fn}: ${compileLeafRecField(ft, selfKey, ctx, stateVar, compileArb)}`)
        .join(', ');
      return `fc.record({ ${entries} })`;
    }
    default:
      return `fc.constant(null as never)`;
  }
}

/** Compiles a depth-bounded fast-check arbitrary for a `rec record ... depth N` type. */
export function compileRecRecordArbitrary(
  t: Extract<SemType, { kind: 'record' }>,
  ctx: CompileContext,
  stateVar: string,
  compileArb: CompileArbFn,
): string {
  const selfKey = typeKey(t.area ?? ctx.area.areaName, t.name ?? '');
  const tsName = resolveTypeNameTS(t, ctx);
  const maxDepth = Math.max(0, t.maxDepth ?? 4);
  const recMap = new Map<string, string>([[selfKey, '_rec(d - 1)']]);
  const recEntries = [...t.fields.entries()]
    .map(([fn, ft]) => `${fn}: ${compileArb(ft, ctx, stateVar, recMap)}`)
    .join(', ');
  const leafEntries = [...t.fields.entries()]
    .map(([fn, ft]) => `${fn}: ${compileLeafRecField(ft, selfKey, ctx, stateVar, compileArb)}`)
    .join(', ');
  return `((() => { const _rec = (d: number): fc.Arbitrary<${tsName}> => { if (d <= 0) return fc.record({ ${leafEntries} }); return fc.record({ ${recEntries} }); }; return _rec(${maxDepth}); })())`;
}
