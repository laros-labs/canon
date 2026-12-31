/**
 * Pure Core IR `SemType` -> flattened SMT-LIB2 variable declarations, domain/refinement
 * assertions, and SMT model -> `CanonValue` decoder.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { pow10 } from '../eval/decimal.ts';
import { makeCanonSet, type CanonValue } from '../eval/values.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrExpr } from '../ir/types.ts';
import { getRecordWhereClauses, unwrapType, type SemType } from '../types.ts';
import {
  evalSExprBigInt,
  evalSExprBool,
  evalSExprString,
  lookupSmtModelValue,
  smtEq,
  smtIdent,
  smtIntLit,
  smtOr,
  type SExpr,
} from './sexpr.ts';
import { smtTermCompare } from './term-ops.ts';
export { smtTermCompare, smtTermEquals, smtTermIte } from './term-ops.ts';
import {
  isSmtTypeFragmentSupported,
  selectSmtLogicName,
  type SmtLowerResult,
  type SmtTypeFragment,
} from './types.ts';

export interface FiniteSetBit {
  readonly member: string;
  readonly ordinal: number;
  readonly bit: string;
  readonly value: CanonValue;
}

export type SmtTerm =
  | { readonly kind: 'unit'; readonly type: SemType }
  | { readonly kind: 'bool'; readonly expr: string; readonly type: SemType }
  | { readonly kind: 'int'; readonly expr: string; readonly type: SemType }
  | { readonly kind: 'string'; readonly expr: string; readonly type: SemType }
  | {
      readonly kind: 'enum';
      readonly expr: string;
      readonly type: SemType;
      readonly members: readonly string[];
      readonly area: string;
      readonly name: string;
      readonly isLattice?: boolean;
      readonly leqMatrix?: readonly (readonly boolean[])[];
      readonly intValues?: ReadonlyMap<string, number>;
    }
  | { readonly kind: 'decimal'; readonly expr: string; readonly precision: number; readonly scale: number; readonly type: SemType }
  | { readonly kind: 'interval'; readonly start: SmtTerm; readonly end: SmtTerm; readonly type: SemType }
  | { readonly kind: 'option'; readonly isSome: string; readonly value: SmtTerm; readonly type: SemType }
  | { readonly kind: 'record'; readonly fields: ReadonlyMap<string, SmtTerm>; readonly type: SemType }
  | { readonly kind: 'tuple'; readonly elements: readonly SmtTerm[]; readonly type: SemType }
  | { readonly kind: 'finite_set'; readonly bits: readonly FiniteSetBit[]; readonly elemType: SemType; readonly type: SemType };

export type WhereLowerHook = (
  expr: IrExpr,
  selfTerm: SmtTerm,
  ownerArea: AreaEnv,
  ctx: SmtLowerContext,
) => SmtLowerResult<SmtTerm>;

export interface SmtLowerContext {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly maxInlineDepth: number;
  readonly declarations: string[];
  readonly assertions: string[];
  readonly queryVars: string[];
  usesStrings: boolean;
  usesNonlinearInt: boolean;
  usesDatatypes: boolean;
  nextId: number;
  recTruncatedDepth?: number;
  readonly recTruncatedRuleNames: Set<string>;
  recUnrollSteps: number;
  lowerWhere?: WhereLowerHook;
}

export function createSmtLowerContext(
  area: AreaEnv,
  program: ProgramEnv,
  maxInlineDepth = 8,
  lowerWhere?: WhereLowerHook,
): SmtLowerContext {
  return {
    area,
    program,
    maxInlineDepth,
    declarations: [],
    assertions: [],
    queryVars: [],
    usesStrings: false,
    usesNonlinearInt: false,
    usesDatatypes: false,
    nextId: 0,
    recTruncatedRuleNames: new Set(),
    recUnrollSteps: 0,
    ...(lowerWhere !== undefined ? { lowerWhere } : {}),
  };
}

export function freshSmtVar(ctx: SmtLowerContext, prefix: string, sort: 'Bool' | 'Int' | 'String'): string {
  ctx.nextId += 1;
  const sym = smtIdent(`${prefix}_${ctx.nextId}`);
  ctx.declarations.push(`(declare-const ${sym} ${sort})`);
  ctx.queryVars.push(sym);
  if (sort === 'String') ctx.usesStrings = true;
  return sym;
}

/** Classifies a `SemType` into its spec-defined {@link SmtTypeFragment}. */
export function classifySemTypeFragment(
  t: SemType,
  program: ProgramEnv,
  visited: ReadonlySet<string> = new Set(),
): SmtTypeFragment {
  const u = unwrapType(t);
  switch (u.kind) {
    case 'bool':
      return 'frag_bool';
    case 'int':
      return 'frag_int';
    case 'string':
      return 'frag_string';
    case 'enum':
    case 'lattice':
    case 'subset':
      return 'frag_enum';
    case 'decimal':
      return 'frag_decimal';
    case 'interval':
      return isSmtTypeFragmentSupported(classifySemTypeFragment(u.elem, program, visited)) ? 'frag_interval' : 'frag_unsupported_type';
    case 'option':
      return isSmtTypeFragmentSupported(classifySemTypeFragment(u.elem, program, visited)) ? 'frag_option' : 'frag_unsupported_type';
    case 'record': {
      if (u.restField !== undefined) return 'frag_unsupported_type';
      const recKey = u.name !== undefined ? `rec:${u.name}` : undefined;
      if (recKey !== undefined && visited.has(recKey)) return 'frag_unsupported_type';
      const nextVisited = recKey !== undefined ? new Set([...visited, recKey]) : visited;
      for (const [, ft] of u.fields) {
        if (!isSmtTypeFragmentSupported(classifySemTypeFragment(ft, program, nextVisited))) {
          return 'frag_unsupported_type';
        }
      }
      return 'frag_record_tuple';
    }
    case 'tuple': {
      for (const el of u.elems) {
        if (!isSmtTypeFragmentSupported(classifySemTypeFragment(el, program, visited))) {
          return 'frag_unsupported_type';
        }
      }
      return 'frag_record_tuple';
    }
    case 'set': {
      const eu = unwrapType(u.elem);
      if (eu.kind === 'bool' || eu.kind === 'enum' || eu.kind === 'subset') return 'frag_finite_set';
      return 'frag_unsupported_type';
    }
    case 'refined':
      if (u.base === 'int') return 'frag_int';
      if (u.base === 'string') {
        if (u.pattern !== undefined || u.format !== undefined || u.alphabet !== undefined) return 'frag_unsupported_type';
        return 'frag_string';
      }
      return 'frag_unsupported_type';
    default:
      return 'frag_unsupported_type';
  }
}

export function resolveFiniteSetDomain(
  elemType: SemType,
  program: ProgramEnv,
): readonly { readonly member: string; readonly ordinal: number; readonly value: CanonValue }[] | null {
  const eu = unwrapType(elemType);
  if (eu.kind === 'bool') {
    return [
      { member: 'false', ordinal: 0, value: { kind: 'bool', value: false } },
      { member: 'true', ordinal: 1, value: { kind: 'bool', value: true } },
    ];
  }
  if (eu.kind === 'enum') {
    return eu.members.map((member, ordinal) => {
      const intValue = eu.intValues?.get(member);
      return {
        member,
        ordinal,
        value: { kind: 'enum', area: eu.area, name: eu.name, member, ordinal, ...(intValue !== undefined ? { intValue } : {}) },
      };
    });
  }
  if (eu.kind === 'subset') {
    const parent = program.areas.get(eu.parentEnum.area)?.types.get(eu.parentEnum.name)?.semType;
    const parentMembers = eu.parentMembers ?? (parent?.kind === 'enum' ? parent.members : eu.members);
    const parentIntValues = eu.intValues ?? (parent?.kind === 'enum' ? parent.intValues : undefined);
    return eu.members.map(member => {
      const ordinal = parentMembers.indexOf(member);
      const intValue = parentIntValues?.get(member);
      return {
        member,
        ordinal: ordinal >= 0 ? ordinal : 0,
        value: {
          kind: 'enum',
          area: eu.parentEnum.area,
          name: eu.parentEnum.name,
          member,
          ordinal: ordinal >= 0 ? ordinal : 0,
          ...(intValue !== undefined ? { intValue } : {}),
        },
      };
    });
  }
  return null;
}

function attachWhereAssertion(
  rawWhere: import('../ast.ts').Expr,
  ownerAreaName: string,
  selfTerm: SmtTerm,
  ctx: SmtLowerContext,
): SmtLowerResult<void> {
  if (ctx.lowerWhere === undefined) {
    return { supported: false, reason: 'Cannot lower refinement "where" predicate without expression hook.' };
  }
  const ownerArea = ctx.program.areas.get(ownerAreaName) ?? ctx.area;
  const irWhere = lowerExpr(rawWhere, { area: ownerArea, program: ctx.program, vars: new Map(), selfType: selfTerm.type }, { kind: 'bool' });
  const lowered = ctx.lowerWhere(irWhere, selfTerm, ownerArea, ctx);
  if (!lowered.supported) return lowered;
  if (lowered.value.kind !== 'bool') {
    return { supported: false, reason: 'Refinement "where" predicate did not lower to Bool.' };
  }
  ctx.assertions.push(`(assert ${lowered.value.expr})`);
  return { supported: true, value: undefined };
}

/** Declares fresh SMT-LIB2 variable(s) for `type`, emitting all domain/refinement constraints. */
export function declareSmtVar(
  name: string,
  type: SemType,
  ctx: SmtLowerContext,
  depth = 0,
): SmtLowerResult<SmtTerm> {
  if (depth > 12) return { supported: false, reason: `Type nesting depth exceeded while declaring "${name}".` };
  if (type.kind === 'refined_alias') {
    const inner = declareSmtVar(name, type.base, ctx, depth + 1);
    if (!inner.supported) return inner;
    const w = attachWhereAssertion(type.where, type.area, inner.value, ctx);
    if (!w.supported) return w;
    return inner;
  }

  const frag = classifySemTypeFragment(type, ctx.program);
  if (!isSmtTypeFragmentSupported(frag)) {
    return { supported: false, reason: `Type kind "${unwrapType(type).kind}" is outside the supported SMT fragment.` };
  }

  const u = unwrapType(type);
  switch (u.kind) {
    case 'bool': {
      const sym = freshSmtVar(ctx, name, 'Bool');
      return { supported: true, value: { kind: 'bool', expr: sym, type } };
    }
    case 'int': {
      const sym = freshSmtVar(ctx, name, 'Int');
      return { supported: true, value: { kind: 'int', expr: sym, type } };
    }
    case 'string': {
      const sym = freshSmtVar(ctx, name, 'String');
      return { supported: true, value: { kind: 'string', expr: sym, type } };
    }
    case 'refined': {
      if (u.base === 'int') {
        const sym = freshSmtVar(ctx, name, 'Int');
        if (u.min !== undefined) ctx.assertions.push(`(assert (>= ${sym} ${smtIntLit(BigInt(u.min))}))`);
        if (u.max !== undefined) ctx.assertions.push(`(assert (<= ${sym} ${smtIntLit(BigInt(u.max))}))`);
        return { supported: true, value: { kind: 'int', expr: sym, type } };
      }
      const sym = freshSmtVar(ctx, name, 'String');
      if (u.min !== undefined) ctx.assertions.push(`(assert (>= (str.len ${sym}) ${smtIntLit(BigInt(u.min))}))`);
      if (u.max !== undefined) ctx.assertions.push(`(assert (<= (str.len ${sym}) ${smtIntLit(BigInt(u.max))}))`);
      return { supported: true, value: { kind: 'string', expr: sym, type } };
    }
    case 'enum':
    case 'lattice': {
      if (u.members.length === 0) return { supported: false, reason: `Empty enum/lattice "${u.name}".` };
      const sym = freshSmtVar(ctx, name, 'Int');
      ctx.assertions.push(`(assert (and (>= ${sym} 0) (<= ${sym} ${u.members.length - 1})))`);
      return {
        supported: true,
        value: {
          kind: 'enum',
          expr: sym,
          type,
          members: u.members,
          area: u.area,
          name: u.name,
          ...(u.kind === 'lattice' ? { isLattice: true } : {}),
          ...(u.kind === 'lattice' && u.leqMatrix !== undefined ? { leqMatrix: u.leqMatrix } : {}),
          ...(u.kind === 'enum' && u.intValues !== undefined ? { intValues: u.intValues } : {}),
        },
      };
    }
    case 'subset': {
      const parent = ctx.program.areas.get(u.parentEnum.area)?.types.get(u.parentEnum.name)?.semType;
      const allMembers = u.parentMembers ?? (parent?.kind === 'enum' ? parent.members : u.members);
      const ordinals = u.members.map(m => allMembers.indexOf(m)).filter(o => o >= 0);
      if (ordinals.length === 0) return { supported: false, reason: `Empty subset "${u.name}".` };
      const sym = freshSmtVar(ctx, name, 'Int');
      ctx.assertions.push(`(assert ${smtOr(ordinals.map(o => smtEq(sym, String(o))))})`);
      return {
        supported: true,
        value: {
          kind: 'enum',
          expr: sym,
          type,
          members: allMembers,
          area: u.parentEnum.area,
          name: u.parentEnum.name,
          ...(u.intValues !== undefined ? { intValues: u.intValues } : parent?.kind === 'enum' && parent.intValues !== undefined ? { intValues: parent.intValues } : {}),
        },
      };
    }
    case 'decimal': {
      const sym = freshSmtVar(ctx, name, 'Int');
      const limit = pow10(u.precision) - 1n;
      ctx.assertions.push(`(assert (and (>= ${sym} ${smtIntLit(-limit)}) (<= ${sym} ${smtIntLit(limit)})))`);
      return { supported: true, value: { kind: 'decimal', expr: sym, precision: u.precision, scale: u.scale, type } };
    }
    case 'interval': {
      const start = declareSmtVar(`${name}_start`, u.elem, ctx, depth + 1);
      if (!start.supported) return start;
      const end = declareSmtVar(`${name}_end`, u.elem, ctx, depth + 1);
      if (!end.supported) return end;
      const le = smtTermCompare('<=', start.value, end.value);
      if (!le.supported) return le;
      ctx.assertions.push(`(assert ${le.value})`);
      return { supported: true, value: { kind: 'interval', start: start.value, end: end.value, type } };
    }
    case 'option': {
      const isSome = freshSmtVar(ctx, `${name}_some`, 'Bool');
      const beforeAsserts = ctx.assertions.length;
      const val = declareSmtVar(`${name}_val`, u.elem, ctx, depth + 1);
      if (!val.supported) return val;
      const added = ctx.assertions.splice(beforeAsserts);
      for (const rawAssert of added) {
        const inner =
          rawAssert.startsWith('(assert ') && rawAssert.endsWith(')') ? rawAssert.slice(8, -1) : rawAssert;
        ctx.assertions.push(`(assert (=> ${isSome} ${inner}))`);
      }
      return { supported: true, value: { kind: 'option', isSome, value: val.value, type } };
    }
    case 'tuple': {
      const elements: SmtTerm[] = [];
      for (let i = 0; i < u.elems.length; i++) {
        const sub = declareSmtVar(`${name}_${i}`, u.elems[i]!, ctx, depth + 1);
        if (!sub.supported) return sub;
        elements.push(sub.value);
      }
      return { supported: true, value: { kind: 'tuple', elements, type } };
    }
    case 'record': {
      const fields = new Map<string, SmtTerm>();
      for (const [k, ft] of u.fields) {
        const sub = declareSmtVar(`${name}_${k}`, ft, ctx, depth + 1);
        if (!sub.supported) return sub;
        fields.set(k, sub.value);
      }
      const recTerm: SmtTerm = { kind: 'record', fields, type };
      for (const wc of getRecordWhereClauses(u) ?? []) {
        const w = attachWhereAssertion(wc.expr, wc.ownerArea, recTerm, ctx);
        if (!w.supported) return w;
      }
      return { supported: true, value: recTerm };
    }
    case 'set': {
      const dom = resolveFiniteSetDomain(u.elem, ctx.program);
      if (dom === null) return { supported: false, reason: 'Set element type is not a finite bool/enum domain.' };
      const bits: FiniteSetBit[] = dom.map(d => ({
        member: d.member,
        ordinal: d.ordinal,
        bit: freshSmtVar(ctx, `${name}_has_${d.member}`, 'Bool'),
        value: d.value,
      }));
      return { supported: true, value: { kind: 'finite_set', bits, elemType: u.elem, type } };
    }
    default:
      return { supported: false, reason: `Unsupported SMT type "${u.kind}".` };
  }
}

/** Builds a complete SMT-LIB2 script from `ctx` with `(set-logic ...)`, `(check-sat)`, and `(get-value ...)`. */
export function buildSmtScript(ctx: SmtLowerContext, extraAssertions: readonly string[] = []): string {
  const { logic } = selectSmtLogicName({
    usesStrings: ctx.usesStrings,
    usesNonlinearInt: ctx.usesNonlinearInt,
    usesDatatypes: ctx.usesDatatypes,
  });
  const lines: string[] = [
    '(set-option :produce-models true)',
    `(set-logic ${logic})`,
    ...ctx.declarations,
    ...ctx.assertions,
    ...extraAssertions.map(a => `(assert ${a})`),
    '(check-sat)',
  ];
  if (ctx.queryVars.length > 0) {
    lines.push(`(get-value (${ctx.queryVars.join(' ')}))`);
  }
  return `${lines.join('\n')}\n`;
}

/** Decodes a parsed Z3 model back into a concrete typed `CanonValue`. */
export function decodeSmtTerm(term: SmtTerm, model: ReadonlyMap<string, SExpr>): CanonValue | null {
  switch (term.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool': {
      const b = evalSExprBool(lookupSmtModelValue(model, term.expr));
      return b === null ? null : { kind: 'bool', value: b };
    }
    case 'int': {
      const n = evalSExprBigInt(lookupSmtModelValue(model, term.expr));
      return n === null ? null : { kind: 'int', value: n };
    }
    case 'string': {
      const s = evalSExprString(lookupSmtModelValue(model, term.expr));
      return s === null ? null : { kind: 'string', value: s };
    }
    case 'enum': {
      const n = evalSExprBigInt(lookupSmtModelValue(model, term.expr));
      if (n === null) return null;
      const ord = Number(n);
      const member = term.members[ord];
      if (member === undefined) return null;
      if (term.isLattice === true) {
        return { kind: 'lattice', area: term.area, name: term.name, member, ordinal: ord };
      }
      const intValue = term.intValues?.get(member);
      return { kind: 'enum', area: term.area, name: term.name, member, ordinal: ord, ...(intValue !== undefined ? { intValue } : {}) };
    }
    case 'decimal': {
      const m = evalSExprBigInt(lookupSmtModelValue(model, term.expr));
      return m === null ? null : { kind: 'decimal', mantissa: m === 0n ? 0n : m, scale: term.scale };
    }
    case 'interval': {
      const start = decodeSmtTerm(term.start, model);
      const end = decodeSmtTerm(term.end, model);
      if (start === null || end === null) return null;
      return { kind: 'interval', start, end };
    }
    case 'option': {
      const isSome = evalSExprBool(lookupSmtModelValue(model, term.isSome));
      if (isSome === null) return null;
      if (!isSome) return { kind: 'option', value: null };
      const inner = decodeSmtTerm(term.value, model);
      return inner === null ? null : { kind: 'option', value: inner };
    }
    case 'tuple': {
      const elements: CanonValue[] = [];
      for (const el of term.elements) {
        const v = decodeSmtTerm(el, model);
        if (v === null) return null;
        elements.push(v);
      }
      return { kind: 'tuple', elements };
    }
    case 'record': {
      const u = unwrapType(term.type);
      const fields: { readonly name: string; readonly value: CanonValue }[] = [];
      for (const [name, ft] of term.fields) {
        const v = decodeSmtTerm(ft, model);
        if (v === null) return null;
        fields.push({ name, value: v });
      }
      return {
        kind: 'record',
        ...(u.kind === 'record' && u.name !== undefined ? { typeName: u.name } : {}),
        fields,
      };
    }
    case 'finite_set': {
      const elems: CanonValue[] = [];
      for (const bit of term.bits) {
        const has = evalSExprBool(lookupSmtModelValue(model, bit.bit));
        if (has === null) return null;
        if (has) elems.push(bit.value);
      }
      return makeCanonSet(elems);
    }
  }
}
