/**
 * Structural SQLite adapter compatible with both `bun:sqlite` (`Database`) and
 * `node:sqlite` (`DatabaseSync`). Normalizes `.get()` misses (`null` in
 * `bun:sqlite`, `undefined` in `node:sqlite`) to `undefined`.
 * Zero `Bun.*` globals and zero Node-only runtime imports.
 */

import { SqlConflictError, SqlUncertainCommitError, type SqlAdapter, type SqlParam } from './sql-store-schema.ts';

/** Structural prepared statement accepted by `createSqliteAdapter` (`bun:sqlite` and `node:sqlite`). */
export interface SqliteStatementLike {
  get(...params: SqlParam[]): unknown;
  all(...params: SqlParam[]): readonly unknown[];
  run(...params: SqlParam[]): { readonly changes: number | bigint; readonly lastInsertRowid: number | bigint };
}

/** Structural SQLite database handle accepted by `createSqliteAdapter` (`bun:sqlite` and `node:sqlite`). */
export interface SqliteDatabaseLike {
  exec(sql: string): unknown;
  prepare(sql: string): SqliteStatementLike;
}

function sanitizeSavepointIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, '_');
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(cleaned)) {
    throw new Error(`Invalid SQL savepoint identifier derived from "${raw}".`);
  }
  return cleaned;
}

/** Wraps a `bun:sqlite` `Database` or `node:sqlite` `DatabaseSync` instance into a portable `SqlAdapter`. */
export function createSqliteAdapter(db: SqliteDatabaseLike): SqlAdapter {
  return {
    exec: sql => {
      db.exec(sql);
    },
    prepare: sql => {
      const stmt = db.prepare(sql);
      return {
        get: (...params: SqlParam[]) => (stmt.get(...params) ?? undefined) as Record<string, unknown> | undefined,
        all: (...params: SqlParam[]) => stmt.all(...params) as readonly Record<string, unknown>[],
        run: (...params: SqlParam[]) => stmt.run(...params),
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
      db.exec(`SAVEPOINT ${sanitizeSavepointIdent(name)}`);
    },
    releaseSavepoint: name => {
      db.exec(`RELEASE SAVEPOINT ${sanitizeSavepointIdent(name)}`);
    },
    rollbackToSavepoint: name => {
      db.exec(`ROLLBACK TO SAVEPOINT ${sanitizeSavepointIdent(name)}`);
    },
    isSerializationConflict: err => {
      if (err instanceof SqlConflictError) return true;
      const msg = err instanceof Error ? err.message : String(err);
      return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|serialization|conflict/i.test(msg);
    },
    isCommitUncertain: err => err instanceof SqlUncertainCommitError,
  };
}
