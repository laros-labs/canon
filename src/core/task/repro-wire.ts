import { formatDecimal } from '../eval/decimal.ts';
import type { CanonValue } from '../eval/values.ts';
import { formatCanonValue } from '../eval/values.ts';
import { unwrapType, type SemType } from '../types.ts';

function isBoxedOptionElem(t: SemType | undefined): boolean {
  if (t === undefined) return false;
  const u = unwrapType(t);
  return u.kind === 'unit' || u.kind === 'option';
}

/** Converts a runtime `CanonValue` into `CanonicalTrace` JSON wire representation. */
export function canonValueToTraceWire(val: CanonValue, semType?: SemType): unknown {
  const uType = semType !== undefined ? unwrapType(semType) : undefined;
  switch (val.kind) {
    case 'unit':
      return undefined;
    case 'bool':
      return val.value;
    case 'int':
      return { $int: val.value.toString() };
    case 'decimal':
      return formatDecimal(val);
    case 'interval': {
      const elemT = uType?.kind === 'interval' ? uType.elem : undefined;
      return { start: canonValueToTraceWire(val.start, elemT), end: canonValueToTraceWire(val.end, elemT) };
    }
    case 'timestamp':
    case 'duration':
      return { $int: val.ticks.toString() };
    case 'string':
      return val.value;
    case 'enum':
    case 'lattice':
      return val.member;
    case 'opaque':
      return val.typeLabel;
    case 'handle':
      return `${val.entityKind}#${val.id}`;
    case 'option': {
      const elemT = uType?.kind === 'option' ? uType.elem : undefined;
      if (isBoxedOptionElem(elemT)) {
        return val.value === null ? { tag: 'none' } : { tag: 'some', value: canonValueToTraceWire(val.value, elemT) };
      }
      return val.value === null ? null : canonValueToTraceWire(val.value, elemT);
    }
    case 'result': {
      const okT = uType?.kind === 'result' ? uType.ok : undefined;
      const errT = uType?.kind === 'result' ? uType.err : undefined;
      return val.ok
        ? { ok: true, value: canonValueToTraceWire(val.value, okT) }
        : { ok: false, value: canonValueToTraceWire(val.value, errT) };
    }
    case 'set':
    case 'list': {
      const elemT = uType?.kind === val.kind ? uType.elem : undefined;
      return val.elements.map(el => canonValueToTraceWire(el, elemT));
    }
    case 'tuple':
      return val.elements.map((el, i) => canonValueToTraceWire(el, uType?.kind === 'tuple' ? uType.elems[i] : undefined));
    case 'record': {
      const rec: Record<string, unknown> = {};
      for (const f of val.fields) {
        rec[f.name] = canonValueToTraceWire(f.value, uType?.kind === 'record' ? uType.fields.get(f.name) : undefined);
      }
      return rec;
    }
    case 'union': {
      const argTypes = uType?.kind === 'union' ? uType.variants.get(val.variant) : undefined;
      if (val.args.length === 0) return { tag: val.variant };
      if (val.args.length === 1) {
        return { tag: val.variant, value: canonValueToTraceWire(val.args[0]!, argTypes?.[0]) };
      }
      const obj: Record<string, unknown> = { tag: val.variant };
      val.args.forEach((a, i) => {
        obj[`_${i}`] = canonValueToTraceWire(a, argTypes?.[i]);
      });
      return obj;
    }
    case 'map': {
      const out: Record<string, unknown> = {};
      for (const e of val.entries) out[formatCanonValue(e.key)] = canonValueToTraceWire(e.value);
      return out;
    }
  }
}
