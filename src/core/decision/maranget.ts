import type { Pattern, TypeRef } from '../ast.ts';
import { resolveConstructor, resolveNamedTypeRef, type AreaEnv, type ProgramEnv } from '../env.ts';
import { enumerateFiniteValues, makeCanonSet, matchPattern, type CanonValue } from '../evaluator.ts';
import { compareCodePoints } from '../tokens.ts';
import {
  formatSemType,
  getRecordWhereClauses,
  GRID_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY,
  unwrapType,
  type SemType,
} from '../types.ts';

export type MType =
  | { readonly kind: 'bool' }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly isLattice: boolean;
      readonly members: readonly string[];
      readonly ordinals: ReadonlyMap<string, number>;
    }
  | { readonly kind: 'option'; readonly elem: MType }
  | { readonly kind: 'result'; readonly ok: MType; readonly err: MType }
  | { readonly kind: 'record'; readonly typeName?: string; readonly fieldNames: readonly string[]; readonly fields: readonly MType[] }
  | {
      readonly kind: 'union';
      readonly typeName: string;
      readonly variants: readonly { readonly name: string; readonly ordinal: number; readonly args: readonly MType[] }[];
      readonly byName: ReadonlyMap<string, { readonly name: string; readonly ordinal: number; readonly args: readonly MType[] }>;
    }
  | { readonly kind: 'set_bits'; readonly elemValues: readonly CanonValue[]; readonly labels: readonly string[] }
  | { readonly kind: 'tuple'; readonly elems: readonly MType[] }
  | { readonly kind: 'discrete'; readonly values: readonly CanonValue[]; readonly isOpaqueLeaf?: true };

export type MPat =
  | { readonly kind: 'wild' }
  | { readonly kind: 'ctor'; readonly tag: string; readonly args: readonly MPat[] }
  | { readonly kind: 'or'; readonly items: readonly MPat[] };

export interface MCtorSpec {
  readonly tag: string;
  readonly argTypes: readonly MType[];
}

function opaqueLeaf(t: SemType): MType {
  return { kind: 'discrete', isOpaqueLeaf: true, values: [{ kind: 'opaque', typeLabel: formatSemType(t) }] };
}

export function isOpaqueLeaf(mt: MType): boolean {
  return mt.kind === 'discrete' && (mt.isOpaqueLeaf === true || (mt.values.length === 1 && mt.values[0]!.kind === 'opaque'));
}

function isUnconditionalCatchAll(pat: Pattern): boolean {
  switch (pat.kind) {
    case 'wildcard':
      return true;
    case 'binder':
      return pat.subset === undefined;
    case 'paren':
      return isUnconditionalCatchAll(pat.inner);
    case 'any_of':
      return pat.items.some(isUnconditionalCatchAll);
    default:
      return false;
  }
}

export function compileMType(
  t: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  options: { readonly allowOpaqueLeaf: boolean; readonly maxSetElem?: number },
  visited: Set<string> = new Set(),
): MType | null {
  const maxSetElem = options.maxSetElem ?? GRID_SET_ELEM_MAX_CARDINALITY;
  switch (t.kind) {
    case 'error':
    case 'never':
      return null;
    case 'unit':
      return { kind: 'discrete', values: [{ kind: 'unit' }] };
    case 'bool':
      return { kind: 'bool' };
    case 'enum':
    case 'lattice': {
      const ordinals = new Map<string, number>();
      t.members.forEach((m, i) => ordinals.set(m, i));
      return { kind: 'enum', area: t.area, name: t.name, isLattice: t.kind === 'lattice', members: t.members, ordinals };
    }
    case 'subset': {
      let parentMembers = t.parentMembers;
      if (parentMembers === undefined) {
        const entry = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
        if (entry?.semType.kind === 'enum') parentMembers = entry.semType.members;
      }
      if (parentMembers === undefined) return null;
      const ordinals = new Map<string, number>();
      parentMembers.forEach((m, i) => ordinals.set(m, i));
      return { kind: 'enum', area: t.parentEnum.area, name: t.parentEnum.name, isLattice: false, members: t.members, ordinals };
    }
    case 'option': {
      const elem = compileMType(t.elem, area, program, options, visited);
      return elem === null ? null : { kind: 'option', elem };
    }
    case 'result': {
      const ok = compileMType(t.ok, area, program, options, visited);
      const err = compileMType(t.err, area, program, options, visited);
      return ok === null || err === null ? null : { kind: 'result', ok, err };
    }
    case 'set': {
      const elems = enumerateFiniteValues(t.elem, area, program, { allowOpaqueLeaf: false, maxSize: maxSetElem, maxSetElem });
      if (elems === null || elems.length > maxSetElem) return options.allowOpaqueLeaf ? opaqueLeaf(t) : null;
      const labels = elems.map(el => (el.kind === 'enum' || el.kind === 'lattice' ? el.member : ''));
      return { kind: 'set_bits', elemValues: elems, labels };
    }
    case 'record': {
      if (t.isRec && !options.allowOpaqueLeaf) return null;
      const whereClauses = getRecordWhereClauses(t);
      if (t.where !== undefined || (whereClauses !== undefined && whereClauses.length > 0)) {
        const vals = enumerateFiniteValues(t, area, program, {
          allowOpaqueLeaf: options.allowOpaqueLeaf,
          maxSize: GRID_MAX_CARDINALITY,
          maxSetElem,
        });
        if (vals !== null) return { kind: 'discrete', values: vals };
        return options.allowOpaqueLeaf ? opaqueLeaf(t) : null;
      }
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return options.allowOpaqueLeaf ? opaqueLeaf(t) : null;
        visited.add(key);
      }
      const fieldNames: string[] = [];
      const fields: MType[] = [];
      for (const [fn, ft] of t.fields) {
        const compiled = compileMType(ft, area, program, options, visited);
        if (compiled === null) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
        fieldNames.push(fn);
        fields.push(compiled);
      }
      if (key !== undefined) visited.delete(key);
      return { kind: 'record', ...(t.name !== undefined ? { typeName: t.name } : {}), fieldNames, fields };
    }
    case 'tuple': {
      const elems: MType[] = [];
      for (const el of t.elems) {
        const compiled = compileMType(el, area, program, options, visited);
        if (compiled === null) return null;
        elems.push(compiled);
      }
      return { kind: 'tuple', elems };
    }
    case 'union': {
      if (t.isRec && !options.allowOpaqueLeaf) return null;
      const key = `union:${t.area}::${t.name}`;
      if (visited.has(key)) return options.allowOpaqueLeaf ? opaqueLeaf(t) : null;
      visited.add(key);
      const variants: { readonly name: string; readonly ordinal: number; readonly args: readonly MType[] }[] = [];
      const byName = new Map<string, { readonly name: string; readonly ordinal: number; readonly args: readonly MType[] }>();
      let ordinal = 0;
      for (const [vName, argTs] of t.variants) {
        const args: MType[] = [];
        for (const at of argTs) {
          const compiled = compileMType(at, area, program, options, visited);
          if (compiled === null) {
            visited.delete(key);
            return null;
          }
          args.push(compiled);
        }
        const entry = { name: vName, ordinal, args };
        variants.push(entry);
        byName.set(vName, entry);
        ordinal += 1;
      }
      visited.delete(key);
      return { kind: 'union', typeName: t.name, variants, byName };
    }
    case 'refined_alias': {
      const vals = enumerateFiniteValues(t, area, program, {
        allowOpaqueLeaf: options.allowOpaqueLeaf,
        maxSize: GRID_MAX_CARDINALITY,
        maxSetElem,
      });
      return vals === null ? (options.allowOpaqueLeaf ? opaqueLeaf(t) : null) : { kind: 'discrete', values: vals };
    }
    default:
      return options.allowOpaqueLeaf ? opaqueLeaf(t) : null;
  }
}

export function mTypeCtors(mt: MType): readonly MCtorSpec[] {
  switch (mt.kind) {
    case 'bool':
      return [
        { tag: 'false', argTypes: [] },
        { tag: 'true', argTypes: [] },
      ];
    case 'enum':
      return mt.members.map(m => ({ tag: m, argTypes: [] }));
    case 'option':
      return [
        { tag: 'none', argTypes: [] },
        { tag: 'some', argTypes: [mt.elem] },
      ];
    case 'result':
      return [
        { tag: 'err', argTypes: [mt.err] },
        { tag: 'ok', argTypes: [mt.ok] },
      ];
    case 'record':
      return [{ tag: 'record', argTypes: mt.fields }];
    case 'union':
      return mt.variants.map(v => ({ tag: v.name, argTypes: v.args }));
    case 'set_bits':
      return [{ tag: 'set', argTypes: mt.elemValues.map((): MType => ({ kind: 'bool' })) }];
    case 'tuple':
      return [{ tag: 'tuple', argTypes: mt.elems }];
    case 'discrete':
      return mt.values.map((_, i) => ({ tag: String(i), argTypes: [] }));
  }
}

export function buildMWitness(mt: MType, tag: string, args: readonly CanonValue[]): CanonValue {
  switch (mt.kind) {
    case 'bool':
      return { kind: 'bool', value: tag === 'true' };
    case 'enum':
      return { kind: mt.isLattice ? 'lattice' : 'enum', area: mt.area, name: mt.name, member: tag, ordinal: mt.ordinals.get(tag) ?? 0 };
    case 'option':
      return tag === 'none' ? { kind: 'option', value: null } : { kind: 'option', value: args[0]! };
    case 'result':
      return tag === 'ok' ? { kind: 'result', ok: true, value: args[0]! } : { kind: 'result', ok: false, value: args[0]! };
    case 'record':
      return {
        kind: 'record',
        ...(mt.typeName !== undefined ? { typeName: mt.typeName } : {}),
        fields: mt.fieldNames.map((name, idx) => ({ name, value: args[idx]! })),
      };
    case 'union': {
      const v = mt.byName.get(tag)!;
      return { kind: 'union', typeName: mt.typeName, variant: v.name, ordinal: v.ordinal, args };
    }
    case 'set_bits': {
      const chosen: CanonValue[] = [];
      for (let i = 0; i < mt.elemValues.length; i++) {
        const bit = args[i];
        if (bit?.kind === 'bool' && bit.value) chosen.push(mt.elemValues[i]!);
      }
      return makeCanonSet(chosen);
    }
    case 'tuple':
      return { kind: 'tuple', elements: args };
    case 'discrete':
      return mt.values[Number(tag)]!;
  }
}

export function defaultMWitness(mt: MType): CanonValue {
  const ctors = mTypeCtors(mt);
  if (ctors.length === 0) return { kind: 'unit' };
  const first = ctors[0]!;
  return buildMWitness(mt, first.tag, first.argTypes.map(defaultMWitness));
}

function subsetMembersForRef(ref: TypeRef, area: AreaEnv, program: ProgramEnv): readonly string[] | null {
  const u = unwrapType(resolveNamedTypeRef(area, program, ref, []));
  if (u.kind === 'enum' || u.kind === 'subset') return u.members;
  return null;
}

export function compileMPat(
  pat: Pattern,
  mt: MType,
  semType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  onOpaqueDestructure?: () => void,
): MPat {
  if (isOpaqueLeaf(mt)) {
    if (isUnconditionalCatchAll(pat)) return { kind: 'wild' };
    onOpaqueDestructure?.();
    return { kind: 'or', items: [] };
  }
  if (mt.kind === 'discrete') {
    const matchedIndices: MPat[] = [];
    for (let i = 0; i < mt.values.length; i++) {
      if (matchPattern(pat, mt.values[i]!, area, program) !== null) {
        matchedIndices.push({ kind: 'ctor', tag: String(i), args: [] });
      }
    }
    if (matchedIndices.length === mt.values.length && mt.values.length > 0) return { kind: 'wild' };
    return matchedIndices.length === 1 ? matchedIndices[0]! : { kind: 'or', items: matchedIndices };
  }
  if (pat.kind === 'any_of') {
    return { kind: 'or', items: pat.items.map(item => compileMPat(item, mt, semType, area, program, onOpaqueDestructure)) };
  }
  switch (pat.kind) {
    case 'wildcard':
      return { kind: 'wild' };
    case 'paren':
      return compileMPat(pat.inner, mt, semType, area, program, onOpaqueDestructure);
    case 'binder': {
      if (pat.subset === undefined) return { kind: 'wild' };
      const members = subsetMembersForRef(pat.subset, area, program);
      if (members === null || mt.kind !== 'enum') return { kind: 'wild' };
      const allowed = new Set(mt.members);
      const filtered = members.filter(m => allowed.has(m));
      return { kind: 'or', items: filtered.map(m => ({ kind: 'ctor', tag: m, args: [] })) };
    }
    case 'in_subset': {
      const members = subsetMembersForRef(pat.subset, area, program);
      if (members === null || mt.kind !== 'enum') return { kind: 'or', items: [] };
      const allowed = new Set(mt.members);
      const filtered = members.filter(m => allowed.has(m));
      return { kind: 'or', items: filtered.map(m => ({ kind: 'ctor', tag: m, args: [] })) };
    }
    case 'bool':
      return { kind: 'ctor', tag: pat.value ? 'true' : 'false', args: [] };
    case 'none':
      return { kind: 'ctor', tag: 'none', args: [] };
    case 'some': {
      if (mt.kind !== 'option') return { kind: 'or', items: [] };
      const u = unwrapType(semType);
      const elemSem = u.kind === 'option' ? u.elem : semType;
      return { kind: 'ctor', tag: 'some', args: [compileMPat(pat.inner, mt.elem, elemSem, area, program, onOpaqueDestructure)] };
    }
    case 'ok': {
      if (mt.kind !== 'result') return { kind: 'or', items: [] };
      const u = unwrapType(semType);
      const okSem = u.kind === 'result' ? u.ok : semType;
      return { kind: 'ctor', tag: 'ok', args: [compileMPat(pat.inner, mt.ok, okSem, area, program, onOpaqueDestructure)] };
    }
    case 'err': {
      if (mt.kind !== 'result') return { kind: 'or', items: [] };
      const u = unwrapType(semType);
      const errSem = u.kind === 'result' ? u.err : semType;
      return { kind: 'ctor', tag: 'err', args: [compileMPat(pat.inner, mt.err, errSem, area, program, onOpaqueDestructure)] };
    }
    case 'set': {
      if (mt.kind !== 'set_bits') return { kind: 'or', items: [] };
      const wanted = new Set(pat.items.map(i => i.name));
      const matchedCount = mt.labels.filter(lbl => wanted.has(lbl)).length;
      if (matchedCount !== new Set(pat.items.map(i => i.name)).size) return { kind: 'or', items: [] };
      const args: MPat[] = mt.labels.map(lbl => ({ kind: 'ctor', tag: wanted.has(lbl) ? 'true' : 'false', args: [] }));
      return { kind: 'ctor', tag: 'set', args };
    }
    case 'tuple': {
      if (mt.kind !== 'tuple' || pat.elements.length !== mt.elems.length) return { kind: 'or', items: [] };
      const u = unwrapType(semType);
      const elemSems = u.kind === 'tuple' ? u.elems : [];
      const args = pat.elements.map((el, idx) =>
        compileMPat(el, mt.elems[idx]!, elemSems[idx] ?? semType, area, program, onOpaqueDestructure),
      );
      return { kind: 'ctor', tag: 'tuple', args };
    }
    case 'record': {
      if (mt.kind !== 'record') return { kind: 'or', items: [] };
      const u = unwrapType(semType);
      const patMap = new Map(pat.fields.map(fp => [fp.name.name, fp.pattern] as const));
      const args = mt.fieldNames.map((fn, idx) => {
        const subPat = patMap.get(fn);
        if (subPat === undefined) return { kind: 'wild' } as const;
        const fSem = u.kind === 'record' ? (u.fields.get(fn) ?? semType) : semType;
        return compileMPat(subPat, mt.fields[idx]!, fSem, area, program, onOpaqueDestructure);
      });
      return { kind: 'ctor', tag: 'record', args };
    }
    case 'variant': {
      const segs = pat.name.segments;
      const target = segs[segs.length - 1]!.name;
      if (mt.kind === 'enum') {
        const ctor = resolveConstructor(area, program, pat.name, unwrapType(semType));
        const memberName = ctor.entry?.kind === 'enum_member' || ctor.entry?.kind === 'lattice_rung' ? ctor.entry.name : target;
        if (pat.args.length > 0 || pat.namedFields !== undefined || !mt.members.includes(memberName)) return { kind: 'or', items: [] };
        return { kind: 'ctor', tag: memberName, args: [] };
      }
      if (mt.kind === 'union') {
        const vSpec = mt.byName.get(target);
        if (vSpec === undefined) return { kind: 'or', items: [] };
        const u = unwrapType(semType);
        if (pat.namedFields !== undefined) {
          const namedSchema = u.kind === 'union' ? u.namedVariants?.get(target) : undefined;
          if (namedSchema === undefined || namedSchema.length !== vSpec.args.length) return { kind: 'or', items: [] };
          const patMap = new Map(pat.namedFields.map(fp => [fp.name.name, fp.pattern] as const));
          const args = namedSchema.map((nf, idx) => {
            const subPat = patMap.get(nf.name);
            if (subPat === undefined) return { kind: 'wild' } as const;
            return compileMPat(subPat, vSpec.args[idx]!, nf.type, area, program, onOpaqueDestructure);
          });
          return { kind: 'ctor', tag: vSpec.name, args };
        }
        if (vSpec.args.length !== pat.args.length) return { kind: 'or', items: [] };
        const semArgs = u.kind === 'union' ? (u.variants.get(target) ?? []) : [];
        const args = pat.args.map((a, idx) => compileMPat(a, vSpec.args[idx]!, semArgs[idx] ?? semType, area, program, onOpaqueDestructure));
        return { kind: 'ctor', tag: vSpec.name, args };
      }
      return { kind: 'or', items: [] };
    }
  }
}

export function normalizeMTypeSortKey(vals: readonly CanonValue[]): string {
  return vals
    .map(v => JSON.stringify(v))
    .sort(compareCodePoints)
    .join('|');
}
