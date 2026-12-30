/**
 * Shared Rust ownership, empty-type concreteness, and match-arm helpers.
 *
 * Ensures move-prone IR expressions (`local`, `state_field`, `self`, `tuple_proj`,
 * and leaf arms of `paren`/`labeled`/`if`/`let`/`match`) are cloned when an owned
 * value is required, preventing `E0382`/`E0507` across emitters.
 */

import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, type RsCompileContext } from './context.ts';
import { compileRustPatAlts } from './patterns.ts';

/** Strips transparent `paren` and `labeled` wrappers. */
export function unwrapParensLabels(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  return cur;
}

/**
 * Returns `true` when `t` contains no `never` or `error` type arguments
 * anywhere inside it, so emitting a Rust turbofish never injects `WireValue`
 * for an unconstrained type parameter.
 */
export function isConcreteRsType(t: SemType, seen: WeakSet<object> = new WeakSet()): boolean {
  if (seen.has(t)) return true;
  seen.add(t);
  const u = unwrapType(t);
  switch (u.kind) {
    case 'never':
    case 'error':
      return false;
    case 'option':
    case 'list':
    case 'set':
    case 'interval':
      return isConcreteRsType(u.elem, seen);
    case 'map':
      return isConcreteRsType(u.key, seen) && isConcreteRsType(u.value, seen);
    case 'result':
      return isConcreteRsType(u.ok, seen) && isConcreteRsType(u.err, seen);
    case 'tuple':
      return u.elems.every(el => isConcreteRsType(el, seen));
    default:
      return true;
  }
}

/** Emits `BTreeMap::<K, V>::new()` when `mapType` is concrete, else `BTreeMap::new()`. */
export function emitEmptyMapExpr(
  mapType: SemType | undefined,
  renderType: (t: SemType, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  if (mapType !== undefined) {
    const u = unwrapType(mapType);
    if (u.kind === 'map' && isConcreteRsType(u.key) && isConcreteRsType(u.value)) {
      return `BTreeMap::<${renderType(u.key, ctx)}, ${renderType(u.value, ctx)}>::new()`;
    }
  }
  return 'BTreeMap::new()';
}

/** Returns `'map' | 'set' | 'vec'` when `expr` is an unconstrained empty collection literal/view. */
export function isUnconstrainedEmptyCollection(expr: IrExpr): 'map' | 'set' | 'vec' | undefined {
  const e = unwrapParensLabels(expr);
  if (isUnconstrainedMapEmpty(e)) return 'map';
  if (e.kind === 'list_lit' && e.elements.length === 0) {
    const u = unwrapType(e.type);
    if (u.kind === 'list' && !isConcreteRsType(u.elem)) return 'vec';
  }
  if (e.kind === 'set_lit' && e.elements.length === 0) {
    const u = unwrapType(e.type);
    if (u.kind === 'set' && !isConcreteRsType(u.elem)) return 'set';
  }
  const name =
    e.kind === 'builtin'
      ? e.name
      : e.kind === 'call' && e.target.kind === 'builtin'
        ? e.target.name
        : undefined;
  const args = e.kind === 'builtin' || e.kind === 'call' ? e.args : undefined;
  if (args?.length === 1 && isUnconstrainedMapEmpty(args[0]!)) {
    if (name === 'keys' || name === 'values') return 'set';
    if (name === 'entries') return 'vec';
  }
  if (args?.length === 1 && (name === 'to_set' || name === 'to_list')) {
    const inner = isUnconstrainedEmptyCollection(args[0]!);
    if (inner === 'vec' || inner === 'set') return name === 'to_set' ? 'set' : 'vec';
  }
  if (args?.length === 1 && (name === 'flatten' || name === 'union_all')) {
    const inner = isUnconstrainedEmptyCollection(args[0]!);
    if (inner !== undefined) return name === 'union_all' ? 'set' : 'vec';
  }
  if (args?.length === 2 && name === 'list_take') {
    if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') return 'vec';
  }
  if (args?.length === 3 && name === 'slice') {
    if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') return 'vec';
  }
  if (args?.length === 2 && name === 'concat') {
    if (isUnconstrainedEmptyCollection(args[0]!) === 'vec' && isUnconstrainedEmptyCollection(args[1]!) === 'vec') return 'vec';
  }
  if (args?.length === 2 && (name === 'union' || name === 'intersect' || name === 'diff')) {
    if (isUnconstrainedEmptyCollection(args[0]!) === 'set' && isUnconstrainedEmptyCollection(args[1]!) === 'set') return 'set';
  }
  return undefined;
}

/** Returns `true` when `expr` is an unconstrained `map_empty()` or empty `map_of([])`. */
export function isUnconstrainedMapEmpty(expr: IrExpr): boolean {
  const e = unwrapParensLabels(expr);
  const isEmpty =
    (e.kind === 'builtin' && e.name === 'map_empty') ||
    (e.kind === 'call' && e.target.kind === 'builtin' && e.target.name === 'map_empty') ||
    (e.kind === 'map_of' && e.entries.length === 0 && e.comp === undefined);
  if (!isEmpty) return false;
  const u = unwrapType(e.type);
  return u.kind === 'map' && (!isConcreteRsType(u.key) || !isConcreteRsType(u.value));
}

/** Returns `true` when `expr` is an unconstrained `none` or `first`/`last`/`nth` over an unconstrained `[]`. */
export function isUnconstrainedEmptyOption(expr: IrExpr): boolean {
  const e = unwrapParensLabels(expr);
  const isNone =
    e.kind === 'none' ||
    (e.kind === 'builtin' && e.name === 'none') ||
    (e.kind === 'call' && e.target.kind === 'builtin' && e.target.name === 'none');
  if (isNone) {
    const u = unwrapType(e.type);
    return u.kind !== 'option' || !isConcreteRsType(u.elem);
  }
  const name =
    e.kind === 'builtin'
      ? e.name
      : e.kind === 'call' && e.target.kind === 'builtin'
        ? e.target.name
        : undefined;
  const args = e.kind === 'builtin' || e.kind === 'call' ? e.args : undefined;
  if ((name === 'first' || name === 'last' || name === 'nth') && args && args.length >= 1) {
    return isUnconstrainedEmptyCollection(args[0]!) === 'vec';
  }
  return false;
}

/** Emits a `match` expression, expanding `any_of` alternatives that carry guards or unbox bindings. */
export function emitRustMatchExpr(
  expr: Extract<IrExpr, { readonly kind: 'match' }>,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  emitArmBody: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  const scrut = emitOwnedRustExpr(expr.scrutinee, emit, ctx);
  const arms: string[] = [];
  for (const arm of expr.arms) {
    for (const compiled of compileRustPatAlts(arm.pattern, ctx)) {
      const saved = new Map<string, string | undefined>();
      for (const b of compiled.bindings) {
        saved.set(b, ctx.vars.get(b));
        ctx.vars.set(b, b);
      }
      const body = emitArmBody(arm.expr, ctx);
      for (const [b, prev] of saved) {
        if (prev === undefined) ctx.vars.delete(b);
        else ctx.vars.set(b, prev);
      }
      const unboxStmts = (compiled.unboxBindings ?? []).map(u => `let ${u.name} = (*${u.tmp}).clone();`).join(' ');
      const guard = compiled.guard ? ` if ${compiled.guard}` : '';
      arms.push(`${compiled.pattern}${guard} => { ${unboxStmts} ${body} },`);
    }
  }
  return `match ${scrut} { ${arms.join(' ')} }`;
}

/**
 * Emits `expr` as an owned Rust value, cloning move-prone leaf references
 * (`local`, `state_field`, `self`, `tuple_proj`) and recursively unwrapping
 * `paren`, `labeled`, `if`, `let`, and `match`.
 */
export function emitOwnedRustExpr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  switch (expr.kind) {
    case 'paren':
      return `(${emitOwnedRustExpr(expr.inner, emit, ctx)})`;
    case 'labeled':
      return emitOwnedRustExpr(expr.expr, emit, ctx);
    case 'local':
    case 'state_field':
    case 'self':
    case 'tuple_proj':
      return `(${emit(expr, ctx)}).clone()`;
    case 'if':
      return `if ${emit(expr.cond, ctx)} { ${emitOwnedRustExpr(expr.thenExpr, emit, ctx)} } else { ${emitOwnedRustExpr(expr.elseExpr, emit, ctx)} }`;
    case 'let': {
      const name = escapeRustIdent(expr.name);
      const val = emitOwnedRustExpr(expr.value, emit, ctx);
      const prev = ctx.vars.get(expr.name);
      ctx.vars.set(expr.name, name);
      const body = emitOwnedRustExpr(expr.body, emit, ctx);
      if (prev === undefined) ctx.vars.delete(expr.name);
      else ctx.vars.set(expr.name, prev);
      return `{ let ${name} = ${val}; ${body} }`;
    }
    case 'match':
      return emitRustMatchExpr(expr, emit, (body, c) => emitOwnedRustExpr(body, emit, c), ctx);
    default:
      return emit(expr, ctx);
  }
}
