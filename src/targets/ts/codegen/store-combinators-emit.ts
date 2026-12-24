/**
 * Enum/lattice ordinal helpers and async combinator / `map_of` emitters for
 * Canon's TypeScript StorePort codegen (`ts-store`).
 */

import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrCombinatorExpr, IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent, typeKey } from './names.ts';
import { cloneCmdCtx, vIdent, type CmdCtx } from './store-batch-emit.ts';
import { pascalIdent, storeTypeToTS, type StoreAreaPlan, type StoreEntityPlan } from './store-types.ts';

export interface StoreEnumOrdinalInfo {
  readonly constName: string;
  readonly key: string;
  readonly members: readonly string[];
}

/** Collects all enum/lattice/subset ordinal tables referenced in `plan`. */
export function collectStoreEnumOrdinals(plan: StoreAreaPlan): readonly StoreEnumOrdinalInfo[] {
  const byKey = new Map<string, StoreEnumOrdinalInfo>();
  const register = (area: string, name: string, members: readonly string[]): void => {
    const k = typeKey(area, name);
    if (byKey.has(k)) return;
    const raw = plan.tsNameByKey.get(k) ?? sanitizeIdent(name);
    byKey.set(k, { constName: `ORDINAL_${raw}`, key: k, members });
  };
  const walk = (t: SemType, seen = new Set<string>()): void => {
    const u = unwrapType(t);
    if (u.kind === 'enum' || u.kind === 'lattice') {
      register(u.area, u.name, u.members);
      return;
    }
    if (u.kind === 'subset') {
      register(u.parentEnum.area, u.parentEnum.name, u.parentMembers ?? u.members);
      return;
    }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') return walk(u.elem, seen);
    if (u.kind === 'result') { walk(u.ok, seen); walk(u.err, seen); return; }
    if (u.kind === 'map') { walk(u.key, seen); walk(u.value, seen); return; }
    if (u.kind === 'tuple') { for (const el of u.elems) walk(el, seen); return; }
    if (u.kind === 'record') {
      const k = u.area && u.name ? `r:${typeKey(u.area, u.name)}` : undefined;
      if (k && seen.has(k)) return;
      if (k) seen.add(k);
      for (const ft of u.fields.values()) walk(ft, seen);
      return;
    }
    if (u.kind === 'union') {
      const k = `u:${typeKey(u.area, u.name)}`;
      if (seen.has(k)) return;
      seen.add(k);
      for (const [vn, ats] of u.variants) {
        for (const ft of u.namedVariants?.get(vn)?.map(f => f.type) ?? ats) walk(ft, seen);
      }
    }
  };
  for (const e of plan.entities) for (const f of e.physicalFields) walk(f.sem.type);
  for (const e of plan.depEntities) for (const f of e.physicalFields) walk(f.sem.type);
  for (const sf of plan.physicalStateFields) walk(sf.type);
  for (const a of plan.irArea.actions) {
    for (const p of a.params) walk(p.type);
    walk(a.returnType);
    walk(a.errorType);
  }
  for (const q of plan.irArea.queries) {
    for (const p of q.params) walk(p.type);
    walk(q.returnType);
    walk(q.errorType);
  }
  return [...byKey.values()];
}

/** Returns the emitted `ORDINAL_<Name>` constant name for an enum/lattice/subset type, or `undefined`. */
export function enumOrdinalConstForType(t: SemType, plan: StoreAreaPlan): string | undefined {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const raw = plan.tsNameByKey.get(typeKey(u.area, u.name)) ?? sanitizeIdent(u.name);
    return `ORDINAL_${raw}`;
  }
  if (u.kind === 'subset') {
    const raw = plan.tsNameByKey.get(typeKey(u.parentEnum.area, u.parentEnum.name)) ?? sanitizeIdent(u.parentEnum.name);
    return `ORDINAL_${raw}`;
  }
  return undefined;
}

/** Emits a comparator function expression `(a, b) => number` respecting enum/lattice declaration order. */
export function storeCmpFnExpr(t: SemType, plan: StoreAreaPlan): string {
  const ord = enumOrdinalConstForType(t, plan);
  if (ord !== undefined) return `(_a: unknown, _b: unknown): number => (${ord}[_a as string] ?? 0) - (${ord}[_b as string] ?? 0)`;
  return 'compareStoreValues';
}

/** Emits a comparison expression `< 0 | == 0 | > 0` respecting enum/lattice declaration order. */
export function storeCmpCallExpr(t: SemType, left: string, right: string, plan: StoreAreaPlan): string {
  const ord = enumOrdinalConstForType(t, plan);
  if (ord !== undefined) return `((${ord}[${left} as string] ?? 0) - (${ord}[${right} as string] ?? 0))`;
  return `compareStoreValues(${left}, ${right})`;
}

export function findStoreEntityPlan(plan: StoreAreaPlan, area: string, entity: string): { readonly ent: StoreEntityPlan; readonly depPrefix: string } | undefined {
  if (area === plan.area.areaName) {
    const local = plan.entitiesByName.get(entity);
    return local !== undefined ? { ent: local, depPrefix: '' } : undefined;
  }
  const dep = plan.depEntitiesByKey.get(typeKey(area, entity));
  return dep !== undefined ? { ent: dep, depPrefix: pascalIdent(dep.area) } : undefined;
}

/** Compiles a Canon builtin call for TypeScript StorePort codegen; throws on unsupported builtins. */
export function compileStoreBuiltin(
  name: string,
  args: readonly IrExpr[],
  resultType: SemType,
  ctx: CmdCtx,
  compileExpr: (e: IrExpr, c: CmdCtx) => string,
  intLit: (n: bigint | number, usesBigInt: boolean) => string,
): string {
  const resU = unwrapType(resultType);
  const isDec = (t: SemType): boolean => unwrapType(t).kind === 'decimal';
  switch (name) {
    case 'next_seq': {
      const a0 = args[0];
      if (a0 !== undefined && a0.kind === 'state_field') return `(await _batch.nextSeq(${JSON.stringify(a0.field)}))`;
      throw new Error('next_seq target must be a state field');
    }
    case 'scan_all':
    case 'instances': {
      const u = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (u?.kind === 'entity') {
        const info = findStoreEntityPlan(ctx.plan, u.area, u.name);
        if (info !== undefined) return `(await _batch.listAll${info.depPrefix}${info.ent.pascal}()).map(_r => _r.${info.ent.keyField})`;
      }
      return '[]';
    }
    case 'live': {
      const u = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (u?.kind === 'entity') {
        const info = findStoreEntityPlan(ctx.plan, u.area, u.name);
        if (info !== undefined) return `((await _batch.get${info.depPrefix}${info.ent.pascal}Row(${compileExpr(args[0]!, ctx)})) !== undefined)`;
      }
      return 'false';
    }
    case 'some': {
      const v = compileExpr(args[0]!, ctx);
      return resU.kind === 'option' && needsBoxedOption(resU.elem) ? `canonSome(${v})` : v;
    }
    case 'ok': return `ok(${compileExpr(args[0]!, ctx)})`;
    case 'err': return `err(${compileExpr(args[0]!, ctx)})`;
    case 'is_ok': return `(${compileExpr(args[0]!, ctx)}).ok`;
    case 'is_err': return `!(${compileExpr(args[0]!, ctx)}).ok`;
    case 'size':
    case 'count':
      return ctx.usesBigInt ? `BigInt((${compileExpr(args[0]!, ctx)}).length)` : `(${compileExpr(args[0]!, ctx)}).length`;
    case 'len': {
      const at = unwrapType(args[0]!.type);
      const inner = at.kind === 'string' || (at.kind === 'refined' && at.base === 'string') ? `[...(${compileExpr(args[0]!, ctx)})].length` : `(${compileExpr(args[0]!, ctx)}).length`;
      return ctx.usesBigInt ? `BigInt(${inner})` : inner;
    }
    case 'is_empty': return `((${compileExpr(args[0]!, ctx)}).length === 0)`;
    case 'contains': {
      const at = unwrapType(args[0]!.type);
      if (at.kind === 'string' || (at.kind === 'refined' && at.base === 'string')) return `(${compileExpr(args[0]!, ctx)}).includes(${compileExpr(args[1]!, ctx)})`;
      return `((_xs: readonly unknown[], _el: unknown) => _xs.some(_y => storeValuesEqual(_y, _el)))(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    }
    case 'starts_with': return `(${compileExpr(args[0]!, ctx)}).startsWith(${compileExpr(args[1]!, ctx)})`;
    case 'ends_with': return `(${compileExpr(args[0]!, ctx)}).endsWith(${compileExpr(args[1]!, ctx)})`;
    case 'concat_str': return `((${compileExpr(args[0]!, ctx)}) + (${compileExpr(args[1]!, ctx)}))`;
    case 'trim': return `(${compileExpr(args[0]!, ctx)}).trim()`;
    case 'lower_ascii': return `(${compileExpr(args[0]!, ctx)}).toLowerCase()`;
    case 'upper_ascii': return `(${compileExpr(args[0]!, ctx)}).toUpperCase()`;
    case 'timestamp_of':
    case 'duration_of':
    case 'ticks_of':
      return compileExpr(args[0]!, ctx);
    case 'concat': return `[...(${compileExpr(args[0]!, ctx)}), ...(${compileExpr(args[1]!, ctx)})]`;
    case 'flatten': return `(${compileExpr(args[0]!, ctx)}).flat()`;
    case 'union_all': {
      const elT = resU.kind === 'set' || resU.kind === 'list' ? resU.elem : args[0]!.type;
      return `dedupSortBy((${compileExpr(args[0]!, ctx)}).flat(), _x => _x, ${storeCmpFnExpr(elT, ctx.plan)})`;
    }
    case 'slice': {
      const s = ctx.usesBigInt ? `Number(${compileExpr(args[1]!, ctx)})` : compileExpr(args[1]!, ctx);
      const e = ctx.usesBigInt ? `Number(${compileExpr(args[2]!, ctx)})` : compileExpr(args[2]!, ctx);
      return `(${compileExpr(args[0]!, ctx)}).slice(Math.max(0, ${s}), Math.max(0, ${e}))`;
    }
    case 'to_set': {
      const elT = resU.kind === 'set' ? resU.elem : args[0]!.type;
      return `dedupSortBy(${compileExpr(args[0]!, ctx)}, _x => _x, ${storeCmpFnExpr(elT, ctx.plan)})`;
    }
    case 'to_list': {
      const a0u = unwrapType(args[0]!.type);
      return a0u.kind === 'set' ? `dedupSortBy(${compileExpr(args[0]!, ctx)}, _x => _x, ${storeCmpFnExpr(a0u.elem, ctx.plan)})` : compileExpr(args[0]!, ctx);
    }
    case 'first':
    case 'last': {
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      const elTs = resU.kind === 'option' ? storeTypeToTS(resU.elem, ctx.plan) : 'unknown';
      const idxExpr = name === 'first' ? '_xs[0]!' : '_xs[_xs.length - 1]!';
      return `((_xs: readonly (${elTs})[]) => _xs.length > 0 ? ${boxed ? `canonSome(${idxExpr})` : idxExpr} : ${boxed ? 'canonNone()' : 'null'})(${compileExpr(args[0]!, ctx)})`;
    }
    case 'nth': {
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      const elTs = resU.kind === 'option' ? storeTypeToTS(resU.elem, ctx.plan) : 'unknown';
      const iCode = ctx.usesBigInt ? `Number(${compileExpr(args[1]!, ctx)})` : compileExpr(args[1]!, ctx);
      return `((_xs: readonly (${elTs})[], _i: number) => _i >= 0 && _i < _xs.length ? ${boxed ? 'canonSome(_xs[_i]!)' : '_xs[_i]!'} : ${boxed ? 'canonNone()' : 'null'})(${compileExpr(args[0]!, ctx)}, ${iCode})`;
    }
    case 'list_take': {
      const nCode = ctx.usesBigInt ? `Number(${compileExpr(args[1]!, ctx)})` : compileExpr(args[1]!, ctx);
      return `(${compileExpr(args[0]!, ctx)}).slice(0, Math.max(0, ${nCode}))`;
    }
    case 'map_empty': return '[]';
    case 'get': {
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      const vTs = resU.kind === 'option' ? storeTypeToTS(resU.elem, ctx.plan) : 'unknown';
      return `((_m: readonly (readonly [unknown, ${vTs}])[], _k: unknown) => { const _e = _m.find(_p => storeValuesEqual(_p[0], _k)); return _e !== undefined ? ${boxed ? 'canonSome(_e[1])' : '_e[1]'} : ${boxed ? 'canonNone()' : 'null'}; })(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    }
    case 'put': {
      const kTs = storeTypeToTS(args[1]!.type, ctx.plan);
      const vTs = storeTypeToTS(args[2]!.type, ctx.plan);
      return `((_m: readonly (readonly [${kTs}, ${vTs}])[], _k: ${kTs}, _v: ${vTs}): readonly (readonly [${kTs}, ${vTs}])[] => [..._m.filter(_p => !storeValuesEqual(_p[0], _k)), [_k, _v] as const].sort((_a, _b) => ${storeCmpCallExpr(args[1]!.type, '_a[0]', '_b[0]', ctx.plan)}))(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)})`;
    }
    case 'remove': {
      const mU = unwrapType(args[0]!.type);
      const kTs = mU.kind === 'map' ? storeTypeToTS(mU.key, ctx.plan) : 'unknown';
      const vTs = mU.kind === 'map' ? storeTypeToTS(mU.value, ctx.plan) : 'unknown';
      return `((_m: readonly (readonly [${kTs}, ${vTs}])[], _k: unknown) => _m.filter(_p => !storeValuesEqual(_p[0], _k)))(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    }
    case 'keys': {
      const mu = unwrapType(args[0]!.type);
      const cmp = mu.kind === 'map' ? storeCmpFnExpr(mu.key, ctx.plan) : 'compareStoreValues';
      return `dedupSortBy((${compileExpr(args[0]!, ctx)}).map(_p => _p[0]), _x => _x, ${cmp})`;
    }
    case 'values': {
      const mu = unwrapType(args[0]!.type);
      const cmp = mu.kind === 'map' ? storeCmpFnExpr(mu.value, ctx.plan) : 'compareStoreValues';
      return `dedupSortBy((${compileExpr(args[0]!, ctx)}).map(_p => _p[1]), _x => _x, ${cmp})`;
    }
    case 'entries': return compileExpr(args[0]!, ctx);
    case 'unwrap_or': {
      const optU = unwrapType(args[0]!.type);
      const fbTs = storeTypeToTS(resultType, ctx.plan);
      if (optU.kind === 'option' && needsBoxedOption(optU.elem)) {
        return `((_o: CanonOption<${fbTs}>, _fb: ${fbTs}) => _o.tag === "some" ? _o.value : _fb)(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
      }
      return `(${compileExpr(args[0]!, ctx)} ?? ${compileExpr(args[1]!, ctx)})`;
    }
    case 'min':
    case 'max': {
      const aTs = storeTypeToTS(args[0]!.type, ctx.plan);
      const op = name === 'min' ? '<= 0' : '>= 0';
      return `((_a: ${aTs}, _b: ${aTs}) => ${storeCmpCallExpr(args[0]!.type, '_a', '_b', ctx.plan)} ${op} ? _a : _b)(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    }
    case 'min_of':
    case 'max_of': {
      const elTs = storeTypeToTS(resultType, ctx.plan);
      const op = name === 'min_of' ? '<= 0' : '>= 0';
      return `(await (async () => { const _xs: readonly (${elTs})[] = ${compileExpr(args[0]!, ctx)}; if (_xs.length === 0) return ${compileExpr(args[1]!, ctx)}; return _xs.reduce((_a, _b) => ${storeCmpCallExpr(resultType, '_a', '_b', ctx.plan)} ${op} ? _a : _b); })())`;
    }
    case 'sum':
      return resU.kind === 'decimal'
        ? `sumCanonDecimals(${compileExpr(args[0]!, ctx)}, ${resU.scale})`
        : `(${compileExpr(args[0]!, ctx)}).reduce((_a, _b) => _a + _b, ${intLit(0, ctx.usesBigInt)})`;
    case 'next': return compileExpr(args[0]!, cloneCmdCtx(ctx, undefined, undefined, true));
    case 'round_decimal':
    case 'round':
      return `roundCanonDecimal(${compileExpr(args[0]!, ctx)}, Number(${compileExpr(args[1]!, ctx)}), ${compileExpr(args[2]!, ctx)} as CanonRoundingMode)`;
    case 'div_decimal':
    case 'div':
      return `divCanonDecimal(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, Number(${compileExpr(args[2]!, ctx)}), ${compileExpr(args[3]!, ctx)} as CanonRoundingMode)`;
    case 'fit_decimal':
      return `fitCanonDecimal(${compileExpr(args[0]!, ctx)}, Number(${compileExpr(args[1]!, ctx)}), Number(${compileExpr(args[2]!, ctx)}))`;
    case 'decimal_from_int':
      return `decimalFromInt(BigInt(${compileExpr(args[0]!, ctx)}), Number(${compileExpr(args[1]!, ctx)}))`;
    case 'abs_decimal':
      return `absCanonDecimal(${compileExpr(args[0]!, ctx)})`;
    case 'abs':
      return isDec(args[0]!.type) ? `absCanonDecimal(${compileExpr(args[0]!, ctx)})` : `((_n: ${ctx.usesBigInt ? 'bigint' : 'number'}) => _n < ${intLit(0, ctx.usesBigInt)} ? -_n : _n)(${compileExpr(args[0]!, ctx)})`;
    case 'neg':
      return isDec(args[0]!.type) ? `negCanonDecimal(${compileExpr(args[0]!, ctx)})` : `(-(${compileExpr(args[0]!, ctx)}))`;
    case 'interval_of': {
      const elT = resU.kind === 'interval' ? resU.elem : args[0]!.type;
      return `intervalOf(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(elT, ctx.plan)})`;
    }
    case 'interval_is_empty': {
      const iT = unwrapType(args[0]!.type);
      return `intervalIsEmpty(${compileExpr(args[0]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent': {
      const iT = unwrapType(args[0]!.type);
      const fn = name === 'interval_overlaps' ? 'intervalOverlaps' : name === 'interval_contains' ? 'intervalContains' : 'intervalAdjacent';
      return `${fn}(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_contains_elem': {
      const iT = unwrapType(args[0]!.type);
      return `intervalContainsElem(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[1]!.type, ctx.plan)})`;
    }
    case 'interval_intersect': {
      const iT = unwrapType(args[0]!.type);
      return `intervalIntersect(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_span': {
      const iT = unwrapType(args[0]!.type);
      const eu = iT.kind === 'interval' ? unwrapType(iT.elem) : undefined;
      const arg = compileExpr(args[0]!, ctx);
      if (eu?.kind === 'decimal') return `intervalSpanDecimal(${arg})`;
      if (eu?.kind === 'timestamp') return `intervalSpanTimestamp(${arg})`;
      return `intervalSpanInt({ start: BigInt((${arg}).start), end: BigInt((${arg}).end) })`;
    }
    case 'disjoint':
      return `((_a: readonly unknown[], _b: readonly unknown[]) => !_a.some(_x => _b.some(_y => storeValuesEqual(_x, _y))))(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'subset_of':
      return `((_a: readonly unknown[], _b: readonly unknown[]) => _a.every(_x => _b.some(_y => storeValuesEqual(_x, _y))))(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    default: throw new Error(`Unsupported builtin "${name}" in StorePort codegen`);
  }
}

/** Compiles all 14 Canon `list_*` combinators into async sequential TypeScript expressions. */
export function compileStoreCombinator(
  expr: IrCombinatorExpr,
  ctx: CmdCtx,
  nextTemp: (c: CmdCtx, pfx?: string) => string,
  intLit: (n: bigint | number, usesBigInt: boolean) => string,
  compileExpr: (e: IrExpr, c: CmdCtx) => string,
): string {
  const lv = nextTemp(ctx, '_ls');
  const iv = vIdent(expr.itemParam);
  const sub = cloneCmdCtx(ctx, new Map([[expr.itemParam, iv]]), new Map([[expr.itemParam, expr.elemType]]));
  const listExpr = compileExpr(expr.list, ctx);
  const bodyExpr = compileExpr(expr.body, sub);
  const itemTs = storeTypeToTS(expr.elemType, ctx.plan);

  switch (expr.combinator) {
    case 'list_map':
      return `(await (async () => { const ${lv} = ${listExpr}; const _res: (${storeTypeToTS(expr.body.type, ctx.plan)})[] = []; for (const ${iv} of ${lv}) { _res.push(${bodyExpr}); } return _res; })())`;
    case 'list_filter':
      return `(await (async () => { const ${lv} = ${listExpr}; const _res: (${itemTs})[] = []; for (const ${iv} of ${lv}) { if (${bodyExpr}) _res.push(${iv}); } return _res; })())`;
    case 'list_flat_map': {
      const u = unwrapType(expr.type);
      const elT = u.kind === 'list' ? u.elem : expr.body.type;
      return `(await (async () => { const ${lv} = ${listExpr}; const _res: (${storeTypeToTS(elT, ctx.plan)})[] = []; for (const ${iv} of ${lv}) { _res.push(...(${bodyExpr})); } return _res; })())`;
    }
    case 'list_any':
    case 'list_all': {
      const isAll = expr.combinator === 'list_all';
      return `(await (async () => { for (const ${iv} of ${listExpr}) { if (${isAll ? '!' : ''}(${bodyExpr})) return ${!isAll}; } return ${isAll}; })())`;
    }
    case 'list_count':
      return `(await (async () => { let _c = ${intLit(0, ctx.usesBigInt)}; for (const ${iv} of ${listExpr}) { if (${bodyExpr}) _c += ${intLit(1, ctx.usesBigInt)}; } return _c; })())`;
    case 'list_find': {
      const boxed = needsBoxedOption(expr.elemType);
      const hit = boxed ? `canonSome(${iv})` : iv;
      const miss = boxed ? 'canonNone()' : 'null';
      return `(await (async () => { for (const ${iv} of ${listExpr}) { if (${bodyExpr}) return ${hit}; } return ${miss}; })())`;
    }
    case 'list_fold': {
      const accVar = vIdent(expr.accParam ?? '_acc');
      const fSub = cloneCmdCtx(
        ctx,
        new Map([[expr.accParam ?? '_acc', accVar], [expr.itemParam, iv]]),
        new Map([[expr.accParam ?? '_acc', expr.accType ?? expr.type], [expr.itemParam, expr.elemType]]),
      );
      return `(await (async () => { let ${accVar} = ${compileExpr(expr.init!, ctx)}; for (const ${iv} of ${listExpr}) { ${accVar} = ${compileExpr(expr.body, fSub)}; } return ${accVar}; })())`;
    }
    case 'list_partition':
      return `(await (async () => { const _t: (${itemTs})[] = []; const _f: (${itemTs})[] = []; for (const ${iv} of ${listExpr}) { if (${bodyExpr}) _t.push(${iv}); else _f.push(${iv}); } return [_t, _f] as const; })())`;
    case 'list_dedup_by':
      return `(await (async () => { const _seen = new Set<string>(); const _res: (${itemTs})[] = []; for (const ${iv} of ${listExpr}) { const _kt = storeKeyTag(${bodyExpr}); if (_seen.has(_kt)) continue; _seen.add(_kt); _res.push(${iv}); } return _res; })())`;
    case 'list_group_by': {
      const keyT = expr.keyType ?? expr.body.type;
      const keyTs = storeTypeToTS(keyT, ctx.plan);
      const cmp = storeCmpFnExpr(keyT, ctx.plan);
      return `(await (async () => { const _groups = new Map<string, { readonly key: ${keyTs}; readonly items: (${itemTs})[] }>(); for (const ${iv} of ${listExpr}) { const _k = ${bodyExpr}; const _kt = storeKeyTag(_k); const _g = _groups.get(_kt); if (_g !== undefined) _g.items.push(${iv}); else _groups.set(_kt, { key: _k, items: [${iv}] }); } return [..._groups.values()].sort((_a, _b) => (${cmp})(_a.key, _b.key)).map(_g => [_g.key, _g.items] as const); })())`;
    }
    case 'list_sort_by': {
      const keys = expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? expr.body.type, span: expr.span }];
      const keyCols = keys.map((sk, idx) => {
        const cmp = storeCmpFnExpr(sk.keyType, ctx.plan);
        const signed = sk.direction === 'desc' ? `-_c${idx}` : `_c${idx}`;
        return `{ const _c${idx} = (${cmp})(_a.k[${idx}], _b.k[${idx}]); if (_c${idx} !== 0) return ${signed}; }`;
      });
      const evalKeys = keys.map(sk => compileExpr(sk.expr, sub)).join(', ');
      return `(await (async () => { const _items: { readonly v: ${itemTs}; readonly k: readonly unknown[]; readonly i: number }[] = []; let _idx = 0; for (const ${iv} of ${listExpr}) { _items.push({ v: ${iv}, k: [${evalKeys}], i: _idx++ }); } _items.sort((_a, _b) => { ${keyCols.join(' ')} return _a.i - _b.i; }); return _items.map(_e => _e.v); })())`;
    }
    case 'list_min_by':
    case 'list_max_by': {
      const keyT = expr.keyType ?? expr.body.type;
      const cmp = storeCmpFnExpr(keyT, ctx.plan);
      const cmpOp = expr.combinator === 'list_min_by' ? '< 0' : '> 0';
      const boxed = needsBoxedOption(expr.elemType);
      const outExpr = boxed ? '_has ? canonSome(_best) : canonNone()' : '_has ? _best : null';
      return `(await (async () => { let _has = false; let _best!: ${itemTs}; let _bestK: unknown; for (const ${iv} of ${listExpr}) { const _k = ${bodyExpr}; if (!_has || (${cmp})(_k, _bestK) ${cmpOp}) { _has = true; _best = ${iv}; _bestK = _k; } } return ${outExpr}; })())`;
    }
  }
}

/** Compiles `map_of` literals and comprehensions (using `resolvedAccessPath` when present). */
export function compileStoreMapOf(
  expr: Extract<IrExpr, { kind: 'map_of' }>,
  ctx: CmdCtx,
  nextTemp: (c: CmdCtx, pfx?: string) => string,
  compileExpr: (e: IrExpr, c: CmdCtx) => string,
  compileAccessPath: (ap: NonNullable<NonNullable<Extract<IrExpr, { kind: 'map_of' }>['comp']>['resolvedAccessPath']>, c: CmdCtx) => string,
  findKeyField: (plan: StoreAreaPlan, area: string, entity: string) => string,
): string {
  const keyTs = storeTypeToTS(expr.keyType, ctx.plan);
  const valTs = storeTypeToTS(expr.valType, ctx.plan);
  const cmp = storeCmpFnExpr(expr.keyType, ctx.plan);
  const sortCode = `(entries: (readonly [${keyTs}, ${valTs}])[]): readonly (readonly [${keyTs}, ${valTs}])[] => { const _m = new Map<string, readonly [${keyTs}, ${valTs}]>(); for (const _p of entries) _m.set(storeKeyTag(_p[0]), _p); return [..._m.values()].sort((_a, _b) => (${cmp})(_a[0], _b[0])); }`;
  if (expr.comp !== undefined) {
    const c = expr.comp;
    const iv = vIdent(c.item);
    const outVar = nextTemp(ctx, '_entries');
    const sub = cloneCmdCtx(ctx, new Map([[c.item, iv]]), new Map([[c.item, c.itemType]]));
    const kv = `[${compileExpr(c.key, sub)}, ${compileExpr(c.value, sub)}] as const`;
    if (c.resolvedAccessPath !== undefined) {
      const ap = c.resolvedAccessPath;
      const keyF = findKeyField(ctx.plan, ap.area, ap.entity);
      const filt = ap.residualFilter !== undefined ? compileExpr(ap.residualFilter, sub) : 'true';
      return `(await (async () => { const ${outVar}: (readonly [${keyTs}, ${valTs}])[] = []; for (const _row of ${compileAccessPath(ap, ctx)}) { const ${iv} = _row.${keyF}; if (${filt}) ${outVar}.push(${kv}); } return (${sortCode})(${outVar}); })())`;
    }
    const filt = c.where !== undefined ? compileExpr(c.where, sub) : 'true';
    return `(await (async () => { const ${outVar}: (readonly [${keyTs}, ${valTs}])[] = []; for (const ${iv} of ${compileExpr(c.iter, ctx)}) { if (${filt}) ${outVar}.push(${kv}); } return (${sortCode})(${outVar}); })())`;
  }
  const lit = expr.entries.map(en => `[${compileExpr(en.key, ctx)}, ${compileExpr(en.value, ctx)}] as const`).join(', ');
  return `(${sortCode})([${lit}])`;
}
