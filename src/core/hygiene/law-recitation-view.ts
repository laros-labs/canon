/**
 * Single-view recitation analysis for Pillar 1 (`W528`).
 *
 * Detects `[pure]` laws that invoke zero `binds fn`/adapters, zero `rule`/`grid`/`query`
 * callables, and exactly one call to one local `view` projection whose body (including
 * `redact` `when`/`else` branch slices) folds to `true` after view beta-inlining.
 */

import { canonicalExprKey, canonicalizeIrExpr } from '../ir/egraph-canon.ts';
import { inlineLocalPureAndViewCalls, resolveLocalViewCall } from '../ir/egraph-inline.ts';
import type { IrArea, IrExpr, IrLaw } from '../ir/types.ts';
import { visitIrExpr } from '../ir/visit.ts';

interface ViewCallInventory {
  readonly localViewCalls: string[];
  otherViewCalls: number;
  nonViewCallableCalls: number;
}

function collectLawViewInventory(expr: IrExpr, irArea: IrArea, inv: ViewCallInventory): void {
  visitIrExpr(expr, node => {
    if (node.kind !== 'call') return;
    const t = node.target;
    if (t.kind === 'rule' || t.kind === 'grid' || t.kind === 'query' || t.kind === 'binds_fn') {
      inv.nonViewCallableCalls++;
      return;
    }
    if (t.kind === 'unresolved') {
      const lv = resolveLocalViewCall(node, irArea);
      if (lv !== null) inv.localViewCalls.push(lv.name);
      else inv.otherViewCalls++;
    }
  });
}

function recordTruthFact(expr: IrExpr, truth: boolean, facts: Map<string, boolean>): void {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  if (cur.kind === 'binary' && cur.op === 'and' && truth) {
    recordTruthFact(cur.left, true, facts);
    recordTruthFact(cur.right, true, facts);
    return;
  }
  if (cur.kind === 'unary' && cur.op === 'not') {
    recordTruthFact(cur.operand, !truth, facts);
    return;
  }
  if (cur.kind === 'binary' && (cur.op === '==' || cur.op === '!=')) {
    const flippedOp = cur.op === '==' ? '!=' : '==';
    facts.set(canonicalExprKey(cur), truth);
    facts.set(canonicalExprKey({ ...cur, op: flippedOp }), !truth);
    const swapped: IrExpr = { ...cur, left: cur.right, right: cur.left, leftType: cur.rightType, rightType: cur.leftType };
    facts.set(canonicalExprKey(swapped), truth);
    facts.set(canonicalExprKey({ ...swapped, op: flippedOp }), !truth);
    return;
  }
  facts.set(canonicalExprKey(cur), truth);
}

function simplifyIfsWithFacts(expr: IrExpr, facts: ReadonlyMap<string, boolean>): IrExpr {
  const rec = (e: IrExpr, f: ReadonlyMap<string, boolean> = facts) => simplifyIfsWithFacts(e, f);
  switch (expr.kind) {
    case 'paren':
      return { ...expr, inner: rec(expr.inner) };
    case 'labeled':
      return { ...expr, expr: rec(expr.expr) };
    case 'field':
      return { ...expr, target: rec(expr.target) };
    case 'tuple_proj':
      return { ...expr, target: rec(expr.target) };
    case 'unary':
      return { ...expr, operand: rec(expr.operand) };
    case 'binary': {
      if (expr.op === 'implies') {
        const left = rec(expr.left);
        const nextFacts = new Map(facts);
        recordTruthFact(left, true, nextFacts);
        return { ...expr, left, right: rec(expr.right, nextFacts) };
      }
      return { ...expr, left: rec(expr.left), right: rec(expr.right) };
    }
    case 'if': {
      const cond = rec(expr.cond);
      const known = facts.get(canonicalExprKey(cond));
      if (known === true) return rec(expr.thenExpr);
      if (known === false) return rec(expr.elseExpr);
      const thenFacts = new Map(facts);
      recordTruthFact(cond, true, thenFacts);
      const elseFacts = new Map(facts);
      recordTruthFact(cond, false, elseFacts);
      return { ...expr, cond, thenExpr: rec(expr.thenExpr, thenFacts), elseExpr: rec(expr.elseExpr, elseFacts) };
    }
    case 'let':
      return { ...expr, value: rec(expr.value), body: rec(expr.body) };
    case 'call':
      return { ...expr, args: expr.args.map(a => rec(a)) };
    case 'builtin':
      return { ...expr, args: expr.args.map(a => rec(a)) };
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return { ...expr, elements: expr.elements.map(e => rec(e)) };
    case 'record_lit':
      return { ...expr, fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    case 'record_update':
      return { ...expr, target: rec(expr.target), fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    default:
      return expr;
  }
}

/**
 * Returns the recited local view name when `law` is a `[pure]` single-call view
 * recitation that reduces to `true` after view beta-inlining and fact propagation.
 */
export function findSingleLocalViewRecitation(law: IrLaw, irArea: IrArea): string | null {
  if (law.mode !== 'pure' || irArea.views === undefined || irArea.views.length === 0) return null;
  const inv: ViewCallInventory = { localViewCalls: [], otherViewCalls: 0, nonViewCallableCalls: 0 };
  if (law.where !== undefined) collectLawViewInventory(law.where, irArea, inv);
  collectLawViewInventory(law.body, irArea, inv);
  if (inv.nonViewCallableCalls > 0 || inv.otherViewCalls > 0 || inv.localViewCalls.length !== 1) return null;

  const fullExpr: IrExpr =
    law.where !== undefined
      ? {
          kind: 'binary',
          op: 'implies',
          left: law.where,
          right: law.body,
          leftType: { kind: 'bool' },
          rightType: { kind: 'bool' },
          type: { kind: 'bool' },
          span: law.span,
        }
      : law.body;
  const inlined = inlineLocalPureAndViewCalls(fullExpr, irArea);
  const simplified = simplifyIfsWithFacts(inlined, new Map());
  const folded = canonicalizeIrExpr(simplified);
  if (folded.node.kind === 'leaf' && folded.node.tag === 'bool:true') {
    return inv.localViewCalls[0]!;
  }
  return null;
}
