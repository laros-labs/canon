/**
 * Pure Core IR pattern (`IrPat`) -> SMT-LIB2 boolean match predicate & binder map lowering.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { IrPat } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import { smtAnd, smtEq, smtNot, smtOr } from './sexpr.ts';
import type { SmtLowerContext, SmtTerm } from './lower-type.ts';
import type { SmtLowerResult } from './types.ts';

export interface LoweredPatMatch {
  readonly cond: string;
  readonly bindings: ReadonlyMap<string, SmtTerm>;
}

/** Lowers a parallel list of patterns against a list of SMT terms, combining conditions and bindings. */
export function lowerIrPatListToSmt(
  pats: readonly IrPat[],
  terms: readonly SmtTerm[],
  ctx: SmtLowerContext,
): SmtLowerResult<LoweredPatMatch> {
  const conds: string[] = [];
  const bindings = new Map<string, SmtTerm>();
  for (let i = 0; i < pats.length; i++) {
    const sub = lowerIrPatToSmt(pats[i]!, terms[i]!, ctx);
    if (!sub.supported) return sub;
    conds.push(sub.value.cond);
    for (const [k, v] of sub.value.bindings) bindings.set(k, v);
  }
  return { supported: true, value: { cond: smtAnd(conds), bindings } };
}

/** Lowers an `IrPat` matched against `scrutinee` into an SMT-LIB2 boolean predicate + bindings. */
export function lowerIrPatToSmt(
  pat: IrPat,
  scrutinee: SmtTerm,
  ctx: SmtLowerContext,
): SmtLowerResult<LoweredPatMatch> {
  switch (pat.kind) {
    case 'paren':
      return lowerIrPatToSmt(pat.inner, scrutinee, ctx);
    case 'wildcard':
      return { supported: true, value: { cond: 'true', bindings: new Map() } };
    case 'bool':
      if (scrutinee.kind !== 'bool') return { supported: false, reason: 'Bool pattern matched against non-Bool SMT term.' };
      return {
        supported: true,
        value: { cond: pat.value ? scrutinee.expr : smtNot(scrutinee.expr), bindings: new Map() },
      };
    case 'none':
      if (scrutinee.kind !== 'option') return { supported: false, reason: 'none pattern matched against non-Option SMT term.' };
      return { supported: true, value: { cond: smtNot(scrutinee.isSome), bindings: new Map() } };
    case 'some': {
      if (scrutinee.kind !== 'option') return { supported: false, reason: 'some pattern matched against non-Option SMT term.' };
      const inner = lowerIrPatToSmt(pat.inner, scrutinee.value, ctx);
      if (!inner.supported) return inner;
      return {
        supported: true,
        value: { cond: smtAnd([scrutinee.isSome, inner.value.cond]), bindings: inner.value.bindings },
      };
    }
    case 'in_subset': {
      if (scrutinee.kind !== 'enum') return { supported: false, reason: 'Subset pattern requires enum SMT term.' };
      const subU = unwrapType(pat.subset);
      if (subU.kind !== 'subset' && subU.kind !== 'enum') {
        return { supported: false, reason: 'Subset pattern target is not a subset or enum.' };
      }
      const ordinals = subU.members.map(m => scrutinee.members.indexOf(m)).filter(o => o >= 0);
      return {
        supported: true,
        value: { cond: smtOr(ordinals.map(o => smtEq(scrutinee.expr, String(o)))), bindings: new Map() },
      };
    }
    case 'binder': {
      const bindings = new Map<string, SmtTerm>([[pat.name, scrutinee]]);
      if (pat.subset === undefined) {
        return { supported: true, value: { cond: 'true', bindings } };
      }
      if (scrutinee.kind !== 'enum') return { supported: false, reason: 'Subset binder requires enum SMT term.' };
      const subU = unwrapType(pat.subset);
      if (subU.kind !== 'subset' && subU.kind !== 'enum') {
        return { supported: false, reason: 'Subset binder target is not a subset or enum.' };
      }
      const ordinals = subU.members.map(m => scrutinee.members.indexOf(m)).filter(o => o >= 0);
      return {
        supported: true,
        value: { cond: smtOr(ordinals.map(o => smtEq(scrutinee.expr, String(o)))), bindings },
      };
    }
    case 'variant': {
      if (pat.targetKind === 'enum' && scrutinee.kind === 'enum') {
        const ord = pat.ordinal ?? scrutinee.members.indexOf(pat.variantName);
        if (ord < 0) return { supported: false, reason: `Unknown enum variant "${pat.variantName}".` };
        return { supported: true, value: { cond: smtEq(scrutinee.expr, String(ord)), bindings: new Map() } };
      }
      return { supported: false, reason: `Union variant pattern "${pat.variantName}" is outside the supported SMT fragment.` };
    }
    case 'set': {
      if (scrutinee.kind !== 'finite_set') return { supported: false, reason: 'Set pattern requires finite-enum Set SMT term.' };
      const domainMembers = new Set(scrutinee.bits.map(b => b.member));
      for (const item of pat.items) {
        if (!domainMembers.has(item)) {
          return { supported: true, value: { cond: 'false', bindings: new Map() } };
        }
      }
      const expected = new Set(pat.items);
      const parts = scrutinee.bits.map(b => (expected.has(b.member) ? b.bit : smtNot(b.bit)));
      return { supported: true, value: { cond: smtAnd(parts), bindings: new Map() } };
    }
    case 'tuple': {
      if (scrutinee.kind !== 'tuple' || scrutinee.elements.length !== pat.elements.length) {
        return { supported: false, reason: 'Tuple pattern arity mismatch against SMT term.' };
      }
      return lowerIrPatListToSmt(pat.elements, scrutinee.elements, ctx);
    }
    case 'record': {
      if (scrutinee.kind !== 'record') return { supported: false, reason: 'Record pattern matched against non-record SMT term.' };
      const conds: string[] = [];
      const bindings = new Map<string, SmtTerm>();
      for (const fp of pat.fieldPats) {
        const fieldTerm = scrutinee.fields.get(fp.name);
        if (fieldTerm === undefined) return { supported: false, reason: `Unknown record pattern field "${fp.name}".` };
        const sub = lowerIrPatToSmt(fp.pattern, fieldTerm, ctx);
        if (!sub.supported) return sub;
        conds.push(sub.value.cond);
        for (const [k, v] of sub.value.bindings) bindings.set(k, v);
      }
      return { supported: true, value: { cond: smtAnd(conds), bindings } };
    }
    case 'any_of': {
      const conds: string[] = [];
      for (const item of pat.items) {
        const sub = lowerIrPatToSmt(item, scrutinee, ctx);
        if (!sub.supported) return sub;
        if (sub.value.bindings.size > 0) {
          return { supported: false, reason: 'Binders inside any_of pattern are outside the supported SMT fragment.' };
        }
        conds.push(sub.value.cond);
      }
      return { supported: true, value: { cond: smtOr(conds), bindings: new Map() } };
    }
    case 'ok':
    case 'err':
      return { supported: false, reason: `Result pattern "${pat.kind}" is outside the supported SMT fragment.` };
  }
}
