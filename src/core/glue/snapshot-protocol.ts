/**
 * Pure Core demand-driven partial-snapshot protocol (G09–G11).
 *
 * Re-exports canonical wire codec helpers from `./wire-codec.ts` and consumes every
 * `pub` symbol of `specs/canon_glue/canon_glue_store_driver.canon`.
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { dualFnv1aHex } from '../hash.ts';
import {
  classifyCommitConflict,
  classifyExternBridgeMode,
  classifyReadTicketProgress,
  classifyTurnStep,
  classifyTurnStepCore,
  defaultAttemptPolicy,
  isSliceLoaded,
  isValidReadTicketKind,
  retriesRemaining,
  roundLimitReached,
  sliceProvesAbsence,
} from './canon_glue_store_driver.rules.canon.ts';
import {
  DEFAULT_MAX_FFI_ROUNDS,
  READ_TICKET_KIND_MEMBERS,
  decodeReadTicketKind,
  type AttemptPolicy,
  type ConflictAction,
  type ExternBridgeMode,
  type ReadTicketKind,
  type SliceLoadState,
  type TurnPhaseVerdict,
} from './canon_glue_store_driver.types.canon.ts';
import {
  canonicalJson,
  compareWireValues,
  decodeWireValue,
  encodeWireValue,
  wireKeyId,
  type WireFieldEntry,
  type WireMapEntry,
  type WireValue,
} from './wire-codec.ts';

export {
  DEFAULT_MAX_FFI_ROUNDS,
  canonicalJson,
  classifyCommitConflict,
  classifyExternBridgeMode,
  classifyReadTicketProgress,
  classifyTurnStep,
  classifyTurnStepCore,
  compareWireValues,
  decodeWireValue,
  defaultAttemptPolicy,
  encodeWireValue,
  isSliceLoaded,
  isValidReadTicketKind,
  retriesRemaining,
  roundLimitReached,
  sliceProvesAbsence,
  wireKeyId,
};

export type {
  AttemptPolicy,
  ConflictAction,
  ExternBridgeMode,
  ReadTicketKind,
  SliceLoadState,
  TurnPhaseVerdict,
  WireFieldEntry,
  WireMapEntry,
  WireValue,
};

export const SNAPSHOT_PROTOCOL_VERSION = 1 as const;

const FORBIDDEN_RAW_SQL_KEYS = new Set(['sql', 'rawSql', 'queryText', 'statement', 'statements', 'sqlText']);

export interface WireRow {
  readonly keyId: string;
  readonly handleId: number;
  readonly key: WireValue;
  readonly fields: readonly WireFieldEntry[];
  readonly rowVersion: number;
}

export interface RangeBound {
  readonly op: '>' | '>=' | '<' | '<=';
  readonly value: WireValue;
}

export interface OrderBySpec {
  readonly field: string;
  readonly dir: 'asc' | 'desc';
}

export type ReadTicket =
  | { readonly kind: 'ticket_state_field'; readonly area: string; readonly field: string }
  | { readonly kind: 'ticket_get_by_key'; readonly area: string; readonly entity: string; readonly key: WireValue }
  | {
      readonly kind: 'ticket_index_query';
      readonly area: string;
      readonly entity: string;
      readonly indexName: string;
      readonly eqValues: readonly WireValue[];
      readonly inValues?: readonly WireValue[];
      readonly rangeLower?: { readonly op: '>' | '>='; readonly value: WireValue };
      readonly rangeUpper?: { readonly op: '<' | '<='; readonly value: WireValue };
      readonly orderBy?: readonly OrderBySpec[];
      readonly limit?: number;
    }
  | { readonly kind: 'ticket_list_all'; readonly area: string; readonly entity: string; readonly limit?: number };

export interface LoadedSlice {
  readonly ticketId: string;
  readonly ticket: ReadTicket;
  readonly loadState: SliceLoadState;
  readonly truncated?: boolean;
  readonly stateValue?: WireValue;
  readonly stateVersion?: number;
  readonly rows: readonly WireRow[];
}

export type MutationOp =
  | { readonly op: 'set_state'; readonly area: string; readonly field: string; readonly value: WireValue }
  | {
      readonly op: 'upsert_row';
      readonly area: string;
      readonly entity: string;
      readonly keyId: string;
      readonly handleId: number;
      readonly key: WireValue;
      readonly fields: readonly WireFieldEntry[];
      readonly expectedVersion?: number;
    }
  | {
      readonly op: 'delete_row';
      readonly area: string;
      readonly entity: string;
      readonly keyId: string;
      readonly expectedVersion?: number;
    };

export interface MutationBatch {
  readonly schemaDigest: string;
  readonly attemptId: string;
  readonly ops: readonly MutationOp[];
}

export interface SuppliedExternEntry {
  readonly externKey: string;
  readonly argsDigest: string;
  readonly profile: string;
  readonly result: WireValue;
}

export interface SnapshotEnvelope {
  readonly version: typeof SNAPSHOT_PROTOCOL_VERSION;
  readonly schemaDigest: string;
  readonly area: string;
  readonly operation: string;
  readonly args: readonly WireValue[];
  readonly attemptId: string;
  readonly operationId: string;
  readonly profile: string;
  readonly suppliedExterns: readonly SuppliedExternEntry[];
  readonly loadedSlices: readonly LoadedSlice[];
}

export type TurnOutcome =
  | { readonly status: 'ok'; readonly value: WireValue; readonly createdHandles?: readonly WireValue[] }
  | { readonly status: 'refused'; readonly error: WireValue }
  | { readonly status: 'disabled'; readonly reason: 'requires' | 'bound'; readonly detail: string };

export type TurnResult =
  | { readonly kind: 'need_reads'; readonly tickets: readonly ReadTicket[] }
  | { readonly kind: 'done'; readonly outcome: TurnOutcome; readonly batch: MutationBatch }
  | { readonly kind: 'protocol_failure'; readonly code: string; readonly message: string };

export type SnapshotStepRunner = (envelope: SnapshotEnvelope) => TurnResult;

/** Classifies whether an extern call may participate in a demand-driven bridge step. */
export function classifyExternBridgeModeForCall(opts: {
  readonly hasNativeSyncImpl: boolean;
  readonly argsKnownBeforeLoop: boolean;
  readonly dependsOnRow: boolean;
}): ExternBridgeMode {
  return classifyExternBridgeMode(opts.hasNativeSyncImpl, opts.argsKnownBeforeLoop, opts.dependsOnRow);
}

/** Stable canonical ticket identity independent of raw SQL text. */
export function canonicalTicketId(ticket: ReadTicket): string {
  return `t:${ticket.kind}:${dualFnv1aHex(canonicalJson(ticket))}`;
}

/** Validates a ticket has no raw SQL keys, uses a permitted kind, and has valid fields. */
export function validateTicketStructure(raw: unknown): { ok: true; ticket: ReadTicket } | { ok: false; message: string } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'ReadTicket must be a plain object.' };
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_RAW_SQL_KEYS.has(k)) {
      return { ok: false, message: `ReadTicket forbids raw SQL field "${k}".` };
    }
  }
  const decodedKind = decodeReadTicketKind(obj.kind);
  if (!decodedKind.ok) {
    return {
      ok: false,
      message: `Unsupported ReadTicket kind: ${String(obj.kind)} (expected one of ${READ_TICKET_KIND_MEMBERS.join(', ')}).`,
    };
  }
  const kind = decodedKind.value;
  if (!isValidReadTicketKind(kind)) return { ok: false, message: `Invalid ReadTicket kind: ${kind}.` };
  if (typeof obj.area !== 'string' || obj.area.length === 0) {
    return { ok: false, message: 'ReadTicket.area must be a non-empty string.' };
  }
  switch (kind) {
    case 'ticket_state_field':
      if (typeof obj.field !== 'string' || obj.field.length === 0) {
        return { ok: false, message: 'ticket_state_field.field must be a non-empty string.' };
      }
      return { ok: true, ticket: { kind, area: obj.area, field: obj.field } };
    case 'ticket_get_by_key':
      if (typeof obj.entity !== 'string' || obj.entity.length === 0) {
        return { ok: false, message: 'ticket_get_by_key.entity must be a non-empty string.' };
      }
      try {
        const key = encodeWireValue(decodeWireValue(obj.key));
        return { ok: true, ticket: { kind, area: obj.area, entity: obj.entity, key } };
      } catch (err) {
        return { ok: false, message: `Invalid ticket_get_by_key.key: ${err instanceof Error ? err.message : String(err)}` };
      }
    case 'ticket_index_query': {
      if (typeof obj.entity !== 'string' || obj.entity.length === 0) {
        return { ok: false, message: 'ticket_index_query.entity must be a non-empty string.' };
      }
      if (typeof obj.indexName !== 'string' || obj.indexName.length === 0) {
        return { ok: false, message: 'ticket_index_query.indexName must be a non-empty string.' };
      }
      if (!Array.isArray(obj.eqValues)) {
        return { ok: false, message: 'ticket_index_query.eqValues must be an array.' };
      }
      try {
        const eqValues = obj.eqValues.map(v => encodeWireValue(decodeWireValue(v)));
        const inValues = Array.isArray(obj.inValues) ? obj.inValues.map(v => encodeWireValue(decodeWireValue(v))) : undefined;
        let rangeLower: { readonly op: '>' | '>='; readonly value: WireValue } | undefined;
        if (obj.rangeLower !== undefined) {
          const rl = obj.rangeLower as Record<string, unknown>;
          if (rl?.op !== '>' && rl?.op !== '>=') return { ok: false, message: 'Invalid rangeLower.op.' };
          rangeLower = { op: rl.op, value: encodeWireValue(decodeWireValue(rl.value)) };
        }
        let rangeUpper: { readonly op: '<' | '<='; readonly value: WireValue } | undefined;
        if (obj.rangeUpper !== undefined) {
          const ru = obj.rangeUpper as Record<string, unknown>;
          if (ru?.op !== '<' && ru?.op !== '<=') return { ok: false, message: 'Invalid rangeUpper.op.' };
          rangeUpper = { op: ru.op, value: encodeWireValue(decodeWireValue(ru.value)) };
        }
        let orderBy: OrderBySpec[] | undefined;
        if (obj.orderBy !== undefined) {
          if (!Array.isArray(obj.orderBy)) return { ok: false, message: 'orderBy must be an array.' };
          orderBy = obj.orderBy.map(o => {
            const spec = o as Record<string, unknown>;
            if (typeof spec?.field !== 'string' || (spec.dir !== 'asc' && spec.dir !== 'desc')) {
              throw new Error('orderBy entries require string field and "asc"|"desc" dir.');
            }
            return { field: spec.field, dir: spec.dir };
          });
        }
        let limit: number | undefined;
        if (obj.limit !== undefined) {
          if (typeof obj.limit !== 'number' || !Number.isInteger(obj.limit) || obj.limit < 0) {
            return { ok: false, message: 'limit must be a non-negative integer.' };
          }
          limit = obj.limit;
        }
        return {
          ok: true,
          ticket: {
            kind,
            area: obj.area,
            entity: obj.entity,
            indexName: obj.indexName,
            eqValues,
            ...(inValues !== undefined ? { inValues } : {}),
            ...(rangeLower !== undefined ? { rangeLower } : {}),
            ...(rangeUpper !== undefined ? { rangeUpper } : {}),
            ...(orderBy !== undefined ? { orderBy } : {}),
            ...(limit !== undefined ? { limit } : {}),
          },
        };
      } catch (err) {
        return { ok: false, message: `Invalid ticket_index_query: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    case 'ticket_list_all': {
      if (typeof obj.entity !== 'string' || obj.entity.length === 0) {
        return { ok: false, message: 'ticket_list_all.entity must be a non-empty string.' };
      }
      let limit: number | undefined;
      if (obj.limit !== undefined) {
        if (typeof obj.limit !== 'number' || !Number.isInteger(obj.limit) || obj.limit < 0) {
          return { ok: false, message: 'limit must be a non-negative integer.' };
        }
        limit = obj.limit;
      }
      return { ok: true, ticket: { kind, area: obj.area, entity: obj.entity, ...(limit !== undefined ? { limit } : {}) } };
    }
  }
}

/** Sorts and deduplicates read tickets by canonical identity. */
export function canonicalizeAndDedupTickets(tickets: readonly ReadTicket[]): readonly ReadTicket[] {
  const byId = new Map<string, ReadTicket>();
  for (const t of tickets) {
    const id = canonicalTicketId(t);
    if (!byId.has(id)) byId.set(id, t);
  }
  return [...byId.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, t]) => t);
}

/** Validates that a `SnapshotEnvelope` contains no forbidden raw SQL keys or ghost field names. */
export function validateSnapshotEnvelope(raw: unknown, ghostFields?: ReadonlySet<string>): SnapshotEnvelope {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('SnapshotEnvelope must be an object.');
  }
  const obj = raw as Record<string, unknown>;
  for (const k of Object.keys(obj)) {
    if (FORBIDDEN_RAW_SQL_KEYS.has(k)) throw new Error(`SnapshotEnvelope forbids raw SQL field "${k}".`);
  }
  if (obj.version !== SNAPSHOT_PROTOCOL_VERSION) {
    throw new Error(`Unsupported SnapshotEnvelope version: ${String(obj.version)}.`);
  }
  if (
    typeof obj.schemaDigest !== 'string' ||
    typeof obj.area !== 'string' ||
    typeof obj.operation !== 'string' ||
    typeof obj.attemptId !== 'string' ||
    typeof obj.operationId !== 'string' ||
    typeof obj.profile !== 'string' ||
    !Array.isArray(obj.args) ||
    !Array.isArray(obj.suppliedExterns) ||
    !Array.isArray(obj.loadedSlices)
  ) {
    throw new Error('SnapshotEnvelope missing required metadata or array fields.');
  }
  const args = obj.args.map(v => encodeWireValue(decodeWireValue(v)));
  const loadedSlices: LoadedSlice[] = [];
  for (const s of obj.loadedSlices) {
    const sl = s as Record<string, unknown>;
    const tCheck = validateTicketStructure(sl?.ticket);
    if (!tCheck.ok) throw new Error(`Invalid loadedSlice ticket: ${tCheck.message}`);
    const ls = sl.loadState;
    if (ls !== 'slice_unloaded' && ls !== 'slice_loaded_empty' && ls !== 'slice_missing_row' && ls !== 'slice_loaded_rows') {
      throw new Error(`Invalid SliceLoadState: ${String(ls)}.`);
    }
    if (!isSliceLoaded(ls)) throw new Error('LoadedSlice cannot carry slice_unloaded.');
    const rows = Array.isArray(sl.rows) ? (sl.rows as WireRow[]) : [];
    for (const row of rows) {
      for (const [fname, fval] of row.fields) {
        if (ghostFields?.has(fname)) throw new Error(`Public SnapshotEnvelope forbids ghost field "${fname}".`);
        encodeWireValue(decodeWireValue(fval));
      }
      encodeWireValue(decodeWireValue(row.key));
    }
    if (sl.stateValue !== undefined) encodeWireValue(decodeWireValue(sl.stateValue));
    loadedSlices.push({
      ticketId: canonicalTicketId(tCheck.ticket),
      ticket: tCheck.ticket,
      loadState: ls,
      ...(sl.truncated === true ? { truncated: true } : {}),
      ...(sl.stateValue !== undefined ? { stateValue: sl.stateValue as WireValue } : {}),
      ...(typeof sl.stateVersion === 'number' ? { stateVersion: sl.stateVersion } : {}),
      rows,
    });
  }
  return {
    version: SNAPSHOT_PROTOCOL_VERSION,
    schemaDigest: obj.schemaDigest,
    area: obj.area,
    operation: obj.operation,
    args,
    attemptId: obj.attemptId,
    operationId: obj.operationId,
    profile: obj.profile,
    suppliedExterns: obj.suppliedExterns as SuppliedExternEntry[],
    loadedSlices,
  };
}

/** Encodes a `SnapshotEnvelope` to deterministic canonical JSON after structural validation. */
export function encodeSnapshotEnvelope(env: SnapshotEnvelope, ghostFields?: ReadonlySet<string>): string {
  return canonicalJson(validateSnapshotEnvelope(env, ghostFields));
}

/** Decodes and validates a `SnapshotEnvelope` JSON string. */
export function decodeSnapshotEnvelope(json: string, ghostFields?: ReadonlySet<string>): SnapshotEnvelope {
  return validateSnapshotEnvelope(JSON.parse(json), ghostFields);
}

/** Strictly validates a `TurnResult` object returned by a `SnapshotStepRunner`. */
export function validateTurnResult(raw: unknown): TurnResult {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { kind: 'protocol_failure', code: 'E828', message: 'TurnResult must be an object.' };
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case 'need_reads': {
      if (!Array.isArray(obj.tickets)) {
        return { kind: 'protocol_failure', code: 'E828', message: 'need_reads.tickets must be an array.' };
      }
      const tickets: ReadTicket[] = [];
      for (const t of obj.tickets) {
        const chk = validateTicketStructure(t);
        if (!chk.ok) return { kind: 'protocol_failure', code: 'E828', message: chk.message };
        tickets.push(chk.ticket);
      }
      return { kind: 'need_reads', tickets };
    }
    case 'protocol_failure':
      if (typeof obj.code !== 'string' || typeof obj.message !== 'string') {
        return { kind: 'protocol_failure', code: 'E828', message: 'Malformed protocol_failure result.' };
      }
      return { kind: 'protocol_failure', code: obj.code, message: obj.message };
    case 'done': {
      const outcome = obj.outcome as Record<string, unknown> | undefined;
      const batch = obj.batch as MutationBatch | undefined;
      if (outcome === undefined || batch === undefined || !Array.isArray(batch.ops)) {
        return { kind: 'protocol_failure', code: 'E828', message: 'done requires outcome and batch.ops array.' };
      }
      if (typeof batch.schemaDigest !== 'string' || batch.schemaDigest.length === 0) {
        return { kind: 'protocol_failure', code: 'E828', message: 'MutationBatch requires a non-empty schemaDigest.' };
      }
      if (typeof batch.attemptId !== 'string' || batch.attemptId.length === 0) {
        return { kind: 'protocol_failure', code: 'E828', message: 'MutationBatch requires a non-empty attemptId.' };
      }
      try {
        if (outcome.status === 'ok') {
          encodeWireValue(decodeWireValue(outcome.value));
        } else if (outcome.status === 'refused') {
          encodeWireValue(decodeWireValue(outcome.error));
        } else if (outcome.status !== 'disabled') {
          return { kind: 'protocol_failure', code: 'E828', message: `Invalid outcome status: ${String(outcome.status)}.` };
        }
        for (const op of batch.ops) {
          if (typeof op.area !== 'string' || op.area.length === 0) {
            return { kind: 'protocol_failure', code: 'E828', message: 'MutationOp requires a non-empty area.' };
          }
          if (op.op === 'set_state') encodeWireValue(decodeWireValue(op.value));
          else if (op.op === 'upsert_row') {
            const normKey = encodeWireValue(decodeWireValue(op.key));
            if (typeof op.keyId !== 'string' || op.keyId !== wireKeyId(normKey)) {
              return { kind: 'protocol_failure', code: 'E828', message: `upsert_row keyId does not match canonical key identity.` };
            }
            for (const [, v] of op.fields) encodeWireValue(decodeWireValue(v));
          } else if (op.op !== 'delete_row') {
            return { kind: 'protocol_failure', code: 'E828', message: `Unknown mutation op: ${String((op as { op?: unknown }).op)}.` };
          } else if (typeof op.keyId !== 'string' || op.keyId.length === 0) {
            return { kind: 'protocol_failure', code: 'E828', message: 'delete_row requires a non-empty keyId.' };
          }
        }
      } catch (err) {
        return {
          kind: 'protocol_failure',
          code: 'E828',
          message: `Malformed wire payload: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      return { kind: 'done', outcome: outcome as unknown as TurnOutcome, batch };
    }
    default:
      return { kind: 'protocol_failure', code: 'E828', message: `Unknown TurnResult kind: ${String(obj.kind)}.` };
  }
}

/** Encodes a `TurnResult` as canonical JSON. */
export function encodeTurnResult(res: TurnResult): string {
  return canonicalJson(validateTurnResult(res));
}

/** Decodes and validates a `TurnResult` JSON string. */
export function decodeTurnResult(json: string): TurnResult {
  return validateTurnResult(JSON.parse(json));
}
