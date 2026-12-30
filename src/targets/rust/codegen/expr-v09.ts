/**
 * Canon 0.9 Rust expression emitters: `decimal` literals and all 14 `list_*`
 * combinators via Core `IrCombinatorExpr`, with lazy iterator fusion for
 * `list_filter` / `list_map` / `list_flat_map` pipelines ending in
 * `collect`, `list_fold`, `list_any`, `list_all`, `list_count`, `list_find`, or `sum`.
 */

import type { IrExpr } from '../../../core/ir/types.ts';
import type { IrCombinatorExpr, IrDecimalExpr } from '../../../core/ir/types-v09.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsDecimalIntermediateStrategy } from '../canon_rust.rules.canon.ts';
import { escapeRustIdent, nextTmp, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { emitOwnedRustExpr, rsBinderForBody, stripOuterParens, unwrapParensLabels, withRsScopedVar, wrapReceiver } from './expr-ownership.ts';
import { isCopyRsType } from './types-traits.ts';

function bindItem(
  itemRaw: string,
  itemType: SemType | undefined,
  borrowMode: 'ref' | undefined,
  ctx: RsCompileContext,
  bodyNode: IrExpr,
  emitBody: () => string,
): { readonly param: string; readonly body: string } {
  const param = rsBinderForBody(itemRaw, bodyNode);
  const body = withRsScopedVar(ctx, itemRaw, param, itemType, borrowMode, emitBody);
  return { param, body };
}

function isFusableStage(e: IrExpr): e is IrCombinatorExpr {
  const u = unwrapParensLabels(e);
  return (
    u.kind === 'combinator' &&
    ((u as IrCombinatorExpr).combinator === 'list_filter' ||
      (u as IrCombinatorExpr).combinator === 'list_map' ||
      (u as IrCombinatorExpr).combinator === 'list_flat_map')
  );
}

interface IterChain {
  readonly code: string;
  readonly isRef: boolean;
  readonly elemType: SemType;
}

function emitIterPipeline(
  srcExpr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): IterChain {
  const stages: IrCombinatorExpr[] = [];
  let cur: IrExpr = srcExpr;
  while (isFusableStage(cur)) {
    const stage = unwrapParensLabels(cur) as IrCombinatorExpr;
    stages.unshift(stage);
    cur = stage.list;
  }
  const baseU = unwrapType(cur.type);
  const baseElemTy: SemType = baseU.kind === 'list' || baseU.kind === 'set' ? baseU.elem : (stages[0]?.elemType ?? cur.type);
  const baseCopy = isCopyRsType(baseElemTy, ctx);
  let code = `${wrapReceiver(emit(cur, ctx))}.iter()${baseCopy ? '.copied()' : ''}`;
  let isRef = !baseCopy;
  let elemType = baseElemTy;

  for (const st of stages) {
    if (st.combinator === 'list_filter') {
      const stCopy = isCopyRsType(st.elemType, ctx);
      if (isRef) {
        const { param, body } = bindItem(st.itemParam, st.elemType, 'ref', ctx, st.body, () => emit(st.body, ctx));
        code += `.filter(|&${param}| ${stripOuterParens(body)})`;
      } else if (stCopy) {
        const { param, body } = bindItem(st.itemParam, st.elemType, undefined, ctx, st.body, () => emit(st.body, ctx));
        code += `.filter(|&${param}| ${stripOuterParens(body)})`;
      } else {
        const { param, body } = bindItem(st.itemParam, st.elemType, 'ref', ctx, st.body, () => emit(st.body, ctx));
        code += `.filter(|${param}| ${stripOuterParens(body)})`;
      }
      elemType = st.elemType;
    } else if (st.combinator === 'list_map') {
      const { param, body } = bindItem(
        st.itemParam,
        st.elemType,
        isRef ? 'ref' : undefined,
        ctx,
        st.body,
        () => emitOwnedRustExpr(st.body, emit, ctx),
      );
      code += `.map(|${param}| ${stripOuterParens(body)})`;
      isRef = false;
      const outU = unwrapType(st.type);
      elemType = outU.kind === 'list' ? outU.elem : st.body.type;
    } else {
      const { param, body } = bindItem(
        st.itemParam,
        st.elemType,
        isRef ? 'ref' : undefined,
        ctx,
        st.body,
        () => emitOwnedRustExpr(st.body, emit, ctx),
      );
      code += `.flat_map(|${param}| ${stripOuterParens(body)})`;
      isRef = false;
      const outU = unwrapType(st.type);
      elemType = outU.kind === 'list' ? outU.elem : st.body.type;
    }
  }

  return { code, isRef, elemType };
}

/** Fuses `sum(xs.filter(...).map(...))` into a single zero-allocation iterator chain. */
export function emitRustFusedSum(
  listExpr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string | undefined {
  if (!isFusableStage(listExpr)) return undefined;
  const chain = emitIterPipeline(listExpr, emit, ctx);
  return `${chain.code}${chain.isRef ? '.copied()' : ''}.sum::<${ctx.intType}>()`;
}

function emitCombinator(expr: IrCombinatorExpr, emit: (e: IrExpr, ctx: RsCompileContext) => string, ctx: RsCompileContext): string {
  const owned = (e: IrExpr) => emitOwnedRustExpr(e, emit, ctx);
  switch (expr.combinator) {
    case 'list_map':
    case 'list_filter':
    case 'list_flat_map': {
      const chain = emitIterPipeline(expr, emit, ctx);
      return `${chain.code}${chain.isRef ? '.cloned()' : ''}.collect::<Vec<_>>()`;
    }
    case 'list_fold': {
      const chain = emitIterPipeline(expr.list, emit, ctx);
      const accRaw = expr.accParam ?? 'acc';
      const acc = escapeRustIdent(accRaw);
      const prevA = ctx.vars.get(accRaw);
      const prevAB = ctx.borrowedParams?.get(acc);
      ctx.vars.set(accRaw, acc);
      if (ctx.borrowedParams) (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).delete(acc);
      const { param, body } = bindItem(
        expr.itemParam,
        expr.elemType,
        chain.isRef ? 'ref' : undefined,
        ctx,
        expr.body,
        () => owned(expr.body),
      );
      if (prevA === undefined) ctx.vars.delete(accRaw);
      else ctx.vars.set(accRaw, prevA);
      if (prevAB !== undefined && ctx.borrowedParams) {
        (ctx.borrowedParams as Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>).set(acc, prevAB);
      }
      const init = expr.init ? stripOuterParens(owned(expr.init)) : 'Default::default()';
      return `${chain.code}.fold(${init}, |${acc}, ${param}| ${stripOuterParens(body)})`;
    }
    case 'list_any': {
      const chain = emitIterPipeline(expr.list, emit, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, chain.isRef ? 'ref' : undefined, ctx, expr.body, () => emit(expr.body, ctx));
      return `${chain.code}.any(|${param}| ${stripOuterParens(body)})`;
    }
    case 'list_all': {
      const chain = emitIterPipeline(expr.list, emit, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, chain.isRef ? 'ref' : undefined, ctx, expr.body, () => emit(expr.body, ctx));
      return `${chain.code}.all(|${param}| ${stripOuterParens(body)})`;
    }
    case 'list_count': {
      const chain = emitIterPipeline(expr.list, emit, ctx);
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const usePatRef = chain.isRef || copyItem;
      const { param, body } = bindItem(expr.itemParam, expr.elemType, chain.isRef ? 'ref' : copyItem ? undefined : 'ref', ctx, expr.body, () => emit(expr.body, ctx));
      return `${chain.code}.filter(|${usePatRef ? '&' : ''}${param}| ${stripOuterParens(body)}).count() as ${ctx.intType}`;
    }
    case 'list_find': {
      const chain = emitIterPipeline(expr.list, emit, ctx);
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const usePatRef = chain.isRef || copyItem;
      const { param, body } = bindItem(expr.itemParam, expr.elemType, chain.isRef ? 'ref' : copyItem ? undefined : 'ref', ctx, expr.body, () => emit(expr.body, ctx));
      return `${chain.code}.find(|${usePatRef ? '&' : ''}${param}| ${stripOuterParens(body)})${chain.isRef ? '.cloned()' : ''}`;
    }
    case 'list_partition': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => emit(expr.body, ctx));
      const t = nextTmp(ctx, '_pt');
      const f = nextTmp(ctx, '_pf');
      const pushVal = copyItem ? param : `${param}.clone()`;
      const iterCall = copyItem ? `${listExpr}.iter().copied()` : `${listExpr}.iter()`;
      return `{ let (mut ${t}, mut ${f}) = (Vec::new(), Vec::new()); for ${param} in ${iterCall} { if ${stripOuterParens(body)} { ${t}.push(${pushVal}); } else { ${f}.push(${pushVal}); } } (${t}, ${f}) }`;
    }
    case 'list_dedup_by': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => owned(expr.body));
      const seen = nextTmp(ctx, '_seen');
      const out = nextTmp(ctx, '_out');
      const k = nextTmp(ctx, '_k');
      const pushVal = copyItem ? param : `${param}.clone()`;
      const iterCall = copyItem ? `${listExpr}.iter().copied()` : `${listExpr}.iter()`;
      return `{ let mut ${seen} = BTreeSet::new(); let mut ${out} = Vec::new(); for ${param} in ${iterCall} { let ${k} = ${body}; if ${seen}.insert(${k}) { ${out}.push(${pushVal}); } } ${out} }`;
    }
    case 'list_group_by': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => owned(expr.body));
      const out = nextTmp(ctx, '_grp');
      const k = nextTmp(ctx, '_k');
      const pushVal = copyItem ? param : `${param}.clone()`;
      const iterCall = copyItem ? `${listExpr}.iter().copied()` : `${listExpr}.iter()`;
      return `{ let mut ${out}: BTreeMap<_, Vec<_>> = BTreeMap::new(); for ${param} in ${iterCall} { let ${k} = ${body}; ${out}.entry(${k}).or_default().push(${pushVal}); } ${out} }`;
    }
    case 'list_sort_by': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const out = nextTmp(ctx, '_srt');
      const sortKeys = expr.sortKeys ?? [];
      if (sortKeys.length === 0) {
        const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => owned(expr.body));
        return `{ let mut ${out} = ${listExpr}.to_vec(); ${out}.sort_by_key(|${param}| ${body}); ${out} }`;
      }
      const cmps = sortKeys.map(sk => {
        const aBind = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, sk.expr, () => owned(sk.expr));
        const ka = aBind.body;
        const bindRef = copyItem ? `*` : '';
        return `let _ka = { let ${aBind.param} = ${bindRef}_a; ${ka} }; let _kb = { let ${aBind.param} = ${bindRef}_b; ${ka} }; let _c = ${sk.direction === 'desc' ? '_kb.cmp(&_ka)' : '_ka.cmp(&_kb)'}; if _c != std::cmp::Ordering::Equal { return _c; }`;
      });
      return `{ let mut ${out} = ${listExpr}.to_vec(); ${out}.sort_by(|_a, _b| { ${cmps.join(' ')} std::cmp::Ordering::Equal }); ${out} }`;
    }
    case 'list_min_by': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => owned(expr.body));
      const iterCall = copyItem ? `${listExpr}.iter().copied()` : `${listExpr}.iter()`;
      return `${iterCall}.min_by_key(|${param}| ${body})${copyItem ? '' : '.cloned()'}`;
    }
    case 'list_max_by': {
      const listExpr = wrapReceiver(emit(expr.list, ctx));
      const copyItem = isCopyRsType(expr.elemType, ctx);
      const { param, body } = bindItem(expr.itemParam, expr.elemType, copyItem ? undefined : 'ref', ctx, expr.body, () => owned(expr.body));
      const iterCall = copyItem ? `${listExpr}.iter().copied()` : `${listExpr}.iter()`;
      return `${iterCall}.max_by_key(|${param}| ${body})${copyItem ? '' : '.cloned()'}`;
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
