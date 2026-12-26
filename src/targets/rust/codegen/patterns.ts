/**
 * Core `IrPat` -> Rust pattern & boolean guard compiler.
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrPat } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName, rsStrLit, type RsCompileContext } from './context.ts';

export interface CompiledRustPat {
  readonly pattern: string;
  readonly guard?: string;
  readonly bindings: readonly string[];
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
          const checks = sub.members.map(v => `${b} == ${enumName}::${rsPascalName(v)}`).join(' || ');
          return { pattern: b, guard: checks || 'false', bindings: [b] };
        }
      }
      return { pattern: b, bindings: [b] };
    }
    case 'in_subset': {
      const sub = unwrapType(pat.subset);
      if (sub.kind === 'subset') {
        const enumName = ctx.rsNameByKey.get(typeKey(sub.parentEnum.area, sub.parentEnum.name)) ?? rsPascalName(sub.parentEnum.name);
        const alts = sub.members.map(v => `${enumName}::${rsPascalName(v)}`);
        return { pattern: alts.length > 0 ? alts.join(' | ') : '_', bindings: [] };
      }
      return { pattern: '_', bindings: [] };
    }
    case 'some': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Some(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings };
    }
    case 'ok': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Ok(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings };
    }
    case 'err': {
      const inner = compileRustPat(pat.inner, ctx);
      return { pattern: `Err(${inner.pattern})`, guard: inner.guard, bindings: inner.bindings };
    }
    case 'tuple': {
      const compiled = pat.elements.map(e => compileRustPat(e, ctx));
      const guards = compiled.flatMap(c => (c.guard ? [c.guard] : []));
      return {
        pattern: `(${compiled.map(c => c.pattern).join(', ')})`,
        guard: guards.length > 0 ? guards.join(' && ') : undefined,
        bindings: compiled.flatMap(c => c.bindings),
      };
    }
    case 'variant': {
      const ty = unwrapType(pat.type);
      const area = ty.kind === 'enum' || ty.kind === 'union' || ty.kind === 'subset' || ty.kind === 'lattice' ? ty.area : ctx.areaName;
      const tName = pat.typeName ?? (ty.kind === 'enum' || ty.kind === 'union' || ty.kind === 'lattice' ? ty.name : '');
      const rsEnum = ctx.rsNameByKey.get(typeKey(area, tName)) ?? rsPascalName(tName);
      const rv = rsPascalName(pat.variantName);
      if (pat.args.length === 0) {
        return { pattern: `${rsEnum}::${rv}`, bindings: [] };
      }
      const compiled = pat.args.map(a => compileRustPat(a, ctx));
      const guards = compiled.flatMap(c => (c.guard ? [c.guard] : []));
      if (ty.kind === 'union') {
        const named = ty.namedVariants?.get(pat.variantName);
        if (named !== undefined && named.length > 0) {
          const pairs = named.map((f, i) => `${rsSnakeName(f.name)}: ${compiled[i]?.pattern ?? '_'}`);
          return {
            pattern: `${rsEnum}::${rv} { ${pairs.join(', ')} }`,
            guard: guards.length > 0 ? guards.join(' && ') : undefined,
            bindings: compiled.flatMap(c => c.bindings),
          };
        }
      }
      return {
        pattern: `${rsEnum}::${rv}(${compiled.map(c => c.pattern).join(', ')})`,
        guard: guards.length > 0 ? guards.join(' && ') : undefined,
        bindings: compiled.flatMap(c => c.bindings),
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
        fields.push(`${rsSnakeName(fp.name)}: ${c.pattern}`);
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
      const items = pat.items.map(it => rsStrLit(it)).join(', ');
      return {
        pattern: tmp,
        guard: `${tmp}.len() == ${pat.items.length} && [${items}].iter().all(|s| ${tmp}.contains(*s))`,
        bindings: [],
      };
    }
  }
}
