import { bytesCompare, bytesToHex } from '../expr/builtins-bytes.ts';
import { cmpCodePoint } from './codepoint.ts';
import { cmpDecimal, formatDecimal, type CanonDecimal } from './decimal.ts';
import type { CanonInterval } from './interval.ts';

export type { CanonDecimal, CanonInterval };

export type CanonValue =
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'int'; readonly value: bigint }
  | CanonDecimal
  | CanonInterval<CanonValue>
  | { readonly kind: 'timestamp'; readonly ticks: bigint }
  | { readonly kind: 'duration'; readonly ticks: bigint }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'bytes'; readonly value: Uint8Array }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly member: string;
      readonly ordinal: number;
      readonly intValue?: number;
    }
  | { readonly kind: 'lattice'; readonly area: string; readonly name: string; readonly member: string; readonly ordinal: number }
  | { readonly kind: 'option'; readonly value: CanonValue | null }
  | { readonly kind: 'result'; readonly ok: boolean; readonly value: CanonValue }
  | { readonly kind: 'set'; readonly elements: readonly CanonValue[] }
  | { readonly kind: 'list'; readonly elements: readonly CanonValue[] }
  | { readonly kind: 'tuple'; readonly elements: readonly CanonValue[] }
  | { readonly kind: 'map'; readonly entries: readonly { readonly key: CanonValue; readonly value: CanonValue }[] }
  | {
      readonly kind: 'record';
      readonly typeName?: string;
      readonly fields: readonly { readonly name: string; readonly value: CanonValue }[];
    }
  | {
      readonly kind: 'union';
      readonly typeName: string;
      readonly variant: string;
      readonly ordinal: number;
      readonly args: readonly CanonValue[];
    }
  | { readonly kind: 'handle'; readonly entityKind: string; readonly id: number }
  | { readonly kind: 'opaque_val'; readonly area: string; readonly typeName: string; readonly id: string }
  | { readonly kind: 'opaque'; readonly typeLabel: string };

export type StateReaderHooks = {
  readonly readStateField: (fieldName: string, areaName?: string) => CanonValue;
  readonly readEntityField: (
    handle: { readonly entityKind: string; readonly id: number },
    fieldName: string,
    areaName?: string,
  ) => CanonValue;
  readonly instancesOf: (typeName: string, areaName?: string) => readonly CanonValue[];
  readonly isLive: (handle: { readonly entityKind: string; readonly id: number }, areaName?: string) => boolean;
  readonly nextSeq?: (fieldName: string) => CanonValue;
  readonly callExternalFn?: (areaName: string, fnName: string, args: readonly CanonValue[]) => CanonValue;
  readonly onTraceHit?: (tag: string) => void;
};

export class EvalAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalAbortError';
  }
}

export class UnresolvedHoleError extends EvalAbortError {
  readonly question?: string;
  constructor(question?: string) {
    super(
      question !== undefined
        ? `Unresolved question hole ?(${JSON.stringify(question)}) cannot be evaluated.`
        : 'Unresolved question hole "?" cannot be evaluated.',
    );
    this.name = 'UnresolvedHoleError';
    if (question !== undefined) this.question = question;
  }
}

/** Returns `true` if `err` represents an unresolved `?` / `?("...")` open-question abort. */
export function isUnresolvedHoleAbort(err: unknown): err is UnresolvedHoleError {
  return err instanceof UnresolvedHoleError;
}

/**
 * Returns `true` if `err` represents an abort caused by invoking an external `binds fn`
 * during pure evaluation.
 */
export function isExternalCallAbort(err: unknown): boolean {
  return err instanceof EvalAbortError && err.message.includes('is not a pure Canon rule/grid');
}

const KIND_ORDER: Record<CanonValue['kind'], number> = {
  unit: 0,
  bool: 1,
  int: 2,
  decimal: 3,
  timestamp: 4,
  duration: 5,
  string: 6,
  bytes: 7,
  lattice: 8,
  enum: 9,
  handle: 10,
  opaque_val: 11,
  option: 12,
  result: 13,
  list: 14,
  set: 15,
  map: 16,
  tuple: 17,
  record: 18,
  union: 19,
  interval: 20,
  opaque: 21,
};

/** Compares two record field arrays lexicographically in declaration field order. */
export function recordFieldOrderCompare(
  aFields: readonly { readonly name: string; readonly value: CanonValue }[],
  bFields: readonly { readonly name: string; readonly value: CanonValue }[],
): number {
  const len = Math.min(aFields.length, bFields.length);
  for (let i = 0; i < len; i++) {
    const cmp = compareCanonValues(aFields[i]!.value, bFields[i]!.value);
    if (cmp !== 0) return cmp;
  }
  return aFields.length - bFields.length;
}

function compareValueArrays(a: readonly CanonValue[], b: readonly CanonValue[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const cmp = compareCanonValues(a[i]!, b[i]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

/**
 * Total order `<_canon` per DESIGN.md §4.4 (Unicode scalar code-point order
 * for strings, `none < some`, `err < ok`, declaration order for enums/lattices/unions).
 */
export function compareCanonValues(a: CanonValue, b: CanonValue): number {
  if (a === b) return 0;
  if (a.kind !== b.kind) {
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  }
  switch (a.kind) {
    case 'unit':
      return 0;
    case 'bool': {
      const ob = b as typeof a;
      return (a.value ? 1 : 0) - (ob.value ? 1 : 0);
    }
    case 'int': {
      const ob = b as typeof a;
      return a.value < ob.value ? -1 : a.value > ob.value ? 1 : 0;
    }
    case 'decimal':
      return cmpDecimal(a, b as typeof a);
    case 'interval': {
      const ob = b as typeof a;
      const sc = compareCanonValues(a.start, ob.start);
      return sc !== 0 ? sc : compareCanonValues(a.end, ob.end);
    }
    case 'timestamp':
    case 'duration': {
      const ob = b as typeof a;
      return a.ticks < ob.ticks ? -1 : a.ticks > ob.ticks ? 1 : 0;
    }
    case 'string':
      return cmpCodePoint(a.value, (b as typeof a).value);
    case 'bytes':
      return bytesCompare(a.value, (b as typeof a).value);
    case 'lattice':
    case 'enum': {
      const ob = b as typeof a;
      const areaCmp = cmpCodePoint(a.area, ob.area);
      if (areaCmp !== 0) return areaCmp;
      const nameCmp = cmpCodePoint(a.name, ob.name);
      if (nameCmp !== 0) return nameCmp;
      if (a.kind === 'enum' && ob.kind === 'enum' && a.intValue !== undefined && ob.intValue !== undefined) {
        return a.intValue - ob.intValue;
      }
      return a.ordinal - ob.ordinal;
    }
    case 'option': {
      const ob = b as typeof a;
      if (a.value === null && ob.value === null) return 0;
      if (a.value === null) return -1;
      if (ob.value === null) return 1;
      return compareCanonValues(a.value, ob.value);
    }
    case 'result': {
      const ob = b as typeof a;
      if (a.ok !== ob.ok) return (a.ok ? 1 : 0) - (ob.ok ? 1 : 0);
      return compareCanonValues(a.value, ob.value);
    }
    case 'list':
    case 'set':
    case 'tuple':
      return compareValueArrays(a.elements, (b as typeof a).elements);
    case 'map': {
      const ob = b as typeof a;
      const len = Math.min(a.entries.length, ob.entries.length);
      for (let i = 0; i < len; i++) {
        const kCmp = compareCanonValues(a.entries[i]!.key, ob.entries[i]!.key);
        if (kCmp !== 0) return kCmp;
        const vCmp = compareCanonValues(a.entries[i]!.value, ob.entries[i]!.value);
        if (vCmp !== 0) return vCmp;
      }
      return a.entries.length - ob.entries.length;
    }
    case 'record':
      return recordFieldOrderCompare(a.fields, (b as typeof a).fields);
    case 'union': {
      const ob = b as typeof a;
      if (a.ordinal !== ob.ordinal) return a.ordinal - ob.ordinal;
      return compareValueArrays(a.args, ob.args);
    }
    case 'handle': {
      const ob = b as typeof a;
      const kindCmp = cmpCodePoint(a.entityKind, ob.entityKind);
      if (kindCmp !== 0) return kindCmp;
      return a.id - ob.id;
    }
    case 'opaque_val': {
      const ob = b as typeof a;
      const tCmp = cmpCodePoint(`${a.area}::${a.typeName}`, `${ob.area}::${ob.typeName}`);
      if (tCmp !== 0) return tCmp;
      return cmpCodePoint(a.id, ob.id);
    }
    case 'opaque':
      return cmpCodePoint(a.typeLabel, (b as typeof a).typeLabel);
  }
}

export function canonValueEquals(a: CanonValue, b: CanonValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'tuple') {
    const ob = b as typeof a;
    return a.elements.length === ob.elements.length && a.elements.every((v, i) => canonValueEquals(v, ob.elements[i]!));
  }
  if (a.kind === 'record') {
    const ob = b as typeof a;
    if (a.fields.length !== ob.fields.length) return false;
    for (let i = 0; i < a.fields.length; i++) {
      if (a.fields[i]!.name !== ob.fields[i]!.name) return false;
      if (!canonValueEquals(a.fields[i]!.value, ob.fields[i]!.value)) return false;
    }
    return true;
  }
  if (a.kind === 'union') {
    const ob = b as typeof a;
    if (a.variant !== ob.variant || a.args.length !== ob.args.length) return false;
    return a.args.every((v, i) => canonValueEquals(v, ob.args[i]!));
  }
  return compareCanonValues(a, b) === 0;
}

export function makeCanonSet(elements: readonly CanonValue[]): CanonValue {
  const sorted = [...elements].sort(compareCanonValues);
  const deduped: CanonValue[] = [];
  for (const el of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev === undefined || !canonValueEquals(prev, el)) {
      deduped.push(el);
    }
  }
  return { kind: 'set', elements: deduped };
}

export function makeCanonMap(entries: readonly { readonly key: CanonValue; readonly value: CanonValue }[]): CanonValue {
  const deduped: { readonly key: CanonValue; readonly value: CanonValue }[] = [];
  for (const entry of entries) {
    const existingIdx = deduped.findIndex(e => canonValueEquals(e.key, entry.key));
    if (existingIdx >= 0) {
      deduped[existingIdx] = entry;
    } else {
      deduped.push(entry);
    }
  }
  deduped.sort((a, b) => compareCanonValues(a.key, b.key));
  return { kind: 'map', entries: deduped };
}

export function formatCanonValue(v: CanonValue): string {
  switch (v.kind) {
    case 'unit':
      return 'unit';
    case 'bool':
      return v.value ? 'true' : 'false';
    case 'int':
      return v.value.toString();
    case 'decimal':
      return formatDecimal(v);
    case 'interval':
      return `interval_of(${formatCanonValue(v.start)}, ${formatCanonValue(v.end)})`;
    case 'timestamp':
      return `timestamp_of(${v.ticks.toString()})`;
    case 'duration':
      return `duration_of(${v.ticks.toString()})`;
    case 'string':
      return JSON.stringify(v.value);
    case 'bytes':
      return `bytes_hex(${JSON.stringify(bytesToHex(v.value))})`;
    case 'enum':
    case 'lattice':
      return v.member;
    case 'option':
      return v.value === null ? 'none' : `some(${formatCanonValue(v.value)})`;
    case 'result':
      return v.ok ? `ok(${formatCanonValue(v.value)})` : `err(${formatCanonValue(v.value)})`;
    case 'set':
      return `{${v.elements.map(formatCanonValue).join(', ')}}`;
    case 'list':
      return `[${v.elements.map(formatCanonValue).join(', ')}]`;
    case 'tuple':
      return `(${v.elements.map(formatCanonValue).join(', ')})`;
    case 'map':
      return v.entries.length === 0
        ? 'map_empty()'
        : `map_of([${v.entries.map(e => `${formatCanonValue(e.key)} -> ${formatCanonValue(e.value)}`).join(', ')}])`;
    case 'record': {
      const inner = v.fields.map(f => `${f.name}: ${formatCanonValue(f.value)}`).join(', ');
      return v.typeName !== undefined ? `${v.typeName} { ${inner} }` : `{ ${inner} }`;
    }
    case 'union':
      return v.args.length === 0 ? v.variant : `${v.variant}(${v.args.map(formatCanonValue).join(', ')})`;
    case 'handle':
      return `${v.entityKind}#${v.id}`;
    case 'opaque_val':
      return `<${v.typeName}:${v.id}>`;
    case 'opaque':
      return `<${v.typeLabel}>`;
  }
}
