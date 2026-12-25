/**
 * Schema-guided outbound argument wrapping for `protocol-adapter.ts` (F10).
 * Wraps typed `entity`/`atom` parameters as `{ $handle: { kind, id } }` refs
 * while keeping plain `String` parameters verbatim even when matching a handle spelling.
 */

import { AdapterDiagnosticError, parseHandleKind, type EntityHandle, type StepHandles } from '../../core/adapter.ts';
import { protocolTranslationAction } from '../../core/runtime/canon_witnesses.rules.canon.ts';
import type { ProtocolChannel } from '../../core/runtime/canon_witnesses.types.canon.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { isEntityHandle, makeTaggedHandleRef, translateOutboundProtocolValue } from './protocol-codec.ts';

function wrapOutboundValueWithType(
  channel: ProtocolChannel,
  val: unknown,
  semType: SemType,
  handles: Pick<StepHandles, 'toReal'>,
  adapterName: string,
): unknown {
  if (val === null || val === undefined) return val;
  const u = unwrapType(semType);
  switch (u.kind) {
    case 'entity':
    case 'atom': {
      if (typeof val === 'string') {
        if (!isEntityHandle(val)) {
          throw new AdapterDiagnosticError('E509', `Subprocess "${adapterName}" expected ${u.name} handle on ${channel}, got "${val}".`);
        }
        if (parseHandleKind(val) !== u.name) {
          throw new AdapterDiagnosticError(
            'E509',
            `Subprocess "${adapterName}" handle kind mismatch on ${channel}: expected "${u.name}", got "${val}".`,
          );
        }
        protocolTranslationAction(channel, 'val_entity_ref', true);
        return makeTaggedHandleRef(u.name, handles.toReal(val as EntityHandle));
      }
      return translateOutboundProtocolValue(channel, val, handles, adapterName);
    }
    case 'string':
    case 'enum':
    case 'subset':
    case 'lattice':
      if (typeof val === 'string') protocolTranslationAction(channel, 'val_plain_string', isEntityHandle(val));
      return val;
    case 'option':
      if (typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        if (rec['tag'] === 'none') return val;
        if (rec['tag'] === 'some' && 'value' in rec) {
          return { tag: 'some', value: wrapOutboundValueWithType(channel, rec['value'], u.elem, handles, adapterName) };
        }
      }
      return wrapOutboundValueWithType(channel, val, u.elem, handles, adapterName);
    case 'list':
      return Array.isArray(val) ? val.map(el => wrapOutboundValueWithType(channel, el, u.elem, handles, adapterName)) : val;
    case 'set':
      if (val instanceof Set) return new Set([...val].map(el => wrapOutboundValueWithType(channel, el, u.elem, handles, adapterName)));
      return Array.isArray(val) ? val.map(el => wrapOutboundValueWithType(channel, el, u.elem, handles, adapterName)) : val;
    case 'tuple':
      return Array.isArray(val)
        ? val.map((el, i) => (u.elems[i] !== undefined ? wrapOutboundValueWithType(channel, el, u.elems[i]!, handles, adapterName) : el))
        : val;
    case 'result':
      if (typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        if (typeof rec['ok'] === 'boolean' && 'value' in rec) {
          protocolTranslationAction(channel, rec['ok'] ? 'val_nested_result_ok' : 'val_nested_result_err', false);
          return { ok: rec['ok'], value: wrapOutboundValueWithType(channel, rec['value'], rec['ok'] ? u.ok : u.err, handles, adapterName) };
        }
      }
      return val;
    case 'record':
      if (typeof val === 'object' && !Array.isArray(val)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          if (v === undefined) continue;
          const ft = u.fields.get(k);
          out[k] =
            ft !== undefined
              ? wrapOutboundValueWithType(channel, v, ft, handles, adapterName)
              : translateOutboundProtocolValue(channel, v, handles, adapterName);
        }
        return out;
      }
      return val;
    case 'map':
      if (val instanceof Map) {
        const out = new Map<unknown, unknown>();
        for (const [k, v] of val) {
          out.set(
            wrapOutboundValueWithType(channel, k, u.key, handles, adapterName),
            wrapOutboundValueWithType(channel, v, u.value, handles, adapterName),
          );
        }
        return out;
      }
      if (Array.isArray(val)) {
        return val.map(entry =>
          Array.isArray(entry) && entry.length === 2
            ? [
                wrapOutboundValueWithType(channel, entry[0], u.key, handles, adapterName),
                wrapOutboundValueWithType(channel, entry[1], u.value, handles, adapterName),
              ]
            : translateOutboundProtocolValue(channel, entry, handles, adapterName),
        );
      }
      return translateOutboundProtocolValue(channel, val, handles, adapterName);
    case 'union':
      if (typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        const variant = rec['kind'];
        if (typeof variant === 'string') {
          const nf = u.namedVariants?.get(variant);
          if (nf !== undefined) {
            const out: Record<string, unknown> = { kind: variant };
            for (const f of nf) {
              if (rec[f.name] !== undefined) out[f.name] = wrapOutboundValueWithType(channel, rec[f.name], f.type, handles, adapterName);
            }
            return out;
          }
          const argTs = u.variants.get(variant);
          if (argTs !== undefined && Array.isArray(rec['args'])) {
            return {
              kind: variant,
              args: rec['args'].map((a, i) =>
                argTs[i] !== undefined ? wrapOutboundValueWithType(channel, a, argTs[i]!, handles, adapterName) : a,
              ),
            };
          }
          if (argTs !== undefined) return { kind: variant };
        }
      }
      return translateOutboundProtocolValue(channel, val, handles, adapterName);
    default:
      return translateOutboundProtocolValue(channel, val, handles, adapterName);
  }
}

/**
 * Schema-guided outbound argument translator for `apply`/`query`.
 * Wraps typed `entity`/`atom` parameters as tagged `{ $handle: { kind, id } }` refs
 * while leaving plain `String` parameters verbatim even when matching a handle spelling.
 */
export function wrapOutboundArgsWithSchemas(
  channel: ProtocolChannel,
  args: Readonly<Record<string, unknown>>,
  schemas: Readonly<Record<string, SemType>> | undefined,
  handles: Pick<StepHandles, 'toReal'>,
  adapterName: string,
): Record<string, unknown> {
  if (schemas === undefined) {
    return translateOutboundProtocolValue(channel, args, handles, adapterName) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    const schema = Object.hasOwn(schemas, k) ? schemas[k] : undefined;
    out[k] =
      schema !== undefined
        ? wrapOutboundValueWithType(channel, v, schema, handles, adapterName)
        : translateOutboundProtocolValue(channel, v, handles, adapterName);
  }
  return out;
}
