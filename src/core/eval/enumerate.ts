import type { AreaEnv, ProgramEnv } from '../env.ts';
import {
  extractRefinedIntRange,
  formatSemType,
  getRecordWhereClauses,
  GRID_MAX_CARDINALITY,
  GRID_SET_ELEM_MAX_CARDINALITY,
  unwrapType,
  type SemType,
} from '../types.ts';
import { evalPureExpr } from './ir-exec.ts';
import { compareCanonValues, makeCanonMap, makeCanonSet, type CanonValue } from './values.ts';

export type EnumerateOptions = { readonly allowOpaqueLeaf?: boolean; readonly maxSize?: number; readonly maxSetElem?: number };

/** Returns true if `v` is an opaque placeholder or recursively contains one. */
export function containsOpaqueValue(v: CanonValue): boolean {
  switch (v.kind) {
    case 'opaque':
      return true;
    case 'union':
      return v.args.some(containsOpaqueValue);
    case 'tuple':
    case 'list':
    case 'set':
      return v.elements.some(containsOpaqueValue);
    case 'record':
      return v.fields.some(f => containsOpaqueValue(f.value));
    case 'option':
      return v.value !== null && containsOpaqueValue(v.value);
    case 'result':
      return containsOpaqueValue(v.value);
    case 'map':
      return v.entries.some(e => containsOpaqueValue(e.key) || containsOpaqueValue(e.value));
    case 'interval':
      return containsOpaqueValue(v.start) || containsOpaqueValue(v.end);
    default:
      return false;
  }
}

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
      return t.members.map((member, ordinal) => ({ kind: 'lattice', area: t.area, name: t.name, member, ordinal }));
    case 'enum':
      return t.members.map((member, ordinal) => {
        const intValue = t.intValues?.get(member);
        return { kind: 'enum', area: t.area, name: t.name, member, ordinal, ...(intValue !== undefined ? { intValue } : {}) };
      });
    case 'subset': {
      let parentMembers = t.parentMembers;
      let parentIntValues = t.intValues;
      if (parentMembers === undefined || parentIntValues === undefined) {
        const parentEntry = program.areas.get(t.parentEnum.area)?.types.get(t.parentEnum.name);
        if (parentEntry?.semType.kind === 'enum') {
          parentMembers = parentMembers ?? parentEntry.semType.members;
          parentIntValues = parentIntValues ?? parentEntry.semType.intValues;
        }
      }
      if (parentMembers === undefined) return null;
      const memberSet = new Set(t.members);
      const out: CanonValue[] = [];
      for (let ordinal = 0; ordinal < parentMembers.length; ordinal++) {
        const m = parentMembers[ordinal]!;
        if (memberSet.has(m)) {
          const intValue = parentIntValues?.get(m);
          out.push({
            kind: 'enum',
            area: t.parentEnum.area,
            name: t.parentEnum.name,
            member: m,
            ordinal,
            ...(intValue !== undefined ? { intValue } : {}),
          });
        }
      }
      return out;
    }
    case 'option': {
      const elems = enumerateFiniteValues(t.elem, area, program, options, visited);
      if (elems === null || 1 + elems.length > maxSize) return null;
      return [{ kind: 'option', value: null }, ...elems.map((value): CanonValue => ({ kind: 'option', value }))];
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
      const elemOptions = options?.allowOpaqueLeaf ? { ...options, allowOpaqueLeaf: false } : options;
      const elems = enumerateFiniteValues(t.elem, area, program, elemOptions, visited);
      const setLimit = options?.maxSetElem ?? GRID_SET_ELEM_MAX_CARDINALITY;
      if (elems === null || elems.length > setLimit) return null;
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
      if (t.isRec) {
        return options?.allowOpaqueLeaf ? [{ kind: 'opaque', typeLabel: formatSemType(t) }] : null;
      }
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
      const records = acc.map((fields): CanonValue => ({ kind: 'record', ...(t.name !== undefined ? { typeName: t.name } : {}), fields }));
      const whereClauses = getRecordWhereClauses(t);
      if (t.where === undefined && (whereClauses === undefined || whereClauses.length === 0)) return records;
      const ownerArea = (t.area !== undefined ? program.areas.get(t.area) : undefined) ?? area;
      const filtered: CanonValue[] = [];
      for (const v of records) {
        if (containsOpaqueValue(v)) {
          filtered.push(v);
          continue;
        }
        try {
          let okAll = true;
          if (t.where !== undefined) {
            const ok = evalPureExpr(t.where, new Map(), ownerArea, program, v);
            if (ok.kind !== 'bool' || !ok.value) okAll = false;
          }
          if (okAll && whereClauses !== undefined) {
            for (const wc of whereClauses) {
              const clauseArea = program.areas.get(wc.ownerArea) ?? ownerArea;
              const ok = evalPureExpr(wc.expr, new Map(), clauseArea, program, v);
              if (ok.kind !== 'bool' || !ok.value) {
                okAll = false;
                break;
              }
            }
          }
          if (okAll) filtered.push(v);
        } catch {
          return null;
        }
      }
      return filtered;
    }
    case 'tuple': {
      let acc: CanonValue[][] = [[]];
      for (const elType of t.elems) {
        const elVals = enumerateFiniteValues(elType, area, program, options, visited);
        if (elVals === null || acc.length * elVals.length > maxSize) return null;
        const next: CanonValue[][] = [];
        for (const prefix of acc) {
          for (const val of elVals) {
            next.push([...prefix, val]);
          }
        }
        acc = next;
      }
      return acc.map((elements): CanonValue => ({ kind: 'tuple', elements }));
    }
    case 'union': {
      if (t.isRec) {
        return options?.allowOpaqueLeaf ? [{ kind: 'opaque', typeLabel: formatSemType(t) }] : null;
      }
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
          out.push({ kind: 'union', typeName: t.name, variant, ordinal, args });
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
        if (containsOpaqueValue(v)) {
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
    case 'decimal':
    case 'interval':
    case 'timestamp':
    case 'duration':
    case 'string':
    case 'bytes':
    case 'refined':
    case 'list':
    case 'map':
    case 'atom':
    case 'entity':
    case 'state':
    case 'opaque':
    case 'type_param':
    case 'any_result': {
      if (options?.allowOpaqueLeaf) {
        return [{ kind: 'opaque', typeLabel: formatSemType(t) }];
      }
      return null;
    }
  }
}

function pickIntInRange(min: number, max: number): bigint {
  if (min <= 0 && max >= 0) return 0n;
  if (Number.isFinite(min)) return BigInt(Math.ceil(min));
  if (Number.isFinite(max)) return BigInt(Math.floor(max));
  return 0n;
}

function defaultStringForRefined(t: Extract<SemType, { readonly kind: 'refined' }>): string {
  if (t.format === 'email') return 'a@b.co';
  if (t.format === 'uuid') return '00000000-0000-4000-8000-000000000000';
  if (t.format === 'iso_date') return '2025-01-01';
  if (t.format === 'iana_timezone') return 'UTC';
  if (t.format === 'slug') return 'slug';
  if (t.format === 'https_url') return 'https://api.example.com/v1/chat/completions';
  const len = Number.isFinite(t.min) ? Math.max(0, Math.ceil(t.min)) : 0;
  const ch = t.alphabet === 'digits' ? '0' : 'a';
  return ch.repeat(len);
}

/** Synthesizes a deterministic placeholder `CanonValue` for `type`, or `null` if impossible. */
export function defaultPlaceholderValue(
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  state?: { readonly atoms: ReadonlyMap<string, readonly CanonValue[]> },
  visited: ReadonlySet<SemType> = new Set(),
): CanonValue | null {
  if (visited.has(type)) return null;
  const finite = enumerateFiniteValues(type, area, program, { allowOpaqueLeaf: false, maxSize: 8 });
  if (finite !== null && finite.length > 0) return finite[0]!;
  const nextVisited = new Set(visited);
  nextVisited.add(type);
  if (type.kind === 'refined_alias') {
    const range = extractRefinedIntRange(type);
    if (range !== null) {
      const start = pickIntInRange(range.min, range.max);
      if (range.exact) return { kind: 'int', value: start };
      const whereChain: { readonly expr: typeof type.where; readonly ownerArea: AreaEnv }[] = [];
      let cur: SemType = type;
      const seenAlias = new Set<SemType>();
      while (cur.kind === 'refined_alias' && !seenAlias.has(cur)) {
        seenAlias.add(cur);
        whereChain.push({ expr: cur.where, ownerArea: program.areas.get(cur.area) ?? area });
        cur = cur.base;
      }
      for (let delta = 0n; delta <= 64n; delta++) {
        for (const cand of delta === 0n ? [start] : [start + delta, start - delta]) {
          const num = Number(cand);
          if (num < range.min || num > range.max) continue;
          const v: CanonValue = { kind: 'int', value: cand };
          try {
            const allOk = whereChain.every(w => {
              const ok = evalPureExpr(w.expr, new Map(), w.ownerArea, program, v, 0, { kind: 'bool' });
              return ok.kind === 'bool' && ok.value;
            });
            if (allOk) return v;
          } catch {
            // ignore failing probe
          }
        }
      }
      return { kind: 'int', value: start };
    }
    return defaultPlaceholderValue(type.base, area, program, state, nextVisited);
  }
  const u = unwrapType(type);
  if (u !== type && nextVisited.has(u)) return null;
  nextVisited.add(u);
  switch (u.kind) {
    case 'unit':
      return { kind: 'unit' };
    case 'bool':
      return { kind: 'bool', value: false };
    case 'int':
      return { kind: 'int', value: 0n };
    case 'refined':
      if (u.base === 'int') return { kind: 'int', value: pickIntInRange(u.min, u.max) };
      return { kind: 'string', value: defaultStringForRefined(u) };
    case 'decimal':
      return { kind: 'decimal', mantissa: 0n, scale: u.scale };
    case 'interval': {
      const elem = defaultPlaceholderValue(u.elem, area, program, state, nextVisited);
      return elem !== null ? { kind: 'interval', start: elem, end: elem } : null;
    }
    case 'timestamp':
      return { kind: 'timestamp', ticks: 0n };
    case 'bytes':
      return { kind: 'bytes', value: new Uint8Array(0) };
    case 'duration':
      return { kind: 'duration', ticks: 0n };
    case 'opaque':
      return { kind: 'opaque_val', area: u.area, typeName: u.name, id: 'val#1' };
    case 'tuple': {
      const elements: CanonValue[] = [];
      for (const el of u.elems) {
        const ev = defaultPlaceholderValue(el, area, program, state, nextVisited);
        if (ev === null) return null;
        elements.push(ev);
      }
      return { kind: 'tuple', elements };
    }
    case 'string': {
      const len = type.kind === 'refined' && type.base === 'string' ? Math.max(0, type.min) : 0;
      const ch = type.kind === 'refined' && type.alphabet === 'digits' ? '0' : 'a';
      return { kind: 'string', value: ch.repeat(len) };
    }
    case 'atom':
      return state?.atoms.get(u.name)?.[0] ?? { kind: 'handle', entityKind: u.name, id: 1 };
    case 'option':
      return { kind: 'option', value: null };
    case 'result': {
      const okVal = defaultPlaceholderValue(u.ok, area, program, state, nextVisited);
      return okVal !== null ? { kind: 'result', ok: true, value: okVal } : null;
    }
    case 'list':
      return { kind: 'list', elements: [] };
    case 'set':
      return makeCanonSet([]);
    case 'map':
      return makeCanonMap([]);
    case 'record': {
      const fields: { name: string; value: CanonValue }[] = [];
      for (const [fName, fType] of u.fields) {
        const fv = defaultPlaceholderValue(fType, area, program, state, nextVisited);
        if (fv === null) return null;
        fields.push({ name: fName, value: fv });
      }
      return { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
    }
    case 'union': {
      const first = [...u.variants.entries()][0];
      if (first === undefined) return null;
      const args: CanonValue[] = [];
      for (const at of first[1]) {
        const av = defaultPlaceholderValue(at, area, program, state, nextVisited);
        if (av === null) return null;
        args.push(av);
      }
      return { kind: 'union', typeName: u.name, variant: first[0], ordinal: 0, args };
    }
    default:
      return null;
  }
}
