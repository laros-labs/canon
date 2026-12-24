import { formatDecimal } from '../../../core/eval/decimal.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { getEnumOrder } from '../../../core/ir/plan-execution.ts';
import type { EnumOrderDescriptor } from '../../../core/ir/plan-types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { entityKeyStr, pySafeIdent } from './idents.ts';

function formatPyTuple(items: readonly string[]): string {
  if (items.length === 0) return '()';
  return items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`;
}

/** Resolves the Core declaration ordinal for an enum or lattice `CanonValue`, failing closed if missing. */
export function getCanonEnumOrdinal(val: CanonValue, enumOrders: ReadonlyMap<string, EnumOrderDescriptor>): number | undefined {
  if (val.kind !== 'enum' && val.kind !== 'lattice') return undefined;
  const desc = getEnumOrder(enumOrders, val.area, val.name);
  if (desc === undefined) {
    throw new Error(`Missing EnumOrderDescriptor for "${val.area}.${val.name}" in Python value codegen`);
  }
  if (!Object.hasOwn(desc.ordinals, val.member)) {
    throw new Error(`Missing ordinal for member "${val.member}" of "${val.area}.${val.name}" in Python value codegen`);
  }
  return desc.ordinals[val.member]!;
}

function compareByEnumOrders(a: CanonValue, b: CanonValue, enumOrders: ReadonlyMap<string, EnumOrderDescriptor>): number {
  const ordA = getCanonEnumOrdinal(a, enumOrders);
  const ordB = getCanonEnumOrdinal(b, enumOrders);
  return ordA !== undefined && ordB !== undefined ? ordA - ordB : 0;
}

/** Returns the emitted Python ordinal dictionary name for an enum, lattice, or subset type. */
export function enumOrdName(
  t: SemType,
  helperNameByKey: ReadonlyMap<string, string>,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
): string | null {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const pyName = helperNameByKey.get(entityKeyStr(u.area, u.name));
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  if (u.kind === 'subset') {
    const desc = getEnumOrder(enumOrders, u.area, u.name);
    if (desc?.parentKey === undefined) {
      throw new Error(`Missing parent EnumOrderDescriptor for subset "${u.area}.${u.name}" in Python value codegen`);
    }
    const dot = desc.parentKey.lastIndexOf('.');
    if (dot < 0) {
      throw new Error(`Invalid parentKey "${desc.parentKey}" for subset "${u.area}.${u.name}" in Python value codegen`);
    }
    const parentKey = entityKeyStr(desc.parentKey.slice(0, dot), desc.parentKey.slice(dot + 1));
    const pyName = helperNameByKey.get(parentKey);
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  return null;
}

/** Emits a Python literal expression matching an already-evaluated Core `CanonValue`. */
export function emitCanonValueToPy(
  val: CanonValue,
  semType: SemType,
  helperNameByKey: ReadonlyMap<string, string>,
  storeNeeds: Set<string>,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
): string {
  const u = unwrapType(semType);
  const rec = (v: CanonValue, t: SemType): string => emitCanonValueToPy(v, t, helperNameByKey, storeNeeds, enumOrders);
  switch (val.kind) {
    case 'unit':
      return 'None';
    case 'bool':
      return val.value ? 'True' : 'False';
    case 'int':
      return `${val.value}`;
    case 'timestamp':
    case 'duration':
      return `${val.ticks}`;
    case 'decimal':
      return `Decimal(${JSON.stringify(formatDecimal(val))})`;
    case 'string':
      return JSON.stringify(val.value);
    case 'enum':
    case 'lattice':
      return JSON.stringify(val.member);
    case 'option':
      return val.value === null ? 'None' : rec(val.value, u.kind === 'option' ? u.elem : { kind: 'unit' });
    case 'result': {
      const innerT: SemType = u.kind === 'result' ? (val.ok ? u.ok : u.err) : { kind: 'unit' };
      return `{"ok": ${val.ok ? 'True' : 'False'}, "value": ${rec(val.value, innerT)}}`;
    }
    case 'list': {
      const elT: SemType = u.kind === 'list' ? u.elem : { kind: 'unit' };
      return formatPyTuple(val.elements.map(el => rec(el, elT)));
    }
    case 'tuple':
      return formatPyTuple(val.elements.map((el, i) => rec(el, u.kind === 'tuple' ? (u.elems[i] ?? { kind: 'unit' }) : { kind: 'unit' })));
    case 'set': {
      const elT: SemType = u.kind === 'set' ? u.elem : { kind: 'unit' };
      const sorted = [...val.elements].sort((a, b) => compareByEnumOrders(a, b, enumOrders));
      return formatPyTuple(sorted.map(el => rec(el, elT)));
    }
    case 'map': {
      const kT: SemType = u.kind === 'map' ? u.key : { kind: 'unit' };
      const vT: SemType = u.kind === 'map' ? u.value : { kind: 'unit' };
      const sorted = [...val.entries].sort((a, b) => compareByEnumOrders(a.key, b.key, enumOrders));
      return formatPyTuple(sorted.map(e => `(${rec(e.key, kT)}, ${rec(e.value, vT)})`));
    }
    case 'record': {
      const fMap = u.kind === 'record' ? u.fields : undefined;
      const cls =
        u.kind === 'record' && u.name !== undefined && u.area !== undefined ? helperNameByKey.get(entityKeyStr(u.area, u.name)) : undefined;
      if (cls !== undefined) {
        return `${cls}(${val.fields.map(f => `${pySafeIdent(f.name)}=${rec(f.value, fMap?.get(f.name) ?? { kind: 'unit' })}`).join(', ')})`;
      }
      return `{${val.fields.map(f => `${JSON.stringify(f.name)}: ${rec(f.value, fMap?.get(f.name) ?? { kind: 'unit' })}`).join(', ')}}`;
    }
    case 'interval': {
      storeNeeds.add('CanonInterval');
      const elT: SemType = u.kind === 'interval' ? u.elem : { kind: 'unit' };
      return `CanonInterval(start=${rec(val.start, elT)}, end=${rec(val.end, elT)})`;
    }
    case 'union': {
      storeNeeds.add('CanonVariant');
      const argTs = u.kind === 'union' ? (u.variants.get(val.variant) ?? []) : [];
      if (val.args.length === 0) return `CanonVariant(kind=${JSON.stringify(val.variant)})`;
      return `CanonVariant(kind=${JSON.stringify(val.variant)}, args=${formatPyTuple(val.args.map((a, i) => rec(a, argTs[i] ?? { kind: 'unit' })))})`;
    }
    default:
      throw new Error(`Unsupported evaluated state value kind "${val.kind}" in Python StorePort codegen`);
  }
}
