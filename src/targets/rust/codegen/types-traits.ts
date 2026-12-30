/**
 * Rust Edition 2024 trait-derivability (`Copy`, `Default`), borrowed-parameter
 * classification (`&str`, `&[T]`, `&[u8]`, `&T`), and idiomatic rule function
 * naming (dropping Core's `fn_` / `fn_query_` prefixes locally for Rust).
 */

import { callableKey, typeKey, type QueryToEmit, type RuleToEmit } from '../../../core/ir/name-tables.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, rsSnakeName, type RsCompileContext } from './context.ts';
import { rsType } from './types-state.ts';

export type RsParamMode = 'val' | 'str' | 'slice' | 'bytes_slice' | 'ref';

/**
 * Returns `true` when the emitted Rust representation of `t` implements `Copy`.
 * Cycle-guarded over records, unions, and aliases; excludes recursive types and
 * records with a `restField` (`BTreeMap`).
 */
export function isCopyRsType(
  t: SemType,
  ctx: RsCompileContext,
  seen: Set<string> = new Set(),
): boolean {
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    if (ctx.recursiveTypes.has(k) || seen.has(k)) return false;
    seen.add(k);
    const res = isCopyRsType(t.base, ctx, seen);
    seen.delete(k);
    return res;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'timestamp':
    case 'duration':
    case 'enum':
    case 'subset':
    case 'lattice':
      return true;
    case 'refined':
      return u.base === 'int';
    case 'option':
      return isCopyRsType(u.elem, ctx, seen);
    case 'result':
      return isCopyRsType(u.ok, ctx, seen) && isCopyRsType(u.err, ctx, seen);
    case 'tuple':
      return u.elems.every(el => isCopyRsType(el, ctx, seen));
    case 'record': {
      if (u.restField !== undefined) return false;
      const k = u.name && u.area ? typeKey(u.area, u.name) : undefined;
      if (k !== undefined) {
        if (ctx.recursiveTypes.has(k) || seen.has(k)) return false;
        seen.add(k);
      }
      const ok = [...u.fields.values()].every(ft => isCopyRsType(ft, ctx, seen));
      if (k !== undefined) seen.delete(k);
      return ok;
    }
    case 'union': {
      const k = typeKey(u.area, u.name);
      if (ctx.recursiveTypes.has(k) || seen.has(k)) return false;
      seen.add(k);
      let ok = true;
      for (const args of u.variants.values()) {
        if (args.some(a => !isCopyRsType(a, ctx, seen))) { ok = false; break; }
      }
      if (ok && u.namedVariants) {
        for (const fields of u.namedVariants.values()) {
          if (fields.some(f => !isCopyRsType(f.type, ctx, seen))) { ok = false; break; }
        }
      }
      seen.delete(k);
      return ok;
    }
    default:
      // `string`, `bytes`, `atom`, `entity`, `list`, `set`, `map`, `interval`, `opaque`, `WireValue`
      return false;
  }
}

/**
 * Returns `true` when the emitted Rust representation of `t` implements `Default`.
 * Note: `Option<T>` always implements `Default` in Rust std regardless of `T`.
 */
export function typeSupportsDefault(
  t: SemType,
  ctx: RsCompileContext,
  seen: Set<string> = new Set(),
): boolean {
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    if (ctx.recursiveTypes.has(k) || seen.has(k)) return false;
    seen.add(k);
    const res = typeSupportsDefault(t.base, ctx, seen);
    seen.delete(k);
    return res;
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'refined':
    case 'string':
    case 'bytes':
    case 'atom':
    case 'entity':
    case 'option':
    case 'list':
    case 'set':
    case 'map':
      return true;
    case 'tuple':
      return u.elems.length <= 12 && u.elems.every(el => typeSupportsDefault(el, ctx, seen));
    case 'record': {
      const k = u.name && u.area ? typeKey(u.area, u.name) : undefined;
      if (k !== undefined) {
        if (ctx.recursiveTypes.has(k) || seen.has(k)) return false;
        seen.add(k);
      }
      const ok = [...u.fields.values()].every(ft => typeSupportsDefault(ft, ctx, seen));
      if (k !== undefined) seen.delete(k);
      return ok;
    }
    default:
      return false;
  }
}

function unwrapAliases(t: SemType): SemType {
  let cur = t;
  const seen = new WeakSet<object>();
  while (cur.kind === 'refined_alias' && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.base;
  }
  return unwrapType(cur);
}

/** Classifies how a read-only Rust parameter should be passed (`Copy` by value, else borrowed). */
export function classifyRsParamMode(t: SemType, ctx: RsCompileContext): RsParamMode {
  if (isCopyRsType(t, ctx)) return 'val';
  const u = unwrapAliases(t);
  if (u.kind === 'string' || u.kind === 'atom' || u.kind === 'entity' || (u.kind === 'refined' && u.base === 'string')) {
    return 'str';
  }
  if (u.kind === 'bytes') return 'bytes_slice';
  if (u.kind === 'list') return 'slice';
  return 'ref';
}

/** Renders the idiomatic borrowed/value Rust parameter type for a pure rule or query parameter. */
export function rsParamType(t: SemType, ctx: RsCompileContext): string {
  const mode = classifyRsParamMode(t, ctx);
  if (mode === 'val') return rsType(t, ctx);
  if (mode === 'str') return '&str';
  if (mode === 'bytes_slice') return '&[u8]';
  if (mode === 'slice') {
    const u = unwrapAliases(t);
    if (u.kind === 'list') return `&[${rsType(u.elem, ctx)}]`;
  }
  return `&${rsType(t, ctx)}`;
}

/**
 * Builds a Rust-local `callableKey -> fnName` map dropping Core's `fn_` / `fn_query_`
 * prefixes with Edition 2024 keyword escaping and deterministic collision disambiguation.
 */
export function buildRustRuleFnByKey(
  rulesToEmit: readonly RuleToEmit[],
  queriesToEmit: readonly QueryToEmit[],
  localAreaName: string,
  reservedNames?: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>(reservedNames ?? []);

  const alloc = (candidate: string): string => {
    let name = escapeRustIdent(candidate);
    if (!used.has(name)) {
      used.add(name);
      return name;
    }
    const base = name.startsWith('r#') ? name.slice(2) : name;
    let idx = 1;
    while (used.has(name)) {
      name = escapeRustIdent(`${base}_${idx++}`);
    }
    used.add(name);
    return name;
  };

  for (const r of rulesToEmit) {
    const key = callableKey(r.irRule.area, r.irRule.name);
    const snake = rsSnakeName(r.irRule.name).replace(/^r#/, '');
    if (r.irRule.area === localAreaName) {
      map.set(key, alloc(snake));
    } else {
      const areaSnake = rsSnakeName(r.irRule.area).replace(/^r#/, '');
      map.set(key, alloc(`${areaSnake}__${snake}`));
    }
  }

  for (const q of queriesToEmit) {
    const key = callableKey(q.irQuery.area, q.irQuery.name);
    const snake = rsSnakeName(q.irQuery.name).replace(/^r#/, '');
    if (q.irQuery.area === localAreaName) {
      const direct = escapeRustIdent(snake);
      map.set(key, used.has(direct) ? alloc(`query_${snake}`) : alloc(snake));
    } else {
      const areaSnake = rsSnakeName(q.irQuery.area).replace(/^r#/, '');
      map.set(key, alloc(`${areaSnake}__query_${snake}`));
    }
  }

  return map;
}

/**
 * Collects module-level function names emitted by `app-emitter.ts` (wire/JSON codecs,
 * refinement validators, view projectors/probes, and state/action/query entrypoints)
 * so unprefixed user rules never collide with generated helpers (`E0428`).
 */
export function collectGeneratedRsFnNames(
  areaStem: string,
  codecStems: Iterable<string>,
  viewNames: Iterable<string>,
): Set<string> {
  const out = new Set<string>([
    `create_initial_${areaStem}_state`,
    `can_run_${areaStem}_action`,
    `step_${areaStem}_action`,
    `check_${areaStem}_invariants`,
    `run_${areaStem}_query`,
    'decode_action_input',
    'decode_query_input',
  ]);
  for (const s of codecStems) {
    out.add(`from_wire_${s}`);
    out.add(`to_wire_${s}`);
    out.add(`from_json_${s}`);
    out.add(`to_json_${s}`);
    out.add(`wf_${s}`);
    out.add(`wf_${s}_at`);
    out.add(`_check_depth_${s}`);
  }
  for (const v of viewNames) {
    const vs = rsSnakeName(v).replace(/^r#/, '');
    out.add(`project_${vs}`);
    out.add(`to_wire_${vs}`);
    out.add(`from_wire_${vs}`);
    out.add(`to_json_${vs}`);
    out.add(`from_json_${vs}`);
    out.add(`check_view_2safety_${vs}`);
  }
  return out;
}
