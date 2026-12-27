/**
 * Pure Core wire-enum bijection planner shared by target `SpecAdapter` harnesses.
 * Resolves exact `canon <-> wire` member bijections across renamed parent `enum`s,
 * `subset`s, and `lattice`s, and detects types containing renamed wire enums.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { codecForType, codecForTypeEntry, wireEnumMembers, type AppCodecMeta } from '../app-codec.ts';
import { unwrapType, type SemType } from '../types.ts';

export interface EnumWireBijection {
  readonly renamed: boolean;
  readonly canonMembers: readonly string[];
  readonly wireMembers: readonly string[];
  readonly canonToWire: ReadonlyMap<string, string>;
  readonly wireToCanon: ReadonlyMap<string, string>;
}

/** Resolves the exact `canon <-> wire` member bijection for an `enum`, `subset`, or `lattice`. */
export function resolveEnumWireBijection(
  t: Extract<SemType, { kind: 'enum' | 'subset' | 'lattice' }>,
  meta: AppCodecMeta,
): EnumWireBijection {
  const opts = t.kind === 'subset' ? codecForType(t, meta) : codecForTypeEntry(t.area, t.name, meta);
  const canonMembers = t.members;
  const wireMembers = wireEnumMembers(t, opts);
  const canonToWire = new Map<string, string>();
  const wireToCanon = new Map<string, string>();
  let renamed = false;
  for (let i = 0; i < canonMembers.length; i++) {
    const c = canonMembers[i]!;
    const w = wireMembers[i] ?? c;
    canonToWire.set(c, w);
    wireToCanon.set(w, c);
    if (w !== c) renamed = true;
  }
  return { renamed, canonMembers, wireMembers, canonToWire, wireToCanon };
}

/** Returns `true` when `t` transitively contains any `enum`, `subset`, or `lattice` with renamed wire members. */
export function typeHasRenamedWireEnum(t: SemType, meta: AppCodecMeta, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') {
    const key = `refined:${t.area}::${t.name}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return typeHasRenamedWireEnum(t.base, meta, seen);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'enum':
    case 'subset':
    case 'lattice':
      return resolveEnumWireBijection(u, meta).renamed;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return typeHasRenamedWireEnum(u.elem, meta, seen);
    case 'result':
      return typeHasRenamedWireEnum(u.ok, meta, seen) || typeHasRenamedWireEnum(u.err, meta, seen);
    case 'map':
      return typeHasRenamedWireEnum(u.key, meta, seen) || typeHasRenamedWireEnum(u.value, meta, seen);
    case 'tuple':
      return u.elems.some(el => typeHasRenamedWireEnum(el, meta, seen));
    case 'record': {
      const key = `record:${u.area ?? ''}::${u.name ?? ''}`;
      if (u.area !== undefined && u.name !== undefined) {
        if (seen.has(key)) return false;
        seen.add(key);
      }
      for (const ft of u.fields.values()) {
        if (typeHasRenamedWireEnum(ft, meta, seen)) return true;
      }
      if (u.restField !== undefined) {
        if (typeHasRenamedWireEnum(u.restField.keyType, meta, seen)) return true;
        if (typeHasRenamedWireEnum(u.restField.valueType, meta, seen)) return true;
      }
      return false;
    }
    case 'union': {
      const key = `union:${u.area}::${u.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      for (const args of u.variants.values()) {
        if (args.some(a => typeHasRenamedWireEnum(a, meta, seen))) return true;
      }
      if (u.namedVariants !== undefined) {
        for (const fields of u.namedVariants.values()) {
          if (fields.some(f => typeHasRenamedWireEnum(f.type, meta, seen))) return true;
        }
      }
      return false;
    }
    default:
      return false;
  }
}
