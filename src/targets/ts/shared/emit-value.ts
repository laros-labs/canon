/**
 * Shared TypeScript literal emitter for evaluated `CanonValue` instances.
 *
 * Consumes Core's pre-computed `EnumOrderDescriptor` map (from
 * `ExecutionPlan.enumOrders` / `TransactionPlan.enumOrders`) via
 * `getEnumOrder` so set/map ordinal sorting never re-derives declaration order.
 */

import { formatDecimal } from '../../../core/eval/decimal.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { getEnumOrder } from '../../../core/ir/plan-execution.ts';
import type { EnumOrderDescriptor } from '../../../core/ir/plan-types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';

export interface EmitCanonValueOptions {
  readonly usesBigInt: boolean;
  readonly decimalRuntime?: 'builtin' | 'metior';
  readonly enumOrders: ReadonlyMap<string, EnumOrderDescriptor>;
  readonly rtNeeds: Set<string>;
}

/** Resolves Core's `EnumOrderDescriptor` for an enum, lattice, or subset type; fails closed if missing. */
export function lookupEnumOrder(t: SemType, enumOrders: ReadonlyMap<string, EnumOrderDescriptor>): EnumOrderDescriptor | undefined {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const desc = getEnumOrder(enumOrders, u.area, u.name);
    if (desc === undefined) {
      throw new Error(`Missing EnumOrderDescriptor for ${u.kind} "${u.area}.${u.name}"`);
    }
    return desc;
  }
  if (u.kind === 'subset') {
    const desc = getEnumOrder(enumOrders, u.parentEnum.area, u.parentEnum.name) ?? getEnumOrder(enumOrders, u.area, u.name);
    if (desc === undefined) {
      throw new Error(`Missing EnumOrderDescriptor for subset "${u.area}.${u.name}" (parent "${u.parentEnum.area}.${u.parentEnum.name}")`);
    }
    return desc;
  }
  return undefined;
}

function formatObjectKey(name: string): string {
  if (name === '__proto__') return '["__proto__"]';
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function ordinalTableLiteral(desc: EnumOrderDescriptor): string {
  const entries: string[] = [];
  for (const member of Object.keys(desc.ordinals)) {
    if (Object.hasOwn(desc.ordinals, member)) {
      entries.push(`${formatObjectKey(member)}: ${desc.ordinals[member]!}`);
    }
  }
  return `(Object.assign(Object.create(null), { ${entries.join(', ')} }) as Readonly<Record<string, number>>)`;
}

function ordinalLookupExpr(ord: string, keyExpr: string): string {
  return `(Object.prototype.hasOwnProperty.call(${ord}, ${keyExpr} as string) ? (${ord}[${keyExpr} as string] ?? 0) : 0)`;
}

/** Emits a comparator function expression respecting Core's enum declaration order. */
export function enumOrderCmpFnExpr(t: SemType, enumOrders: ReadonlyMap<string, EnumOrderDescriptor>): string {
  const desc = lookupEnumOrder(t, enumOrders);
  if (desc === undefined) return 'compareStoreValues';
  const ord = ordinalTableLiteral(desc);
  return `((_ord) => (_a: unknown, _b: unknown): number => ${ordinalLookupExpr('_ord', '_a')} - ${ordinalLookupExpr('_ord', '_b')})(${ord})`;
}

/** Emits a comparison expression `< 0 | == 0 | > 0` respecting Core's enum declaration order. */
export function enumOrderCmpCallExpr(
  t: SemType,
  left: string,
  right: string,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor>,
): string {
  const desc = lookupEnumOrder(t, enumOrders);
  if (desc === undefined) return `compareStoreValues(${left}, ${right})`;
  const ord = ordinalTableLiteral(desc);
  return `((_ord) => ${ordinalLookupExpr('_ord', left)} - ${ordinalLookupExpr('_ord', right)})(${ord})`;
}

/** Emits a TypeScript expression reproducing an evaluated `CanonValue`. */
export function emitCanonValueToTs(val: CanonValue, semType: SemType, opts: EmitCanonValueOptions): string {
  const { usesBigInt, decimalRuntime, enumOrders, rtNeeds } = opts;
  const u = unwrapType(semType);
  const rec = (v: CanonValue, t: SemType): string => emitCanonValueToTs(v, t, opts);

  switch (val.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return val.value ? 'true' : 'false';
    case 'int':
      return usesBigInt ? `${val.value}n` : `${Number(val.value)}`;
    case 'timestamp':
    case 'duration':
      return usesBigInt ? `${val.ticks}n` : `${Number(val.ticks)}`;
    case 'decimal':
      if (decimalRuntime === 'metior') {
        rtNeeds.add('parseCanonDecimalLiteral');
        return `parseCanonDecimalLiteral(${JSON.stringify(formatDecimal(val))})`;
      }
      rtNeeds.add('makeCanonDecimal');
      return `makeCanonDecimal(${val.mantissa === 0n ? '0n' : `${val.mantissa}n`}, ${val.scale})`;
    case 'string':
      return JSON.stringify(val.value);
    case 'enum':
    case 'lattice':
      return `(${JSON.stringify(val.member)} as const)`;
    case 'option': {
      const elemT: SemType = u.kind === 'option' ? u.elem : { kind: 'unit' };
      if (u.kind === 'option' && needsBoxedOption(elemT)) {
        if (val.value === null) {
          rtNeeds.add('canonNone');
          return 'canonNone()';
        }
        rtNeeds.add('canonSome');
        return `canonSome(${rec(val.value, elemT)})`;
      }
      return val.value === null ? 'null' : rec(val.value, elemT);
    }
    case 'result': {
      if (val.ok) {
        rtNeeds.add('ok');
        return `ok(${rec(val.value, u.kind === 'result' ? u.ok : { kind: 'unit' })})`;
      }
      rtNeeds.add('err');
      return `err(${rec(val.value, u.kind === 'result' ? u.err : { kind: 'unit' })})`;
    }
    case 'list': {
      const elT: SemType = u.kind === 'list' ? u.elem : { kind: 'unit' };
      return `[${val.elements.map(el => rec(el, elT)).join(', ')}]`;
    }
    case 'tuple':
      return `([${val.elements.map((el, i) => rec(el, u.kind === 'tuple' ? (u.elems[i] ?? { kind: 'unit' }) : { kind: 'unit' })).join(', ')}] as const)`;
    case 'set': {
      rtNeeds.add('dedupSortBy');
      const elT: SemType = u.kind === 'set' ? u.elem : { kind: 'unit' };
      const cmp = u.kind === 'set' ? enumOrderCmpFnExpr(elT, enumOrders) : 'compareStoreValues';
      return `dedupSortBy([${val.elements.map(el => rec(el, elT)).join(', ')}], _x => _x, ${cmp})`;
    }
    case 'map': {
      const kT: SemType = u.kind === 'map' ? u.key : { kind: 'unit' };
      const vT: SemType = u.kind === 'map' ? u.value : { kind: 'unit' };
      const entries = val.entries.map(e => `[${rec(e.key, kT)}, ${rec(e.value, vT)}] as const`).join(', ');
      return `[${entries}].sort((_a, _b) => ${enumOrderCmpCallExpr(kT, '_a[0]', '_b[0]', enumOrders)})`;
    }
    case 'bytes': {
      if (val.value.byteLength === 0) {
        opts.rtNeeds.add('bytesEmpty');
        return 'bytesEmpty()';
      }
      opts.rtNeeds.add('bytesHex');
      let hex = '';
      for (let i = 0; i < val.value.byteLength; i++) hex += (val.value[i] ?? 0).toString(16).padStart(2, '0');
      return `bytesHex(${JSON.stringify(hex)})`;
    }
    case 'record': {
      const fields = val.fields.map(
        f =>
          `${formatObjectKey(f.name)}: ${rec(f.value, u.kind === 'record' ? (u.fields.get(f.name) ?? { kind: 'unit' }) : { kind: 'unit' })}`,
      );
      return `{ ${fields.join(', ')} }`;
    }
    case 'interval': {
      const elT: SemType = u.kind === 'interval' ? u.elem : { kind: 'unit' };
      return `{ start: ${rec(val.start, elT)}, end: ${rec(val.end, elT)} }`;
    }
    case 'union': {
      if (u.kind === 'union') {
        const nf = u.namedVariants?.get(val.variant);
        if (nf !== undefined) {
          const props = [`kind: ${JSON.stringify(val.variant)} as const`, ...nf.map((f, i) => `${f.name}: ${rec(val.args[i]!, f.type)}`)];
          return `{ ${props.join(', ')} }`;
        }
        const argTs = u.variants.get(val.variant) ?? [];
        if (val.args.length === 0) return `{ kind: ${JSON.stringify(val.variant)} as const }`;
        const args = val.args.map((a, i) => rec(a, argTs[i] ?? { kind: 'unit' }));
        return `{ kind: ${JSON.stringify(val.variant)} as const, args: [${args.join(', ')}] as const }`;
      }
      if (val.args.length === 0) return `{ kind: ${JSON.stringify(val.variant)} as const }`;
      return `{ kind: ${JSON.stringify(val.variant)} as const, args: [${val.args.map(a => rec(a, { kind: 'unit' })).join(', ')}] as const }`;
    }
    default:
      throw new Error(`Unsupported evaluated state value kind "${val.kind}" in TS value codegen`);
  }
}
