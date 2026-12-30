/**
 * Core `IrPat` -> Rust pattern & boolean guard compiler.
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrPat } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { escapeRustIdent, nextTmp, rsLookupVariantName, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';
import { needsBoxForEdge } from './types-scc.ts';

export interface UnboxBinding {
  readonly tmp: string;
  readonly name: string;
}

export interface CompiledRustPat {
  readonly pattern: string;
  readonly guard?: string;
  readonly bindings: readonly string[];
  /** Raw (unescaped) Canon binder names aligned with `bindings`. */
  readonly rawBindings?: readonly string[];
  readonly unboxBindings?: readonly UnboxBinding[];
  /** `true` when the Rust pattern itself always matches (e.g. `_`, binder, set-pattern temp). */
  readonly irrefutable?: boolean;
  /** Expanded alternatives when an `any_of` contains guards or `unboxBindings`. */
  readonly orAlts?: readonly CompiledRustPat[];
}

function combineAlts(
  groups: readonly (readonly CompiledRustPat[])[],
  combine: (combo: readonly CompiledRustPat[]) => CompiledRustPat,
): CompiledRustPat[] {
  const needsSplit = groups.some(g => g.length > 1);
  if (!needsSplit) return [combine(groups.map(g => g[0]!))];
  const out: CompiledRustPat[] = [];
  const walk = (idx: number, acc: CompiledRustPat[]): void => {
    if (idx === groups.length) {
      out.push(combine(acc));
      return;
    }
    for (const item of groups[idx]!) {
      acc.push(item);
      walk(idx + 1, acc);
      acc.pop();
    }
  };
  walk(0, []);
  return out;
}

function toAlts(c: CompiledRustPat): readonly CompiledRustPat[] {
  return c.orAlts && c.orAlts.length > 0 ? c.orAlts : [c];
}

function mergeGuards(guards: readonly (string | undefined)[]): string | undefined {
  const present = guards.filter((g): g is string => g !== undefined && g.length > 0);
  if (present.length === 0) return undefined;
  return present.length === 1 ? present[0] : present.map(g => `(${g})`).join(' && ');
}

function mergeUnbox(lists: readonly (readonly UnboxBinding[] | undefined)[]): readonly UnboxBinding[] | undefined {
  const out = lists.flatMap(l => l ?? []);
  return out.length > 0 ? out : undefined;
}

/**
 * Compiles an `IrPat` into one or more valid Rust pattern alternatives.
 * Preserves per-alternative `guard` and `unboxBindings` when `any_of` branches
 * carry guards, set patterns, or boxed recursive bindings (avoiding `E0408`).
 * When `isBinderUsed` is provided, unused binders are emitted directly as `_`
 * (or `field: _` in struct/named-variant patterns, avoiding `E0026`).
 */
export function compileRustPatAlts(
  pat: IrPat,
  ctx: RsCompileContext,
  isBinderUsed?: (rawName: string) => boolean,
): CompiledRustPat[] {
  switch (pat.kind) {
    case 'wildcard':
      return [{ pattern: '_', bindings: [], rawBindings: [], irrefutable: true }];
    case 'bool':
      return [{ pattern: pat.value ? 'true' : 'false', bindings: [], rawBindings: [], irrefutable: false }];
    case 'none':
      return [{ pattern: 'None', bindings: [], rawBindings: [], irrefutable: false }];
    case 'binder': {
      const b = escapeRustIdent(pat.name);
      const used = isBinderUsed ? isBinderUsed(pat.name) : true;
      if (pat.subset) {
        const sub = unwrapType(pat.subset);
        if (sub.kind === 'subset') {
          const enumName = ctx.rsNameByKey.get(typeKey(sub.parentEnum.area, sub.parentEnum.name)) ?? rsPascalName(sub.parentEnum.name);
          const alts = sub.members.map(v => `${enumName}::${rsLookupVariantName(ctx, sub.parentEnum.area, sub.parentEnum.name, v)}`);
          if (alts.length === 0) {
            return used
              ? [{ pattern: b, guard: 'false', bindings: [b], rawBindings: [pat.name], irrefutable: true }]
              : [{ pattern: '_', guard: 'false', bindings: [], rawBindings: [], irrefutable: true }];
          }
          const joined = alts.join(' | ');
          return used
            ? [{ pattern: `${b} @ (${joined})`, bindings: [b], rawBindings: [pat.name], irrefutable: false }]
            : [{ pattern: joined, bindings: [], rawBindings: [], irrefutable: false }];
        }
      }
      return used
        ? [{ pattern: b, bindings: [b], rawBindings: [pat.name], irrefutable: true }]
        : [{ pattern: '_', bindings: [], rawBindings: [], irrefutable: true }];
    }
    case 'in_subset': {
      const sub = unwrapType(pat.subset);
      if (sub.kind === 'subset') {
        const enumName = ctx.rsNameByKey.get(typeKey(sub.parentEnum.area, sub.parentEnum.name)) ?? rsPascalName(sub.parentEnum.name);
        const alts = sub.members.map(v => `${enumName}::${rsLookupVariantName(ctx, sub.parentEnum.area, sub.parentEnum.name, v)}`);
        return [{ pattern: alts.length > 0 ? alts.join(' | ') : '_', bindings: [], rawBindings: [], irrefutable: alts.length === 0 }];
      }
      return [{ pattern: '_', bindings: [], rawBindings: [], irrefutable: true }];
    }
    case 'some':
      return compileRustPatAlts(pat.inner, ctx, isBinderUsed).map(inner => ({
        pattern: `Some(${inner.pattern})`,
        guard: inner.guard,
        bindings: inner.bindings,
        rawBindings: inner.rawBindings,
        unboxBindings: inner.unboxBindings,
        irrefutable: false,
      }));
    case 'ok':
      return compileRustPatAlts(pat.inner, ctx, isBinderUsed).map(inner => ({
        pattern: `Ok(${inner.pattern})`,
        guard: inner.guard,
        bindings: inner.bindings,
        rawBindings: inner.rawBindings,
        unboxBindings: inner.unboxBindings,
        irrefutable: false,
      }));
    case 'err':
      return compileRustPatAlts(pat.inner, ctx, isBinderUsed).map(inner => ({
        pattern: `Err(${inner.pattern})`,
        guard: inner.guard,
        bindings: inner.bindings,
        rawBindings: inner.rawBindings,
        unboxBindings: inner.unboxBindings,
        irrefutable: false,
      }));
    case 'tuple': {
      const groups = pat.elements.map(e => compileRustPatAlts(e, ctx, isBinderUsed));
      return combineAlts(groups, combo => ({
        pattern: `(${combo.map(c => c.pattern).join(', ')})`,
        guard: mergeGuards(combo.map(c => c.guard)),
        bindings: combo.flatMap(c => c.bindings),
        rawBindings: combo.flatMap(c => c.rawBindings ?? c.bindings),
        unboxBindings: mergeUnbox(combo.map(c => c.unboxBindings)),
        irrefutable: combo.every(c => c.irrefutable === true),
      }));
    }
    case 'variant': {
      const ty = unwrapType(pat.type);
      const area = ty.kind === 'subset' ? ty.parentEnum.area : ty.kind === 'enum' || ty.kind === 'union' || ty.kind === 'lattice' ? ty.area : ctx.areaName;
      const tName =
        ty.kind === 'subset'
          ? ty.parentEnum.name
          : pat.typeName ?? (ty.kind === 'enum' || ty.kind === 'union' || ty.kind === 'lattice' ? ty.name : '');
      const ownerKey = typeKey(area, tName);
      const rsEnum = ctx.rsNameByKey.get(ownerKey) ?? rsPascalName(tName);
      const rv = rsLookupVariantName(ctx, area, tName, pat.variantName);
      if (pat.args.length === 0) {
        return [{ pattern: `${rsEnum}::${rv}`, bindings: [], rawBindings: [], irrefutable: false }];
      }
      const named = ty.kind === 'union' ? ty.namedVariants?.get(pat.variantName) : undefined;
      const posTypes = ty.kind === 'union' ? ty.variants.get(pat.variantName) : undefined;
      const argGroups = pat.args.map((a, i) => {
        const fieldType = named?.[i]?.type ?? posTypes?.[i];
        if (fieldType !== undefined && needsBoxForEdge(ctx, ownerKey, fieldType) && a.kind === 'binder') {
          const used = isBinderUsed ? isBinderUsed(a.name) : true;
          if (!used) return [{ pattern: '_', bindings: [], rawBindings: [], irrefutable: true }];
          const tmp = nextTmp(ctx, '_bx');
          const bName = escapeRustIdent(a.name);
          return [{ pattern: tmp, bindings: [bName], rawBindings: [a.name], unboxBindings: [{ tmp, name: bName }], irrefutable: true }];
        }
        return compileRustPatAlts(a, ctx, isBinderUsed);
      });
      return combineAlts(argGroups, combo => {
        const unboxBindings = mergeUnbox(combo.map(c => c.unboxBindings));
        const guard = mergeGuards(combo.map(c => c.guard));
        if (named !== undefined && named.length > 0) {
          const pairs = named.map((f, i) => {
            const fn = rsSnakeName(f.name);
            const p = combo[i]?.pattern ?? '_';
            return p === fn ? fn : `${fn}: ${p}`;
          });
          return {
            pattern: `${rsEnum}::${rv} { ${pairs.join(', ')} }`,
            guard,
            bindings: combo.flatMap(c => c.bindings),
            rawBindings: combo.flatMap(c => c.rawBindings ?? c.bindings),
            ...(unboxBindings ? { unboxBindings } : {}),
            irrefutable: false,
          };
        }
        return {
          pattern: `${rsEnum}::${rv}(${combo.map(c => c.pattern).join(', ')})`,
          guard,
          bindings: combo.flatMap(c => c.bindings),
          rawBindings: combo.flatMap(c => c.rawBindings ?? c.bindings),
          ...(unboxBindings ? { unboxBindings } : {}),
          irrefutable: false,
        };
      });
    }
    case 'record': {
      const ty = unwrapType(pat.type);
      const tName = pat.typeName ?? (ty.kind === 'record' ? ty.name ?? '' : '');
      const area = ty.kind === 'record' ? ty.area ?? ctx.areaName : ctx.areaName;
      const rsRec = ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName);
      const fieldGroups = pat.fieldPats.map(fp => compileRustPatAlts(fp.pattern, ctx, isBinderUsed));
      return combineAlts(fieldGroups, combo => {
        const fields: string[] = [];
        for (let i = 0; i < pat.fieldPats.length; i++) {
          const fn = rsSnakeName(pat.fieldPats[i]!.name);
          const c = combo[i]!;
          fields.push(c.pattern === fn ? fn : `${fn}: ${c.pattern}`);
        }
        const unboxBindings = mergeUnbox(combo.map(c => c.unboxBindings));
        return {
          pattern: `${rsRec} { ${fields.join(', ')}${fields.length > 0 ? ', ..' : '..'} }`,
          guard: mergeGuards(combo.map(c => c.guard)),
          bindings: combo.flatMap(c => c.bindings),
          rawBindings: combo.flatMap(c => c.rawBindings ?? c.bindings),
          ...(unboxBindings ? { unboxBindings } : {}),
          irrefutable: combo.every(c => c.irrefutable === true),
        };
      });
    }
    case 'any_of': {
      const expanded = pat.items.flatMap(it => toAlts(compileRustPat(it, ctx, isBinderUsed)));
      const hasComplex = expanded.some(c => c.guard !== undefined || (c.unboxBindings && c.unboxBindings.length > 0));
      if (!hasComplex) {
        return [{
          pattern: expanded.map(c => c.pattern).join(' | '),
          bindings: expanded[0]?.bindings ?? [],
          rawBindings: expanded[0]?.rawBindings ?? [],
          irrefutable: expanded.every(c => c.irrefutable === true),
        }];
      }
      return expanded;
    }
    case 'paren':
      return compileRustPatAlts(pat.inner, ctx, isBinderUsed);
    case 'set': {
      const tmp = nextTmp(ctx, '_set_pat');
      if (pat.items.length === 0) {
        return [{ pattern: tmp, guard: `${tmp}.is_empty()`, bindings: [], irrefutable: true }];
      }
      const eu = unwrapType(pat.elemType);
      if (eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice') {
        const area = eu.kind === 'subset' ? eu.parentEnum.area : eu.area;
        const name = eu.kind === 'subset' ? eu.parentEnum.name : eu.name;
        const rsEnum = ctx.rsNameByKey.get(typeKey(area, name)) ?? rsPascalName(name);
        const items = pat.items.map(it => `${rsEnum}::${rsLookupVariantName(ctx, area, name, it)}`).join(', ');
        return [{
          pattern: tmp,
          guard: `${tmp}.len() == ${pat.items.length} && [${items}].iter().all(|_s| ${tmp}.contains(_s))`,
          bindings: [],
          irrefutable: true,
        }];
      }
      const items = pat.items.map(it => rsStrLit(it)).join(', ');
      return [{
        pattern: tmp,
        guard: `${tmp}.len() == ${pat.items.length} && [${items}].iter().all(|s| ${tmp}.contains(*s))`,
        bindings: [],
        irrefutable: true,
      }];
    }
  }
}

/** Compiles an `IrPat` into a single `CompiledRustPat` (carrying `orAlts` when expansion is needed). */
export function compileRustPat(
  pat: IrPat,
  ctx: RsCompileContext,
  isBinderUsed?: (rawName: string) => boolean,
): CompiledRustPat {
  const alts = compileRustPatAlts(pat, ctx, isBinderUsed);
  if (alts.length === 1) return alts[0]!;
  const guards = alts.flatMap(a => (a.guard ? [`(${a.guard})`] : []));
  const unboxBindings = mergeUnbox(alts.map(a => a.unboxBindings));
  return {
    pattern: alts.map(a => a.pattern).join(' | '),
    ...(guards.length > 0 ? { guard: guards.join(' || ') } : {}),
    bindings: alts[0]?.bindings ?? [],
    rawBindings: alts[0]?.rawBindings ?? [],
    ...(unboxBindings ? { unboxBindings } : {}),
    irrefutable: alts.every(a => a.irrefutable === true),
    orAlts: alts,
  };
}
