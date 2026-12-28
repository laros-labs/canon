/**
 * Pure transitive reachability analysis for unused-`pub` (`E518` / `W518`) detection.
 * Shared across targets so TS/Python/Rust can compute reachable public types and symbols identically.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, TypeExpr } from './ast.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { getOrLowerArea } from './ir/lower.ts';
import { callableKey, typeKey } from './ir/name-tables.ts';
import { createIrWalker } from './ir/name-walk.ts';
import type { IrAction, IrArea } from './ir/types.ts';
import { collectAreaPubDeclsAndMixinEdges, collectTransitiveViewTypeKeys } from './pub-inventory.ts';
import { getAreaAssumes } from './runtime/assumes.ts';
import { BUILTIN_TYPE_NAMES, forEachSemType, type SemType } from './types.ts';

function resolveTypeRefArea(areaIdent: { readonly name: string } | undefined, typeName: string, scopeArea: AreaEnv): string | undefined {
  return (
    areaIdent?.name ??
    scopeArea.types.get(typeName)?.area ??
    scopeArea.importedTypes.get(typeName)?.area ??
    scopeArea.mixins?.get(typeName)?.area ??
    scopeArea.importedMixins?.get(typeName)?.area
  );
}

export function collectTypeExprRefs(te: TypeExpr, scopeArea: AreaEnv, enqueueKey: (key: string) => void): void {
  if (te.kind === 'tuple') {
    for (const el of te.elems) collectTypeExprRefs(el, scopeArea, enqueueKey);
    return;
  }
  if (te.kind === 'inline_record') {
    for (const f of te.fields) collectTypeExprRefs(f.type, scopeArea, enqueueKey);
    return;
  }
  if (te.kind === 'inline_subset') {
    const a = resolveTypeRefArea(te.enumRef.area, te.enumRef.name.name, scopeArea);
    if (a !== undefined) enqueueKey(typeKey(a, te.enumRef.name.name));
    return;
  }
  for (const arg of te.typeArgs) collectTypeExprRefs(arg, scopeArea, enqueueKey);
  if (te.ref.area === undefined && BUILTIN_TYPE_NAMES.has(te.ref.name.name)) return;
  const targetArea = resolveTypeRefArea(te.ref.area, te.ref.name.name, scopeArea);
  if (targetArea !== undefined) enqueueKey(typeKey(targetArea, te.ref.name.name));
}

export function collectDeclTypeExprRefs(decl: Decl, scopeArea: AreaEnv, enqueueKey: (key: string) => void): void {
  switch (decl.kind) {
    case 'RuleDecl':
    case 'GridDecl':
      for (const p of decl.params) collectTypeExprRefs(p.type, scopeArea, enqueueKey);
      collectTypeExprRefs(decl.returnType, scopeArea, enqueueKey);
      return;
    case 'ActionDecl':
    case 'QueryDecl':
      for (const p of decl.params) collectTypeExprRefs(p.type, scopeArea, enqueueKey);
      if (decl.returnType !== undefined) collectTypeExprRefs(decl.returnType, scopeArea, enqueueKey);
      if (decl.errorType !== undefined) collectTypeExprRefs(decl.errorType, scopeArea, enqueueKey);
      return;
    case 'ExternFnDecl':
      for (const p of decl.params) collectTypeExprRefs(p.type, scopeArea, enqueueKey);
      collectTypeExprRefs(decl.returnType, scopeArea, enqueueKey);
      return;
    case 'PortDecl':
      for (const op of decl.ops) {
        for (const p of op.params) collectTypeExprRefs(p.type, scopeArea, enqueueKey);
        collectTypeExprRefs(op.returnType, scopeArea, enqueueKey);
      }
      return;
    case 'RecordDecl':
    case 'AtomDecl':
    case 'EntityDecl':
    case 'MixinDecl':
      for (const f of decl.fields) collectTypeExprRefs(f.type, scopeArea, enqueueKey);
      if ('mixins' in decl && decl.mixins !== undefined) {
        for (const m of decl.mixins) collectTypeExprRefs(m.target, scopeArea, enqueueKey);
      }
      return;
    case 'TypeDecl':
      if (decl.def.kind === 'alias') {
        collectTypeExprRefs(decl.def.base, scopeArea, enqueueKey);
      } else if (decl.def.kind === 'union') {
        for (const v of decl.def.variants) {
          for (const payload of v.payload) collectTypeExprRefs(payload, scopeArea, enqueueKey);
        }
      }
      return;
  }
}

export interface UsedPubSeed {
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly directTypeKeys: ReadonlySet<string>;
  readonly usedRules: ReadonlySet<string>;
  readonly usedActions: ReadonlySet<string>;
  readonly usedQueries: ReadonlySet<string>;
  readonly usedPorts: ReadonlySet<string>;
  readonly usedExterns: ReadonlySet<string>;
  readonly hasMachineCaller: boolean;
}

function walkUsedAction(
  act: IrAction,
  areaName: string,
  ensureType: (t: SemType) => void,
  walker: ReturnType<typeof createIrWalker>,
): void {
  for (const p of act.params) ensureType(p.type);
  ensureType(act.returnType);
  ensureType(act.errorType);
  for (const req of act.requires) walker.walkExpr(req, areaName);
  for (const pe of act.preEffects) {
    if (pe.kind === 'create' || pe.kind === 'create_each') {
      ensureType(pe.entityType);
      if (pe.kind === 'create_each') {
        ensureType(pe.itemType);
        walker.walkExpr(pe.iter, areaName);
      } else if (pe.when !== undefined) {
        walker.walkExpr(pe.when, areaName);
      }
      for (const f of pe.fields) {
        ensureType(f.fieldType);
        walker.walkExpr(f.value, areaName);
      }
    } else if (pe.kind === 'let_expr') {
      ensureType(pe.type);
      if (pe.declaredType !== undefined) ensureType(pe.declaredType);
      walker.walkExpr(pe.value, areaName);
    } else if (pe.kind === 'choose') {
      ensureType(pe.itemType);
      if (pe.declaredType !== undefined) ensureType(pe.declaredType);
      if (pe.domain.kind === 'type') ensureType(pe.domain.domainType);
      else walker.walkExpr(pe.domain.iter, areaName);
      if (pe.where !== undefined) walker.walkExpr(pe.where, areaName);
    } else {
      walker.walkExpr(pe.condition, areaName);
      walker.walkExpr(pe.errorExpr, areaName);
    }
  }
  for (const eff of act.effects) walker.walkEffect(eff, areaName);
  if (act.returnExpr !== undefined) walker.walkExpr(act.returnExpr, areaName);
}

/**
 * Computes the transitive closure of `area::TypeName` keys reachable from directly imported
 * types/companions and from used `pub` rules, grids, actions, ports, and externs.
 */
export function computeReachableUsedTypes(program: ProgramEnv, seeds: readonly UsedPubSeed[]): ReadonlySet<string> {
  const reachable = new Set<string>();
  const typeQueue: string[] = [];
  const visitedSem = new Set<SemType>();
  const ruleQueue: Array<{ readonly area: string; readonly name: string }> = [];
  const queuedRules = new Set<string>();

  const enqueueKey = (key: string): void => {
    if (reachable.has(key)) return;
    reachable.add(key);
    typeQueue.push(key);
  };

  const ensureType = (t: SemType): void => {
    if (visitedSem.has(t)) return;
    visitedSem.add(t);
    forEachSemType(
      t,
      node => {
        if (node.kind === 'subset') {
          enqueueKey(typeKey(node.area, node.name));
          enqueueKey(typeKey(node.parentEnum.area, node.parentEnum.name));
          return;
        }
        if (node.kind === 'record') {
          if (node.area !== undefined && node.name !== undefined) enqueueKey(typeKey(node.area, node.name));
          return;
        }
        if (
          node.kind === 'enum' ||
          node.kind === 'lattice' ||
          node.kind === 'opaque' ||
          node.kind === 'atom' ||
          node.kind === 'union' ||
          node.kind === 'entity' ||
          node.kind === 'refined_alias'
        ) {
          enqueueKey(typeKey(node.area, node.name));
        }
      },
      { enterNamedRecord: true, enterUnion: true, enterEntity: true },
    );
  };

  const enqueueRule = (areaName: string, fnName: string): void => {
    const k = callableKey(areaName, fnName);
    if (queuedRules.has(k)) return;
    queuedRules.add(k);
    ruleQueue.push({ area: areaName, name: fnName });
  };

  const walker = createIrWalker({ program, ensureType, enqueueRule, enqueueQuery: () => undefined });

  for (const seed of seeds) {
    for (const k of seed.directTypeKeys) enqueueKey(k);
    for (const decl of seed.area.spec.decls) {
      if (decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
        if (!seed.usedRules.has(decl.name.name)) continue;
        collectDeclTypeExprRefs(decl, seed.area, enqueueKey);
        enqueueRule(seed.area.areaName, decl.name.name);
      } else if (decl.kind === 'ActionDecl' && seed.usedActions.has(decl.name.name)) {
        collectDeclTypeExprRefs(decl, seed.area, enqueueKey);
      } else if (decl.kind === 'QueryDecl' && seed.usedQueries.has(decl.name.name)) {
        collectDeclTypeExprRefs(decl, seed.area, enqueueKey);
      } else if (decl.kind === 'PortDecl' && seed.usedPorts.has(decl.name.name)) {
        collectDeclTypeExprRefs(decl, seed.area, enqueueKey);
      } else if (decl.kind === 'ExternFnDecl' && seed.usedExterns.has(decl.name.name)) {
        collectDeclTypeExprRefs(decl, seed.area, enqueueKey);
      }
    }
    for (const act of seed.irArea.actions) {
      if (seed.usedActions.has(act.name)) walkUsedAction(act, seed.area.areaName, ensureType, walker);
    }
    for (const q of seed.irArea.queries) {
      if (seed.usedQueries.has(q.name)) walker.walkQuery(q);
    }
    if (seed.hasMachineCaller || seed.usedQueries.size > 0) {
      for (const sf of seed.irArea.stateFields) {
        ensureType(sf.type);
        walker.walkExpr(sf.init, seed.area.areaName);
      }
      if (seed.hasMachineCaller) {
        for (const inv of seed.irArea.invariants) walker.walkExpr(inv.expr, seed.area.areaName);
        for (const asEntry of getAreaAssumes(seed.irArea, seed.area, program)) {
          walker.walkExpr(asEntry.expr, seed.area.areaName);
        }
      }
    }
  }

  while (ruleQueue.length > 0 || typeQueue.length > 0) {
    while (ruleQueue.length > 0) {
      const item = ruleQueue.shift()!;
      const owner = program.areas.get(item.area);
      const irRule = owner !== undefined ? getOrLowerArea(owner, program).rulesByName.get(item.name) : undefined;
      if (irRule !== undefined) walker.walkRule(irRule);
    }
    while (typeQueue.length > 0) {
      const k = typeQueue.shift()!;
      const sep = k.indexOf('::');
      if (sep < 0) continue;
      const aName = k.slice(0, sep);
      const tName = k.slice(sep + 2);
      const owner = program.areas.get(aName);
      if (owner === undefined) continue;
      for (const edge of collectAreaPubDeclsAndMixinEdges(owner).mixinEdges) {
        if (edge.hostKey !== k) continue;
        const targetArea = resolveTypeRefArea(
          edge.targetArea !== undefined ? { name: edge.targetArea } : undefined,
          edge.targetName,
          owner,
        );
        if (targetArea !== undefined) enqueueKey(typeKey(targetArea, edge.targetName));
      }
      const mixinDecl = owner.mixins?.get(tName)?.decl;
      if (mixinDecl !== undefined) collectDeclTypeExprRefs(mixinDecl, owner, enqueueKey);
      if (owner.views?.has(tName)) {
        for (const tk of collectTransitiveViewTypeKeys(owner, program, tName)) enqueueKey(tk);
      }
      const te = owner.types.get(tName);
      if (te === undefined) continue;
      ensureType(te.semType);
      if (te.decl.kind !== 'enum_sub') collectDeclTypeExprRefs(te.decl, owner, enqueueKey);
    }
  }

  return reachable;
}
