import type { Expr } from '../ast.ts';
import { containsNeverType, lub, unwrapType, type SemType } from '../types.ts';
import type { IrExpr } from './types.ts';

/**
 * Returns the option-nesting depth of `t` (`0` for `error`/`never`, `1 + inner`
 * for `Option<inner>`, and `100` for any concrete non-option type).
 */
export function optionDepth(t: SemType): number {
  const u = unwrapType(t);
  return u.kind === 'error' || u.kind === 'never' ? 0 : u.kind === 'option' ? 1 + optionDepth(u.elem) : 100;
}

/**
 * Returns `true` when `t` is concrete and free of `error` and `never` types.
 */
export function isUsableType(t: SemType): boolean {
  return t.kind !== 'error' && t.kind !== 'never' && !containsNeverType(t);
}

/**
 * Unifies candidate `SemType`s: folds all `isUsableType` candidates via `lub`
 * (falling back to the first usable type if `lub` returns `null`), or picks the
 * candidate / `fallback` with maximum `optionDepth` when no candidate is usable.
 */
export function pickUnifiedType(types: readonly SemType[], fallback?: SemType): SemType {
  const usable = types.filter(isUsableType);
  if (usable.length > 0) {
    let acc = usable[0]!;
    for (let i = 1; i < usable.length; i++) {
      acc = lub(acc, usable[i]!) ?? acc;
    }
    return acc;
  }
  let best = fallback;
  let bestDepth = fallback !== undefined ? optionDepth(fallback) : 0;
  for (const t of types) {
    const d = optionDepth(t);
    if (d > bestDepth) {
      best = t;
      bestDepth = d;
    }
  }
  return best ?? types[0] ?? { kind: 'never' };
}

/**
 * Returns `true` if an expression lowered with type `t` should be re-lowered
 * using `target` as its expected type hint.
 */
export function needsRelower(t: SemType, target: SemType): boolean {
  return !isUsableType(t) && (isUsableType(target) || optionDepth(target) > optionDepth(t));
}

/**
 * Picks a unified type for `items` (unless `fixedType` is provided) and
 * re-lowers any item whose inferred type needs refinement via `relower`.
 */
export function unifyRelower<T>(
  items: readonly T[],
  getType: (item: T) => SemType,
  relower: (item: T, index: number, target: SemType) => T,
  fixedType: SemType | undefined,
  fallback?: SemType,
): { readonly type: SemType; readonly items: T[] } {
  const type = fixedType ?? pickUnifiedType(items.map(getType), fallback);
  return {
    type,
    items: items.map((item, i) => (needsRelower(getType(item), type) ? relower(item, i, type) : item)),
  };
}

/**
 * Lowers binary operands bidirectionally so usable or deeper-option types
 * propagate from either side to the other.
 */
export function unifyBinaryOperands(
  leftExpr: Expr,
  rightExpr: Expr,
  seedHint: SemType | undefined,
  lower: (e: Expr, hint?: SemType) => IrExpr,
): { readonly left: IrExpr; readonly right: IrExpr } {
  let left = lower(leftExpr, seedHint);
  let right: IrExpr;
  if (isUsableType(left.type)) {
    right = lower(rightExpr, left.type);
  } else {
    right = lower(rightExpr, seedHint);
    if (isUsableType(right.type) || optionDepth(right.type) > optionDepth(left.type)) {
      left = lower(leftExpr, right.type);
    } else if (optionDepth(left.type) > optionDepth(right.type)) {
      right = lower(rightExpr, left.type);
    }
  }
  return { left, right };
}
