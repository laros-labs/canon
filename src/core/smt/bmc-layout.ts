/**
 * Pure SMT-LIB2 layout, symbol declaration, and value conversion helpers for Z3-BMC.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv } from "../env.ts";
import type { CanonValue } from "../eval/values.ts";
import type { IrArea } from "../ir/types.ts";
import type { ProgramEnv } from "../env.ts";
import { getRecordWhereClauses, unwrapType, type SemType } from "../types.ts";
import type { ReachTraceQuestion } from "../verification/types.ts";
import { smtStringLit as smtStr } from "./sexpr.ts";
export { smtStr };
import type { BmcSymVal, BmcTypeLayout } from "./bmc-types.ts";


export function smtInt(n: bigint | number): string {
  const v = typeof n === 'bigint' ? n : BigInt(n);
  return v < 0n ? `(- ${(-v).toString()})` : v.toString();
}

export function smtAnd(parts: readonly string[]): string {
  const clean = parts.filter(p => p !== 'true');
  if (clean.length === 0) return 'true';
  if (clean.length === 1) return clean[0]!;
  return `(and ${clean.join(' ')})`;
}

export function smtOr(parts: readonly string[]): string {
  const clean = parts.filter(p => p !== 'false');
  if (clean.length === 0) return 'false';
  if (clean.length === 1) return clean[0]!;
  return `(or ${clean.join(' ')})`;
}

export function smtId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, '_');
}

export function pow10(scale: number): bigint {
  let r = 1n;
  for (let i = 0; i < scale; i++) r *= 10n;
  return r;
}

export function alignDecimalExprs(
  aExpr: string,
  aScale: number,
  bExpr: string,
  bScale: number,
): { readonly lhs: string; readonly rhs: string; readonly scale: number } {
  if (aScale === bScale) return { lhs: aExpr, rhs: bExpr, scale: aScale };
  const scale = Math.max(aScale, bScale);
  const lhs = aScale < scale ? `(* ${aExpr} ${smtInt(pow10(scale - aScale))})` : aExpr;
  const rhs = bScale < scale ? `(* ${bExpr} ${smtInt(pow10(scale - bScale))})` : bExpr;
  return { lhs, rhs, scale };
}

export type Res<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

export interface EntityPoolSpec {
  readonly name: string;
  readonly area: string;
  readonly bound: number;
  readonly slotCount: number;
  readonly fields: readonly { readonly name: string; readonly layout: BmcTypeLayout }[];
}

export interface BmcCtx {
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly defaultAtoms: number;
  readonly bounds: Record<string, number>;
  readonly entitySlotCounts: Map<string, number>;
  readonly decls: string[];
  readonly asserts: string[];
  readonly querySymbols: string[];
  readonly entityPools: Map<string, EntityPoolSpec>;
  readonly stateFields: Map<string, { readonly area: string; readonly field: string; readonly layout: BmcTypeLayout }>;
  usesStrings: boolean;
  usesNonlinearInt: boolean;
  tmpSeq: number;
}

export function stateFieldKey(area: string, field: string): string {
  return `${area}::${field}`;
}

export function stateSymStem(area: string, field: string, t: number): string {
  return `s__${smtId(area)}__${smtId(field)}__${t}`;
}

export function resolveBound(name: string, question: ReachTraceQuestion, defaultAtoms: number, declBound?: number): number {
  const explicit = question.bounds?.[name];
  if (explicit !== undefined && explicit > 0) return explicit;
  if (declBound !== undefined && declBound > 0) return declBound;
  if (question.budget?.maxAtoms !== undefined && question.budget.maxAtoms > 0) return question.budget.maxAtoms;
  return defaultAtoms;
}

export function lowerTypeLayout(t: SemType, ctx: BmcCtx, question: ReachTraceQuestion, depth = 0): Res<BmcTypeLayout> {
  if (depth > 8) return { ok: false, reason: 'Recursive or overly nested type in BMC encoding.' };
  if (t.kind === 'refined_alias') {
    return { ok: false, reason: `Refined alias "${t.name}" with where predicate is unsupported in BMC fragment.` };
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'unit':
      return { ok: true, value: { kind: 'unit' } };
    case 'bool':
      return { ok: true, value: { kind: 'bool', semType: t } };
    case 'int':
      return { ok: true, value: { kind: 'int', semType: t } };
    case 'refined':
      if (u.base === 'int') {
        return {
          ok: true,
          value: {
            kind: 'int',
            semType: t,
            ...(Number.isFinite(u.min) ? { min: BigInt(Math.trunc(u.min)) } : {}),
            ...(Number.isFinite(u.max) ? { max: BigInt(Math.trunc(u.max)) } : {}),
          },
        };
      }
      if (u.pattern !== undefined || u.format !== undefined || u.alphabet !== undefined) {
        return { ok: false, reason: 'String refinement (pattern/format/alphabet) is unsupported in BMC fragment.' };
      }
      ctx.usesStrings = true;
      return {
        ok: true,
        value: {
          kind: 'string',
          semType: t,
          ...(Number.isFinite(u.min) ? { minLen: Math.trunc(u.min) } : {}),
          ...(Number.isFinite(u.max) ? { maxLen: Math.trunc(u.max) } : {}),
        },
      };
    case 'decimal':
      return { ok: true, value: { kind: 'decimal', precision: u.precision, scale: u.scale, semType: t } };
    case 'timestamp':
      return { ok: true, value: { kind: 'timestamp', semType: t } };
    case 'duration':
      return { ok: true, value: { kind: 'duration', semType: t } };
    case 'string':
      ctx.usesStrings = true;
      return { ok: true, value: { kind: 'string', semType: t } };
    case 'enum':
      return {
        ok: true,
        value: {
          kind: 'enum',
          area: u.area,
          name: u.name,
          members: u.members,
          ...(u.intValues !== undefined ? { intValues: u.intValues } : {}),
          allowedOrdinals: u.members.map((_, idx) => idx),
          semType: t,
        },
      };
    case 'subset': {
      const parent = u.parentEnum;
      const parentEntry = ctx.program.areas.get(parent.area)?.types.get(parent.name);
      const parentU = parentEntry ? unwrapType(parentEntry.semType) : undefined;
      if (parentU?.kind !== 'enum') {
        return { ok: false, reason: `Cannot resolve parent enum "${parent.area}::${parent.name}" for subset.` };
      }
      const allowed = u.members.map(m => parentU.members.indexOf(m)).filter(i => i >= 0);
      return {
        ok: true,
        value: {
          kind: 'enum',
          area: parent.area,
          name: parent.name,
          members: parentU.members,
          ...(parentU.intValues !== undefined ? { intValues: parentU.intValues } : {}),
          allowedOrdinals: allowed,
          semType: t,
        },
      };
    }
    case 'lattice':
      return {
        ok: true,
        value: {
          kind: 'lattice',
          area: u.area,
          name: u.name,
          members: u.members,
          ...(u.leqMatrix !== undefined ? { leqMatrix: u.leqMatrix } : {}),
          semType: t,
        },
      };
    case 'entity':
      return {
        ok: true,
        value: {
          kind: 'entity',
          area: u.area,
          name: u.name,
          bound: ctx.entitySlotCounts.get(u.name) ?? resolveBound(u.name, question, ctx.defaultAtoms),
          semType: t,
        },
      };
    case 'atom':
      return {
        ok: true,
        value: {
          kind: 'atom',
          area: u.area,
          name: u.name,
          bound: resolveBound(u.name, question, ctx.defaultAtoms),
          semType: t,
        },
      };
    case 'option': {
      const elem = lowerTypeLayout(u.elem, ctx, question, depth + 1);
      return elem.ok ? { ok: true, value: { kind: 'option', elem: elem.value, semType: t } } : elem;
    }
    case 'interval': {
      const elem = lowerTypeLayout(u.elem, ctx, question, depth + 1);
      return elem.ok ? { ok: true, value: { kind: 'interval', elem: elem.value, semType: t } } : elem;
    }
    case 'tuple': {
      const elems: BmcTypeLayout[] = [];
      for (const el of u.elems) {
        const res = lowerTypeLayout(el, ctx, question, depth + 1);
        if (!res.ok) return res;
        elems.push(res.value);
      }
      return { ok: true, value: { kind: 'tuple', elems, semType: t } };
    }
    case 'record': {
      if (u.restField !== undefined) return { ok: false, reason: 'Record with rest field unsupported in BMC.' };
      if ((getRecordWhereClauses(u) ?? []).length > 0) {
        return { ok: false, reason: `Record "${u.name ?? '<anonymous>'}" with where invariant is unsupported in BMC fragment.` };
      }
      const fields: { name: string; layout: BmcTypeLayout }[] = [];
      for (const [fn, ft] of u.fields) {
        const res = lowerTypeLayout(ft, ctx, question, depth + 1);
        if (!res.ok) return res;
        fields.push({ name: fn, layout: res.value });
      }
      return {
        ok: true,
        value: { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields, semType: t },
      };
    }
    case 'set': {
      const eu = unwrapType(u.elem);
      if (eu.kind === 'enum') {
        return {
          ok: true,
          value: {
            kind: 'set_enum',
            area: eu.area,
            name: eu.name,
            members: eu.members,
            ...(eu.intValues !== undefined ? { intValues: eu.intValues } : {}),
            semType: t,
          },
        };
      }
      if (eu.kind === 'subset') {
        const parentEntry = ctx.program.areas.get(eu.parentEnum.area)?.types.get(eu.parentEnum.name);
        const parentU = parentEntry ? unwrapType(parentEntry.semType) : undefined;
        if (parentU?.kind !== 'enum') {
          return { ok: false, reason: `Cannot resolve parent enum "${eu.parentEnum.area}::${eu.parentEnum.name}" for subset set.` };
        }
        const allowedOrdinals = eu.members.map(m => parentU.members.indexOf(m)).filter(i => i >= 0);
        return {
          ok: true,
          value: {
            kind: 'set_enum',
            area: eu.parentEnum.area,
            name: eu.parentEnum.name,
            members: parentU.members,
            ...(parentU.intValues !== undefined ? { intValues: parentU.intValues } : {}),
            allowedOrdinals,
            semType: t,
          },
        };
      }
      return { ok: false, reason: `Dynamic Set<${eu.kind}> unsupported in BMC finite fragment.` };
    }
    default:
      return { ok: false, reason: `Type "${u.kind}" unsupported in BMC fragment.` };
  }
}

export function declareLayout(stem: string, layout: BmcTypeLayout, ctx: BmcCtx, recordQuery: boolean): BmcSymVal {
  const push = (name: string, sort: 'Bool' | 'Int' | 'String'): void => {
    ctx.decls.push(`(declare-const ${name} ${sort})`);
    if (recordQuery) ctx.querySymbols.push(name);
  };
  switch (layout.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      push(stem, 'Bool');
      return { kind: 'scalar', sort: 'Bool', expr: stem, layout };
    case 'int':
    case 'decimal':
    case 'timestamp':
    case 'duration':
    case 'enum':
    case 'lattice':
    case 'entity':
    case 'atom':
      push(stem, 'Int');
      return { kind: 'scalar', sort: 'Int', expr: stem, layout };
    case 'string':
      ctx.usesStrings = true;
      push(stem, 'String');
      return { kind: 'scalar', sort: 'String', expr: stem, layout };
    case 'option': {
      push(`${stem}__some`, 'Bool');
      const elem = declareLayout(`${stem}__val`, layout.elem, ctx, recordQuery);
      return { kind: 'option', isSome: `${stem}__some`, elem, layout };
    }
    case 'interval': {
      const lo = declareLayout(`${stem}__lo`, layout.elem, ctx, recordQuery);
      const hi = declareLayout(`${stem}__hi`, layout.elem, ctx, recordQuery);
      return { kind: 'interval', lo, hi, layout };
    }
    case 'tuple': {
      const elems = layout.elems.map((el, i) => declareLayout(`${stem}__t${i}`, el, ctx, recordQuery));
      return { kind: 'tuple', elems, layout };
    }
    case 'record': {
      const fields = layout.fields.map(f => ({ name: f.name, val: declareLayout(`${stem}__f_${f.name}`, f.layout, ctx, recordQuery) }));
      return { kind: 'record', fields, layout };
    }
    case 'set_enum': {
      const bits = layout.members.map((_, i) => {
        const b = `${stem}__b${i}`;
        push(b, 'Bool');
        return b;
      });
      return { kind: 'set_enum', bits, layout };
    }
  }
}

export function layoutDomainConstraints(sym: BmcSymVal, layout: BmcTypeLayout): string[] {
  const out: string[] = [];
  if (sym.kind === 'scalar' && layout.kind === 'int') {
    if (layout.min !== undefined) out.push(`(>= ${sym.expr} ${smtInt(layout.min)})`);
    if (layout.max !== undefined) out.push(`(<= ${sym.expr} ${smtInt(layout.max)})`);
  } else if (sym.kind === 'scalar' && layout.kind === 'decimal') {
    const limit = pow10(layout.precision) - 1n;
    out.push(`(>= ${sym.expr} ${smtInt(-limit)})`, `(<= ${sym.expr} ${smtInt(limit)})`);
  } else if (sym.kind === 'scalar' && layout.kind === 'string') {
    if (layout.minLen !== undefined) out.push(`(>= (str.len ${sym.expr}) ${smtInt(layout.minLen)})`);
    if (layout.maxLen !== undefined) out.push(`(<= (str.len ${sym.expr}) ${smtInt(layout.maxLen)})`);
  } else if (sym.kind === 'scalar' && layout.kind === 'enum') {
    out.push(smtOr(layout.allowedOrdinals.map(o => `(= ${sym.expr} ${smtInt(o)})`)));
  } else if (sym.kind === 'scalar' && layout.kind === 'lattice') {
    out.push(`(>= ${sym.expr} 0)`, `(< ${sym.expr} ${smtInt(layout.members.length)})`);
  } else if (sym.kind === 'scalar' && (layout.kind === 'entity' || layout.kind === 'atom')) {
    out.push(`(>= ${sym.expr} 1)`, `(<= ${sym.expr} ${smtInt(layout.bound)})`);
  } else if (sym.kind === 'set_enum' && layout.kind === 'set_enum' && layout.allowedOrdinals !== undefined) {
    const allowed = new Set(layout.allowedOrdinals);
    for (let i = 0; i < sym.bits.length; i++) {
      if (!allowed.has(i)) out.push(`(not ${sym.bits[i]!})`);
    }
  } else if (sym.kind === 'option' && layout.kind === 'option') {
    const inner = layoutDomainConstraints(sym.elem, layout.elem);
    if (inner.length > 0) out.push(`(=> ${sym.isSome} ${smtAnd(inner)})`);
  } else if (sym.kind === 'interval' && layout.kind === 'interval') {
    out.push(...layoutDomainConstraints(sym.lo, layout.elem), ...layoutDomainConstraints(sym.hi, layout.elem));
    if (sym.lo.kind === 'scalar' && sym.hi.kind === 'scalar' && sym.lo.sort === 'Int') {
      out.push(`(<= ${sym.lo.expr} ${sym.hi.expr})`);
    }
  } else if (sym.kind === 'tuple' && layout.kind === 'tuple') {
    for (let i = 0; i < sym.elems.length; i++) out.push(...layoutDomainConstraints(sym.elems[i]!, layout.elems[i]!));
  } else if (sym.kind === 'record' && layout.kind === 'record') {
    for (let i = 0; i < sym.fields.length; i++) out.push(...layoutDomainConstraints(sym.fields[i]!.val, layout.fields[i]!.layout));
  }
  return out;
}

/** Lowers `type` and appends guarded domain/refinement constraints for `sym` onto `out`. */
export function appendRefinementConstraints(
  sym: BmcSymVal,
  type: SemType,
  guard: string,
  out: string[],
  ctx: BmcCtx,
  question: ReachTraceQuestion,
): Res<void> {
  const layoutRes = lowerTypeLayout(type, ctx, question);
  if (!layoutRes.ok) return layoutRes;
  for (const c of layoutDomainConstraints(sym, layoutRes.value)) {
    out.push(guard === 'true' ? c : `(=> ${guard} ${c})`);
  }
  return { ok: true, value: undefined };
}

export function symEq(a: BmcSymVal, b: BmcSymVal): string {
  if (a.kind === 'unit' && b.kind === 'unit') return 'true';
  if (a.kind === 'scalar' && b.kind === 'scalar') {
    if (a.layout.kind === 'decimal' && b.layout.kind === 'decimal') {
      const { lhs, rhs } = alignDecimalExprs(a.expr, a.layout.scale, b.expr, b.layout.scale);
      return `(= ${lhs} ${rhs})`;
    }
    return `(= ${a.expr} ${b.expr})`;
  }
  if (a.kind === 'option' && b.kind === 'option') {
    return `(and (= ${a.isSome} ${b.isSome}) (=> ${a.isSome} ${symEq(a.elem, b.elem)}))`;
  }
  if (a.kind === 'interval' && b.kind === 'interval') {
    return `(and ${symEq(a.lo, b.lo)} ${symEq(a.hi, b.hi)})`;
  }
  if (a.kind === 'tuple' && b.kind === 'tuple') {
    return smtAnd(a.elems.map((el, i) => symEq(el, b.elems[i]!)));
  }
  if (a.kind === 'record' && b.kind === 'record') {
    return smtAnd(a.fields.map((f, i) => symEq(f.val, b.fields[i]!.val)));
  }
  if (a.kind === 'set_enum' && b.kind === 'set_enum') {
    return smtAnd(a.bits.map((bit, i) => `(= ${bit} ${b.bits[i]!})`));
  }
  return 'false';
}

export function symIte(cond: string, a: BmcSymVal, b: BmcSymVal): BmcSymVal {
  if (cond === 'true') return a;
  if (cond === 'false') return b;
  if (a.kind === 'unit') return a;
  if (a.kind === 'scalar' && b.kind === 'scalar') {
    if (a.layout.kind === 'decimal' && b.layout.kind === 'decimal' && a.layout.scale !== b.layout.scale) {
      const { lhs, rhs, scale } = alignDecimalExprs(a.expr, a.layout.scale, b.expr, b.layout.scale);
      const precision = Math.max(a.layout.precision, b.layout.precision);
      return {
        kind: 'scalar',
        sort: 'Int',
        expr: `(ite ${cond} ${lhs} ${rhs})`,
        layout: { kind: 'decimal', precision, scale, semType: a.layout.semType },
      };
    }
    return { kind: 'scalar', sort: a.sort, expr: `(ite ${cond} ${a.expr} ${b.expr})`, layout: a.layout };
  }
  if (a.kind === 'option' && b.kind === 'option') {
    return {
      kind: 'option',
      isSome: `(ite ${cond} ${a.isSome} ${b.isSome})`,
      elem: symIte(cond, a.elem, b.elem),
      layout: a.layout,
    };
  }
  if (a.kind === 'interval' && b.kind === 'interval') {
    return { kind: 'interval', lo: symIte(cond, a.lo, b.lo), hi: symIte(cond, a.hi, b.hi), layout: a.layout };
  }
  if (a.kind === 'tuple' && b.kind === 'tuple') {
    return { kind: 'tuple', elems: a.elems.map((el, i) => symIte(cond, el, b.elems[i]!)), layout: a.layout };
  }
  if (a.kind === 'record' && b.kind === 'record') {
    return {
      kind: 'record',
      fields: a.fields.map((f, i) => ({ name: f.name, val: symIte(cond, f.val, b.fields[i]!.val) })),
      layout: a.layout,
    };
  }
  if (a.kind === 'set_enum' && b.kind === 'set_enum') {
    return { kind: 'set_enum', bits: a.bits.map((bit, i) => `(ite ${cond} ${bit} ${b.bits[i]!})`), layout: a.layout };
  }
  return a;
}

export function canonValueToSym(v: CanonValue, layout: BmcTypeLayout): Res<BmcSymVal> {
  switch (layout.kind) {
    case 'unit':
      return { ok: true, value: { kind: 'unit' } };
    case 'bool':
      return v.kind === 'bool'
        ? { ok: true, value: { kind: 'scalar', sort: 'Bool', expr: v.value ? 'true' : 'false', layout } }
        : { ok: false, reason: `Expected bool, got ${v.kind}.` };
    case 'int':
      return v.kind === 'int'
        ? { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(v.value), layout } }
        : { ok: false, reason: `Expected int, got ${v.kind}.` };
    case 'decimal': {
      if (v.kind !== 'decimal') return { ok: false, reason: `Expected decimal, got ${v.kind}.` };
      let scaled: bigint;
      if (v.scale > layout.scale) {
        const factor = pow10(v.scale - layout.scale);
        if (v.mantissa % factor !== 0n) {
          return { ok: false, reason: `Decimal scale ${v.scale} exceeds layout scale ${layout.scale} with non-zero remainder.` };
        }
        scaled = v.mantissa / factor;
      } else {
        scaled = v.scale === layout.scale ? v.mantissa : v.mantissa * pow10(layout.scale - v.scale);
      }
      const limit = pow10(layout.precision) - 1n;
      if (scaled > limit || scaled < -limit) {
        return { ok: false, reason: `Decimal value exceeds precision ${layout.precision} bound.` };
      }
      return { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(scaled), layout } };
    }
    case 'timestamp':
    case 'duration':
      return v.kind === layout.kind
        ? { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(v.ticks), layout } }
        : { ok: false, reason: `Expected ${layout.kind}, got ${v.kind}.` };
    case 'string':
      return v.kind === 'string'
        ? { ok: true, value: { kind: 'scalar', sort: 'String', expr: smtStr(v.value), layout } }
        : { ok: false, reason: `Expected string, got ${v.kind}.` };
    case 'enum':
    case 'lattice':
      return v.kind === layout.kind
        ? { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(v.ordinal), layout } }
        : { ok: false, reason: `Expected ${layout.kind}, got ${v.kind}.` };
    case 'entity':
    case 'atom':
      return v.kind === 'handle'
        ? { ok: true, value: { kind: 'scalar', sort: 'Int', expr: smtInt(v.id), layout } }
        : { ok: false, reason: `Expected handle, got ${v.kind}.` };
    case 'option':
      if (v.kind !== 'option') return { ok: false, reason: `Expected option, got ${v.kind}.` };
      if (v.value === null) {
        return { ok: true, value: { kind: 'option', isSome: 'false', elem: defaultSymForLayout(layout.elem), layout } };
      }
      {
        const inner = canonValueToSym(v.value, layout.elem);
        return inner.ok ? { ok: true, value: { kind: 'option', isSome: 'true', elem: inner.value, layout } } : inner;
      }
    case 'interval': {
      if (v.kind !== 'interval') return { ok: false, reason: `Expected interval, got ${v.kind}.` };
      const lo = canonValueToSym(v.start, layout.elem);
      if (!lo.ok) return lo;
      const hi = canonValueToSym(v.end, layout.elem);
      if (!hi.ok) return hi;
      return { ok: true, value: { kind: 'interval', lo: lo.value, hi: hi.value, layout } };
    }
    case 'tuple': {
      if (v.kind !== 'tuple' || v.elements.length !== layout.elems.length) {
        return { ok: false, reason: `Tuple mismatch.` };
      }
      const elems: BmcSymVal[] = [];
      for (let i = 0; i < layout.elems.length; i++) {
        const res = canonValueToSym(v.elements[i]!, layout.elems[i]!);
        if (!res.ok) return res;
        elems.push(res.value);
      }
      return { ok: true, value: { kind: 'tuple', elems, layout } };
    }
    case 'record': {
      if (v.kind !== 'record') return { ok: false, reason: `Expected record, got ${v.kind}.` };
      const fields: { name: string; val: BmcSymVal }[] = [];
      for (const f of layout.fields) {
        const found = v.fields.find(vf => vf.name === f.name);
        if (!found) return { ok: false, reason: `Missing record field "${f.name}".` };
        const res = canonValueToSym(found.value, f.layout);
        if (!res.ok) return res;
        fields.push({ name: f.name, val: res.value });
      }
      return { ok: true, value: { kind: 'record', fields, layout } };
    }
    case 'set_enum': {
      if (v.kind !== 'set') return { ok: false, reason: `Expected set, got ${v.kind}.` };
      const present = new Set(v.elements.filter(e => e.kind === 'enum').map(e => e.member));
      return { ok: true, value: { kind: 'set_enum', bits: layout.members.map(m => (present.has(m) ? 'true' : 'false')), layout } };
    }
  }
}

export function defaultSymForLayout(layout: BmcTypeLayout): BmcSymVal {
  switch (layout.kind) {
    case 'unit': return { kind: 'unit' };
    case 'bool': return { kind: 'scalar', sort: 'Bool', expr: 'false', layout };
    case 'string': return { kind: 'scalar', sort: 'String', expr: '""', layout };
    case 'option': return { kind: 'option', isSome: 'false', elem: defaultSymForLayout(layout.elem), layout };
    case 'interval': return { kind: 'interval', lo: defaultSymForLayout(layout.elem), hi: defaultSymForLayout(layout.elem), layout };
    case 'tuple': return { kind: 'tuple', elems: layout.elems.map(defaultSymForLayout), layout };
    case 'record': return { kind: 'record', fields: layout.fields.map(f => ({ name: f.name, val: defaultSymForLayout(f.layout) })), layout };
    case 'set_enum': return { kind: 'set_enum', bits: layout.members.map(() => 'false'), layout };
    default: return { kind: 'scalar', sort: 'Int', expr: '0', layout };
  }
}

export interface EntityStepFrame {
  readonly live: BmcSymVal[];
  nextId: string;
  readonly fields: Map<string, BmcSymVal[]>;
}

export interface StepEnv {
  readonly t: number;
  readonly stateVars: ReadonlyMap<string, BmcSymVal>;
  readonly entities: ReadonlyMap<string, EntityStepFrame>;
  readonly locals: ReadonlyMap<string, BmcSymVal>;
}

