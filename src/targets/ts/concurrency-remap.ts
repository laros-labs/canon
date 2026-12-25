import type { AreaEnv } from '../../core/env.ts';
import { unwrapType, type SemType } from '../../core/types.ts';

function cloneWithSymbols(src: object, updates: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(src as Record<string, unknown>), ...updates };
  for (const sym of Object.getOwnPropertySymbols(src)) {
    (out as Record<symbol, unknown>)[sym] = (src as Record<symbol, unknown>)[sym];
  }
  return out;
}

function getActionResultType(area: AreaEnv, actionName: string): SemType | undefined {
  const entry = area.callables.get(actionName);
  if (entry === undefined || entry.kind !== 'action') return undefined;
  return entry.errorType.kind !== 'never' ? { kind: 'result', ok: entry.returnType, err: entry.errorType } : entry.returnType;
}

function remapTypedValue(val: unknown, semType: SemType | undefined, remap: ReadonlyMap<string, string>): unknown {
  if (remap.size === 0 || semType === undefined) return val;
  const u = unwrapType(semType);
  switch (u.kind) {
    case 'entity':
      return typeof val === 'string' ? (remap.get(val) ?? val) : val;
    case 'option': {
      if (val === null || val === undefined) return val;
      if (typeof val === 'object' && 'tag' in val && (val as { tag: unknown }).tag === 'some' && 'value' in val) {
        return cloneWithSymbols(val, { value: remapTypedValue((val as { value: unknown }).value, u.elem, remap) });
      }
      return remapTypedValue(val, u.elem, remap);
    }
    case 'result': {
      if (val !== null && typeof val === 'object' && 'ok' in val && 'value' in val) {
        const sub = (val as { ok: unknown }).ok ? u.ok : u.err;
        return cloneWithSymbols(val, { value: remapTypedValue((val as { value: unknown }).value, sub, remap) });
      }
      return remapTypedValue(val, u.ok, remap);
    }
    case 'list':
      return Array.isArray(val) ? val.map(el => remapTypedValue(el, u.elem, remap)) : val;
    case 'set':
      if (val instanceof Set) return new Set([...val].map(el => remapTypedValue(el, u.elem, remap)));
      return Array.isArray(val) ? val.map(el => remapTypedValue(el, u.elem, remap)) : val;
    case 'tuple':
      return Array.isArray(val) ? val.map((el, i) => remapTypedValue(el, u.elems[i], remap)) : val;
    case 'map':
      if (val instanceof Map) {
        const out = new Map<unknown, unknown>();
        for (const [k, v] of val.entries()) out.set(remapTypedValue(k, u.key, remap), remapTypedValue(v, u.value, remap));
        return out;
      }
      if (Array.isArray(val)) {
        return val.map(entry =>
          Array.isArray(entry) && entry.length === 2
            ? [remapTypedValue(entry[0], u.key, remap), remapTypedValue(entry[1], u.value, remap)]
            : entry,
        );
      }
      return val;
    case 'record': {
      if (val === null || typeof val !== 'object') return val;
      const updates: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) updates[k] = remapTypedValue(v, u.fields.get(k), remap);
      return cloneWithSymbols(val, updates);
    }
    case 'union': {
      if (val === null || typeof val !== 'object') return val;
      const rec = val as { readonly kind?: unknown; readonly args?: unknown };
      if (typeof rec.kind === 'string' && Array.isArray(rec.args)) {
        const ats = u.variants.get(rec.kind);
        if (ats !== undefined) {
          return cloneWithSymbols(val, { args: rec.args.map((a, i) => remapTypedValue(a, ats[i], remap)) });
        }
      }
      return val;
    }
    default:
      return val;
  }
}

/**
 * Type-directed remapping of concurrently created `EntityHandle` strings inside an adapter's
 * action outcome, leaving literal `String` values untouched.
 */
export function remapBranchOutcome(val: unknown, area: AreaEnv, actionName: string, remap: ReadonlyMap<string, string>): unknown {
  const resType = getActionResultType(area, actionName);
  if (remap.size === 0 || resType === undefined) return val;
  if (val !== null && typeof val === 'object' && 'result' in val && !Array.isArray(val) && !(val instanceof Map) && !(val instanceof Set)) {
    return cloneWithSymbols(val, { result: remapTypedValue((val as { result: unknown }).result, resType, remap) });
  }
  return remapTypedValue(val, resType, remap);
}
