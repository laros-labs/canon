import type { Expr } from './ast-expr.ts';
import type { StringFormat } from './string-formats.ts';
export type { StringFormat };

export type StringAlphabet = 'ascii_printable' | 'utf8' | 'digits' | 'hex';

export type SemEntityField = {
  readonly isGhost?: boolean;
  readonly isKey?: boolean;
  readonly mutability: 'static' | 'var';
  readonly type: SemType;
  readonly defaultValue?: Expr;
};

export type EntityIndexInfo = {
  readonly kind: 'index' | 'unique';
  readonly name: string;
  readonly fields: readonly string[];
};

export type EntityAcyclicInfo = {
  readonly field: string;
  readonly maxHops: number;
};

export type NamedVariantField = { readonly name: string; readonly type: SemType; readonly defaultValue?: Expr };

export type LatticeSemType = Extract<SemType, { kind: 'lattice' }>;

export type SemType =
  | { readonly kind: 'error' }
  | { readonly kind: 'never' }
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'int' }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number }
  | { readonly kind: 'timestamp' }
  | { readonly kind: 'duration' }
  | { readonly kind: 'string' }
  | { readonly kind: 'state' }
  | { readonly kind: 'any_result' }
  | { readonly kind: 'type_param'; readonly name: string }
  | { readonly kind: 'opaque'; readonly area: string; readonly name: string }
  | { readonly kind: 'tuple'; readonly elems: readonly SemType[] }
  | { readonly kind: 'enum'; readonly area: string; readonly name: string; readonly members: readonly string[] }
  | {
      readonly kind: 'subset';
      readonly area: string;
      readonly name: string;
      readonly parentEnum: { readonly area: string; readonly name: string };
      readonly members: readonly string[];
      readonly parentMembers?: readonly string[];
      readonly isInline?: boolean;
    }
  | {
      readonly kind: 'lattice';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly isPartial?: boolean;
      readonly bottomOrdinal?: number;
      readonly topOrdinal?: number;
      readonly leqMatrix?: readonly (readonly boolean[])[];
      readonly joinMatrix?: readonly (readonly number[])[];
      readonly meetMatrix?: readonly (readonly number[])[];
    }
  | {
      readonly kind: 'refined';
      readonly base: 'int' | 'string';
      readonly min: number;
      readonly max: number;
      readonly alphabet?: StringAlphabet;
      readonly format?: StringFormat;
      readonly sample?: readonly string[];
    }
  | { readonly kind: 'refined_alias'; readonly area: string; readonly name: string; readonly base: SemType; readonly where: Expr }
  | {
      readonly kind: 'record';
      readonly area?: string;
      readonly name?: string;
      readonly displayName?: string;
      readonly genericBaseName?: string;
      readonly typeArgs?: readonly SemType[];
      readonly isRec?: boolean;
      readonly maxDepth?: number;
      readonly where?: Expr;
      readonly fields: ReadonlyMap<string, SemType>;
    }
  | {
      readonly kind: 'union';
      readonly area: string;
      readonly name: string;
      readonly displayName?: string;
      readonly genericBaseName?: string;
      readonly typeArgs?: readonly SemType[];
      readonly isRec?: boolean;
      readonly maxDepth?: number;
      readonly variants: ReadonlyMap<string, readonly SemType[]>;
      readonly namedVariants?: ReadonlyMap<string, readonly NamedVariantField[]>;
    }
  | { readonly kind: 'atom'; readonly area: string; readonly name: string; readonly fields: ReadonlyMap<string, SemType> }
  | {
      readonly kind: 'entity';
      readonly area: string;
      readonly name: string;
      readonly fields: ReadonlyMap<string, SemEntityField>;
      readonly keyField?: string;
      readonly indexes?: readonly EntityIndexInfo[];
      readonly acyclics?: readonly EntityAcyclicInfo[];
    }
  | { readonly kind: 'option'; readonly elem: SemType }
  | { readonly kind: 'result'; readonly ok: SemType; readonly err: SemType }
  | { readonly kind: 'set'; readonly elem: SemType }
  | { readonly kind: 'list'; readonly elem: SemType; readonly lenBounds?: { readonly min: number; readonly max: number } }
  | { readonly kind: 'interval'; readonly elem: SemType }
  | { readonly kind: 'map'; readonly key: SemType; readonly value: SemType };

export const ROUNDING_MODE_MEMBERS = ['half_even', 'half_up', 'half_down', 'floor', 'ceil', 'trunc'] as const;
export type RoundingModeName = (typeof ROUNDING_MODE_MEMBERS)[number];

export const ROUNDING_MODE_TYPE: SemType = {
  kind: 'enum',
  area: '__builtin',
  name: 'RoundingMode',
  members: ROUNDING_MODE_MEMBERS,
};

export const GRID_MAX_CARDINALITY = 16_384;
export const GRID_SET_ELEM_MAX_CARDINALITY = 12;

export const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  'Unit',
  'Bool',
  'Int',
  'Decimal',
  'RoundingMode',
  'Interval',
  'Timestamp',
  'Duration',
  'String',
  'Option',
  'Result',
  'Set',
  'List',
  'Map',
  'AnyResult',
]);

export const BUILTIN_FUNCTION_NAMES: ReadonlySet<string> = new Set([
  'bottom',
  'top',
  'join',
  'meet',
  'join_of',
  'meet_of',
  'min',
  'max',
  'min_of',
  'max_of',
  'closure',
  'closure_inclusive',
  'terminal',
  'join_over',
  'size',
  'count',
  'is_empty',
  'union_all',
  'disjoint',
  'subset_of',
  'to_set',
  'to_list',
  'list_map',
  'list_filter',
  'list_flat_map',
  'list_fold',
  'list_any',
  'list_all',
  'list_count',
  'list_find',
  'list_partition',
  'list_dedup_by',
  'list_group_by',
  'list_take',
  'list_sort_by',
  'list_min_by',
  'list_max_by',
  'asc',
  'desc',
  'div_decimal',
  'round_decimal',
  'fit_decimal',
  'decimal_from_int',
  'abs_decimal',
  'interval_of',
  'interval_is_empty',
  'interval_overlaps',
  'interval_contains_elem',
  'interval_contains',
  'interval_adjacent',
  'interval_intersect',
  'interval_span',
  'sum',
  'len',
  'first',
  'last',
  'nth',
  'slice',
  'flatten',
  'contains',
  'starts_with',
  'ends_with',
  'concat',
  'concat_str',
  'trim',
  'lower_ascii',
  'upper_ascii',
  'timestamp_of',
  'duration_of',
  'ticks_of',
  'get',
  'put',
  'remove',
  'keys',
  'values',
  'entries',
  'unwrap_or',
  'is_ok',
  'is_err',
  'instances',
  'live',
  'at',
  'next',
  'once',
  'historically',
  'unchanged',
  'map_empty',
  'map_of',
  'some',
  'ok',
  'err',
]);

export const STD_TEXT_AXES: ReadonlySet<string> = new Set([
  'separators',
  'neighbours',
  'letter_case',
  'unicode_forms',
  'line_breaks',
  'position',
  'languages',
]);

export function unwrapType(t: SemType): SemType {
  let cur = t;
  while (cur.kind === 'refined_alias') {
    cur = cur.base;
  }
  return cur;
}

export function formatSemType(t: SemType): string {
  switch (t.kind) {
    case 'error':
      return '<error>';
    case 'never':
      return '<never>';
    case 'unit':
      return 'Unit';
    case 'bool':
      return 'Bool';
    case 'int':
      return 'Int';
    case 'decimal':
      return `Decimal(${t.precision}, ${t.scale})`;
    case 'timestamp':
      return 'Timestamp';
    case 'duration':
      return 'Duration';
    case 'string':
      return 'String';
    case 'state':
      return 'state';
    case 'any_result':
      return 'AnyResult';
    case 'enum':
    case 'lattice':
    case 'opaque':
    case 'type_param':
    case 'atom':
    case 'entity':
    case 'refined_alias':
      return t.name;
    case 'union':
      return t.displayName ?? t.name;
    case 'tuple':
      return `(${t.elems.map(formatSemType).join(', ')})`;
    case 'subset':
      return t.isInline ? `${t.parentEnum.name}(${t.members.join(', ')})` : t.name;
    case 'refined':
      if (t.base === 'int') return `Int(${t.min}..${t.max})`;
      const parts: string[] = [];
      if (t.min > 0 || t.max < Number.MAX_SAFE_INTEGER) parts.push(`len: ${t.min}..${t.max}`);
      if (t.alphabet !== undefined) parts.push(`alphabet: ${t.alphabet}`);
      if (t.format !== undefined) parts.push(`format: ${t.format}`);
      if (t.sample !== undefined) parts.push(`sample: [${t.sample.map(s => JSON.stringify(s)).join(', ')}]`);
      return parts.length > 0 ? `String(${parts.join(', ')})` : `String(len: ${t.min}..${t.max})`;
    case 'record': {
      if (t.displayName !== undefined) return t.displayName;
      if (t.name !== undefined) return t.name;
      return `{ ${[...t.fields.entries()].map(([k, v]) => `${k}: ${formatSemType(v)}`).join(', ')} }`;
    }
    case 'option':
      return `Option<${formatSemType(t.elem)}>`;
    case 'result':
      return `Result<${formatSemType(t.ok)}, ${formatSemType(t.err)}>`;
    case 'set':
      return `Set<${formatSemType(t.elem)}>`;
    case 'list':
      return t.lenBounds !== undefined
        ? `List<${formatSemType(t.elem)}>(len: ${t.lenBounds.min}..${t.lenBounds.max})`
        : `List<${formatSemType(t.elem)}>`;
    case 'interval':
      return `Interval<${formatSemType(t.elem)}>`;
    case 'map':
      return `Map<${formatSemType(t.key)}, ${formatSemType(t.value)}>`;
  }
}

export function typeEquals(a: SemType, b: SemType): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'state':
    case 'any_result':
      return true;
    case 'type_param':
      return a.name === (b as typeof a).name;
    case 'decimal': {
      const other = b as typeof a;
      return a.precision === other.precision && a.scale === other.scale;
    }
    case 'tuple': {
      const other = b as typeof a;
      return a.elems.length === other.elems.length && a.elems.every((el, i) => typeEquals(el, other.elems[i]!));
    }
    case 'enum':
    case 'lattice':
    case 'opaque':
    case 'union':
    case 'atom':
    case 'entity':
    case 'refined_alias': {
      const other = b as typeof a;
      return a.area === other.area && a.name === other.name;
    }
    case 'subset': {
      const other = b as typeof a;
      if (!a.isInline && !other.isInline) {
        return a.area === other.area && a.name === other.name;
      }
      if (a.parentEnum.area !== other.parentEnum.area || a.parentEnum.name !== other.parentEnum.name) {
        return false;
      }
      if (a.members.length !== other.members.length) return false;
      const setB = new Set(other.members);
      return a.members.every(m => setB.has(m));
    }
    case 'refined': {
      const other = b as typeof a;
      return (
        a.base === other.base &&
        a.min === other.min &&
        a.max === other.max &&
        (a.base === 'int' || ((a.alphabet ?? 'utf8') === (other.alphabet ?? 'utf8') && a.format === other.format))
      );
    }
    case 'record': {
      const other = b as typeof a;
      if (a.name !== undefined || other.name !== undefined) {
        return a.area === other.area && a.name === other.name;
      }
      if (a.fields.size !== other.fields.size) return false;
      for (const [k, v] of a.fields) {
        const ov = other.fields.get(k);
        if (ov === undefined || !typeEquals(v, ov)) return false;
      }
      return true;
    }
    case 'option':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'result': {
      const other = b as typeof a;
      return typeEquals(a.ok, other.ok) && typeEquals(a.err, other.err);
    }
    case 'set':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'interval':
      return typeEquals(a.elem, (b as typeof a).elem);
    case 'list': {
      const other = b as typeof a;
      if (!typeEquals(a.elem, other.elem)) return false;
      if (a.lenBounds === undefined && other.lenBounds === undefined) return true;
      if (a.lenBounds === undefined || other.lenBounds === undefined) return false;
      return a.lenBounds.min === other.lenBounds.min && a.lenBounds.max === other.lenBounds.max;
    }
    case 'map': {
      const other = b as typeof a;
      return typeEquals(a.key, other.key) && typeEquals(a.value, other.value);
    }
  }
}
