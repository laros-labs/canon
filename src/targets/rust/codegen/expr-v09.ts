/**
 * Canon 0.9 Rust expression emitters: `decimal` literals and all 14 `list_*`
 * combinators via Core `IrCombinatorExpr`.
 */

import type { IrExpr } from '../../../core/ir/types.ts';
import type { IrCombinatorExpr, IrDecimalExpr } from '../../../core/ir/types-v09.ts';
import { rsDecimalIntermediateStrategy } from '../canon_rust.rules.canon.ts';
import { escapeRustIdent, nextTmp, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitOwnedRustExpr } from './expr-ownership.ts';

function bindItem(itemRaw: string, ctx: RsCompileContext, emitBody: () => string): { readonly param: string; readonly body: string } {
  const param = escapeRustIdent(itemRaw);
  const prev = ctx.vars.get(itemRaw);
  ctx.vars.set(itemRaw, param);
  const body = emitBody();
  if (prev === undefined) ctx.vars.delete(itemRaw);
  else ctx.vars.set(itemRaw, prev);
  return { param, body };
}

function emitCombinator(expr: IrCombinatorExpr, emit: (e: IrExpr, ctx: RsCompileContext) => string, ctx: RsCompileContext): string {
  const listExpr = emit(expr.list, ctx);
  const owned = (e: IrExpr) => emitOwnedRustExpr(e, emit, ctx);
  switch (expr.combinator) {
    case 'list_map': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      return `(${listExpr}).iter().cloned().map(|${param}| ${body}).collect::<Vec<_>>()`;
    }
    case 'list_filter': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      return `(${listExpr}).iter().cloned().filter(|${param}| { let ${param} = ${param}.clone(); ${body} }).collect::<Vec<_>>()`;
    }
    case 'list_flat_map': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      return `(${listExpr}).iter().cloned().flat_map(|${param}| ${body}).collect::<Vec<_>>()`;
    }
    case 'list_fold': {
      const accRaw = expr.accParam ?? 'acc';
      const acc = escapeRustIdent(accRaw);
      const prevA = ctx.vars.get(accRaw);
      ctx.vars.set(accRaw, acc);
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      if (prevA === undefined) ctx.vars.delete(accRaw);
      else ctx.vars.set(accRaw, prevA);
      const init = expr.init ? owned(expr.init) : 'Default::default()';
      return `(${listExpr}).iter().cloned().fold(${init}, |${acc}, ${param}| ${body})`;
    }
    case 'list_any': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      return `(${listExpr}).iter().cloned().any(|${param}| ${body})`;
    }
    case 'list_all': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      return `(${listExpr}).iter().cloned().all(|${param}| ${body})`;
    }
    case 'list_count': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      return `((${listExpr}).iter().cloned().filter(|${param}| { let ${param} = ${param}.clone(); ${body} }).count() as ${ctx.intType})`;
    }
    case 'list_find': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      return `(${listExpr}).iter().cloned().find(|${param}| { let ${param} = ${param}.clone(); ${body} })`;
    }
    case 'list_partition': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => emit(expr.body, ctx));
      const t = nextTmp(ctx, '_pt');
      const f = nextTmp(ctx, '_pf');
      return `{ let (mut ${t}, mut ${f}) = (Vec::new(), Vec::new()); for ${param} in (${listExpr}).iter().cloned() { if ({ let ${param} = ${param}.clone(); ${body} }) { ${t}.push(${param}); } else { ${f}.push(${param}); } } (${t}, ${f}) }`;
    }
    case 'list_dedup_by': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      const seen = nextTmp(ctx, '_seen');
      const out = nextTmp(ctx, '_out');
      const k = nextTmp(ctx, '_k');
      return `{ let mut ${seen} = BTreeSet::new(); let mut ${out} = Vec::new(); for ${param} in (${listExpr}).iter().cloned() { let ${k} = { let ${param} = ${param}.clone(); ${body} }; if ${seen}.insert(${k}) { ${out}.push(${param}); } } ${out} }`;
    }
    case 'list_group_by': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      const out = nextTmp(ctx, '_grp');
      const k = nextTmp(ctx, '_k');
      return `{ let mut ${out}: BTreeMap<_, Vec<_>> = BTreeMap::new(); for ${param} in (${listExpr}).iter().cloned() { let ${k} = { let ${param} = ${param}.clone(); ${body} }; ${out}.entry(${k}).or_default().push(${param}); } ${out} }`;
    }
    case 'list_sort_by': {
      const out = nextTmp(ctx, '_srt');
      const sortKeys = expr.sortKeys ?? [];
      if (sortKeys.length === 0) {
        const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
        return `{ let mut ${out} = (${listExpr}).clone(); ${out}.sort_by_key(|${param}| { let ${param} = ${param}.clone(); ${body} }); ${out} }`;
      }
      const cmps = sortKeys.map(sk => {
        const aBind = bindItem(expr.itemParam, ctx, () => owned(sk.expr));
        const ka = aBind.body;
        return `let _ka = { let ${aBind.param} = _a.clone(); ${ka} }; let _kb = { let ${aBind.param} = _b.clone(); ${ka} }; let _c = ${sk.direction === 'desc' ? '_kb.cmp(&_ka)' : '_ka.cmp(&_kb)'}; if _c != std::cmp::Ordering::Equal { return _c; }`;
      });
      return `{ let mut ${out} = (${listExpr}).clone(); ${out}.sort_by(|_a, _b| { ${cmps.join(' ')} std::cmp::Ordering::Equal }); ${out} }`;
    }
    case 'list_min_by': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      return `(${listExpr}).iter().cloned().min_by_key(|${param}| { let ${param} = ${param}.clone(); ${body} })`;
    }
    case 'list_max_by': {
      const { param, body } = bindItem(expr.itemParam, ctx, () => owned(expr.body));
      return `(${listExpr}).iter().cloned().max_by_key(|${param}| { let ${param} = ${param}.clone(); ${body} })`;
    }
  }
}

/** Emits a Rust expression for Canon 0.9 `decimal` and `combinator` IR nodes. */
export function emitRustV09Expr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string | undefined {
  if (expr.kind === 'decimal') {
    const d = expr as IrDecimalExpr;
    useRuntime(ctx, 'CanonDecimal');
    const strategy = rsDecimalIntermediateStrategy(d.mantissa.toString().replace('-', '').length > 18, false);
    if (strategy === 'rs_dec_wide_i256') {
      return `CanonDecimal::parse_literal(${rsStrLit(d.raw)}).unwrap()`;
    }
    return `CanonDecimal::new(${d.mantissa.toString()}i128, ${d.scale}u8).unwrap()`;
  }
  if (expr.kind === 'combinator') {
    return emitCombinator(expr as IrCombinatorExpr, emit, ctx);
  }
  return undefined;
}
