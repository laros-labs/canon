/**
 * AST-level Predicate-to-JSON-Schema Draft 2020-12 lowering pass.
 *
 * Lowers pure decision grids, `match` expressions, quantified collection
 * combinators (`list_all`, `list_any`, `list_count`, `not list_any`), full
 * propositional boolean algebra (`and`/`or`/`not`/`implies`), field presence,
 * literal equality, numeric bounds, and `len(...)` bounds.
 */

import type { Expr, GridDecl, Pattern, SinglePattern } from '../../core/ast.ts';
import { formatExpr } from '../../core/formatter/expr.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { asIntLiteral, unwrapParen } from '../../core/refinement-atoms.ts';
import {
  extractLiteral,
  extractSelfFieldPath,
  finalizeWithResiduals,
  isFieldOmitMode,
  isFieldPresentSchema,
  isSelfRef,
  mergeJsonSchemaFragments,
  trivialBoolSchema,
  unwrapSomeExpr,
  wrapFieldPath,
  type JsonSchemaObj,
  type PredicateLowerContext,
  type PredicateLowerResult,
} from './predicates-merge.ts';

export { finalizeWithResiduals, mergeJsonSchemaFragments, type JsonSchemaObj, type PredicateLowerContext, type PredicateLowerResult };

function boundKeyword(op: '<' | '<=' | '>' | '>=', n: number): JsonSchemaObj {
  switch (op) {
    case '<':
      return { exclusiveMaximum: n };
    case '<=':
      return { maximum: n };
    case '>':
      return { exclusiveMinimum: n };
    case '>=':
      return { minimum: n };
  }
}

function flipOp(op: '<' | '<=' | '>' | '>='): '<' | '<=' | '>' | '>=' {
  return op === '<' ? '>' : op === '<=' ? '>=' : op === '>' ? '<' : '<=';
}

function fieldTypeAt(selfType: SemType | undefined, path: readonly string[]): SemType | undefined {
  let cur = selfType;
  for (const seg of path) {
    if (cur === undefined) return undefined;
    const u = unwrapType(cur);
    if (u.kind === 'option') cur = u.elem;
    const uw = unwrapType(cur);
    if (uw.kind !== 'record') return undefined;
    cur = uw.fields.get(seg);
  }
  return cur;
}

function lenKeyword(targetType: SemType | undefined, op: '<' | '<=' | '>' | '>=' | '==', n: number): JsonSchemaObj {
  const u = targetType !== undefined ? unwrapType(targetType) : undefined;
  const isArr = u !== undefined && (u.kind === 'list' || u.kind === 'set' || u.kind === 'tuple' || u.kind === 'map');
  const minKey = isArr ? 'minItems' : 'minLength';
  const maxKey = isArr ? 'maxItems' : 'maxLength';
  switch (op) {
    case '==':
      return { [minKey]: n, [maxKey]: n };
    case '>=':
      return { [minKey]: n };
    case '>':
      return { [minKey]: n + 1 };
    case '<=':
      return { [maxKey]: n };
    case '<':
      return { [maxKey]: Math.max(0, n - 1) };
  }
}

function lowerCombinatorCall(expr: Expr, ctx: PredicateLowerContext): PredicateLowerResult | null {
  const e = unwrapParen(expr);
  if (e.kind !== 'builtin' && e.kind !== 'call') return null;
  const name =
    e.kind === 'builtin' ? e.name : e.callee.kind === 'ref' && e.callee.name.segments.length === 1 ? e.callee.name.segments[0]!.name : null;
  if ((name !== 'list_all' && name !== 'list_any') || e.args.length !== 2) return null;
  const path = extractSelfFieldPath(e.args[0]!, ctx.selfVar);
  const lam = unwrapParen(e.args[1]!);
  if (path === null || lam.kind !== 'lambda' || lam.params.length !== 1) return null;
  const fType = fieldTypeAt(ctx.selfType, path);
  const fu = fType !== undefined ? unwrapType(fType) : undefined;
  const elemType = fu?.kind === 'list' ? fu.elem : undefined;
  const sub = lowerPredicateToJsonSchema(lam.body, {
    ...ctx,
    selfVar: lam.params[0]!.name.name,
    ...(elemType !== undefined ? { selfType: elemType } : {}),
  });
  if (sub.schema === null) return { schema: null, residuals: sub.residuals };
  const leaf: JsonSchemaObj = name === 'list_all' ? { items: sub.schema } : { contains: sub.schema, minContains: 1 };
  return { schema: wrapFieldPath(path, leaf, ctx), residuals: sub.residuals };
}

function lowerListCountCompare(
  left: Expr,
  op: '==' | '<' | '<=' | '>' | '>=',
  right: Expr,
  ctx: PredicateLowerContext,
): PredicateLowerResult | null {
  const l = unwrapParen(left);
  const count = asIntLiteral(right);
  const lcName =
    l.kind === 'builtin'
      ? l.name
      : l.kind === 'call' && l.callee.kind === 'ref' && l.callee.name.segments.length === 1
        ? l.callee.name.segments[0]!.name
        : null;
  if (count === null || (l.kind !== 'builtin' && l.kind !== 'call') || lcName !== 'list_count' || l.args.length !== 2) return null;
  const path = extractSelfFieldPath(l.args[0]!, ctx.selfVar);
  const lam = unwrapParen(l.args[1]!);
  if (path === null || lam.kind !== 'lambda' || lam.params.length !== 1) return null;
  const fType = fieldTypeAt(ctx.selfType, path);
  const fu = fType !== undefined ? unwrapType(fType) : undefined;
  const elemType = fu?.kind === 'list' ? fu.elem : undefined;
  const sub = lowerPredicateToJsonSchema(lam.body, {
    ...ctx,
    selfVar: lam.params[0]!.name.name,
    ...(elemType !== undefined ? { selfType: elemType } : {}),
  });
  if (sub.schema === null) return { schema: null, residuals: sub.residuals };
  const containsObj: JsonSchemaObj = { contains: sub.schema };
  if (op === '==') {
    containsObj.minContains = count;
    containsObj.maxContains = count;
  } else if (op === '>=') containsObj.minContains = count;
  else if (op === '>') containsObj.minContains = count + 1;
  else if (op === '<=') {
    containsObj.minContains = 0;
    containsObj.maxContains = count;
  } else {
    containsObj.minContains = 0;
    containsObj.maxContains = Math.max(0, count - 1);
  }
  return { schema: wrapFieldPath(path, containsObj, ctx), residuals: sub.residuals };
}

function lowerPattern(pat: Pattern, target: Expr, ctx: PredicateLowerContext): JsonSchemaObj | null {
  if (pat.kind === 'any_of') {
    const branches = pat.items.map(item => lowerSinglePattern(item, target, ctx));
    return branches.every(b => b !== null) ? { anyOf: branches } : null;
  }
  return lowerSinglePattern(pat, target, ctx);
}

function lowerSinglePattern(pat: SinglePattern, target: Expr, ctx: PredicateLowerContext): JsonSchemaObj | null {
  if (pat.kind === 'wildcard' || pat.kind === 'binder') return {};
  if (pat.kind === 'paren') return lowerPattern(pat.inner, target, ctx);
  const path = extractSelfFieldPath(target, ctx.selfVar);
  if (!isSelfRef(target, ctx.selfVar) && path === null) return null;
  const wrap = (s: JsonSchemaObj) => (path !== null ? wrapFieldPath(path, s, ctx) : s);
  if (pat.kind === 'bool') return wrap({ const: pat.value });
  if (pat.kind === 'none') {
    if (path === null) return { type: 'null' };
    const f = path[path.length - 1]!;
    return wrapFieldPath(path.slice(0, -1), { not: isFieldPresentSchema(f, ctx.fieldWireName(f), ctx) }, ctx);
  }
  if (pat.kind === 'variant') {
    const last = pat.name.segments[pat.name.segments.length - 1]!.name;
    const areaName = pat.name.segments.length > 1 ? pat.name.segments[0]!.name : ctx.area.areaName;
    return wrap({ const: ctx.enumWireValue ? ctx.enumWireValue(areaName, '', last) : last });
  }
  return null;
}

function lowerSequentialBranches(
  entries: readonly { readonly cond: JsonSchemaObj | null; readonly outcome: Expr }[],
  expr: Expr,
  ctx: PredicateLowerContext,
): PredicateLowerResult {
  const branches: JsonSchemaObj[] = [];
  const priorNegations: JsonSchemaObj[] = [];
  const residuals: string[] = [];
  for (const entry of entries) {
    if (entry.cond === null) return { schema: null, residuals: [...residuals, formatExpr(expr)] };
    const outRes = lowerPredicateToJsonSchema(entry.outcome, ctx);
    if (outRes.schema === null) {
      residuals.push(...outRes.residuals);
      if (trivialBoolSchema(entry.cond) === true) break;
      priorNegations.push({ not: entry.cond });
      continue;
    }
    if (trivialBoolSchema(outRes.schema) !== false) {
      let branch: JsonSchemaObj = {};
      for (const neg of priorNegations) branch = mergeJsonSchemaFragments(branch, neg);
      branch = mergeJsonSchemaFragments(branch, entry.cond);
      branch = mergeJsonSchemaFragments(branch, outRes.schema);
      branches.push(branch);
    }
    if (trivialBoolSchema(entry.cond) === true) break;
    priorNegations.push({ not: entry.cond });
  }
  if (branches.length === 0) return { schema: residuals.length > 0 ? null : { not: {} }, residuals };
  return { schema: branches.length === 1 ? branches[0]! : { oneOf: branches }, residuals };
}

function lowerGridCall(expr: Expr, ctx: PredicateLowerContext): PredicateLowerResult | null {
  const e = unwrapParen(expr);
  if (e.kind !== 'call' || e.callee.kind !== 'ref' || e.callee.name.segments.length !== 1) return null;
  const fnName = e.callee.name.segments[0]!.name;
  if (ctx.visitedGrids?.has(fnName)) return null;
  const grid = ctx.area.spec.decls.find((d): d is GridDecl => d.kind === 'GridDecl' && d.name.name === fnName);
  if (grid === undefined || grid.params.length !== e.args.length) return null;
  const nextVisited = new Set(ctx.visitedGrids ?? []);
  nextVisited.add(fnName);
  const entries: { readonly cond: JsonSchemaObj | null; readonly outcome: Expr }[] = [];
  for (const row of grid.rows) {
    if (row.outcome.kind !== 'expr') return { schema: null, residuals: [formatExpr(e)] };
    let cond: JsonSchemaObj | null = {};
    for (let i = 0; i < row.patterns.length; i++) {
      const ps = lowerPattern(row.patterns[i]!, e.args[i]!, ctx);
      if (ps === null) {
        cond = null;
        break;
      }
      cond = mergeJsonSchemaFragments(cond, ps);
    }
    entries.push({ cond, outcome: row.outcome.expr });
  }
  return lowerSequentialBranches(entries, e, { ...ctx, visitedGrids: nextVisited });
}

function lowerMatchExpr(expr: Extract<Expr, { kind: 'match' }>, ctx: PredicateLowerContext): PredicateLowerResult {
  const entries = expr.arms.map(arm => ({ cond: lowerPattern(arm.pattern, expr.scrutinee, ctx), outcome: arm.expr }));
  return lowerSequentialBranches(entries, expr, ctx);
}

/** Lowers a Canon boolean predicate AST to a JSON Schema Draft 2020-12 fragment plus residual expressions. */
export function lowerPredicateToJsonSchema(rawExpr: Expr, ctx: PredicateLowerContext): PredicateLowerResult {
  const e = unwrapParen(rawExpr);
  if (e.kind === 'bool') return { schema: e.value ? {} : { not: {} }, residuals: [] };
  if (e.kind === 'match') return lowerMatchExpr(e, ctx);

  const comb = lowerCombinatorCall(e, ctx);
  if (comb !== null) return comb;
  const grid = lowerGridCall(e, ctx);
  if (grid !== null) return grid;

  if (e.kind === 'unary' && e.op === 'not') {
    const inner = unwrapParen(e.operand);
    const anyComb = lowerCombinatorCall(inner, ctx);
    const innerName =
      inner.kind === 'builtin'
        ? inner.name
        : inner.kind === 'call' && inner.callee.kind === 'ref' && inner.callee.name.segments.length === 1
          ? inner.callee.name.segments[0]!.name
          : null;
    if (anyComb !== null && innerName === 'list_any' && anyComb.schema !== null) {
      const props = anyComb.schema.properties as Record<string, JsonSchemaObj> | undefined;
      if (props !== undefined) {
        const key = Object.keys(props)[0]!;
        if (props[key]?.contains !== undefined) {
          return { schema: { properties: { [key]: { contains: props[key]!.contains, maxContains: 0 } } }, residuals: anyComb.residuals };
        }
      }
    }
    const sub = lowerPredicateToJsonSchema(inner, ctx);
    return sub.schema !== null ? { schema: { not: sub.schema }, residuals: sub.residuals } : { schema: null, residuals: sub.residuals };
  }

  if (e.kind === 'binary') {
    if (e.op === 'and') {
      const l = lowerPredicateToJsonSchema(e.left, ctx);
      const r = lowerPredicateToJsonSchema(e.right, ctx);
      const res = [...l.residuals, ...r.residuals];
      return l.schema !== null && r.schema !== null
        ? { schema: mergeJsonSchemaFragments(l.schema, r.schema), residuals: res }
        : { schema: l.schema ?? r.schema, residuals: res };
    }
    if (e.op === 'or') {
      const l = lowerPredicateToJsonSchema(e.left, ctx);
      const r = lowerPredicateToJsonSchema(e.right, ctx);
      return l.schema === null || r.schema === null
        ? { schema: null, residuals: [...l.residuals, ...r.residuals, formatExpr(e)] }
        : { schema: { anyOf: [l.schema, r.schema] }, residuals: [...l.residuals, ...r.residuals] };
    }
    if (e.op === 'implies') {
      const le = unwrapParen(e.left);
      const re = unwrapParen(e.right);
      if (
        le.kind === 'binary' &&
        le.op === '!=' &&
        unwrapParen(le.right).kind === 'none' &&
        re.kind === 'binary' &&
        re.op === '!=' &&
        unwrapParen(re.right).kind === 'none'
      ) {
        const lp = extractSelfFieldPath(le.left, ctx.selfVar);
        const rp = extractSelfFieldPath(re.left, ctx.selfVar);
        if (lp?.length === 1 && rp?.length === 1) {
          const lk = ctx.fieldWireName(lp[0]!);
          const rk = ctx.fieldWireName(rp[0]!);
          if (isFieldOmitMode(lp[0]!, lk, ctx) && isFieldOmitMode(rp[0]!, rk, ctx)) {
            return { schema: { dependentRequired: { [lk]: [rk] } }, residuals: [] };
          }
        }
      }
      const l = lowerPredicateToJsonSchema(e.left, ctx);
      const r = lowerPredicateToJsonSchema(e.right, ctx);
      return l.schema === null || r.schema === null
        ? { schema: null, residuals: [...l.residuals, ...r.residuals, formatExpr(e)] }
        : { schema: { if: l.schema, then: r.schema }, residuals: [...l.residuals, ...r.residuals] };
    }
    if (e.op === '==' || e.op === '!=') {
      const checkSide = (fieldSide: Expr, litSide: Expr): PredicateLowerResult | null => {
        const lPath = extractSelfFieldPath(fieldSide, ctx.selfVar);
        const someInner = unwrapSomeExpr(litSide);
        if (someInner !== null && lPath !== null) {
          const innerLit = extractLiteral(someInner, ctx);
          if (innerLit !== null && innerLit.value !== null) {
            const lastKey = ctx.fieldWireName(lPath[lPath.length - 1]!);
            const pos: JsonSchemaObj = { required: [lastKey], properties: { [lastKey]: { const: innerLit.value } } };
            const leaf: JsonSchemaObj = e.op === '==' ? pos : { not: pos };
            return { schema: lPath.length > 1 ? wrapFieldPath(lPath.slice(0, -1), leaf, ctx) : leaf, residuals: [] };
          }
        }
        const rLit = extractLiteral(litSide, ctx);
        if (lPath !== null && rLit !== null) {
          if (rLit.value === null) {
            const f = lPath[lPath.length - 1]!;
            const pos = isFieldPresentSchema(f, ctx.fieldWireName(f), ctx);
            const leaf: JsonSchemaObj = e.op === '!=' ? pos : { not: pos };
            return { schema: lPath.length > 1 ? wrapFieldPath(lPath.slice(0, -1), leaf, ctx) : leaf, residuals: [] };
          }
          return {
            schema: wrapFieldPath(lPath, e.op === '==' ? { const: rLit.value } : { not: { const: rLit.value } }, ctx),
            residuals: [],
          };
        }
        if (isSelfRef(fieldSide, ctx.selfVar) && rLit !== null) {
          return { schema: e.op === '==' ? { const: rLit.value } : { not: { const: rLit.value } }, residuals: [] };
        }
        return null;
      };
      const eqRes = checkSide(e.left, e.right) ?? checkSide(e.right, e.left);
      if (eqRes !== null) return eqRes;
    }
    if (e.op === '==' || e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=') {
      const lc = lowerListCountCompare(e.left, e.op, e.right, ctx);
      if (lc !== null) return lc;
      const lUn = unwrapParen(e.left);
      const rNum = asIntLiteral(e.right);
      const sizeOrLenName =
        lUn.kind === 'builtin'
          ? lUn.name
          : lUn.kind === 'call' && lUn.callee.kind === 'ref' && lUn.callee.name.segments.length === 1
            ? lUn.callee.name.segments[0]!.name
            : null;
      if (
        (sizeOrLenName === 'len' || sizeOrLenName === 'size') &&
        (lUn.kind === 'builtin' || lUn.kind === 'call') &&
        lUn.args.length === 1 &&
        rNum !== null
      ) {
        if (isSelfRef(lUn.args[0]!, ctx.selfVar)) return { schema: lenKeyword(ctx.selfType, e.op, rNum), residuals: [] };
        const p = extractSelfFieldPath(lUn.args[0]!, ctx.selfVar);
        if (p !== null) {
          if (p.length === 1 && ctx.selfType?.kind === 'record' && ctx.selfType.restField?.name === p[0]) {
            const req = ctx.recordRequiredCount ?? 0;
            const fixed = ctx.recordFixedCount ?? 0;
            const restSchema: JsonSchemaObj =
              e.op === '=='
                ? { minProperties: req + rNum, maxProperties: fixed + rNum }
                : e.op === '>='
                  ? { minProperties: req + rNum }
                  : e.op === '>'
                    ? { minProperties: req + rNum + 1 }
                    : e.op === '<='
                      ? { maxProperties: fixed + rNum }
                      : { maxProperties: fixed + Math.max(0, rNum - 1) };
            return { schema: restSchema, residuals: [] };
          }
          return { schema: wrapFieldPath(p, lenKeyword(fieldTypeAt(ctx.selfType, p), e.op, rNum), ctx), residuals: [] };
        }
      }
      if (e.op !== '==') {
        const lp = extractSelfFieldPath(e.left, ctx.selfVar);
        if (lp !== null && rNum !== null) return { schema: wrapFieldPath(lp, boundKeyword(e.op, rNum), ctx), residuals: [] };
        if (isSelfRef(e.left, ctx.selfVar) && rNum !== null) return { schema: boundKeyword(e.op, rNum), residuals: [] };
        const rp = extractSelfFieldPath(e.right, ctx.selfVar);
        const lNum = asIntLiteral(e.left);
        if (rp !== null && lNum !== null) return { schema: wrapFieldPath(rp, boundKeyword(flipOp(e.op), lNum), ctx), residuals: [] };
        if (isSelfRef(e.right, ctx.selfVar) && lNum !== null) return { schema: boundKeyword(flipOp(e.op), lNum), residuals: [] };
      }
    }
  }
  return { schema: null, residuals: [formatExpr(e)] };
}
