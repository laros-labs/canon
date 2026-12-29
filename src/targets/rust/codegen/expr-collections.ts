/**
 * Rust Edition 2024 emitters for collection comprehensions, quantifiers,
 * graph traversals (`closure`/`terminal`/`join_over`), entity field reads,
 * and extended Canon builtins (`unwrap_or`, `first`, `max_of`, `instances`, etc.).
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { escapeRustIdent, nextTmp, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';

function withVar<T>(ctx: RsCompileContext, rawName: string, rustName: string, varType: SemType | undefined, fn: () => T): T {
  const prevV = ctx.vars.get(rawName);
  const prevT = ctx.varTypes.get(rawName);
  ctx.vars.set(rawName, rustName);
  if (varType !== undefined) ctx.varTypes.set(rawName, varType);
  try {
    return fn();
  } finally {
    if (prevV === undefined) ctx.vars.delete(rawName);
    else ctx.vars.set(rawName, prevV);
    if (prevT === undefined) ctx.varTypes.delete(rawName);
    else ctx.varTypes.set(rawName, prevT);
  }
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
  if (tgtExpr === 'self_' && ctx.vars.get('self') === 'self_') {
    return `self_.${rsField}.clone()`;
  }
  if (targetTy.kind === 'entity') {
    const tbl = entityTableExpr(targetTy.area, targetTy.name, ctx);
    if (tbl !== undefined) {
      const entKey = typeKey(targetTy.area, targetTy.name);
      if (ctx.hasNextFallback && ctx.createdSnapEntities?.has(entKey)) {
        const found = ctx.entityTables?.get(entKey);
        const entField = found?.field ?? rsSnakeName(targetTy.name);
        return `${tbl}.get(&(${tgtExpr})).or_else(|| _created_snap_${entField}.get(&(${tgtExpr}))).expect(${rsStrLit(`live entity ${targetTy.name}`)}).${rsField}.clone()`;
      }
      return `${tbl}.get(&(${tgtExpr})).expect(${rsStrLit(`live entity ${targetTy.name}`)}).${rsField}.clone()`;
    }
  }
  if (targetTy.kind === 'atom' && targetTy.fields.size > 0) {
    const stateVar = ctx.stateVar ?? '_state';
    const found = ctx.atomFieldTables?.get(typeKey(targetTy.area, targetTy.name));
    if (found !== undefined) {
      return `${stateVar}.${found.field}.get(&(${tgtExpr})).expect(${rsStrLit(`atom ${targetTy.name}`)}).${rsField}.clone()`;
    }
  }
  return `${tgtExpr}.${rsField}.clone()`;
}

/** Emits Rust expressions for quantifiers, comprehensions, traversals, and unit/option/result nodes. */
export function emitRustCollectionExpr(
  expr: IrExpr,
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
): string | undefined {
  switch (expr.kind) {
    case 'quantified': {
      const iterExpr = emit(expr.iter, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const bodyExpr = withVar(ctx, expr.item, itemRs, expr.itemType, () => emit(expr.body, ctx));
      const method = expr.quantifier === 'all' ? 'all' : 'any';
      return `(${iterExpr}).iter().${method}(|${itemRs}| { let ${itemRs} = ${itemRs}.clone(); ${bodyExpr} })`;
    }
    case 'list_comp': {
      const iterExpr = emit(expr.iter, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const outTmp = nextTmp(ctx, '_lc');
      return withVar(ctx, expr.item, itemRs, expr.itemType, () => {
        const bodyExpr = emit(expr.expr, ctx);
        const condExpr = expr.where ? emit(expr.where, ctx) : undefined;
        const pushStmt = condExpr ? `if ${condExpr} { ${outTmp}.push(${bodyExpr}); }` : `${outTmp}.push(${bodyExpr});`;
        return `{ let mut ${outTmp} = Vec::new(); for ${itemRs} in (${iterExpr}).iter().cloned() { ${pushStmt} } ${outTmp} }`;
      });
    }
    case 'set_comp': {
      const iterExpr = emit(expr.iter, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const outTmp = nextTmp(ctx, '_sc');
      return withVar(ctx, expr.item, itemRs, expr.itemType, () => {
        const bodyExpr = emit(expr.expr, ctx);
        const condExpr = expr.where ? emit(expr.where, ctx) : undefined;
        const insStmt = condExpr ? `if ${condExpr} { ${outTmp}.insert(${bodyExpr}); }` : `${outTmp}.insert(${bodyExpr});`;
        return `{ let mut ${outTmp} = BTreeSet::new(); for ${itemRs} in (${iterExpr}).iter().cloned() { ${insStmt} } ${outTmp} }`;
      });
    }
    case 'map_of': {
      if (expr.comp === undefined) return undefined;
      const comp = expr.comp;
      const iterExpr = emit(comp.iter, ctx);
      const itemRs = escapeRustIdent(comp.item);
      const outTmp = nextTmp(ctx, '_mc');
      return withVar(ctx, comp.item, itemRs, comp.itemType, () => {
        const kExpr = emit(comp.key, ctx);
        const vExpr = emit(comp.value, ctx);
        const condExpr = comp.where ? emit(comp.where, ctx) : undefined;
        const insStmt = condExpr ? `if ${condExpr} { ${outTmp}.insert(${kExpr}, ${vExpr}); }` : `${outTmp}.insert(${kExpr}, ${vExpr});`;
        return `{ let mut ${outTmp} = BTreeMap::new(); for ${itemRs} in ${iterExpr} { ${insStmt} } ${outTmp} }`;
      });
    }
    case 'join_over': {
      const iterExpr = emit(expr.iter, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const outTy = unwrapType(expr.type);
      const outTmp = nextTmp(ctx, '_jo');
      return withVar(ctx, expr.item, itemRs, expr.itemType, () => {
        const bodyExpr = emit(expr.body, ctx);
        if (outTy.kind === 'set') {
          return `{ let mut ${outTmp} = BTreeSet::new(); for ${itemRs} in ${iterExpr} { ${outTmp}.extend(${bodyExpr}); } ${outTmp} }`;
        }
        if (outTy.kind === 'lattice' && outTy.members.length > 0) {
          const latRs = ctx.rsNameByKey.get(typeKey(outTy.area, outTy.name)) ?? rsPascalName(outTy.name);
          return `{ let mut ${outTmp} = ${latRs}::BOTTOM; for ${itemRs} in (${iterExpr}).iter().cloned() { ${outTmp} = ${outTmp}.join(${bodyExpr}); } ${outTmp} }`;
        }
        return `{ let mut ${outTmp} = Vec::new(); for ${itemRs} in ${iterExpr} { ${outTmp}.extend(${bodyExpr}); } ${outTmp} }`;
      });
    }
    case 'terminal': {
      const startExpr = emit(expr.start, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const curTmp = nextTmp(ctx, '_cur');
      const seenTmp = nextTmp(ctx, '_seen');
      const stepExpr = withVar(ctx, expr.item, itemRs, expr.itemType, () => emit(expr.step, ctx));
      return `{ let mut ${curTmp} = ${startExpr}; let mut ${seenTmp} = BTreeSet::new(); loop { if !${seenTmp}.insert(${curTmp}.clone()) { break None; } let ${itemRs} = ${curTmp}.clone(); match ${stepExpr} { Some(_next) => ${curTmp} = _next, None => break Some(${curTmp}), } } }`;
    }
    case 'closure': {
      const rootsExpr = emit(expr.roots, ctx);
      const itemRs = escapeRustIdent(expr.item);
      const resTmp = nextTmp(ctx, '_cl_res');
      const qTmp = nextTmp(ctx, '_cl_q');
      const stepExpr = withVar(ctx, expr.item, itemRs, expr.itemType, () => emit(expr.step, ctx));
      const seedLoop = expr.inclusive
        ? `for _r in ${rootsExpr} { if ${resTmp}.insert(_r.clone()) { ${qTmp}.push(_r); } }`
        : `for _r in ${rootsExpr} { ${qTmp}.push(_r); }`;
      const stepPush = expr.stepIsSet
        ? `for _n in ${stepExpr} { if ${resTmp}.insert(_n.clone()) { ${qTmp}.push(_n); } }`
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
): string | undefined {
  const a = (i: number) => emit(args[i]!, ctx);
  switch (name) {
    case 'unwrap_or':
      return `(${a(0)}).unwrap_or_else(|| ${a(1)})`;
    case 'is_some':
      return `(${a(0)}).is_some()`;
    case 'is_none':
      return `(${a(0)}).is_none()`;
    case 'first':
      return `(${a(0)}).first().cloned()`;
    case 'last':
      return `(${a(0)}).last().cloned()`;
    case 'max_of': {
      const iter = a(0);
      const def = args.length > 1 ? a(1) : 'Default::default()';
      return `(${iter}).into_iter().max().unwrap_or_else(|| ${def})`;
    }
    case 'min_of': {
      const iter = a(0);
      const def = args.length > 1 ? a(1) : 'Default::default()';
      return `(${iter}).into_iter().min().unwrap_or_else(|| ${def})`;
    }
    case 'join_of': {
      const iter = a(0);
      const def = args.length > 1 ? a(1) : 'Default::default()';
      const elemTy = unwrapType(args[0]!.type);
      const inner = elemTy.kind === 'list' || elemTy.kind === 'set' ? unwrapType(elemTy.elem) : undefined;
      if (inner && inner.kind === 'lattice') {
        const rsName = ctx.rsNameByKey.get(typeKey(inner.area, inner.name)) ?? rsPascalName(inner.name);
        return `(${iter}).into_iter().fold(${args.length > 1 ? def : `${rsName}::BOTTOM`}, |_a, _b| _a.join(_b))`;
      }
      return `(${iter}).into_iter().max().unwrap_or_else(|| ${def})`;
    }
    case 'meet_of': {
      const iter = a(0);
      const def = args.length > 1 ? a(1) : 'Default::default()';
      const elemTy = unwrapType(args[0]!.type);
      const inner = elemTy.kind === 'list' || elemTy.kind === 'set' ? unwrapType(elemTy.elem) : undefined;
      if (inner && inner.kind === 'lattice') {
        const rsName = ctx.rsNameByKey.get(typeKey(inner.area, inner.name)) ?? rsPascalName(inner.name);
        return `(${iter}).into_iter().fold(${args.length > 1 ? def : `${rsName}::TOP`}, |_a, _b| _a.meet(_b))`;
      }
      return `(${iter}).into_iter().min().unwrap_or_else(|| ${def})`;
    }
    case 'leq':
      return `(${a(0)}).leq(${a(1)})`;
    case 'join':
      return `(${a(0)}).join(${a(1)})`;
    case 'meet':
      return `(${a(0)}).meet(${a(1)})`;
    case 'inter':
      return `${a(0)}.intersection(&${a(1)}).cloned().collect::<BTreeSet<_>>()`;
    case 'to_set':
      return `${a(0)}.into_iter().collect::<BTreeSet<_>>()`;
    case 'to_list':
      return `${a(0)}.into_iter().collect::<Vec<_>>()`;
    case 'value_of':
      return `(${a(0)}).value_of()`;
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
      return a(0);
    case 'substr':
    case 'substring':
      return `(${a(0)}).chars().skip((${a(1)}) as usize).take(((${a(2)}) - (${a(1)})).max(0) as usize).collect::<String>()`;
    default:
      return undefined;
  }
}
