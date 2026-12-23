import type { Expr, Outcome, Pattern } from './ast-expr.ts';

/**
 * Traverses an AST `Expr` in preorder, invoking `visit` on each node.
 * Returning `false` from `visit` skips recursion into that node's children.
 */
export function visitExpr(expr: Expr, visit: (node: Expr) => boolean | void): void {
  if (visit(expr) === false) return;
  switch (expr.kind) {
    case 'int':
    case 'decimal':
    case 'string':
    case 'bool':
    case 'unit':
    case 'none':
    case 'self':
    case 'unchanged_all':
    case 'state_field':
    case 'ref':
    case 'hole':
      return;
    case 'builtin':
      for (const arg of expr.args) visitExpr(arg, visit);
      return;
    case 'map_of':
      if (expr.comp !== undefined) {
        visitExpr(expr.comp.key, visit);
        visitExpr(expr.comp.value, visit);
        visitExpr(expr.comp.iter, visit);
        if (expr.comp.where !== undefined) visitExpr(expr.comp.where, visit);
        return;
      }
      for (const entry of expr.entries) {
        visitExpr(entry.key, visit);
        visitExpr(entry.value, visit);
      }
      return;
    case 'record_lit':
    case 'named_variant_lit':
      for (const field of expr.fields) visitExpr(field.value, visit);
      return;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const el of expr.elements) visitExpr(el, visit);
      return;
    case 'set_comp':
    case 'list_comp':
      visitExpr(expr.expr, visit);
      visitExpr(expr.iter, visit);
      if (expr.where !== undefined) visitExpr(expr.where, visit);
      return;
    case 'closure':
      visitExpr(expr.roots, visit);
      visitExpr(expr.step, visit);
      return;
    case 'terminal':
      visitExpr(expr.start, visit);
      visitExpr(expr.step, visit);
      return;
    case 'join_over':
      visitExpr(expr.iter, visit);
      visitExpr(expr.body, visit);
      return;
    case 'paren':
      visitExpr(expr.inner, visit);
      return;
    case 'field':
    case 'tuple_proj':
      visitExpr(expr.target, visit);
      return;
    case 'call':
      visitExpr(expr.callee, visit);
      for (const arg of expr.args) visitExpr(arg, visit);
      return;
    case 'with':
      visitExpr(expr.target, visit);
      for (const field of expr.fields) visitExpr(field.value, visit);
      return;
    case 'unary':
      visitExpr(expr.operand, visit);
      return;
    case 'labeled':
      visitExpr(expr.expr, visit);
      return;
    case 'binary':
      visitExpr(expr.left, visit);
      visitExpr(expr.right, visit);
      return;
    case 'quantified':
      visitExpr(expr.iter, visit);
      visitExpr(expr.body, visit);
      return;
    case 'if':
      visitExpr(expr.cond, visit);
      visitExpr(expr.thenExpr, visit);
      visitExpr(expr.elseExpr, visit);
      return;
    case 'let':
      visitExpr(expr.value, visit);
      visitExpr(expr.body, visit);
      return;
    case 'match':
      visitExpr(expr.scrutinee, visit);
      for (const arm of expr.arms) visitExpr(arm.expr, visit);
      return;
    case 'lambda':
      visitExpr(expr.body, visit);
      return;
    default: {
      const _exhaustive: never = expr;
      void _exhaustive;
    }
  }
}

/**
 * Traverses an AST `Outcome` (`OutcomeExpr | OutcomeHole`), visiting its inner
 * expression in preorder when present.
 */
export function visitOutcome(outcome: Outcome, visitExprFn: (node: Expr) => boolean | void): void {
  if (outcome.kind === 'expr') {
    visitExpr(outcome.expr, visitExprFn);
    return;
  }
  if (outcome.kind === 'hole') return;
  const _exhaustive: never = outcome;
  void _exhaustive;
}

/**
 * Traverses an AST `Pattern` in preorder, invoking `visit` on each node.
 * Returning `false` from `visit` skips recursion into nested sub-patterns.
 */
export function visitPattern(pattern: Pattern, visit: (node: Pattern) => boolean | void): void {
  if (visit(pattern) === false) return;
  switch (pattern.kind) {
    case 'wildcard':
    case 'in_subset':
    case 'bool':
    case 'none':
    case 'binder':
    case 'set':
      return;
    case 'paren':
    case 'some':
    case 'ok':
    case 'err':
      visitPattern(pattern.inner, visit);
      return;
    case 'record':
      for (const field of pattern.fields) visitPattern(field.pattern, visit);
      return;
    case 'tuple':
      for (const el of pattern.elements) visitPattern(el, visit);
      return;
    case 'variant':
      for (const arg of pattern.args) visitPattern(arg, visit);
      if (pattern.namedFields !== undefined) {
        for (const field of pattern.namedFields) visitPattern(field.pattern, visit);
      }
      return;
    case 'any_of':
      for (const item of pattern.items) visitPattern(item, visit);
      return;
    default: {
      const _exhaustive: never = pattern;
      void _exhaustive;
    }
  }
}
