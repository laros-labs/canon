import type { IrEffect, IrExpr, IrOutcome, IrPat } from './types.ts';

/**
 * Traverses a Core IR `IrExpr` in preorder, invoking `visit` on each node.
 * Returning `false` from `visit` skips recursion into that node's children.
 */
export function visitIrExpr(expr: IrExpr, visit: (node: IrExpr) => boolean | void): void {
  if (visit(expr) === false) return;
  switch (expr.kind) {
    case 'unit':
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'none':
    case 'local':
    case 'self':
    case 'state_field':
    case 'unchanged_all':
    case 'ctor_ref':
    case 'type_ref':
    case 'unresolved':
    case 'hole':
      return;
    case 'labeled':
      visitIrExpr(expr.expr, visit);
      return;
    case 'paren':
      visitIrExpr(expr.inner, visit);
      return;
    case 'field':
    case 'tuple_proj':
      visitIrExpr(expr.target, visit);
      return;
    case 'record_lit':
      for (const field of expr.fields) visitIrExpr(field.value, visit);
      return;
    case 'record_update':
      visitIrExpr(expr.target, visit);
      for (const field of expr.fields) visitIrExpr(field.value, visit);
      return;
    case 'set_lit':
    case 'list_lit':
    case 'tuple_lit':
      for (const el of expr.elements) visitIrExpr(el, visit);
      return;
    case 'map_of':
      if (expr.comp !== undefined) {
        visitIrExpr(expr.comp.key, visit);
        visitIrExpr(expr.comp.value, visit);
        visitIrExpr(expr.comp.iter, visit);
        if (expr.comp.where !== undefined) visitIrExpr(expr.comp.where, visit);
        return;
      }
      for (const entry of expr.entries) {
        visitIrExpr(entry.key, visit);
        visitIrExpr(entry.value, visit);
      }
      return;
    case 'set_comp':
    case 'list_comp':
      visitIrExpr(expr.expr, visit);
      visitIrExpr(expr.iter, visit);
      if (expr.where !== undefined) visitIrExpr(expr.where, visit);
      return;
    case 'closure':
      visitIrExpr(expr.roots, visit);
      visitIrExpr(expr.step, visit);
      return;
    case 'terminal':
      visitIrExpr(expr.start, visit);
      visitIrExpr(expr.step, visit);
      return;
    case 'join_over':
      visitIrExpr(expr.iter, visit);
      visitIrExpr(expr.body, visit);
      return;
    case 'quantified':
      visitIrExpr(expr.iter, visit);
      visitIrExpr(expr.body, visit);
      return;
    case 'unary':
      visitIrExpr(expr.operand, visit);
      return;
    case 'binary':
      visitIrExpr(expr.left, visit);
      visitIrExpr(expr.right, visit);
      return;
    case 'if':
      visitIrExpr(expr.cond, visit);
      visitIrExpr(expr.thenExpr, visit);
      visitIrExpr(expr.elseExpr, visit);
      return;
    case 'let':
      visitIrExpr(expr.value, visit);
      visitIrExpr(expr.body, visit);
      return;
    case 'match':
      visitIrExpr(expr.scrutinee, visit);
      for (const arm of expr.arms) visitIrExpr(arm.expr, visit);
      return;
    case 'builtin':
    case 'call':
      for (const arg of expr.args) visitIrExpr(arg, visit);
      return;
    case 'combinator':
      visitIrExpr(expr.list, visit);
      if (expr.init !== undefined) visitIrExpr(expr.init, visit);
      if (expr.sortKeys !== undefined) {
        for (const sk of expr.sortKeys) visitIrExpr(sk.expr, visit);
      } else {
        visitIrExpr(expr.body, visit);
      }
      return;
    default: {
      const _exhaustive: never = expr;
      void _exhaustive;
    }
  }
}

/**
 * Traverses a Core IR `IrOutcome` (`IrOutcomeExpr | IrOutcomeHole`), visiting
 * its inner expression in preorder when present.
 */
export function visitIrOutcome(outcome: IrOutcome, visit: (node: IrExpr) => boolean | void): void {
  if (outcome.kind === 'expr') {
    visitIrExpr(outcome.expr, visit);
    return;
  }
  if (outcome.kind === 'hole') return;
  const _exhaustive: never = outcome;
  void _exhaustive;
}

/**
 * Traverses a Core IR `IrEffect`, visiting its expressions and recursing into
 * nested `thenEffects`, `elseEffects`, and `effects` blocks.
 */
export function visitIrEffect(effect: IrEffect, visit: (node: IrExpr) => boolean | void): void {
  switch (effect.kind) {
    case 'assign_state':
    case 'assign_entity':
      visitIrExpr(effect.value, visit);
      return;
    case 'destroy':
    case 'hole':
      return;
    case 'block':
      for (const b of effect.bindings) visitIrExpr(b.value, visit);
      for (const stmt of effect.effects) visitIrEffect(stmt, visit);
      return;
    case 'if':
      visitIrExpr(effect.condition, visit);
      for (const stmt of effect.thenEffects) visitIrEffect(stmt, visit);
      if (effect.elseEffects !== undefined) {
        for (const stmt of effect.elseEffects) visitIrEffect(stmt, visit);
      }
      return;
    case 'for_each':
      if (effect.where !== undefined) visitIrExpr(effect.where, visit);
      for (const stmt of effect.effects) visitIrEffect(stmt, visit);
      return;
    case 'for_each_in':
      visitIrExpr(effect.iter, visit);
      for (const stmt of effect.effects) visitIrEffect(stmt, visit);
      return;
    case 'ghost_block':
      for (const stmt of effect.effects) visitIrEffect(stmt, visit);
      return;
    default: {
      const _exhaustive: never = effect;
      void _exhaustive;
    }
  }
}

/**
 * Traverses a Core IR `IrPat` in preorder, invoking `visit` on each node.
 * Returning `false` from `visit` skips recursion into nested sub-patterns.
 */
export function visitIrPat(pat: IrPat, visit: (node: IrPat) => boolean | void): void {
  if (visit(pat) === false) return;
  switch (pat.kind) {
    case 'wildcard':
    case 'bool':
    case 'none':
    case 'in_subset':
    case 'binder':
    case 'set':
      return;
    case 'some':
    case 'ok':
    case 'err':
    case 'paren':
      visitIrPat(pat.inner, visit);
      return;
    case 'record':
      for (const field of pat.fieldPats) visitIrPat(field.pattern, visit);
      return;
    case 'tuple':
      for (const el of pat.elements) visitIrPat(el, visit);
      return;
    case 'variant':
      for (const arg of pat.args) visitIrPat(arg, visit);
      return;
    case 'any_of':
      for (const item of pat.items) visitIrPat(item, visit);
      return;
    default: {
      const _exhaustive: never = pat;
      void _exhaustive;
    }
  }
}

/**
 * Traverses a sequence of Core IR `IrEffect` statements in preorder, invoking `onEffect`
 * on each effect node (returning `false` skips recursing into its nested child statements).
 */
export function visitIrEffectTree(effects: readonly IrEffect[], onEffect: (effect: IrEffect) => boolean | void): void {
  for (const eff of effects) {
    if (onEffect(eff) === false) continue;
    switch (eff.kind) {
      case 'block':
      case 'for_each':
      case 'for_each_in':
      case 'ghost_block':
        visitIrEffectTree(eff.effects, onEffect);
        break;
      case 'if':
        visitIrEffectTree(eff.thenEffects, onEffect);
        if (eff.elseEffects !== undefined) visitIrEffectTree(eff.elseEffects, onEffect);
        break;
      case 'assign_state':
      case 'assign_entity':
      case 'destroy':
      case 'hole':
        break;
      default: {
        const _exhaustive: never = eff;
        void _exhaustive;
      }
    }
  }
}
