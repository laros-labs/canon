/**
 * Enum/lattice ordinal helpers and async combinator / `map_of` emitters for
 * Canon's TypeScript StorePort codegen (`ts-store`).
 */

import type { IrCombinatorExpr, IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent, typeKey } from './names.ts';
import { cloneCmdCtx, vIdent, type CmdCtx } from './store-batch-emit.ts';
import { storeTypeToTS, type StoreAreaPlan } from './store-types.ts';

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
    case 'list_find':
      return `(await (async () => { for (const ${iv} of ${listExpr}) { if (${bodyExpr}) return ${iv}; } return null; })())`;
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
      return `(await (async () => { let _has = false; let _best!: ${itemTs}; let _bestK: unknown; for (const ${iv} of ${listExpr}) { const _k = ${bodyExpr}; if (!_has || (${cmp})(_k, _bestK) ${cmpOp}) { _has = true; _best = ${iv}; _bestK = _k; } } return _has ? _best : null; })())`;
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
