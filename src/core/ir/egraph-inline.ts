/**
 * Capture-avoiding substitution and transitive local pure-call beta-inliner
 * for Core IR expressions (paired with `egraph-canon.ts`).
 */

import {
  alphaRenameExprBinders,
  collectFreeLocals,
  collectPatBinders,
  wouldCaptureFreeVar,
} from './egraph-alpha.ts';
import type { IrArea, IrExpr, IrOutcome, IrPat, IrRule } from './types.ts';

export { collectPatBinders, wouldCaptureFreeVar };

const MAX_CANON_INLINES = 64;
const MAX_UNROLL_BUDGET = 64;

function outcomeToExpr(outcome: IrOutcome, fallback: IrRule): IrExpr {
  if (outcome.kind === 'expr') return outcome.expr;
  return {
    kind: 'hole',
    ...(outcome.question !== undefined ? { question: outcome.question } : {}),
    type: outcome.type,
    span: outcome.span ?? fallback.span,
  };
}

function patToCondExpr(pat: IrPat, scr: IrExpr): IrExpr | null {
  const sp = pat.span;
  const boolT = { kind: 'bool' as const };
  switch (pat.kind) {
    case 'wildcard':
      return { kind: 'bool', value: true, type: boolT, span: sp };
    case 'binder':
      return pat.subset === undefined ? { kind: 'bool', value: true, type: boolT, span: sp } : null;
    case 'paren':
      return patToCondExpr(pat.inner, scr);
    case 'bool':
      return {
        kind: 'binary',
        op: '==',
        left: scr,
        right: { kind: 'bool', value: pat.value, type: boolT, span: sp },
        leftType: scr.type,
        rightType: boolT,
        type: boolT,
        span: sp,
      };
    case 'none':
      return {
        kind: 'binary',
        op: '==',
        left: scr,
        right: { kind: 'none', type: scr.type, span: sp },
        leftType: scr.type,
        rightType: scr.type,
        type: boolT,
        span: sp,
      };
    case 'variant': {
      if (pat.args.length !== 0) return null;
      const rhs: IrExpr = {
        kind: 'ctor_ref',
        ctorKind: pat.targetKind === 'enum' ? 'enum' : 'union_nullary',
        typeName: pat.typeName ?? '',
        memberOrVariant: pat.variantName,
        ordinal: pat.ordinal ?? 0,
        type: pat.type,
        span: sp,
      };
      return { kind: 'binary', op: '==', left: scr, right: rhs, leftType: scr.type, rightType: pat.type, type: boolT, span: sp };
    }
    case 'any_of': {
      const parts: IrExpr[] = [];
      for (const item of pat.items) {
        const c = patToCondExpr(item, scr);
        if (c === null) return null;
        parts.push(c);
      }
      if (parts.length === 0) return { kind: 'bool', value: false, type: boolT, span: sp };
      return parts.reduce((a, b) => ({
        kind: 'binary',
        op: 'or',
        left: a,
        right: b,
        leftType: boolT,
        rightType: boolT,
        type: boolT,
        span: sp,
      }));
    }
    default:
      return null;
  }
}

/** Lowers an `IrRule` body (`expr` or `cases`/`grid`) into a single `IrExpr`, or `null` if it contains `skip` guards. */
export function ruleBodyToExpr(rule: IrRule): IrExpr | null {
  if (rule.body.kind === 'expr') return rule.body.expr;
  if (rule.body.skips.length > 0) return null;
  const boolT = { kind: 'bool' as const };
  let acc: IrExpr =
    rule.body.otherwise !== undefined
      ? outcomeToExpr(rule.body.otherwise, rule)
      : { kind: 'hole', type: rule.returnType, span: rule.span };
  for (let i = rule.body.branches.length - 1; i >= 0; i--) {
    const br = rule.body.branches[i]!;
    const outExpr = outcomeToExpr(br.outcome, rule);
    const conds: IrExpr[] = [];
    if (br.patterns !== undefined) {
      for (let pIdx = 0; pIdx < br.patterns.length; pIdx++) {
        const param = rule.params[pIdx];
        if (param === undefined) return null;
        const pc = patToCondExpr(br.patterns[pIdx]!, { kind: 'local', name: param.name, type: param.type, span: br.span });
        if (pc === null) return null;
        conds.push(pc);
      }
    }
    if (br.condition !== undefined) conds.push(br.condition);
    if (conds.length === 0) {
      acc = outExpr;
    } else {
      const cond = conds.reduce((a, b) => ({
        kind: 'binary',
        op: 'and',
        left: a,
        right: b,
        leftType: boolT,
        rightType: boolT,
        type: boolT,
        span: br.span,
      }));
      acc = { kind: 'if', cond, thenExpr: outExpr, elseExpr: acc, type: rule.returnType, span: br.span };
    }
  }
  return acc;
}

function dropBinders(bindings: ReadonlyMap<string, IrExpr>, names: Iterable<string>): ReadonlyMap<string, IrExpr> {
  let next: Map<string, IrExpr> | null = null;
  for (const n of names) {
    if (bindings.has(n)) {
      if (next === null) next = new Map(bindings);
      next.delete(n);
    }
  }
  return next ?? bindings;
}

/** Iteratively peels `field`/`tuple_proj` over `record_lit`, `record_update`, and `tuple_lit` (up to 8 steps). */
export function resolveIrProjectionTarget(expr: IrExpr, maxSteps = 8): IrExpr {
  let cur = expr;
  for (let step = 0; step < maxSteps; step++) {
    while (cur.kind === 'paren' || cur.kind === 'labeled') {
      cur = cur.kind === 'paren' ? cur.inner : cur.expr;
    }
    if (cur.kind === 'field') {
      const fieldName = cur.field;
      let tgt = cur.target;
      while (tgt.kind === 'paren' || tgt.kind === 'labeled') tgt = tgt.kind === 'paren' ? tgt.inner : tgt.expr;
      if (tgt.kind === 'record_lit') {
        const hit = tgt.fields.find(f => f.name === fieldName);
        if (hit !== undefined) { cur = hit.value; continue; }
      } else if (tgt.kind === 'record_update') {
        const hit = tgt.fields.find(f => f.name === fieldName);
        if (hit !== undefined) { cur = hit.value; continue; }
        cur = { ...cur, target: tgt.target };
        continue;
      }
    } else if (cur.kind === 'tuple_proj') {
      let tgt = cur.target;
      while (tgt.kind === 'paren' || tgt.kind === 'labeled') tgt = tgt.kind === 'paren' ? tgt.inner : tgt.expr;
      if (tgt.kind === 'tuple_lit' && tgt.elements[cur.index] !== undefined) {
        cur = tgt.elements[cur.index]!;
        continue;
      }
    }
    break;
  }
  return cur;
}

function foldIrField(expr: Extract<IrExpr, { kind: 'field' }>, target: IrExpr): IrExpr {
  let u = target;
  for (let step = 0; step < 8; step++) {
    while (u.kind === 'paren' || u.kind === 'labeled') u = u.kind === 'paren' ? u.inner : u.expr;
    if (u.kind === 'record_lit') {
      const hit = u.fields.find(f => f.name === expr.field);
      if (hit !== undefined) return hit.value;
      break;
    }
    if (u.kind === 'record_update') {
      const hit = u.fields.find(f => f.name === expr.field);
      if (hit !== undefined) return hit.value;
      u = u.target;
      continue;
    }
    break;
  }
  return { ...expr, target: u };
}

function foldIrTupleProj(expr: Extract<IrExpr, { kind: 'tuple_proj' }>, target: IrExpr): IrExpr {
  let u = target;
  while (u.kind === 'paren' || u.kind === 'labeled') u = u.kind === 'paren' ? u.inner : u.expr;
  if (u.kind === 'tuple_lit' && u.elements[expr.index] !== undefined) return u.elements[expr.index]!;
  return { ...expr, target };
}

/** Capture-avoiding substitution over pure `IrExpr` trees. */
export function substIrExpr(expr: IrExpr, bindings: ReadonlyMap<string, IrExpr>): IrExpr {
  if (bindings.size === 0) return expr;
  const rec = (e: IrExpr, b = bindings) => substIrExpr(e, b);
  switch (expr.kind) {
    case 'local':
      return bindings.get(expr.name) ?? expr;
    case 'paren':
      return { ...expr, inner: rec(expr.inner) };
    case 'labeled':
      return { ...expr, expr: rec(expr.expr) };
    case 'field':
      return foldIrField(expr, rec(expr.target));
    case 'tuple_proj':
      return foldIrTupleProj(expr, rec(expr.target));
    case 'unary':
      return { ...expr, operand: rec(expr.operand) };
    case 'binary':
      return { ...expr, left: rec(expr.left), right: rec(expr.right) };
    case 'if':
      return { ...expr, cond: rec(expr.cond), thenExpr: rec(expr.thenExpr), elseExpr: rec(expr.elseExpr) };
    case 'let':
      return { ...expr, value: rec(expr.value), body: rec(expr.body, dropBinders(bindings, [expr.name])) };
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
    case 'map_of': {
      const entries = expr.entries.map(e => ({ ...e, key: rec(e.key), value: rec(e.value) }));
      if (expr.comp === undefined) return { ...expr, entries };
      const sub = dropBinders(bindings, [expr.comp.item]);
      return {
        ...expr,
        entries,
        comp: {
          ...expr.comp,
          iter: rec(expr.comp.iter),
          key: rec(expr.comp.key, sub),
          value: rec(expr.comp.value, sub),
          ...(expr.comp.where !== undefined ? { where: rec(expr.comp.where, sub) } : {}),
        },
      };
    }
    case 'quantified':
      return { ...expr, iter: rec(expr.iter), body: rec(expr.body, dropBinders(bindings, [expr.item])) };
    case 'set_comp':
    case 'list_comp': {
      const sub = dropBinders(bindings, [expr.item]);
      return { ...expr, iter: rec(expr.iter), expr: rec(expr.expr, sub), ...(expr.where !== undefined ? { where: rec(expr.where, sub) } : {}) };
    }
    case 'closure':
      return { ...expr, roots: rec(expr.roots), step: rec(expr.step, dropBinders(bindings, [expr.item])) };
    case 'terminal':
      return { ...expr, start: rec(expr.start), step: rec(expr.step, dropBinders(bindings, [expr.item])) };
    case 'join_over':
      return { ...expr, iter: rec(expr.iter), body: rec(expr.body, dropBinders(bindings, [expr.item])) };
    case 'combinator': {
      const sub = dropBinders(bindings, expr.accParam !== undefined ? [expr.itemParam, expr.accParam] : [expr.itemParam]);
      return {
        ...expr,
        list: rec(expr.list),
        ...(expr.init !== undefined ? { init: rec(expr.init) } : {}),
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
          return { ...arm, expr: rec(arm.expr, dropBinders(bindings, bs)) };
        }),
      };
    default:
      return expr;
  }
}

function inlineInner(
  expr: IrExpr,
  irArea: IrArea,
  depth: number,
  visiting: Set<string>,
  budget: { n: number },
  unrollBudget: { n: number },
  inlineCounter: { n: number },
): IrExpr {
  const rec = (e: IrExpr) => inlineInner(e, irArea, depth, visiting, budget, unrollBudget, inlineCounter);
  switch (expr.kind) {
    case 'paren':
      return { ...expr, inner: rec(expr.inner) };
    case 'labeled':
      return { ...expr, expr: rec(expr.expr) };
    case 'field':
      return foldIrField(expr, rec(expr.target));
    case 'tuple_proj':
      return foldIrTupleProj(expr, rec(expr.target));
    case 'unary':
      return { ...expr, operand: rec(expr.operand) };
    case 'binary':
      return { ...expr, left: rec(expr.left), right: rec(expr.right) };
    case 'if':
      return { ...expr, cond: rec(expr.cond), thenExpr: rec(expr.thenExpr), elseExpr: rec(expr.elseExpr) };
    case 'let':
      return { ...expr, value: rec(expr.value), body: rec(expr.body) };
    case 'builtin':
      return { ...expr, args: expr.args.map(rec) };
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return { ...expr, elements: expr.elements.map(rec) };
    case 'record_lit':
      return { ...expr, fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    case 'record_update':
      return { ...expr, target: rec(expr.target), fields: expr.fields.map(f => ({ ...f, value: rec(f.value) })) };
    case 'quantified': {
      const iter = rec(expr.iter);
      const resolved = resolveIrProjectionTarget(iter);
      if (
        (resolved.kind === 'list_lit' || resolved.kind === 'set_lit') &&
        resolved.elements.length <= 8 &&
        unrollBudget.n >= resolved.elements.length &&
        resolved.elements.every(el => !wouldCaptureFreeVar(el, expr.body))
      ) {
        const isAll = expr.quantifier === 'all';
        unrollBudget.n -= Math.max(1, resolved.elements.length);
        if (resolved.elements.length === 0) return { kind: 'bool', value: isAll, type: { kind: 'bool' }, span: expr.span };
        const op = isAll ? 'and' : 'or';
        let acc = rec(substIrExpr(expr.body, new Map([[expr.item, resolved.elements[0]!]])));
        for (let i = 1; i < resolved.elements.length; i++) {
          const next = rec(substIrExpr(expr.body, new Map([[expr.item, resolved.elements[i]!]])));
          acc = {
            kind: 'binary',
            op,
            left: acc,
            right: next,
            leftType: { kind: 'bool' },
            rightType: { kind: 'bool' },
            type: { kind: 'bool' },
            span: expr.span,
          };
        }
        return acc;
      }
      return { ...expr, iter, body: rec(expr.body) };
    }
    case 'combinator': {
      const list = rec(expr.list);
      const resolved = resolveIrProjectionTarget(list);
      if (
        (expr.combinator === 'list_any' || expr.combinator === 'list_all') &&
        (resolved.kind === 'list_lit' || resolved.kind === 'set_lit') &&
        resolved.elements.length <= 8 &&
        unrollBudget.n >= resolved.elements.length &&
        resolved.elements.every(el => !wouldCaptureFreeVar(el, expr.body))
      ) {
        const isAll = expr.combinator === 'list_all';
        unrollBudget.n -= Math.max(1, resolved.elements.length);
        if (resolved.elements.length === 0) return { kind: 'bool', value: isAll, type: { kind: 'bool' }, span: expr.span };
        const op = isAll ? 'and' : 'or';
        let acc = rec(substIrExpr(expr.body, new Map([[expr.itemParam, resolved.elements[0]!]])));
        for (let i = 1; i < resolved.elements.length; i++) {
          const next = rec(substIrExpr(expr.body, new Map([[expr.itemParam, resolved.elements[i]!]])));
          acc = {
            kind: 'binary',
            op,
            left: acc,
            right: next,
            leftType: { kind: 'bool' },
            rightType: { kind: 'bool' },
            type: { kind: 'bool' },
            span: expr.span,
          };
        }
        return acc;
      }
      return {
        ...expr,
        list,
        ...(expr.init !== undefined ? { init: rec(expr.init) } : {}),
        body: rec(expr.body),
        ...(expr.sortKeys !== undefined ? { sortKeys: expr.sortKeys.map(sk => ({ ...sk, expr: rec(sk.expr) })) } : {}),
      };
    }
    case 'set_comp':
    case 'list_comp':
      return { ...expr, iter: rec(expr.iter), expr: rec(expr.expr), ...(expr.where !== undefined ? { where: rec(expr.where) } : {}) };
    case 'match':
      return { ...expr, scrutinee: rec(expr.scrutinee), arms: expr.arms.map(a => ({ ...a, expr: rec(a.expr) })) };
    case 'call': {
      const args = expr.args.map(rec);
      const t = expr.target;
      if (depth > 0 && budget.n > 0 && (t.kind === 'rule' || t.kind === 'grid') && !t.isStateReader && t.area === irArea.areaName) {
        const key = `${t.area}::${t.name}`;
        const callee = irArea.rulesByName.get(t.name);
        if (callee !== undefined && callee.purity === 'pure' && !visiting.has(key) && callee.params.length === args.length) {
          let bodyExpr = ruleBodyToExpr(callee);
          if (bodyExpr !== null) {
            budget.n--;
            if (args.some(a => wouldCaptureFreeVar(a, bodyExpr!))) {
              const avoid = new Set<string>();
              collectFreeLocals(bodyExpr, new Set(), avoid);
              for (const a of args) collectFreeLocals(a, new Set(), avoid);
              bodyExpr = alphaRenameExprBinders(bodyExpr, inlineCounter, avoid);
            }
            const bindings = new Map<string, IrExpr>();
            for (let i = 0; i < callee.params.length; i++) bindings.set(callee.params[i]!.name, args[i]!);
            const nextVis = new Set(visiting);
            nextVis.add(key);
            return inlineInner(substIrExpr(bodyExpr, bindings), irArea, depth - 1, nextVis, budget, unrollBudget, inlineCounter);
          }
        }
      }
      return { ...expr, args };
    }
    default:
      return expr;
  }
}

/** Transitively beta-inlines local non-recursive pure `rule`/`grid` calls inside `expr`. */
export function inlineLocalPureCalls(expr: IrExpr, irArea: IrArea, maxDepth = 6): IrExpr {
  return inlineInner(expr, irArea, maxDepth, new Set(), { n: MAX_CANON_INLINES }, { n: MAX_UNROLL_BUDGET }, { n: 0 });
}
