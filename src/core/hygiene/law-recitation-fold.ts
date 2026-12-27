/**
 * Pure-fold & pass-through alias analysis helpers for Pillar 1 (`W528`).
 */

import { rawIrExprSize } from '../ir/egraph-alpha.ts';
import { canonicalizeIrExpr, inlineLocalPureCalls, ruleBodyToExpr } from '../ir/egraph-canon.ts';
import type { IrArea, IrExpr, IrLaw } from '../ir/types.ts';

export type LocalRuleCall = { name: string; args: readonly IrExpr[]; expr: IrExpr };

export interface PureFoldAnalysis {
  readonly primaryName?: string;
  readonly single?: LocalRuleCall;
  readonly fullExpr: IrExpr;
  readonly lawSize: number;
  readonly calleeSize: number;
  readonly isNonInterferenceSlice: boolean;
}

export function unwrapLawExpr(expr: IrExpr): IrExpr {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur;
}

export function isLawConstLiteral(expr: IrExpr): boolean {
  const u = unwrapLawExpr(expr);
  return (
    u.kind === 'bool' ||
    u.kind === 'int' ||
    u.kind === 'decimal' ||
    u.kind === 'string' ||
    u.kind === 'none' ||
    u.kind === 'ctor_ref'
  );
}

/**
 * Resolves chains of trivial local pure forwarder rules
 * (e.g. `rule alias(a, b) = target(a, b)`) to their root local callee name.
 */
export function resolveRootLocalCallee(name: string, irArea: IrArea): string {
  let cur = name;
  const visited = new Set<string>();
  while (!visited.has(cur)) {
    visited.add(cur);
    const rule = irArea.rulesByName.get(cur);
    if (rule === undefined || rule.purity !== 'pure' || rule.body.kind !== 'expr') break;
    const body = unwrapLawExpr(rule.body.expr);
    if (
      body.kind !== 'call' ||
      (body.target.kind !== 'rule' && body.target.kind !== 'grid') ||
      body.target.area !== irArea.areaName ||
      body.target.isStateReader ||
      body.args.length !== rule.params.length
    ) {
      break;
    }
    const paramNames = new Set(rule.params.map(p => p.name));
    const seenArgs = new Set<string>();
    let isPassThrough = true;
    for (const arg of body.args) {
      const u = unwrapLawExpr(arg);
      if (u.kind !== 'local' || !paramNames.has(u.name) || seenArgs.has(u.name)) {
        isPassThrough = false;
        break;
      }
      seenArgs.add(u.name);
    }
    if (!isPassThrough) break;
    cur = body.target.name;
  }
  return cur;
}

function collectLocalRuleCalls(expr: IrExpr, areaName: string, out: LocalRuleCall[]): void {
  switch (expr.kind) {
    case 'paren':
      collectLocalRuleCalls(expr.inner, areaName, out);
      return;
    case 'labeled':
      collectLocalRuleCalls(expr.expr, areaName, out);
      return;
    case 'field':
    case 'tuple_proj':
      collectLocalRuleCalls(expr.target, areaName, out);
      return;
    case 'unary':
      collectLocalRuleCalls(expr.operand, areaName, out);
      return;
    case 'binary':
      collectLocalRuleCalls(expr.left, areaName, out);
      collectLocalRuleCalls(expr.right, areaName, out);
      return;
    case 'if':
      collectLocalRuleCalls(expr.cond, areaName, out);
      collectLocalRuleCalls(expr.thenExpr, areaName, out);
      collectLocalRuleCalls(expr.elseExpr, areaName, out);
      return;
    case 'let':
      collectLocalRuleCalls(expr.value, areaName, out);
      collectLocalRuleCalls(expr.body, areaName, out);
      return;
    case 'builtin':
      expr.args.forEach(a => collectLocalRuleCalls(a, areaName, out));
      return;
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      expr.elements.forEach(e => collectLocalRuleCalls(e, areaName, out));
      return;
    case 'record_lit':
      expr.fields.forEach(f => collectLocalRuleCalls(f.value, areaName, out));
      return;
    case 'record_update':
      collectLocalRuleCalls(expr.target, areaName, out);
      expr.fields.forEach(f => collectLocalRuleCalls(f.value, areaName, out));
      return;
    case 'quantified':
      collectLocalRuleCalls(expr.iter, areaName, out);
      collectLocalRuleCalls(expr.body, areaName, out);
      return;
    case 'match':
      collectLocalRuleCalls(expr.scrutinee, areaName, out);
      expr.arms.forEach(a => collectLocalRuleCalls(a.expr, areaName, out));
      return;
    case 'call':
      if ((expr.target.kind === 'rule' || expr.target.kind === 'grid') && expr.target.area === areaName && !expr.target.isStateReader) {
        out.push({ name: expr.target.name, args: expr.args, expr });
      }
      expr.args.forEach(a => collectLocalRuleCalls(a, areaName, out));
      return;
    default:
      return;
  }
}

function transitiveLocalPureCallees(ruleName: string, irArea: IrArea): Set<string> {
  const out = new Set<string>();
  const visiting = new Set<string>([ruleName]);
  const stack: string[] = [ruleName];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const r = irArea.rulesByName.get(cur);
    if (r === undefined || r.purity !== 'pure') continue;
    const body = ruleBodyToExpr(r);
    if (body === null) continue;
    const subCalls: LocalRuleCall[] = [];
    collectLocalRuleCalls(body, irArea.areaName, subCalls);
    for (const sc of subCalls) {
      if (!out.has(sc.name)) out.add(sc.name);
      if (!visiting.has(sc.name)) {
        visiting.add(sc.name);
        stack.push(sc.name);
      }
    }
  }
  return out;
}

function collectFreeQuantVars(expr: IrExpr, qVars: ReadonlySet<string>, skipNode: IrExpr | null, out: Set<string>): void {
  if (skipNode !== null && expr === skipNode) return;
  const rec = (e: IrExpr) => collectFreeQuantVars(e, qVars, skipNode, out);
  switch (expr.kind) {
    case 'local':
      if (qVars.has(expr.name)) out.add(expr.name);
      return;
    case 'paren': rec(expr.inner); return;
    case 'labeled': rec(expr.expr); return;
    case 'field': case 'tuple_proj': rec(expr.target); return;
    case 'unary': rec(expr.operand); return;
    case 'binary': rec(expr.left); rec(expr.right); return;
    case 'if': rec(expr.cond); rec(expr.thenExpr); rec(expr.elseExpr); return;
    case 'let': rec(expr.value); rec(expr.body); return;
    case 'call': case 'builtin': expr.args.forEach(rec); return;
    case 'list_lit': case 'set_lit': case 'tuple_lit': expr.elements.forEach(rec); return;
    case 'record_lit': expr.fields.forEach(f => rec(f.value)); return;
    case 'record_update': rec(expr.target); expr.fields.forEach(f => rec(f.value)); return;
    case 'quantified': rec(expr.iter); rec(expr.body); return;
    case 'set_comp': case 'list_comp': rec(expr.iter); rec(expr.expr); if (expr.where !== undefined) rec(expr.where); return;
    case 'match': rec(expr.scrutinee); expr.arms.forEach(a => rec(a.expr)); return;
    case 'combinator':
      rec(expr.list);
      if (expr.init !== undefined) rec(expr.init);
      rec(expr.body);
      expr.sortKeys?.forEach(sk => rec(sk.expr));
      return;
    default: return;
  }
}

export function analyzePureFold(law: IrLaw, irArea: IrArea): PureFoldAnalysis | null {
  if (law.mode !== 'pure') return null;
  const calls: LocalRuleCall[] = [];
  if (law.where !== undefined) collectLocalRuleCalls(law.where, irArea.areaName, calls);
  collectLocalRuleCalls(law.body, irArea.areaName, calls);
  let single: LocalRuleCall | undefined;
  if (calls.length >= 1) {
    const counts = new Map<string, number>();
    for (const c of calls) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
    for (const c of calls) {
      if (counts.get(c.name) !== 1) continue;
      const trans = transitiveLocalPureCallees(c.name, irArea);
      if (calls.every(other => other.name === c.name || trans.has(other.name))) {
        single = c;
        break;
      }
    }
    if (single === undefined) return null;
  }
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
  const folded = canonicalizeIrExpr(inlineLocalPureCalls(fullExpr, irArea));
  if (folded.node.kind !== 'leaf' || folded.node.tag !== 'bool:true') return null;
  if (single === undefined) {
    return { fullExpr, lawSize: 0, calleeSize: 0, isNonInterferenceSlice: false };
  }
  const callee = irArea.rulesByName.get(single.name);
  if (callee === undefined || callee.purity !== 'pure') return null;
  const calleeBody = ruleBodyToExpr(callee);
  if (calleeBody === null) return null;
  const calleeSize = Math.max(
    canonicalizeIrExpr(inlineLocalPureCalls(calleeBody, irArea)).size,
    rawIrExprSize(calleeBody),
  );
  const lawSize = canonicalizeIrExpr(fullExpr).size;
  const qVars = new Set<string>();
  for (const q of law.quantifiers) {
    if (q.kind === 'vars') for (const v of q.names) qVars.add(v);
  }
  const callFree = new Set<string>();
  const outsideFree = new Set<string>();
  collectFreeQuantVars(single.expr, qVars, null, callFree);
  collectFreeQuantVars(fullExpr, qVars, single.expr, outsideFree);
  let eliminatedCount = 0;
  for (const v of callFree) {
    if (!outsideFree.has(v)) eliminatedCount += 1;
  }
  return {
    primaryName: single.name,
    single,
    fullExpr,
    lawSize,
    calleeSize,
    isNonInterferenceSlice: eliminatedCount >= 1 && lawSize * 2 < calleeSize,
  };
}

export function isGroundConstantTautology(law: IrLaw, irArea: IrArea): boolean {
  if (law.mode !== 'pure' || law.quantifiers.length !== 0) return false;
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
  const folded = canonicalizeIrExpr(inlineLocalPureCalls(fullExpr, irArea));
  return folded.node.kind === 'leaf' && folded.node.tag === 'bool:true';
}

export function isPureRecitation(
  law: IrLaw,
  analysis: PureFoldAnalysis | null,
  irArea: IrArea,
  pureFoldCountByCallee: ReadonlyMap<string, number>,
): boolean {
  if (analysis === null) return isGroundConstantTautology(law, irArea);
  if (analysis.single === undefined) return true;
  const rootName = resolveRootLocalCallee(analysis.primaryName!, irArea);
  if (analysis.isNonInterferenceSlice && (pureFoldCountByCallee.get(rootName) ?? 0) === 1) {
    return false;
  }
  const rawBody = unwrapLawExpr(law.body);
  const isEqTop = rawBody.kind === 'binary' && rawBody.op === '==';
  const hasConstArg = analysis.single.args.some(isLawConstLiteral);
  return isEqTop || hasConstArg || analysis.lawSize * 2 >= analysis.calleeSize;
}
