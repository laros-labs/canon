/**
 * Strict, non-coercing revival and typed `SemType` validation for Canon witness values.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { parseDecimalFixed } from '../eval/decimal.ts';
import { makeCanonMap, makeCanonSet, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { needsBoxedOption } from '../ir/canonical.ts';
import { canonicalSemanticKey, checkUniqueSemanticMapKeys } from '../ir/wire-plan/defaults.ts';
import { unwrapType, type SemType } from '../types.ts';
import { checkValueMatchesType } from './state.ts';
import type { RuntimeState } from './types.ts';
import { deserializeCanonJsonValue } from './witness-replay.ts';

/** Canonical failure reason returned by typed witness value validation. */
export type WitnessValueFailureReason = 'domain_violation' | 'unknown_handle';

/** Result of reviving and validating one witness value against a declared `SemType`. */
export type WitnessValueResult =
  | { readonly ok: true; readonly value: CanonValue }
  | { readonly ok: false; readonly reason: WitnessValueFailureReason; readonly message: string; readonly path?: string };

/** Options for `validateWitnessValue`. */
export interface ValidateWitnessValueOptions {
  readonly label?: string;
  readonly path?: string;
  readonly stateReader?: StateReaderHooks;
  readonly state?: RuntimeState;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Revives a JSON-serialized witness value strictly according to `semType` (zero implicit coercion). */
export function reviveWitnessValueForType(raw: unknown, semType: SemType, area: AreaEnv, program?: ProgramEnv): CanonValue {
  const revive = (v: unknown, t: SemType): CanonValue => reviveWitnessValueForType(v, t, area, program);
  const val = deserializeCanonJsonValue(raw);
  const u = unwrapType(semType);

  if (u.kind === 'option') {
    if (val === null || val === undefined) return { kind: 'option', value: null };
    if (needsBoxedOption(u.elem) && isPlainObject(val)) {
      if (val['tag'] === 'none') return { kind: 'option', value: null };
      if (val['tag'] === 'some') {
        if (!Object.hasOwn(val, 'value')) throw new Error('Option "some" payload is missing "value".');
        return { kind: 'option', value: revive(val['value'], u.elem) };
      }
    }
    return { kind: 'option', value: revive(val, u.elem) };
  }

  switch (u.kind) {
    case 'unit':
      if (val === null || val === undefined) return { kind: 'unit' };
      throw new Error(`Expected Unit (null/undefined), got ${typeof val}.`);
    case 'bool':
      if (typeof val === 'boolean') return { kind: 'bool', value: val };
      throw new Error(`Expected Bool, got ${typeof val}.`);
    case 'int':
      if (typeof val === 'bigint') return { kind: 'int', value: val };
      if (typeof val === 'number' && Number.isSafeInteger(val)) return { kind: 'int', value: BigInt(val) };
      throw new Error(`Expected Int (bigint or safe integer), got ${typeof val}.`);
    case 'timestamp':
    case 'duration':
      if (typeof val === 'bigint') return { kind: u.kind, ticks: val };
      if (typeof val === 'number' && Number.isSafeInteger(val)) return { kind: u.kind, ticks: BigInt(val) };
      throw new Error(`Expected ${u.kind === 'timestamp' ? 'Timestamp' : 'Duration'} ticks, got ${typeof val}.`);
    case 'decimal': {
      if (typeof val === 'string') return parseDecimalFixed(val, u.precision, u.scale);
      if (isPlainObject(val) && typeof val['$decimal'] === 'string') {
        return parseDecimalFixed(val['$decimal'], u.precision, u.scale);
      }
      throw new Error(`Expected Decimal(${u.precision}, ${u.scale}) string or {"$decimal": ...}, got ${typeof val}.`);
    }
    case 'string':
      if (typeof val === 'string') return { kind: 'string', value: val };
      throw new Error(`Expected String, got ${typeof val}.`);
    case 'enum': {
      if (typeof val !== 'string') throw new Error(`Expected enum ${u.name} string, got ${typeof val}.`);
      const ordinal = u.members.indexOf(val);
      if (ordinal < 0) throw new Error(`Unknown member "${val}" for enum ${u.name}.`);
      const intValue = u.intValues?.get(val);
      return { kind: 'enum', area: u.area, name: u.name, member: val, ordinal, ...(intValue !== undefined ? { intValue } : {}) };
    }
    case 'subset': {
      if (typeof val !== 'string') throw new Error(`Expected subset ${u.name} string, got ${typeof val}.`);
      if (!u.members.includes(val)) throw new Error(`Member "${val}" is not in subset ${u.name}.`);
      const localParent = u.parentEnum.area === area.areaName ? area.types.get(u.parentEnum.name)?.semType : undefined;
      const importedEntry = area.importedTypes.get(u.parentEnum.name);
      const importedParent = importedEntry?.area === u.parentEnum.area ? importedEntry.semType : undefined;
      const pSem = localParent ?? program?.areas.get(u.parentEnum.area)?.types.get(u.parentEnum.name)?.semType ?? importedParent;
      const pMems = pSem?.kind === 'enum' ? pSem.members : u.parentMembers;
      if (pMems === undefined) {
        throw new Error(`Cannot resolve parent enum ${u.parentEnum.area}.${u.parentEnum.name} for subset ${u.name}.`);
      }
      const ordinal = pMems.indexOf(val);
      if (ordinal < 0) throw new Error(`Member "${val}" not found in parent enum ${u.parentEnum.area}.${u.parentEnum.name}.`);
      const intValue = u.intValues?.get(val) ?? (pSem?.kind === 'enum' ? pSem.intValues?.get(val) : undefined);
      return {
        kind: 'enum',
        area: u.parentEnum.area,
        name: u.parentEnum.name,
        member: val,
        ordinal,
        ...(intValue !== undefined ? { intValue } : {}),
      };
    }
    case 'lattice': {
      if (typeof val !== 'string') throw new Error(`Expected lattice ${u.name} string, got ${typeof val}.`);
      const ordinal = u.members.indexOf(val);
      if (ordinal < 0) throw new Error(`Unknown member "${val}" for lattice ${u.name}.`);
      return { kind: 'lattice', area: u.area, name: u.name, member: val, ordinal };
    }
    case 'entity':
    case 'atom': {
      if (typeof val !== 'string') throw new Error(`Expected ${u.kind} ${u.name} handle string, got ${typeof val}.`);
      const m = /^([^#]+)#(\d+)$/.exec(val);
      if (m === null || m[1] !== u.name) throw new Error(`Invalid ${u.kind} handle "${val}" for ${u.name}.`);
      return { kind: 'handle', entityKind: m[1]!, id: Number(m[2]!) };
    }
    case 'opaque':
      if (typeof val !== 'string') throw new Error(`Expected opaque ${u.name} string id, got ${typeof val}.`);
      return { kind: 'opaque_val', area: u.area, typeName: u.name, id: val };
    case 'set': {
      if (!Array.isArray(val)) throw new Error(`Expected set array, got ${typeof val}.`);
      const elements = val.map(item => revive(item, u.elem));
      const seen = new Map<string, number>();
      for (let i = 0; i < elements.length; i++) {
        const sk = canonicalSemanticKey(elements[i]!);
        const prior = seen.get(sk);
        if (prior !== undefined) {
          throw new Error(`Duplicate semantic set element ${sk} at indices [${prior}] and [${i}].`);
        }
        seen.set(sk, i);
      }
      return makeCanonSet(elements);
    }
    case 'list': {
      if (!Array.isArray(val)) throw new Error(`Expected list array, got ${typeof val}.`);
      const elements = val.map(item => revive(item, u.elem));
      return { kind: 'list', elements };
    }
    case 'tuple': {
      if (!Array.isArray(val)) throw new Error(`Expected tuple array, got ${typeof val}.`);
      if (val.length !== u.elems.length) {
        throw new Error(`Expected ${u.elems.length}-tuple, got length ${val.length}.`);
      }
      return { kind: 'tuple', elements: u.elems.map((et, idx) => revive(val[idx], et)) };
    }
    case 'map': {
      let pairs: (readonly [CanonValue, CanonValue])[];
      if (Array.isArray(val)) {
        pairs = val.map(pair => {
          if (!Array.isArray(pair) || pair.length !== 2) {
            throw new Error('Expected Map entry to be a [key, value] 2-element array.');
          }
          return [revive(pair[0], u.key), revive(pair[1], u.value)] as const;
        });
      } else if (isPlainObject(val)) {
        pairs = Object.entries(val).map(([k, v]) => [revive(k, u.key), revive(v, u.value)] as const);
      } else {
        throw new Error(`Expected Map entries array or object, got ${typeof val}.`);
      }
      const dup = checkUniqueSemanticMapKeys(pairs);
      if (!dup.ok) {
        throw new Error(dup.conflict.message);
      }
      return makeCanonMap(pairs.map(([key, value]) => ({ key, value })));
    }
    case 'interval': {
      if (!isPlainObject(val) || !Object.hasOwn(val, 'start') || !Object.hasOwn(val, 'end')) {
        throw new Error('Expected Interval object with "start" and "end".');
      }
      return { kind: 'interval', start: revive(val['start'], u.elem), end: revive(val['end'], u.elem) };
    }
    case 'result': {
      if (!isPlainObject(val) || typeof val['ok'] !== 'boolean' || !Object.hasOwn(val, 'value')) {
        throw new Error('Expected Result object with boolean "ok" and "value".');
      }
      return { kind: 'result', ok: val['ok'], value: revive(val['value'], val['ok'] ? u.ok : u.err) };
    }
    case 'union': {
      if (typeof val === 'string') {
        const paramTypes = u.variants.get(val);
        if (paramTypes === undefined || paramTypes.length > 0) {
          throw new Error(`Invalid nullary variant "${val}" for union ${u.name}.`);
        }
        return { kind: 'union', typeName: u.name, variant: val, ordinal: [...u.variants.keys()].indexOf(val), args: [] };
      }
      if (!isPlainObject(val)) throw new Error(`Expected union ${u.name} value, got ${typeof val}.`);
      const vName =
        typeof val['variant'] === 'string'
          ? val['variant']
          : typeof val['tag'] === 'string'
            ? val['tag']
            : typeof val['kind'] === 'string'
              ? val['kind']
              : '';
      const paramTypes = u.variants.get(vName);
      if (paramTypes === undefined) throw new Error(`Unknown variant "${vName}" for union ${u.name}.`);
      const ordinal = [...u.variants.keys()].indexOf(vName);
      const namedFields = u.namedVariants?.get(vName);
      const rawArgs = val['args'];
      const args =
        namedFields !== undefined && !Array.isArray(rawArgs)
          ? namedFields.map(f => {
              if (!Object.hasOwn(val, f.name)) throw new Error(`Missing field "${f.name}" in union variant ${u.name}.${vName}.`);
              return revive(val[f.name], f.type);
            })
          : paramTypes.map((pt, i) => {
              if (!Array.isArray(rawArgs) || i >= rawArgs.length) {
                throw new Error(`Missing positional arg ${i} in union variant ${u.name}.${vName}.`);
              }
              return revive(rawArgs[i], pt);
            });
      return { kind: 'union', typeName: u.name, variant: vName, ordinal, args };
    }
    case 'record': {
      if (!isPlainObject(val)) throw new Error(`Expected record ${u.name ?? ''} object, got ${typeof val}.`);
      const fields = [...u.fields.entries()].map(([fn, ft]) => {
        if (!Object.hasOwn(val, fn)) throw new Error(`Missing field "${fn}" in record ${u.name ?? ''}.`);
        return { name: fn, value: revive(val[fn], ft) };
      });
      return { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
    }
    case 'refined':
      return revive(val, { kind: u.base });
    case 'never':
      throw new Error('No value inhabits Never.');
    default:
      throw new Error(`Unsupported witness value type "${u.kind}".`);
  }
}

/** Revives and validates a single witness value against `semType` (format, bounds, refinements, liveness). */
export function validateWitnessValue(
  raw: unknown,
  semType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  opts?: ValidateWitnessValueOptions,
): WitnessValueResult {
  const label = opts?.label ?? 'value';
  let value: CanonValue;
  try {
    value = reviveWitnessValueForType(raw, semType, area, program);
  } catch (err) {
    const message = `Invalid witness ${label}: ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, reason: 'domain_violation', message, ...(opts?.path !== undefined ? { path: opts.path } : {}) };
  }
  const chk = checkValueMatchesType(value, semType, area, program, opts?.stateReader, opts?.state);
  if (!chk.ok) {
    const isDangling = chk.message.startsWith('Dangling entity reference');
    return {
      ok: false,
      reason: isDangling ? 'unknown_handle' : 'domain_violation',
      message: `Invalid witness ${label}: ${chk.message}`,
      ...(opts?.path !== undefined ? { path: opts.path } : {}),
    };
  }
  return { ok: true, value };
}
