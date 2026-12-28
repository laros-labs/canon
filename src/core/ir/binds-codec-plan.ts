/**
 * Shared Core wire-enum / `binds fn` boundary codec plan (`enum_strip_prefix` / `enum_variants`).
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 *
 * Design & backward-compatibility contract:
 * - A `binds fn` host implementation may accept/return canonical spec enum strings
 *   (e.g. `"role_owner"`) OR wire strings (e.g. `"owner"` from `enum_strip_prefix` / `enum_variants`).
 * - When `hasOverlap === false` (canonical and wire member sets are disjoint), return
 *   normalization (`wireToCanon`) is 100% unambiguous and backward-compatible: wire values
 *   map back to canonical members while already-canonical values pass through untouched.
 * - On arguments, targets MUST NOT blindly overwrite canonical strings for host functions
 *   written against domain types unless the binding opts into wire-domain signatures or the
 *   target knows the host signature uses the wire codec.
 */

import { codecForType, type AppCodecMeta } from '../app-codec.ts';
import { resolveWireMemberName, type CodecOptions } from '../config-codec.ts';
import type { CallableEntry } from '../env-state.ts';
import { unwrapType, type SemType } from '../types.ts';

export interface EnumWireBijection {
  readonly area: string;
  readonly name: string;
  readonly canonToWire: Readonly<Record<string, string>>;
  readonly wireToCanon: Readonly<Record<string, string>>;
  /** `true` when at least one wire name equals a *different* canonical member name (ambiguous without declared domain). */
  readonly hasOverlap: boolean;
  /** `true` when every member maps to itself (no translation needed). */
  readonly isIdentity: boolean;
}

export type BindsCodecTransformNode =
  | { readonly kind: 'identity' }
  | { readonly kind: 'enum_map'; readonly bijection: EnumWireBijection }
  | { readonly kind: 'option'; readonly elem: BindsCodecTransformNode }
  | { readonly kind: 'result'; readonly ok: BindsCodecTransformNode; readonly err: BindsCodecTransformNode }
  | { readonly kind: 'list'; readonly elem: BindsCodecTransformNode }
  | { readonly kind: 'set'; readonly elem: BindsCodecTransformNode }
  | { readonly kind: 'tuple'; readonly elems: readonly BindsCodecTransformNode[] }
  | { readonly kind: 'map'; readonly key: BindsCodecTransformNode; readonly value: BindsCodecTransformNode }
  | { readonly kind: 'record'; readonly fields: Readonly<Record<string, BindsCodecTransformNode>> };

export interface BindsFnWireCodecPlan {
  readonly name: string;
  readonly area: string;
  readonly params: readonly { readonly name: string; readonly transform: BindsCodecTransformNode }[];
  readonly returnTransform: BindsCodecTransformNode;
  readonly hasAnyTransform: boolean;
  readonly hasAnyOverlap: boolean;
}

const IDENTITY_TRANSFORM: BindsCodecTransformNode = { kind: 'identity' };

/** Builds a canonical ↔ wire bijection table for a string `enum`, `lattice`, or `subset` type. */
export function buildEnumWireBijection(semType: SemType, codecOpts: CodecOptions): EnumWireBijection | null {
  const u = unwrapType(semType);
  if ((u.kind !== 'enum' || u.intValues !== undefined) && u.kind !== 'lattice' && u.kind !== 'subset') {
    return null;
  }
  const canonSet = new Set(u.members);
  const canonToWire: Record<string, string> = {};
  const wireToCanon: Record<string, string> = {};
  let hasOverlap = false;
  let isIdentity = true;

  for (const m of u.members) {
    const w = resolveWireMemberName(m, codecOpts);
    canonToWire[m] = w;
    wireToCanon[w] = m;
    if (w !== m) {
      isIdentity = false;
      if (canonSet.has(w)) hasOverlap = true;
    }
  }
  if (Object.keys(wireToCanon).length !== u.members.length) {
    hasOverlap = true;
  }
  return { area: u.area, name: u.name, canonToWire, wireToCanon, hasOverlap, isIdentity };
}

function someWireTransformNode(node: BindsCodecTransformNode, pred: (bij: EnumWireBijection) => boolean): boolean {
  switch (node.kind) {
    case 'identity':
      return false;
    case 'enum_map':
      return pred(node.bijection);
    case 'option':
    case 'list':
    case 'set':
      return someWireTransformNode(node.elem, pred);
    case 'result':
      return someWireTransformNode(node.ok, pred) || someWireTransformNode(node.err, pred);
    case 'tuple':
      return node.elems.some(el => someWireTransformNode(el, pred));
    case 'map':
      return someWireTransformNode(node.key, pred) || someWireTransformNode(node.value, pred);
    case 'record':
      return Object.values(node.fields).some(f => someWireTransformNode(f, pred));
  }
}

/** Returns `true` when `node` performs at least one non-identity enum translation. */
export function hasNonIdentityWireTransform(node: BindsCodecTransformNode): boolean {
  return someWireTransformNode(node, bij => !bij.isIdentity);
}

/** Returns `true` when any nested enum mapping inside `node` has a canon/wire name overlap. */
export function hasOverlappingWireTransform(node: BindsCodecTransformNode): boolean {
  return someWireTransformNode(node, bij => bij.hasOverlap);
}

/** Recursively computes the wire-enum transform tree for `semType` under `meta`. */
export function planTypeWireTransform(
  semType: SemType,
  meta: AppCodecMeta,
  visiting: ReadonlySet<string> = new Set(),
): BindsCodecTransformNode {
  const u = unwrapType(semType);
  if ((u.kind === 'enum' && u.intValues === undefined) || u.kind === 'lattice' || u.kind === 'subset') {
    const bij = buildEnumWireBijection(u, codecForType(u, meta));
    return bij !== null && !bij.isIdentity ? { kind: 'enum_map', bijection: bij } : IDENTITY_TRANSFORM;
  }
  switch (u.kind) {
    case 'option': {
      const elem = planTypeWireTransform(u.elem, meta, visiting);
      return hasNonIdentityWireTransform(elem) ? { kind: 'option', elem } : IDENTITY_TRANSFORM;
    }
    case 'list': {
      const elem = planTypeWireTransform(u.elem, meta, visiting);
      return hasNonIdentityWireTransform(elem) ? { kind: 'list', elem } : IDENTITY_TRANSFORM;
    }
    case 'set': {
      const elem = planTypeWireTransform(u.elem, meta, visiting);
      return hasNonIdentityWireTransform(elem) ? { kind: 'set', elem } : IDENTITY_TRANSFORM;
    }
    case 'result': {
      const ok = planTypeWireTransform(u.ok, meta, visiting);
      const err = planTypeWireTransform(u.err, meta, visiting);
      return hasNonIdentityWireTransform(ok) || hasNonIdentityWireTransform(err) ? { kind: 'result', ok, err } : IDENTITY_TRANSFORM;
    }
    case 'tuple': {
      const elems = u.elems.map(el => planTypeWireTransform(el, meta, visiting));
      return elems.some(hasNonIdentityWireTransform) ? { kind: 'tuple', elems } : IDENTITY_TRANSFORM;
    }
    case 'map': {
      const key = planTypeWireTransform(u.key, meta, visiting);
      const value = planTypeWireTransform(u.value, meta, visiting);
      return hasNonIdentityWireTransform(key) || hasNonIdentityWireTransform(value) ? { kind: 'map', key, value } : IDENTITY_TRANSFORM;
    }
    case 'record': {
      const recKey = u.area !== undefined && u.name !== undefined ? `${u.area}::${u.name}` : undefined;
      if (recKey !== undefined && visiting.has(recKey)) return IDENTITY_TRANSFORM;
      const nextVis = recKey !== undefined ? new Set([...visiting, recKey]) : visiting;
      const fields: Record<string, BindsCodecTransformNode> = {};
      let any = false;
      for (const [fName, fType] of u.fields) {
        const ft = planTypeWireTransform(fType, meta, nextVis);
        if (hasNonIdentityWireTransform(ft)) {
          fields[fName] = ft;
          any = true;
        }
      }
      return any ? { kind: 'record', fields } : IDENTITY_TRANSFORM;
    }
    default:
      return IDENTITY_TRANSFORM;
  }
}

/** Builds the complete wire-enum translation plan for a `binds_fn` callable entry. */
export function buildBindsFnWireCodecPlan(
  entry: Extract<CallableEntry, { kind: 'binds_fn' }>,
  meta: AppCodecMeta,
): BindsFnWireCodecPlan {
  const params = (entry.params ?? []).map(p => ({
    name: p.name,
    transform: planTypeWireTransform(p.type, meta),
  }));
  const returnTransform = entry.returnType !== undefined ? planTypeWireTransform(entry.returnType, meta) : IDENTITY_TRANSFORM;
  const hasAnyTransform =
    params.some(p => hasNonIdentityWireTransform(p.transform)) || hasNonIdentityWireTransform(returnTransform);
  const hasAnyOverlap =
    params.some(p => hasOverlappingWireTransform(p.transform)) || hasOverlappingWireTransform(returnTransform);
  return { name: entry.name, area: entry.area, params, returnTransform, hasAnyTransform, hasAnyOverlap };
}
