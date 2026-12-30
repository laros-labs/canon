/**
 * Structural equality, conditional `(ite ...)`, and ordering helpers over flattened {@link SmtTerm} values.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { pow10 } from '../eval/decimal.ts';
import { unwrapType } from '../types.ts';
import type { FiniteSetBit, SmtTerm } from './lower-type.ts';
import { smtAnd, smtEq, smtIntLit, smtIte, smtOr } from './sexpr.ts';
import type { SmtLowerResult } from './types.ts';

export interface AlignedSetBit {
  readonly member: string;
  readonly ordinal: number;
  readonly value: FiniteSetBit['value'];
  readonly leftBit: string;
  readonly rightBit: string;
}

/**
 * Aligns two finite-set bit vectors by member `ordinal`, returning `null` if their
 * element domains belong to different types/enums. Missing ordinals on either side default to `'false'`.
 */
export function alignFiniteSetBits(
  aBits: readonly FiniteSetBit[],
  bBits: readonly FiniteSetBit[],
): readonly AlignedSetBit[] | null {
  const aSample = aBits[0]?.value;
  const bSample = bBits[0]?.value;
  if (aSample !== undefined && bSample !== undefined) {
    if (aSample.kind !== bSample.kind) return null;
    if (aSample.kind === 'enum' && bSample.kind === 'enum' && (aSample.area !== bSample.area || aSample.name !== bSample.name)) {
      return null;
    }
  }
  const byOrd = new Map<number, { member: string; value: FiniteSetBit['value']; leftBit: string; rightBit: string }>();
  for (const b of aBits) {
    byOrd.set(b.ordinal, { member: b.member, value: b.value, leftBit: b.bit, rightBit: 'false' });
  }
  for (const b of bBits) {
    const existing = byOrd.get(b.ordinal);
    if (existing !== undefined) {
      if (existing.member !== b.member) return null;
      existing.rightBit = b.bit;
    } else {
      byOrd.set(b.ordinal, { member: b.member, value: b.value, leftBit: 'false', rightBit: b.bit });
    }
  }
  return [...byOrd.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([ordinal, entry]) => ({ ordinal, ...entry }));
}

/** Maps an enum ordinal SMT expression to its explicit integer value when `intValues` is present. */
export function encodeEnumIntValueExpr(
  expr: string,
  members: readonly string[],
  intValues: ReadonlyMap<string, number> | undefined,
): string {
  if (intValues === undefined || intValues.size === 0 || members.length === 0) return expr;
  let acc = smtIntLit(BigInt(intValues.get(members[members.length - 1]!) ?? members.length - 1));
  for (let i = members.length - 2; i >= 0; i--) {
    const iv = intValues.get(members[i]!) ?? i;
    acc = smtIte(smtEq(expr, smtIntLit(BigInt(i))), smtIntLit(BigInt(iv)), acc);
  }
  return acc;
}

/** Encodes a partial-order lattice comparison (`<`, `<=`, `>`, `>=`) via `leqMatrix` disjunctions. */
export function encodeLatticeCompare(
  op: '<' | '<=' | '>' | '>=',
  aExpr: string,
  bExpr: string,
  leqMatrix: readonly (readonly boolean[])[],
): string {
  const n = leqMatrix.length;
  const disjuncts: string[] = [];
  for (let i = 0; i < n; i++) {
    const row = leqMatrix[i];
    if (row === undefined) continue;
    for (let j = 0; j < n; j++) {
      const holds =
        op === '<='
          ? row[j] === true
          : op === '<'
            ? i !== j && row[j] === true
            : op === '>='
              ? leqMatrix[j]?.[i] === true
              : i !== j && leqMatrix[j]?.[i] === true;
      if (holds) {
        disjuncts.push(smtAnd([smtEq(aExpr, smtIntLit(BigInt(i))), smtEq(bExpr, smtIntLit(BigInt(j)))]));
      }
    }
  }
  return smtOr(disjuncts);
}

function zipSmtList<T>(
  as: readonly SmtTerm[],
  bs: readonly SmtTerm[],
  combine: (a: SmtTerm, b: SmtTerm) => SmtLowerResult<T>,
): SmtLowerResult<T[]> {
  const out: T[] = [];
  for (let i = 0; i < as.length; i++) {
    const sub = combine(as[i]!, bs[i]!);
    if (!sub.supported) return sub;
    out.push(sub.value);
  }
  return { supported: true, value: out };
}

function zipSmtFields<T>(
  af: ReadonlyMap<string, SmtTerm>,
  bf: ReadonlyMap<string, SmtTerm>,
  combine: (a: SmtTerm, b: SmtTerm) => SmtLowerResult<T>,
): SmtLowerResult<Map<string, T>> {
  const out = new Map<string, T>();
  for (const [k, av] of af) {
    const bv = bf.get(k);
    if (bv === undefined) return { supported: false, reason: `Mismatched record field "${k}" in SMT.` };
    const sub = combine(av, bv);
    if (!sub.supported) return sub;
    out.set(k, sub.value);
  }
  return { supported: true, value: out };
}

/** Structural SMT-LIB2 equality between two identically-typed {@link SmtTerm} values. */
export function smtTermEquals(a: SmtTerm, b: SmtTerm): SmtLowerResult<string> {
  if (a.kind !== b.kind) return { supported: false, reason: `Cannot compare SMT terms of kinds "${a.kind}" and "${b.kind}".` };
  switch (a.kind) {
    case 'unit':
      return { supported: true, value: 'true' };
    case 'bool':
    case 'int':
    case 'string':
    case 'enum':
      return { supported: true, value: smtEq(a.expr, (b as typeof a).expr) };
    case 'decimal': {
      const bd = b as typeof a;
      if (a.scale === bd.scale) return { supported: true, value: smtEq(a.expr, bd.expr) };
      const maxS = Math.max(a.scale, bd.scale);
      const lhs = a.scale < maxS ? `(* ${a.expr} ${smtIntLit(pow10(maxS - a.scale))})` : a.expr;
      const rhs = bd.scale < maxS ? `(* ${bd.expr} ${smtIntLit(pow10(maxS - bd.scale))})` : bd.expr;
      return { supported: true, value: smtEq(lhs, rhs) };
    }
    case 'interval': {
      const bi = b as typeof a;
      const zipped = zipSmtList([a.start, a.end], [bi.start, bi.end], smtTermEquals);
      return zipped.supported ? { supported: true, value: smtAnd(zipped.value) } : zipped;
    }
    case 'option': {
      const bo = b as typeof a;
      const inner = smtTermEquals(a.value, bo.value);
      return inner.supported ? { supported: true, value: smtAnd([smtEq(a.isSome, bo.isSome), `(=> ${a.isSome} ${inner.value})`]) } : inner;
    }
    case 'tuple': {
      const bt = b as typeof a;
      if (a.elements.length !== bt.elements.length) return { supported: false, reason: 'Tuple arity mismatch in SMT equality.' };
      const zipped = zipSmtList(a.elements, bt.elements, smtTermEquals);
      return zipped.supported ? { supported: true, value: smtAnd(zipped.value) } : zipped;
    }
    case 'record': {
      const br = b as typeof a;
      if (a.fields.size !== br.fields.size) return { supported: false, reason: 'Record field count mismatch in SMT equality.' };
      const zipped = zipSmtFields(a.fields, br.fields, smtTermEquals);
      return zipped.supported ? { supported: true, value: smtAnd([...zipped.value.values()]) } : zipped;
    }
    case 'finite_set': {
      const bs = b as typeof a;
      const aligned = alignFiniteSetBits(a.bits, bs.bits);
      if (aligned === null) return { supported: false, reason: 'Finite set domain mismatch in SMT equality.' };
      return { supported: true, value: smtAnd(aligned.map(ab => smtEq(ab.leftBit, ab.rightBit))) };
    }
  }
}

/** Structural SMT-LIB2 `(ite cond thenTerm elseTerm)` across flattened {@link SmtTerm} values. */
export function smtTermIte(cond: string, t: SmtTerm, f: SmtTerm): SmtLowerResult<SmtTerm> {
  if (t.kind !== f.kind) return { supported: false, reason: `Unsupported SMT ite across "${t.kind}" and "${f.kind}".` };
  const step = (tv: SmtTerm, fv: SmtTerm): SmtLowerResult<SmtTerm> => smtTermIte(cond, tv, fv);
  switch (t.kind) {
    case 'unit':
      return { supported: true, value: t };
    case 'bool':
    case 'int':
    case 'string':
    case 'enum':
      return { supported: true, value: { ...t, expr: smtIte(cond, t.expr, (f as typeof t).expr) } };
    case 'decimal': {
      const fd = f as typeof t;
      if (t.scale !== fd.scale) return { supported: false, reason: 'Mismatched decimal scales in SMT ite.' };
      return { supported: true, value: { ...t, expr: smtIte(cond, t.expr, fd.expr) } };
    }
    case 'interval': {
      const fi = f as typeof t;
      const z = zipSmtList([t.start, t.end], [fi.start, fi.end], step);
      return z.supported ? { supported: true, value: { kind: 'interval', start: z.value[0]!, end: z.value[1]!, type: t.type } } : z;
    }
    case 'option': {
      const fo = f as typeof t;
      const val = step(t.value, fo.value);
      return val.supported
        ? { supported: true, value: { kind: 'option', isSome: smtIte(cond, t.isSome, fo.isSome), value: val.value, type: t.type } }
        : val;
    }
    case 'tuple': {
      const ft = f as typeof t;
      if (t.elements.length !== ft.elements.length) return { supported: false, reason: 'Tuple arity mismatch in SMT ite.' };
      const z = zipSmtList(t.elements, ft.elements, step);
      return z.supported ? { supported: true, value: { kind: 'tuple', elements: z.value, type: t.type } } : z;
    }
    case 'record': {
      const fr = f as typeof t;
      if (t.fields.size !== fr.fields.size) return { supported: false, reason: 'Record field count mismatch in SMT ite.' };
      const z = zipSmtFields(t.fields, fr.fields, step);
      return z.supported ? { supported: true, value: { kind: 'record', fields: z.value, type: t.type } } : z;
    }
    case 'finite_set': {
      const fs = f as typeof t;
      const aligned = alignFiniteSetBits(t.bits, fs.bits);
      if (aligned === null) return { supported: false, reason: 'Finite set mismatch in SMT ite.' };
      return {
        supported: true,
        value: {
          ...t,
          bits: aligned.map(ab => ({
            member: ab.member,
            ordinal: ab.ordinal,
            value: ab.value,
            bit: smtIte(cond, ab.leftBit, ab.rightBit),
          })),
        },
      };
    }
  }
}

/** Ordering expression `(< a b)`, `(<= a b)`, `(> a b)`, or `(>= a b)` for scalar ordered SMT terms. */
export function smtTermCompare(op: '<' | '<=' | '>' | '>=', a: SmtTerm, b: SmtTerm): SmtLowerResult<string> {
  if (a.kind === 'int' && b.kind === 'int') return { supported: true, value: `(${op} ${a.expr} ${b.expr})` };
  if (a.kind === 'enum' && b.kind === 'enum') {
    if (a.isLattice === true || b.isLattice === true) {
      const u = unwrapType(a.type);
      const matrix = a.leqMatrix ?? b.leqMatrix ?? (u.kind === 'lattice' ? u.leqMatrix : undefined);
      if (matrix === undefined) {
        return { supported: false, reason: `Lattice "${a.name}" lacks leqMatrix for SMT ordering.` };
      }
      return { supported: true, value: encodeLatticeCompare(op, a.expr, b.expr, matrix) };
    }
    const lhs = encodeEnumIntValueExpr(a.expr, a.members, a.intValues);
    const rhs = encodeEnumIntValueExpr(b.expr, b.members, b.intValues);
    return { supported: true, value: `(${op} ${lhs} ${rhs})` };
  }
  if (a.kind === 'decimal' && b.kind === 'decimal') {
    const maxS = Math.max(a.scale, b.scale);
    const lhs = a.scale < maxS ? `(* ${a.expr} ${smtIntLit(pow10(maxS - a.scale))})` : a.expr;
    const rhs = b.scale < maxS ? `(* ${b.expr} ${smtIntLit(pow10(maxS - b.scale))})` : b.expr;
    return { supported: true, value: `(${op} ${lhs} ${rhs})` };
  }
  return { supported: false, reason: `Unsupported SMT ordering "${op}" on "${a.kind}" and "${b.kind}".` };
}
