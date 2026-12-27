/**
 * Alpha-renaming and canonical pattern/type key helpers shared by
 * `egraph-inline.ts` and `egraph-canon.ts`.
 */

import { formatSemType, unwrapType, type SemType } from '../types.ts';
import type { IrExpr, IrPat } from './types.ts';

/** Collects all pattern-bound variable names inside `pat`. */
export function collectPatBinders(pat: IrPat, out: Set<string>): void {
  switch (pat.kind) {
    case 'binder':
      out.add(pat.name);
      return;
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      collectPatBinders(pat.inner, out);
      return;
    case 'tuple':
      pat.elements.forEach(e => collectPatBinders(e, out));
      return;
    case 'record':
      pat.fieldPats.forEach(f => collectPatBinders(f.pattern, out));
      return;
    case 'variant':
      pat.args.forEach(a => collectPatBinders(a, out));
      return;
    case 'any_of':
      pat.items.forEach(i => collectPatBinders(i, out));
      return;
    default:
      return;
  }
}

/** Collects all free local variable names referenced in `expr` outside `bound`. */
export function collectFreeLocals(expr: IrExpr, bound: ReadonlySet<string>, out: Set<string>): void {
  const rec = (e: IrExpr, b = bound) => collectFreeLocals(e, b, out);
  const withBind = (names: readonly string[]): Set<string> => new Set([...bound, ...names]);
  switch (expr.kind) {
    case 'local':
      if (!bound.has(expr.name)) out.add(expr.name);
      return;
    case 'paren': rec(expr.inner); return;
    case 'labeled': rec(expr.expr); return;
    case 'field': case 'tuple_proj': rec(expr.target); return;
    case 'unary': rec(expr.operand); return;
    case 'binary': rec(expr.left); rec(expr.right); return;
    case 'if': rec(expr.cond); rec(expr.thenExpr); rec(expr.elseExpr); return;
    case 'let': rec(expr.value); rec(expr.body, withBind([expr.name])); return;
    case 'call': case 'builtin': expr.args.forEach(a => rec(a)); return;
    case 'list_lit': case 'set_lit': case 'tuple_lit': expr.elements.forEach(e => rec(e)); return;
    case 'record_lit': expr.fields.forEach(f => rec(f.value)); return;
    case 'record_update': rec(expr.target); expr.fields.forEach(f => rec(f.value)); return;
    case 'map_of':
      expr.entries.forEach(e => { rec(e.key); rec(e.value); });
      if (expr.comp !== undefined) {
        const sub = withBind([expr.comp.item]);
        rec(expr.comp.iter); rec(expr.comp.key, sub); rec(expr.comp.value, sub);
        if (expr.comp.where !== undefined) rec(expr.comp.where, sub);
      }
      return;
    case 'quantified': rec(expr.iter); rec(expr.body, withBind([expr.item])); return;
    case 'set_comp': case 'list_comp': {
      const sub = withBind([expr.item]);
      rec(expr.iter); rec(expr.expr, sub);
      if (expr.where !== undefined) rec(expr.where, sub);
      return;
    }
    case 'closure': rec(expr.roots); rec(expr.step, withBind([expr.item])); return;
    case 'terminal': rec(expr.start); rec(expr.step, withBind([expr.item])); return;
    case 'join_over': rec(expr.iter); rec(expr.body, withBind([expr.item])); return;
    case 'combinator': {
      const sub = withBind(expr.accParam !== undefined ? [expr.itemParam, expr.accParam] : [expr.itemParam]);
      rec(expr.list);
      if (expr.init !== undefined) rec(expr.init);
      rec(expr.body, sub);
      expr.sortKeys?.forEach(sk => rec(sk.expr, sub));
      return;
    }
    case 'match':
      rec(expr.scrutinee);
      expr.arms.forEach(arm => {
        const bs = new Set<string>();
        collectPatBinders(arm.pattern, bs);
        rec(arm.expr, new Set([...bound, ...bs]));
      });
      return;
    default: return;
  }
}

/** Collects all binder variable names declared anywhere inside `expr`. */
export function collectBoundLocals(expr: IrExpr, out: Set<string>): void {
  const rec = (e: IrExpr) => collectBoundLocals(e, out);
  switch (expr.kind) {
    case 'paren': rec(expr.inner); return;
    case 'labeled': rec(expr.expr); return;
    case 'field': case 'tuple_proj': rec(expr.target); return;
    case 'unary': rec(expr.operand); return;
    case 'binary': rec(expr.left); rec(expr.right); return;
    case 'if': rec(expr.cond); rec(expr.thenExpr); rec(expr.elseExpr); return;
    case 'let': out.add(expr.name); rec(expr.value); rec(expr.body); return;
    case 'call': case 'builtin': expr.args.forEach(rec); return;
    case 'list_lit': case 'set_lit': case 'tuple_lit': expr.elements.forEach(rec); return;
    case 'record_lit': expr.fields.forEach(f => rec(f.value)); return;
    case 'record_update': rec(expr.target); expr.fields.forEach(f => rec(f.value)); return;
    case 'map_of':
      expr.entries.forEach(e => { rec(e.key); rec(e.value); });
      if (expr.comp !== undefined) {
        out.add(expr.comp.item);
        rec(expr.comp.iter); rec(expr.comp.key); rec(expr.comp.value);
        if (expr.comp.where !== undefined) rec(expr.comp.where);
      }
      return;
    case 'quantified': out.add(expr.item); rec(expr.iter); rec(expr.body); return;
    case 'set_comp': case 'list_comp':
      out.add(expr.item); rec(expr.iter); rec(expr.expr);
      if (expr.where !== undefined) rec(expr.where);
      return;
    case 'closure': out.add(expr.item); rec(expr.roots); rec(expr.step); return;
    case 'terminal': out.add(expr.item); rec(expr.start); rec(expr.step); return;
    case 'join_over': out.add(expr.item); rec(expr.iter); rec(expr.body); return;
    case 'combinator':
      out.add(expr.itemParam);
      if (expr.accParam !== undefined) out.add(expr.accParam);
      rec(expr.list);
      if (expr.init !== undefined) rec(expr.init);
      rec(expr.body);
      expr.sortKeys?.forEach(sk => rec(sk.expr));
      return;
    case 'match':
      rec(expr.scrutinee);
      expr.arms.forEach(arm => { collectPatBinders(arm.pattern, out); rec(arm.expr); });
      return;
    default: return;
  }
}

/** Returns `true` if substituting `val` into `body` could capture any free local of `val`. */
export function wouldCaptureFreeVar(val: IrExpr, body: IrExpr): boolean {
  const free = new Set<string>();
  collectFreeLocals(val, new Set(), free);
  if (free.size === 0) return false;
  const bound = new Set<string>();
  collectBoundLocals(body, bound);
  for (const f of free) if (bound.has(f)) return true;
  return false;
}

function freshName(oldName: string, counter: { n: number }, avoid: ReadonlySet<string>): string {
  let candidate: string;
  do {
    candidate = `$inl_${counter.n++}_${oldName}`;
  } while (avoid.has(candidate));
  return candidate;
}

function renamePatBinders(pat: IrPat, armRename: ReadonlyMap<string, string>): IrPat {
  switch (pat.kind) {
    case 'binder': {
      const next = armRename.get(pat.name);
      return next !== undefined ? { ...pat, name: next } : pat;
    }
    case 'paren':
      return { ...pat, inner: renamePatBinders(pat.inner, armRename) };
    case 'some':
      return { ...pat, inner: renamePatBinders(pat.inner, armRename) };
    case 'ok':
      return { ...pat, inner: renamePatBinders(pat.inner, armRename) };
    case 'err':
      return { ...pat, inner: renamePatBinders(pat.inner, armRename) };
    case 'tuple':
      return { ...pat, elements: pat.elements.map(e => renamePatBinders(e, armRename)) };
    case 'record':
      return { ...pat, fieldPats: pat.fieldPats.map(f => ({ ...f, pattern: renamePatBinders(f.pattern, armRename) })) };
    case 'variant':
      return { ...pat, args: pat.args.map(a => renamePatBinders(a, armRename)) };
    case 'any_of':
      return { ...pat, items: pat.items.map(i => renamePatBinders(i, armRename)) };
    default:
      return pat;
  }
}

function alphaRenameInner(
  expr: IrExpr,
  rename: ReadonlyMap<string, string>,
  counter: { n: number },
  avoid: ReadonlySet<string>,
): IrExpr {
  const rec = (e: IrExpr, r = rename) => alphaRenameInner(e, r, counter, avoid);
  const extendOne = (name: string): { fresh: string; sub: Map<string, string> } => {
    const fresh = freshName(name, counter, avoid);
    const sub = new Map(rename);
    sub.set(name, fresh);
    return { fresh, sub };
  };
  switch (expr.kind) {
    case 'local': {
      const next = rename.get(expr.name);
      return next !== undefined ? { ...expr, name: next } : expr;
    }
    case 'paren': return { ...expr, inner: rec(expr.inner) };
    case 'labeled': return { ...expr, expr: rec(expr.expr) };
    case 'field': return { ...expr, target: rec(expr.target) };
    case 'tuple_proj': return { ...expr, target: rec(expr.target) };
    case 'unary': return { ...expr, operand: rec(expr.operand) };
    case 'binary': return { ...expr, left: rec(expr.left), right: rec(expr.right) };
    case 'if': return { ...expr, cond: rec(expr.cond), thenExpr: rec(expr.thenExpr), elseExpr: rec(expr.elseExpr) };
    case 'let': {
      const value = rec(expr.value);
      const { fresh, sub } = extendOne(expr.name);
      return { ...expr, name: fresh, value, body: rec(expr.body, sub) };
    }
    case 'call': return { ...expr, args: expr.args.map(a => rec(a)) };
    case 'builtin': return { ...expr, args: expr.args.map(a => rec(a)) };
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return { ...expr, elements: expr.elements.map(e => rec(e)) };
    case 'record_lit':
      return { ...expr, fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    case 'record_update':
      return { ...expr, target: rec(expr.target), fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    case 'map_of': {
      const entries = expr.entries.map(e => ({ ...e, key: rec(e.key), value: rec(e.value) }));
      if (expr.comp === undefined) return { ...expr, entries };
      const iter = rec(expr.comp.iter);
      const { fresh, sub } = extendOne(expr.comp.item);
      return {
        ...expr,
        entries,
        comp: {
          ...expr.comp,
          item: fresh,
          iter,
          key: rec(expr.comp.key, sub),
          value: rec(expr.comp.value, sub),
          ...(expr.comp.where !== undefined ? { where: rec(expr.comp.where, sub) } : {}),
        },
      };
    }
    case 'quantified': {
      const iter = rec(expr.iter);
      const { fresh, sub } = extendOne(expr.item);
      return { ...expr, item: fresh, iter, body: rec(expr.body, sub) };
    }
    case 'set_comp':
    case 'list_comp': {
      const iter = rec(expr.iter);
      const { fresh, sub } = extendOne(expr.item);
      return {
        ...expr,
        item: fresh,
        iter,
        expr: rec(expr.expr, sub),
        ...(expr.where !== undefined ? { where: rec(expr.where, sub) } : {}),
      };
    }
    case 'closure': {
      const roots = rec(expr.roots);
      const { fresh, sub } = extendOne(expr.item);
      return { ...expr, item: fresh, roots, step: rec(expr.step, sub) };
    }
    case 'terminal': {
      const start = rec(expr.start);
      const { fresh, sub } = extendOne(expr.item);
      return { ...expr, item: fresh, start, step: rec(expr.step, sub) };
    }
    case 'join_over': {
      const iter = rec(expr.iter);
      const { fresh, sub } = extendOne(expr.item);
      return { ...expr, item: fresh, iter, body: rec(expr.body, sub) };
    }
    case 'combinator': {
      const list = rec(expr.list);
      const init = expr.init !== undefined ? rec(expr.init) : undefined;
      const itemFresh = freshName(expr.itemParam, counter, avoid);
      const sub = new Map(rename);
      sub.set(expr.itemParam, itemFresh);
      let accFresh: string | undefined;
      if (expr.accParam !== undefined) {
        accFresh = freshName(expr.accParam, counter, avoid);
        sub.set(expr.accParam, accFresh);
      }
      return {
        ...expr,
        list,
        ...(init !== undefined ? { init } : {}),
        itemParam: itemFresh,
        ...(accFresh !== undefined ? { accParam: accFresh } : {}),
        body: rec(expr.body, sub),
        ...(expr.sortKeys !== undefined ? { sortKeys: expr.sortKeys.map(sk => ({ ...sk, expr: rec(sk.expr, sub) })) } : {}),
      };
    }
    case 'match':
      return {
        ...expr,
        scrutinee: rec(expr.scrutinee),
        arms: expr.arms.map(arm => {
          const bs = new Set<string>();
          collectPatBinders(arm.pattern, bs);
          if (bs.size === 0) return { ...arm, expr: rec(arm.expr) };
          const armRename = new Map<string, string>();
          const sub = new Map(rename);
          for (const b of bs) {
            const f = freshName(b, counter, avoid);
            armRename.set(b, f);
            sub.set(b, f);
          }
          return { ...arm, pattern: renamePatBinders(arm.pattern, armRename), expr: rec(arm.expr, sub) };
        }),
      };
    default:
      return expr;
  }
}

/** Alpha-renames all bound locals in `expr` to fresh `$inl_<n>_<old>` names disjoint from `avoid`. */
export function alphaRenameExprBinders(expr: IrExpr, counter: { n: number }, avoid: ReadonlySet<string>): IrExpr {
  return alphaRenameInner(expr, new Map(), counter, avoid);
}

/** Returns a deterministic structural key for a `SemType` used inside canonical pattern tags. */
export function subsetTypeKey(t: SemType): string {
  const u = unwrapType(t);
  if (u.kind === 'subset') {
    return `${u.parentEnum.area}::${u.parentEnum.name}:{${[...u.members].sort().join(',')}}`;
  }
  return formatSemType(t);
}

/**
 * Encodes an `IrPat` structurally for e-graph `match` arm tags, allocating fresh
 * `$b<n>` binders inside `subEnv` so alpha-equivalent arms match while distinct
 * patterns (variant names, tuples, records, subsets, literals) never collide.
 */
export function renderPatKey(
  pat: IrPat,
  subEnv: Map<string, string>,
  counter: { n: number },
  patBinders: Map<string, string> = new Map(),
): string {
  const rec = (p: IrPat) => renderPatKey(p, subEnv, counter, patBinders);
  switch (pat.kind) {
    case 'wildcard':
      return '_';
    case 'bool':
      return `bool:${pat.value}`;
    case 'none':
      return 'none';
    case 'in_subset':
      return `in_subset(${subsetTypeKey(pat.subset)})`;
    case 'binder': {
      let b = patBinders.get(pat.name);
      if (b === undefined) {
        b = `$b${counter.n++}`;
        patBinders.set(pat.name, b);
        subEnv.set(pat.name, b);
      }
      return pat.subset !== undefined ? `${b}:${subsetTypeKey(pat.subset)}` : b;
    }
    case 'some':
      return `some(${rec(pat.inner)})`;
    case 'ok':
      return `ok(${rec(pat.inner)})`;
    case 'err':
      return `err(${rec(pat.inner)})`;
    case 'set':
      return `set{${[...pat.items].sort().join(',')}}`;
    case 'tuple':
      return `tuple(${pat.elements.map(rec).join(',')})`;
    case 'record': {
      const sorted = [...pat.fieldPats].sort((a, b) => a.name.localeCompare(b.name));
      return `rec:${pat.typeName ?? ''}{${sorted.map(f => `${f.name}=${rec(f.pattern)}`).join(',')}}`;
    }
    case 'variant':
      return `var:${pat.typeName ?? ''}.${pat.variantName}(${pat.args.map(rec).join(',')})`;
    case 'any_of':
      return `any(${pat.items.map(rec).sort().join('|')})`;
    case 'paren':
      return rec(pat.inner);
  }
}

/** Counts raw AST/IR nodes in `expr` (peeling `paren`/`labeled`) before algebraic folding. */
export function rawIrExprSize(expr: IrExpr): number {
  const rec = rawIrExprSize;
  const sum = (xs: readonly IrExpr[]) => xs.reduce((acc, x) => acc + rec(x), 0);
  switch (expr.kind) {
    case 'paren': return rec(expr.inner);
    case 'labeled': return rec(expr.expr);
    case 'field': case 'tuple_proj': return 1 + rec(expr.target);
    case 'unary': return 1 + rec(expr.operand);
    case 'binary': return 1 + rec(expr.left) + rec(expr.right);
    case 'if': return 1 + rec(expr.cond) + rec(expr.thenExpr) + rec(expr.elseExpr);
    case 'let': return 1 + rec(expr.value) + rec(expr.body);
    case 'call': case 'builtin': return 1 + sum(expr.args);
    case 'list_lit': case 'set_lit': case 'tuple_lit': return 1 + sum(expr.elements);
    case 'record_lit': return 1 + expr.fields.reduce((acc, f) => acc + rec(f.value), 0);
    case 'record_update': return 1 + rec(expr.target) + expr.fields.reduce((acc, f) => acc + rec(f.value), 0);
    case 'map_of': {
      const es = expr.entries.reduce((acc, e) => acc + rec(e.key) + rec(e.value), 0);
      const c = expr.comp;
      return 1 + es + (c ? rec(c.key) + rec(c.value) + rec(c.iter) + (c.where ? rec(c.where) : 0) : 0);
    }
    case 'set_comp': case 'list_comp': return 1 + rec(expr.iter) + rec(expr.expr) + (expr.where ? rec(expr.where) : 0);
    case 'closure': return 1 + rec(expr.roots) + rec(expr.step);
    case 'terminal': return 1 + rec(expr.start) + rec(expr.step);
    case 'join_over': return 1 + rec(expr.iter) + rec(expr.body);
    case 'quantified': return 1 + rec(expr.iter) + rec(expr.body);
    case 'combinator':
      return 1 + rec(expr.list) + (expr.init ? rec(expr.init) : 0) + rec(expr.body) + (expr.sortKeys?.reduce((acc, k) => acc + rec(k.expr), 0) ?? 0);
    case 'match': return 1 + rec(expr.scrutinee) + expr.arms.reduce((acc, a) => acc + rec(a.expr), 0);
    case 'unit': case 'bool': case 'int': case 'decimal': case 'string': case 'none':
    case 'local': case 'self': case 'state_field': case 'unchanged_all':
    case 'ctor_ref': case 'type_ref': case 'unresolved': case 'hole':
      return 1;
  }
}
