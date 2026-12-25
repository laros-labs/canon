import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { forEachSemType, unwrapType, type SemType } from '../../../core/types.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

export function collectReferencedEntityOrAtomParams(t: SemType, outEntities: Set<string>, outAtoms: Set<string>): void {
  forEachSemType(t, n => {
    if (n.kind === 'entity') outEntities.add(`${n.area}::${n.name}`);
    else if (n.kind === 'atom') outAtoms.add(`${n.area}::${n.name}`);
  });
}

export function collectMandatoryEntityOrAtomParams(
  t: SemType,
  outEntities: Set<string>,
  outAtoms: Set<string>,
  visited = new Set<SemType>(),
  visitedKeys = new Set<string>(),
): void {
  if (visited.has(t)) return;
  visited.add(t);
  switch (t.kind) {
    case 'entity':
      outEntities.add(`${t.area}::${t.name}`);
      return;
    case 'atom':
      outAtoms.add(`${t.area}::${t.name}`);
      return;
    case 'refined_alias':
      collectMandatoryEntityOrAtomParams(t.base, outEntities, outAtoms, visited, visitedKeys);
      return;
    case 'option':
    case 'set':
    case 'map':
      return;
    case 'list':
      if ((t.lenBounds?.min ?? 0) > 0) collectMandatoryEntityOrAtomParams(t.elem, outEntities, outAtoms, visited, visitedKeys);
      return;
    case 'record': {
      const rKey = t.name !== undefined ? typeKey(t.area ?? '', t.name) : undefined;
      if (rKey !== undefined) {
        if (visitedKeys.has(rKey)) return;
        visitedKeys.add(rKey);
      }
      for (const ft of t.fields.values()) collectMandatoryEntityOrAtomParams(ft, outEntities, outAtoms, visited, visitedKeys);
      return;
    }
    case 'tuple':
      for (const el of t.elems) collectMandatoryEntityOrAtomParams(el, outEntities, outAtoms, visited, visitedKeys);
      return;
    case 'result': {
      const okEnt = new Set<string>(),
        okAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.ok, okEnt, okAtom, new Set(visited), new Set(visitedKeys));
      const errEnt = new Set<string>(),
        errAtom = new Set<string>();
      collectMandatoryEntityOrAtomParams(t.err, errEnt, errAtom, new Set(visited), new Set(visitedKeys));
      for (const e of okEnt) if (errEnt.has(e)) outEntities.add(e);
      for (const a of okAtom) if (errAtom.has(a)) outAtoms.add(a);
      return;
    }
    case 'union': {
      const uKey = typeKey(t.area, t.name);
      if (visitedKeys.has(uKey)) return;
      visitedKeys.add(uKey);
      let first = true;
      let interEnt = new Set<string>();
      let interAtom = new Set<string>();
      for (const args of t.variants.values()) {
        const vEnt = new Set<string>(),
          vAtom = new Set<string>();
        for (const at of args) collectMandatoryEntityOrAtomParams(at, vEnt, vAtom, new Set(visited), new Set(visitedKeys));
        if (first) {
          interEnt = vEnt;
          interAtom = vAtom;
          first = false;
        } else {
          interEnt = new Set([...interEnt].filter(e => vEnt.has(e)));
          interAtom = new Set([...interAtom].filter(a => vAtom.has(a)));
        }
      }
      for (const e of interEnt) outEntities.add(e);
      for (const a of interAtom) outAtoms.add(a);
      return;
    }
    default:
      return;
  }
}

export function entityAtomGuards(t: SemType, stateVar: string, mandatoryOnly = false, localAreaName?: string): string[] {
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

export interface RecArbEntry {
  readonly key: string;
  readonly fnName: string;
  readonly tsName: string;
  readonly maxDepth: number;
  decl?: string;
}

export interface RecArbScope {
  readonly entries: Map<string, RecArbEntry>;
  readonly order: RecArbEntry[];
}

function recordMatchesAnyKey(u: Extract<SemType, { kind: 'record' }>, targetKeys: ReadonlySet<string>): boolean {
  if (u.name === undefined) return false;
  if (u.area !== undefined) return targetKeys.has(typeKey(u.area, u.name));
  for (const tk of targetKeys) {
    if (typeKey(ctxAreaFallback(tk), u.name) === tk) return true;
  }
  return false;
}

function typeReferencesAnyKey(
  t: SemType,
  targetKeys: ReadonlySet<string>,
  visited = new Set<SemType>(),
  visitedKeys = new Set<string>(),
): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'union': {
      const uKey = typeKey(u.area, u.name);
      if (targetKeys.has(uKey)) return true;
      if (visitedKeys.has(uKey)) return false;
      visitedKeys.add(uKey);
      for (const args of u.variants.values()) {
        for (const at of args) {
          if (typeReferencesAnyKey(at, targetKeys, visited, visitedKeys)) return true;
        }
      }
      return false;
    }
    case 'option':
    case 'list':
    case 'set':
      return typeReferencesAnyKey(u.elem, targetKeys, visited, visitedKeys);
    case 'result':
      return typeReferencesAnyKey(u.ok, targetKeys, visited, visitedKeys) || typeReferencesAnyKey(u.err, targetKeys, visited, visitedKeys);
    case 'map':
      return (
        typeReferencesAnyKey(u.key, targetKeys, visited, visitedKeys) || typeReferencesAnyKey(u.value, targetKeys, visited, visitedKeys)
      );
    case 'tuple':
      return u.elems.some(e => typeReferencesAnyKey(e, targetKeys, visited, visitedKeys));
    case 'record': {
      if (recordMatchesAnyKey(u, targetKeys)) return true;
      if (u.name !== undefined) {
        const rKey = typeKey(u.area ?? '', u.name);
        if (visitedKeys.has(rKey)) return false;
        visitedKeys.add(rKey);
      }
      for (const ft of u.fields.values()) {
        if (typeReferencesAnyKey(ft, targetKeys, visited, visitedKeys)) return true;
      }
      return false;
    }
    default:
      return false;
  }
}

export type CompileArbFn = (t: SemType, ctx: CompileContext, stateVar: string, recScope?: RecArbScope) => string;

function pickUnionBranchExpr(tsName: string, list: readonly { readonly expr: string; readonly guards: readonly string[] }[]): string {
  if (list.some(b => b.guards.length > 0)) {
    const pushLines = list
      .map(b => (b.guards.length > 0 ? `if (${b.guards.join(' && ')}) _bs.push(${b.expr});` : `_bs.push(${b.expr});`))
      .join(' ');
    return `(() => { const _bs: fc.Arbitrary<${tsName}>[] = []; ${pushLines} return _bs.length > 0 ? fc.oneof(..._bs) : fc.oneof(${list.map(b => b.expr).join(', ')}); })()`;
  }
  return list.length === 1 ? list[0]!.expr : `fc.oneof(${list.map(b => b.expr).join(', ')})`;
}

/** Compiles a depth-bounded fast-check arbitrary for a `rec type ... depth N` union (supporting mutual recursion). */
export function compileRecUnionArbitrary(
  t: Extract<SemType, { kind: 'union' }>,
  ctx: CompileContext,
  stateVar: string,
  guardsFn: (sub: SemType, sVar: string, mandatoryOnly: boolean) => string[],
  compileArb: CompileArbFn,
  recScope?: RecArbScope,
): string {
  const selfKey = typeKey(t.area, t.name);
  const existing = recScope?.entries.get(selfKey);
  if (existing !== undefined) {
    return `${existing.fnName}(Math.min(d - 1, ${existing.maxDepth}))`;
  }
  const tsName = ctx.tsNameByKey.get(selfKey) ?? sanitizeIdent(t.name);
  const maxDepth = Math.max(0, t.maxDepth ?? 4);
  const isRoot = recScope === undefined;
  const scope: RecArbScope = recScope ?? { entries: new Map(), order: [] };
  const fnName = `_rec_${scope.entries.size}_${sanitizeIdent(t.name)}`;
  const entry: RecArbEntry = { key: selfKey, fnName, tsName, maxDepth };
  scope.entries.set(selfKey, entry);
  scope.order.push(entry);

  const allBranches = [...t.variants.entries()].map(([vn, argTs]) => {
    const expr =
      argTs.length === 0
        ? `fc.constant({ kind: ${JSON.stringify(vn)} as const } as ${tsName})`
        : `fc.tuple(${argTs.map(at => compileArb(at, ctx, stateVar, scope)).join(', ')}).map((args) => ({ kind: ${JSON.stringify(vn)} as const, args } as ${tsName}))`;
    const guards = [...new Set(argTs.flatMap(at => guardsFn(at, stateVar, true)))];
    return { vn, argTs, expr, guards };
  });

  const stopKeys = new Set<string>([...scope.entries.keys(), selfKey]);
  const baseBranches = allBranches.filter(b => !b.argTs.some(at => typeReferencesAnyKey(at, stopKeys)));
  let leafList: { readonly expr: string; readonly guards: readonly string[] }[] = baseBranches;
  if (leafList.length === 0) {
    const builtLeaves: { readonly expr: string; readonly guards: readonly string[] }[] = [];
    for (const [vn, argTs] of t.variants) {
      if (argTs.length === 0) {
        builtLeaves.push({ expr: `fc.constant({ kind: ${JSON.stringify(vn)} as const } as ${tsName})`, guards: [] });
        continue;
      }
      const leafArgs = argTs.map(at => compileLeafRecField(at, stopKeys, ctx, stateVar, compileArb, scope, new Set([selfKey])));
      if (leafArgs.every((x): x is string => x !== null)) {
        const guards = [...new Set(argTs.flatMap(at => guardsFn(at, stateVar, true)))];
        builtLeaves.push({
          expr: `fc.tuple(${leafArgs.join(', ')}).map((args) => ({ kind: ${JSON.stringify(vn)} as const, args } as ${tsName}))`,
          guards,
        });
      }
    }
    leafList = builtLeaves.length > 0 ? builtLeaves : [{ expr: `fc.constant(null as never)`, guards: [] }];
  }

  entry.decl = `const ${fnName} = (d: number): fc.Arbitrary<${tsName}> => { if (d <= 0) return ${pickUnionBranchExpr(tsName, leafList)}; return ${pickUnionBranchExpr(tsName, allBranches)}; };`;
  if (!isRoot) return `${fnName}(Math.min(d - 1, ${maxDepth}))`;
  return `((() => { ${scope.order.map(e => e.decl!).join(' ')} return ${fnName}(${maxDepth}); })())`;
}

function compileLeafRecField(
  t: SemType,
  stopKeys: ReadonlySet<string>,
  ctx: CompileContext,
  stateVar: string,
  compileArb: CompileArbFn,
  recScope: RecArbScope,
  visitedLeafKeys: ReadonlySet<string>,
  insideRefined = false,
): string | null {
  if (!typeReferencesAnyKey(t, stopKeys)) return compileArb(t, ctx, stateVar, recScope);
  if (t.kind === 'refined_alias') {
    const tsName = ctx.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    const inner = compileLeafRecField(t.base, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, true);
    return inner === null ? null : `$canonFilter(${inner}, wf_${tsName})`;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'option': {
      const fallback = needsBoxedOption(u.elem)
        ? `canonNone<${resolveTypeNameTS(u.elem, ctx)}>()`
        : `(null as ${resolveTypeNameTS(t, ctx)})`;
      return `fc.constant(${fallback})`;
    }
    case 'list': {
      const min = u.lenBounds?.min ?? 0;
      if (min === 0 && !insideRefined) {
        return `fc.constant([] as readonly (${resolveTypeNameTS(u.elem, ctx)})[])`;
      }
      const el = compileLeafRecField(u.elem, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      if (el === null) return min === 0 ? `fc.constant([] as readonly (${resolveTypeNameTS(u.elem, ctx)})[])` : null;
      const max = Math.max(min, Math.min(2, u.lenBounds?.max ?? 2));
      return `fc.array(${el}, { minLength: ${min}, maxLength: ${max} })`;
    }
    case 'set': {
      if (!insideRefined) return `fc.constant([] as ${resolveTypeNameTS(t, ctx)})`;
      const el = compileLeafRecField(u.elem, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      if (el === null) return `fc.constant([] as ${resolveTypeNameTS(t, ctx)})`;
      const cmp = compareFnExprForType(u.elem, ctx);
      return `fc.uniqueArray(${el}, { maxLength: 2, comparator: canonEq }).map((xs) => canonSort(xs, ${cmp}))`;
    }
    case 'map': {
      if (!insideRefined) return `fc.constant([] as ${resolveTypeNameTS(t, ctx)})`;
      const kl = compileLeafRecField(u.key, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      const vl = compileLeafRecField(u.value, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      if (kl === null || vl === null) return `fc.constant([] as ${resolveTypeNameTS(t, ctx)})`;
      const cmp = compareFnExprForType(u.key, ctx);
      return `fc.uniqueArray(fc.tuple(${kl}, ${vl}), { maxLength: 2, selector: ([k]) => k, comparator: canonEq }).map((xs) => canonSortEntries(xs, ${cmp}))`;
    }
    case 'result': {
      const okTs = resolveTypeNameTS(u.ok, ctx);
      const errTs = resolveTypeNameTS(u.err, ctx);
      if (!typeReferencesAnyKey(u.ok, stopKeys)) {
        return `${compileArb(u.ok, ctx, stateVar, recScope)}.map((v) => ok<${okTs}, ${errTs}>(v))`;
      }
      const okLeaf = compileLeafRecField(u.ok, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      if (okLeaf !== null) return `${okLeaf}.map((v) => ok<${okTs}, ${errTs}>(v))`;
      const errLeaf = compileLeafRecField(u.err, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined);
      return errLeaf !== null ? `${errLeaf}.map((e) => err<${errTs}, ${okTs}>(e))` : null;
    }
    case 'tuple': {
      const els = u.elems.map(e => compileLeafRecField(e, stopKeys, ctx, stateVar, compileArb, recScope, visitedLeafKeys, insideRefined));
      return els.every((x): x is string => x !== null) ? `fc.tuple(${els.join(', ')})` : null;
    }
    case 'record': {
      const rKey = u.name !== undefined ? typeKey(u.area ?? ctx.area.areaName, u.name) : undefined;
      if (rKey !== undefined && visitedLeafKeys.has(rKey)) return null;
      const nextVisited = rKey !== undefined ? new Set([...visitedLeafKeys, rKey]) : visitedLeafKeys;
      const parts: string[] = [];
      for (const [fn, ft] of u.fields) {
        const fv = compileLeafRecField(ft, stopKeys, ctx, stateVar, compileArb, recScope, nextVisited, insideRefined);
        if (fv === null) return null;
        parts.push(`${fn}: ${fv}`);
      }
      const recExpr = `fc.record({ ${parts.join(', ')} })`;
      if (u.where !== undefined && rKey !== undefined && u.name !== undefined) {
        const tsName = ctx.tsNameByKey.get(rKey) ?? sanitizeIdent(u.name);
        return `$canonFilter(${recExpr}, wf_${tsName})`;
      }
      return recExpr;
    }
    case 'union': {
      const uKey = typeKey(u.area, u.name);
      if (visitedLeafKeys.has(uKey)) return null;
      const nextVisited = new Set([...visitedLeafKeys, uKey]);
      const tsName = ctx.tsNameByKey.get(uKey) ?? sanitizeIdent(u.name);
      const nonRec: string[] = [];
      const anyLeaf: string[] = [];
      for (const [vn, argTs] of u.variants) {
        if (argTs.length === 0) {
          const expr = `fc.constant({ kind: ${JSON.stringify(vn)} as const } as ${tsName})`;
          nonRec.push(expr);
          anyLeaf.push(expr);
          continue;
        }
        const args = argTs.map(at => compileLeafRecField(at, stopKeys, ctx, stateVar, compileArb, recScope, nextVisited, insideRefined));
        if (args.every((x): x is string => x !== null)) {
          const expr = `fc.tuple(${args.join(', ')}).map((args) => ({ kind: ${JSON.stringify(vn)} as const, args } as ${tsName}))`;
          if (!argTs.some(at => typeReferencesAnyKey(at, stopKeys))) nonRec.push(expr);
          anyLeaf.push(expr);
        }
      }
      const chosen = nonRec.length > 0 ? nonRec : anyLeaf;
      if (chosen.length === 0) return null;
      return chosen.length === 1 ? chosen[0]! : `fc.oneof(${chosen.join(', ')})`;
    }
    default:
      return null;
  }
}

/** Compiles a depth-bounded fast-check arbitrary for a `rec record ... depth N` type (supporting mutual recursion). */
export function compileRecRecordArbitrary(
  t: Extract<SemType, { kind: 'record' }>,
  ctx: CompileContext,
  stateVar: string,
  compileArb: CompileArbFn,
  recScope?: RecArbScope,
): string {
  const selfKey = typeKey(t.area ?? ctx.area.areaName, t.name ?? '');
  const existing = recScope?.entries.get(selfKey);
  if (existing !== undefined) {
    return `${existing.fnName}(Math.min(d - 1, ${existing.maxDepth}))`;
  }
  const tsName = resolveTypeNameTS(t, ctx);
  const maxDepth = Math.max(0, t.maxDepth ?? 4);
  const isRoot = recScope === undefined;
  const scope: RecArbScope = recScope ?? { entries: new Map(), order: [] };
  const fnName = `_rec_${scope.entries.size}_${sanitizeIdent(t.name ?? 'Rec')}`;
  const entry: RecArbEntry = { key: selfKey, fnName, tsName, maxDepth };
  scope.entries.set(selfKey, entry);
  scope.order.push(entry);

  const recEntries = [...t.fields.entries()].map(([fn, ft]) => `${fn}: ${compileArb(ft, ctx, stateVar, scope)}`).join(', ');
  const stopKeys = new Set<string>([...scope.entries.keys(), selfKey]);
  const leafEntries = [...t.fields.entries()]
    .map(
      ([fn, ft]) =>
        `${fn}: ${compileLeafRecField(ft, stopKeys, ctx, stateVar, compileArb, scope, new Set([selfKey])) ?? 'fc.constant(null as never)'}`,
    )
    .join(', ');
  const wrapWhere = (expr: string): string =>
    t.where !== undefined && t.name !== undefined ? `$canonFilter(${expr}, wf_${tsName})` : expr;
  entry.decl = `const ${fnName} = (d: number): fc.Arbitrary<${tsName}> => { if (d <= 0) return ${wrapWhere(`fc.record({ ${leafEntries} })`)}; return ${wrapWhere(`fc.record({ ${recEntries} })`)}; };`;
  if (!isRoot) return `${fnName}(Math.min(d - 1, ${maxDepth}))`;
  return `((() => { ${scope.order.map(e => e.decl!).join(' ')} return ${fnName}(${maxDepth}); })())`;
}
