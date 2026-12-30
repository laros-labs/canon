/**
 * Defensive structural and semantic `CanonValue` validation at the solver trust boundary.
 *
 * Prevents buggy or malicious verification backends from crashing replay with malformed
 * values, spoofing enum areas/ordinals, exceeding atom bounds, or bypassing entity liveness.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { CanonValue, StateReaderHooks } from '../eval/values.ts';
import { checkValueMatchesType } from '../runtime/state.ts';
import type { RuntimeState } from '../runtime/types.ts';
import { unwrapType, type SemType } from '../types.ts';

export type ValueValidationResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

function isObjectRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateEnumLike(
  raw: Record<string, unknown>,
  expectedKind: 'enum' | 'lattice',
  expectedArea: string,
  expectedName: string,
  members: readonly string[],
  allowedMembers?: ReadonlySet<string>,
  intValues?: ReadonlyMap<string, number>,
): ValueValidationResult {
  if (raw['kind'] !== expectedKind) return { ok: false, message: `Expected ${expectedKind} value.` };
  if (typeof raw['member'] !== 'string' || typeof raw['name'] !== 'string' || typeof raw['area'] !== 'string') {
    return { ok: false, message: `Malformed ${expectedKind} value metadata.` };
  }
  if (raw['area'] !== expectedArea || raw['name'] !== expectedName) {
    return { ok: false, message: `Expected ${expectedArea}::${expectedName}, got ${raw['area']}::${raw['name']}.` };
  }
  const expectedOrdinal = members.indexOf(raw['member']);
  if (expectedOrdinal < 0 || (allowedMembers !== undefined && !allowedMembers.has(raw['member']))) {
    return { ok: false, message: `Unknown ${expectedKind} member "${raw['member']}".` };
  }
  if (typeof raw['ordinal'] !== 'number' || raw['ordinal'] !== expectedOrdinal) {
    return { ok: false, message: `Invalid ordinal ${String(raw['ordinal'])} for "${raw['member']}" (expected ${expectedOrdinal}).` };
  }
  if (expectedKind === 'enum') {
    const expectedIntValue = intValues?.get(raw['member']);
    if (raw['intValue'] !== expectedIntValue) {
      return {
        ok: false,
        message: `Invalid intValue ${String(raw['intValue'])} for "${raw['member']}" (expected ${String(expectedIntValue)}).`,
      };
    }
  }
  return { ok: true };
}

function resolveAtomBound(areaName: string, atomName: string, program: ProgramEnv, state?: RuntimeState): number {
  const poolLen = state?.atoms.get(atomName)?.length ?? state?.imported?.get(areaName)?.atoms.get(atomName)?.length;
  if (poolLen !== undefined) return poolLen;
  const entry = program.areas.get(areaName)?.types.get(atomName);
  if (entry?.decl.kind === 'AtomDecl' && entry.decl.bound !== undefined) {
    return Math.max(1, Number(entry.decl.bound.value));
  }
  return 3;
}

function validateHandleValue(
  raw: Record<string, unknown>,
  u: Extract<SemType, { readonly kind: 'atom' | 'entity' }>,
  program: ProgramEnv,
  state: RuntimeState | undefined,
): ValueValidationResult {
  if (raw['kind'] !== 'handle' || typeof raw['entityKind'] !== 'string' || typeof raw['id'] !== 'number') {
    return { ok: false, message: `Malformed handle for ${u.kind} "${u.name}".` };
  }
  if (!Number.isInteger(raw['id']) || raw['id'] < 1 || raw['entityKind'] !== u.name) {
    return { ok: false, message: `Invalid handle ${raw['entityKind']}#${raw['id']} for ${u.name}.` };
  }
  if (u.kind === 'atom') {
    const bound = resolveAtomBound(u.area, u.name, program, state);
    if (raw['id'] > bound) {
      return { ok: false, message: `Atom handle ${u.name}#${raw['id']} exceeds declared bound ${bound}.` };
    }
    return { ok: true };
  }
  if (state === undefined) {
    return { ok: false, message: `Entity handle ${u.name}#${raw['id']} requires a RuntimeState for liveness validation.` };
  }
  const pool = state.entities.get(u.name) ?? state.imported?.get(u.area)?.entities.get(u.name);
  if (pool === undefined || !pool.live.has(raw['id'])) {
    return { ok: false, message: `Entity handle ${u.name}#${raw['id']} is not live in RuntimeState.` };
  }
  return { ok: true };
}

function validateCanonShape(
  val: unknown,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  state?: RuntimeState,
): ValueValidationResult {
  if (!isObjectRecord(val) || typeof val['kind'] !== 'string') {
    return { ok: false, message: 'Witness value is null, undefined, or missing string "kind".' };
  }
  const u = unwrapType(type);
  switch (u.kind) {
    case 'unit':
      return val['kind'] === 'unit' ? { ok: true } : { ok: false, message: 'Expected unit value.' };
    case 'bool':
      return val['kind'] === 'bool' && typeof val['value'] === 'boolean' ? { ok: true } : { ok: false, message: 'Expected bool value.' };
    case 'int':
      return val['kind'] === 'int' && typeof val['value'] === 'bigint' ? { ok: true } : { ok: false, message: 'Expected bigint int value.' };
    case 'string':
      return val['kind'] === 'string' && typeof val['value'] === 'string' ? { ok: true } : { ok: false, message: 'Expected string value.' };
    case 'bytes':
      return val['kind'] === 'bytes' && val['value'] instanceof Uint8Array ? { ok: true } : { ok: false, message: 'Expected Uint8Array bytes value.' };
    case 'decimal':
      return val['kind'] === 'decimal' && typeof val['mantissa'] === 'bigint' && typeof val['scale'] === 'number'
        ? { ok: true }
        : { ok: false, message: 'Expected decimal value.' };
    case 'timestamp':
      return val['kind'] === 'timestamp' && typeof val['ticks'] === 'bigint'
        ? { ok: true }
        : { ok: false, message: 'Expected bigint timestamp value.' };
    case 'duration':
      return val['kind'] === 'duration' && typeof val['ticks'] === 'bigint'
        ? { ok: true }
        : { ok: false, message: 'Expected bigint duration value.' };
    case 'interval': {
      if (val['kind'] !== 'interval') return { ok: false, message: 'Expected interval value.' };
      const s = validateCanonShape(val['start'], u.elem, area, program, state);
      if (!s.ok) return s;
      return validateCanonShape(val['end'], u.elem, area, program, state);
    }
    case 'refined':
      if (u.base === 'int') {
        return val['kind'] === 'int' && typeof val['value'] === 'bigint' ? { ok: true } : { ok: false, message: 'Expected bigint refined int.' };
      }
      return val['kind'] === 'string' && typeof val['value'] === 'string' ? { ok: true } : { ok: false, message: 'Expected string refined value.' };
    case 'enum':
      return validateEnumLike(val, 'enum', u.area, u.name, u.members, undefined, u.intValues);
    case 'lattice':
      return validateEnumLike(val, 'lattice', u.area, u.name, u.members);
    case 'subset': {
      const parent = program.areas.get(u.parentEnum.area)?.types.get(u.parentEnum.name)?.semType;
      const allMembers = u.parentMembers ?? (parent?.kind === 'enum' ? parent.members : u.members);
      const intValues = u.intValues ?? (parent?.kind === 'enum' ? parent.intValues : undefined);
      return validateEnumLike(val, 'enum', u.parentEnum.area, u.parentEnum.name, allMembers, new Set(u.members), intValues);
    }
    case 'atom':
    case 'entity':
      return validateHandleValue(val, u, program, state);
    case 'option':
      if (val['kind'] !== 'option') return { ok: false, message: 'Expected option value.' };
      return val['value'] === null ? { ok: true } : validateCanonShape(val['value'], u.elem, area, program, state);
    case 'result':
      if (val['kind'] !== 'result' || typeof val['ok'] !== 'boolean') return { ok: false, message: 'Expected result value.' };
      return validateCanonShape(val['value'], val['ok'] ? u.ok : u.err, area, program, state);
    case 'list':
    case 'set': {
      if (val['kind'] !== u.kind || !Array.isArray(val['elements'])) return { ok: false, message: `Expected ${u.kind} value.` };
      for (const el of val['elements']) {
        const sub = validateCanonShape(el, u.elem, area, program, state);
        if (!sub.ok) return sub;
      }
      return { ok: true };
    }
    case 'map': {
      if (val['kind'] !== 'map' || !Array.isArray(val['entries'])) return { ok: false, message: 'Expected map value.' };
      for (const entry of val['entries']) {
        if (!isObjectRecord(entry)) return { ok: false, message: 'Malformed map entry.' };
        const k = validateCanonShape(entry['key'], u.key, area, program, state);
        if (!k.ok) return k;
        const v = validateCanonShape(entry['value'], u.value, area, program, state);
        if (!v.ok) return v;
      }
      return { ok: true };
    }
    case 'tuple': {
      if (val['kind'] !== 'tuple' || !Array.isArray(val['elements']) || val['elements'].length !== u.elems.length) {
        return { ok: false, message: 'Malformed tuple value.' };
      }
      for (let i = 0; i < u.elems.length; i++) {
        const sub = validateCanonShape(val['elements'][i], u.elems[i]!, area, program, state);
        if (!sub.ok) return sub;
      }
      return { ok: true };
    }
    case 'record': {
      if (val['kind'] !== 'record' || !Array.isArray(val['fields'])) return { ok: false, message: 'Expected record value.' };
      for (const f of val['fields']) {
        if (!isObjectRecord(f) || typeof f['name'] !== 'string') return { ok: false, message: 'Malformed record field.' };
        const ft = u.fields.get(f['name']);
        if (ft !== undefined) {
          const sub = validateCanonShape(f['value'], ft, area, program, state);
          if (!sub.ok) return sub;
        }
      }
      return { ok: true };
    }
    case 'union': {
      if (val['kind'] !== 'union' || typeof val['variant'] !== 'string' || !Array.isArray(val['args'])) {
        return { ok: false, message: 'Expected union value.' };
      }
      const argTypes = u.variants.get(val['variant']);
      if (argTypes === undefined || argTypes.length !== val['args'].length) {
        return { ok: false, message: `Invalid union variant "${val['variant']}".` };
      }
      for (let i = 0; i < argTypes.length; i++) {
        const sub = validateCanonShape(val['args'][i], argTypes[i]!, area, program, state);
        if (!sub.ok) return sub;
      }
      return { ok: true };
    }
    default:
      return { ok: true };
  }
}

/**
 * Defensively validates an untrusted solver `CanonValue` against `type`, catching any runtime
 * exceptions and enforcing strict scalar types, enum area/ordinal, atom bounds, entity liveness,
 * and `where` refinements.
 */
export function validateRuntimeCanonValue(
  val: unknown,
  type: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  hooks?: StateReaderHooks,
  state?: RuntimeState,
): ValueValidationResult {
  try {
    const shape = validateCanonShape(val, type, area, program, state);
    if (!shape.ok) return shape;
    return checkValueMatchesType(val as CanonValue, type, area, program, hooks, state);
  } catch (err) {
    return { ok: false, message: `Witness value validation threw: ${err instanceof Error ? err.message : String(err)}` };
  }
}
