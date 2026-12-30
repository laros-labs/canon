/**
 * Rust Edition 2024 emitters for collection comprehensions, quantifiers,
 * graph traversals (`closure`/`terminal`/`join_over`), entity field reads,
 * and extended Canon builtins (`unwrap_or`, `first`, `max_of`, `instances`, etc.).
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, nextTmp, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import {
  emitOwnedRustExpr,
  emitRefRustExpr,
  isConcreteRsType,
  isUnconstrainedEmptyCollection,
  isUnconstrainedEmptyOption,
  rsBinderForBody,
  stripOuterParens,
  withRsScopedVar as withVar,
  wrapReceiver,
} from './expr-ownership.ts';
import { isCopyRsType, rsType } from './types-state.ts';

function lookupFieldType(targetTy: SemType, field: string): SemType | undefined {
  if (targetTy.kind === 'record') return targetTy.fields.get(field);
  if (targetTy.kind === 'entity') return targetTy.fields.get(field)?.type;
  if (targetTy.kind === 'atom') return targetTy.fields.get(field);
  return undefined;
}

/** Resolves the `_state.<table_field>` expression for a Canon entity type, if local. */
export function entityTableExpr(area: string, name: string, ctx: RsCompileContext): string | undefined {
  const stateVar = ctx.stateVar ?? '_state';
  const key = typeKey(area, name);
  const found = ctx.entityTables?.get(key);
  if (found !== undefined) return `${stateVar}.${found.field}`;
  if (area === ctx.areaName) {
    return `${stateVar}.${rsSnakeName(name)}`;
  }
  return undefined;
}

/** Emits a field access, handling entity handle lookups through `_state.<table>`. */
export function emitRustFieldAccess(
  target: IrExpr,
  field: string,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string {
  const targetTy = unwrapType(target.type);
  const rsField = rsSnakeName(field);
  const tgtExpr = emit(target, ctx);
  const fType = lookupFieldType(targetTy, field);
  const suffix = fType !== undefined && isCopyRsType(fType, ctx) ? '' : '.clone()';
  if (tgtExpr === 'self_' && ctx.vars.get('self') === 'self_') {
    return `self_.${rsField}${suffix}`;
  }
  if (targetTy.kind === 'entity') {
    const tbl = entityTableExpr(targetTy.area, targetTy.name, ctx);
    if (tbl !== undefined) {
      const entKey = typeKey(targetTy.area, targetTy.name);
      const tgtRef = emitRefRustExpr(target, emit, ctx);
      if (ctx.hasNextFallback && ctx.createdSnapEntities?.has(entKey)) {
        const found = ctx.entityTables?.get(entKey);
        const entField = found?.field ?? rsSnakeName(targetTy.name);
        return `${tbl}.get(${tgtRef}).or_else(|| _created_snap_${entField}.get(${tgtRef})).expect(${rsStrLit(`live entity ${targetTy.name}`)}).${rsField}${suffix}`;
      }
      return `${tbl}.get(${tgtRef}).expect(${rsStrLit(`live entity ${targetTy.name}`)}).${rsField}${suffix}`;
    }
  }
  if (targetTy.kind === 'atom' && targetTy.fields.size > 0) {
    const stateVar = ctx.stateVar ?? '_state';
    const found = ctx.atomFieldTables?.get(typeKey(targetTy.area, targetTy.name));
    if (found !== undefined) {
      return `${stateVar}.${found.field}.get(${emitRefRustExpr(target, emit, ctx)}).expect(${rsStrLit(`atom ${targetTy.name}`)}).${rsField}${suffix}`;
    }
  }
  return `${tgtExpr}.${rsField}${suffix}`;
}

/** Emits Rust expressions for quantifiers, comprehensions, traversals, and unit/option/result nodes. */
export function emitRustCollectionExpr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string | undefined {
  switch (expr.kind) {
    case 'quantified': {
      const iterExpr = wrapReceiver(emit(expr.iter, ctx));
      const itemRs = rsBinderForBody(expr.item, expr.body);
      const isCopy = expr.itemType !== undefined && isCopyRsType(expr.itemType, ctx);
      const method = expr.quantifier === 'all' ? 'all' : 'any';
      const bodyExpr = withVar(ctx, expr.item, itemRs, expr.itemType, isCopy ? undefined : 'ref', () => emit(expr.body, ctx));
      return isCopy
        ? `${iterExpr}.iter().copied().${method}(|${itemRs}| ${bodyExpr})`
        : `${iterExpr}.iter().${method}(|${itemRs}| ${bodyExpr})`;
    }
    case 'list_comp': {
      const iterExpr = wrapReceiver(emit(expr.iter, ctx));
      const itemRs = rsBinderForBody(expr.item, expr.expr, expr.where);
      const isCopy = expr.itemType !== undefined && isCopyRsType(expr.itemType, ctx);
      const outTmp = nextTmp(ctx, '_lc');
      return withVar(ctx, expr.item, itemRs, expr.itemType, isCopy ? undefined : 'ref', () => {
        const bodyExpr = emitOwnedRustExpr(expr.expr, emit, ctx);
        const condExpr = expr.where ? stripOuterParens(emit(expr.where, ctx)) : undefined;
        const pushStmt = condExpr ? `if ${condExpr} { ${outTmp}.push(${bodyExpr}); }` : `${outTmp}.push(${bodyExpr});`;
        const iterCall = isCopy ? `${iterExpr}.iter().copied()` : `${iterExpr}.iter()`;
        return `{ let mut ${outTmp} = Vec::new(); for ${itemRs} in ${iterCall} { ${pushStmt} } ${outTmp} }`;
      });
    }
    case 'set_comp': {
      const iterExpr = wrapReceiver(emit(expr.iter, ctx));
      const itemRs = rsBinderForBody(expr.item, expr.expr, expr.where);
      const isCopy = expr.itemType !== undefined && isCopyRsType(expr.itemType, ctx);
      const outTmp = nextTmp(ctx, '_sc');
      return withVar(ctx, expr.item, itemRs, expr.itemType, isCopy ? undefined : 'ref', () => {
        const bodyExpr = emitOwnedRustExpr(expr.expr, emit, ctx);
        const condExpr = expr.where ? stripOuterParens(emit(expr.where, ctx)) : undefined;
        const insStmt = condExpr ? `if ${condExpr} { ${outTmp}.insert(${bodyExpr}); }` : `${outTmp}.insert(${bodyExpr});`;
        const iterCall = isCopy ? `${iterExpr}.iter().copied()` : `${iterExpr}.iter()`;
        return `{ let mut ${outTmp} = BTreeSet::new(); for ${itemRs} in ${iterCall} { ${insStmt} } ${outTmp} }`;
      });
    }
    case 'map_of': {
      if (expr.comp === undefined) return undefined;
      const comp = expr.comp;
      const iterExpr = wrapReceiver(emit(comp.iter, ctx));
      const itemRs = rsBinderForBody(comp.item, comp.key, comp.value);
      const isCopy = comp.itemType !== undefined && isCopyRsType(comp.itemType, ctx);
      const outTmp = nextTmp(ctx, '_mc');
      return withVar(ctx, comp.item, itemRs, comp.itemType, isCopy ? undefined : 'ref', () => {
        const kExpr = emitOwnedRustExpr(comp.key, emit, ctx);
        const vExpr = emitOwnedRustExpr(comp.value, emit, ctx);
        const condExpr = comp.where ? stripOuterParens(emit(comp.where, ctx)) : undefined;
        const insStmt = condExpr ? `if ${condExpr} { ${outTmp}.insert(${kExpr}, ${vExpr}); }` : `${outTmp}.insert(${kExpr}, ${vExpr});`;
        const iterCall = isCopy ? `${iterExpr}.iter().copied()` : `${iterExpr}.iter()`;
        return `{ let mut ${outTmp} = BTreeMap::new(); for ${itemRs} in ${iterCall} { ${insStmt} } ${outTmp} }`;
      });
    }
    case 'join_over': {
      const iterExpr = wrapReceiver(emit(expr.iter, ctx));
      const itemRs = rsBinderForBody(expr.item, expr.body);
      const isCopy = expr.itemType !== undefined && isCopyRsType(expr.itemType, ctx);
      const outTy = unwrapType(expr.type);
      const outTmp = nextTmp(ctx, '_jo');
      const iterCall = isCopy ? `${iterExpr}.iter().copied()` : `${iterExpr}.iter()`;
      return withVar(ctx, expr.item, itemRs, expr.itemType, isCopy ? undefined : 'ref', () => {
        const bodyExpr = emitOwnedRustExpr(expr.body, emit, ctx);
        if (outTy.kind === 'set') {
          return `{ let mut ${outTmp} = BTreeSet::new(); for ${itemRs} in ${iterCall} { ${outTmp}.extend(${bodyExpr}); } ${outTmp} }`;
        }
        if (outTy.kind === 'lattice' && outTy.members.length > 0) {
          const latRs = ctx.rsNameByKey.get(typeKey(outTy.area, outTy.name)) ?? rsPascalName(outTy.name);
          return `{ let mut ${outTmp} = ${latRs}::BOTTOM; for ${itemRs} in ${iterCall} { ${outTmp} = ${outTmp}.join(${bodyExpr}); } ${outTmp} }`;
        }
        return `{ let mut ${outTmp} = Vec::new(); for ${itemRs} in ${iterCall} { ${outTmp}.extend(${bodyExpr}); } ${outTmp} }`;
      });
    }
    case 'terminal': {
      const startExpr = emitOwnedRustExpr(expr.start, emit, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const curTmp = nextTmp(ctx, '_cur');
      const seenTmp = nextTmp(ctx, '_seen');
      const stepExpr = withVar(ctx, expr.item, itemRs, expr.itemType, undefined, () => emit(expr.step, ctx));
      return `{ let mut ${curTmp} = ${startExpr}; let mut ${seenTmp} = BTreeSet::new(); loop { if !${seenTmp}.insert(${curTmp}.clone()) { break None; } let ${itemRs} = ${curTmp}.clone(); match ${stepExpr} { Some(_next) => ${curTmp} = _next, None => break Some(${curTmp}), } } }`;
    }
    case 'closure': {
      const rootsExpr = expr.rootsIsSet ? emit(expr.roots, ctx) : emitOwnedRustExpr(expr.roots, emit, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const resTmp = nextTmp(ctx, '_cl_res');
      const qTmp = nextTmp(ctx, '_cl_q');
      const stepExpr = withVar(ctx, expr.item, itemRs, expr.itemType, undefined, () => emit(expr.step, ctx));
      const seedLoop = expr.rootsIsSet
        ? expr.inclusive
          ? `for _r in (${rootsExpr}).iter().cloned() { if ${resTmp}.insert(_r.clone()) { ${qTmp}.push(_r); } }`
          : `for _r in (${rootsExpr}).iter().cloned() { ${qTmp}.push(_r); }`
        : expr.inclusive
          ? `{ let _r = ${rootsExpr}; if ${resTmp}.insert(_r.clone()) { ${qTmp}.push(_r); } }`
          : `${qTmp}.push(${rootsExpr});`;
      const stepPush = expr.stepIsSet
        ? `for _n in (${stepExpr}).iter().cloned() { if ${resTmp}.insert(_n.clone()) { ${qTmp}.push(_n); } }`
        : `if let Some(_n) = ${stepExpr} { if ${resTmp}.insert(_n.clone()) { ${qTmp}.push(_n); } }`;
      return `{ let mut ${resTmp} = BTreeSet::new(); let mut ${qTmp} = Vec::new(); ${seedLoop} while let Some(${itemRs}) = ${qTmp}.pop() { ${stepPush} } ${resTmp} }`;
    }
    default:
      return undefined;
  }
}

/** Handles extended Canon builtins not covered in `expr-builtins.ts`. */
export function emitRustExtendedBuiltin(
  name: string,
  args: readonly IrExpr[],
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
  resultType?: SemType,
): string | undefined {
  const a = (i: number) => emit(args[i]!, ctx);
  const owned = (i: number) => emitOwnedRustExpr(args[i]!, emit, ctx);
  switch (name) {
    case 'unwrap_or':
      return `${wrapReceiver(a(0))}.clone().unwrap_or_else(|| ${owned(1)})`;
    case 'is_some':
      if (isUnconstrainedEmptyOption(args[0]!)) return 'Option::<()>::None.is_some()';
      return `${wrapReceiver(a(0))}.is_some()`;
    case 'is_none':
      if (isUnconstrainedEmptyOption(args[0]!)) return 'Option::<()>::None.is_none()';
      return `${wrapReceiver(a(0))}.is_none()`;
    case 'first':
    case 'last': {
      if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'option' && isConcreteRsType(resU.elem)
          ? `Option::<${rsType(resU.elem, ctx)}>::None`
          : 'None';
      }
      return `${wrapReceiver(a(0))}.${name}().cloned()`;
    }
    case 'max_of': {
      const iter = wrapReceiver(a(0));
      const def = args.length > 1 ? owned(1) : 'Default::default()';
      return `${iter}.iter().cloned().max().unwrap_or_else(|| ${def})`;
    }
    case 'min_of': {
      const iter = wrapReceiver(a(0));
      const def = args.length > 1 ? owned(1) : 'Default::default()';
      return `${iter}.iter().cloned().min().unwrap_or_else(|| ${def})`;
    }
    case 'join_of': {
      const iter = wrapReceiver(a(0));
      const def = args.length > 1 ? owned(1) : 'Default::default()';
      const elemTy = unwrapType(args[0]!.type);
      const inner = elemTy.kind === 'list' || elemTy.kind === 'set' ? unwrapType(elemTy.elem) : undefined;
      if (inner && inner.kind === 'lattice') {
        const rsName = ctx.rsNameByKey.get(typeKey(inner.area, inner.name)) ?? rsPascalName(inner.name);
        return `${iter}.iter().cloned().fold(${args.length > 1 ? def : `${rsName}::BOTTOM`}, |_a, _b| _a.join(_b))`;
      }
      return `${iter}.iter().cloned().max().unwrap_or_else(|| ${def})`;
    }
    case 'meet_of': {
      const iter = wrapReceiver(a(0));
      const def = args.length > 1 ? owned(1) : 'Default::default()';
      const elemTy = unwrapType(args[0]!.type);
      const inner = elemTy.kind === 'list' || elemTy.kind === 'set' ? unwrapType(elemTy.elem) : undefined;
      if (inner && inner.kind === 'lattice') {
        const rsName = ctx.rsNameByKey.get(typeKey(inner.area, inner.name)) ?? rsPascalName(inner.name);
        return `${iter}.iter().cloned().fold(${args.length > 1 ? def : `${rsName}::TOP`}, |_a, _b| _a.meet(_b))`;
      }
      return `${iter}.iter().cloned().min().unwrap_or_else(|| ${def})`;
    }
    case 'leq':
      return `${wrapReceiver(a(0))}.leq(${owned(1)})`;
    case 'join':
      return `${wrapReceiver(a(0))}.join(${owned(1)})`;
    case 'meet':
      return `${wrapReceiver(a(0))}.meet(${owned(1)})`;
    case 'inter':
      return `${wrapReceiver(a(0))}.intersection(${emitRefRustExpr(args[1]!, emit, ctx)}).cloned().collect::<BTreeSet<_>>()`;
    case 'to_set':
      return `${wrapReceiver(a(0))}.iter().cloned().collect::<BTreeSet<_>>()`;
    case 'to_list':
      return `${wrapReceiver(a(0))}.iter().cloned().collect::<Vec<_>>()`;
    case 'value_of':
      return `${wrapReceiver(a(0))}.value_of()`;
    case 'instances': {
      const arg0 = args[0];
      if (arg0 && arg0.kind === 'type_ref') {
        const tbl = entityTableExpr(arg0.area, arg0.name, ctx);
        if (tbl !== undefined) {
          return `${tbl}.keys().cloned().collect::<BTreeSet<_>>()`;
        }
      }
      return 'BTreeSet::new()';
    }
    case 'next':
      return emit(args[0]!, { ...ctx, stateVar: '_next', stateIsRef: false, hasNextFallback: false });
    case 'unchanged':
      return owned(0);
    case 'substr':
    case 'substring':
      return `(${a(0)}).chars().skip((${a(1)}) as usize).take(((${a(2)}) - (${a(1)})).max(0) as usize).collect::<String>()`;
    default:
      return undefined;
  }
}
