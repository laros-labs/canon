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
  readonly unboxBindings?: readonly UnboxBinding[];
}

/** Compiles an `IrPat` into a Rust pattern string plus optional boolean guard expression. */
export function compileRustPat(pat: IrPat, ctx: RsCompileContext): CompiledRustPat {
  switch (pat.kind) {
    case 'wildcard':
      return { pattern: '_', bindings: [] };
    case 'bool':
      return { pattern: pat.value ? 'true' : 'false', bindings: [] };
    case 'none':
      return { pattern: 'None', bindings: [] };
    case 'binder': {
      const b = escapeRustIdent(pat.name);
      if (pat.subset) {
        const sub = unwrapType(pat.subset);
        if (sub.kind === 'subset') {
          const enumName = ctx.rsNameByKey.get(typeKey(sub.parentEnum.area, sub.parentEnum.name)) ?? rsPascalName(sub.parentEnum.name);
          const alts = sub.members.map(v => `${enumName}::${rsLookupVariantName(ctx, sub.parentEnum.area, sub.parentEnum.name, v)}`);
          if (alts.length === 0) return { pattern: b, guard: 'false', bindings: [b] };
          return { pattern: `${b} @ (${alts.join(' | ')})`, bindings: [b] };
        }
      }
      return { pattern: b, bindings: [b] };
    }
    case 'in_subset': {
      const sub = unwrapType(pat.subset);
      if (sub.kind === 'subset') {
        const enumName = ctx.rsNameByKey.get(typeKey(sub.parentEnum.area, sub.parentEnum.name)) ?? rsPascalName(sub.parentEnum.name);
        const alts = sub.members.map(v => `${enumName}::${rsLookupVariantName(ctx, sub.parentEnum.area, sub.parentEnum.name, v)}`);
        return { pattern: alts.length > 0 ? alts.join(' | ') : '_', bindings: [] };
      }
      return { pattern: '_', bindings: [] };
    }
    case 'some': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Some(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings, unboxBindings: inner.unboxBindings };
    }
    case 'ok': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Ok(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings, unboxBindings: inner.unboxBindings };
    }
    case 'err': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Err(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings, unboxBindings: inner.unboxBindings };
    }
    case 'tuple': {
      const compiled = pat.elements.map(e => compileRustPat(e, ctx));
      const guards = compiled.flatMap(c => (c.guard ? [c.guard] : []));
      return {
        pattern: `(${compiled.map(c => c.pattern).join(', ')})`,
        guard: guards.length > 0 ? guards.join(' && ') : undefined,
        bindings: compiled.flatMap(c => c.bindings),
        unboxBindings: compiled.flatMap(c => c.unboxBindings ?? []),
      };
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
        return { pattern: `${rsEnum}::${rv}`, bindings: [] };
      }
      const named = ty.kind === 'union' ? ty.namedVariants?.get(pat.variantName) : undefined;
      const posTypes = ty.kind === 'union' ? ty.variants.get(pat.variantName) : undefined;
      const unboxBindings: UnboxBinding[] = [];
      const compiled = pat.args.map((a, i) => {
        const fieldType = named?.[i]?.type ?? posTypes?.[i];
        if (fieldType !== undefined && needsBoxForEdge(ctx, ownerKey, fieldType) && a.kind === 'binder') {
          const tmp = nextTmp(ctx, '_bx');
          const bName = escapeRustIdent(a.name);
          unboxBindings.push({ tmp, name: bName });
          return { pattern: tmp, bindings: [bName] } as CompiledRustPat;
        }
        return compileRustPat(a, ctx);
      });
      for (const c of compiled) if (c.unboxBindings) unboxBindings.push(...c.unboxBindings);
      const guards = compiled.flatMap(c => (c.guard ? [c.guard] : []));
      if (named !== undefined && named.length > 0) {
        const pairs = named.map((f, i) => {
          const fn = rsSnakeName(f.name);
          const p = compiled[i]?.pattern ?? '_';
          return p === fn ? fn : `${fn}: ${p}`;
        });
        return {
          pattern: `${rsEnum}::${rv} { ${pairs.join(', ')} }`,
          guard: guards.length > 0 ? guards.join(' && ') : undefined,
          bindings: compiled.flatMap(c => c.bindings),
          ...(unboxBindings.length > 0 ? { unboxBindings } : {}),
        };
      }
      return {
        pattern: `${rsEnum}::${rv}(${compiled.map(c => c.pattern).join(', ')})`,
        guard: guards.length > 0 ? guards.join(' && ') : undefined,
        bindings: compiled.flatMap(c => c.bindings),
        ...(unboxBindings.length > 0 ? { unboxBindings } : {}),
      };
    }
    case 'record': {
      const ty = unwrapType(pat.type);
      const tName = pat.typeName ?? (ty.kind === 'record' ? ty.name ?? '' : '');
      const area = ty.kind === 'record' ? ty.area ?? ctx.areaName : ctx.areaName;
      const rsRec = ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName);
      const fields: string[] = [];
      const guards: string[] = [];
      const bindings: string[] = [];
      for (const fp of pat.fieldPats) {
        const c = compileRustPat(fp.pattern, ctx);
        const fn = rsSnakeName(fp.name);
        fields.push(c.pattern === fn ? fn : `${fn}: ${c.pattern}`);
        if (c.guard) guards.push(c.guard);
        bindings.push(...c.bindings);
      }
      return {
        pattern: `${rsRec} { ${fields.join(', ')}${fields.length > 0 ? ', ..' : '..'} }`,
        guard: guards.length > 0 ? guards.join(' && ') : undefined,
        bindings,
      };
    }
    case 'any_of': {
      const compiled = pat.items.map(it => compileRustPat(it, ctx));
      return {
        pattern: compiled.map(c => c.pattern).join(' | '),
        bindings: compiled[0]?.bindings ?? [],
      };
    }
    case 'paren':
      return compileRustPat(pat.inner, ctx);
    case 'set': {
      const tmp = escapeRustIdent('_set_pat');
      if (pat.items.length === 0) {
        return { pattern: tmp, guard: `${tmp}.is_empty()`, bindings: [] };
      }
      const eu = unwrapType(pat.elemType);
      if (eu.kind === 'enum' || eu.kind === 'subset' || eu.kind === 'lattice') {
        const area = eu.kind === 'subset' ? eu.parentEnum.area : eu.area;
        const name = eu.kind === 'subset' ? eu.parentEnum.name : eu.name;
        const rsEnum = ctx.rsNameByKey.get(typeKey(area, name)) ?? rsPascalName(name);
        const items = pat.items.map(it => `${rsEnum}::${rsLookupVariantName(ctx, area, name, it)}`).join(', ');
        return {
          pattern: tmp,
          guard: `${tmp}.len() == ${pat.items.length} && [${items}].iter().all(|_s| ${tmp}.contains(_s))`,
          bindings: [],
        };
      }
      const items = pat.items.map(it => rsStrLit(it)).join(', ');
      return {
        pattern: tmp,
        guard: `${tmp}.len() == ${pat.items.length} && [${items}].iter().all(|s| ${tmp}.contains(*s))`,
        bindings: [],
      };
    }
  }
}
