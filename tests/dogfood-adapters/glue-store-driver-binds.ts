/**
 * Dogfood live bindings for `specs/canon_glue/canon_glue_store_driver.canon`.
 * Exercises real `snapshot-protocol.ts` and `sql-store-driver.ts` over `node:sqlite`.
 */

import { DatabaseSync } from 'node:sqlite';
import {
  SNAPSHOT_PROTOCOL_VERSION,
  canonicalJson,
  classifyExternBridgeModeForCall,
  validateSnapshotEnvelope,
  type ExternBridgeMode,
  type SliceLoadState,
  type SnapshotEnvelope,
  type TurnResult,
} from '../../src/core/glue/snapshot-protocol.ts';
import {
  SqlConflictError,
  SqlUncertainCommitError,
  createSqliteAdapter,
  initializeSqlSchema,
  type SqlAdapter,
  type SqlStorePlan,
} from '../../src/targets/ts/sql-store-schema.ts';
import { executeSqlDecisionTurnLoop } from '../../src/targets/ts/sql-store-driver.ts';

const TEST_PLAN: SqlStorePlan = {
  areaName: 'pilot',
  schemaDigest: 'v1:pilot',
  stateFields: ['counter'],
  entities: [],
  entitiesByName: new Map(),
};

function makeSeededDb(): { db: DatabaseSync; adapter: SqlAdapter } {
  const db = new DatabaseSync(':memory:');
  const adapter = createSqliteAdapter(db);
  initializeSqlSchema(adapter, TEST_PLAN);
  adapter
    .prepare('INSERT INTO __canon_state (area, field_name, value_json, row_version) VALUES (?, ?, ?, 1)')
    .run('pilot', 'counter', canonicalJson({ t: 'int', v: '1' }));
  return { db, adapter };
}

/** Verifies `validateSnapshotEnvelope` rejects `slice_unloaded` and accepts loaded slice states. */
export function liveIsSliceLoaded(loadState: SliceLoadState): boolean {
  const env: SnapshotEnvelope = {
    version: SNAPSHOT_PROTOCOL_VERSION,
    schemaDigest: TEST_PLAN.schemaDigest,
    area: TEST_PLAN.areaName,
    operation: 'op',
    args: [],
    attemptId: 'att1',
    operationId: 'op1',
    profile: 'test',
    suppliedExterns: [],
    loadedSlices: [
      { ticketId: 't:ticket_state_field:x', ticket: { kind: 'ticket_state_field', area: 'pilot', field: 'counter' }, loadState, rows: [] },
    ],
  };
  try {
    validateSnapshotEnvelope(env);
    return true;
  } catch {
    return false;
  }
}

/** Directly executes `classifyExternBridgeModeForCall`. */
export function liveClassifyExternBridgeMode(hasNative: boolean, argsKnown: boolean, dependsOnRow: boolean): ExternBridgeMode {
  return classifyExternBridgeModeForCall({ hasNativeSyncImpl: hasNative, argsKnownBeforeLoop: argsKnown, dependsOnRow });
}

/** Executes real `executeSqlDecisionTurnLoop` over `node:sqlite` to verify every turn phase verdict. */
export function liveClassifyTurnStep(
  isProtocolFailure: boolean,
  isNeedReads: boolean,
  requestValid: boolean,
  hasNewTicket: boolean,
  rounds: bigint,
  maxRounds: bigint,
  isRefusal: boolean,
  isMutating: boolean,
  batchEmpty: boolean,
): string {
  const { db, adapter } = makeSeededDb();
  try {
    const startRound = Number(rounds);
    const maxR = Number(maxRounds);
    let stepCalls = 0;
    const res = executeSqlDecisionTurnLoop(
      adapter,
      TEST_PLAN,
      {
        operation: 'act',
        args: [],
        operationId: 'op_live',
        isMutating,
        seedSlices:
          isNeedReads && !hasNewTicket
            ? [
                {
                  ticketId: 't:seed',
                  ticket: { kind: 'ticket_state_field', area: 'pilot', field: 'counter' },
                  loadState: 'slice_loaded_rows',
                  stateValue: { t: 'int', v: '1' },
                  stateVersion: 1,
                  rows: [],
                },
              ]
            : [],
      },
      (env): TurnResult => {
        stepCalls += 1;
        if (isProtocolFailure) {
          return { kind: 'protocol_failure', code: 'E828', message: 'simulated protocol failure' };
        }
        // Fast-forward cleanly to the exact target round count using real SQL state reads when needed.
        if (isNeedReads && stepCalls === 1 && !requestValid) {
          return { kind: 'need_reads', tickets: [] };
        }
        if (isNeedReads && stepCalls === 1 && !hasNewTicket) {
          return { kind: 'need_reads', tickets: [{ kind: 'ticket_state_field', area: 'pilot', field: 'counter' }] };
        }
        if (isNeedReads) {
          if (env.loadedSlices.length === 0) {
            return { kind: 'need_reads', tickets: [{ kind: 'ticket_state_field', area: 'pilot', field: 'counter' }] };
          }
          // After reaching the requested round boundary, complete cleanly so we observe whether fetch was allowed or aborted.
          return {
            kind: 'done',
            outcome: { status: 'ok', value: { t: 'unit' } },
            batch: {
              schemaDigest: env.schemaDigest,
              attemptId: env.attemptId,
              ops: isMutating ? [{ op: 'set_state', area: 'pilot', field: 'counter', value: { t: 'int', v: '2' } }] : [],
            },
          };
        }
        return {
          kind: 'done',
          outcome: isRefusal ? { status: 'refused', error: { t: 'string', v: 'no' } } : { status: 'ok', value: { t: 'unit' } },
          batch: {
            schemaDigest: env.schemaDigest,
            attemptId: env.attemptId,
            ops: batchEmpty ? [] : [{ op: 'set_state', area: 'pilot', field: 'counter', value: { t: 'int', v: '2' } }],
          },
        };
      },
      { maxFfiRounds: isNeedReads && startRound < maxR ? 2 : isNeedReads ? 0 : Math.max(1, maxR) },
    );

    if (res.status === 'aborted') {
      if (res.code === 'PROTOCOL_FAILURE') return 'turn_abort_protocol_failure';
      if (res.code === 'E828') {
        if (res.message.includes('max_ffi_rounds')) return 'turn_abort_round_limit_e828';
        return 'turn_abort_nonprogress_e828';
      }
      return 'turn_abort_protocol_failure';
    }
    if (res.status === 'refused' || res.status === 'disabled') return 'turn_rollback_refusal';
    if (isNeedReads && res.rounds >= 1) return 'turn_fetch_next_round';
    return isMutating ? 'turn_commit_and_return' : 'turn_return_readonly';
  } finally {
    db.close();
  }
}

/** Executes real `executeSqlDecisionTurnLoop` with instrumented commit conflict / uncertain-commit adapter. */
export function liveClassifyCommitConflict(
  commitUncertain: boolean,
  hasReceipt: boolean,
  confirmedConflict: boolean,
  retriesUsed: bigint,
  maxRetries: bigint,
): string {
  const { db, adapter: base } = makeSeededDb();
  try {
    let commitAttempts = 0;
    const retriesLeft = Number(retriesUsed) < Number(maxRetries);
    const wrapped: SqlAdapter = {
      ...base,
      commit: () => {
        commitAttempts += 1;
        if (commitAttempts === 1) {
          if (commitUncertain) {
            if (hasReceipt) {
              // Real DB commit succeeded, only the acknowledgement was lost!
              base.commit();
            }
            throw new SqlUncertainCommitError('lost ack');
          }
          if (confirmedConflict) {
            throw new SqlConflictError('serialization conflict');
          }
          throw new Error('fatal driver error');
        }
        base.commit();
      },
    };
    const res = executeSqlDecisionTurnLoop(
      wrapped,
      TEST_PLAN,
      { operation: 'act', args: [], operationId: 'op_conflict', isMutating: true },
      env => ({
        kind: 'done',
        outcome: { status: 'ok', value: { t: 'unit' } },
        batch: {
          schemaDigest: env.schemaDigest,
          attemptId: env.attemptId,
          ops: [{ op: 'set_state', area: 'pilot', field: 'counter', value: { t: 'int', v: '9' } }],
        },
      }),
      { maxConflictRetries: retriesLeft ? 1 : 0 },
    );

    if (res.status === 'ok') {
      if (res.recoveredFromReceipt) return 'conflict_recover_receipt';
      if (res.attempts >= 2) return 'conflict_retry_fresh_snapshot';
    }
    return 'conflict_abort';
  } finally {
    db.close();
  }
}
