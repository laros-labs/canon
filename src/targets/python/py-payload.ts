import type { ProgramEnv } from '../../core/env.ts';
import type { CanonValue } from '../../core/eval/values.ts';
import { needsBoxedOption } from '../../core/ir/canonical.ts';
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
      return {
        kind: 'union',
        ...(u.area !== undefined ? { area: u.area } : {}),
        name: u.name,
        ...(pyName !== undefined ? { pyName } : {}),
        variants,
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

export function canonValToJson(v: CanonValue): unknown {
  switch (v.kind) {
    case 'unit':
      return null;
    case 'bool':
    case 'string':
      return v.value;
    case 'int':
      return Number(v.value);
    case 'decimal':
      return { mantissa: v.mantissa.toString(), scale: v.scale };
    case 'interval':
      return { start: canonValToJson(v.start), end: canonValToJson(v.end) };
    case 'timestamp':
    case 'duration':
      return Number(v.ticks);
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
    case 'option':
      return v.value === null ? null : canonValToJson(v.value);
    case 'result':
      return { ok: v.ok, value: canonValToJson(v.value) };
    case 'set':
    case 'list':
    case 'tuple':
      return v.elements.map(canonValToJson);
    case 'map':
      return v.entries.map(e => [canonValToJson(e.key), canonValToJson(e.value)]);
    case 'record':
      return Object.fromEntries(v.fields.map(f => [f.name, canonValToJson(f.value)]));
    case 'union':
      return { kind: v.variant, args: v.args.map(canonValToJson) };
  }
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
