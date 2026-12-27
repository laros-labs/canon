/**
 * Core IR lowering helpers for Canon 0.10 `const` and `view` declarations.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Expr } from '../ast.ts';
import { parseAstCodecOpts } from '../config-codec-parse.ts';
import { resolveWireFieldName } from '../config-codec.ts';
import { lowerExpr, type LowerContext } from './lower-expr.ts';
import type { IrConst, IrExpr, IrView, IrViewClause, IrViewDeclassify } from './types.ts';
import type { SemType } from '../types.ts';

function selfFieldExpr(field: string, fieldType: SemType, srcType: SemType, span: Expr['span']): IrExpr {
  const selfNode: IrExpr = { kind: 'self', type: srcType, span };
  const targetKind = srcType.kind === 'record' || srcType.kind === 'atom' || srcType.kind === 'entity' ? srcType.kind : 'unknown';
  return {
    kind: 'field',
    target: selfNode,
    field,
    targetKind,
    ...(srcType.kind === 'record' || srcType.kind === 'atom' || srcType.kind === 'entity'
      ? { ...(srcType.area !== undefined ? { targetArea: srcType.area } : {}), ...(srcType.name !== undefined ? { targetName: srcType.name } : {}) }
      : {}),
    type: fieldType,
    span,
  };
}

function exprHasDeclassify(expr: Expr): boolean {
  switch (expr.kind) {
    case 'call':
      if (expr.callee.kind === 'ref' && expr.callee.name.segments.length === 1 && expr.callee.name.segments[0]!.name === 'declassify') {
        return true;
      }
      return exprHasDeclassify(expr.callee) || expr.args.some(exprHasDeclassify);
    case 'builtin':
      return expr.name === 'declassify' || expr.args.some(exprHasDeclassify);
    case 'paren':
      return exprHasDeclassify(expr.inner);
    case 'labeled':
      return exprHasDeclassify(expr.expr);
    case 'field':
    case 'tuple_proj':
      return exprHasDeclassify(expr.target);
    case 'unary':
      return exprHasDeclassify(expr.operand);
    case 'binary':
      return exprHasDeclassify(expr.left) || exprHasDeclassify(expr.right);
    case 'if':
      return exprHasDeclassify(expr.cond) || exprHasDeclassify(expr.thenExpr) || exprHasDeclassify(expr.elseExpr);
    case 'let':
      return exprHasDeclassify(expr.value) || exprHasDeclassify(expr.body);
    case 'list_lit':
    case 'set_lit':
    case 'tuple_lit':
      return expr.elements.some(exprHasDeclassify);
    case 'record_lit':
    case 'named_variant_lit':
      return expr.fields.some(f => exprHasDeclassify(f.value));
    case 'with':
      return exprHasDeclassify(expr.target) || expr.fields.some(f => exprHasDeclassify(f.value));
    case 'map_of':
      return (
        expr.entries.some(e => exprHasDeclassify(e.key) || exprHasDeclassify(e.value)) ||
        (expr.comp !== undefined &&
          (exprHasDeclassify(expr.comp.key) ||
            exprHasDeclassify(expr.comp.value) ||
            exprHasDeclassify(expr.comp.iter) ||
            (expr.comp.where !== undefined && exprHasDeclassify(expr.comp.where))))
      );
    case 'set_comp':
    case 'list_comp':
      return exprHasDeclassify(expr.expr) || exprHasDeclassify(expr.iter) || (expr.where !== undefined && exprHasDeclassify(expr.where));
    case 'closure':
      return exprHasDeclassify(expr.roots) || exprHasDeclassify(expr.step);
    case 'terminal':
      return exprHasDeclassify(expr.start) || exprHasDeclassify(expr.step);
    case 'join_over':
    case 'quantified':
      return exprHasDeclassify(expr.iter) || exprHasDeclassify(expr.body);
    case 'lambda':
      return exprHasDeclassify(expr.body);
    case 'match':
      return exprHasDeclassify(expr.scrutinee) || expr.arms.some(a => exprHasDeclassify(a.expr));
    case 'int':
    case 'decimal':
    case 'string':
    case 'bool':
    case 'unit':
    case 'none':
    case 'self':
    case 'unchanged_all':
    case 'state_field':
    case 'ref':
    case 'hole':
      return false;
    default: {
      const _exhaustive: never = expr;
      return _exhaustive;
    }
  }
}

/** Lowers all `const` declarations in `ctx.area` to `IrConst[]`. */
export function lowerAreaConsts(ctx: LowerContext): IrConst[] {
  const consts = ctx.area.consts;
  if (consts === undefined || consts.size === 0) return [];
  const out: IrConst[] = [];
  for (const info of consts.values()) {
    out.push({
      name: info.name,
      area: info.area,
      isPub: info.isPub,
      type: info.type,
      value: lowerExpr(info.decl.value, ctx, info.type),
      ...(info.resolvedValue !== undefined ? { resolvedValue: info.resolvedValue } : {}),
      span: info.decl.span,
    });
  }
  return out;
}

/** Lowers all `view` declarations in `ctx.area` to `IrView[]`, desugaring 1-line `redact f when G`. */
export function lowerAreaViews(ctx: LowerContext): IrView[] {
  const views = ctx.area.views;
  if (views === undefined || views.size === 0) return [];
  const out: IrView[] = [];
  for (const info of views.values()) {
    const codecOpts = parseAstCodecOpts(info.decl.codecOpts);
    const paramVars = new Map(ctx.vars);
    for (const p of info.params) paramVars.set(p.name, p.type);
    const viewCtx: LowerContext = { ...ctx, vars: paramVars, selfType: info.sourceType };
    const clauses: IrViewClause[] = [];

    for (const cl of info.decl.clauses) {
      if (cl.kind === 'keep') {
        const fn = cl.field.name;
        const ft = info.outputFields.get(fn) ?? { kind: 'error' };
        clauses.push({
          kind: 'keep',
          field: fn,
          wireName: info.wireNames.get(fn) ?? cl.wireAlias?.name ?? resolveWireFieldName(fn, codecOpts),
          type: ft,
          span: cl.span,
        });
      } else if (cl.kind === 'drop') {
        clauses.push({ kind: 'drop', field: cl.field.name, span: cl.span });
      } else if (cl.kind === 'redact') {
        const fn = cl.field.name;
        const outType = info.outputFields.get(fn) ?? { kind: 'error' };
        const whenExpr = lowerExpr(cl.whenExpr, viewCtx, { kind: 'bool' });
        let thenExpr: IrExpr;
        let elseExpr: IrExpr;
        if (cl.shorthand) {
          const baseFt = outType.kind === 'option' ? outType.elem : outType;
          const fieldRead = selfFieldExpr(fn, baseFt, info.sourceType, cl.span);
          thenExpr = { kind: 'builtin', name: 'some', args: [fieldRead], type: outType, span: cl.span };
          elseExpr = { kind: 'none', type: outType, span: cl.span };
        } else {
          thenExpr = lowerExpr(cl.thenExpr!, viewCtx, outType);
          elseExpr = lowerExpr(cl.elseExpr!, viewCtx, outType);
        }
        clauses.push({
          kind: 'redact',
          field: fn,
          wireName: info.wireNames.get(fn) ?? resolveWireFieldName(fn, codecOpts),
          outType,
          whenExpr,
          thenExpr,
          elseExpr,
          shorthand: cl.shorthand,
          span: cl.span,
        });
      } else {
        const cn = cl.name.name;
        const cType = info.outputFields.get(cn) ?? { kind: 'error' };
        const hasDeclassify = exprHasDeclassify(cl.expr);
        clauses.push({
          kind: 'compute',
          name: cn,
          wireName: info.wireNames.get(cn) ?? resolveWireFieldName(cn, codecOpts),
          type: cType,
          ...(cl.because !== undefined ? { because: cl.because.value } : {}),
          ...(hasDeclassify ? { hasDeclassify: true } : {}),
          expr: lowerExpr(cl.expr, viewCtx, cType),
          span: cl.span,
        });
      }
    }

    const declassifyExprs: IrViewDeclassify[] = [];
    for (const d of info.declassifyExprs ?? []) {
      const fType = info.outputFields.get(d.field) ?? { kind: 'error' };
      declassifyExprs.push({
        field: d.field,
        because: d.because,
        expr: lowerExpr(d.expr, viewCtx, fType),
        span: d.expr.span,
      });
    }

    out.push({
      name: info.name,
      area: info.area,
      isPub: info.isPub,
      sourceType: info.sourceType,
      params: info.params,
      ...(info.decl.codecOpts !== undefined ? { codecOpts } : {}),
      clauses,
      ...(declassifyExprs.length > 0 ? { declassifyExprs } : {}),
      outputFields: new Map(info.outputFields),
      wireNames: new Map(info.wireNames),
      span: info.decl.span,
    });
  }
  return out;
}
