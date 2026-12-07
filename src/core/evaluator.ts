import type { Expr, Outcome, Pattern, QualifiedName, TypeRef } from './ast.ts';
import {
  lookupCallable,
  lookupType,
  resolveConstructor,
  resolveNamedTypeRef,
  type AreaEnv,
  type ProgramEnv,
} from './env.ts';
import { compareCodePoints } from './tokens.ts';
import {
  formatSemType,
  GRID_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY,
  unwrapType,
  type SemType,
} from './types.ts';

export type CanonValue =
  | { readonly kind: 'unit' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'int'; readonly value: bigint }
  | { readonly kind: 'string'; readonly value: string }
  | {
      readonly kind: 'enum';
      readonly area: string;
      readonly name: string;
      readonly member: string;
      readonly ordinal: number;
    }
  | {
      readonly kind: 'lattice';
      readonly area: string;
      readonly name: string;
      readonly member: string;
      readonly ordinal: number;
    }
  | { readonly kind: 'option'; readonly value: CanonValue | null }
  | { readonly kind: 'result'; readonly ok: boolean; readonly value: CanonValue }
  | { readonly kind: 'set'; readonly elements: readonly CanonValue[] }
  | { readonly kind: 'list'; readonly elements: readonly CanonValue[] }
  | {
      readonly kind: 'map';
      readonly entries: readonly { readonly key: CanonValue; readonly value: CanonValue }[];
    }
  | {
      readonly kind: 'record';
      readonly typeName?: string;
      readonly fields: readonly { readonly name: string; readonly value: CanonValue }[];
    }
  | {
      readonly kind: 'union';
      readonly typeName: string;
      readonly variant: string;
      readonly ordinal: number;
      readonly args: readonly CanonValue[];
    }
  | { readonly kind: 'handle'; readonly entityKind: string; readonly id: number }
  | { readonly kind: 'opaque'; readonly typeLabel: string };

export type StateReaderHooks = {
  readonly readStateField: (fieldName: string) => CanonValue;
  readonly readEntityField: (
    handle: { readonly entityKind: string; readonly id: number },
    fieldName: string,
  ) => CanonValue;
  readonly instancesOf: (typeName: string) => readonly CanonValue[];
  readonly isLive: (handle: { readonly entityKind: string; readonly id: number }) => boolean;
};

export class EvalAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalAbortError';
  }
}

const KIND_ORDER: Record<CanonValue['kind'], number> = {
  unit: 0,
  bool: 1,
  int: 2,
  string: 3,
  lattice: 4,
  enum: 5,
  handle: 6,
  option: 7,
  result: 8,
  list: 9,
  set: 10,
  map: 11,
  record: 12,
  union: 13,
  opaque: 14,
};

/**
 * Total order `<_canon` per DESIGN.md §4.4 (Unicode scalar code-point order
 * for strings, `none < some`, `err < ok`, declaration order for enums/lattices/unions).
 */
export function compareCanonValues(a: CanonValue, b: CanonValue): number {
  if (a === b) return 0;
  if (a.kind !== b.kind) {
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
  }
  switch (a.kind) {
    case 'unit':
      return 0;
    case 'bool': {
      const ob = b as typeof a;
      return (a.value ? 1 : 0) - (ob.value ? 1 : 0);
    }
    case 'int': {
      const ob = b as typeof a;
      return a.value < ob.value ? -1 : a.value > ob.value ? 1 : 0;
    }
    case 'string':
      return compareCodePoints(a.value, (b as typeof a).value);
    case 'lattice':
    case 'enum': {
      const ob = b as typeof a;
      const areaCmp = compareCodePoints(a.area, ob.area);
      if (areaCmp !== 0) return areaCmp;
      const nameCmp = compareCodePoints(a.name, ob.name);
      if (nameCmp !== 0) return nameCmp;
      return a.ordinal - ob.ordinal;
    }
    case 'option': {
      const ob = b as typeof a;
      if (a.value === null && ob.value === null) return 0;
      if (a.value === null) return -1;
      if (ob.value === null) return 1;
      return compareCanonValues(a.value, ob.value);
    }
    case 'result': {
      const ob = b as typeof a;
      if (a.ok !== ob.ok) return (a.ok ? 1 : 0) - (ob.ok ? 1 : 0);
      return compareCanonValues(a.value, ob.value);
    }
    case 'list':
    case 'set': {
      const ob = b as typeof a;
      const len = Math.min(a.elements.length, ob.elements.length);
      for (let i = 0; i < len; i++) {
        const cmp = compareCanonValues(a.elements[i]!, ob.elements[i]!);
        if (cmp !== 0) return cmp;
      }
      return a.elements.length - ob.elements.length;
    }
    case 'map': {
      const ob = b as typeof a;
      const len = Math.min(a.entries.length, ob.entries.length);
      for (let i = 0; i < len; i++) {
        const kCmp = compareCanonValues(a.entries[i]!.key, ob.entries[i]!.key);
        if (kCmp !== 0) return kCmp;
        const vCmp = compareCanonValues(a.entries[i]!.value, ob.entries[i]!.value);
        if (vCmp !== 0) return vCmp;
      }
      return a.entries.length - ob.entries.length;
    }
    case 'record': {
      const ob = b as typeof a;
      const len = Math.min(a.fields.length, ob.fields.length);
      for (let i = 0; i < len; i++) {
        const cmp = compareCanonValues(a.fields[i]!.value, ob.fields[i]!.value);
        if (cmp !== 0) return cmp;
      }
      return a.fields.length - ob.fields.length;
    }
    case 'union': {
      const ob = b as typeof a;
      if (a.ordinal !== ob.ordinal) return a.ordinal - ob.ordinal;
      const len = Math.min(a.args.length, ob.args.length);
      for (let i = 0; i < len; i++) {
        const cmp = compareCanonValues(a.args[i]!, ob.args[i]!);
        if (cmp !== 0) return cmp;
      }
      return a.args.length - ob.args.length;
    }
    case 'handle': {
      const ob = b as typeof a;
      const kindCmp = compareCodePoints(a.entityKind, ob.entityKind);
      if (kindCmp !== 0) return kindCmp;
      return a.id - ob.id;
    }
    case 'opaque':
      return compareCodePoints(a.typeLabel, (b as typeof a).typeLabel);
  }
}

export function canonValueEquals(a: CanonValue, b: CanonValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'record') {
    const ob = b as typeof a;
    if (a.fields.length !== ob.fields.length) return false;
    for (let i = 0; i < a.fields.length; i++) {
      if (a.fields[i]!.name !== ob.fields[i]!.name) return false;
      if (!canonValueEquals(a.fields[i]!.value, ob.fields[i]!.value)) return false;
    }
    return true;
  }
  if (a.kind === 'union') {
    const ob = b as typeof a;
    if (a.variant !== ob.variant || a.args.length !== ob.args.length) return false;
    return a.args.every((v, i) => canonValueEquals(v, ob.args[i]!));
  }
  return compareCanonValues(a, b) === 0;
}

export function makeCanonSet(elements: readonly CanonValue[]): CanonValue {
  const sorted = [...elements].sort(compareCanonValues);
  const deduped: CanonValue[] = [];
  for (const el of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev === undefined || !canonValueEquals(prev, el)) {
      deduped.push(el);
    }
  }
  return { kind: 'set', elements: deduped };
}

export function makeCanonMap(
  entries: readonly { readonly key: CanonValue; readonly value: CanonValue }[],
): CanonValue {
  const deduped: { readonly key: CanonValue; readonly value: CanonValue }[] = [];
  for (const entry of entries) {
    const existingIdx = deduped.findIndex((e) => canonValueEquals(e.key, entry.key));
    if (existingIdx >= 0) {
      deduped[existingIdx] = entry;
    } else {
      deduped.push(entry);
    }
  }
  deduped.sort((a, b) => compareCanonValues(a.key, b.key));
  return { kind: 'map', entries: deduped };
}

export function formatCanonValue(v: CanonValue): string {
  switch (v.kind) {
    case 'unit':
      return 'unit';
    case 'bool':
      return v.value ? 'true' : 'false';
    case 'int':
      return v.value.toString();
    case 'string':
      return JSON.stringify(v.value);
    case 'enum':
    case 'lattice':
      return v.member;
    case 'option':
      return v.value === null ? 'none' : `some(${formatCanonValue(v.value)})`;
    case 'result':
      return v.ok ? `ok(${formatCanonValue(v.value)})` : `err(${formatCanonValue(v.value)})`;
    case 'set':
      return `{${v.elements.map(formatCanonValue).join(', ')}}`;
    case 'list':
      return `[${v.elements.map(formatCanonValue).join(', ')}]`;
    case 'map':
      return v.entries.length === 0
        ? 'map_empty()'
        : `map_of([${v.entries.map((e) => `${formatCanonValue(e.key)} -> ${formatCanonValue(e.value)}`).join(', ')}])`;
    case 'record': {
      const inner = v.fields.map((f) => `${f.name}: ${formatCanonValue(f.value)}`).join(', ');
      return v.typeName !== undefined ? `${v.typeName} { ${inner} }` : `{ ${inner} }`;
    }
    case 'union':
      return v.args.length === 0
        ? v.variant
        : `${v.variant}(${v.args.map(formatCanonValue).join(', ')})`;
    case 'handle':
      return `${v.entityKind}#${v.id}`;
    case 'opaque':
      return `<${v.typeLabel}>`;
  }
}

export type EnumerateOptions = {
  readonly allowOpaqueLeaf?: boolean;
  readonly maxSize?: number;
};

/**
 * Enumerates all canonical values of a finite `SemType` in exact `<_canon` order.
 * Returns `null` if non-finite or exceeding `maxSize` (default `GRID_MAX_CARDINALITY`).
 */
export function enumerateFiniteValues(
  t: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  options?: EnumerateOptions,
  visited: Set<string> = new Set(),
): readonly CanonValue[] | null {
  const maxSize = options?.maxSize ?? GRID_MAX_CARDINALITY;

  switch (t.kind) {
    case 'error':
    case 'never':
      return null;
    case 'unit':
      return [{ kind: 'unit' }];
    case 'bool':
      return [
        { kind: 'bool', value: false },
        { kind: 'bool', value: true },
      ];
    case 'lattice':
      return t.members.map((member, ordinal) => ({
        kind: 'lattice',
        area: t.area,
        name: t.name,
        member,
        ordinal,
      }));
    case 'enum':
      return t.members.map((member, ordinal) => ({
        kind: 'enum',
        area: t.area,
        name: t.name,
        member,
        ordinal,
      }));
    case 'subset': {
      let parentMembers = t.parentMembers;
      if (parentMembers === undefined) {
        const parentEntry = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
        if (parentEntry?.semType.kind === 'enum') {
          parentMembers = parentEntry.semType.members;
        }
      }
      const memberSet = new Set(t.members);
      if (parentMembers !== undefined) {
        const out: CanonValue[] = [];
        for (let ordinal = 0; ordinal < parentMembers.length; ordinal++) {
          const m = parentMembers[ordinal]!;
          if (memberSet.has(m)) {
            out.push({
              kind: 'enum',
              area: t.parentEnum.area,
              name: t.parentEnum.name,
              member: m,
              ordinal,
            });
          }
        }
        return out;
      }
      return t.members.map((member, ordinal) => ({
        kind: 'enum',
        area: t.parentEnum.area,
        name: t.parentEnum.name,
        member,
        ordinal,
      }));
    }
    case 'option': {
      const elems = enumerateFiniteValues(t.elem, area, program, options, visited);
      if (elems === null || 1 + elems.length > maxSize) return null;
      return [
        { kind: 'option', value: null },
        ...elems.map((value): CanonValue => ({ kind: 'option', value })),
      ];
    }
    case 'result': {
      const okVals = enumerateFiniteValues(t.ok, area, program, options, visited);
      const errVals = enumerateFiniteValues(t.err, area, program, options, visited);
      if (okVals === null || errVals === null || okVals.length + errVals.length > maxSize) {
        return null;
      }
      return [
        ...errVals.map((value): CanonValue => ({ kind: 'result', ok: false, value })),
        ...okVals.map((value): CanonValue => ({ kind: 'result', ok: true, value })),
      ];
    }
    case 'set': {
      const elemOptions = options?.allowOpaqueLeaf
        ? { ...options, allowOpaqueLeaf: false }
        : options;
      const elems = enumerateFiniteValues(t.elem, area, program, elemOptions, visited);
      if (elems === null || elems.length > GRID_SET_ELEM_MAX_CARDINALITY) return null;
      const count = 2 ** elems.length;
      if (count > maxSize) return null;
      const out: CanonValue[] = [];
      for (let mask = 0; mask < count; mask++) {
        const sub: CanonValue[] = [];
        for (let bit = 0; bit < elems.length; bit++) {
          if ((mask & (1 << bit)) !== 0) {
            sub.push(elems[bit]!);
          }
        }
        out.push(makeCanonSet(sub));
      }
      out.sort(compareCanonValues);
      return out;
    }
    case 'record': {
      const key = t.name !== undefined ? `rec:${t.area ?? ''}::${t.name}` : undefined;
      if (key !== undefined) {
        if (visited.has(key)) return null;
        visited.add(key);
      }
      const fieldList = [...t.fields.entries()];
      let acc: { name: string; value: CanonValue }[][] = [[]];
      for (const [fName, fType] of fieldList) {
        const fVals = enumerateFiniteValues(fType, area, program, options, visited);
        if (fVals === null || acc.length * fVals.length > maxSize) {
          if (key !== undefined) visited.delete(key);
          return null;
        }
        const next: { name: string; value: CanonValue }[][] = [];
        for (const prefix of acc) {
          for (const val of fVals) {
            next.push([...prefix, { name: fName, value: val }]);
          }
        }
        acc = next;
      }
      if (key !== undefined) visited.delete(key);
      return acc.map((fields): CanonValue => ({
        kind: 'record',
        ...(t.name !== undefined ? { typeName: t.name } : {}),
        fields,
      }));
    }
    case 'union': {
      const key = `union:${t.area}::${t.name}`;
      if (visited.has(key)) return null;
      visited.add(key);
      const out: CanonValue[] = [];
      let ordinal = 0;
      for (const [variant, payloadTypes] of t.variants) {
        let argTuples: CanonValue[][] = [[]];
        for (const pt of payloadTypes) {
          const pVals = enumerateFiniteValues(pt, area, program, options, visited);
          if (pVals === null || argTuples.length * pVals.length > maxSize) {
            visited.delete(key);
            return null;
          }
          const next: CanonValue[][] = [];
          for (const prefix of argTuples) {
            for (const val of pVals) {
              next.push([...prefix, val]);
            }
          }
          argTuples = next;
        }
        if (out.length + argTuples.length > maxSize) {
          visited.delete(key);
          return null;
        }
        for (const args of argTuples) {
          out.push({
            kind: 'union',
            typeName: t.name,
            variant,
            ordinal,
            args,
          });
        }
        ordinal += 1;
      }
      visited.delete(key);
      return out;
    }
    case 'refined_alias': {
      const baseVals = enumerateFiniteValues(t.base, area, program, options, visited);
      if (baseVals === null) return null;
      const filtered: CanonValue[] = [];
      const ownerArea = program.areas.get(t.area) ?? area;
      for (const v of baseVals) {
        if (v.kind === 'opaque') {
          filtered.push(v);
          continue;
        }
        try {
          const ok = evalPureExpr(t.where, new Map(), ownerArea, program, v);
          if (ok.kind === 'bool' && ok.value) {
            filtered.push(v);
          }
        } catch {
          return null;
        }
      }
      return filtered;
    }
    case 'int':
    case 'string':
    case 'refined':
    case 'list':
    case 'map':
    case 'atom':
    case 'entity':
    case 'state':
    case 'any_result': {
      if (options?.allowOpaqueLeaf) {
        return [{ kind: 'opaque', typeLabel: formatSemType(t) }];
      }
      return null;
    }
  }
}

function matchesEnumOrSubsetRef(
  ref: TypeRef,
  value: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): boolean {
  if (value.kind !== 'enum') return false;
  const subT = resolveNamedTypeRef(area, program, ref, []);
  if (subT.kind === 'enum') {
    return subT.area === value.area && subT.name === value.name;
  }
  if (subT.kind === 'subset') {
    return (
      subT.parentEnum.area === value.area &&
      subT.parentEnum.name === value.name &&
      subT.members.includes(value.member)
    );
  }
  return false;
}

export function matchPattern(
  pat: Pattern,
  value: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): Map<string, CanonValue> | null {
  if (pat.kind === 'any_of') {
    for (const item of pat.items) {
      const bindings = matchPattern(item, value, area, program);
      if (bindings !== null) return bindings;
    }
    return null;
  }

  switch (pat.kind) {
    case 'wildcard':
      return new Map();

    case 'paren':
      return matchPattern(pat.inner, value, area, program);

    case 'in_subset':
      return matchesEnumOrSubsetRef(pat.subset, value, area, program) ? new Map() : null;

    case 'bool':
      return value.kind === 'bool' && value.value === pat.value ? new Map() : null;

    case 'none':
      return value.kind === 'option' && value.value === null ? new Map() : null;

    case 'some': {
      if (value.kind !== 'option' || value.value === null) return null;
      return matchPattern(pat.inner, value.value, area, program);
    }

    case 'ok': {
      if (value.kind !== 'result' || !value.ok) return null;
      return matchPattern(pat.inner, value.value, area, program);
    }

    case 'err': {
      if (value.kind !== 'result' || value.ok) return null;
      return matchPattern(pat.inner, value.value, area, program);
    }

    case 'binder': {
      if (
        pat.subset !== undefined &&
        !matchesEnumOrSubsetRef(pat.subset, value, area, program)
      ) {
        return null;
      }
      return new Map([[pat.name.name, value]]);
    }

    case 'set': {
      if (value.kind !== 'set') return null;
      if (value.elements.length !== pat.items.length) return null;
      const expectedMembers = pat.items.map((i) => i.name);
      const actualMembers = value.elements.map((el) =>
        el.kind === 'enum' || el.kind === 'lattice' ? el.member : formatCanonValue(el),
      );
      const sortedExp = [...expectedMembers].sort(compareCodePoints);
      const sortedAct = [...actualMembers].sort(compareCodePoints);
      for (let i = 0; i < sortedExp.length; i++) {
        if (sortedExp[i] !== sortedAct[i]) return null;
      }
      return new Map();
    }

    case 'record': {
      if (value.kind !== 'record') return null;
      const out = new Map<string, CanonValue>();
      for (const fPat of pat.fields) {
        const fEntry = value.fields.find((f) => f.name === fPat.name.name);
        if (fEntry === undefined) return null;
        const sub = matchPattern(fPat.pattern, fEntry.value, area, program);
        if (sub === null) return null;
        for (const [k, v] of sub) out.set(k, v);
      }
      return out;
    }

    case 'variant': {
      const segs = pat.name.segments;
      const targetName = segs[segs.length - 1]!.name;
      if (value.kind === 'enum' || value.kind === 'lattice') {
        if (pat.args.length > 0) return null;
        if (value.member !== targetName) return null;
        if (segs.length === 2) {
          const qual = segs[0]!.name;
          if (qual !== value.name && qual !== value.area) return null;
        } else if (segs.length === 3) {
          if (segs[0]!.name !== value.area || segs[1]!.name !== value.name) return null;
        }
        return new Map();
      }
      if (value.kind === 'union') {
        if (value.variant !== targetName || pat.args.length !== value.args.length) {
          return null;
        }
        const out = new Map<string, CanonValue>();
        for (let i = 0; i < pat.args.length; i++) {
          const sub = matchPattern(pat.args[i]!, value.args[i]!, area, program);
          if (sub === null) return null;
          for (const [k, v] of sub) out.set(k, v);
        }
        return out;
      }
      return null;
    }
  }
}

function tryResolveSubsetRef(
  qname: QualifiedName,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
): SemType | null {
  const segs = qname.segments;
  if (segs.length === 1) {
    if (env.has(segs[0]!.name)) return null;
    const t = lookupType(area, segs[0]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return t.semType;
    }
    return null;
  }
  if (segs.length === 2) {
    const t = program.areas.get(segs[0]!.name)?.types.get(segs[1]!.name);
    if (t !== undefined && (t.semType.kind === 'subset' || t.semType.kind === 'enum')) {
      return t.semType;
    }
  }
  return null;
}

function canonValueToSemTypeHint(
  v: CanonValue,
  area: AreaEnv,
  program: ProgramEnv,
): SemType | undefined {
  switch (v.kind) {
    case 'enum':
      return (
        program.areas.get(v.area)?.types.get(v.name)?.semType ?? {
          kind: 'enum',
          area: v.area,
          name: v.name,
          members: [v.member],
        }
      );
    case 'lattice':
      return (
        program.areas.get(v.area)?.types.get(v.name)?.semType ?? {
          kind: 'lattice',
          area: v.area,
          name: v.name,
          members: [v.member],
        }
      );
    case 'union':
      return lookupType(area, v.typeName)?.semType;
    case 'set':
      if (v.elements.length > 0) {
        const elem = canonValueToSemTypeHint(v.elements[0]!, area, program);
        if (elem !== undefined) return { kind: 'set', elem };
      }
      return undefined;
    case 'list':
      if (v.elements.length > 0) {
        const elem = canonValueToSemTypeHint(v.elements[0]!, area, program);
        if (elem !== undefined) return { kind: 'list', elem };
      }
      return undefined;
    case 'option':
      if (v.value !== null) {
        const elem = canonValueToSemTypeHint(v.value, area, program);
        if (elem !== undefined) return { kind: 'option', elem };
      }
      return undefined;
    case 'result': {
      const inner = canonValueToSemTypeHint(v.value, area, program);
      if (inner !== undefined) {
        return v.ok
          ? { kind: 'result', ok: inner, err: { kind: 'never' } }
          : { kind: 'result', ok: { kind: 'never' }, err: inner };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function isPotentiallyAmbiguousExpr(
  expr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
): boolean {
  if (expr.kind === 'paren' || expr.kind === 'labeled') {
    return isPotentiallyAmbiguousExpr(
      expr.kind === 'paren' ? expr.inner : expr.expr,
      env,
      area,
      program,
    );
  }
  if (expr.kind === 'ref') {
    if (expr.name.segments.length === 1 && env.has(expr.name.segments[0]!.name)) {
      return false;
    }
    return resolveConstructor(area, program, expr.name).ambiguous === true;
  }
  if (expr.kind === 'set_lit' || expr.kind === 'list_lit') {
    return expr.elements.every((el) => isPotentiallyAmbiguousExpr(el, env, area, program));
  }
  return false;
}

function evalConstructor(
  qname: QualifiedName,
  area: AreaEnv,
  program: ProgramEnv,
  expectedHint?: SemType,
): CanonValue {
  const ctor = resolveConstructor(area, program, qname, expectedHint);
  if (ctor.entry === undefined) {
    throw new EvalAbortError(
      ctor.error ?? `Cannot resolve constructor "${qname.segments.map((s) => s.name).join('::')}".`,
    );
  }
  const c = ctor.entry;
  if (c.kind === 'enum_member') {
    const members = c.type.kind === 'enum' ? c.type.members : [];
    const ordinal = members.indexOf(c.name);
    return {
      kind: 'enum',
      area: c.area,
      name: c.enumName,
      member: c.name,
      ordinal: ordinal >= 0 ? ordinal : 0,
    };
  }
  if (c.kind === 'lattice_rung') {
    const members = c.type.kind === 'lattice' ? c.type.members : [];
    const ordinal = members.indexOf(c.name);
    return {
      kind: 'lattice',
      area: c.area,
      name: c.latticeName,
      member: c.name,
      ordinal: ordinal >= 0 ? ordinal : 0,
    };
  }
  const variants = c.unionType.kind === 'union' ? [...c.unionType.variants.keys()] : [];
  const ordinal = variants.indexOf(c.name);
  return {
    kind: 'union',
    typeName: c.unionName,
    variant: c.name,
    ordinal: ordinal >= 0 ? ordinal : 0,
    args: [],
  };
}

export function evalPureExpr(
  expr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal?: CanonValue,
  depth = 0,
  expectedHint?: SemType,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (depth > 256) {
    throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  }
  const ev = (
    e: Expr,
    nextEnv: ReadonlyMap<string, CanonValue> = env,
    hint?: SemType,
  ): CanonValue =>
    evalPureExpr(e, nextEnv, area, program, selfVal, depth, hint, stateReader);

  switch (expr.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: expr.value };
    case 'int':
      return { kind: 'int', value: BigInt(expr.value) };
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'none':
      return { kind: 'option', value: null };
    case 'self':
      if (selfVal === undefined) {
        throw new EvalAbortError('"self" value is not bound.');
      }
      return selfVal;
    case 'state_field':
      if (stateReader === undefined) {
        throw new EvalAbortError('Impure state field read in pure evaluator.');
      }
      return stateReader.readStateField(expr.field.name);
    case 'unchanged_all':
      throw new EvalAbortError('Impure or temporal construct in pure evaluator.');

    case 'ref': {
      if (expr.name.segments.length === 1) {
        const bound = env.get(expr.name.segments[0]!.name);
        if (bound !== undefined) return bound;
      }
      return evalConstructor(expr.name, area, program, expectedHint);
    }

    case 'paren':
      return ev(expr.inner, env, expectedHint);
    case 'labeled':
      return ev(expr.expr, env, expectedHint);

    case 'field': {
      const target = ev(expr.target);
      if (target.kind === 'handle') {
        if (stateReader === undefined) {
          throw new EvalAbortError('Entity field read requires state reader hooks.');
        }
        return stateReader.readEntityField(target, expr.field.name);
      }
      if (target.kind !== 'record') {
        throw new EvalAbortError(`Field access on non-record value ${target.kind}.`);
      }
      const f = target.fields.find((entry) => entry.name === expr.field.name);
      if (f === undefined) {
        throw new EvalAbortError(`Missing field "${expr.field.name}".`);
      }
      return f.value;
    }

    case 'record_lit': {
      let recType: Extract<SemType, { kind: 'record' }> | undefined;
      if (expr.typeRef !== undefined) {
        const resolved = unwrapType(resolveNamedTypeRef(area, program, expr.typeRef, []));
        if (resolved.kind === 'record') recType = resolved;
      } else if (expectedHint !== undefined) {
        const uHint = unwrapType(expectedHint);
        if (uHint.kind === 'record') recType = uHint;
      }
      const valueByField = new Map<string, CanonValue>();
      for (const f of expr.fields) {
        valueByField.set(f.name.name, ev(f.value, env, recType?.fields.get(f.name.name)));
      }
      if (recType !== undefined) {
        const ordered: { name: string; value: CanonValue }[] = [];
        for (const fieldName of recType.fields.keys()) {
          const val = valueByField.get(fieldName);
          if (val !== undefined) ordered.push({ name: fieldName, value: val });
        }
        return {
          kind: 'record',
          ...(recType.name !== undefined ? { typeName: recType.name } : {}),
          fields: ordered,
        };
      }
      return {
        kind: 'record',
        fields: expr.fields.map((f) => ({ name: f.name.name, value: valueByField.get(f.name.name)! })),
      };
    }

    case 'with': {
      const target = ev(expr.target);
      if (target.kind !== 'record') {
        throw new EvalAbortError(`"with" update on non-record value ${target.kind}.`);
      }
      const targetSem =
        target.typeName !== undefined
          ? unwrapType(lookupType(area, target.typeName)?.semType ?? { kind: 'error' })
          : expectedHint !== undefined
            ? unwrapType(expectedHint)
            : undefined;
      const recSem = targetSem?.kind === 'record' ? targetSem : undefined;
      const updates = new Map<string, CanonValue>();
      for (const f of expr.fields) {
        updates.set(f.name.name, ev(f.value, env, recSem?.fields.get(f.name.name)));
      }
      return {
        kind: 'record',
        ...(target.typeName !== undefined ? { typeName: target.typeName } : {}),
        fields: target.fields.map((f) => ({
          name: f.name,
          value: updates.get(f.name) ?? f.value,
        })),
      };
    }

    case 'set_lit': {
      const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
      let elemHint = hintU?.kind === 'set' ? hintU.elem : undefined;
      if (elemHint === undefined) {
        for (const el of expr.elements) {
          if (!isPotentiallyAmbiguousExpr(el, env, area, program)) {
            const v = ev(el, env, undefined);
            elemHint = canonValueToSemTypeHint(v, area, program);
            if (elemHint !== undefined) break;
          }
        }
      }
      return makeCanonSet(expr.elements.map((el) => ev(el, env, elemHint)));
    }

    case 'list_lit': {
      const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
      let elemHint = hintU?.kind === 'list' ? hintU.elem : undefined;
      if (elemHint === undefined) {
        for (const el of expr.elements) {
          if (!isPotentiallyAmbiguousExpr(el, env, area, program)) {
            const v = ev(el, env, undefined);
            elemHint = canonValueToSemTypeHint(v, area, program);
            if (elemHint !== undefined) break;
          }
        }
      }
      return { kind: 'list', elements: expr.elements.map((el) => ev(el, env, elemHint)) };
    }

    case 'map_of':
      return makeCanonMap(
        expr.entries.map((entry) => ({
          key: ev(entry.key),
          value: ev(entry.value),
        })),
      );

    case 'list_comp': {
      const src = ev(expr.iter);
      const srcItems =
        src.kind === 'list' || src.kind === 'set'
          ? src.elements
          : (() => {
              throw new EvalAbortError(`List comprehension source is not List/Set (${src.kind}).`);
            })();
      const out: CanonValue[] = [];
      for (const item of srcItems) {
        const nextEnv = new Map(env);
        nextEnv.set(expr.item.name, item);
        if (expr.where !== undefined) {
          const keep = ev(expr.where, nextEnv);
          if (keep.kind !== 'bool' || !keep.value) continue;
        }
        out.push(ev(expr.expr, nextEnv));
      }
      return { kind: 'list', elements: out };
    }

    case 'unary': {
      const val = ev(expr.operand);
      if (expr.op === 'not') {
        if (val.kind !== 'bool') throw new EvalAbortError('Unary not requires bool.');
        return { kind: 'bool', value: !val.value };
      }
      if (val.kind !== 'int') throw new EvalAbortError('Unary - requires int.');
      return { kind: 'int', value: -val.value };
    }

    case 'binary':
      return evalBinaryExpr(expr, env, area, program, selfVal, depth, stateReader);

    case 'quantified': {
      const iterVal = ev(expr.iter);
      if (iterVal.kind !== 'set' && iterVal.kind !== 'list') {
        throw new EvalAbortError(`Quantifier iterable is not Set/List (${iterVal.kind}).`);
      }
      if (expr.quantifier === 'all') {
        for (const item of iterVal.elements) {
          const nextEnv = new Map(env);
          nextEnv.set(expr.item.name, item);
          const b = ev(expr.body, nextEnv);
          if (b.kind !== 'bool') throw new EvalAbortError('Quantifier body must be Bool.');
          if (!b.value) return { kind: 'bool', value: false };
        }
        return { kind: 'bool', value: true };
      }
      for (const item of iterVal.elements) {
        const nextEnv = new Map(env);
        nextEnv.set(expr.item.name, item);
        const b = ev(expr.body, nextEnv);
        if (b.kind !== 'bool') throw new EvalAbortError('Quantifier body must be Bool.');
        if (b.value) return { kind: 'bool', value: true };
      }
      return { kind: 'bool', value: false };
    }

    case 'if': {
      const cond = ev(expr.cond);
      if (cond.kind !== 'bool') throw new EvalAbortError('if condition must be Bool.');
      return cond.value ? ev(expr.thenExpr, env, expectedHint) : ev(expr.elseExpr, env, expectedHint);
    }

    case 'let': {
      const boundVal = ev(expr.value);
      const nextEnv = new Map(env);
      nextEnv.set(expr.name.name, boundVal);
      return ev(expr.body, nextEnv, expectedHint);
    }

    case 'match': {
      const scrVal = ev(expr.scrutinee);
      for (const arm of expr.arms) {
        const matched = matchPattern(arm.pattern, scrVal, area, program);
        if (matched !== null) {
          const nextEnv = new Map(env);
          for (const [k, v] of matched) nextEnv.set(k, v);
          return ev(arm.expr, nextEnv, expectedHint);
        }
      }
      throw new EvalAbortError('Non-exhaustive match evaluated at runtime.');
    }

    case 'builtin':
      return evalBuiltinCall(
        expr.name,
        expr.args,
        env,
        area,
        program,
        selfVal,
        depth,
        expectedHint,
        stateReader,
      );

    case 'call': {
      if (expr.callee.kind !== 'ref') {
        throw new EvalAbortError('Unsupported non-ref callee in evaluator.');
      }
      const qname = expr.callee.name;
      const segs = qname.segments;
      if (
        segs.length === 1 &&
        !area.callables.has(segs[0]!.name) &&
        !area.importedCallables.has(segs[0]!.name)
      ) {
        const callLookup = lookupCallable(area, program, qname);
        if (callLookup.entry === undefined) {
          const ctor = resolveConstructor(area, program, qname, expectedHint);
          if (ctor.entry?.kind === 'union_variant') {
            const c = ctor.entry;
            const variants = c.unionType.kind === 'union' ? [...c.unionType.variants.keys()] : [];
            const ordinal = variants.indexOf(c.name);
            return {
              kind: 'union',
              typeName: c.unionName,
              variant: c.name,
              ordinal: ordinal >= 0 ? ordinal : 0,
              args: expr.args.map((a, i) => ev(a, env, c.argTypes[i])),
            };
          }
          return evalBuiltinCall(
            segs[0]!.name,
            expr.args,
            env,
            area,
            program,
            selfVal,
            depth,
            expectedHint,
            stateReader,
          );
        }
      }

      const callLookup = lookupCallable(area, program, qname);
      if (callLookup.entry !== undefined) {
        const entry = callLookup.entry;
        const argVals = expr.args.map((a, i) => ev(a, env, entry.params[i]?.type));
        const allowStateReader = stateReader !== undefined;
        if (entry.kind === 'rule' && (entry.purity === 'pure' || allowStateReader)) {
          const ownerArea = program.areas.get(entry.area) ?? area;
          const callEnv = new Map<string, CanonValue>();
          for (let i = 0; i < entry.params.length; i++) {
            callEnv.set(entry.params[i]!.name, argVals[i]!);
          }
          return evalPureRuleBody(entry, callEnv, ownerArea, program, depth + 1, stateReader);
        }
        if (entry.kind === 'grid' && (entry.purity === 'pure' || allowStateReader)) {
          const ownerArea = program.areas.get(entry.area) ?? area;
          const callEnv = new Map<string, CanonValue>();
          for (let i = 0; i < entry.params.length; i++) {
            callEnv.set(entry.params[i]!.name, argVals[i]!);
          }
          return evalPureGrid(entry, argVals, callEnv, ownerArea, program, depth + 1, stateReader);
        }
        throw new EvalAbortError(`Callable "${entry.name}" is not a pure Canon rule/grid.`);
      }

      const ctor = resolveConstructor(area, program, qname, expectedHint);
      if (ctor.entry?.kind === 'union_variant') {
        const c = ctor.entry;
        const variants = c.unionType.kind === 'union' ? [...c.unionType.variants.keys()] : [];
        const ordinal = variants.indexOf(c.name);
        return {
          kind: 'union',
          typeName: c.unionName,
          variant: c.name,
          ordinal: ordinal >= 0 ? ordinal : 0,
          args: expr.args.map((a, i) => ev(a, env, c.argTypes[i])),
        };
      }
      throw new EvalAbortError(`Unresolved call "${qname.segments.map((s) => s.name).join('::')}".`);
    }
  }
}

function evalOutcome(
  outcome: Outcome,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (outcome.kind === 'hole') {
    throw new EvalAbortError('Unresolved question hole "?" cannot be evaluated.');
  }
  return evalPureExpr(outcome.expr, env, area, program, undefined, depth, undefined, stateReader);
}

function evalPureRuleBody(
  entry: Extract<NonNullable<ReturnType<typeof lookupCallable>['entry']>, { kind: 'rule' }>,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (depth > 256) {
    throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  }
  if (entry.decl.body.kind === 'expr') {
    return evalPureExpr(
      entry.decl.body.expr,
      env,
      area,
      program,
      undefined,
      depth,
      undefined,
      stateReader,
    );
  }
  for (const sk of entry.decl.body.skips) {
    const skipped = evalPureExpr(
      sk.condition,
      env,
      area,
      program,
      undefined,
      depth,
      undefined,
      stateReader,
    );
    if (skipped.kind === 'bool' && skipped.value) {
      throw new EvalAbortError(`Rule "${entry.name}" hit a skipped input.`);
    }
  }
  for (const wh of entry.decl.body.whens) {
    const cond = evalPureExpr(
      wh.condition,
      env,
      area,
      program,
      undefined,
      depth,
      undefined,
      stateReader,
    );
    if (cond.kind === 'bool' && cond.value) {
      return evalOutcome(wh.outcome, env, area, program, depth, stateReader);
    }
  }
  if (entry.decl.body.otherwise !== undefined) {
    return evalOutcome(entry.decl.body.otherwise, env, area, program, depth, stateReader);
  }
  throw new EvalAbortError(`Rule "${entry.name}" had no matching clause.`);
}

function evalPureGrid(
  entry: Extract<NonNullable<ReturnType<typeof lookupCallable>['entry']>, { kind: 'grid' }>,
  argVals: readonly CanonValue[],
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  if (depth > 256) {
    throw new EvalAbortError('Maximum evaluation recursion depth exceeded.');
  }
  for (const sk of entry.decl.skips) {
    const skipped = evalPureExpr(
      sk.condition,
      env,
      area,
      program,
      undefined,
      depth,
      undefined,
      stateReader,
    );
    if (skipped.kind === 'bool' && skipped.value) {
      throw new EvalAbortError(`Grid "${entry.name}" hit a skipped input.`);
    }
  }
  for (const row of entry.decl.rows) {
    if (row.patterns.every((p, i) => matchPattern(p, argVals[i]!, area, program) !== null)) {
      return evalOutcome(row.outcome, env, area, program, depth, stateReader);
    }
  }
  throw new EvalAbortError(`Grid "${entry.name}" had no matching row.`);
}

function evalBalancedPair(
  leftExpr: Expr,
  rightExpr: Expr,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader?: StateReaderHooks,
): readonly [CanonValue, CanonValue] {
  const ev = (e: Expr, hint?: SemType) =>
    evalPureExpr(e, env, area, program, selfVal, depth, hint, stateReader);
  const leftAmb = isPotentiallyAmbiguousExpr(leftExpr, env, area, program);
  const rightAmb = isPotentiallyAmbiguousExpr(rightExpr, env, area, program);
  if (leftAmb && !rightAmb) {
    const r = ev(rightExpr);
    const hint = canonValueToSemTypeHint(r, area, program);
    return [ev(leftExpr, hint), r];
  }
  const l = ev(leftExpr);
  const hint = canonValueToSemTypeHint(l, area, program);
  return [l, ev(rightExpr, hint)];
}

function evalBinaryExpr(
  expr: Extract<Expr, { kind: 'binary' }>,
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  stateReader?: StateReaderHooks,
): CanonValue {
  const ev = (e: Expr, hint?: SemType): CanonValue =>
    evalPureExpr(e, env, area, program, selfVal, depth, hint, stateReader);

  switch (expr.op) {
    case 'and': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"and" expects Bool.');
      if (!l.value) return { kind: 'bool', value: false };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"and" expects Bool.');
      return r;
    }
    case 'or': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"or" expects Bool.');
      if (l.value) return { kind: 'bool', value: true };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"or" expects Bool.');
      return r;
    }
    case 'implies': {
      const l = ev(expr.left);
      if (l.kind !== 'bool') throw new EvalAbortError('"implies" expects Bool.');
      if (!l.value) return { kind: 'bool', value: true };
      const r = ev(expr.right);
      if (r.kind !== 'bool') throw new EvalAbortError('"implies" expects Bool.');
      return r;
    }
    case '==': {
      const [l, r] = evalBalancedPair(
        expr.left,
        expr.right,
        env,
        area,
        program,
        selfVal,
        depth,
        stateReader,
      );
      return { kind: 'bool', value: canonValueEquals(l, r) };
    }
    case '!=': {
      const [l, r] = evalBalancedPair(
        expr.left,
        expr.right,
        env,
        area,
        program,
        selfVal,
        depth,
        stateReader,
      );
      return { kind: 'bool', value: !canonValueEquals(l, r) };
    }

    case '<':
    case '<=':
    case '>':
    case '>=': {
      const [l, r] = evalBalancedPair(
        expr.left,
        expr.right,
        env,
        area,
        program,
        selfVal,
        depth,
        stateReader,
      );
      if (l.kind === 'set' && r.kind === 'set') {
        const isSubset = l.elements.every((el) =>
          r.elements.some((rel) => canonValueEquals(el, rel)),
        );
        const isSuperset = r.elements.every((rel) =>
          l.elements.some((el) => canonValueEquals(el, rel)),
        );
        switch (expr.op) {
          case '<=':
            return { kind: 'bool', value: isSubset };
          case '<':
            return {
              kind: 'bool',
              value: isSubset && l.elements.length < r.elements.length,
            };
          case '>=':
            return { kind: 'bool', value: isSuperset };
          case '>':
            return {
              kind: 'bool',
              value: isSuperset && l.elements.length > r.elements.length,
            };
        }
      }
      if (l.kind === 'int' && r.kind === 'int') {
        switch (expr.op) {
          case '<':
            return { kind: 'bool', value: l.value < r.value };
          case '<=':
            return { kind: 'bool', value: l.value <= r.value };
          case '>':
            return { kind: 'bool', value: l.value > r.value };
          case '>=':
            return { kind: 'bool', value: l.value >= r.value };
        }
      }
      if (l.kind === 'lattice' && r.kind === 'lattice') {
        switch (expr.op) {
          case '<':
            return { kind: 'bool', value: l.ordinal < r.ordinal };
          case '<=':
            return { kind: 'bool', value: l.ordinal <= r.ordinal };
          case '>':
            return { kind: 'bool', value: l.ordinal > r.ordinal };
          case '>=':
            return { kind: 'bool', value: l.ordinal >= r.ordinal };
        }
      }
      throw new EvalAbortError(`Unsupported comparison "${expr.op}" on ${l.kind} and ${r.kind}.`);
    }

    case '+':
    case '-':
    case '*':
    case 'div':
    case 'mod': {
      const l = ev(expr.left);
      const r = ev(expr.right);
      if (l.kind !== 'int' || r.kind !== 'int') {
        throw new EvalAbortError(`Arithmetic "${expr.op}" expects Int.`);
      }
      switch (expr.op) {
        case '+':
          return { kind: 'int', value: l.value + r.value };
        case '-':
          return { kind: 'int', value: l.value - r.value };
        case '*':
          return { kind: 'int', value: l.value * r.value };
        case 'div':
          if (r.value === 0n) throw new EvalAbortError('Integer division by zero.');
          return { kind: 'int', value: l.value / r.value };
        case 'mod':
          if (r.value === 0n) throw new EvalAbortError('Integer modulo by zero.');
          return { kind: 'int', value: l.value % r.value };
      }
    }

    case '..':
      throw new EvalAbortError('Standalone range ".." cannot be evaluated.');

    case 'in':
    case 'not in': {
      let contains = false;
      if (expr.right.kind === 'ref') {
        const subT = tryResolveSubsetRef(expr.right.name, env, area, program);
        if (subT !== null && (subT.kind === 'subset' || subT.kind === 'enum')) {
          const l = ev(expr.left, subT);
          if (l.kind !== 'enum') {
            throw new EvalAbortError(`"in ${subT.name}" requires an enum value.`);
          }
          contains = subT.members.includes(l.member);
          return { kind: 'bool', value: expr.op === 'in' ? contains : !contains };
        }
      }
      const r = ev(expr.right);
      if (r.kind === 'set' || r.kind === 'list') {
        if (r.elements.length === 0 && isPotentiallyAmbiguousExpr(expr.left, env, area, program)) {
          return { kind: 'bool', value: expr.op === 'not in' };
        }
        const elemHint =
          r.elements.length > 0
            ? canonValueToSemTypeHint(r.elements[0]!, area, program)
            : undefined;
        const l = ev(expr.left, elemHint);
        contains = r.elements.some((el) => canonValueEquals(l, el));
      } else if (r.kind === 'map') {
        if (r.entries.length === 0 && isPotentiallyAmbiguousExpr(expr.left, env, area, program)) {
          return { kind: 'bool', value: expr.op === 'not in' };
        }
        const keyHint =
          r.entries.length > 0
            ? canonValueToSemTypeHint(r.entries[0]!.key, area, program)
            : undefined;
        const l = ev(expr.left, keyHint);
        contains = r.entries.some((entry) => canonValueEquals(l, entry.key));
      } else {
        throw new EvalAbortError(`Right operand of "${expr.op}" is not iterable.`);
      }
      return { kind: 'bool', value: expr.op === 'in' ? contains : !contains };
    }

    case 'union':
    case 'inter':
    case 'diff': {
      const [l, r] = evalBalancedPair(
        expr.left,
        expr.right,
        env,
        area,
        program,
        selfVal,
        depth,
        stateReader,
      );
      if (l.kind !== 'set' || r.kind !== 'set') {
        throw new EvalAbortError(`Set operation "${expr.op}" expects sets.`);
      }
      if (expr.op === 'union') {
        return makeCanonSet([...l.elements, ...r.elements]);
      }
      if (expr.op === 'inter') {
        return makeCanonSet(
          l.elements.filter((el) => r.elements.some((rel) => canonValueEquals(el, rel))),
        );
      }
      return makeCanonSet(
        l.elements.filter((el) => !r.elements.some((rel) => canonValueEquals(el, rel))),
      );
    }
  }
}

function evalBuiltinCall(
  name: string,
  args: readonly Expr[],
  env: ReadonlyMap<string, CanonValue>,
  area: AreaEnv,
  program: ProgramEnv,
  selfVal: CanonValue | undefined,
  depth: number,
  expectedHint?: SemType,
  stateReader?: StateReaderHooks,
): CanonValue {
  const ev = (e: Expr, hint?: SemType): CanonValue =>
    evalPureExpr(e, env, area, program, selfVal, depth, hint, stateReader);
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;

  switch (name) {
    case 'live': {
      if (stateReader === undefined) {
        throw new EvalAbortError('live() requires state reader hooks.');
      }
      const h = ev(args[0]!);
      if (h.kind !== 'handle') {
        throw new EvalAbortError(`live() expects entity handle, got ${h.kind}.`);
      }
      return { kind: 'bool', value: stateReader.isLive(h) };
    }
    case 'instances': {
      if (stateReader === undefined) {
        throw new EvalAbortError('instances() requires state reader hooks.');
      }
      const arg = args[0]!;
      if (arg.kind !== 'ref') {
        throw new EvalAbortError('instances() expects an entity or atom name.');
      }
      const nameSeg = arg.name.segments[arg.name.segments.length - 1]!.name;
      return makeCanonSet(stateReader.instancesOf(nameSeg));
    }
    case 'some':
      return { kind: 'option', value: ev(args[0]!, hintU?.kind === 'option' ? hintU.elem : undefined) };
    case 'ok':
      return { kind: 'result', ok: true, value: ev(args[0]!, hintU?.kind === 'result' ? hintU.ok : undefined) };
    case 'err':
      return { kind: 'result', ok: false, value: ev(args[0]!, hintU?.kind === 'result' ? hintU.err : undefined) };
    case 'is_ok': {
      const r = ev(args[0]!);
      if (r.kind !== 'result') throw new EvalAbortError('is_ok expects Result.');
      return { kind: 'bool', value: r.ok };
    }
    case 'is_err': {
      const r = ev(args[0]!);
      if (r.kind !== 'result') throw new EvalAbortError('is_err expects Result.');
      return { kind: 'bool', value: !r.ok };
    }
    case 'bottom':
    case 'top': {
      const arg = args[0]!;
      if (arg.kind !== 'ref') throw new EvalAbortError(`${name} expects a lattice name.`);
      const ref =
        arg.name.segments.length === 2
          ? { area: arg.name.segments[0]!, name: arg.name.segments[1]!, span: arg.name.span }
          : { name: arg.name.segments[0]!, span: arg.name.span };
      const lt = unwrapType(resolveNamedTypeRef(area, program, ref, []));
      if (lt.kind !== 'lattice' || lt.members.length === 0) {
        throw new EvalAbortError(`${name} requires a non-empty lattice.`);
      }
      const idx = name === 'bottom' ? 0 : lt.members.length - 1;
      return {
        kind: 'lattice',
        area: lt.area,
        name: lt.name,
        member: lt.members[idx]!,
        ordinal: idx,
      };
    }
    case 'min':
    case 'max': {
      const [a, b] = evalBalancedPair(
        args[0]!,
        args[1]!,
        env,
        area,
        program,
        selfVal,
        depth,
        stateReader,
      );
      const cmp = compareCanonValues(a, b);
      return name === 'min' ? (cmp <= 0 ? a : b) : cmp >= 0 ? a : b;
    }
    case 'min_of':
    case 'max_of': {
      const col = ev(args[0]!);
      const items =
        col.kind === 'set' || col.kind === 'list'
          ? col.elements
          : (() => {
              throw new EvalAbortError(`${name} expects Set or List.`);
            })();
      const defHint =
        items.length > 0
          ? canonValueToSemTypeHint(items[0]!, area, program) ?? expectedHint
          : expectedHint;
      let best = ev(args[1]!, defHint);
      if (items.length === 0) return best;
      best = items[0]!;
      for (let i = 1; i < items.length; i++) {
        const cmp = compareCanonValues(items[i]!, best);
        if (name === 'min_of' ? cmp < 0 : cmp > 0) {
          best = items[i]!;
        }
      }
      return best;
    }
    case 'size':
    case 'is_empty': {
      const col = ev(args[0]!);
      const count =
        col.kind === 'set'
          ? col.elements.length
          : col.kind === 'map'
            ? col.entries.length
            : (() => {
                throw new EvalAbortError(`${name} expects Set or Map.`);
              })();
      return name === 'size'
        ? { kind: 'int', value: BigInt(count) }
        : { kind: 'bool', value: count === 0 };
    }
    case 'len': {
      const val = ev(args[0]!);
      if (val.kind === 'string') {
        return { kind: 'int', value: BigInt([...val.value].length) };
      }
      if (val.kind === 'list') {
        return { kind: 'int', value: BigInt(val.elements.length) };
      }
      throw new EvalAbortError(`len expects String or List, got ${val.kind}.`);
    }
    case 'contains': {
      const hay = ev(args[0]!);
      const needle = ev(args[1]!);
      if (hay.kind !== 'string' || needle.kind !== 'string') {
        throw new EvalAbortError('contains expects two Strings.');
      }
      return { kind: 'bool', value: hay.value.includes(needle.value) };
    }
    case 'concat': {
      const a = ev(args[0]!);
      const b = ev(args[1]!);
      if (a.kind !== 'list' || b.kind !== 'list') {
        throw new EvalAbortError('concat expects two Lists.');
      }
      return { kind: 'list', elements: [...a.elements, ...b.elements] };
    }
    case 'get': {
      const m = ev(args[0]!);
      const k = ev(args[1]!);
      if (m.kind !== 'map') throw new EvalAbortError('get expects Map.');
      const hit = m.entries.find((e) => canonValueEquals(e.key, k));
      return { kind: 'option', value: hit !== undefined ? hit.value : null };
    }
    case 'put': {
      const m = ev(args[0]!);
      const k = ev(args[1]!);
      const v = ev(args[2]!);
      if (m.kind !== 'map') throw new EvalAbortError('put expects Map.');
      return makeCanonMap([...m.entries, { key: k, value: v }]);
    }
    case 'remove': {
      const m = ev(args[0]!);
      const k = ev(args[1]!);
      if (m.kind !== 'map') throw new EvalAbortError('remove expects Map.');
      return makeCanonMap(m.entries.filter((e) => !canonValueEquals(e.key, k)));
    }
    case 'keys': {
      const m = ev(args[0]!);
      if (m.kind !== 'map') throw new EvalAbortError('keys expects Map.');
      return makeCanonSet(m.entries.map((e) => e.key));
    }
    case 'unwrap_or': {
      const opt = ev(args[0]!);
      if (opt.kind !== 'option') throw new EvalAbortError('unwrap_or expects Option.');
      return opt.value !== null ? opt.value : ev(args[1]!);
    }
    case 'map_empty':
      return makeCanonMap([]);
    default:
      throw new EvalAbortError(`Unsupported built-in "${name}" in pure evaluator.`);
  }
}
