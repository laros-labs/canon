/**
 * Tarjan SCC recursion analysis (`Box<T>` indirection) and `Ord`/`Eq`/`Hash`
 * derivability helpers for Rust Edition 2024 type declarations.
 */

import { typeKey, type OrderedTypeEntry } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import type { RsCompileContext } from './context.ts';

function collectDirectNominalDeps(t: SemType, out: Set<string>, seen: WeakSet<object> = new WeakSet()): void {
  if (seen.has(t)) return;
  seen.add(t);
  if (t.kind === 'refined_alias') {
    out.add(typeKey(t.area, t.name));
    return;
  }
  const u = unwrapType(t);
  if (u !== t && seen.has(u)) return;
  if (u !== t) seen.add(u);
  if (u.kind === 'record' && u.name !== undefined && u.area !== undefined) {
    out.add(typeKey(u.area, u.name));
  } else if (u.kind === 'union') {
    out.add(typeKey(u.area, u.name));
  } else if (u.kind === 'option' || u.kind === 'interval') {
    collectDirectNominalDeps(u.elem, out, seen);
  } else if (u.kind === 'tuple') {
    for (const el of u.elems) collectDirectNominalDeps(el, out, seen);
  } else if (u.kind === 'result') {
    collectDirectNominalDeps(u.ok, out, seen);
    collectDirectNominalDeps(u.err, out, seen);
  }
}

/**
 * Computes Tarjan SCCs over nominal record/union/alias types and returns:
 * - `recursiveTypes`: type keys belonging to any cycle of size >= 1
 * - `recursiveEdgeKeys`: `"srcKey->dstKey"` edges that must be boxed (`Box<T>`)
 */
export function findRecursiveTypes(orderedTypes: readonly OrderedTypeEntry[]): {
  readonly recursiveTypes: Set<string>;
  readonly recursiveEdgeKeys: Set<string>;
} {
  const known = new Set(orderedTypes.map(t => t.key));
  const adj = new Map<string, string[]>();
  for (const td of orderedTypes) {
    const deps = new Set<string>();
    const u = unwrapType(td.semType);
    if (u.kind === 'record') {
      for (const ft of u.fields.values()) collectDirectNominalDeps(ft, deps);
      if (u.restField !== undefined) collectDirectNominalDeps(u.restField.valueType, deps);
    } else if (u.kind === 'union') {
      for (const args of u.variants.values()) {
        for (const arg of args) collectDirectNominalDeps(arg, deps);
      }
      if (u.namedVariants !== undefined) {
        for (const fields of u.namedVariants.values()) {
          for (const f of fields) collectDirectNominalDeps(f.type, deps);
        }
      }
    } else if (td.semType.kind === 'refined_alias') {
      collectDirectNominalDeps(td.semType.base, deps);
    }
    adj.set(
      td.key,
      [...deps].filter(d => known.has(d)),
    );
  }

  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const recursiveTypes = new Set<string>();
  const sccOf = new Map<string, number>();
  let sccId = 0;

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        sccOf.set(w, sccId);
        if (w === v) break;
      }
      sccId++;
      if (comp.length > 1 || (comp.length === 1 && (adj.get(v) ?? []).includes(v))) {
        for (const k of comp) recursiveTypes.add(k);
      }
    }
  };

  for (const td of orderedTypes) {
    if (!indices.has(td.key)) strongConnect(td.key);
  }

  const recursiveEdgeKeys = new Set<string>();
  for (const [src, targets] of adj) {
    for (const dst of targets) {
      if (sccOf.get(src) !== undefined && sccOf.get(src) === sccOf.get(dst) && recursiveTypes.has(src)) {
        recursiveEdgeKeys.add(`${src}->${dst}`);
      }
    }
  }
  return { recursiveTypes, recursiveEdgeKeys };
}

/** Returns true if a direct reference from `ownerKey` to `target` must be wrapped in `Box<T>`. */
export function needsBoxForEdge(ctx: RsCompileContext, ownerKey: string | undefined, target: SemType): boolean {
  if (!ownerKey) return false;
  const u = unwrapType(target);
  let dstKey: string | undefined;
  if (target.kind === 'refined_alias') dstKey = typeKey(target.area, target.name);
  else if (u.kind === 'record' && u.name && u.area) dstKey = typeKey(u.area, u.name);
  else if (u.kind === 'union') dstKey = typeKey(u.area, u.name);
  if (!dstKey) return false;
  return ctx.recursiveEdgeKeys.has(`${ownerKey}->${dstKey}`);
}

/** Returns whether a type can derive `Ord`/`Eq`/`Hash` cleanly. */
export function typeSupportsOrd(t: SemType, seen: WeakSet<object> = new WeakSet()): boolean {
  if (seen.has(t)) return true;
  seen.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'refined':
    case 'decimal':
    case 'string':
    case 'atom':
    case 'entity':
    case 'timestamp':
    case 'duration':
    case 'enum':
    case 'subset':
    case 'lattice':
      return true;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return typeSupportsOrd(u.elem, seen);
    case 'map':
      return typeSupportsOrd(u.key, seen) && typeSupportsOrd(u.value, seen);
    case 'tuple':
      return u.elems.every(el => typeSupportsOrd(el, seen));
    case 'result':
      return typeSupportsOrd(u.ok, seen) && typeSupportsOrd(u.err, seen);
    case 'record': {
      if (!u.name || !u.area) return false; // lowers to WireValue
      const restOk =
        u.restField === undefined ||
        (typeSupportsOrd(u.restField.keyType, seen) && typeSupportsOrd(u.restField.valueType, seen));
      return restOk && [...u.fields.values()].every(ft => typeSupportsOrd(ft, seen));
    }
    case 'union': {
      for (const args of u.variants.values()) {
        if (args.some(a => !typeSupportsOrd(a, seen))) return false;
      }
      if (u.namedVariants) {
        for (const fields of u.namedVariants.values()) {
          if (fields.some(f => !typeSupportsOrd(f.type, seen))) return false;
        }
      }
      return true;
    }
    default:
      // `error`, `any_result`, `opaque`, etc. lower to `WireValue` (no Eq/Ord/Hash).
      return false;
  }
}
