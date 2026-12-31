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
import { isCopyRsType } from './types-traits.ts';

/** Strips balanced redundant outer parentheses from a rendered Rust expression (never strips tuple parens). */
export function stripOuterParens(code: string): string {
  let s = code.trim();
  while (s.length >= 2 && s.startsWith('(') && s.endsWith(')')) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let quote: '"' | "'" | undefined;
    let balanced = true;
    let hasTopComma = false;
    for (let i = 0; i < s.length - 1; i++) {
      const ch = s[i]!;
      if (quote !== undefined) {
        if (ch === '\\') { i++; continue; }
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === '"') { quote = '"'; continue; }
      if (ch === "'") {
        // Distinguish char literal `'x'` / `'\n'` from lifetime `'a`.
        if (s[i + 1] === '\\' || (s[i + 2] === "'")) { quote = "'"; continue; }
      }
      if (ch === '(') paren++;
      else if (ch === ')') {
        paren--;
        if (paren === 0) { balanced = false; break; }
      } else if (ch === '[') bracket++;
      else if (ch === ']') bracket--;
      else if (ch === '{') brace++;
      else if (ch === '}') brace--;
      else if (ch === ',' && paren === 1 && bracket === 0 && brace === 0) {
        hasTopComma = true;
      }
    }
    if (!balanced || hasTopComma) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

/** Returns `true` when `code` is a simple atomic/postfix Rust expression safe as a method receiver without parens. */
export function isSimpleReceiver(code: string): boolean {
  const s = code.trim();
  if (/^(?:r#)?[A-Za-z_][A-Za-z0-9_]*(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+))*$/.test(s)) return true;
  if (/^"(?:\\.|[^"\\])*"$/.test(s)) return true;
  return false;
}

/** Wraps `code` in parens only when it is not a simple postfix/identifier receiver. */
export function wrapReceiver(code: string): string {
  const s = stripOuterParens(code);
  return isSimpleReceiver(s) ? s : `(${s})`;
}

/** Returns the borrow mode of `expr` if it is a direct local reference to a borrowed parameter. */
export function getBorrowedParamMode(
  expr: IrExpr,
  ctx: RsCompileContext,
): 'str' | 'slice' | 'bytes_slice' | 'ref' | undefined {
  const e = unwrapParensLabels(expr);
  if (e.kind !== 'local' || !ctx.borrowedParams) return undefined;
  const rsName = ctx.vars.get(e.name) ?? escapeRustIdent(e.name);
  return ctx.borrowedParams.get(rsName);
}

/** Wraps an expression as a shared reference `&...` without double-referencing borrowed params. */
export function emitRefRustExpr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  const e = unwrapParensLabels(expr);
  if (e.kind === 'string') return emit(e, ctx).replace(/\.to_string\(\)$/, '');
  const mode = getBorrowedParamMode(e, ctx);
  if (mode !== undefined) return emit(e, ctx);
  const rendered = stripOuterParens(emit(e, ctx));
  return isSimpleReceiver(rendered) ? `&${rendered}` : `&(${rendered})`;
}

/** Emits a `local` expression as a dereferenced owned value when needed, else directly. */
export function emitBorrowedArgForMode(
  expr: IrExpr,
  mode: 'val' | 'str' | 'slice' | 'bytes_slice' | 'ref',
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  if (mode === 'val') return emitOwnedRustExpr(expr, emit, ctx);
  const e = unwrapParensLabels(expr);
  if (mode === 'str' && e.kind === 'string') {
    return emit(e, ctx).replace(/\.to_string\(\)$/, '');
  }
  const existing = getBorrowedParamMode(e, ctx);
  if (existing !== undefined) {
    // Borrowed `&str` / `&[T]` / `&[u8]` / `&T` passes directly to a matching borrowed parameter.
    if (existing === mode) return emit(e, ctx);
    // If passing `&String` where `&str` is expected, Rust auto-derefs `&x`; otherwise pass directly.
    return emit(e, ctx);
  }
  const rendered = stripOuterParens(emit(e, ctx));
  return isSimpleReceiver(rendered) ? `&${rendered}` : `&(${rendered})`;
}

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

/** Returns `true` when `expr` references the local variable `name` (conservatively true on unknown nodes). */
export function irExprMentionsLocal(expr: IrExpr | undefined, name: string): boolean {
  if (!expr) return false;
  const target = new Set<object>();
  const walk = (node: unknown): boolean => {
    if (node === null || typeof node !== 'object') return false;
    if (target.has(node as object)) return false;
    target.add(node as object);
    if (Array.isArray(node)) return node.some(walk);
    const rec = node as Record<string, unknown>;
    if (rec.kind === 'local' && rec.name === name) return true;
    if ((rec.kind === 'assign_entity' || rec.kind === 'destroy') && rec.targetVar === name) return true;
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'span' || k === 'type' || k === 'itemType' || k === 'elemType' || k === 'keyType' || k === 'accType') continue;
      if (walk(v)) return true;
    }
    return false;
  };
  return walk(expr);
}

/** Runs `fn` with a single local binding (and optional borrow mode) temporarily scoped in `ctx`. */
export function withRsScopedVar<T>(
  ctx: RsCompileContext,
  rawName: string,
  rustName: string,
  varType: SemType | undefined,
  borrowMode: 'str' | 'slice' | 'bytes_slice' | 'ref' | undefined,
  fn: () => T,
): T {
  const prevV = ctx.vars.get(rawName);
  const prevT = ctx.varTypes.get(rawName);
  const prevB = ctx.borrowedParams?.get(rustName);
  ctx.vars.set(rawName, rustName);
  if (varType !== undefined) ctx.varTypes.set(rawName, varType);
  if (ctx.borrowedParams) {
    const bm = ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
    if (borrowMode !== undefined) bm.set(rustName, borrowMode);
    else bm.delete(rustName);
  }
  try {
    return fn();
  } finally {
    if (prevV === undefined) ctx.vars.delete(rawName);
    else ctx.vars.set(rawName, prevV);
    if (prevT === undefined) ctx.varTypes.delete(rawName);
    else ctx.varTypes.set(rawName, prevT);
    if (ctx.borrowedParams) {
      const bm = ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
      if (prevB === undefined) bm.delete(rustName);
      else bm.set(rustName, prevB);
    }
  }
}

/** Formats a binding variable name, prefixing `_` when unused in `body`. */
export function rsBinderForBody(rawName: string, body: IrExpr | undefined, body2?: IrExpr | undefined): string {
  const ident = escapeRustIdent(rawName);
  if (irExprMentionsLocal(body, rawName) || irExprMentionsLocal(body2, rawName)) return ident;
  const bare = ident.startsWith('r#') ? ident.slice(2) : ident;
  return bare.startsWith('_') ? bare : `_${bare}`;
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
    const isUsed = (rawName: string): boolean => irExprMentionsLocal(arm.expr, rawName);
    for (const compiled of compileRustPatAlts(arm.pattern, ctx, isUsed)) {
      const saved = new Map<string, string | undefined>();
      const savedBorrowed = ctx.borrowedParams ? new Map(ctx.borrowedParams) : undefined;
      for (let bi = 0; bi < compiled.bindings.length; bi++) {
        const rustB = compiled.bindings[bi]!;
        const rawB = compiled.rawBindings?.[bi] ?? (rustB.startsWith('r#') ? rustB.slice(2) : rustB);
        saved.set(rawB, ctx.vars.get(rawB));
        ctx.vars.set(rawB, rustB);
        if (ctx.borrowedParams) (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).delete(rustB);
      }
      const body = stripOuterParens(emitArmBody(arm.expr, ctx));
      for (const [rawB, prev] of saved) {
        if (prev === undefined) ctx.vars.delete(rawB);
        else ctx.vars.set(rawB, prev);
      }
      if (savedBorrowed && ctx.borrowedParams) {
        const bm = ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>;
        bm.clear();
        for (const [k, v] of savedBorrowed) bm.set(k, v);
      }
      const unboxList = (compiled.unboxBindings ?? []).map(u => `let ${u.name} = (*${u.tmp}).clone();`);
      const guard = compiled.guard ? ` if ${compiled.guard}` : '';
      if (unboxList.length > 0) {
        arms.push(`    ${compiled.pattern}${guard} => { ${unboxList.join(' ')} ${body} },`);
      } else {
        arms.push(`    ${compiled.pattern}${guard} => ${body},`);
      }
    }
  }
  return `match ${stripOuterParens(scrut)} {\n${arms.join('\n')}\n}`;
}

/**
 * Emits `expr` as an owned Rust value, omitting `.clone()` on `Copy` types,
 * converting borrowed params (`&str` -> `.to_string()`, `&[T]` -> `.to_vec()`,
 * `&T` -> `.clone()`), and recursively unwrapping `paren`, `labeled`, `if`,
 * `let`, and `match`.
 */
export function emitOwnedRustExpr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  switch (expr.kind) {
    case 'paren':
      return emitOwnedRustExpr(expr.inner, emit, ctx);
    case 'labeled':
      return emitOwnedRustExpr(expr.expr, emit, ctx);
    case 'local': {
      const code = emit(expr, ctx);
      const bMode = ctx.borrowedParams?.get(code);
      if (bMode === 'str') return `${code}.to_string()`;
      if (bMode === 'slice' || bMode === 'bytes_slice') return `${code}.to_vec()`;
      if (bMode === 'ref') return `${code}.clone()`;
      return isCopyRsType(expr.type, ctx) ? code : `${code}.clone()`;
    }
    case 'state_field':
    case 'self':
    case 'tuple_proj': {
      const code = emit(expr, ctx);
      if (isCopyRsType(expr.type, ctx)) return code;
      return `${wrapReceiver(code)}.clone()`;
    }
    case 'if':
      return `if ${stripOuterParens(emit(expr.cond, ctx))} { ${stripOuterParens(emitOwnedRustExpr(expr.thenExpr, emit, ctx))} } else { ${stripOuterParens(emitOwnedRustExpr(expr.elseExpr, emit, ctx))} }`;
    case 'let': {
      const name = escapeRustIdent(expr.name);
      const val = stripOuterParens(emitOwnedRustExpr(expr.value, emit, ctx));
      const prev = ctx.vars.get(expr.name);
      const prevB = ctx.borrowedParams?.get(name);
      ctx.vars.set(expr.name, name);
      if (prevB !== undefined && ctx.borrowedParams) {
        (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).delete(name);
      }
      const body = stripOuterParens(emitOwnedRustExpr(expr.body, emit, ctx));
      if (prev === undefined) ctx.vars.delete(expr.name);
      else ctx.vars.set(expr.name, prev);
      if (prevB !== undefined && ctx.borrowedParams) {
        (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).set(name, prevB);
      }
      return `{ let ${name} = ${val}; ${body} }`;
    }
    case 'match':
      return emitRustMatchExpr(expr, emit, (body, c) => emitOwnedRustExpr(body, emit, c), ctx);
    default:
      return emit(expr, ctx);
  }
}
