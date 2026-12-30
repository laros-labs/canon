/**
 * Pure Core semantic plan contracts and capability vocabulary (Canon 0.9 Consolidation T1).
 *
 * Re-exports the generated spec-owned enums from `canon_core.types.canon.ts`
 * so Core, targets, and validators share one vocabulary with zero drift.
 */

import type {
  ChooseOrderBasis,
  ChooseOutcome,
  EnumSetOrderBasis,
  OpCapabilityStatus,
  PlanLayer,
  SetAlgebraOp,
  TargetFamily,
  TargetFeature,
  UnionVariantLayout,
  ValidationGateOutcome,
  VariantFieldAccessMode,
} from '../canon_core.types.canon.ts';
import type { Span } from '../diagnostics.ts';
import type { CanonValue } from '../eval/values.ts';
import type { SemType } from '../types.ts';
import type { ChoosePlan, SetAlgebraPlan, UnionPatternProjectionPlan } from './tx-plan/types.ts';
import type { IrArea, IrProgram } from './types.ts';
import type { ResolvedWireEdge, WireIntervalDescriptor, WirePlanDiagnostic } from './wire-plan/types.ts';

export type {
  ChooseOrderBasis,
  ChooseOutcome,
  ChoosePlan,
  EnumSetOrderBasis,
  OpCapabilityStatus,
  PlanLayer,
  SetAlgebraOp,
  SetAlgebraPlan,
  TargetFamily,
  TargetFeature,
  UnionPatternProjectionPlan,
  UnionVariantLayout,
  ValidationGateOutcome,
  VariantFieldAccessMode,
};

/** Source location and optional import/alias chain attached to a lowered plan item. */
export interface PlanSourceRef {
  readonly area: string;
  readonly symbol: string;
  readonly span: Span;
  readonly originChain?: readonly string[];
}

/** Closed inventory of semantic operations tracked across Execution, Wire, Transaction, and Witness plans. */
export type OperationId =
  | 'enum_ordering'
  | 'closed_default_eval'
  | 'pattern_projection'
  | 'ghost_erasure'
  | 'decimal_arithmetic'
  | 'decimal_fold'
  | 'temporal_iso_codec'
  | 'union_wire_codec'
  | 'map_wire_decode'
  | 'store_transaction'
  | 'store_choose'
  | 'witness_decode'
  | 'workflow_step'
  | 'view_projection'
  | 'port_contract';

/** Validated capability set for a single target family and enabled feature subset. */
export interface TargetCapabilitySet {
  readonly family: TargetFamily;
  readonly features: readonly TargetFeature[];
  readonly supportedOps: ReadonlySet<OperationId>;
}

/** Canonical declaration-order metadata for an `enum`, `lattice`, or `subset` type. */
export interface EnumOrderDescriptor {
  readonly key: string;
  readonly area: string;
  readonly name: string;
  readonly isSubset: boolean;
  readonly parentKey?: string;
  readonly members: readonly string[];
  readonly ordinals: Readonly<Record<string, number>>;
  readonly source: PlanSourceRef;
}

/** Result of evaluating a single closed default expression once in Core. */
export interface ClosedDefaultEntry {
  readonly id: string;
  readonly ownerKind: 'state' | 'entity' | 'record' | 'union_variant';
  readonly ownerName: string;
  readonly fieldName: string;
  readonly expectedType: SemType;
  readonly status: 'ok' | 'non_closed';
  readonly value?: CanonValue;
  readonly error?: string;
  readonly source: PlanSourceRef;
}

/** Usage record tying a required semantic operation back to its source span. */
export interface PlanOpUsage {
  readonly op: OperationId;
  readonly source: PlanSourceRef;
}

/** Target-independent ExecutionPlan lowered once per area. */
export interface ExecutionPlan {
  readonly schemaVersion: 1;
  readonly areaName: string;
  readonly semanticHash: string;
  readonly enumOrders: ReadonlyMap<string, EnumOrderDescriptor>;
  readonly closedDefaults: readonly ClosedDefaultEntry[];
  readonly usedOps: readonly PlanOpUsage[];
  readonly hasGhostLeak: boolean;
  readonly missingBindings: readonly PlanSourceRef[];
  readonly strippedArea?: IrArea;
  readonly strippedProgram?: IrProgram;
}

/** Wire-level plan derived from `ExecutionPlan` closed defaults, resolved shapes, and codec edges. */
export interface WirePlan {
  readonly schemaVersion: 1;
  readonly areaName: string;
  readonly resolvedDefaults: readonly ClosedDefaultEntry[];
  readonly codecEdges: readonly { readonly symbol: string; readonly source: PlanSourceRef }[];
  readonly edges?: readonly ResolvedWireEdge[];
  readonly diagnostics?: readonly WirePlanDiagnostic[];
  readonly intervals?: readonly WireIntervalDescriptor[];
}

/** Store/transaction plan derived from `ExecutionPlan` state initializers, enum orders, and F06–F09 lowering. */
export interface TransactionPlan {
  readonly schemaVersion: 1;
  readonly areaName: string;
  readonly stateInitializers: readonly ClosedDefaultEntry[];
  readonly enumOrders: ReadonlyMap<string, EnumOrderDescriptor>;
  readonly usesChoose: boolean;
  readonly unionPatterns: readonly UnionPatternProjectionPlan[];
  readonly chooses: readonly ChoosePlan[];
  readonly setOps: readonly SetAlgebraPlan[];
  readonly setOrderBasisFor: (elemType: SemType) => EnumSetOrderBasis;
  readonly variantAccessModeFor: (
    unionType: Extract<SemType, { kind: 'union' }> | undefined,
    variantName: string,
  ) => VariantFieldAccessMode;
  readonly chooseOutcomeFor: (
    hasEligibleCandidate: boolean,
    hasExplicitWitness: boolean,
    witnessValid: boolean,
    hasDominatingBinding: boolean,
  ) => ChooseOutcome;
  readonly enumSetOpNeedsParens: (inCallArg: boolean, usesGeneratorExpr: boolean) => boolean;
}

/** Structured diagnostic produced by capability checks and `validatePlan`. */
export interface PlanDiagnostic {
  readonly code: string;
  readonly severity: 'error';
  readonly layer: PlanLayer;
  readonly target: TargetFamily;
  readonly message: string;
  readonly remediation: string;
  readonly source: PlanSourceRef;
}

/** Outcome of validating an `ExecutionPlan` against a `TargetCapabilitySet`. */
export interface ValidationPlanResult {
  readonly outcome: ValidationGateOutcome;
  readonly ok: boolean;
  readonly diagnostics: readonly PlanDiagnostic[];
}

/** Versioned contract governing strict witness envelope decoding. */
export interface WitnessDecodeContract {
  readonly schemaVersion: 1;
  readonly supportedKinds: readonly ('coverage' | 'failure' | 'repro')[];
}
