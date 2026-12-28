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
let activeTxDepth = 0;

/** Marks entry into an instrumented transaction boundary (`G05`). */
export function enterActiveTxScope(): void {
  activeTxDepth += 1;
}

/** Marks exit from an instrumented transaction boundary (`G05`). */
export function exitActiveTxScope(): void {
  if (activeTxDepth > 0) activeTxDepth -= 1;
}

/** Returns `true` when any modeled transaction boundary is currently open. */
export function isActiveTxScope(): boolean {
  return activeTxDepth > 0;
}

/** Runs sync or async `fn` inside an active-transaction scope, holding depth open until Promises settle (`G05`). */
export function withActiveTxScope<T>(fn: () => T): T {
  enterActiveTxScope();
  try {
    const res = fn();
    if (res instanceof Promise) {
      return res.finally(() => exitActiveTxScope()) as T;
    }
    exitActiveTxScope();
    return res;
  } catch (err) {
    exitActiveTxScope();
    throw err;
  }
}

/** Traps and aborts (`E822`) any port call attempted while a transaction boundary is active. */
export function assertNotInActiveTx(portName: string, opName: string): void {
  if (classifyRuntimeTxPortCall(isActiveTxScope()) === 'tx_port_trap_abort_e822') {
    throw new Error(`E822: Cannot invoke port operation "${portName}.${opName}" while a transaction is active.`);
  }
}
