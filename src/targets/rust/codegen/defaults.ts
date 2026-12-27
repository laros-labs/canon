/**
 * Complete Gate 7 closed-default `CanonValue` -> Rust Edition 2024 expression
 * renderer for state initializers and entity `create` defaults.
 */

import type { CanonValue } from '../../../core/eval/values.ts';
import { typeKey } from '../../../core/ir/name-tables.ts';
import type { ClosedDefaultEntry } from '../../../core/ir/plan-types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  rsLookupVariantName,
  rsPascalName,
  rsSnakeName,
  rsStrLit,
  useRuntime,
  type RsCompileContext,
} from './context.ts';
import { anonRecordStructName } from './types-anon.ts';

/** Renders a closed `CanonValue` literal into a Rust Edition 2024 expression. */
export function renderRustCanonValue(
  v: CanonValue,
  fieldType: SemType,
  ctx: RsCompileContext,
): string | undefined {
  const u = unwrapType(fieldType);
  switch (v.kind) {
    case 'bool':
      return v.value ? 'true' : 'false';
    case 'int':
      return `${v.value.toString()}${ctx.intType}`;
    case 'string':
      return `${rsStrLit(v.value)}.to_string()`;
    case 'unit':
      return '()';
    case 'decimal':
      useRuntime(ctx, 'CanonDecimal');
      return `CanonDecimal::new(${v.mantissa.toString()}i128, ${v.scale}u8).unwrap()`;
    case 'timestamp':
      useRuntime(ctx, 'CanonTimestamp');
      return `CanonTimestamp::from_epoch_millis(${v.ticks.toString()}i128)`;
    case 'duration':
      useRuntime(ctx, 'CanonDuration');
      return `CanonDuration { total_millis: ${v.ticks.toString()}i128 }`;
    case 'interval': {
      if (u.kind !== 'interval') return undefined;
      useRuntime(ctx, 'CanonInterval');
      const lo = renderRustCanonValue(v.start, u.elem, ctx);
      const hi = renderRustCanonValue(v.end, u.elem, ctx);
      if (lo === undefined || hi === undefined) return undefined;
      return `CanonInterval::new(${lo}, ${hi}).unwrap()`;
    }
    case 'enum':
    case 'lattice': {
      const area = u.kind === 'subset' ? u.parentEnum.area : u.kind === 'enum' || u.kind === 'lattice' ? u.area : v.area;
      const name = u.kind === 'subset' ? u.parentEnum.name : u.kind === 'enum' || u.kind === 'lattice' ? u.name : v.name;
      const rsEnum = ctx.rsNameByKey.get(typeKey(area, name)) ?? rsPascalName(name);
      const rsVar = rsLookupVariantName(ctx, area, name, v.member);
      return `${rsEnum}::${rsVar}`;
    }
    case 'option': {
      if (v.value === null) return 'None';
      if (u.kind !== 'option') return undefined;
      const inner = renderRustCanonValue(v.value, u.elem, ctx);
      return inner !== undefined ? `Some(${inner})` : undefined;
    }
    case 'result': {
      if (u.kind !== 'result') return undefined;
      const inner = renderRustCanonValue(v.value, v.ok ? u.ok : u.err, ctx);
      if (inner === undefined) return undefined;
      return v.ok ? `Ok(${inner})` : `Err(${inner})`;
    }
    case 'list': {
      if (u.kind !== 'list') return undefined;
      if (v.elements.length === 0) return 'Vec::new()';
      const els = v.elements.map(el => renderRustCanonValue(el, u.elem, ctx));
      return els.every(e => e !== undefined) ? `vec![${els.join(', ')}]` : undefined;
    }
    case 'set': {
      if (u.kind !== 'set') return undefined;
      if (v.elements.length === 0) return 'BTreeSet::new()';
      const els = v.elements.map(el => renderRustCanonValue(el, u.elem, ctx));
      return els.every(e => e !== undefined) ? `BTreeSet::from([${els.join(', ')}])` : undefined;
    }
    case 'map': {
      if (u.kind !== 'map') return undefined;
      if (v.entries.length === 0) return 'BTreeMap::new()';
      const pairs: string[] = [];
      for (const en of v.entries) {
        const k = renderRustCanonValue(en.key, u.key, ctx);
        const val = renderRustCanonValue(en.value, u.value, ctx);
        if (k === undefined || val === undefined) return undefined;
        pairs.push(`(${k}, ${val})`);
      }
      return `BTreeMap::from([${pairs.join(', ')}])`;
    }
    case 'tuple': {
      if (u.kind !== 'tuple') return undefined;
      if (v.elements.length === 0) return '()';
      const els = v.elements.map((el, i) => renderRustCanonValue(el, u.elems[i] ?? fieldType, ctx));
      if (els.some(e => e === undefined)) return undefined;
      return v.elements.length === 1 ? `(${els[0]},)` : `(${els.join(', ')})`;
    }
    case 'record': {
      if (u.kind !== 'record') return undefined;
      const rsRec =
        u.name && u.area
          ? (ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name))
          : anonRecordStructName(u, ctx);
      const renderedFields: string[] = [];
      for (const [fname, ftype] of u.fields) {
        if (u.restField !== undefined && fname === u.restField.name) continue;
        const fv = v.fields.find(f => f.name === fname);
        if (fv === undefined) return undefined;
        const expr = renderRustCanonValue(fv.value, ftype, ctx);
        if (expr === undefined) return undefined;
        renderedFields.push(`${rsSnakeName(fname)}: ${expr}`);
      }
      if (u.restField !== undefined) {
        const restName = rsSnakeName(u.restField.name);
        renderedFields.push(`${restName}: BTreeMap::new()`);
      }
      return `${rsRec} { ${renderedFields.join(', ')} }`;
    }
    case 'union': {
      if (u.kind !== 'union') return undefined;
      const rsUnion = ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
      const rsVar = rsLookupVariantName(ctx, u.area, u.name, v.variant);
      const named = u.namedVariants?.get(v.variant);
      if (named !== undefined && named.length > 0) {
        const parts: string[] = [];
        for (let i = 0; i < named.length; i++) {
          const nf = named[i]!;
          const av = v.args[i];
          if (av === undefined) return undefined;
          const expr = renderRustCanonValue(av, nf.type, ctx);
          if (expr === undefined) return undefined;
          parts.push(`${rsSnakeName(nf.name)}: ${expr}`);
        }
        return `${rsUnion}::${rsVar} { ${parts.join(', ')} }`;
      }
      const posTypes = u.variants.get(v.variant) ?? [];
      if (v.args.length === 0) return `${rsUnion}::${rsVar}`;
      const args: string[] = [];
      for (let i = 0; i < v.args.length; i++) {
        const expr = renderRustCanonValue(v.args[i]!, posTypes[i] ?? fieldType, ctx);
        if (expr === undefined) return undefined;
        args.push(expr);
      }
      return `${rsUnion}::${rsVar}(${args.join(', ')})`;
    }
    case 'handle':
      return `${rsStrLit(`${v.entityKind}#${v.id}`)}.to_string()`;
    case 'opaque_val':
      return `${rsStrLit(v.id)}.to_string()`;
    case 'opaque':
      return undefined;
  }
}

/** Renders a `ClosedDefaultEntry` for a state/entity/record field, falling back to first enum member. */
export function renderRustDefaultValue(
  entry: ClosedDefaultEntry | undefined,
  fieldType: SemType,
  ctx: RsCompileContext,
): string | undefined {
  if (entry && entry.status === 'ok' && entry.value) {
    const rendered = renderRustCanonValue(entry.value, fieldType, ctx);
    if (rendered !== undefined) return rendered;
  }
  const u = unwrapType(fieldType);
  if ((u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') && u.members.length > 0) {
    const area = u.kind === 'subset' ? u.parentEnum.area : u.area;
    const name = u.kind === 'subset' ? u.parentEnum.name : u.name;
    const rsEnum = ctx.rsNameByKey.get(typeKey(area, name)) ?? rsPascalName(name);
    const rsVar = rsLookupVariantName(ctx, area, name, u.members[0]!);
    return `${rsEnum}::${rsVar}`;
  }
  return undefined;
}
