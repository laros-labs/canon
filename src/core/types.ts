import type { Expr } from './ast.ts';
import { typeEquals, unwrapType, type SemType, type StringAlphabet } from './types-core.ts';

export * from './types-core.ts';
export * from './types-cardinality.ts';
export * from './type-walk.ts';

export interface RecordWhereClause {
  readonly expr: Expr;
  readonly ownerArea: string;
}

export function getRecordWhereClauses(rec: Extract<SemType, { kind: 'record' }>): readonly RecordWhereClause[] | undefined {
  return (rec as { readonly whereClauses?: readonly RecordWhereClause[] }).whereClauses;
}

export function setRecordWhereClauses(rec: Extract<SemType, { kind: 'record' }>, clauses: readonly RecordWhereClause[]): void {
  (rec as { whereClauses?: readonly RecordWhereClause[] }).whereClauses = clauses;
}

function intLiteralOf(e: Expr): number | null {
  if (e.kind === 'int') {
    const n = Number(e.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (e.kind === 'unary' && e.op === '-' && e.operand.kind === 'int') {
    const n = -Number(e.operand.value);
    return Number.isSafeInteger(n) ? n : null;
  }
  if (e.kind === 'paren') return intLiteralOf(e.inner);
  return null;
}

function isSelfRefExpr(e: Expr): boolean {
  return e.kind === 'self' || (e.kind === 'paren' && isSelfRefExpr(e.inner));
}

export function extractIntBoundsFromWhere(expr: Expr): { readonly min: number; readonly max: number; readonly exact: boolean } {
  let min = Number.NEGATIVE_INFINITY;
  let max = Number.POSITIVE_INFINITY;
  let exact = true;
  const applyOp = (op: '<' | '<=' | '>' | '>=' | '==', k: number): void => {
    if (op === '>=') min = Math.max(min, k);
    else if (op === '>') min = Math.max(min, k + 1);
    else if (op === '<=') max = Math.min(max, k);
    else if (op === '<') max = Math.min(max, k - 1);
    else {
      min = Math.max(min, k);
      max = Math.min(max, k);
    }
  };
  const flipOp = (op: '<' | '<=' | '>' | '>=' | '=='): '<' | '<=' | '>' | '>=' | '==' =>
    op === '<' ? '>' : op === '<=' ? '>=' : op === '>' ? '<' : op === '>=' ? '<=' : '==';
  const walk = (e: Expr): void => {
    if (e.kind === 'paren') {
      walk(e.inner);
      return;
    }
    if (e.kind === 'binary' && e.op === 'and') {
      walk(e.left);
      walk(e.right);
      return;
    }
    if (e.kind === 'binary' && (e.op === '<' || e.op === '<=' || e.op === '>' || e.op === '>=' || e.op === '==')) {
      if (isSelfRefExpr(e.left)) {
        const k = intLiteralOf(e.right);
        if (k !== null) {
          applyOp(e.op, k);
          return;
        }
      }
      if (isSelfRefExpr(e.right)) {
        const k = intLiteralOf(e.left);
        if (k !== null) {
          applyOp(flipOp(e.op), k);
          return;
        }
      }
    }
    exact = false;
  };
  walk(expr);
  return { min, max, exact };
}

export function extractRefinedIntRange(t: SemType): { readonly min: number; readonly max: number; readonly exact: boolean } | null {
  if (t.kind === 'refined' && t.base === 'int') return { min: t.min, max: t.max, exact: true };
  if (t.kind === 'refined_alias') {
    const baseU = unwrapType(t.base);
    if (baseU.kind === 'int' || (baseU.kind === 'refined' && baseU.base === 'int')) {
      const w = extractIntBoundsFromWhere(t.where);
      const baseR = extractRefinedIntRange(t.base);
      if (baseR === null) return w;
      return { min: Math.max(w.min, baseR.min), max: Math.min(w.max, baseR.max), exact: w.exact && baseR.exact };
    }
  }
  return null;
}

export function isSubtype(sub: SemType, sup: SemType): boolean {
  if (sub.kind === 'error' || sup.kind === 'error') return true;
  if (sub.kind === 'never') return true;
  if (sup.kind === 'never') return false;
  if (typeEquals(sub, sup)) return true;

  // Sound interval inclusion between refined Int types / aliases when sup has exact bounds only
  const subIntRange = extractRefinedIntRange(sub);
  const supIntRange = extractRefinedIntRange(sup);
  if (subIntRange !== null && supIntRange !== null && supIntRange.exact) {
    return subIntRange.min >= supIntRange.min && subIntRange.max <= supIntRange.max;
  }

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
    if (sub.parentEnum.area !== sup.parentEnum.area || sub.parentEnum.name !== sup.parentEnum.name) {
      return false;
    }
    const supSet = new Set(sup.members);
    return sub.members.every(m => supSet.has(m));
  }

  // enum <: full-coverage subset
  if (sub.kind === 'enum' && sup.kind === 'subset') {
    if (sup.parentEnum.area !== sub.area || sup.parentEnum.name !== sub.name) {
      return false;
    }
    const supSet = new Set(sup.members);
    return sub.members.every(m => supSet.has(m));
  }

  // Generator-only `String(sample: [...])` does not narrow the runtime type.
  if (
    sub.kind === 'string' &&
    sup.kind === 'refined' &&
    sup.base === 'string' &&
    sup.min === 0 &&
    sup.max === Number.MAX_SAFE_INTEGER &&
    sup.alphabet === undefined &&
    sup.format === undefined &&
    sup.pattern === undefined
  ) {
    return true;
  }

  // refined bounds
  if (sub.kind === 'refined') {
    if (sub.base === 'int' && sup.kind === 'int') return true;
    if (sub.base === 'string' && sup.kind === 'string') return true;
    if (sup.kind === 'refined' && sub.base === sup.base) {
      const rangeOk = sub.min >= sup.min && sub.max <= sup.max;
      if (!rangeOk) return false;
      if (sub.base === 'int') return true;
      if (sup.format !== undefined && sub.format !== sup.format) return false;
      if (sup.pattern !== undefined && sub.pattern !== sup.pattern) return false;
      return alphabetSubsumes(sub.alphabet ?? 'utf8', sup.alphabet ?? 'utf8');
    }
    return false;
  }

  // inline anonymous record covariance
  if (sub.kind === 'record' && sup.kind === 'record' && sub.name === undefined && sup.name === undefined) {
    if (sub.fields.size !== sup.fields.size) return false;
    for (const [k, sv] of sub.fields) {
      const tv = sup.fields.get(k);
      if (tv === undefined || !isSubtype(sv, tv)) return false;
    }
    return true;
  }

  if (sub.kind === 'decimal' && sup.kind === 'decimal') {
    return sub.precision <= sup.precision && sub.scale === sup.scale;
  }
  if (sub.kind === 'interval' && sup.kind === 'interval') {
    return isSubtype(sub.elem, sup.elem);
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
  if (sub.kind === 'bytes' && sup.kind === 'bytes') {
    if (sup.lenBounds === undefined) return true;
    if (sub.lenBounds === undefined) return false;
    return sub.lenBounds.min >= sup.lenBounds.min && sub.lenBounds.max <= sup.lenBounds.max;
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
  if (sub.kind === 'tuple' && sup.kind === 'tuple') {
    return sub.elems.length === sup.elems.length && sub.elems.every((el, i) => isSubtype(el, sup.elems[i]!));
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

function lubAlphabet(a: StringAlphabet | undefined, b: StringAlphabet | undefined): StringAlphabet | undefined {
  const effA = a ?? 'utf8';
  const effB = b ?? 'utf8';
  if (effA === effB) return effA === 'utf8' ? undefined : effA;
  if (alphabetSubsumes(effA, effB)) return effB === 'utf8' ? undefined : effB;
  if (alphabetSubsumes(effB, effA)) return effA === 'utf8' ? undefined : effA;
  return undefined;
}

type EnumParent = { readonly area: string; readonly name: string; readonly members: readonly string[] | undefined };

function getEnumParent(t: SemType): EnumParent | null {
  if (t.kind === 'enum') {
    return { area: t.area, name: t.name, members: t.members };
  }
  if (t.kind === 'subset') {
    return { area: t.parentEnum.area, name: t.parentEnum.name, members: t.parentMembers };
  }
  return null;
}

export function lub(a: SemType, b: SemType): SemType | null {
  if (a.kind === 'error' || b.kind === 'error') return { kind: 'error' };
  if (a.kind === 'never') return b;
  if (b.kind === 'never') return a;
  if (typeEquals(a, b)) return a;
  if (a.kind === 'refined_alias' || b.kind === 'refined_alias') {
    return lub(unwrapType(a), unwrapType(b));
  }
  if (a.kind === 'decimal' && b.kind === 'decimal' && a.scale === b.scale) {
    return { kind: 'decimal', precision: Math.max(a.precision, b.precision), scale: a.scale };
  }
  if (isSubtype(a, b)) return b;
  if (isSubtype(b, a)) return a;

  const aParent = getEnumParent(a);
  const bParent = getEnumParent(b);
  if (aParent !== null && bParent !== null && aParent.area === bParent.area && aParent.name === bParent.name) {
    if (a.kind === 'enum') return a;
    if (b.kind === 'enum') return b;
    const parentMembers = aParent.members ?? bParent.members;
    const combined = new Set<string>([
      ...(a as Extract<SemType, { kind: 'subset' }>).members,
      ...(b as Extract<SemType, { kind: 'subset' }>).members,
    ]);
    const orderedMembers = parentMembers !== undefined ? parentMembers.filter(m => combined.has(m)) : [...combined];
    if (parentMembers !== undefined && orderedMembers.length === parentMembers.length) {
      return { kind: 'enum', area: aParent.area, name: aParent.name, members: parentMembers };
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
    const format = a.base === 'string' && a.format !== undefined && a.format === b.format ? a.format : undefined;
    const pattern = a.base === 'string' && a.pattern !== undefined && a.pattern === b.pattern ? a.pattern : undefined;
    return {
      kind: 'refined',
      base: a.base,
      min: Math.min(a.min, b.min),
      max: Math.max(a.max, b.max),
      ...(alphabet !== undefined ? { alphabet } : {}),
      ...(format !== undefined ? { format } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
    };
  }

  if (a.kind === 'record' && b.kind === 'record' && a.name === undefined && b.name === undefined && a.fields.size === b.fields.size) {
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

  if (a.kind === 'decimal' && b.kind === 'decimal' && a.scale === b.scale) {
    return { kind: 'decimal', precision: Math.max(a.precision, b.precision), scale: a.scale };
  }
  if (a.kind === 'interval' && b.kind === 'interval') {
    const j = lub(a.elem, b.elem);
    return j === null ? null : { kind: 'interval', elem: j };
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
  if (a.kind === 'bytes' && b.kind === 'bytes') {
    if (a.lenBounds !== undefined && b.lenBounds !== undefined) {
      return {
        kind: 'bytes',
        lenBounds: { min: Math.min(a.lenBounds.min, b.lenBounds.min), max: Math.max(a.lenBounds.max, b.lenBounds.max) },
      };
    }
    return { kind: 'bytes' };
  }
  if (a.kind === 'list' && b.kind === 'list') {
    const j = lub(a.elem, b.elem);
    if (j === null) return null;
    if (a.lenBounds !== undefined && b.lenBounds !== undefined) {
      return {
        kind: 'list',
        elem: j,
        lenBounds: { min: Math.min(a.lenBounds.min, b.lenBounds.min), max: Math.max(a.lenBounds.max, b.lenBounds.max) },
      };
    }
    return { kind: 'list', elem: j };
  }
  if (a.kind === 'map' && b.kind === 'map') {
    const jk = lub(a.key, b.key);
    const jv = lub(a.value, b.value);
    return jk === null || jv === null ? null : { kind: 'map', key: jk, value: jv };
  }
  if (a.kind === 'tuple' && b.kind === 'tuple' && a.elems.length === b.elems.length) {
    const elems: SemType[] = [];
    for (let i = 0; i < a.elems.length; i++) {
      const j = lub(a.elems[i]!, b.elems[i]!);
      if (j === null) return null;
      elems.push(j);
    }
    return { kind: 'tuple', elems };
  }

  return null;
}
