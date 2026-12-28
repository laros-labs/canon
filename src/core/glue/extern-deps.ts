/**
 * Pure Core planner for transitive `extern fn` dependency propagation across
 * rules, grids, views, queries, checks, and actions (intra-area and cross-area via `uses`).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl } from '../ast.ts';
import { buildTransitiveCallGraph } from '../checker/extern-check.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';

export interface ExternOwnerRef {
  readonly area: string;
  readonly name: string;
  readonly qualified: string;
  readonly methodCamel: string;
  readonly methodSnake: string;
}

export interface AreaExternDepPlan {
  readonly areaName: string;
  readonly localExternNames: readonly string[];
  readonly reachableByDecl: ReadonlyMap<string, readonly ExternOwnerRef[]>;
  readonly depExternAreas: readonly string[];
  readonly allOwnerAreas: readonly string[];
  readonly storeOwnerAreas: readonly string[];
  readonly hasAnyLocalExtern: boolean;
  readonly hasAnyExtern: boolean;
  readonly hasStoreExtern: boolean;
  ownerAreasForDecl(declName: string): readonly string[];
  externsForDecl(declName: string): readonly ExternOwnerRef[];
}

export function externPascal(snake: string): string {
  return snake
    .split('_')
    .filter(s => s.length > 0)
    .map(s => s[0]!.toUpperCase() + s.slice(1))
    .join('');
}

export function externMethodCamel(snake: string): string {
  const p = externPascal(snake);
  return p.length > 0 ? p[0]!.toLowerCase() + p.slice(1) : p;
}

export function externInterfaceName(areaName: string): string {
  return `${externPascal(areaName)}Externs`;
}

export function externGuardFactoryTs(areaName: string): string {
  return `createGuarded${externInterfaceName(areaName)}`;
}

export function externGuardFactoryPy(areaName: string): string {
  return `create_guarded_${areaName}_externs`;
}

export function externsParamTypeTs(ownerAreas: readonly string[]): string {
  if (ownerAreas.length === 1) return externInterfaceName(ownerAreas[0]!);
  return `{ ${ownerAreas.map(a => `readonly ${a}: ${externInterfaceName(a)}`).join('; ')} }`;
}

export function externsParamTypePy(ownerAreas: readonly string[]): string {
  if (ownerAreas.length === 1) return externInterfaceName(ownerAreas[0]!);
  return 'dict[str, Any]';
}

function declNameForExternDep(decl: Decl): { readonly name: string; readonly isStoreDecl: boolean } | null {
  switch (decl.kind) {
    case 'RuleDecl':
    case 'GridDecl':
    case 'ViewDecl':
      return { name: decl.name.name, isStoreDecl: false };
    case 'QueryDecl':
    case 'CheckDecl':
    case 'ActionDecl':
      return { name: decl.name.name, isStoreDecl: true };
    default:
      return null;
  }
}

function computeReachableExterns(
  start: string,
  directCalls: ReadonlyMap<string, ReadonlySet<string>>,
  externKeys: ReadonlySet<string>,
): readonly ExternOwnerRef[] {
  const visited = new Set<string>();
  const hits = new Set<string>();
  const stack = [...(directCalls.get(start) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (externKeys.has(cur)) {
      hits.add(cur);
      continue;
    }
    for (const nxt of directCalls.get(cur) ?? []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  const refs: ExternOwnerRef[] = [];
  for (const q of [...hits].sort()) {
    const sep = q.indexOf('::');
    if (sep <= 0) continue;
    const area = q.slice(0, sep);
    const name = q.slice(sep + 2);
    refs.push({ area, name, qualified: q, methodCamel: externMethodCamel(name), methodSnake: name });
  }
  return refs;
}

const PROGRAM_EXTERN_CACHE = new WeakMap<ProgramEnv, ReadonlyMap<string, AreaExternDepPlan>>();

/**
 * Computes transitive reachable `extern fn` dependencies (intra-area and cross-area via `uses`)
 * for every `rule`, `grid`, `view`, `query`, `check`, and `action` in `program`.
 */
export function buildProgramExternDepPlan(program: ProgramEnv): ReadonlyMap<string, AreaExternDepPlan> {
  const cached = PROGRAM_EXTERN_CACHE.get(program);
  if (cached !== undefined) return cached;

  const { directCalls, externKeys } = buildTransitiveCallGraph(program);
  const result = new Map<string, AreaExternDepPlan>();

  for (const area of program.areaOrder) {
    const localExternNames = area.spec.decls
      .filter((d): d is Extract<Decl, { kind: 'ExternFnDecl' }> => d.kind === 'ExternFnDecl')
      .map(d => d.name.name);
    const reachableByDecl = new Map<string, readonly ExternOwnerRef[]>();
    const allOwners = new Set<string>();
    const storeOwners = new Set<string>();

    if (externKeys.size > 0) {
      for (const decl of area.spec.decls) {
        const info = declNameForExternDep(decl);
        if (info === null) continue;
        const qual = `${area.areaName}::${info.name}`;
        const refs = computeReachableExterns(qual, directCalls, externKeys);
        if (refs.length === 0) continue;
        reachableByDecl.set(info.name, refs);
        for (const r of refs) {
          allOwners.add(r.area);
          if (info.isStoreDecl) storeOwners.add(r.area);
        }
      }
      // Also include externs reachable from local rules/grids called transitively by any store decl.
      for (const [declName, refs] of reachableByDecl) {
        const decl = area.spec.decls.find(d => 'name' in d && typeof d.name === 'object' && 'name' in d.name && d.name.name === declName);
        if (decl !== undefined && (decl.kind === 'QueryDecl' || decl.kind === 'ActionDecl' || decl.kind === 'CheckDecl')) {
          for (const r of refs) storeOwners.add(r.area);
        }
      }
    }

    const allOwnerAreas = [...allOwners].sort();
    const depExternAreas = allOwnerAreas.filter(a => a !== area.areaName);
    const storeOwnerAreas = [...storeOwners].sort();

    const plan: AreaExternDepPlan = {
      areaName: area.areaName,
      localExternNames,
      reachableByDecl,
      depExternAreas,
      allOwnerAreas,
      storeOwnerAreas,
      hasAnyLocalExtern: localExternNames.length > 0,
      hasAnyExtern: allOwnerAreas.length > 0,
      hasStoreExtern: storeOwnerAreas.length > 0,
      ownerAreasForDecl(declName: string): readonly string[] {
        const refs = reachableByDecl.get(declName);
        if (refs === undefined || refs.length === 0) return [];
        return [...new Set(refs.map(r => r.area))].sort();
      },
      externsForDecl(declName: string): readonly ExternOwnerRef[] {
        return reachableByDecl.get(declName) ?? [];
      },
    };
    result.set(area.areaName, plan);
  }

  PROGRAM_EXTERN_CACHE.set(program, result);
  return result;
}

/** Returns the cached `AreaExternDepPlan` for `area` within `program`. */
export function getAreaExternDepPlan(area: AreaEnv, program: ProgramEnv): AreaExternDepPlan {
  return buildProgramExternDepPlan(program).get(area.areaName)!;
}

/** Computes the exact JS/Python expression to access a guarded extern function given owner bundle shape. */
export function externCallTargetExpr(
  externVar: string,
  ownerArea: string,
  methodName: string,
  ownerAreasInScope: readonly string[],
  dialect: 'ts' | 'python',
): string {
  if (ownerAreasInScope.length <= 1) {
    return `${externVar}.${methodName}`;
  }
  return dialect === 'ts' ? `${externVar}.${ownerArea}.${methodName}` : `${externVar}[${JSON.stringify(ownerArea)}].${methodName}`;
}

/** Builds the JS/Python expression forwarding a caller's extern scope to a callee expecting `targetOwners`. */
export function externPassArgExpr(
  sourceVar: string,
  sourceOwners: readonly string[],
  targetOwners: readonly string[],
  dialect: 'ts' | 'python',
): string {
  if (targetOwners.length === 1) {
    const t = targetOwners[0]!;
    if (sourceOwners.length <= 1) return sourceVar;
    return dialect === 'ts' ? `${sourceVar}.${t}` : `${sourceVar}[${JSON.stringify(t)}]`;
  }
  const pairs = targetOwners.map(t => {
    const src = sourceOwners.length <= 1 ? sourceVar : dialect === 'ts' ? `${sourceVar}.${t}` : `${sourceVar}[${JSON.stringify(t)}]`;
    return dialect === 'ts' ? `${t}: ${src}` : `${JSON.stringify(t)}: ${src}`;
  });
  return `{ ${pairs.join(', ')} }`;
}

/** Builds the JS/Python expression wrapping raw externs via idempotent `createGuarded*` factory(ies). */
export function externGuardWrapExpr(sourceVar: string, targetOwners: readonly string[], dialect: 'ts' | 'python'): string {
  const factory = dialect === 'ts' ? externGuardFactoryTs : externGuardFactoryPy;
  if (targetOwners.length === 1) {
    return `${factory(targetOwners[0]!)}(${sourceVar})`;
  }
  const pairs = targetOwners.map(t => {
    const access = dialect === 'ts' ? `${sourceVar}.${t}` : `${sourceVar}[${JSON.stringify(t)}]`;
    return dialect === 'ts' ? `${t}: ${factory(t)}(${access})` : `${JSON.stringify(t)}: ${factory(t)}(${access})`;
  });
  return `{ ${pairs.join(', ')} }`;
}

/** Emits inline TS/Python import lines for extern modules referenced inside generated code text. */
export function collectReferencedExternAreas(
  codeText: string,
  candidateAreas: readonly string[],
  dialect: 'ts' | 'python',
): readonly string[] {
  const out: string[] = [];
  for (const a of [...new Set(candidateAreas)].sort()) {
    const iface = externInterfaceName(a);
    const factory = dialect === 'ts' ? externGuardFactoryTs(a) : externGuardFactoryPy(a);
    if (new RegExp(`\\b(?:${iface}|${factory})\\b`).test(codeText)) {
      out.push(a);
    }
  }
  return out;
}

/** Builds deduplicated Python `try/except ImportError` lines for referenced `<owner>_externs_canon` modules. */
export function buildPyExternImportLines(candidateAreas: readonly string[], codeText: string): readonly string[] {
  const out: string[] = [];
  for (const owner of collectReferencedExternAreas(codeText, candidateAreas, 'python')) {
    const mod = `${owner.replace(/[^A-Za-z0-9_]/g, '_')}_externs_canon`;
    const iface = externInterfaceName(owner);
    const factory = externGuardFactoryPy(owner);
    const syms = [iface, factory].filter(s => new RegExp(`\\b${s}\\b`).test(codeText));
    if (syms.length > 0) {
      out.push(
        'try:',
        `    from .${mod} import ${syms.join(', ')}`,
        'except ImportError:',
        `    from ${mod} import ${syms.join(', ')}`,
        '',
      );
    }
  }
  return out;
}
