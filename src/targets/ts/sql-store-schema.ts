/**
 * Portable SQL schema planner, parameterized read resolver, mutation applier,
 * and built-in `node:sqlite` (`DatabaseSync`) adapter for Canon store drivers.
 *
 * Never accepts raw SQL text from `SnapshotEnvelope` or `ReadTicket`:
 * every query and mutation is generated from validated `SqlStorePlan` descriptors
 * and executed strictly via parameterized prepared statements.
 * Zero `Bun.*` globals.
 */

import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { AreaEnv } from '../../core/env.ts';
import { READ_TICKET_KIND_MEMBERS } from '../../core/glue/canon_glue_store_driver.types.canon.ts';
import {
  canonicalJson,
  canonicalTicketId,
  compareWireValues,
  decodeWireValue,
  encodeWireValue,
  validateTicketStructure,
  wireKeyId,
  type LoadedSlice,
  type MutationBatch,
  type ReadTicket,
  type TurnOutcome,
  type WireRow,
  type WireValue,
} from '../../core/glue/snapshot-protocol.ts';
import { dualFnv1aHex } from '../../core/hash.ts';
import type { EntityIndexInfo } from '../../core/types-core.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import type { StoreAreaPlan, StoreEntityPlan } from './codegen/store-types.ts';

export type SqlParam = string | number | bigint | Uint8Array | null;

export interface SqlStatement {
  get(...params: SqlParam[]): Record<string, unknown> | undefined;
  all(...params: SqlParam[]): readonly Record<string, unknown>[];
  run(...params: SqlParam[]): { readonly changes: number | bigint; readonly lastInsertRowid: number | bigint };
}

export interface SqlAdapter {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  beginImmediate(): void;
  commit(): void;
  rollback(): void;
  savepoint(name: string): void;
  releaseSavepoint(name: string): void;
  rollbackToSavepoint(name: string): void;
  isSerializationConflict(err: unknown): boolean;
  isCommitUncertain(err: unknown): boolean;
}

export class SqlConflictError extends Error {
  readonly code = 'SQL_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'SqlConflictError';
  }
}

export class SqlUncertainCommitError extends Error {
  readonly code = 'SQL_COMMIT_UNCERTAIN';
  constructor(message: string) {
    super(message);
    this.name = 'SqlUncertainCommitError';
  }
}

export interface SqlEntityPlan {
  readonly area: string;
  readonly name: string;
  readonly tableName: string;
  readonly keyField: string;
  readonly keyType: SemType;
  readonly physicalFields: readonly string[];
  readonly indexes: readonly EntityIndexInfo[];
}

export interface SqlStorePlan {
  readonly areaName: string;
  readonly schemaDigest: string;
  readonly stateFields: readonly string[];
  readonly entities: readonly SqlEntityPlan[];
  readonly entitiesByName: ReadonlyMap<string, SqlEntityPlan>;
}

export interface OperationReceipt {
  readonly operationId: string;
  readonly area: string;
  readonly operation: string;
  readonly attemptId: string;
  readonly schemaDigest: string;
  readonly requestFingerprint: string;
  readonly outcome: TurnOutcome;
  readonly batch: MutationBatch;
  readonly committedAt: string;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_');
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleaned)) {
    throw new Error(`Invalid SQL identifier derived from "${raw}".`);
  }
  return cleaned;
}

export function entityTableName(areaName: string, entityName: string): string {
  return `canon_${sanitizeIdent(areaName)}_${sanitizeIdent(entityName)}`;
}

export function indexColumnName(field: string): string {
  return `idx_${sanitizeIdent(field)}`;
}

/** Converts a generated TS `StoreAreaPlan` into a portable `SqlStorePlan`. */
export function sqlStorePlanFromStoreAreaPlan(plan: StoreAreaPlan): SqlStorePlan {
  const entities: SqlEntityPlan[] = plan.entities.map((e: StoreEntityPlan) => ({
    area: e.area,
    name: e.name,
    tableName: entityTableName(e.area, e.name),
    keyField: e.keyField,
    keyType: e.keyType,
    physicalFields: e.physicalFields.map(f => f.name),
    indexes: e.indexes,
  }));
  const stateFields = plan.physicalStateFields.map(f => f.name).sort();
  const schemaDigest = dualFnv1aHex(
    canonicalJson({
      area: plan.area.areaName,
      stateFields,
      entities: entities
        .map(e => ({ name: e.name, keyField: e.keyField, physicalFields: [...e.physicalFields].sort(), indexes: e.indexes }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }),
  );
  return {
    areaName: plan.area.areaName,
    schemaDigest,
    stateFields,
    entities,
    entitiesByName: new Map(entities.map(e => [e.name, e] as const)),
  };
}

/** Converts a checked Canon `AreaEnv` directly into a `SqlStorePlan`. */
export function sqlStorePlanFromAreaEnv(area: AreaEnv): SqlStorePlan {
  const entities: SqlEntityPlan[] = [];
  for (const t of area.types.values()) {
    const u = unwrapType(t.semType);
    if (u.kind !== 'entity' || t.area !== area.areaName) continue;
    const physicalFields: string[] = [];
    for (const [fname, fInfo] of u.fields) {
      if (fInfo.isGhost !== true) physicalFields.push(fname);
    }
    const keyField = u.keyField ?? 'id';
    const keyType = u.fields.get(keyField)?.type ?? { kind: 'string' };
    entities.push({
      area: area.areaName,
      name: u.name,
      tableName: entityTableName(area.areaName, u.name),
      keyField,
      keyType,
      physicalFields: physicalFields.sort(),
      indexes: u.indexes ?? [],
    });
  }
  const stateFields: string[] = [];
  for (const sf of area.stateFields.values()) {
    if (sf.isGhost !== true) stateFields.push(sf.name);
  }
  stateFields.sort();
  const schemaDigest = dualFnv1aHex(
    canonicalJson({
      area: area.areaName,
      stateFields,
      entities: entities
        .map(e => ({ name: e.name, keyField: e.keyField, physicalFields: e.physicalFields, indexes: e.indexes }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }),
  );
  return { areaName: area.areaName, schemaDigest, stateFields, entities, entitiesByName: new Map(entities.map(e => [e.name, e] as const)) };
}

/** Wraps a `node:sqlite` `DatabaseSync` instance into a portable `SqlAdapter`. */
export function createSqliteAdapter(db: DatabaseSync): SqlAdapter {
  return {
    exec: sql => {
      db.exec(sql);
    },
    prepare: sql => {
      const stmt = db.prepare(sql);
      return {
        get: (...params) => stmt.get(...(params as SQLInputValue[])) as Record<string, unknown> | undefined,
        all: (...params) => stmt.all(...(params as SQLInputValue[])) as readonly Record<string, unknown>[],
        run: (...params) => stmt.run(...(params as SQLInputValue[])),
      };
    },
    beginImmediate: () => {
      db.exec('BEGIN IMMEDIATE');
    },
    commit: () => {
      db.exec('COMMIT');
    },
    rollback: () => {
      db.exec('ROLLBACK');
    },
    savepoint: name => {
      db.exec(`SAVEPOINT ${sanitizeIdent(name)}`);
    },
    releaseSavepoint: name => {
      db.exec(`RELEASE SAVEPOINT ${sanitizeIdent(name)}`);
    },
    rollbackToSavepoint: name => {
      db.exec(`ROLLBACK TO SAVEPOINT ${sanitizeIdent(name)}`);
    },
    isSerializationConflict: err => {
      if (err instanceof SqlConflictError) return true;
      const msg = err instanceof Error ? err.message : String(err);
      return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|serialization|conflict/i.test(msg);
    },
    isCommitUncertain: err => err instanceof SqlUncertainCommitError,
  };
}

/** Emits portable SQL DDL statements for state, entity tables, secondary indexes, and operation receipts. */
export function generateSqlSchemaDdl(plan: SqlStorePlan): readonly string[] {
  const ddl: string[] = [
    `CREATE TABLE IF NOT EXISTS __canon_state (
      area TEXT NOT NULL,
      field_name TEXT NOT NULL,
      value_json TEXT NOT NULL,
      row_version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (area, field_name)
    )`,
    `CREATE TABLE IF NOT EXISTS canon_operation_receipts (
      operation_id TEXT PRIMARY KEY,
      area TEXT NOT NULL,
      operation TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      schema_digest TEXT NOT NULL,
      request_fingerprint TEXT NOT NULL DEFAULT '',
      outcome_json TEXT NOT NULL,
      batch_json TEXT NOT NULL,
      committed_at TEXT NOT NULL
    )`,
  ];
  for (const e of plan.entities) {
    const indexedFields = new Set<string>();
    for (const idx of e.indexes) {
      for (const f of idx.fields) indexedFields.add(f);
    }
    const extraCols = [...indexedFields].sort().map(f => `, ${indexColumnName(f)} TEXT`);
    ddl.push(
      `CREATE TABLE IF NOT EXISTS ${e.tableName} (
        key_id TEXT PRIMARY KEY,
        handle_id INTEGER NOT NULL,
        key_json TEXT NOT NULL,
        row_json TEXT NOT NULL,
        row_version INTEGER NOT NULL DEFAULT 1${extraCols.join('')}
      )`,
    );
    for (const idx of e.indexes) {
      const cols = idx.fields.map(f => indexColumnName(f)).join(', ');
      const unique = idx.kind === 'unique' ? 'UNIQUE ' : '';
      const idxSqlName = `${e.tableName}_${sanitizeIdent(idx.name)}`;
      ddl.push(`CREATE ${unique}INDEX IF NOT EXISTS ${idxSqlName} ON ${e.tableName} (${cols})`);
    }
  }
  return ddl;
}

/** Initializes all SQL tables and indexes for `plan` on `adapter`. */
export function initializeSqlSchema(adapter: SqlAdapter, plan: SqlStorePlan): void {
  for (const stmt of generateSqlSchemaDdl(plan)) adapter.exec(stmt);
}

/** Canonical text representation for secondary index equality/IN SQL predicates. */
export function encodeIndexTextValue(val: WireValue): string {
  return canonicalJson(val);
}

function parseStoredWireRow(raw: Record<string, unknown>): WireRow {
  const key = JSON.parse(String(raw.key_json)) as WireValue;
  const fields = JSON.parse(String(raw.row_json)) as readonly (readonly [string, WireValue])[];
  decodeWireValue(key);
  for (const [, v] of fields) decodeWireValue(v);
  return { keyId: String(raw.key_id), handleId: Number(raw.handle_id), key, fields, rowVersion: Number(raw.row_version) };
}

function extractRowFieldValue(row: WireRow, field: string): WireValue | undefined {
  for (const [k, v] of row.fields) {
    if (k === field) return v;
  }
  return undefined;
}

/** Validates a `ReadTicket` against `SqlStorePlan` descriptors before any SQL query runs. */
export function validateReadTicketForPlan(
  rawTicket: ReadTicket,
  plan: SqlStorePlan,
): { ok: true; ticket: ReadTicket } | { ok: false; message: string } {
  const structural = validateTicketStructure(rawTicket);
  if (!structural.ok) return structural;
  const ticket = structural.ticket;
  if (!READ_TICKET_KIND_MEMBERS.includes(ticket.kind)) {
    return { ok: false, message: `Unsupported ReadTicket kind "${String(ticket.kind)}".` };
  }
  if (ticket.area !== plan.areaName) {
    return { ok: false, message: `ReadTicket area "${ticket.area}" does not match plan area "${plan.areaName}".` };
  }
  switch (ticket.kind) {
    case 'ticket_state_field':
      if (!plan.stateFields.includes(ticket.field)) {
        return { ok: false, message: `Unknown state field "${ticket.field}" in area "${plan.areaName}".` };
      }
      return { ok: true, ticket };
    case 'ticket_get_by_key':
    case 'ticket_list_all':
      if (!plan.entitiesByName.has(ticket.entity)) {
        return { ok: false, message: `Unknown entity "${ticket.entity}" in area "${plan.areaName}".` };
      }
      return { ok: true, ticket };
    case 'ticket_index_query': {
      const entity = plan.entitiesByName.get(ticket.entity);
      if (entity === undefined) {
        return { ok: false, message: `Unknown entity "${ticket.entity}" in area "${plan.areaName}".` };
      }
      const idx = entity.indexes.find(i => i.name === ticket.indexName);
      if (idx === undefined) {
        return { ok: false, message: `Unknown index "${ticket.indexName}" on entity "${ticket.entity}".` };
      }
      if (ticket.eqValues.length > idx.fields.length) {
        return {
          ok: false,
          message: `Index "${ticket.indexName}" expects at most ${idx.fields.length} equality prefix values, got ${ticket.eqValues.length}.`,
        };
      }
      const hasFollowup = ticket.inValues !== undefined || ticket.rangeLower !== undefined || ticket.rangeUpper !== undefined;
      if (hasFollowup && ticket.eqValues.length >= idx.fields.length) {
        return { ok: false, message: `Index "${ticket.indexName}" has no trailing column for IN/range predicate.` };
      }
      if (ticket.orderBy !== undefined) {
        for (const o of ticket.orderBy) {
          if (!entity.physicalFields.includes(o.field)) {
            return { ok: false, message: `Unknown orderBy field "${o.field}" on entity "${ticket.entity}".` };
          }
        }
      }
      return { ok: true, ticket };
    }
  }
}

/** Resolves a validated `ReadTicket` via parameterized prepared statements inside the active SQL transaction. */
export function resolveReadTicket(adapter: SqlAdapter, plan: SqlStorePlan, rawTicket: ReadTicket): LoadedSlice {
  const checked = validateReadTicketForPlan(rawTicket, plan);
  if (!checked.ok) throw new Error(`E828: ${checked.message}`);
  const ticket = checked.ticket;
  const ticketId = canonicalTicketId(ticket);

  switch (ticket.kind) {
    case 'ticket_state_field': {
      const row = adapter
        .prepare('SELECT value_json, row_version FROM __canon_state WHERE area = ? AND field_name = ?')
        .get(ticket.area, ticket.field);
      if (row === undefined) {
        return { ticketId, ticket, loadState: 'slice_missing_row', rows: [] };
      }
      const stateValue = JSON.parse(String(row.value_json)) as WireValue;
      decodeWireValue(stateValue);
      return { ticketId, ticket, loadState: 'slice_loaded_rows', stateValue, stateVersion: Number(row.row_version), rows: [] };
    }
    case 'ticket_get_by_key': {
      const entity = plan.entitiesByName.get(ticket.entity)!;
      const keyId = wireKeyId(ticket.key);
      const row = adapter
        .prepare(`SELECT key_id, handle_id, key_json, row_json, row_version FROM ${entity.tableName} WHERE key_id = ?`)
        .get(keyId);
      if (row === undefined) {
        return { ticketId, ticket, loadState: 'slice_missing_row', rows: [] };
      }
      return { ticketId, ticket, loadState: 'slice_loaded_rows', rows: [parseStoredWireRow(row)] };
    }
    case 'ticket_list_all': {
      const entity = plan.entitiesByName.get(ticket.entity)!;
      const rawRows = adapter
        .prepare(`SELECT key_id, handle_id, key_json, row_json, row_version FROM ${entity.tableName} ORDER BY handle_id ASC, key_id ASC`)
        .all();
      const rows = rawRows.map(parseStoredWireRow);
      if (ticket.limit !== undefined && rows.length > ticket.limit) {
        return { ticketId, ticket, loadState: 'slice_loaded_rows', truncated: true, rows: rows.slice(0, ticket.limit) };
      }
      if (rows.length === 0) return { ticketId, ticket, loadState: 'slice_loaded_empty', rows: [] };
      return { ticketId, ticket, loadState: 'slice_loaded_rows', rows };
    }
    case 'ticket_index_query': {
      const entity = plan.entitiesByName.get(ticket.entity)!;
      const idx = entity.indexes.find(i => i.name === ticket.indexName)!;
      const whereParts: string[] = [];
      const params: SqlParam[] = [];
      for (let i = 0; i < ticket.eqValues.length; i++) {
        whereParts.push(`${indexColumnName(idx.fields[i]!)} = ?`);
        params.push(encodeIndexTextValue(ticket.eqValues[i]!));
      }
      const nextCol = idx.fields[ticket.eqValues.length];
      if (nextCol !== undefined && ticket.inValues !== undefined) {
        if (ticket.inValues.length === 0) {
          return { ticketId, ticket, loadState: 'slice_loaded_empty', rows: [] };
        }
        const placeholders = ticket.inValues.map(() => '?').join(', ');
        whereParts.push(`${indexColumnName(nextCol)} IN (${placeholders})`);
        for (const v of ticket.inValues) params.push(encodeIndexTextValue(v));
      }
      const whereClause = whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
      const rawRows = adapter
        .prepare(`SELECT key_id, handle_id, key_json, row_json, row_version FROM ${entity.tableName}${whereClause} ORDER BY key_id ASC`)
        .all(...params);
      let rows = rawRows.map(parseStoredWireRow);

      // Exact canonical value comparison for range bounds (handles arbitrary bigint & Decimal(p, s) precisely).
      if (nextCol !== undefined && (ticket.rangeLower !== undefined || ticket.rangeUpper !== undefined)) {
        rows = rows.filter(r => {
          const fv = extractRowFieldValue(r, nextCol);
          if (fv === undefined) return false;
          if (ticket.rangeLower !== undefined) {
            const cmp = compareWireValues(fv, ticket.rangeLower.value);
            if (ticket.rangeLower.op === '>' ? cmp <= 0 : cmp < 0) return false;
          }
          if (ticket.rangeUpper !== undefined) {
            const cmp = compareWireValues(fv, ticket.rangeUpper.value);
            if (ticket.rangeUpper.op === '<' ? cmp >= 0 : cmp > 0) return false;
          }
          return true;
        });
      }

      if (ticket.orderBy !== undefined && ticket.orderBy.length > 0) {
        rows.sort((a, b) => {
          for (const spec of ticket.orderBy!) {
            const av = extractRowFieldValue(a, spec.field);
            const bv = extractRowFieldValue(b, spec.field);
            if (av === undefined && bv === undefined) continue;
            if (av === undefined) return spec.dir === 'asc' ? -1 : 1;
            if (bv === undefined) return spec.dir === 'asc' ? 1 : -1;
            const cmp = compareWireValues(av, bv);
            if (cmp !== 0) return spec.dir === 'asc' ? cmp : (-cmp as -1 | 1);
          }
          return a.keyId < b.keyId ? -1 : a.keyId > b.keyId ? 1 : 0;
        });
      }

      if (ticket.limit !== undefined && rows.length > ticket.limit) {
        return { ticketId, ticket, loadState: 'slice_loaded_rows', truncated: true, rows: rows.slice(0, ticket.limit) };
      }
      if (rows.length === 0) return { ticketId, ticket, loadState: 'slice_loaded_empty', rows: [] };
      return { ticketId, ticket, loadState: 'slice_loaded_rows', rows };
    }
  }
}

/** Verifies every loaded slice still matches the live DB inside the tx (detecting updates, deletes, and phantom inserts). */
export function verifyLoadedSlicesFresh(adapter: SqlAdapter, plan: SqlStorePlan, slices: readonly LoadedSlice[]): void {
  for (const prev of slices) {
    if (prev.truncated === true) continue;
    const current = resolveReadTicket(adapter, plan, prev.ticket);
    if (current.loadState !== prev.loadState) {
      throw new SqlConflictError(`Concurrent modification detected on slice ${prev.ticketId} (load state changed).`);
    }
    if (prev.ticket.kind === 'ticket_state_field') {
      if ((prev.stateVersion ?? 0) !== (current.stateVersion ?? 0)) {
        throw new SqlConflictError(`Concurrent modification detected on state field "${prev.ticket.field}".`);
      }
      continue;
    }
    if (prev.rows.length !== current.rows.length) {
      throw new SqlConflictError(`Concurrent phantom insert/delete detected on slice ${prev.ticketId}.`);
    }
    for (let i = 0; i < prev.rows.length; i++) {
      if (prev.rows[i]!.keyId !== current.rows[i]!.keyId || prev.rows[i]!.rowVersion !== current.rows[i]!.rowVersion) {
        throw new SqlConflictError(`Concurrent row update detected on slice ${prev.ticketId} (${prev.rows[i]!.keyId}).`);
      }
    }
  }
}

/** Applies a normalized `MutationBatch` inside the active SQL transaction using parameterized statements. */
export function applyMutationBatch(adapter: SqlAdapter, plan: SqlStorePlan, batch: MutationBatch): void {
  for (const op of batch.ops) {
    switch (op.op) {
      case 'set_state': {
        if (!plan.stateFields.includes(op.field)) {
          throw new Error(`MutationBatch targets unknown state field "${op.field}".`);
        }
        const valueJson = canonicalJson(op.value);
        adapter
          .prepare(
            `INSERT INTO __canon_state (area, field_name, value_json, row_version)
             VALUES (?, ?, ?, 1)
             ON CONFLICT(area, field_name) DO UPDATE SET
               value_json = excluded.value_json,
               row_version = __canon_state.row_version + 1`,
          )
          .run(op.area, op.field, valueJson);
        break;
      }
      case 'upsert_row': {
        const entity = plan.entitiesByName.get(op.entity);
        if (entity === undefined) throw new Error(`MutationBatch targets unknown entity "${op.entity}".`);
        const indexedFields = new Set<string>();
        for (const idx of entity.indexes) {
          for (const f of idx.fields) indexedFields.add(f);
        }
        const sortedIdxCols = [...indexedFields].sort();
        const fieldMap = new Map(op.fields);
        const colNames = ['key_id', 'handle_id', 'key_json', 'row_json', 'row_version', ...sortedIdxCols.map(indexColumnName)];
        const placeholders = colNames.map(() => '?').join(', ');
        const updates = [
          'handle_id = excluded.handle_id',
          'key_json = excluded.key_json',
          'row_json = excluded.row_json',
          `row_version = ${entity.tableName}.row_version + 1`,
          ...sortedIdxCols.map(f => `${indexColumnName(f)} = excluded.${indexColumnName(f)}`),
        ].join(', ');
        const idxVals: SqlParam[] = sortedIdxCols.map(f => {
          const v = fieldMap.get(f);
          return v !== undefined ? encodeIndexTextValue(v) : null;
        });
        if (op.expectedVersion !== undefined) {
          const cur = adapter.prepare(`SELECT row_version FROM ${entity.tableName} WHERE key_id = ?`).get(op.keyId);
          if (cur === undefined || Number(cur.row_version) !== op.expectedVersion) {
            throw new SqlConflictError(`Row version mismatch updating ${entity.name} (${op.keyId}).`);
          }
        }
        adapter
          .prepare(
            `INSERT INTO ${entity.tableName} (${colNames.join(', ')}) VALUES (${placeholders})
             ON CONFLICT(key_id) DO UPDATE SET ${updates}`,
          )
          .run(op.keyId, op.handleId, canonicalJson(op.key), canonicalJson(op.fields), 1, ...idxVals);
        break;
      }
      case 'delete_row': {
        const entity = plan.entitiesByName.get(op.entity);
        if (entity === undefined) throw new Error(`MutationBatch targets unknown entity "${op.entity}".`);
        if (op.expectedVersion !== undefined) {
          const cur = adapter.prepare(`SELECT row_version FROM ${entity.tableName} WHERE key_id = ?`).get(op.keyId);
          if (cur !== undefined && Number(cur.row_version) !== op.expectedVersion) {
            throw new SqlConflictError(`Row version mismatch deleting ${entity.name} (${op.keyId}).`);
          }
        }
        adapter.prepare(`DELETE FROM ${entity.tableName} WHERE key_id = ?`).run(op.keyId);
        break;
      }
    }
  }
}

/** Inserts a durable operation receipt inside the active SQL transaction for uncertain-commit recovery. */
export function writeOperationReceipt(adapter: SqlAdapter, receipt: OperationReceipt): void {
  adapter
    .prepare(
      `INSERT INTO canon_operation_receipts (operation_id, area, operation, attempt_id, schema_digest, request_fingerprint, outcome_json, batch_json, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      receipt.operationId,
      receipt.area,
      receipt.operation,
      receipt.attemptId,
      receipt.schemaDigest,
      receipt.requestFingerprint,
      canonicalJson(receipt.outcome),
      canonicalJson(receipt.batch),
      receipt.committedAt,
    );
}

/** Reads a previously committed durable operation receipt by `operationId`. */
export function readOperationReceipt(adapter: SqlAdapter, operationId: string): OperationReceipt | undefined {
  const row = adapter
    .prepare(
      `SELECT operation_id, area, operation, attempt_id, schema_digest, request_fingerprint, outcome_json, batch_json, committed_at FROM canon_operation_receipts WHERE operation_id = ?`,
    )
    .get(operationId);
  if (row === undefined) return undefined;
  return {
    operationId: String(row.operation_id),
    area: String(row.area),
    operation: String(row.operation),
    attemptId: String(row.attempt_id),
    schemaDigest: String(row.schema_digest),
    requestFingerprint: String(row.request_fingerprint ?? ''),
    outcome: JSON.parse(String(row.outcome_json)) as TurnOutcome,
    batch: JSON.parse(String(row.batch_json)) as MutationBatch,
    committedAt: String(row.committed_at),
  };
}
export { encodeWireValue, decodeWireValue };
