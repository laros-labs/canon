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

export type EntityIndexInfo = { readonly kind: 'index' | 'unique'; readonly name: string; readonly fields: readonly string[] };

export type EntityAcyclicInfo = { readonly field: string; readonly maxHops: number };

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
  | {
      readonly kind: 'bytes';
      readonly area?: string;
      readonly name?: string;
      readonly lenBounds?: { readonly min: number; readonly max: number };
    }
  | { readonly kind: 'state' }
  | { readonly kind: 'any_result' }
  | { readonly kind: 'type_param'; readonly name: string }
  | {
      readonly kind: 'opaque';
      readonly area: string;
      readonly name: string;
      readonly displayName?: string;
      readonly genericBaseName?: string;
      readonly typeArgs?: readonly SemType[];
    }
  | { readonly kind: 'tuple'; readonly elems: readonly SemType[] }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly intValues?: ReadonlyMap<string, number>;
    }
  | {
      readonly kind: 'subset';
      readonly area: string;
      readonly name: string;
      readonly parentEnum: { readonly area: string; readonly name: string };
      readonly members: readonly string[];
      readonly parentMembers?: readonly string[];
      readonly intValues?: ReadonlyMap<string, number>;
      readonly isInline?: boolean;
    }
  | {
      readonly kind: 'lattice';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
      readonly intValues?: ReadonlyMap<string, number>;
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
      readonly pattern?: string;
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
      readonly restField?: {
        readonly name: string;
        readonly keyType: SemType;
        readonly valueType: SemType;
        readonly lenBounds?: { readonly min: number; readonly max: number };
      };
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
  | {
      readonly kind: 'map';
      readonly key: SemType;
      readonly value: SemType;
      readonly lenBounds?: { readonly min: number; readonly max: number };
    };

export const ROUNDING_MODE_MEMBERS = ['half_even', 'half_up', 'half_down', 'floor', 'ceil', 'trunc'] as const;
export type RoundingModeName = (typeof ROUNDING_MODE_MEMBERS)[number];

export const ROUNDING_MODE_TYPE: SemType = { kind: 'enum', area: '__builtin', name: 'RoundingMode', members: ROUNDING_MODE_MEMBERS };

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
  'Bytes',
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
  'int_to_str',
  'slice_str',
  'join_str',
  'index_of_str',
  'trim',
  'lower_ascii',
  'upper_ascii',
  'bytes_hex',
  'bytes_from_hex',
  'bytes_to_hex',
  'bytes_empty',
  'byte_len',
  'bytes_concat',
  'bytes_slice',
  'declassify',
  'timestamp_of',
  'duration_of',
  'ticks_of',
  'value_of',
  'get',
  'put',
  'remove',
  'keys',
  'values',
  'entries',
  'unwrap_or',
  'is_some',
  'is_none',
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

export { formatSemType, typeEquals, unwrapType } from './types-format.ts';
