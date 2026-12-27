import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
import type { RuntimeState } from '../../core/runtime/types.ts';
import { resolveStringSamplePool } from '../../core/string-formats.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { pyIdent } from './codegen/context.ts';

export function serializeSemType(t: SemType, seen: Set<SemType> = new Set()): Record<string, unknown> {
  if (seen.has(t)) {
    const n = t as { readonly area?: string; readonly name?: string };
    return { kind: 'ref', ...(n.area !== undefined ? { area: n.area } : {}), ...(n.name !== undefined ? { name: n.name } : {}) };
  }
  if (t.kind === 'refined_alias') {
    const next = new Set(seen);
    next.add(t);
    return { kind: 'refined_alias', area: t.area, name: t.name, pyName: pyIdent(t.name), base: serializeSemType(t.base, next) };
  }
  const u = unwrapType(t);
  const pyName = 'name' in u && typeof u.name === 'string' ? pyIdent(u.name) : undefined;
  const next = new Set(seen);
  next.add(t);
  next.add(u);
  const mapObj = (entries: Iterable<[string, SemType]>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = serializeSemType(v, next);
    return out;
  };
  switch (u.kind) {
    case 'tuple':
      return { kind: 'tuple', elems: u.elems.map(e => serializeSemType(e, next)) };
    case 'option':
      return { kind: 'option', elem: serializeSemType(u.elem, next), boxed: needsBoxedOption(u.elem) };
    case 'result':
      return { kind: 'result', ok: serializeSemType(u.ok, next), err: serializeSemType(u.err, next) };
    case 'list':
      return { kind: 'list', elem: serializeSemType(u.elem, next), ...(u.lenBounds !== undefined ? { lenBounds: u.lenBounds } : {}) };
    case 'set':
      return { kind: 'set', elem: serializeSemType(u.elem, next) };
    case 'interval':
      return { kind: 'interval', elem: serializeSemType(u.elem, next) };
    case 'decimal':
      return { kind: 'decimal', precision: u.precision, scale: u.scale };
    case 'map':
      return { kind: 'map', key: serializeSemType(u.key, next), value: serializeSemType(u.value, next) };
    case 'record':
      return {
        kind: 'record',
        ...(u.area !== undefined ? { area: u.area } : {}),
        ...(u.name !== undefined ? { name: u.name, pyName } : {}),
        fields: mapObj(u.fields),
      };
    case 'atom':
      return { kind: 'atom', area: u.area, name: u.name, fields: mapObj(u.fields) };
    case 'entity':
      return { kind: 'entity', area: u.area, name: u.name, fields: mapObj([...u.fields].map(([k, f]) => [k, f.type])) };
    case 'enum':
    case 'subset':
    case 'lattice':
      return {
        kind: u.kind,
        area: u.area,
        name: u.name,
        ...(pyName !== undefined ? { pyName } : {}),
        members: [...u.members],
        ...(u.intValues !== undefined ? { intValues: Object.fromEntries(u.intValues) } : {}),
      };
    case 'union': {
      const variants: Record<string, unknown[]> = {};
      for (const [vn, ats] of u.variants) variants[vn] = ats.map(at => serializeSemType(at, next));
      let namedVariants: Record<string, { name: string; type: Record<string, unknown> }[]> | undefined;
      if (u.namedVariants !== undefined && u.namedVariants.size > 0) {
        namedVariants = {};
        for (const [vn, nfs] of u.namedVariants) {
          namedVariants[vn] = nfs.map(nf => ({ name: nf.name, type: serializeSemType(nf.type, next) }));
        }
      }
      return {
        kind: 'union',
        ...(u.area !== undefined ? { area: u.area } : {}),
        name: u.name,
        ...(pyName !== undefined ? { pyName } : {}),
        variants,
        ...(namedVariants !== undefined ? { namedVariants } : {}),
      };
    }
    case 'refined': {
      if (u.base === 'string') {
        const pool = resolveStringSamplePool(u);
        if (pool !== undefined && pool.length > 0) return { ...u, pool: [...pool] };
      }
      return { ...u } as Record<string, unknown>;
    }
    default:
      return { ...u, ...(pyName !== undefined ? { pyName } : {}) } as Record<string, unknown>;
  }
}

export function serializeIrValue(val: unknown): unknown {
  if (typeof val === 'bigint') return { $int: val.toString() };
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(serializeIrValue);
  if (val instanceof Map) return Object.fromEntries([...val].map(([k, v]) => [String(k), serializeIrValue(v)]));
  if (val instanceof Set) return [...val].map(serializeIrValue);
  const rec = val as Record<string, unknown>;
  if (typeof rec['kind'] === 'string' && (rec['fields'] instanceof Map || rec['variants'] instanceof Map)) {
    return serializeSemType(val as SemType);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if ((k === 'type' || k === 'declaredType') && v !== null && typeof v === 'object' && 'kind' in v)
      out[k] = serializeSemType(v as SemType);
    else if (v !== undefined) out[k] = serializeIrValue(v);
  }
  return out;
}

export function canonValToJson(v: CanonValue, semType?: SemType): unknown {
  const u = semType !== undefined ? unwrapType(semType) : undefined;
  switch (v.kind) {
    case 'unit':
      return null;
    case 'bool':
    case 'string':
      return v.value;
    case 'bytes':
      return { $bytes: [...v.value].map(b => b.toString(16).padStart(2, '0')).join('') };
    case 'int':
      return { $int: v.value.toString() };
    case 'decimal':
      return { mantissa: v.mantissa.toString(), scale: v.scale };
    case 'interval': {
      const elT = u?.kind === 'interval' ? u.elem : undefined;
      return { start: canonValToJson(v.start, elT), end: canonValToJson(v.end, elT) };
    }
    case 'timestamp':
    case 'duration':
      return { $int: v.ticks.toString() };
    case 'enum':
      return v.intValue !== undefined ? v.intValue : v.member;
    case 'lattice':
      return v.member;
    case 'handle':
      return `${v.entityKind}#${v.id}`;
    case 'opaque_val':
      return v.id;
    case 'opaque':
      return v.typeLabel;
    case 'option': {
      const elT = u?.kind === 'option' ? u.elem : undefined;
      const boxed = elT !== undefined ? needsBoxedOption(elT) : v.value !== null && (v.value.kind === 'option' || v.value.kind === 'unit');
      if (v.value === null) return boxed ? { tag: 'none' } : null;
      const inner = canonValToJson(v.value, elT);
      return boxed ? { tag: 'some', value: inner } : inner;
    }
    case 'result': {
      const subT = u?.kind === 'result' ? (v.ok ? u.ok : u.err) : undefined;
      return { ok: v.ok, value: canonValToJson(v.value, subT) };
    }
    case 'set':
    case 'list': {
      const elT = u?.kind === 'list' || u?.kind === 'set' ? u.elem : undefined;
      return v.elements.map(e => canonValToJson(e, elT));
    }
    case 'tuple': {
      const elemsT = u?.kind === 'tuple' ? u.elems : undefined;
      return v.elements.map((e, i) => canonValToJson(e, elemsT?.[i]));
    }
    case 'map': {
      const kT = u?.kind === 'map' ? u.key : undefined;
      const vT = u?.kind === 'map' ? u.value : undefined;
      return v.entries.map(e => [canonValToJson(e.key, kT), canonValToJson(e.value, vT)]);
    }
    case 'record': {
      const fTypes = u?.kind === 'record' ? u.fields : undefined;
      return Object.fromEntries(v.fields.map(f => [f.name, canonValToJson(f.value, fTypes?.get(f.name))]));
    }
    case 'union': {
      const argTs = u?.kind === 'union' ? u.variants.get(v.variant) : undefined;
      return { kind: v.variant, args: v.args.map((a, i) => canonValToJson(a, argTs?.[i])) };
    }
  }
}

export function serializeRuntimeStateForPy(rs: RuntimeState, targetArea: AreaEnv, program: ProgramEnv, depth = 0): Record<string, unknown> {
  const atoms: Record<string, string[]> = {};
  const bounds: Record<string, number> = {};
  for (const [k, vals] of rs.atoms) {
    atoms[k] = vals.map(v => (v.kind === 'handle' ? `${v.entityKind}#${v.id}` : `${k}#${String(v)}`));
    bounds[k] = atoms[k]!.length;
  }
  const atomFields: Record<string, Record<string, Record<string, unknown>>> = {};
  for (const [k, rows] of rs.atomFields) {
    const tEntry = targetArea.types.get(k) ?? targetArea.importedTypes.get(k);
    const tU = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
    const fMap = tU?.kind === 'atom' ? tU.fields : undefined;
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, fields] of rows) {
      const rec: Record<string, unknown> = {};
      for (const [fn, fv] of fields) rec[fn] = canonValToJson(fv, fMap?.get(fn));
      out[`${k}#${id}`] = rec;
    }
    if (Object.keys(out).length > 0) atomFields[k] = out;
  }
  const entities: Record<string, Record<string, Record<string, unknown>>> = {};
  const nextEntityIds: Record<string, number> = {};
  for (const [ek, pool] of rs.entities) {
    bounds[ek] = pool.bound;
    nextEntityIds[ek] = pool.nextId;
    const tEntry = targetArea.types.get(ek) ?? targetArea.importedTypes.get(ek);
    const tU = tEntry !== undefined ? unwrapType(tEntry.semType) : undefined;
    const fMap = tU?.kind === 'entity' ? tU.fields : undefined;
    const out: Record<string, Record<string, unknown>> = {};
    for (const [id, fields] of pool.live) {
      const rec: Record<string, unknown> = {};
      for (const [fn, fv] of fields) rec[fn] = canonValToJson(fv, fMap?.get(fn)?.type);
      out[`${ek}#${id}`] = rec;
    }
    entities[ek] = out;
  }
  const state: Record<string, unknown> = {};
  for (const [sn, sv] of rs.state) {
    state[sn] = canonValToJson(sv, targetArea.stateFields.get(sn)?.type);
  }
  let imported: Record<string, unknown> | undefined;
  if (rs.imported !== undefined && depth < 16) {
    imported = {};
    for (const [impName, impState] of rs.imported) {
      const impArea = program.areas.get(impName);
      if (impArea !== undefined) {
        const sub = serializeRuntimeStateForPy(impState, impArea, program, depth + 1);
        const subInit = sub['initialState'] as Record<string, unknown>;
        imported[impName] = {
          ...subInit,
          ...(sub['atomFields'] !== undefined ? { atomFields: sub['atomFields'] } : {}),
          ...(sub['imported'] !== undefined ? { imported: sub['imported'] } : {}),
        };
      }
    }
  }
  return {
    bounds,
    initialState: { atoms, entities, state, nextEntityIds },
    ...(Object.keys(atomFields).length > 0 ? { atomFields } : {}),
    ...(imported !== undefined && Object.keys(imported).length > 0 ? { imported } : {}),
  };
}

export function buildPythonStateMeta(program: ProgramEnv): Record<string, unknown> {
  return Object.fromEntries(
    program.areaOrder.map(a => {
      const entityTypes: Record<string, unknown> = {};
      const atomTypes: Record<string, unknown> = {};
      for (const [, te] of a.types) {
        if (te.area !== a.areaName) continue;
        if (te.semType.kind === 'entity')
          entityTypes[te.name] = {
            pyName: pyIdent(te.name),
            fields: Object.fromEntries([...te.semType.fields].map(([fn, fi]) => [fn, serializeSemType(fi.type)])),
          };
        else if (te.semType.kind === 'atom')
          atomTypes[te.name] = {
            pyName: pyIdent(te.name),
            fields: Object.fromEntries([...te.semType.fields].map(([fn, ft]) => [fn, serializeSemType(ft)])),
          };
      }
      return [
        a.areaName,
        { entityTypes, atomTypes, stateTypes: Object.fromEntries([...a.stateFields].map(([fn, sf]) => [fn, serializeSemType(sf.type)])) },
      ];
    }),
  );
}
