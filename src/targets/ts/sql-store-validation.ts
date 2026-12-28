/**
 * Host-side validation, request fingerprinting, and shared `AsyncLocalStorage` tx-scope
 * registration for the portable TS SQL Store Driver (`G05`, `G11`).
 */

import { CANON_ACTIVE_TX_SYMBOL, type CanonActiveTxContext } from '../../core/glue/port-plan.ts';
import { canonicalJson, wireKeyId, type MutationBatch, type WireValue } from '../../core/glue/snapshot-protocol.ts';
import type { OperationReceipt, SqlStorePlan } from './sql-store-schema.ts';

interface AlsLike {
  getStore(): { depth: number } | undefined;
  run<T>(store: { depth: number }, fn: () => T): T;
}

/**
 * Ensures `globalThis[Symbol.for("canon.activeTxContext")]` is backed by a host
 * `AsyncLocalStorage` context when available, upgrading an idle pure fallback store
 * so SQL transactions and generated TS port guards share one execution context (`G05`).
 */
export function ensureHostActiveTxContext(): void {
  const g = globalThis as Record<symbol, CanonActiveTxContext | undefined>;
  const existing = g[CANON_ACTIVE_TX_SYMBOL];
  if (existing !== undefined && existing.isFallback !== true) return;
  if (existing !== undefined && existing.isActive()) return;

  let als: AlsLike | undefined;
  try {
    const bm = (globalThis as { process?: { getBuiltinModule?: (m: string) => unknown } }).process?.getBuiltinModule;
    const mod = bm ? (bm('node:async_hooks') as { AsyncLocalStorage?: new () => AlsLike }) : undefined;
    if (mod?.AsyncLocalStorage !== undefined) als = new mod.AsyncLocalStorage();
  } catch {
    als = undefined;
  }
  let fallbackDepth = 0;
  const ctx: CanonActiveTxContext = {
    isFallback: als === undefined,
    run<T>(fn: () => T): T {
      if (als !== undefined) return als.run({ depth: (als.getStore()?.depth ?? 0) + 1 }, fn);
      fallbackDepth += 1;
      try {
        const res = fn();
        if (res instanceof Promise) {
          return res.finally(() => {
            if (fallbackDepth > 0) fallbackDepth -= 1;
          }) as T;
        }
        if (fallbackDepth > 0) fallbackDepth -= 1;
        return res;
      } catch (err) {
        if (fallbackDepth > 0) fallbackDepth -= 1;
        throw err;
      }
    },
    enter(): void {
      const store = als?.getStore();
      if (store !== undefined) store.depth += 1;
      else fallbackDepth += 1;
    },
    exit(): void {
      const store = als?.getStore();
      if (store !== undefined) {
        if (store.depth > 0) store.depth -= 1;
      } else if (fallbackDepth > 0) {
        fallbackDepth -= 1;
      }
    },
    isActive(): boolean {
      return (als?.getStore()?.depth ?? 0) > 0 || fallbackDepth > 0;
    },
  };
  g[CANON_ACTIVE_TX_SYMBOL] = ctx;
}

export interface ReceiptIdentityParams {
  readonly area: string;
  readonly operation: string;
  readonly args: readonly WireValue[];
  readonly schemaDigest: string;
  readonly profile: string;
}

/** Computes a collision-free canonical request fingerprint for durable operation receipts. */
export function computeRequestFingerprint(params: ReceiptIdentityParams): string {
  return canonicalJson({
    area: params.area,
    operation: params.operation,
    args: params.args,
    schemaDigest: params.schemaDigest,
    profile: params.profile,
  });
}

/** Verifies a persisted receipt belongs to the exact same logical request identity. */
export function validateReceiptIdentity(
  receipt: OperationReceipt,
  params: ReceiptIdentityParams,
  expectedFingerprint: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (
    receipt.area !== params.area ||
    receipt.operation !== params.operation ||
    receipt.schemaDigest !== params.schemaDigest ||
    receipt.requestFingerprint !== expectedFingerprint
  ) {
    return {
      ok: false,
      message: `Conflicting reuse of operationId "${receipt.operationId}": persisted receipt does not match current request identity.`,
    };
  }
  return { ok: true };
}

/**
 * Atomically validates an entire `MutationBatch` against the active attempt, schema digest,
 * plan area, entity/field descriptors, and canonical key identities BEFORE any SQL write runs.
 */
export function validateMutationBatchForAttempt(
  batch: MutationBatch,
  plan: SqlStorePlan,
  attemptId: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (batch.schemaDigest !== plan.schemaDigest) {
    return {
      ok: false,
      message: `MutationBatch schemaDigest "${batch.schemaDigest}" does not match plan schemaDigest "${plan.schemaDigest}".`,
    };
  }
  if (batch.attemptId !== attemptId) {
    return { ok: false, message: `MutationBatch attemptId "${batch.attemptId}" does not match active attempt "${attemptId}".` };
  }
  for (let i = 0; i < batch.ops.length; i++) {
    const op = batch.ops[i]!;
    if (op.area !== plan.areaName) {
      return { ok: false, message: `MutationBatch op[${i}] targets area "${op.area}" instead of plan area "${plan.areaName}".` };
    }
    if (op.op === 'set_state') {
      if (!plan.stateFields.includes(op.field)) {
        return { ok: false, message: `MutationBatch op[${i}] targets unknown state field "${op.field}" in area "${plan.areaName}".` };
      }
    } else if (op.op === 'upsert_row') {
      const entity = plan.entitiesByName.get(op.entity);
      if (entity === undefined) {
        return { ok: false, message: `MutationBatch op[${i}] targets unknown entity "${op.entity}" in area "${plan.areaName}".` };
      }
      if (!Number.isInteger(op.handleId)) {
        return { ok: false, message: `MutationBatch op[${i}] carries non-integer handleId.` };
      }
      const expectedKeyId = wireKeyId(op.key);
      if (op.keyId !== expectedKeyId) {
        return { ok: false, message: `MutationBatch op[${i}] keyId "${op.keyId}" does not match canonical keyId "${expectedKeyId}".` };
      }
      const allowedFields = new Set(entity.physicalFields);
      const seenFields = new Set<string>();
      for (const [fieldName] of op.fields) {
        if (!allowedFields.has(fieldName)) {
          return {
            ok: false,
            message: `MutationBatch op[${i}] writes unknown or non-physical field "${fieldName}" on entity "${op.entity}".`,
          };
        }
        if (seenFields.has(fieldName)) {
          return { ok: false, message: `MutationBatch op[${i}] writes duplicate field "${fieldName}" on entity "${op.entity}".` };
        }
        seenFields.add(fieldName);
      }
      for (const requiredField of entity.physicalFields) {
        if (!seenFields.has(requiredField)) {
          return {
            ok: false,
            message: `MutationBatch op[${i}] omits required physical field "${requiredField}" on entity "${op.entity}".`,
          };
        }
      }
    } else if (op.op === 'delete_row') {
      if (!plan.entitiesByName.has(op.entity)) {
        return { ok: false, message: `MutationBatch op[${i}] targets unknown entity "${op.entity}" in area "${plan.areaName}".` };
      }
      if (typeof op.keyId !== 'string' || op.keyId.length === 0) {
        return { ok: false, message: `MutationBatch op[${i}] delete_row requires a non-empty keyId.` };
      }
    }
  }
  return { ok: true };
}
