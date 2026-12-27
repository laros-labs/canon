/**
 * Algebraic normalization helpers lowering `CodeExprAst` into `CanonNormNode`.
 * Reuses `mkAnd`/`mkOr`/`mkEq`/`mkNot`/`mkMemberSet`/`dedupSortNodes` from `egraph-canon.ts`.
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `src/cli/` imports.
 */

import {
  dedupSortNodes,
  mkAnd,
  mkEq,
  mkMemberSet,
  mkNot,
  mkOr,
} from '../ir/egraph-canon.ts';
import { canonicalizeIfNode, isBoolLit, normKey, type CanonNormNode } from '../ir/egraph-node.ts';
import type { CodeExprAst } from './code-ast.ts';

export {
  dedupSortNodes as dedupSortNormNodes,
  mkAnd as mkCodeAnd,
  mkEq as mkCodeEq,
  mkMemberSet as mkCodeMemberSet,
  mkNot as mkCodeNot,
  mkOr as mkCodeOr,
};

const BOOL_TRUE: CanonNormNode = { kind: 'leaf', tag: 'bool:true' };
const BOOL_FALSE: CanonNormNode = { kind: 'leaf', tag: 'bool:false' };

export function normCodeIdent(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, '');
}

function mkArithAssoc(op: '+' | '*', raw: readonly CanonNormNode[]): CanonNormNode {
  const id = op === '+' ? 0n : 1n;
  let acc = id;
  const nonConst: CanonNormNode[] = [];
  for (const it of raw) {
    const list = it.kind === 'assoc' && it.op === op ? it.items : [it];
    for (const s of list) {
      if (s.kind === 'leaf' && s.tag.startsWith('int:')) {
        const v = BigInt(s.tag.slice(4));
        acc = op === '+' ? acc + v : acc * v;
      } else {
        nonConst.push(s);
      }
    }
  }
  if (op === '*' && acc === 0n) return { kind: 'leaf', tag: 'int:0' };
  const items = acc !== id ? [...nonConst, { kind: 'leaf' as const, tag: `int:${acc.toString()}` }] : nonConst;
  const sorted = items.map(n => [normKey(n), n] as const).sort((a, b) => a[0].localeCompare(b[0])).map(([, n]) => n);
  if (sorted.length === 0) return { kind: 'leaf', tag: `int:${id.toString()}` };
  if (sorted.length === 1) return sorted[0]!;
  return { kind: 'assoc', op, items: sorted };
}

export function codeExprToNormNode(expr: CodeExprAst, env: ReadonlyMap<string, string>, counter: { n: number }): CanonNormNode {
  const rec = (e: CodeExprAst, subEnv = env) => codeExprToNormNode(e, subEnv, counter);
  switch (expr.kind) {
    case 'bool':
      return expr.value ? BOOL_TRUE : BOOL_FALSE;
    case 'int':
      return { kind: 'leaf', tag: `int:${expr.value.toString()}` };
    case 'str':
      return { kind: 'leaf', tag: `str:${JSON.stringify(expr.value)}` };
    case 'null':
      return { kind: 'leaf', tag: 'none' };
    case 'var':
      return { kind: 'leaf', tag: `var:${env.get(expr.name) ?? expr.name}` };
    case 'field':
      return { kind: 'node', tag: `field:${expr.name}`, args: [rec(expr.target)] };
    case 'index':
      return { kind: 'node', tag: 'index', args: [rec(expr.target), rec(expr.index)] };
    case 'unary':
      return expr.op === 'not' ? mkNot(rec(expr.operand)) : { kind: 'un', op: '-', operand: rec(expr.operand) };
    case 'binary': {
      const l = rec(expr.left);
      const r = rec(expr.right);
      if (expr.op === 'and') return mkAnd([l, r]);
      if (expr.op === 'or') return mkOr([l, r]);
      if (expr.op === 'implies') return mkOr([mkNot(l), r]);
      if (expr.op === '==' || expr.op === '!=') return mkEq(expr.op, l, r);
      if (expr.op === '>') return { kind: 'bin', op: '<', left: r, right: l };
      if (expr.op === '>=') return { kind: 'bin', op: '<=', left: r, right: l };
      if (expr.op === '+' || expr.op === '*') return mkArithAssoc(expr.op, [l, r]);
      return { kind: 'bin', op: expr.op, left: l, right: r };
    }
    case 'in_list': {
      const ms = mkMemberSet(rec(expr.target), expr.items.map(i => rec(i)));
      return expr.negated ? mkNot(ms) : ms;
    }
    case 'if_expr': {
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
    case 'switch_expr': {
      let acc = expr.defaultExpr !== undefined ? rec(expr.defaultExpr) : { kind: 'leaf' as const, tag: 'hole' };
      const scr = rec(expr.scrutinee);
      for (let i = expr.cases.length - 1; i >= 0; i--) {
        const c = expr.cases[i]!;
        const cond = mkMemberSet(scr, c.values.map(v => rec(v)));
        const body = rec(c.body);
        if (isBoolLit(cond, true)) acc = body;
        else if (isBoolLit(cond, false)) continue;
        else acc = normKey(body) === normKey(acc) ? body : { kind: 'if', cond, thenNode: body, elseNode: acc };
      }
      return acc;
    }
    case 'list_quant': {
      const list = rec(expr.list);
      const b = `$b${counter.n++}`;
      const subEnv = new Map(env);
      subEnv.set(expr.item, b);
      return { kind: 'node', tag: `q:${expr.op === 'all' ? 'all' : 'exists'}:${b}`, args: [list, rec(expr.predicate, subEnv)] };
    }
    case 'call':
      return { kind: 'node', tag: `call:${expr.name}`, args: expr.args.map(a => rec(a)) };
  }
}
