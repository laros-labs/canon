import type { Expr } from './ast.ts';

export type StringAlphabet = 'ascii_printable' | 'utf8' | 'digits' | 'hex';

export type SemEntityField = {
  readonly mutability: 'static' | 'var';
  readonly type: SemType;
};

export type SemType =
  | { readonly kind: 'error' }
  | { readonly kind: 'never' }
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool' }
  | { readonly kind: 'int' }
  | { readonly kind: 'string' }
  | { readonly kind: 'state' }
  | { readonly kind: 'any_result' }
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
      readonly fields: ReadonlyMap<string, SemType>;
    }
  | {
      readonly kind: 'union';
      readonly area: string;
      readonly name: string;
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
export const GRID_SET_ELEM_MAX_CARDINALITY = 6;

export const BUILTIN_TYPE_NAMES: ReadonlySet<string> = new Set([
  'Unit',
  'Bool',
  'Int',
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
  'min',
  'max',
  'min_of',
  'max_of',
  'size',
  'is_empty',
  'len',
  'contains',
  'concat',
  'get',
  'put',
  'remove',
  'keys',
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
    case 'string':
      return 'String';
    case 'state':
      return 'state';
    case 'any_result':
      return 'AnyResult';
    case 'enum':
    case 'lattice':
    case 'union':
    case 'atom':
    case 'entity':
    case 'refined_alias':
      return t.name;
    case 'subset':
      return t.isInline
        ? `${t.parentEnum.name}(${t.members.join(', ')})`
        : t.name;
    case 'refined':
      if (t.base === 'int') {
        return `Int(${t.min}..${t.max})`;
      }
      return t.alphabet !== undefined
        ? `String(len: ${t.min}..${t.max}, alphabet: ${t.alphabet})`
        : `String(len: ${t.min}..${t.max})`;
    case 'record': {
      if (t.name !== undefined) return t.name;
      const entries: string[] = [];
      for (const [k, v] of t.fields) {
        entries.push(`${k}: ${formatSemType(v)}`);
      }
      return `{ ${entries.join(', ')} }`;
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
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'string':
    case 'state':
    case 'any_result':
      return true;
    case 'enum':
    case 'lattice':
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

export function isSubtype(sub: SemType, sup: SemType): boolean {
  if (sub.kind === 'error' || sup.kind === 'error') return true;
  if (sub.kind === 'never') return true;
  if (sup.kind === 'never') return false;
  if (typeEquals(sub, sup)) return true;

  // `refined_alias` is strictly a subtype of its base, never a supertype of raw base
  if (sub.kind === 'refined_alias') {
    return isSubtype(sub.base, sup);
  }
  if (sup.kind === 'refined_alias') {
    return false;
  }

  // subset <: parent enum
  if (sub.kind === 'subset' && sup.kind === 'enum') {
    return sub.parentEnum.area === sup.area && sub.parentEnum.name === sup.name;
  }

  // subset <: subset
  if (sub.kind === 'subset' && sup.kind === 'subset') {
    if (
      sub.parentEnum.area !== sup.parentEnum.area ||
      sub.parentEnum.name !== sup.parentEnum.name
    ) {
      return false;
    }
    const supSet = new Set(sup.members);
    return sub.members.every((m) => supSet.has(m));
  }

  // enum <: full-coverage subset
  if (sub.kind === 'enum' && sup.kind === 'subset') {
    if (sup.parentEnum.area !== sub.area || sup.parentEnum.name !== sub.name) {
      return false;
    }
    const supSet = new Set(sup.members);
    return sub.members.every((m) => supSet.has(m));
  }

  // refined bounds
  if (sub.kind === 'refined') {
    if (sub.base === 'int' && sup.kind === 'int') return true;
    if (sub.base === 'string' && sup.kind === 'string') return true;
    if (sup.kind === 'refined' && sub.base === sup.base) {
      const rangeOk = sub.min >= sup.min && sub.max <= sup.max;
      if (!rangeOk) return false;
      if (sub.base === 'int') return true;
      return alphabetSubsumes(sub.alphabet ?? 'utf8', sup.alphabet ?? 'utf8');
    }
    return false;
  }

  // inline anonymous record covariance
  if (
    sub.kind === 'record' &&
    sup.kind === 'record' &&
    sub.name === undefined &&
    sup.name === undefined
  ) {
    if (sub.fields.size !== sup.fields.size) return false;
    for (const [k, sv] of sub.fields) {
      const tv = sup.fields.get(k);
      if (tv === undefined || !isSubtype(sv, tv)) return false;
    }
    return true;
  }

  if (sub.kind === 'option' && sup.kind === 'option') {
    return isSubtype(sub.elem, sup.elem);
  }
  if (sub.kind === 'result' && sup.kind === 'result') {
    return isSubtype(sub.ok, sup.ok) && isSubtype(sub.err, sup.err);
  }
  if (sub.kind === 'set' && sup.kind === 'set') {
    return isSubtype(sub.elem, sup.elem);
  }
  if (sub.kind === 'list' && sup.kind === 'list') {
    if (!isSubtype(sub.elem, sup.elem)) return false;
    if (sup.lenBounds === undefined) return true;
    if (sub.lenBounds === undefined) return false;
    return sub.lenBounds.min >= sup.lenBounds.min && sub.lenBounds.max <= sup.lenBounds.max;
  }
  if (sub.kind === 'map' && sup.kind === 'map') {
    return isSubtype(sub.key, sup.key) && isSubtype(sub.value, sup.value);
  }

  return false;
}

function alphabetSubsumes(sub: StringAlphabet, sup: StringAlphabet): boolean {
  if (sub === sup) return true;
  if (sup === 'utf8') return true;
  if (sup === 'ascii_printable') {
    return sub === 'digits' || sub === 'hex';
  }
  if (sup === 'hex') {
    return sub === 'digits';
  }
  return false;
}

function lubAlphabet(
  a: StringAlphabet | undefined,
  b: StringAlphabet | undefined,
): StringAlphabet | undefined {
  const effA = a ?? 'utf8';
  const effB = b ?? 'utf8';
  if (effA === effB) return effA === 'utf8' ? undefined : effA;
  if (alphabetSubsumes(effA, effB)) return effB === 'utf8' ? undefined : effB;
  if (alphabetSubsumes(effB, effA)) return effA === 'utf8' ? undefined : effA;
  return undefined;
}

export function lub(a: SemType, b: SemType): SemType | null {
  if (a.kind === 'error' || b.kind === 'error') return { kind: 'error' };
  if (a.kind === 'never') return b;
  if (b.kind === 'never') return a;
  if (typeEquals(a, b)) return a;
  if (isSubtype(a, b)) return b;
  if (isSubtype(b, a)) return a;

  if (a.kind === 'refined_alias' || b.kind === 'refined_alias') {
    return lub(unwrapType(a), unwrapType(b));
  }

  const aParent =
    a.kind === 'enum'
      ? { area: a.area, name: a.name, members: a.members }
      : a.kind === 'subset'
        ? {
            area: a.parentEnum.area,
            name: a.parentEnum.name,
            members: a.parentMembers,
          }
        : null;
  const bParent =
    b.kind === 'enum'
      ? { area: b.area, name: b.name, members: b.members }
      : b.kind === 'subset'
        ? {
            area: b.parentEnum.area,
            name: b.parentEnum.name,
            members: b.parentMembers,
          }
        : null;

  if (
    aParent !== null &&
    bParent !== null &&
    aParent.area === bParent.area &&
    aParent.name === bParent.name
  ) {
    if (a.kind === 'enum') return a;
    if (b.kind === 'enum') return b;
    const parentMembers = aParent.members ?? bParent.members;
    const combined = new Set<string>([
      ...(a as Extract<SemType, { kind: 'subset' }>).members,
      ...(b as Extract<SemType, { kind: 'subset' }>).members,
    ]);
    const orderedMembers =
      parentMembers !== undefined
        ? parentMembers.filter((m) => combined.has(m))
        : [...combined];
    if (parentMembers !== undefined && orderedMembers.length === parentMembers.length) {
      return {
        kind: 'enum',
        area: aParent.area,
        name: aParent.name,
        members: parentMembers,
      };
    }
    return {
      kind: 'subset',
      area: aParent.area,
      name: `(${orderedMembers.join(', ')})`,
      parentEnum: { area: aParent.area, name: aParent.name },
      members: orderedMembers,
      ...(parentMembers !== undefined ? { parentMembers } : {}),
      isInline: true,
    };
  }

  if (a.kind === 'refined' && b.kind === 'int' && a.base === 'int') return b;
  if (b.kind === 'refined' && a.kind === 'int' && b.base === 'int') return a;
  if (a.kind === 'refined' && b.kind === 'string' && a.base === 'string') return b;
  if (b.kind === 'refined' && a.kind === 'string' && b.base === 'string') return a;
  if (a.kind === 'refined' && b.kind === 'refined' && a.base === b.base) {
    const alphabet = lubAlphabet(a.alphabet, b.alphabet);
    return {
      kind: 'refined',
      base: a.base,
      min: Math.min(a.min, b.min),
      max: Math.max(a.max, b.max),
      ...(alphabet !== undefined ? { alphabet } : {}),
    };
  }

  if (
    a.kind === 'record' &&
    b.kind === 'record' &&
    a.name === undefined &&
    b.name === undefined &&
    a.fields.size === b.fields.size
  ) {
    const joined = new Map<string, SemType>();
    for (const [k, av] of a.fields) {
      const bv = b.fields.get(k);
      if (bv === undefined) return null;
      const j = lub(av, bv);
      if (j === null) return null;
      joined.set(k, j);
    }
    return { kind: 'record', fields: joined };
  }

  if (a.kind === 'option' && b.kind === 'option') {
    const j = lub(a.elem, b.elem);
    return j === null ? null : { kind: 'option', elem: j };
  }
  if (a.kind === 'result' && b.kind === 'result') {
    const jo = lub(a.ok, b.ok);
    const je = lub(a.err, b.err);
    return jo === null || je === null ? null : { kind: 'result', ok: jo, err: je };
  }
  if (a.kind === 'set' && b.kind === 'set') {
    const j = lub(a.elem, b.elem);
    return j === null ? null : { kind: 'set', elem: j };
  }
  if (a.kind === 'list' && b.kind === 'list') {
    const j = lub(a.elem, b.elem);
    if (j === null) return null;
    if (a.lenBounds !== undefined && b.lenBounds !== undefined) {
      return {
        kind: 'list',
        elem: j,
        lenBounds: {
          min: Math.min(a.lenBounds.min, b.lenBounds.min),
          max: Math.max(a.lenBounds.max, b.lenBounds.max),
        },
      };
    }
    return { kind: 'list', elem: j };
  }
  if (a.kind === 'map' && b.kind === 'map') {
    const jk = lub(a.key, b.key);
    const jv = lub(a.value, b.value);
    return jk === null || jv === null ? null : { kind: 'map', key: jk, value: jv };
  }

  return null;
}

/**
 * Computes exact finite cardinality per DESIGN.md §4.1 (`Set<U>` with `|U| <= 6`
 * and total grid parameter cardinality `<= 16,384`). Returns `null` if infinite,
 * recursive, or exceeding the `|U| <= 6` / `16,384` caps.
 */
export function finiteCardinality(
  t: SemType,
  visited: Set<string> = new Set(),
): number | null {
  switch (t.kind) {
    case 'error':
    case 'never':
      return 1;
    case 'unit':
      return 1;
    case 'bool':
      return 2;
    case 'enum':
    case 'subset':
    case 'lattice':
      return t.members.length;
    case 'int':
    case 'string':
    case 'refined':
    case 'state':
    case 'any_result':
    case 'list':
    case 'map':
    case 'atom':
    case 'entity':
      return null;
    case 'refined_alias':
      return finiteCardinality(t.base, visited);
    case 'option': {
      const c = finiteCardinality(t.elem, visited);
      if (c === null) return null;
      const total = 1 + c;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'result': {
      const co = finiteCardinality(t.ok, visited);
      const ce = finiteCardinality(t.err, visited);
      if (co === null || ce === null) return null;
      const total = co + ce;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'set': {
      const c = finiteCardinality(t.elem, visited);
      if (c === null || c > GRID_SET_ELEM_MAX_CARDINALITY) return null;
      const total = 2 ** c;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'record': {
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return null;
        visited.add(key);
      }
      let prod = 1;
      for (const ft of t.fields.values()) {
        const fc = finiteCardinality(ft, visited);
        if (fc === null) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
        prod *= fc;
        if (prod > GRID_MAX_CARDINALITY) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
      }
      if (key !== undefined) visited.delete(key);
      return prod;
    }
    case 'union': {
      const key = `union:${t.area}::${t.name}`;
      if (visited.has(key)) return null;
      visited.add(key);
      let sum = 0;
      for (const args of t.variants.values()) {
        let variantProd = 1;
        for (const arg of args) {
          const ac = finiteCardinality(arg, visited);
          if (ac === null) {
            visited.delete(key);
            return null;
          }
          variantProd *= ac;
          if (sum + variantProd > GRID_MAX_CARDINALITY) {
            visited.delete(key);
            return null;
          }
        }
        sum += variantProd;
      }
      visited.delete(key);
      return sum;
    }
  }
}

export function isFiniteType(t: SemType): boolean {
  if (t.kind === 'error' || t.kind === 'never') return true;
  return finiteCardinality(t) !== null;
}

export function containsEntityType(
  t: SemType,
  visited: Set<string> = new Set(),
): boolean {
  switch (t.kind) {
    case 'entity':
      return true;
    case 'error':
    case 'never':
    case 'unit':
    case 'bool':
    case 'int':
    case 'string':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'state':
    case 'any_result':
    case 'atom':
      return false;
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
      return (
        containsEntityType(t.ok, visited) || containsEntityType(t.err, visited)
      );
    case 'map':
      return (
        containsEntityType(t.key, visited) ||
        containsEntityType(t.value, visited)
      );
  }
}

export function containsNeverType(t: SemType): boolean {
  switch (t.kind) {
    case 'never':
      return true;
    case 'error':
    case 'unit':
    case 'bool':
    case 'int':
    case 'string':
    case 'refined':
    case 'enum':
    case 'subset':
    case 'lattice':
    case 'union':
    case 'atom':
    case 'entity':
    case 'state':
    case 'any_result':
      return false;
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
