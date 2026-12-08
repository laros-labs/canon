import {
  GRID_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY,
  typeEquals,
  unwrapType,
  type SemType,
  type StringAlphabet,
} from './types-core.ts';

export * from './types-core.ts';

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

type EnumParent = {
  readonly area: string;
  readonly name: string;
  readonly members: readonly string[] | undefined;
};

function getEnumParent(t: SemType): EnumParent | null {
  if (t.kind === 'enum') {
    return { area: t.area, name: t.name, members: t.members };
  }
  if (t.kind === 'subset') {
    return {
      area: t.parentEnum.area,
      name: t.parentEnum.name,
      members: t.parentMembers,
    };
  }
  return null;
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

  const aParent = getEnumParent(a);
  const bParent = getEnumParent(b);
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
  maxSetElem: number = GRID_SET_ELEM_MAX_CARDINALITY,
): number | null {
  switch (t.kind) {
    case 'error':
    case 'never':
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
      return finiteCardinality(t.base, visited, maxSetElem);
    case 'option': {
      const c = finiteCardinality(t.elem, visited, maxSetElem);
      if (c === null) return null;
      const total = 1 + c;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'result': {
      const co = finiteCardinality(t.ok, visited, maxSetElem);
      const ce = finiteCardinality(t.err, visited, maxSetElem);
      if (co === null || ce === null) return null;
      const total = co + ce;
      return total <= GRID_MAX_CARDINALITY ? total : null;
    }
    case 'set': {
      const c = finiteCardinality(t.elem, visited, maxSetElem);
      if (c === null || c > maxSetElem) return null;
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
        const fc = finiteCardinality(ft, visited, maxSetElem);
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
          const ac = finiteCardinality(arg, visited, maxSetElem);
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

export function isFiniteType(
  t: SemType,
  maxSetElem: number = GRID_SET_ELEM_MAX_CARDINALITY,
): boolean {
  if (t.kind === 'error' || t.kind === 'never') return true;
  return finiteCardinality(t, new Set(), maxSetElem) !== null;
}
