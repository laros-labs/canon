/**
 * Tagged wire codec and F02/F10 handle integrity helpers for the JSON-lines
 * subprocess adapter protocol (`protocol-adapter.ts`).
 */

import {
  AdapterDiagnosticError,
  parseHandleKind,
  type EntityHandle,
  type QueryHandles,
  type StepHandles,
} from '../../core/adapter.ts';
import {
  checkProjectionPair,
  protocolTranslationAction,
  resolveProjectionKey,
} from '../../core/runtime/canon_witnesses.rules.canon.ts';
import type {
  ProjectionKeyKind,
  ProtocolChannel,
  ProtocolValueRole,
} from '../../core/runtime/canon_witnesses.types.canon.ts';
import { deserializeCanonJsonValue } from '../../core/runtime/witness-replay.ts';

export { deserializeCanonJsonValue as decodeProtocolValue } from '../../core/runtime/witness-replay.ts';

export interface CreatedHandleRef {
  readonly kind: string;
  readonly realId: string;
  readonly handle: EntityHandle;
}

const HANDLE_RE = /^[A-Za-z_][A-Za-z0-9_]*#[1-9][0-9]*$/;

export const isEntityHandle = (val: unknown): val is EntityHandle =>
  typeof val === 'string' && HANDLE_RE.test(val);

export const createdKey = (kind: string, realId: string): string => `${kind}\0${realId}`;

/** Encodes Canon runtime values for JSON-lines RPC (`bigint` -> `{ $int: "..." }`). */
export function encodeProtocolValue(val: unknown): unknown {
  if (typeof val === 'bigint') return { $int: val.toString() };
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(encodeProtocolValue);
  if (val instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of val) if (v !== undefined) out[String(k)] = encodeProtocolValue(v);
    return out;
  }
  if (val instanceof Set) return [...val].map(encodeProtocolValue);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) if (v !== undefined) out[k] = encodeProtocolValue(v);
  return out;
}

/** Wraps an explicit entity reference using the tagged `{ $handle: { kind, id } }` wire shape. */
export function makeTaggedHandleRef(kind: string, id: string): { readonly $handle: { readonly kind: string; readonly id: string } } {
  return { $handle: { kind, id } };
}

function readTaggedHandleRef(val: unknown, adapterName: string): { readonly kind: string; readonly id: string } | undefined {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return undefined;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length !== 1 || keys[0] !== '$handle') return undefined;
  const ref = rec['$handle'];
  if (ref === null || typeof ref !== 'object' || Array.isArray(ref)) {
    throw new AdapterDiagnosticError('E509', `Subprocess "${adapterName}" malformed $handle reference: ${JSON.stringify(val)}.`);
  }
  const refRec = ref as Record<string, unknown>;
  const kind = refRec['kind'];
  const id = refRec['id'];
  if (typeof kind !== 'string' || typeof id !== 'string') {
    throw new AdapterDiagnosticError('E509', `Subprocess "${adapterName}" malformed $handle reference: ${JSON.stringify(val)}.`);
  }
  return { kind, id };
}

function readResultRole(rec: Record<string, unknown>): ProtocolValueRole | undefined {
  const keys = Object.keys(rec);
  if (keys.length === 2 && typeof rec['ok'] === 'boolean' && 'value' in rec) {
    return rec['ok'] ? 'val_nested_result_ok' : 'val_nested_result_err';
  }
  return undefined;
}

/**
 * Translates outbound protocol values from spec space to wire space.
 * Plain strings are always preserved verbatim (even if matching a handle spelling);
 * only explicit tagged `{ $handle: { kind, id } }` refs are translated.
 */
export function translateOutboundProtocolValue(
  channel: ProtocolChannel,
  val: unknown,
  handles: Pick<StepHandles, 'toReal'>,
  adapterName: string,
): unknown {
  if (typeof val === 'string') {
    const action = protocolTranslationAction(channel, 'val_plain_string', isEntityHandle(val));
    if (action === 'action_preserve_string') return val;
  }
  if (Array.isArray(val)) {
    return val.map(v => translateOutboundProtocolValue(channel, v, handles, adapterName));
  }
  if (val !== null && typeof val === 'object') {
    if (val instanceof Map) {
      const out = new Map<unknown, unknown>();
      for (const [k, v] of val) {
        out.set(translateOutboundProtocolValue(channel, k, handles, adapterName), translateOutboundProtocolValue(channel, v, handles, adapterName));
      }
      return out;
    }
    if (val instanceof Set) {
      return new Set([...val].map(v => translateOutboundProtocolValue(channel, v, handles, adapterName)));
    }
    const ref = readTaggedHandleRef(val, adapterName);
    if (ref !== undefined) {
      protocolTranslationAction(channel, 'val_entity_ref', true);
      if (!isEntityHandle(ref.id)) return makeTaggedHandleRef(ref.kind, ref.id);
      const handleKind = parseHandleKind(ref.id);
      if (handleKind !== ref.kind) {
        throw new AdapterDiagnosticError(
          'E509',
          `Subprocess "${adapterName}" handle ref kind mismatch on ${channel}: declared "${ref.kind}", handle "${ref.id}".`,
        );
      }
      const realId = handles.toReal(ref.id);
      return makeTaggedHandleRef(ref.kind, realId);
    }
    const rec = val as Record<string, unknown>;
    const resultRole = readResultRole(rec);
    if (resultRole !== undefined) {
      protocolTranslationAction(channel, resultRole, false);
      return {
        ok: rec['ok'],
        value: translateOutboundProtocolValue(channel, rec['value'], handles, adapterName),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (v !== undefined) out[k] = translateOutboundProtocolValue(channel, v, handles, adapterName);
    }
    return out;
  }
  return val;
}

/**
 * Translates inbound protocol values from wire space to spec space.
 * Plain strings are always preserved verbatim (even if matching a created realId);
 * only explicit tagged `{ $handle: { kind, id } }` refs are resolved to `EntityHandle`.
 */
export function translateInboundProtocolValue(
  channel: ProtocolChannel,
  val: unknown,
  createdByKind: ReadonlyMap<string, EntityHandle> | undefined,
  handles: Pick<QueryHandles, 'toSpec'>,
  adapterName: string,
): unknown {
  if (typeof val === 'string') {
    const action = protocolTranslationAction(channel, 'val_plain_string', createdByKind !== undefined && createdByKind.size > 0);
    if (action === 'action_preserve_string') return val;
  }
  if (Array.isArray(val)) {
    return val.map(v => translateInboundProtocolValue(channel, v, createdByKind, handles, adapterName));
  }
  if (val !== null && typeof val === 'object') {
    const ref = readTaggedHandleRef(val, adapterName);
    if (ref !== undefined) {
      protocolTranslationAction(channel, 'val_entity_ref', true);
      const resolved = createdByKind?.get(createdKey(ref.kind, ref.id)) ?? handles.toSpec(ref.kind, ref.id);
      if (resolved === undefined) {
        throw new AdapterDiagnosticError(
          'E509',
          `Subprocess "${adapterName}" returned unmapped $handle reference ${ref.kind}("${ref.id}") on ${channel}.`,
        );
      }
      return resolved;
    }
    const rec = val as Record<string, unknown>;
    const resultRole = readResultRole(rec);
    if (resultRole !== undefined) {
      protocolTranslationAction(channel, resultRole, false);
      return {
        ok: rec['ok'],
        value: translateInboundProtocolValue(channel, rec['value'], createdByKind, handles, adapterName),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = translateInboundProtocolValue(channel, v, createdByKind, handles, adapterName);
    }
    return out;
  }
  return val;
}

export function registerCreatedHandles(
  rawCreated: unknown,
  handles: StepHandles,
): { readonly byKind: Map<string, EntityHandle>; readonly list: CreatedHandleRef[] } {
  const byKind = new Map<string, EntityHandle>();
  const list: CreatedHandleRef[] = [];
  const record = (kind: string, realId: string): void => {
    const handle = handles.created(kind, realId);
    byKind.set(createdKey(kind, realId), handle);
    list.push({ kind, realId, handle });
  };
  if (Array.isArray(rawCreated)) {
    for (const item of rawCreated) {
      if (item !== null && typeof item === 'object') {
        const c = item as Record<string, unknown>;
        if (typeof c['kind'] === 'string' && typeof c['realId'] === 'string') {
          record(c['kind'], c['realId']);
        }
      }
    }
  } else if (rawCreated !== null && typeof rawCreated === 'object') {
    for (const [kind, ids] of Object.entries(rawCreated as Record<string, unknown>)) {
      if (Array.isArray(ids)) {
        for (const realId of ids) {
          if (typeof realId === 'string') record(kind, realId);
        }
      }
    }
  }
  return { byKind, list };
}

function tryToReal(handles: QueryHandles, handle: EntityHandle): string | undefined {
  try {
    return handles.toReal(handle);
  } catch {
    return undefined;
  }
}

/**
 * Validates and decodes projected entity pools using Core's `resolveProjectionKey`
 * and `checkProjectionPair`, rejecting unknown IDs, ambiguous dual-mapped keys,
 * and duplicate canonical handles within the same entity kind before insertion.
 */
export function decodeProjectedEntities(
  rawEntities: Record<string, Record<string, unknown>>,
  handles: QueryHandles,
  adapterName: string,
): Record<string, ReadonlyMap<EntityHandle, unknown>> {
  const entities: Record<string, ReadonlyMap<EntityHandle, unknown>> = {};
  for (const [kind, rows] of Object.entries(rawEntities)) {
    const m = new Map<EntityHandle, unknown>();
    const seen = new Map<EntityHandle, ProjectionKeyKind>();
    if (rows !== null && typeof rows === 'object') {
      for (const [rid, row] of Object.entries(rows)) {
        const dbTarget = handles.toSpec(kind, rid);
        const isKnownDbId = dbTarget !== undefined;
        const isHandleSyntax = isEntityHandle(rid) && parseHandleKind(rid) === kind;
        const isKnownHandle = isHandleSyntax && tryToReal(handles, rid as EntityHandle) !== undefined;
        const sameTargetHandle = isKnownDbId && isKnownHandle && dbTarget === rid;
        const keyKind = resolveProjectionKey(isKnownDbId, isKnownHandle, sameTargetHandle);
        const singleVerdict = checkProjectionPair(true, keyKind, keyKind, false);
        if (singleVerdict === 'proj_reject_ambiguous_key') {
          throw new AdapterDiagnosticError(
            'E509',
            `Subprocess "${adapterName}" projected ambiguous dual-mapped ${kind} key "${rid}".`,
          );
        }
        if (singleVerdict === 'proj_reject_unknown_id') {
          throw new AdapterDiagnosticError(
            'E509',
            `Subprocess "${adapterName}" projected unexpected unmapped ${kind} row "${rid}".`,
          );
        }
        const h: EntityHandle = keyKind === 'proj_key_handle' ? (rid as EntityHandle) : dbTarget!;
        const prevKeyKind = seen.get(h);
        if (prevKeyKind !== undefined) {
          const pairVerdict = checkProjectionPair(true, prevKeyKind, keyKind, true);
          if (pairVerdict === 'proj_reject_duplicate_canonical_id') {
            throw new AdapterDiagnosticError(
              'E509',
              `Subprocess "${adapterName}" projected duplicate canonical ${kind} handle "${h}" (key "${rid}").`,
            );
          }
          if (pairVerdict !== 'proj_accept') {
            throw new AdapterDiagnosticError(
              'E509',
              `Subprocess "${adapterName}" rejected ${kind} projection key "${rid}": ${pairVerdict}.`,
            );
          }
        }
        seen.set(h, keyKind);
        m.set(h, translateInboundProtocolValue('proto_projection', deserializeCanonJsonValue(row), undefined, handles, adapterName));
      }
    }
    entities[kind] = m;
  }
  return entities;
}
