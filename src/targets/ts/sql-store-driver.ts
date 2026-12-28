/**
 * Portable TS SQL Store Driver implementing the bounded demand-driven turn loop (G09–G11).
 *
 * Wraps every SQL transaction in `withActiveTxScope` so accidental port calls abort
 * with `E822`, enforces exact `max_ffi_rounds` (default 16) and non-progress checks (`E828`),
 * retries confirmed conflicts on a brand-new snapshot & attempt ID without reusing slices,
 * and recovers uncertain commits via durable `canon_operation_receipts`.
 */

import { withActiveTxScope } from '../../core/glue/port-plan.ts';
import {
  DEFAULT_MAX_FFI_ROUNDS,
  SNAPSHOT_PROTOCOL_VERSION,
  canonicalTicketId,
  canonicalizeAndDedupTickets,
  classifyCommitConflict,
  classifyTurnStep,
  defaultAttemptPolicy,
  isSliceLoaded,
  retriesRemaining,
  validateTurnResult,
  wireKeyId,
  type LoadedSlice,
  type MutationBatch,
  type ReadTicket,
  type SnapshotEnvelope,
  type SnapshotStepRunner,
  type SuppliedExternEntry,
  type TurnOutcome,
  type WireRow,
  type WireValue,
} from '../../core/glue/snapshot-protocol.ts';
import {
  applyMutationBatch,
  initializeSqlSchema,
  readOperationReceipt,
  resolveReadTicket,
  validateReadTicketForPlan,
  verifyLoadedSlicesFresh,
  writeOperationReceipt,
  type OperationReceipt,
  type SqlAdapter,
  type SqlStorePlan,
} from './sql-store-schema.ts';
import {
  computeRequestFingerprint,
  ensureHostActiveTxContext,
  validateMutationBatchForAttempt,
  validateReceiptIdentity,
} from './sql-store-validation.ts';

export interface DriverDecisionRequest {
  readonly operation: string;
  readonly args: readonly WireValue[];
  readonly operationId: string;
  readonly profile?: string;
  readonly isMutating: boolean;
  readonly suppliedExterns?: readonly SuppliedExternEntry[];
  readonly seedSlices?: readonly LoadedSlice[];
}

export interface DriverLoopOptions {
  readonly maxFfiRounds?: number;
  readonly maxConflictRetries?: number;
  /** Optional deterministic hook invoked right before final concurrency check & commit (for concurrency tests). */
  readonly beforeCommitHook?: (attempt: number, rounds: number) => void;
  /** Optional hook invoked right after each fetch round (for concurrency barrier tests). */
  readonly afterFetchHook?: (round: number, attempt: number, loadedCount: number) => void;
}

export type DriverExecutionResult =
  | {
      readonly status: 'ok';
      readonly outcome: Extract<TurnOutcome, { status: 'ok' }>;
      readonly batch: MutationBatch;
      readonly rounds: number;
      readonly attempts: number;
      readonly attemptId: string;
      readonly recoveredFromReceipt: boolean;
    }
  | {
      readonly status: 'refused';
      readonly outcome: Extract<TurnOutcome, { status: 'refused' }>;
      readonly rounds: number;
      readonly attempts: number;
      readonly attemptId: string;
    }
  | {
      readonly status: 'disabled';
      readonly outcome: Extract<TurnOutcome, { status: 'disabled' }>;
      readonly rounds: number;
      readonly attempts: number;
      readonly attemptId: string;
    }
  | {
      readonly status: 'aborted';
      readonly code: 'E828' | 'E822' | 'PROTOCOL_FAILURE' | 'CONFLICT_EXHAUSTED';
      readonly message: string;
      readonly rounds: number;
      readonly attempts: number;
      readonly attemptId: string;
    };

function safeRollback(adapter: SqlAdapter): void {
  try {
    adapter.rollback();
  } catch {
    // Transaction may already be rolled back by the database engine.
  }
}

/**
 * Executes the bounded demand-driven partial-snapshot turn loop over a real SQL transaction.
 * Works identically with `evaluatePartialSnapshotTurn` or any future native Rust FFI `SnapshotStepRunner`.
 */
export function executeSqlDecisionTurnLoop(
  adapter: SqlAdapter,
  plan: SqlStorePlan,
  request: DriverDecisionRequest,
  stepRunner: SnapshotStepRunner,
  options: DriverLoopOptions = {},
): DriverExecutionResult {
  ensureHostActiveTxContext();
  const defaults = defaultAttemptPolicy();
  const maxFfiRounds = options.maxFfiRounds ?? DEFAULT_MAX_FFI_ROUNDS;
  const maxConflictRetries = options.maxConflictRetries ?? defaults.max_conflict_retries;
  const profile = request.profile ?? 'canon-sql-driver/v1';
  const suppliedExterns = request.suppliedExterns ?? [];
  const receiptIdentity = {
    area: plan.areaName,
    operation: request.operation,
    args: request.args,
    schemaDigest: plan.schemaDigest,
    profile,
  };
  const requestFingerprint = computeRequestFingerprint(receiptIdentity);

  // Idempotent / uncertain-commit short-circuit check before starting a new attempt.
  const existingReceipt = readOperationReceipt(adapter, request.operationId);
  if (existingReceipt !== undefined) {
    const idCheck = validateReceiptIdentity(existingReceipt, receiptIdentity, requestFingerprint);
    if (!idCheck.ok) {
      return {
        status: 'aborted',
        code: 'PROTOCOL_FAILURE',
        message: idCheck.message,
        rounds: 0,
        attempts: 0,
        attemptId: existingReceipt.attemptId,
      };
    }
    if (existingReceipt.outcome.status === 'ok') {
      return {
        status: 'ok',
        outcome: existingReceipt.outcome,
        batch: existingReceipt.batch,
        rounds: 0,
        attempts: 0,
        attemptId: existingReceipt.attemptId,
        recoveredFromReceipt: true,
      };
    }
  }

  let retriesUsed = 0;
  let totalAttempts = 0;

  while (true) {
    totalAttempts += 1;
    const attemptId = `${request.operationId}:att${totalAttempts}`;
    // Never reuse slices across attempts after a confirmed conflict!
    const seedSlices = totalAttempts === 1 ? (request.seedSlices ?? []) : [];
    const loadedById = new Map<string, LoadedSlice>();
    let rounds = 0;
    let txOpen = false;
    let commitPhaseStarted = false;

    try {
      const outcome = withActiveTxScope((): DriverExecutionResult | 'RETRY_FRESH_SNAPSHOT' => {
        adapter.beginImmediate();
        txOpen = true;

        // Seed slices are validated and added ONLY for attempt 1 (never reused across retries).
        for (const seed of seedSlices) {
          if (!isSliceLoaded(seed.loadState)) {
            safeRollback(adapter);
            txOpen = false;
            return {
              status: 'aborted',
              code: 'E828',
              message: `Seed slice ${seed.ticketId} carries slice_unloaded.`,
              rounds,
              attempts: totalAttempts,
              attemptId,
            };
          }
          const validTicket = validateReadTicketForPlan(seed.ticket, plan);
          if (!validTicket.ok) {
            safeRollback(adapter);
            txOpen = false;
            return { status: 'aborted', code: 'E828', message: validTicket.message, rounds, attempts: totalAttempts, attemptId };
          }
          const id = canonicalTicketId(validTicket.ticket);
          loadedById.set(id, { ...seed, ticketId: id, ticket: validTicket.ticket });
        }

        while (true) {
          const envelope: SnapshotEnvelope = {
            version: SNAPSHOT_PROTOCOL_VERSION,
            schemaDigest: plan.schemaDigest,
            area: plan.areaName,
            operation: request.operation,
            args: request.args,
            attemptId,
            operationId: request.operationId,
            profile,
            suppliedExterns,
            loadedSlices: [...loadedById.values()],
          };

          const rawResult = stepRunner(envelope);
          const result = validateTurnResult(rawResult);

          if (result.kind === 'protocol_failure') {
            safeRollback(adapter);
            txOpen = false;
            return { status: 'aborted', code: 'PROTOCOL_FAILURE', message: result.message, rounds, attempts: totalAttempts, attemptId };
          }

          if (result.kind === 'need_reads') {
            const deduped = canonicalizeAndDedupTickets(result.tickets);
            let requestValid = deduped.length > 0;
            let invalidMsg = 'need_reads requested an empty ticket list.';
            const newTickets: ReadTicket[] = [];
            if (requestValid) {
              for (const t of deduped) {
                const chk = validateReadTicketForPlan(t, plan);
                if (!chk.ok) {
                  requestValid = false;
                  invalidMsg = chk.message;
                  break;
                }
                const id = canonicalTicketId(chk.ticket);
                if (!loadedById.has(id)) newTickets.push(chk.ticket);
              }
            }
            const verdict = classifyTurnStep(
              false,
              true,
              requestValid,
              newTickets.length > 0,
              rounds,
              maxFfiRounds,
              false,
              request.isMutating,
              true,
            );
            if (verdict === 'turn_abort_nonprogress_e828') {
              safeRollback(adapter);
              txOpen = false;
              return {
                status: 'aborted',
                code: 'E828',
                message: requestValid
                  ? 'E828: Non-progressing turn — all requested read tickets are already loaded.'
                  : `E828: Invalid read ticket request: ${invalidMsg}`,
                rounds,
                attempts: totalAttempts,
                attemptId,
              };
            }
            if (verdict === 'turn_abort_round_limit_e828') {
              safeRollback(adapter);
              txOpen = false;
              return {
                status: 'aborted',
                code: 'E828',
                message: `E828: Exceeded max_ffi_rounds (${maxFfiRounds}) while requesting additional read slices.`,
                rounds,
                attempts: totalAttempts,
                attemptId,
              };
            }
            for (const nt of newTickets) {
              const slice = resolveReadTicket(adapter, plan, nt);
              loadedById.set(slice.ticketId, slice);
            }
            rounds += 1;
            options.afterFetchHook?.(rounds, totalAttempts, loadedById.size);
            continue;
          }

          // result.kind === 'done'
          const isRefusal = result.outcome.status === 'refused' || result.outcome.status === 'disabled';
          const batchEmpty = result.batch.ops.length === 0;
          const verdict = classifyTurnStep(false, false, true, false, rounds, maxFfiRounds, isRefusal, request.isMutating, batchEmpty);

          if (verdict === 'turn_abort_protocol_failure') {
            safeRollback(adapter);
            txOpen = false;
            return {
              status: 'aborted',
              code: 'PROTOCOL_FAILURE',
              message: isRefusal
                ? 'Refusal or disabled outcome must carry an empty MutationBatch.'
                : 'Read-only query must carry an empty MutationBatch.',
              rounds,
              attempts: totalAttempts,
              attemptId,
            };
          }

          if (verdict === 'turn_rollback_refusal') {
            safeRollback(adapter);
            txOpen = false;
            if (result.outcome.status === 'refused') {
              return { status: 'refused', outcome: result.outcome, rounds, attempts: totalAttempts, attemptId };
            }
            return {
              status: 'disabled',
              outcome: result.outcome as Extract<TurnOutcome, { status: 'disabled' }>,
              rounds,
              attempts: totalAttempts,
              attemptId,
            };
          }

          if (verdict === 'turn_return_readonly') {
            commitPhaseStarted = true;
            adapter.commit();
            txOpen = false;
            return {
              status: 'ok',
              outcome: result.outcome as Extract<TurnOutcome, { status: 'ok' }>,
              batch: result.batch,
              rounds,
              attempts: totalAttempts,
              attemptId,
              recoveredFromReceipt: false,
            };
          }

          // turn_commit_and_return (mutating accepted action)
          const batchCheck = validateMutationBatchForAttempt(result.batch, plan, attemptId);
          if (!batchCheck.ok) {
            safeRollback(adapter);
            txOpen = false;
            return { status: 'aborted', code: 'PROTOCOL_FAILURE', message: batchCheck.message, rounds, attempts: totalAttempts, attemptId };
          }
          options.beforeCommitHook?.(totalAttempts, rounds);
          verifyLoadedSlicesFresh(adapter, plan, [...loadedById.values()]);
          applyMutationBatch(adapter, plan, result.batch);
          const receipt: OperationReceipt = {
            operationId: request.operationId,
            area: plan.areaName,
            operation: request.operation,
            attemptId,
            schemaDigest: plan.schemaDigest,
            requestFingerprint,
            outcome: result.outcome,
            batch: result.batch,
            committedAt: new Date().toISOString(),
          };
          writeOperationReceipt(adapter, receipt);
          commitPhaseStarted = true;
          adapter.commit();
          txOpen = false;
          return {
            status: 'ok',
            outcome: result.outcome as Extract<TurnOutcome, { status: 'ok' }>,
            batch: result.batch,
            rounds,
            attempts: totalAttempts,
            attemptId,
            recoveredFromReceipt: false,
          };
        }
      });

      if (outcome !== 'RETRY_FRESH_SNAPSHOT') return outcome;
    } catch (err) {
      if (txOpen) {
        safeRollback(adapter);
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('E822:')) {
        return { status: 'aborted', code: 'E822', message: msg, rounds, attempts: totalAttempts, attemptId };
      }

      const commitUncertain = commitPhaseStarted && adapter.isCommitUncertain(err);
      const hasReceipt = commitUncertain ? readOperationReceipt(adapter, request.operationId) !== undefined : false;
      const confirmedConflict = !commitUncertain && adapter.isSerializationConflict(err);
      const retriesLeft = retriesRemaining(retriesUsed, maxConflictRetries);
      const action = classifyCommitConflict(commitUncertain, hasReceipt, confirmedConflict, retriesLeft);

      if (action === 'conflict_recover_receipt') {
        const recovered = readOperationReceipt(adapter, request.operationId);
        if (recovered !== undefined) {
          const idCheck = validateReceiptIdentity(recovered, receiptIdentity, requestFingerprint);
          if (!idCheck.ok) {
            return { status: 'aborted', code: 'PROTOCOL_FAILURE', message: idCheck.message, rounds, attempts: totalAttempts, attemptId };
          }
          if (recovered.outcome.status === 'ok') {
            return {
              status: 'ok',
              outcome: recovered.outcome,
              batch: recovered.batch,
              rounds,
              attempts: totalAttempts,
              attemptId: recovered.attemptId,
              recoveredFromReceipt: true,
            };
          }
        }
      }
      if (action === 'conflict_retry_fresh_snapshot') {
        retriesUsed += 1;
        continue;
      }
      return {
        status: 'aborted',
        code: confirmedConflict ? 'CONFLICT_EXHAUSTED' : 'PROTOCOL_FAILURE',
        message: msg,
        rounds,
        attempts: totalAttempts,
        attemptId,
      };
    }
  }
}

export interface SqlStorePort {
  readonly plan: SqlStorePlan;
  initializeSchema(): void;
  getState(field: string): WireValue | undefined;
  setState(field: string, value: WireValue): void;
  getByKey(entity: string, key: WireValue): WireRow | undefined;
  findByIndex(
    entity: string,
    indexName: string,
    query: {
      readonly eqValues: readonly WireValue[];
      readonly inValues?: readonly WireValue[];
      readonly rangeLower?: { readonly op: '>' | '>='; readonly value: WireValue };
      readonly rangeUpper?: { readonly op: '<' | '<='; readonly value: WireValue };
      readonly orderBy?: readonly { readonly field: string; readonly dir: 'asc' | 'desc' }[];
      readonly limit?: number;
    },
  ): readonly WireRow[];
  listAll(entity: string, limit?: number): readonly WireRow[];
  upsertRow(entity: string, handleId: number, key: WireValue, fields: readonly (readonly [string, WireValue])[]): void;
  deleteRow(entity: string, key: WireValue): void;
  getReceipt(operationId: string): OperationReceipt | undefined;
  runDecision(request: DriverDecisionRequest, stepRunner: SnapshotStepRunner, options?: DriverLoopOptions): DriverExecutionResult;
  runInTx<T>(fn: () => T): T;
}

/** Creates a portable SQL StorePort backed by any `SqlAdapter` (`node:sqlite`, Postgres, etc.). */
export function createSqlStorePort(adapter: SqlAdapter, plan: SqlStorePlan): SqlStorePort {
  return {
    plan,
    initializeSchema: () => initializeSqlSchema(adapter, plan),
    getState: field => {
      const slice = resolveReadTicket(adapter, plan, { kind: 'ticket_state_field', area: plan.areaName, field });
      return slice.stateValue;
    },
    setState: (field, value) => {
      applyMutationBatch(adapter, plan, {
        schemaDigest: plan.schemaDigest,
        attemptId: 'direct',
        ops: [{ op: 'set_state', area: plan.areaName, field, value }],
      });
    },
    getByKey: (entity, key) => {
      const slice = resolveReadTicket(adapter, plan, { kind: 'ticket_get_by_key', area: plan.areaName, entity, key });
      return slice.rows[0];
    },
    findByIndex: (entity, indexName, query) => {
      const slice = resolveReadTicket(adapter, plan, { kind: 'ticket_index_query', area: plan.areaName, entity, indexName, ...query });
      return slice.rows;
    },
    listAll: (entity, limit) => {
      const slice = resolveReadTicket(adapter, plan, {
        kind: 'ticket_list_all',
        area: plan.areaName,
        entity,
        ...(limit !== undefined ? { limit } : {}),
      });
      return slice.rows;
    },
    upsertRow: (entity, handleId, key, fields) => {
      applyMutationBatch(adapter, plan, {
        schemaDigest: plan.schemaDigest,
        attemptId: 'direct',
        ops: [{ op: 'upsert_row', area: plan.areaName, entity, keyId: wireKeyId(key), handleId, key, fields }],
      });
    },
    deleteRow: (entity, key) => {
      applyMutationBatch(adapter, plan, {
        schemaDigest: plan.schemaDigest,
        attemptId: 'direct',
        ops: [{ op: 'delete_row', area: plan.areaName, entity, keyId: wireKeyId(key) }],
      });
    },
    getReceipt: operationId => readOperationReceipt(adapter, operationId),
    runDecision: (request, stepRunner, options) => executeSqlDecisionTurnLoop(adapter, plan, request, stepRunner, options),
    runInTx: fn => {
      ensureHostActiveTxContext();
      return withActiveTxScope(() => {
        adapter.beginImmediate();
        try {
          const out = fn();
          adapter.commit();
          return out;
        } catch (err) {
          safeRollback(adapter);
          throw err;
        }
      });
    },
  };
}
