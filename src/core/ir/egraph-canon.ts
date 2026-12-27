/**
 * Pure bounded e-graph / algebraic canonicalizer for Core IR expressions
 * (`W515` structural clone detection & `W528` law recitation).
 */

import type { BinaryOp } from '../ast.ts';
import { renderPatKey, wouldCaptureFreeVar } from './egraph-alpha.ts';
import { inlineLocalPureCalls, resolveIrProjectionTarget, ruleBodyToExpr, substIrExpr } from './egraph-inline.ts';
import {
  canonicalizeIfNode,
  flattenConjunctNodes,
  isBoolLit,
  normalizeCrossAreaDomainNode,
  normKey,
  normSize,
  type CanonNormNode,
  type CanonNormResult,
} from './egraph-node.ts';
import type { IrExpr, IrPat } from './types.ts';

export {
  flattenConjunctNodes,
  inlineLocalPureCalls,
  normalizeCrossAreaDomainNode,
  normKey,
  normSize,
  ruleBodyToExpr,
  type CanonNormNode,
  type CanonNormResult,
};

const MAX_LET_SUBST_SIZE = 16;
const MAX_LET_SUBSTS = 32;
const MAX_QUANT_UNROLL = 8;
const MAX_UNROLL_BUDGET = 64;
const BOOL_TRUE: CanonNormNode = { kind: 'leaf', tag: 'bool:true' };
const BOOL_FALSE: CanonNormNode = { kind: 'leaf', tag: 'bool:false' };

function mkSomeNode(inner: CanonNormNode): CanonNormNode {
  return { kind: 'node', tag: 'some', args: [inner] };
}

function isSimpleLiteralLeaf(n: CanonNormNode): boolean {
  if (n.kind === 'leaf') {
    return (
      n.tag.startsWith('bool:') ||
      n.tag.startsWith('int:') ||
      n.tag.startsWith('dec:') ||
      n.tag.startsWith('str:') ||
      n.tag === 'none' ||
      n.tag.startsWith('ctor:')
    );
  }
  return n.kind === 'node' && n.tag === 'some' && n.args.length === 1 && isSimpleLiteralLeaf(n.args[0]!);
}

function isSomeLiteralNode(n: CanonNormNode): boolean {
  return n.kind === 'node' && n.tag === 'some' && n.args.length === 1 && isSimpleLiteralLeaf(n.args[0]!);
}

export function mkNot(n: CanonNormNode): CanonNormNode {
  if (isBoolLit(n, true)) return BOOL_FALSE;
  if (isBoolLit(n, false)) return BOOL_TRUE;
  if (n.kind === 'un' && n.op === 'not') return n.operand;
  if (n.kind === 'bin') {
    if (n.op === '==') return mkEq('!=', n.left, n.right);
    if (n.op === '!=') return mkEq('==', n.left, n.right);
    if (n.op === '<') return mkOrd('<=', n.right, n.left);
    if (n.op === '<=') return mkOrd('<', n.right, n.left);
    if (n.op === 'in') return { kind: 'bin', op: 'not in', left: n.left, right: n.right };
    if (n.op === 'not in') return { kind: 'bin', op: 'in', left: n.left, right: n.right };
  }
  if (n.kind === 'assoc' && n.op === 'and') return mkOr(n.items.map(mkNot));
  if (n.kind === 'assoc' && n.op === 'or') return mkAnd(n.items.map(mkNot));
  return { kind: 'un', op: 'not', operand: n };
}

function normalizeDecimalLeaf(mantissa: bigint, scale: number): string {
  if (mantissa === 0n) return 'dec:0e-0';
  let m = mantissa;
  let s = scale;
  while (s > 0 && m % 10n === 0n) {
    m /= 10n;
    s--;
  }
  return `dec:${m.toString()}e-${s}`;
}

function parseDecTag(tag: string): { m: bigint; s: number } | null {
  if (!tag.startsWith('dec:')) return null;
  const idx = tag.indexOf('e-');
  if (idx < 0) return null;
  return { m: BigInt(tag.slice(4, idx)), s: Number(tag.slice(idx + 2)) };
}

function compareNumericLeaves(a: CanonNormNode, b: CanonNormNode): number | null {
  if (a.kind !== 'leaf' || b.kind !== 'leaf') return null;
  if (a.tag.startsWith('int:') && b.tag.startsWith('int:')) {
    const lv = BigInt(a.tag.slice(4));
    const rv = BigInt(b.tag.slice(4));
    return lv < rv ? -1 : lv > rv ? 1 : 0;
  }
  const da = parseDecTag(a.tag);
  const db = parseDecTag(b.tag);
  if (da !== null && db !== null) {
    const ma = da.s >= db.s ? da.m : da.m * 10n ** BigInt(db.s - da.s);
    const mb = db.s >= da.s ? db.m : db.m * 10n ** BigInt(da.s - db.s);
    return ma < mb ? -1 : ma > mb ? 1 : 0;
  }
  return null;
}

function mkOrd(op: '<' | '<=', left: CanonNormNode, right: CanonNormNode): CanonNormNode {
  const cmp = compareNumericLeaves(left, right);
  if (cmp !== null) return (op === '<' ? cmp < 0 : cmp <= 0) ? BOOL_TRUE : BOOL_FALSE;
  return { kind: 'bin', op, left, right };
}

export function mkEq(op: '==' | '!=', a: CanonNormNode, b: CanonNormNode): CanonNormNode {
  const ka = normKey(a);
  const kb = normKey(b);
  if (ka === kb) return op === '==' ? BOOL_TRUE : BOOL_FALSE;
  const numCmp = compareNumericLeaves(a, b);
  if (numCmp !== null) return (op === '==' ? numCmp === 0 : numCmp !== 0) ? BOOL_TRUE : BOOL_FALSE;
  if (isSimpleLiteralLeaf(a) && isSimpleLiteralLeaf(b)) return op === '==' ? BOOL_FALSE : BOOL_TRUE;
  if (isBoolLit(a, true)) return op === '==' ? b : mkNot(b);
  if (isBoolLit(b, true)) return op === '==' ? a : mkNot(a);
  if (isBoolLit(a, false)) return op === '==' ? mkNot(b) : b;
  if (isBoolLit(b, false)) return op === '==' ? mkNot(a) : a;
  return ka <= kb ? { kind: 'bin', op, left: a, right: b } : { kind: 'bin', op, left: b, right: a };
}

export function dedupSortNodes(nodes: readonly CanonNormNode[]): CanonNormNode[] {
  const byKey = new Map<string, CanonNormNode>();
  for (const n of nodes) byKey.set(normKey(n), n);
  return [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, n]) => n);
}

export function mkMemberSet(target: CanonNormNode, members: readonly CanonNormNode[]): CanonNormNode {
  const uniq = dedupSortNodes(members);
  if (uniq.length === 0) return BOOL_FALSE;
  if (uniq.length === 1) return mkEq('==', target, uniq[0]!);
  return { kind: 'member_set', target, members: uniq };
}

function extractEqMember(n: CanonNormNode): { target: CanonNormNode; members: readonly CanonNormNode[] } | null {
  if (n.kind === 'member_set') return { target: n.target, members: n.members };
  if (n.kind === 'bin' && n.op === '==') {
    const la = isSimpleLiteralLeaf(n.left) || isSomeLiteralNode(n.left);
    const rb = isSimpleLiteralLeaf(n.right) || isSomeLiteralNode(n.right);
    if (rb && !la) return { target: n.left, members: [n.right] };
    if (la && !rb) return { target: n.right, members: [n.left] };
  }
  return null;
}

export function mkAnd(raw: readonly CanonNormNode[]): CanonNormNode {
  const flat: CanonNormNode[] = [];
  for (const it of raw) {
    if (isBoolLit(it, false)) return BOOL_FALSE;
    if (isBoolLit(it, true)) continue;
    if (it.kind === 'assoc' && it.op === 'and') flat.push(...it.items);
    else flat.push(it);
  }
  const uniq = dedupSortNodes(flat);
  const keySet = new Set(uniq.map(normKey));
  for (const n of uniq) if (keySet.has(normKey(mkNot(n)))) return BOOL_FALSE;
  if (uniq.length === 0) return BOOL_TRUE;
  if (uniq.length === 1) return uniq[0]!;
  return { kind: 'assoc', op: 'and', items: uniq };
}

export function mkOr(raw: readonly CanonNormNode[]): CanonNormNode {
  const flat: CanonNormNode[] = [];
  for (const it of raw) {
    if (isBoolLit(it, true)) return BOOL_TRUE;
    if (isBoolLit(it, false)) continue;
    if (it.kind === 'assoc' && it.op === 'or') flat.push(...it.items);
    else flat.push(it);
  }
  const groups = new Map<string, { target: CanonNormNode; members: CanonNormNode[] }>();
  const rest: CanonNormNode[] = [];
  for (const it of flat) {
    const em = extractEqMember(it);
    if (em !== null) {
      const tk = normKey(em.target);
      const g = groups.get(tk) ?? { target: em.target, members: [] };
      g.members.push(...em.members);
      groups.set(tk, g);
    } else rest.push(it);
  }
  for (const g of groups.values()) rest.push(mkMemberSet(g.target, g.members));
  const uniq = dedupSortNodes(rest);
  const keySet = new Set(uniq.map(normKey));
  for (const n of uniq) if (keySet.has(normKey(mkNot(n)))) return BOOL_TRUE;
  if (uniq.length === 0) return BOOL_FALSE;
  if (uniq.length === 1) return uniq[0]!;
  return { kind: 'assoc', op: 'or', items: uniq };
}

function mkArithAssoc(op: '+' | '*', raw: readonly CanonNormNode[]): CanonNormNode {
  const identity = op === '+' ? 0n : 1n;
  let acc = identity;
  const nonConst: CanonNormNode[] = [];
  for (const it of raw) {
    const list = it.kind === 'assoc' && it.op === op ? it.items : [it];
    for (const s of list) {
      if (s.kind === 'leaf' && s.tag.startsWith('int:')) {
        const v = BigInt(s.tag.slice(4));
        acc = op === '+' ? acc + v : acc * v;
      } else nonConst.push(s);
    }
  }
  if (op === '*' && acc === 0n) return { kind: 'leaf', tag: 'int:0' };
  const sorted = nonConst.map(n => [normKey(n), n] as const).sort((a, b) => a[0].localeCompare(b[0])).map(([, n]) => n);
  if (acc !== identity || sorted.length === 0) sorted.push({ kind: 'leaf', tag: `int:${acc.toString()}` });
  return sorted.length === 1 ? sorted[0]! : { kind: 'assoc', op, items: sorted };
}

function normPatNode(pat: IrPat): CanonNormNode[] | null {
  switch (pat.kind) {
    case 'paren':
      return normPatNode(pat.inner);
    case 'bool':
      return [{ kind: 'leaf', tag: `bool:${pat.value}` }];
    case 'none':
      return [{ kind: 'leaf', tag: 'none' }];
    case 'variant':
      return pat.args.length === 0 ? [{ kind: 'leaf', tag: `ctor:${pat.typeName ?? ''}.${pat.variantName}` }] : null;
    case 'some': {
      const inner = normPatNode(pat.inner);
      return inner !== null ? inner.map(mkSomeNode) : null;
    }
    case 'any_of': {
      const out: CanonNormNode[] = [];
      for (const item of pat.items) {
        const sub = normPatNode(item);
        if (sub === null) return null;
        out.push(...sub);
      }
      return out;
    }
    default:
      return null;
  }
}

function isCatchAllPat(pat: IrPat): boolean {
  if (pat.kind === 'paren') return isCatchAllPat(pat.inner);
  return pat.kind === 'wildcard' || (pat.kind === 'binder' && pat.subset === undefined);
}

function isNoneOrCatchAllPat(pat: IrPat): boolean {
  if (pat.kind === 'paren') return isNoneOrCatchAllPat(pat.inner);
  return pat.kind === 'none' || isCatchAllPat(pat);
}

function unwrapSomeBinderPat(pat: IrPat): string | null {
  if (pat.kind === 'paren') return unwrapSomeBinderPat(pat.inner);
  if (pat.kind !== 'some') return null;
  let inner = pat.inner;
  while (inner.kind === 'paren') inner = inner.inner;
  return inner.kind === 'binder' && inner.subset === undefined ? inner.name : null;
}

function tryLiftSomeMemberMatch(
  scr: CanonNormNode,
  arms: Extract<IrExpr, { kind: 'match' }>['arms'],
  env: ReadonlyMap<string, string>,
  counter: { n: number },
  letBudget: { n: number },
  unrollBudget: { n: number },
): CanonNormNode | null {
  if (arms.length !== 2) return null;
  const b0 = unwrapSomeBinderPat(arms[0]!.pattern);
  const b1 = unwrapSomeBinderPat(arms[1]!.pattern);
  const someArm = b0 !== null && isNoneOrCatchAllPat(arms[1]!.pattern) ? { binder: b0, body: arms[0]!.expr, other: arms[1]!.expr }
    : b1 !== null && isNoneOrCatchAllPat(arms[0]!.pattern) ? { binder: b1, body: arms[1]!.expr, other: arms[0]!.expr }
    : null;
  if (someArm === null) return null;
  const otherNode = toNode(someArm.other, env, counter, letBudget, unrollBudget);
  if (!isBoolLit(otherNode)) return null;
  const otherBool = otherNode.kind === 'leaf' && otherNode.tag === 'bool:true';
  const alias = `$m_lift_${counter.n++}`;
  const subEnv = new Map(env);
  subEnv.set(someArm.binder, alias);
  const bodyNode = toNode(someArm.body, subEnv, counter, letBudget, unrollBudget);
  const expectedTarget = `var:${alias}`;
  const unwrapPred = (n: CanonNormNode): { negated: boolean; members: readonly CanonNormNode[] } | null => {
    if (n.kind === 'un' && n.op === 'not') {
      const inner = unwrapPred(n.operand);
      return inner !== null ? { negated: !inner.negated, members: inner.members } : null;
    }
    const em = extractEqMember(n);
    if (em !== null && normKey(em.target) === expectedTarget && em.members.every(isSimpleLiteralLeaf)) {
      return { negated: false, members: em.members };
    }
    if (n.kind === 'bin' && n.op === '!=') {
      const la = isSimpleLiteralLeaf(n.left);
      const rb = isSimpleLiteralLeaf(n.right);
      if (rb && normKey(n.left) === expectedTarget) return { negated: true, members: [n.right] };
      if (la && normKey(n.right) === expectedTarget) return { negated: true, members: [n.left] };
    }
    return null;
  };
  const pred = unwrapPred(bodyNode);
  if (pred === null) return null;
  if (!otherBool && !pred.negated) return mkMemberSet(scr, pred.members.map(mkSomeNode));
  if (otherBool && pred.negated) return mkNot(mkMemberSet(scr, pred.members.map(mkSomeNode)));
  return null;
}

function toNode(
  expr: IrExpr,
  env: ReadonlyMap<string, string>,
  counter: { n: number },
  letBudget: { n: number } = { n: MAX_LET_SUBSTS },
  unrollBudget: { n: number } = { n: MAX_UNROLL_BUDGET },
): CanonNormNode {
  const rec = (e: IrExpr, subEnv = env) => toNode(e, subEnv, counter, letBudget, unrollBudget);
  switch (expr.kind) {
    case 'paren':
      return rec(expr.inner);
    case 'labeled':
      return rec(expr.expr);
    case 'unit':
      return { kind: 'leaf', tag: 'unit' };
    case 'bool':
      return expr.value ? BOOL_TRUE : BOOL_FALSE;
    case 'int':
      return { kind: 'leaf', tag: `int:${expr.value.toString()}` };
    case 'decimal':
      return { kind: 'leaf', tag: normalizeDecimalLeaf(expr.mantissa, expr.scale) };
    case 'string':
      return { kind: 'leaf', tag: `str:${JSON.stringify(expr.value)}` };
    case 'none':
      return { kind: 'leaf', tag: 'none' };
    case 'local':
      return { kind: 'leaf', tag: `var:${env.get(expr.name) ?? expr.name}` };
    case 'self':
      return { kind: 'leaf', tag: 'self' };
    case 'state_field':
      return { kind: 'leaf', tag: `state:${expr.area}.${expr.field}` };
    case 'unchanged_all':
      return { kind: 'leaf', tag: 'unchanged_all' };
    case 'ctor_ref':
      return { kind: 'leaf', tag: `ctor:${expr.typeName}.${expr.memberOrVariant}` };
    case 'type_ref':
      return { kind: 'leaf', tag: `tref:${expr.area}::${expr.name}` };
    case 'unresolved':
      return { kind: 'leaf', tag: `unres:${expr.segments.join('::')}` };
    case 'hole':
      return { kind: 'leaf', tag: 'hole' };
    case 'field': {
      let cur = expr.target;
      while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
      if (cur.kind === 'record_lit') {
        const hit = cur.fields.find(f => f.name === expr.field);
        if (hit !== undefined) return rec(hit.value);
      }
      if (cur.kind === 'record_update') {
        const hit = cur.fields.find(f => f.name === expr.field);
        if (hit !== undefined) return rec(hit.value);
        return rec({ ...expr, target: cur.target });
      }
      return { kind: 'node', tag: `field:${expr.field}`, args: [rec(expr.target)] };
    }
    case 'tuple_proj': {
      let cur = expr.target;
      while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
      if (cur.kind === 'tuple_lit' && cur.elements[expr.index] !== undefined) return rec(cur.elements[expr.index]!);
      return { kind: 'node', tag: `proj:${expr.index}`, args: [rec(expr.target)] };
    }
    case 'set_lit':
      return { kind: 'node', tag: 'set_lit', args: dedupSortNodes(expr.elements.map(e => rec(e))) };
    case 'list_lit':
      return { kind: 'node', tag: 'list_lit', args: expr.elements.map(e => rec(e)) };
    case 'tuple_lit':
      return { kind: 'node', tag: 'tuple_lit', args: expr.elements.map(e => rec(e)) };
    case 'record_lit': {
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      return { kind: 'node', tag: `rec:${fs.map(f => f.name).join(',')}`, args: fs.map(f => rec(f.value)) };
    }
    case 'record_update': {
      const fs = [...expr.fields].sort((a, b) => a.name.localeCompare(b.name));
      return { kind: 'node', tag: `with:${fs.map(f => f.name).join(',')}`, args: [rec(expr.target), ...fs.map(f => rec(f.value))] };
    }
    case 'unary':
      return expr.op === 'not' ? mkNot(rec(expr.operand)) : { kind: 'un', op: '-', operand: rec(expr.operand) };
    case 'binary': {
      const l = rec(expr.left);
      const r = rec(expr.right);
      const op: BinaryOp = expr.op;
      if (op === 'and') return mkAnd([l, r]);
      if (op === 'or') return mkOr([l, r]);
      if (op === 'implies') return mkOr([mkNot(l), r]);
      if (op === '==' || op === '!=') return mkEq(op, l, r);
      if (op === '>') return mkOrd('<', r, l);
      if (op === '>=') return mkOrd('<=', r, l);
      if (op === '<' || op === '<=') return mkOrd(op, l, r);
      if (op === '+' || op === '*') return mkArithAssoc(op, [l, r]);
      if ((op === 'in' || op === 'not in') && r.kind === 'node' && r.tag === 'set_lit' && r.args.every(a => isSimpleLiteralLeaf(a) || isSomeLiteralNode(a))) {
        const ms = mkMemberSet(l, r.args);
        return op === 'not in' ? mkNot(ms) : ms;
      }
      return { kind: 'bin', op, left: l, right: r };
    }
    case 'if': {
      const c = rec(expr.cond);
      const t = rec(expr.thenExpr);
      const e = rec(expr.elseExpr);
      if (isBoolLit(c, true)) return t;
      if (isBoolLit(c, false)) return e;
      if (isBoolLit(t, true) && isBoolLit(e, false)) return c;
      if (isBoolLit(t, false) && isBoolLit(e, true)) return mkNot(c);
      if (isBoolLit(t, false)) return mkAnd([mkNot(c), e]);
      if (isBoolLit(t, true)) return mkOr([c, e]);
      if (isBoolLit(e, false)) return mkAnd([c, t]);
      if (isBoolLit(e, true)) return mkOr([mkNot(c), t]);
      return canonicalizeIfNode(c, t, e, mkNot);
    }
    case 'let': {
      const val = rec(expr.value);
      if (letBudget.n > 0 && normSize(val) <= MAX_LET_SUBST_SIZE && !wouldCaptureFreeVar(expr.value, expr.body)) {
        letBudget.n--;
        return rec(substIrExpr(expr.body, new Map([[expr.name, expr.value]])));
      }
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.name, b);
      return { kind: 'node', tag: `let:${b}`, args: [val, rec(expr.body, subEnv)] };
    }
    case 'match': {
      const scr = rec(expr.scrutinee);
      if (expr.arms.length === 1 && isCatchAllPat(expr.arms[0]!.pattern)) return rec(expr.arms[0]!.expr);
      if (isSimpleLiteralLeaf(scr)) {
        const scrKey = normKey(scr);
        for (const arm of expr.arms) {
          if (isCatchAllPat(arm.pattern)) return rec(arm.expr);
          const ms = normPatNode(arm.pattern);
          if (ms === null) break;
          if (ms.some(m => normKey(m) === scrKey)) return rec(arm.expr);
        }
      }
      const liftedSome = tryLiftSomeMemberMatch(scr, expr.arms, env, counter, letBudget, unrollBudget);
      if (liftedSome !== null) return liftedSome;
      const trueM: CanonNormNode[] = [];
      const falseM: CanonNormNode[] = [];
      let defVal: boolean | null = null;
      let boolMemberMatch = expr.arms.length >= 2;
      for (let i = 0; i < expr.arms.length && boolMemberMatch; i++) {
        const arm = expr.arms[i]!;
        const bodyN = rec(arm.expr);
        if (!isBoolLit(bodyN)) { boolMemberMatch = false; break; }
        const bv = bodyN.kind === 'leaf' && bodyN.tag === 'bool:true';
        if (i === expr.arms.length - 1 && isCatchAllPat(arm.pattern)) defVal = bv;
        else {
          const ms = normPatNode(arm.pattern);
          if (ms === null) { boolMemberMatch = false; break; }
          (bv ? trueM : falseM).push(...ms);
        }
      }
      if (boolMemberMatch && !expr.byPriority) {
        if (defVal === null) {
          if (trueM.length === 0) return BOOL_FALSE;
          if (falseM.length === 0) return BOOL_TRUE;
          return mkMemberSet(scr, trueM);
        }
        if (!defVal && trueM.length > 0) return mkMemberSet(scr, trueM);
        if (defVal && falseM.length > 0) return mkNot(mkMemberSet(scr, falseM));
      } else if (boolMemberMatch && defVal !== null) {
        if (!defVal && falseM.length === 0) return mkMemberSet(scr, trueM);
        if (defVal && trueM.length === 0) return mkNot(mkMemberSet(scr, falseM));
      }
      const armNodes = expr.arms.map(arm => {
        const subEnv = new Map(env);
        const patKey = renderPatKey(arm.pattern, subEnv, counter);
        return { kind: 'node' as const, tag: `arm:${patKey}`, args: [rec(arm.expr, subEnv)] };
      });
      return { kind: 'node', tag: `match:${expr.byPriority}`, args: [scr, ...armNodes] };
    }
    case 'quantified': {
      const iterExpr = resolveIrProjectionTarget(expr.iter);
      if (
        (iterExpr.kind === 'list_lit' || iterExpr.kind === 'set_lit') &&
        iterExpr.elements.length <= MAX_QUANT_UNROLL &&
        unrollBudget.n >= iterExpr.elements.length &&
        iterExpr.elements.every(el => !wouldCaptureFreeVar(el, expr.body))
      ) {
        unrollBudget.n -= Math.max(1, iterExpr.elements.length);
        const parts = iterExpr.elements.map(el => rec(substIrExpr(expr.body, new Map([[expr.item, el]]))));
        return expr.quantifier === 'exists' ? mkOr(parts) : mkAnd(parts);
      }
      const iter = rec(expr.iter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      return { kind: 'node', tag: `q:${expr.quantifier}:${b}`, args: [iter, rec(expr.body, subEnv)] };
    }
    case 'combinator': {
      const listExpr = resolveIrProjectionTarget(expr.list);
      if (
        (expr.combinator === 'list_any' || expr.combinator === 'list_all') &&
        (listExpr.kind === 'list_lit' || listExpr.kind === 'set_lit') &&
        listExpr.elements.length <= MAX_QUANT_UNROLL &&
        unrollBudget.n >= listExpr.elements.length &&
        listExpr.elements.every(el => !wouldCaptureFreeVar(el, expr.body))
      ) {
        unrollBudget.n -= Math.max(1, listExpr.elements.length);
        const parts = listExpr.elements.map(el => rec(substIrExpr(expr.body, new Map([[expr.itemParam, el]]))));
        return expr.combinator === 'list_all' ? mkAnd(parts) : mkOr(parts);
      }
      const listNode = rec(expr.list);
      const initNode = expr.init !== undefined ? rec(expr.init) : undefined;
      const itemB = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.itemParam, itemB);
      let accB = '';
      if (expr.accParam !== undefined) {
        accB = `$b${counter.n++}`;
        subEnv.set(expr.accParam, accB);
      }
      const bodyNode = rec(expr.body, subEnv);
      const sortKeys = expr.sortKeys ?? [];
      const sortNodes = sortKeys.map(sk => rec(sk.expr, subEnv));
      const dirs = sortKeys.map(sk => sk.direction).join(',');
      const args = [listNode, ...(initNode !== undefined ? [initNode] : []), bodyNode, ...sortNodes];
      return { kind: 'node', tag: `comb:${expr.combinator}:${itemB}:${accB}:${initNode !== undefined ? '1' : '0'}:${dirs}`, args };
    }
    case 'list_comp':
    case 'set_comp': {
      const iterNode = rec(expr.iter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      const args = [iterNode, rec(expr.expr, subEnv), ...(expr.where !== undefined ? [rec(expr.where, subEnv)] : [])];
      return { kind: 'node', tag: `${expr.kind}:${b}:${expr.where !== undefined ? '1' : '0'}`, args };
    }
    case 'map_of': {
      const entryNodes = expr.entries
        .map(e => ({ kind: 'node' as const, tag: 'kv', args: [rec(e.key), rec(e.value)] }))
        .sort((a, b) => normKey(a).localeCompare(normKey(b)));
      if (expr.comp === undefined) {
        return { kind: 'node', tag: 'map_of:lit', args: entryNodes };
      }
      const iterNode = rec(expr.comp.iter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.comp.item, b);
      const compArgs = [
        iterNode,
        rec(expr.comp.key, subEnv),
        rec(expr.comp.value, subEnv),
        ...(expr.comp.where !== undefined ? [rec(expr.comp.where, subEnv)] : []),
      ];
      return { kind: 'node', tag: `map_of:comp:${b}:${expr.comp.where !== undefined ? '1' : '0'}`, args: [...entryNodes, ...compArgs] };
    }
    case 'closure': {
      const rootsNode = rec(expr.roots);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      return { kind: 'node', tag: `closure:${expr.inclusive}:${expr.rootsIsSet}:${expr.stepIsSet}:${b}`, args: [rootsNode, rec(expr.step, subEnv)] };
    }
    case 'terminal': {
      const startNode = rec(expr.start);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      return { kind: 'node', tag: `terminal:${expr.maxHops ?? ''}:${b}`, args: [startNode, rec(expr.step, subEnv)] };
    }
    case 'join_over': {
      const iterNode = rec(expr.iter);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      return { kind: 'node', tag: `join_over:${expr.iterKind}:${b}`, args: [iterNode, rec(expr.body, subEnv)] };
    }
    case 'builtin':
      if (expr.name === 'some' && expr.args.length === 1) return mkSomeNode(rec(expr.args[0]!));
      return { kind: 'node', tag: `builtin:${expr.name}`, args: expr.args.map(a => rec(a)) };
    case 'call':
      if (expr.target.kind === 'union_variant' && expr.target.name === 'some' && expr.args.length === 1) {
        return mkSomeNode(rec(expr.args[0]!));
      }
      return { kind: 'node', tag: `call:${expr.target.kind}:${expr.target.area ?? ''}:${expr.target.name}`, args: expr.args.map(a => rec(a)) };
  }
}

/** Canonicalizes a pure `IrExpr` via bounded algebraic & e-graph rewrites. */
export function canonicalizeIrExpr(expr: IrExpr, env: ReadonlyMap<string, string> = new Map()): CanonNormResult {
  const node = toNode(expr, env, { n: 0 });
  return { key: normKey(node), node, size: normSize(node) };
}

/** Returns the canonical e-graph key for `expr`. */
export function canonicalExprKey(expr: IrExpr, env: ReadonlyMap<string, string> = new Map()): string {
  return canonicalizeIrExpr(expr, env).key;
}
