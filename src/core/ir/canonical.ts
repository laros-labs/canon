import type { Expr } from '../ast.ts';
import { extractConstInt, type AreaEnv, type ProgramEnv } from '../env.ts';
import { compareCodePoints } from '../tokens.ts';
import { unwrapType, type SemType } from '../types.ts';

const DEFAULT_INT_MIN = -1_000_000n;
const DEFAULT_INT_MAX = 1_000_000n;

/**
 * Truncating integer division matching Canon / TypeScript bigint semantics.
 */
export function divInt(a: bigint, b: bigint): bigint {
  if (b === 0n) {
    throw new Error('Integer division by zero.');
  }
  return a / b;
}

/**
 * Integer remainder retaining the dividend sign, matching Canon semantics.
 */
export function modInt(a: bigint, b: bigint): bigint {
  if (b === 0n) {
    throw new Error('Integer modulo by zero.');
  }
  return a % b;
}

/**
 * Returns `true` if `t` contains any inline refinement or `refined_alias`
 * (including `List` length bounds) requiring runtime validation.
 */
export function hasRefinement(t: SemType, visited: Set<SemType> = new Set()): boolean {
  if (visited.has(t)) return false;
  visited.add(t);
  switch (t.kind) {
    case 'refined':
    case 'refined_alias':
    case 'decimal':
    case 'interval':
      return true;
    case 'option':
    case 'set':
      return hasRefinement(t.elem, visited);
    case 'list':
      return t.lenBounds !== undefined || hasRefinement(t.elem, visited);
    case 'result':
      return hasRefinement(t.ok, visited) || hasRefinement(t.err, visited);
    case 'map':
      return hasRefinement(t.key, visited) || hasRefinement(t.value, visited);
    case 'record':
      if (t.where !== undefined) return true;
      for (const ft of t.fields.values()) {
        if (hasRefinement(ft, visited)) return true;
      }
      return false;
    case 'tuple':
      return t.elems.some(el => hasRefinement(el, visited));
    case 'union':
      for (const args of t.variants.values()) {
        for (const at of args) {
          if (hasRefinement(at, visited)) return true;
        }
      }
      return false;
    default:
      return false;
  }
}

/**
 * Returns `true` when `Option<elem>` must be boxed (`{ tag: 'some' | 'none' }`)
 * in TypeScript representations because `elem` unwraps to `option` or `unit`.
 */
export function needsBoxedOption(elem: SemType): boolean {
  const u = unwrapType(elem);
  return u.kind === 'option' || u.kind === 'unit';
}

function unwrapParens(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function isSelfExpr(e: Expr): boolean {
  const u = unwrapParens(e);
  if (u.kind === 'self') return true;
  return (
    u.kind === 'call' &&
    u.callee.kind === 'ref' &&
    u.callee.name.segments.length === 1 &&
    u.callee.name.segments[0]!.name === 'ticks_of' &&
    u.args.length === 1 &&
    unwrapParens(u.args[0]!).kind === 'self'
  );
}

function extractConstBoundInt(e: Expr): number | null {
  const n = extractConstInt(e);
  if (n !== null) return n;
  const u = unwrapParens(e);
  if (
    u.kind === 'call' &&
    u.callee.kind === 'ref' &&
    u.callee.name.segments.length === 1 &&
    (u.callee.name.segments[0]!.name === 'timestamp_of' || u.callee.name.segments[0]!.name === 'duration_of') &&
    u.args.length === 1
  ) {
    return extractConstInt(u.args[0]!);
  }
  return null;
}

function flattenAndConjuncts(e: Expr, out: Expr[]): void {
  const u = unwrapParens(e);
  if (u.kind === 'binary' && u.op === 'and') {
    flattenAndConjuncts(u.left, out);
    flattenAndConjuncts(u.right, out);
    return;
  }
  out.push(u);
}

/**
 * Extracts linear integer bounds (`self op K`) from a refinement `where`
 * predicate, returning clamped `min`/`max` plus any non-linear conjuncts.
 */
export function extractLinearIntBounds(
  expr: Expr | undefined,
  area: AreaEnv,
  program: ProgramEnv,
): { readonly min: bigint; readonly max: bigint; readonly nonLinear: readonly Expr[] } {
  void area;
  void program;
  if (expr === undefined) {
    return { min: DEFAULT_INT_MIN, max: DEFAULT_INT_MAX, nonLinear: [] };
  }
  const conjuncts: Expr[] = [];
  flattenAndConjuncts(expr, conjuncts);

  let lb: bigint | undefined;
  let ub: bigint | undefined;
  const nonLinear: Expr[] = [];

  const tightenLb = (v: bigint): void => {
    lb = lb === undefined || v > lb ? v : lb;
  };
  const tightenUb = (v: bigint): void => {
    ub = ub === undefined || v < ub ? v : ub;
  };

  for (const c of conjuncts) {
    if (c.kind === 'binary' && (c.op === '<=' || c.op === '<' || c.op === '>=' || c.op === '>' || c.op === '==')) {
      if (isSelfExpr(c.left)) {
        const k = extractConstBoundInt(c.right);
        if (k !== null) {
          const bk = BigInt(k);
          if (c.op === '>=') tightenLb(bk);
          else if (c.op === '>') tightenLb(bk + 1n);
          else if (c.op === '<=') tightenUb(bk);
          else if (c.op === '<') tightenUb(bk - 1n);
          else {
            tightenLb(bk);
            tightenUb(bk);
          }
          continue;
        }
      } else if (isSelfExpr(c.right)) {
        const k = extractConstBoundInt(c.left);
        if (k !== null) {
          const bk = BigInt(k);
          if (c.op === '<=') tightenLb(bk);
          else if (c.op === '<') tightenLb(bk + 1n);
          else if (c.op === '>=') tightenUb(bk);
          else if (c.op === '>') tightenUb(bk - 1n);
          else {
            tightenLb(bk);
            tightenUb(bk);
          }
          continue;
        }
      }
    }
    nonLinear.push(c);
  }

  let min = lb ?? DEFAULT_INT_MIN;
  let max = ub ?? DEFAULT_INT_MAX;
  if (lb !== undefined && ub === undefined && min > max) {
    max = min + DEFAULT_INT_MAX;
  }
  if (ub !== undefined && lb === undefined && min > max) {
    min = max - DEFAULT_INT_MAX;
  }
  return { min, max, nonLinear };
}

/**
 * Extracts per-field linear integer bounds (`self.<field> op K`) from a record
 * `where` predicate (including conjoined mixin refinements) so TS and Python
 * generators sample bounded fields directly without exhausting filter budgets.
 */
export function extractRecordFieldLinearIntBounds(
  expr: Expr | undefined,
  area: AreaEnv,
  program: ProgramEnv,
): ReadonlyMap<string, { readonly min: bigint; readonly max: bigint }> {
  void area;
  void program;
  const out = new Map<string, { readonly min: bigint; readonly max: bigint }>();
  if (expr === undefined) return out;
  const conjuncts: Expr[] = [];
  flattenAndConjuncts(expr, conjuncts);
  const raw = new Map<string, { lb?: bigint; ub?: bigint }>();
  const get = (f: string) => {
    let cur = raw.get(f);
    if (cur === undefined) {
      cur = {};
      raw.set(f, cur);
    }
    return cur;
  };
  const tightenLb = (f: string, v: bigint) => {
    const b = get(f);
    b.lb = b.lb === undefined || v > b.lb ? v : b.lb;
  };
  const tightenUb = (f: string, v: bigint) => {
    const b = get(f);
    b.ub = b.ub === undefined || v < b.ub ? v : b.ub;
  };
  for (const c of conjuncts) {
    if (c.kind !== 'binary' || (c.op !== '<=' && c.op !== '<' && c.op !== '>=' && c.op !== '>' && c.op !== '==')) continue;
    const lu = unwrapParens(c.left);
    const lf = lu.kind === 'field' && isSelfExpr(lu.target) ? lu.field.name : null;
    if (lf !== null) {
      const k = extractConstBoundInt(c.right);
      if (k === null) continue;
      const bk = BigInt(k);
      if (c.op === '>=') tightenLb(lf, bk);
      else if (c.op === '>') tightenLb(lf, bk + 1n);
      else if (c.op === '<=') tightenUb(lf, bk);
      else if (c.op === '<') tightenUb(lf, bk - 1n);
      else {
        tightenLb(lf, bk);
        tightenUb(lf, bk);
      }
      continue;
    }
    const ru = unwrapParens(c.right);
    const rf = ru.kind === 'field' && isSelfExpr(ru.target) ? ru.field.name : null;
    if (rf !== null) {
      const k = extractConstBoundInt(c.left);
      if (k === null) continue;
      const bk = BigInt(k);
      if (c.op === '<=') tightenLb(rf, bk);
      else if (c.op === '<') tightenLb(rf, bk + 1n);
      else if (c.op === '>=') tightenUb(rf, bk);
      else if (c.op === '>') tightenUb(rf, bk - 1n);
      else {
        tightenLb(rf, bk);
        tightenUb(rf, bk);
      }
    }
  }
  const DEFAULT_SPAN = 2000n;
  for (const [f, b] of raw) {
    if (b.lb === undefined && b.ub === undefined) continue;
    const min = b.lb !== undefined ? b.lb : b.ub! - DEFAULT_SPAN;
    const max = b.ub !== undefined ? b.ub : b.lb! + DEFAULT_SPAN;
    out.set(f, { min, max });
  }
  return out;
}

/**
 * Returns `true` when `expr` is purely a conjunction of direct `self op K`
 * integer comparisons that fast-check can sample without filter fallback.
 */
export function isDirectLinearIntBoundsPredicate(expr: Expr): boolean {
  const e = unwrapParens(expr);
  if (e.kind === 'binary' && e.op === 'and') {
    return isDirectLinearIntBoundsPredicate(e.left) && isDirectLinearIntBoundsPredicate(e.right);
  }
  if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
    if (isSelfExpr(e.left) && extractConstBoundInt(e.right) !== null) return true;
    if (isSelfExpr(e.right) && extractConstBoundInt(e.left) !== null) return true;
  }
  return false;
}

/**
 * Lists all local handle-bearing type names (`atom` and `entity` declarations)
 * owned by `area` in declaration order.
 */
export function getLocalHandleKinds(area: AreaEnv): readonly string[] {
  const kinds: string[] = [];
  for (const t of area.types.values()) {
    if (t.area !== area.areaName) continue;
    const u = unwrapType(t.semType);
    if (u.kind === 'atom' || u.kind === 'entity') {
      kinds.push(t.name);
    }
  }
  return kinds.sort(compareCodePoints);
}

export interface AreaHandleDecl<T extends Extract<SemType, { kind: 'atom' | 'entity' }>> {
  readonly name: string;
  readonly area: string;
  readonly bound: number;
  readonly sem: T;
}

/** Collects local `atom` and `entity` declarations with resolved bounds in declaration order. */
export function collectAreaHandleDecls(area: AreaEnv): {
  readonly localAtoms: readonly AreaHandleDecl<Extract<SemType, { kind: 'atom' }>>[];
  readonly localEntities: readonly AreaHandleDecl<Extract<SemType, { kind: 'entity' }>>[];
} {
  const localAtoms: AreaHandleDecl<Extract<SemType, { kind: 'atom' }>>[] = [];
  const localEntities: AreaHandleDecl<Extract<SemType, { kind: 'entity' }>>[] = [];
  for (const kind of getLocalHandleKinds(area)) {
    const t = area.types.get(kind);
    if (t === undefined) continue;
    const u = unwrapType(t.semType);
    if (u.kind === 'atom') {
      const bound = t.decl.kind === 'AtomDecl' && t.decl.bound !== undefined ? Math.max(1, Number(t.decl.bound.value)) : 3;
      localAtoms.push({ name: t.name, area: t.area, bound, sem: u });
    } else if (u.kind === 'entity') {
      const bound = t.decl.kind === 'EntityDecl' && t.decl.bound !== undefined ? Math.max(1, Number(t.decl.bound.value)) : 3;
      localEntities.push({ name: t.name, area: t.area, bound, sem: u });
    }
  }
  return { localAtoms, localEntities };
}
