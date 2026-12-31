/**
 * Core IR lowering helpers for Canon 0.10 `const` and `view` declarations.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Expr, WorkflowStmt } from '../ast.ts';
import { resolveWorkflowStepTarget } from '../checker/workflow-check.ts';
import { parseAstCodecOpts } from '../config-codec-parse.ts';
import { resolveWireFieldName } from '../config-codec.ts';
import { resolveTypeExpr } from '../env.ts';
import { extractConstInt } from '../env-resolve-builtins.ts';
import { lowerExpr, lowerPattern, type LowerContext } from './lower-expr.ts';
import type { IrConst, IrExpr, IrPat, IrView, IrViewClause, IrViewDeclassify, IrWorkflow, IrWorkflowStmt } from './types.ts';
import { unwrapType, type SemType } from '../types.ts';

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
          const redactCtx: LowerContext = paramVars.has(fn) ? viewCtx : { ...viewCtx, selfFieldAliases: new Map([[fn, outType]]) };
          thenExpr = lowerExpr(cl.thenExpr!, redactCtx, outType);
          elseExpr = lowerExpr(cl.elseExpr!, redactCtx, outType);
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

function lowerWorkflowStmts(stmts: readonly WorkflowStmt[], ctx: LowerContext, returnType: SemType): IrWorkflowStmt[] {
  const vars = new Map(ctx.vars);
  const stepCtx: LowerContext = { ...ctx, vars };
  const out: IrWorkflowStmt[] = [];

  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_let': {
        const expected = stmt.type !== undefined ? resolveTypeExpr(ctx.area, ctx.program, stmt.type, []) : undefined;
        const value = lowerExpr(stmt.value, stepCtx, expected);
        const type = expected ?? value.type;
        vars.set(stmt.name.name, type);
        out.push({ kind: 'wf_let', name: stmt.name.name, value, type, span: stmt.span });
        break;
      }
      case 'wf_step': {
        const resolved = resolveWorkflowStepTarget(stmt.target, ctx.area, ctx.program);
        if (resolved === null) break;
        if (resolved.kind === 'action') {
          const args = stmt.args.map((a, i) => lowerExpr(a, stepCtx, resolved.entry.params[i]?.type));
          if (stmt.bind !== undefined) vars.set(stmt.bind.name, resolved.resultType);
          out.push({
            kind: 'wf_step_action',
            ...(stmt.bind !== undefined ? { bind: stmt.bind.name } : {}),
            area: resolved.area,
            action: resolved.action,
            args,
            resultType: resolved.resultType,
            span: stmt.span,
          });
        } else if (resolved.kind === 'query') {
          const args = stmt.args.map((a, i) => lowerExpr(a, stepCtx, resolved.entry.params[i]?.type));
          const bind = stmt.bind?.name ?? '_';
          vars.set(bind, resolved.resultType);
          out.push({
            kind: 'wf_step_query',
            bind,
            area: resolved.area,
            query: resolved.query,
            args,
            resultType: resolved.resultType,
            span: stmt.span,
          });
        } else if (resolved.kind === 'port') {
          const args = stmt.args.map((a, i) => lowerExpr(a, stepCtx, resolved.opPlan.contract.params[i]?.type));
          const bind = stmt.bind?.name ?? '_';
          vars.set(bind, resolved.resultType);
          out.push({
            kind: 'wf_step_port',
            bind,
            area: resolved.area,
            port: resolved.port,
            op: resolved.op,
            args,
            resultType: resolved.resultType,
            span: stmt.span,
          });
        } else if (resolved.kind === 'workflow') {
          const args = stmt.args.map((a, i) => lowerExpr(a, stepCtx, resolved.params[i]?.type));
          if (stmt.bind !== undefined) vars.set(stmt.bind.name, resolved.returnType);
          out.push({
            kind: 'wf_step_workflow',
            ...(stmt.bind !== undefined ? { bind: stmt.bind.name } : {}),
            area: resolved.area,
            workflow: resolved.workflow,
            args,
            resultType: resolved.returnType,
            span: stmt.span,
          });
        }
        break;
      }
      case 'wf_for': {
        const iter = lowerExpr(stmt.iter, stepCtx);
        const iterU = unwrapType(iter.type);
        const isSet = iterU.kind === 'set';
        const itemType: SemType = iterU.kind === 'list' || iterU.kind === 'set' ? iterU.elem : { kind: 'error' };
        const limit = extractConstInt(stmt.limit, ctx.area.constInts, ctx.area, ctx.program) ?? 0;
        const bodyVars = new Map(vars);
        bodyVars.set(stmt.binder.name, itemType);
        const body = lowerWorkflowStmts(stmt.body, { ...stepCtx, vars: bodyVars }, returnType);
        out.push({ kind: 'wf_for', binder: stmt.binder.name, itemType, iter, isSet, limit, body, span: stmt.span });
        break;
      }
      case 'wf_if': {
        const cond = lowerExpr(stmt.cond, stepCtx, { kind: 'bool' });
        const thenStmts = lowerWorkflowStmts(stmt.thenStmts, { ...stepCtx, vars: new Map(vars) }, returnType);
        const elseStmts = lowerWorkflowStmts(stmt.elseStmts, { ...stepCtx, vars: new Map(vars) }, returnType);
        out.push({ kind: 'wf_if', cond, thenStmts, elseStmts, span: stmt.span });
        break;
      }
      case 'wf_step_sleep': {
        const duration = lowerExpr(stmt.duration, stepCtx);
        let cur = duration.type;
        const seen = new WeakSet<object>();
        while (cur.kind === 'refined_alias' && !seen.has(cur)) {
          seen.add(cur);
          cur = cur.base;
        }
        const du = unwrapType(cur);
        out.push({
          kind: 'wf_step_sleep',
          duration,
          durationKind: du.kind === 'duration' ? 'duration' : 'int_ms',
          span: stmt.span,
        });
        break;
      }
      case 'wf_match': {
        const scrutinee = lowerExpr(stmt.scrutinee, stepCtx);
        const collectBinds = (p: IrPat, dest: Map<string, SemType>): void => {
          if (p.kind === 'binder') dest.set(p.name, p.type);
          else if (p.kind === 'paren' || p.kind === 'some' || p.kind === 'ok' || p.kind === 'err') collectBinds(p.inner, dest);
          else if (p.kind === 'tuple') for (const el of p.elements) collectBinds(el, dest);
          else if (p.kind === 'record') for (const fp of p.fieldPats) collectBinds(fp.pattern, dest);
          else if (p.kind === 'variant') for (const a of p.args) collectBinds(a, dest);
          else if (p.kind === 'any_of' && p.items[0] !== undefined) collectBinds(p.items[0], dest);
        };
        const arms = stmt.arms.map(arm => {
          const { irPat: pattern } = lowerPattern(arm.pattern, scrutinee.type, stepCtx);
          const armVars = new Map(vars);
          collectBinds(pattern, armVars);
          const stmts = lowerWorkflowStmts(arm.stmts, { ...stepCtx, vars: armVars }, returnType);
          return { pattern, stmts, span: arm.span };
        });
        out.push({
          kind: 'wf_match',
          ...(stmt.byPriority === true ? { byPriority: true } : {}),
          scrutinee,
          arms,
          span: stmt.span,
        });
        break;
      }
      case 'wf_return': {
        const value = lowerExpr(stmt.value, stepCtx, returnType);
        out.push({ kind: 'wf_return', value, span: stmt.span });
        break;
      }
      case 'wf_invalid_mutation':
        break;
    }
  }
  return out;
}

/** Lowers all `workflow` declarations in `ctx.area` to `IrWorkflow[]`. */
export function lowerAreaWorkflows(ctx: LowerContext): IrWorkflow[] {
  if (ctx.area.workflows.size === 0) return [];
  const out: IrWorkflow[] = [];
  for (const wf of ctx.area.workflows.values()) {
    const sig = ctx.area.workflowSigs?.get(wf.name.name);
    const params = sig?.params ?? [];
    const returnType = sig?.returnType ?? resolveTypeExpr(ctx.area, ctx.program, wf.returnType, []);

    const paramVars = new Map(ctx.vars);
    for (const p of params) paramVars.set(p.name, p.type);
    const wfCtx: LowerContext = { ...ctx, vars: paramVars };

    const requires = wf.requires.map(r => lowerExpr(r, wfCtx, { kind: 'bool' }));
    const refuses = wf.refuses.map(r => ({
      cond: lowerExpr(r.condition, wfCtx, { kind: 'bool' }),
      error: lowerExpr(r.errorExpr, wfCtx),
      rationale: r.because.value,
      span: r.span,
    }));
    const ensures = wf.ensures.map(e => {
      const ensVars = new Map(paramVars);
      const binderName = e.binder?.name ?? 'result';
      ensVars.set(binderName, returnType);
      return {
        binder: binderName,
        pred: lowerExpr(e.expr, { ...wfCtx, vars: ensVars }, { kind: 'bool' }),
        span: e.span,
      };
    });
    const body = lowerWorkflowStmts(wf.body, wfCtx, returnType);
    out.push({
      name: wf.name.name,
      isPub: wf.isPub === true,
      params,
      returnType,
      requires,
      refuses,
      ensures,
      body,
      rationale: wf.because.value,
      span: wf.span,
    });
  }
  return out;
}
