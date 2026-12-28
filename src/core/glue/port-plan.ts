/**
 * Pure Host Glue Slice C planner: `PortPlan` / `PortOpPlan`, active-transaction trap scope (`G05`),
 * idempotent receipt & fake schedule helpers (`G04`), package provider swap / diff (`G12`),
 * and disclosure / replay observation wrappers consuming EVERY `pub` symbol of `canon_glue_ports`.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Span } from '../diagnostics.ts';
import type { ContractSpecPlan } from './contracts.ts';
import {
  appendDelivery,
  classifyIdempotentWrite,
  classifyPackageProviderSwap,
  classifyPortContextIsolation,
  classifyPortMetadataReview,
  classifyPortOpSignature,
  classifyRuntimeTxPortCall,
  consumeFixture,
  deliveryCount,
  deliveryMatches,
  disclosureDetected,
  firstDivergence,
  forbiddenPortPath,
  observeFrame,
  observeHistory,
  providerDiff,
  validWriteResponse,
} from './canon_glue_ports.rules.canon.ts';
import type {
  ActiveTxPortTrapVerdict,
  DeliveryLog,
  EditorLifecycle,
  ExternalFixture,
  FakeScheduleStepKind,
  HistoryFrame,
  IdempotentReceipt,
  IdempotentWriteError,
  IdempotentWriteVerdict,
  LinkedConsumer,
  Observation,
  PackageProfileCompatVerdict,
  PortIsolationVerdict,
  PortMetadataVerdict,
  PortOpSignatureVerdict,
  PortRefContext,
  ProfileDiff,
  ProjectionMode,
  ProviderProfile,
  ReplayObservation,
  ReplayWitness,
  SaveError,
  SaveIntent,
  WritePayload,
} from './canon_glue_ports.types.canon.ts';

export type {
  ActiveTxPortTrapVerdict,
  DeliveryLog,
  EditorLifecycle,
  ExternalFixture,
  FakeScheduleStepKind,
  HistoryFrame,
  IdempotentReceipt,
  IdempotentWriteError,
  IdempotentWriteVerdict,
  LinkedConsumer,
  Observation,
  PackageProfileCompatVerdict,
  PortIsolationVerdict,
  PortMetadataVerdict,
  PortOpSignatureVerdict,
  PortRefContext,
  ProfileDiff,
  ProjectionMode,
  ProviderProfile,
  ReplayObservation,
  ReplayWitness,
  SaveError,
  SaveIntent,
  WritePayload,
};

export {
  appendDelivery,
  classifyIdempotentWrite,
  classifyPackageProviderSwap,
  classifyPortContextIsolation,
  classifyPortMetadataReview,
  classifyPortOpSignature,
  classifyRuntimeTxPortCall,
  consumeFixture,
  deliveryCount,
  deliveryMatches,
  disclosureDetected,
  firstDivergence,
  forbiddenPortPath,
  observeFrame,
  observeHistory,
  providerDiff,
  validWriteResponse,
};

export interface PortOpPlan {
  readonly portName: string;
  readonly opName: string;
  readonly tags: readonly ('read_only' | 'idempotent')[];
  readonly isReadOnly: boolean;
  readonly isIdempotent: boolean;
  readonly contract: ContractSpecPlan;
  readonly span: Span;
}

export interface PortPlan {
  readonly area: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly isPub: boolean;
  readonly file: string;
  readonly span: Span;
  readonly ops: readonly PortOpPlan[];
}

/** Active-transaction runtime scope counter for trapping live port calls (`G05` -> `E822`). */
/** Shared `globalThis` key connecting Core tx scopes, SQL StoreDriver, and generated TS port guards. */
export const CANON_ACTIVE_TX_SYMBOL = Symbol.for('canon.activeTxContext');

export interface CanonActiveTxContext {
  readonly isFallback?: boolean;
  run<T>(fn: () => T): T;
  enter(): void;
  exit(): void;
  isActive(): boolean;
}

function getSharedActiveTxContext(): CanonActiveTxContext {
  const g = globalThis as Record<symbol, CanonActiveTxContext | undefined>;
  const existing = g[CANON_ACTIVE_TX_SYMBOL];
  if (existing !== undefined) return existing;
  let fallbackDepth = 0;
  const ctx: CanonActiveTxContext = {
    isFallback: true,
    run<T>(fn: () => T): T {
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
      fallbackDepth += 1;
    },
    exit(): void {
      if (fallbackDepth > 0) fallbackDepth -= 1;
    },
    isActive(): boolean {
      return fallbackDepth > 0;
    },
  };
  g[CANON_ACTIVE_TX_SYMBOL] = ctx;
  return ctx;
}

/** Marks entry into an instrumented transaction boundary (`G05`). */
export function enterActiveTxScope(): void {
  getSharedActiveTxContext().enter();
}

/** Marks exit from an instrumented transaction boundary (`G05`). */
export function exitActiveTxScope(): void {
  getSharedActiveTxContext().exit();
}

/** Returns `true` when any modeled transaction boundary is currently open. */
export function isActiveTxScope(): boolean {
  return getSharedActiveTxContext().isActive();
}

/** Runs sync or async `fn` inside the shared active-transaction scope (`G05`). */
export function withActiveTxScope<T>(fn: () => T): T {
  return getSharedActiveTxContext().run(fn);
}

/** Traps and aborts (`E822`) any port call attempted while a transaction boundary is active. */
export function assertNotInActiveTx(portName: string, opName: string): void {
  if (classifyRuntimeTxPortCall(isActiveTxScope()) === 'tx_port_trap_abort_e822') {
    throw new Error(`E822: Cannot invoke port operation "${portName}.${opName}" while a transaction is active.`);
  }
}
