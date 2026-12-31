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
import type { IrArea, IrExpr, IrFieldInit, IrOutcome, IrPat, IrRule, IrView } from './types.ts';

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
    case 'self':
      return bindings.get('self') ?? expr;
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

function tryUnrollCollectionQuant(
  iterExpr: IrExpr,
  itemName: string,
  body: IrExpr,
  isAll: boolean,
  span: IrExpr['span'],
  rec: (e: IrExpr) => IrExpr,
  unrollBudget: { n: number },
): IrExpr | null {
  const resolved = resolveIrProjectionTarget(iterExpr);
  if (
    (resolved.kind !== 'list_lit' && resolved.kind !== 'set_lit') ||
    resolved.elements.length > 8 ||
    unrollBudget.n < resolved.elements.length ||
    !resolved.elements.every(el => !wouldCaptureFreeVar(el, body))
  ) {
    return null;
  }
  unrollBudget.n -= Math.max(1, resolved.elements.length);
  if (resolved.elements.length === 0) return { kind: 'bool', value: isAll, type: { kind: 'bool' }, span };
  const op = isAll ? 'and' : 'or';
  let acc = rec(substIrExpr(body, new Map([[itemName, resolved.elements[0]!]])));
  for (let i = 1; i < resolved.elements.length; i++) {
    const next = rec(substIrExpr(body, new Map([[itemName, resolved.elements[i]!]])));
    acc = {
      kind: 'binary',
      op,
      left: acc,
      right: next,
      leftType: { kind: 'bool' },
      rightType: { kind: 'bool' },
      type: { kind: 'bool' },
      span,
    };
  }
  return acc;
}

/** Resolves a local `IrView` projection call target, stripping any optional `project_` prefix. */
export function resolveLocalViewCall(expr: IrExpr, irArea: IrArea): IrView | null {
  if (expr.kind !== 'call' || expr.target.kind !== 'unresolved') return null;
  if (expr.target.area !== undefined && expr.target.area !== irArea.areaName) return null;
  const views = irArea.views;
  if (views === undefined || views.length === 0) return null;
  const qualIdx = expr.target.name.lastIndexOf('::');
  if (qualIdx >= 0 && expr.target.name.slice(0, qualIdx) !== irArea.areaName) return null;
  const bare = qualIdx >= 0 ? expr.target.name.slice(qualIdx + 2) : expr.target.name;
  const viewName = bare.startsWith('project_') ? bare.slice('project_'.length) : bare;
  return views.find(v => v.name === viewName) ?? null;
}

/** Converts a local `IrView` into a `record_lit` of its lowered output fields (omitting `drop` clauses). */
export function viewToRecordExpr(view: IrView): IrExpr {
  const fields: IrFieldInit[] = [];
  const srcKind =
    view.sourceType.kind === 'atom' || view.sourceType.kind === 'entity' || view.sourceType.kind === 'record'
      ? view.sourceType.kind
      : 'unknown';
  for (const cl of view.clauses) {
    if (cl.kind === 'drop') continue;
    if (cl.kind === 'keep') {
      fields.push({
        name: cl.field,
        value: {
          kind: 'field',
          target: { kind: 'self', type: view.sourceType, span: cl.span },
          field: cl.field,
          targetKind: srcKind,
          type: cl.type,
          span: cl.span,
        },
        span: cl.span,
      });
    } else if (cl.kind === 'redact') {
      fields.push({
        name: cl.field,
        value: {
          kind: 'if',
          cond: cl.whenExpr,
          thenExpr: cl.thenExpr,
          elseExpr: cl.elseExpr,
          type: cl.outType,
          span: cl.span,
        },
        span: cl.span,
      });
    } else {
      fields.push({
        name: cl.name,
        value: cl.expr,
        span: cl.span,
      });
    }
  }
  return {
    kind: 'record_lit',
    fields,
    type: { kind: 'record', area: view.area, name: view.name, fields: view.outputFields },
    span: view.span,
  };
}

function inlineSubstitutedCall(
  bodyExpr: IrExpr,
  paramNames: readonly string[],
  args: readonly IrExpr[],
  key: string,
  irArea: IrArea,
  depth: number,
  visiting: Set<string>,
  budget: { n: number },
  unrollBudget: { n: number },
  inlineCounter: { n: number },
  inlineViews: boolean,
): IrExpr {
  budget.n--;
  let renamed = bodyExpr;
  if (args.some(a => wouldCaptureFreeVar(a, renamed))) {
    const avoid = new Set<string>();
    collectFreeLocals(renamed, new Set(), avoid);
    for (const a of args) collectFreeLocals(a, new Set(), avoid);
    renamed = alphaRenameExprBinders(renamed, inlineCounter, avoid);
  }
  const bindings = new Map<string, IrExpr>();
  for (let i = 0; i < paramNames.length; i++) bindings.set(paramNames[i]!, args[i]!);
  const nextVis = new Set(visiting);
  nextVis.add(key);
  return inlineInner(substIrExpr(renamed, bindings), irArea, depth - 1, nextVis, budget, unrollBudget, inlineCounter, inlineViews);
}

function inlineInner(
  expr: IrExpr,
  irArea: IrArea,
  depth: number,
  visiting: Set<string>,
  budget: { n: number },
  unrollBudget: { n: number },
  inlineCounter: { n: number },
  inlineViews: boolean,
): IrExpr {
  const rec = (e: IrExpr) => inlineInner(e, irArea, depth, visiting, budget, unrollBudget, inlineCounter, inlineViews);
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
    case 'let': {
      const val = rec(expr.value);
      const body = rec(expr.body);
      if (inlineViews && val.kind === 'record_lit' && !wouldCaptureFreeVar(val, body)) {
        return rec(substIrExpr(body, new Map([[expr.name, val]])));
      }
      return { ...expr, value: val, body };
    }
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
      const unrolled = tryUnrollCollectionQuant(iter, expr.item, expr.body, expr.quantifier === 'all', expr.span, rec, unrollBudget);
      return unrolled ?? { ...expr, iter, body: rec(expr.body) };
    }
    case 'combinator': {
      const list = rec(expr.list);
      if (expr.combinator === 'list_any' || expr.combinator === 'list_all') {
        const unrolled = tryUnrollCollectionQuant(
          list,
          expr.itemParam,
          expr.body,
          expr.combinator === 'list_all',
          expr.span,
          rec,
          unrollBudget,
        );
        if (unrolled !== null) return unrolled;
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
        const effDepth = callee?.isRec === true ? Math.min(depth, callee.maxDepth ?? 0) : depth;
        if (callee !== undefined && callee.purity === 'pure' && effDepth > 0 && !visiting.has(key) && callee.params.length === args.length) {
          const bodyExpr = ruleBodyToExpr(callee);
          if (bodyExpr !== null) {
            return inlineSubstitutedCall(
              bodyExpr,
              callee.params.map(p => p.name),
              args,
              key,
              irArea,
              effDepth,
              visiting,
              budget,
              unrollBudget,
              inlineCounter,
              inlineViews,
            );
          }
        }
      }
      if (inlineViews && depth > 0 && budget.n > 0) {
        const view = resolveLocalViewCall(expr, irArea);
        if (view !== null && args.length === view.params.length + 1) {
          const key = `view:${view.area}::${view.name}`;
          if (!visiting.has(key)) {
            return inlineSubstitutedCall(
              viewToRecordExpr(view),
              ['self', ...view.params.map(p => p.name)],
              args,
              key,
              irArea,
              depth,
              visiting,
              budget,
              unrollBudget,
              inlineCounter,
              true,
            );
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
  return inlineInner(expr, irArea, maxDepth, new Set(), { n: MAX_CANON_INLINES }, { n: MAX_UNROLL_BUDGET }, { n: 0 }, false);
}

/** Transitively beta-inlines local pure `rule`/`grid` AND local `view` projection calls inside `expr`. */
export function inlineLocalPureAndViewCalls(expr: IrExpr, irArea: IrArea, maxDepth = 6): IrExpr {
  return inlineInner(expr, irArea, maxDepth, new Set(), { n: MAX_CANON_INLINES }, { n: MAX_UNROLL_BUDGET }, { n: 0 }, true);
}
