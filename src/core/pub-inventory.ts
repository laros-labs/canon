/**
 * Shared public declaration inventory and `...Mixin` spread graph collector for
 * cross-target `unused_pub` (`E518`) reachability analysis.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Decl, TypeExpr } from './ast.ts';
import type { AreaEnv, ProgramEnv } from './env-state.ts';
import { unwrapType, type SemType } from './types.ts';

export type PubDeclKind =
  | 'ConstDecl'
  | 'MixinDecl'
  | 'RecordDecl'
  | 'TypeDecl'
  | 'EntityDecl'
  | 'ViewDecl'
  | 'RuleDecl'
  | 'GridDecl'
  | 'ActionDecl'
  | 'QueryDecl';

export interface AreaPubDeclEntry {
  readonly kind: PubDeclKind;
  readonly key: string;
  readonly name: string;
  readonly areaName: string;
  readonly isGeneric: boolean;
  readonly isTypeSurface: boolean;
  readonly decl: Decl;
  readonly viewProjectionSymbols?: readonly string[];
}

export interface MixinSpreadEdge {
  readonly hostKey: string;
  readonly hostName: string;
  readonly targetArea?: string;
  readonly targetName: string;
}

export interface AreaPubInventory {
  readonly pubDecls: readonly AreaPubDeclEntry[];
  readonly mixinEdges: readonly MixinSpreadEdge[];
}

function collectMixinsFromTarget(
  hostKey: string,
  hostName: string,
  target: TypeExpr,
  out: MixinSpreadEdge[],
): void {
  if (target.kind !== 'named') return;
  const targetArea = target.ref.area?.name;
  out.push({
    hostKey,
    hostName,
    ...(targetArea !== undefined ? { targetArea } : {}),
    targetName: target.ref.name.name,
  });
}

function toSnakeName(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9_]+/g, '_')
    .toLowerCase();
}

/** Returns generated projection/encoder symbol names exposed for a `pub view` declaration. */
export function getViewProjectionSymbols(viewName: string): readonly string[] {
  const snake = toSnakeName(viewName);
  return [
    viewName,
    `project_${snake}`,
    `project${viewName}`,
    `fn_project_${viewName}`,
    `encode_${snake}_wire`,
    `encode_${viewName}_wire`,
  ];
}

function collectSemTypeNominalKeys(t: SemType, out: Set<string>, seen: Set<SemType>): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias') {
    out.add(`${t.area}::${t.name}`);
    collectSemTypeNominalKeys(t.base, out, seen);
    return;
  }
  const u = unwrapType(t);
  if (u !== t) {
    collectSemTypeNominalKeys(u, out, seen);
    return;
  }
  switch (u.kind) {
    case 'enum':
    case 'lattice':
    case 'opaque':
    case 'atom':
    case 'entity':
    case 'union':
      out.add(`${u.area}::${u.name}`);
      if (u.kind === 'union') {
        for (const args of u.variants.values()) for (const a of args) collectSemTypeNominalKeys(a, out, seen);
        for (const fs of u.namedVariants?.values() ?? []) for (const f of fs) collectSemTypeNominalKeys(f.type, out, seen);
      } else if (u.kind === 'entity') {
        for (const f of u.fields.values()) collectSemTypeNominalKeys(f.type, out, seen);
      } else if (u.kind === 'atom') {
        for (const ft of u.fields.values()) collectSemTypeNominalKeys(ft, out, seen);
      }
      return;
    case 'subset':
      out.add(`${u.area}::${u.name}`);
      out.add(`${u.parentEnum.area}::${u.parentEnum.name}`);
      return;
    case 'record':
      if (u.area !== undefined && u.name !== undefined) out.add(`${u.area}::${u.name}`);
      for (const ft of u.fields.values()) collectSemTypeNominalKeys(ft, out, seen);
      if (u.restField !== undefined) {
        collectSemTypeNominalKeys(u.restField.keyType, out, seen);
        collectSemTypeNominalKeys(u.restField.valueType, out, seen);
      }
      return;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      collectSemTypeNominalKeys(u.elem, out, seen);
      return;
    case 'result':
      collectSemTypeNominalKeys(u.ok, out, seen);
      collectSemTypeNominalKeys(u.err, out, seen);
      return;
    case 'map':
      collectSemTypeNominalKeys(u.key, out, seen);
      collectSemTypeNominalKeys(u.value, out, seen);
      return;
    case 'tuple':
      for (const el of u.elems) collectSemTypeNominalKeys(el, out, seen);
      return;
    default:
      return;
  }
}

/** Collects every `area::Type` key transitively referenced by a `view` (source, params, redact/compute, and child views). */
export function collectTransitiveViewTypeKeys(area: AreaEnv, program: ProgramEnv, viewName: string): ReadonlySet<string> {
  const out = new Set<string>();
  const visitedViews = new Set<string>();
  const seenTypes = new Set<SemType>();
  const visitView = (owner: AreaEnv, name: string): void => {
    const vKey = `${owner.areaName}::${name}`;
    if (visitedViews.has(vKey)) return;
    visitedViews.add(vKey);
    out.add(vKey);
    const vInfo = owner.views?.get(name);
    if (vInfo === undefined) return;
    const before = new Set(out);
    collectSemTypeNominalKeys(vInfo.sourceType, out, seenTypes);
    for (const p of vInfo.params) collectSemTypeNominalKeys(p.type, out, seenTypes);
    for (const ot of vInfo.outputFields.values()) collectSemTypeNominalKeys(ot, out, seenTypes);
    for (const key of out) {
      if (before.has(key)) continue;
      const sep = key.indexOf('::');
      if (sep < 0) continue;
      const aName = key.slice(0, sep);
      const tName = key.slice(sep + 2);
      const childOwner = program.areas.get(aName);
      if (childOwner?.views?.has(tName)) visitView(childOwner, tName);
    }
  };
  visitView(area, viewName);
  return out;
}

const PUB_TYPE_KINDS: ReadonlySet<PubDeclKind> = new Set([
  'ConstDecl',
  'MixinDecl',
  'RecordDecl',
  'TypeDecl',
  'EntityDecl',
  'ViewDecl',
]);

/**
 * Collects all `pub` declarations (including generic `RecordDecl`/`TypeDecl`, `ConstDecl`,
 * `MixinDecl`, `EntityDecl`, `ViewDecl`, and callables) and all `...Mixin` spread edges
 * declared on `RecordDecl`, `EntityDecl`, `MixinDecl`, or named union variants inside `area`.
 */
export function collectAreaPubDeclsAndMixinEdges(area: AreaEnv): AreaPubInventory {
  const pubDecls: AreaPubDeclEntry[] = [];
  const mixinEdges: MixinSpreadEdge[] = [];

  for (const decl of area.spec.decls) {
    if (decl.kind === 'RecordDecl' || decl.kind === 'EntityDecl' || decl.kind === 'MixinDecl') {
      const hostKey = `${area.areaName}::${decl.name.name}`;
      for (const m of decl.mixins ?? []) {
        collectMixinsFromTarget(hostKey, decl.name.name, m.target, mixinEdges);
      }
    } else if (decl.kind === 'TypeDecl' && decl.def.kind === 'union') {
      const hostKey = `${area.areaName}::${decl.name.name}`;
      for (const v of decl.def.variants) {
        for (const m of v.mixins ?? []) {
          collectMixinsFromTarget(hostKey, decl.name.name, m.target, mixinEdges);
        }
      }
    }

    switch (decl.kind) {
      case 'ConstDecl':
      case 'MixinDecl':
      case 'RecordDecl':
      case 'TypeDecl':
      case 'EntityDecl':
      case 'ViewDecl':
      case 'RuleDecl':
      case 'GridDecl':
      case 'ActionDecl':
      case 'QueryDecl': {
        if (!decl.isPub) break;
        const isGeneric = 'typeParams' in decl && decl.typeParams !== undefined && decl.typeParams.length > 0;
        pubDecls.push({
          kind: decl.kind,
          key: `${area.areaName}::${decl.name.name}`,
          name: decl.name.name,
          areaName: area.areaName,
          isGeneric,
          isTypeSurface: PUB_TYPE_KINDS.has(decl.kind),
          decl,
          ...(decl.kind === 'ViewDecl' ? { viewProjectionSymbols: getViewProjectionSymbols(decl.name.name) } : {}),
        });
        break;
      }
      default:
        break;
    }
  }

  return { pubDecls, mixinEdges };
}
