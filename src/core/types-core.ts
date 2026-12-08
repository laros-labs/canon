import type { Expr } from './ast-expr.ts';

export type StringAlphabet = 'ascii_printable' | 'utf8' | 'digits' | 'hex';

export type SemEntityField = {
  readonly mutability: 'static' | 'var';
  readonly type: SemType;
};

export type LatticeSemType = Extract<SemType, { kind: 'lattice' }>;

export type SemType =
  | { readonly kind: 'error' }
  | { readonly kind: 'never' }
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'int' }
  | { readonly kind: 'timestamp' }
  | { readonly kind: 'duration' }
  | { readonly kind: 'string' }
  | { readonly kind: 'state' }
  | { readonly kind: 'any_result' }
  | { readonly kind: 'type_param'; readonly name: string }
  | { readonly kind: 'opaque'; readonly area: string; readonly name: string }
  | { readonly kind: 'tuple'; readonly elems: readonly SemType[] }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly members: readonly string[];
    }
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
    }
  | {
      readonly kind: 'refined_alias';
      readonly area: string;
      readonly name: string;
      readonly base: SemType;
      readonly where: Expr;
    }
  | {
      readonly kind: 'record';
      readonly area?: string;
      readonly name?: string;
      readonly displayName?: string;
      readonly genericBaseName?: string;
      readonly typeArgs?: readonly SemType[];
      readonly isRec?: boolean;
      readonly maxDepth?: number;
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
    }
  | {
      readonly kind: 'atom';
      readonly area: string;
      readonly name: string;
      readonly fields: ReadonlyMap<string, SemType>;
    }
  | {
      readonly kind: 'entity';
      readonly area: string;
      readonly name: string;
      readonly fields: ReadonlyMap<string, SemEntityField>;
    }
  | { readonly kind: 'option'; readonly elem: SemType }
  | { readonly kind: 'result'; readonly ok: SemType; readonly err: SemType }
  | { readonly kind: 'set'; readonly elem: SemType }
  | {
      readonly kind: 'list';
      readonly elem: SemType;
      readonly lenBounds?: { readonly min: number; readonly max: number };
    }
  | { readonly kind: 'map'; readonly key: SemType; readonly value: SemType };

export const GRID_MAX_CARDINALITY = 16_384;
export const GRID_SET_ELEM_MAX_CARDINALITY = 12;

export const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  'Unit', 'Bool', 'Int', 'Timestamp', 'Duration', 'String', 'Option', 'Result', 'Set', 'List', 'Map', 'AnyResult',
]);

export const BUILTIN_FUNCTION_NAMES: ReadonlySet<string> = new Set([
  'bottom', 'top', 'join', 'meet', 'join_of', 'meet_of',
  'min', 'max', 'min_of', 'max_of',
  'closure', 'closure_inclusive',
  'size', 'count', 'is_empty', 'union_all', 'disjoint', 'subset_of', 'to_set', 'to_list', 'sum',
  'len', 'first', 'last', 'nth', 'slice', 'flatten', 'contains', 'starts_with', 'ends_with',
  'concat', 'concat_str', 'trim', 'lower_ascii', 'upper_ascii',
  'timestamp_of', 'duration_of', 'ticks_of',
  'get', 'put', 'remove', 'keys', 'values', 'entries',
  'unwrap_or', 'is_ok', 'is_err',
  'instances', 'live', 'at', 'next', 'once', 'historically', 'unchanged',
  'map_empty', 'map_of', 'some', 'ok', 'err',
]);

export const STD_TEXT_AXES: ReadonlySet<string> = new Set([
  'separators', 'neighbours', 'letter_case', 'unicode_forms',
  'line_breaks', 'position', 'languages',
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
    case 'error': return '<error>';
    case 'never': return '<never>';
    case 'unit': return 'Unit';
    case 'bool': return 'Bool';
    case 'int': return 'Int';
    case 'timestamp': return 'Timestamp';
    case 'duration': return 'Duration';
    case 'string': return 'String';
    case 'state': return 'state';
    case 'any_result': return 'AnyResult';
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
      return t.alphabet !== undefined
        ? `String(len: ${t.min}..${t.max}, alphabet: ${t.alphabet})`
        : `String(len: ${t.min}..${t.max})`;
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
    case 'map':
      return `Map<${formatSemType(t.key)}, ${formatSemType(t.value)}>`;
  }
}

export function typeEquals(a: SemType, b: SemType): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'error': case 'never': case 'unit': case 'bool':
    case 'int': case 'timestamp': case 'duration': case 'string':
    case 'state': case 'any_result':
      return true;
    case 'type_param':
      return a.name === (b as typeof a).name;
    case 'tuple': {
      const other = b as typeof a;
      return a.elems.length === other.elems.length && a.elems.every((el, i) => typeEquals(el, other.elems[i]!));
    }
    case 'enum': case 'lattice': case 'opaque':
    case 'union': case 'atom': case 'entity': case 'refined_alias': {
      const other = b as typeof a;
      return a.area === other.area && a.name === other.name;
    }
    case 'subset': {
      const other = b as typeof a;
      if (!a.isInline && !other.isInline) {
        return a.area === other.area && a.name === other.name;
      }
      if (
        a.parentEnum.area !== other.parentEnum.area ||
        a.parentEnum.name !== other.parentEnum.name
      ) {
        return false;
      }
      if (a.members.length !== other.members.length) return false;
      const setB = new Set(other.members);
      return a.members.every((m) => setB.has(m));
    }
    case 'refined': {
      const other = b as typeof a;
      return (
        a.base === other.base &&
        a.min === other.min &&
        a.max === other.max &&
        (a.base === 'int' ||
          (a.alphabet ?? 'utf8') === (other.alphabet ?? 'utf8'))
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
    case 'list': {
      const other = b as typeof a;
      if (!typeEquals(a.elem, other.elem)) return false;
      if (a.lenBounds === undefined && other.lenBounds === undefined) return true;
      if (a.lenBounds === undefined || other.lenBounds === undefined) return false;
      return (
        a.lenBounds.min === other.lenBounds.min &&
        a.lenBounds.max === other.lenBounds.max
      );
    }
    case 'map': {
      const other = b as typeof a;
      return typeEquals(a.key, other.key) && typeEquals(a.value, other.value);
    }
  }
}

export function containsEntityType(
  t: SemType,
  visited: Set<string> = new Set(),
): boolean {
  switch (t.kind) {
    case 'entity':
      return true;
    case 'error': case 'never': case 'unit': case 'bool': case 'int':
    case 'timestamp': case 'duration': case 'string': case 'refined':
    case 'enum': case 'subset': case 'lattice': case 'opaque': case 'type_param':
    case 'state': case 'any_result': case 'atom':
      return false;
    case 'tuple':
      return t.elems.some((el) => containsEntityType(el, visited));
    case 'refined_alias':
      return containsEntityType(t.base, visited);
    case 'record': {
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return false;
        visited.add(key);
      }
      for (const ft of t.fields.values()) {
        if (containsEntityType(ft, visited)) {
          if (key !== undefined) visited.delete(key);
          return true;
        }
      }
      if (key !== undefined) visited.delete(key);
      return false;
    }
    case 'union': {
      const key = `union:${t.area}::${t.name}`;
      if (visited.has(key)) return false;
      visited.add(key);
      for (const args of t.variants.values()) {
        for (const arg of args) {
          if (containsEntityType(arg, visited)) {
            visited.delete(key);
            return true;
          }
        }
      }
      visited.delete(key);
      return false;
    }
    case 'option':
    case 'set':
    case 'list':
      return containsEntityType(t.elem, visited);
    case 'result':
      return containsEntityType(t.ok, visited) || containsEntityType(t.err, visited);
    case 'map':
      return containsEntityType(t.key, visited) || containsEntityType(t.value, visited);
  }
}

export function containsNeverType(t: SemType): boolean {
  switch (t.kind) {
    case 'never':
      return true;
    case 'error': case 'unit': case 'bool': case 'int': case 'timestamp': case 'duration':
    case 'string': case 'refined': case 'enum': case 'subset': case 'lattice':
    case 'opaque': case 'type_param': case 'union': case 'atom': case 'entity':
    case 'state': case 'any_result':
      return false;
    case 'tuple':
      return t.elems.some(containsNeverType);
    case 'refined_alias':
      return containsNeverType(t.base);
    case 'record': {
      if (t.name !== undefined) return false;
      for (const ft of t.fields.values()) {
        if (containsNeverType(ft)) return true;
      }
      return false;
    }
    case 'option':
    case 'set':
    case 'list':
      return containsNeverType(t.elem);
    case 'result':
      return containsNeverType(t.ok) || containsNeverType(t.err);
    case 'map':
      return containsNeverType(t.key) || containsNeverType(t.value);
  }
}
