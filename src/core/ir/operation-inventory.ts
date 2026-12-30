/**
 * Authoritative semantic operation inventory and target capability gate.
 *
 * Delegates target feature legality directly to the generated spec rule
 * `targetFeatureAllowed` from `canon_core.rules.canon.ts`.
 */

import { targetFeatureAllowed } from '../canon_core.rules.canon.ts';
import type {
  OpCapabilityStatus,
  OperationId,
  PlanDiagnostic,
  PlanLayer,
  PlanOpUsage,
  TargetCapabilitySet,
  TargetFamily,
  TargetFeature,
} from './plan-types.ts';

/** Declarative inventory record for one semantic operation. */
export interface OperationInventoryEntry {
  readonly id: OperationId;
  readonly layer: PlanLayer;
  readonly semanticsOwner: string;
  readonly specSymbols: readonly string[];
  readonly gates: readonly string[];
  readonly findings: readonly string[];
  readonly capabilities: Readonly<Record<TargetFamily, OpCapabilityStatus>>;
  readonly remediation: string;
}

const ALL_SUPPORTED: Readonly<Record<TargetFamily, OpCapabilityStatus>> = Object.freeze({
  fam_ts: 'cap_supported',
  fam_js: 'cap_supported',
  fam_python: 'cap_supported',
  fam_rust: 'cap_supported',
});

/** Single source of truth for all 15 tracked Canon 1.0 semantic operations. */
export const OPERATION_INVENTORY: Readonly<Record<OperationId, OperationInventoryEntry>> = Object.freeze({
  enum_ordering: {
    id: 'enum_ordering',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/ir/plan-execution.ts',
    specSymbols: ['EnumOrderDescriptor', 'lowerExecution'],
    gates: ['G3', 'G4'],
    findings: ['F07', 'F09'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Use ExecutionPlan.enumOrders ordinals matching declaration order.',
  },
  closed_default_eval: {
    id: 'closed_default_eval',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/ir/plan-execution.ts',
    specSymbols: ['ClosedDefaultEntry', 'lowerExecution'],
    gates: ['G7'],
    findings: ['F15'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Make default expressions closed pure Core expressions or supply explicit values.',
  },
  pattern_projection: {
    id: 'pattern_projection',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/ir/lower-patterns.ts',
    specSymbols: ['IrPat', 'lowerPattern'],
    gates: ['G3', 'G4'],
    findings: ['F06'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Lower exhaustive enum/subset/set patterns through Core IR before target emission.',
  },
  ghost_erasure: {
    id: 'ghost_erasure',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/ir/strip-ghost.ts',
    specSymbols: ['ghostSinkAllowed', 'pubGhostAllowed', 'taintJoin'],
    gates: ['G3'],
    findings: ['F01'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Erase ghost declarations via Core stripGhostIr and forbid ghost values in runtime sinks.',
  },
  decimal_arithmetic: {
    id: 'decimal_arithmetic',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/eval/decimal.ts',
    specSymbols: ['decimalAddPrecisionOk', 'decimalMulPrecisionOk', 'decimalParamsValid'],
    gates: ['G5'],
    findings: ['F04'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Ensure Decimal(p, s) arithmetic stays within precision <= 38 using Core decimal helpers.',
  },
  decimal_fold: {
    id: 'decimal_fold',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/eval/eval-v09.ts',
    specSymbols: ['IrCombinatorExpr', 'evalCombinatorExpr'],
    gates: ['G5'],
    findings: ['F05', 'F19'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Evaluate decimal list_fold/aggregation steps with exact scale and precision rules.',
  },
  temporal_iso_codec: {
    id: 'temporal_iso_codec',
    layer: 'layer_wire',
    semanticsOwner: 'src/core/ir/temporal.ts',
    specSymbols: ['temporalWireKind', 'TemporalWireMode'],
    gates: ['G5'],
    findings: ['F11', 'F16', 'F17'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Emit strict ISO-8601 string or epoch-ms temporal codecs matching temporalWireKind.',
  },
  union_wire_codec: {
    id: 'union_wire_codec',
    layer: 'layer_wire',
    semanticsOwner: 'src/core/ir/plan-wire.ts',
    specSymbols: ['taggedUnionDefaultDiscriminator', 'untaggedObjectDisjoint', 'discriminatorCollides'],
    gates: ['G5'],
    findings: ['F11', 'F12', 'F13'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Ensure tagged union discriminators do not collide and untagged variants remain disjoint.',
  },
  map_wire_decode: {
    id: 'map_wire_decode',
    layer: 'layer_wire',
    semanticsOwner: 'src/core/ir/plan-wire.ts',
    specSymbols: ['wireKeyRequired', 'WireOptionMode'],
    gates: ['G5'],
    findings: ['F14'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Decode map entries strictly and reject coerced or malformed keys and values.',
  },
  store_transaction: {
    id: 'store_transaction',
    layer: 'layer_transaction',
    semanticsOwner: 'src/core/ir/plan-transaction.ts',
    specSymbols: ['storeIndexRank', 'storePreferCandidate'],
    gates: ['G3', 'G4'],
    findings: ['F06', 'F07', 'F09'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Execute StorePort updates atomically with snapshot isolation matching Core semantics.',
  },
  store_choose: {
    id: 'store_choose',
    layer: 'layer_transaction',
    semanticsOwner: 'src/core/ir/plan-transaction.ts',
    specSymbols: ['TransactionPlan', 'usesChoose'],
    gates: ['G3'],
    findings: ['F08'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Resolve action choose binders consistently against the active target StorePort.',
  },
  witness_decode: {
    id: 'witness_decode',
    layer: 'layer_witness',
    semanticsOwner: 'src/core/runtime/witness-decode.ts',
    specSymbols: ['witnessCacheVerdict', 'WitnessDecodeContract'],
    gates: ['G1', 'G2', 'G5', 'G6'],
    findings: ['F02', 'F03', 'F10', 'F18'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Decode witness envelopes strictly with version === 1 and no implicit coercion.',
  },
  workflow_step: {
    id: 'workflow_step',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/workflow/eval.ts',
    specSymbols: ['IrWorkflow', 'IrWorkflowStmt', 'evalWorkflow'],
    gates: ['G3'],
    findings: ['W01'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Lower and emit workflow step orchestrations cleanly alongside app code.',
  },
  view_projection: {
    id: 'view_projection',
    layer: 'layer_wire',
    semanticsOwner: 'src/core/ir/view-wire-plan.ts',
    specSymbols: ['IrView', 'classifyViewFieldPartition', 'classifyViewTaintAccess'],
    gates: ['G8'],
    findings: ['V01'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Enforce view two-safety non-interference and explicit declassify projections across targets.',
  },
  port_contract: {
    id: 'port_contract',
    layer: 'layer_execution',
    semanticsOwner: 'src/core/glue/port-plan.ts',
    specSymbols: ['PortPlan', 'PortOpPlan', 'ensureAreaPortPlans'],
    gates: ['G3'],
    findings: ['P01'],
    capabilities: ALL_SUPPORTED,
    remediation: 'Generate typed port interfaces and enforce transaction-boundary isolation on port operations.',
  },
});

const ORDERED_OP_IDS: readonly OperationId[] = Object.freeze(Object.keys(OPERATION_INVENTORY).sort() as OperationId[]);

/** Returns whether `feature` is permitted for `family`, delegating to the generated spec rule. */
export function isTargetFeatureAllowed(family: TargetFamily, feature: TargetFeature): boolean {
  return targetFeatureAllowed(family, feature);
}

/** Builds a validated capability set for `family`, throwing if any requested feature is disallowed. */
export function buildTargetCapabilities(family: TargetFamily, features: readonly TargetFeature[]): TargetCapabilitySet {
  for (const feat of features) {
    if (!isTargetFeatureAllowed(family, feat)) {
      throw new Error(`Target feature "${feat}" is not allowed for target family "${family}".`);
    }
  }
  const supported = new Set<OperationId>();
  for (const opId of ORDERED_OP_IDS) {
    if (OPERATION_INVENTORY[opId].capabilities[family] === 'cap_supported') {
      supported.add(opId);
    }
  }
  return { family, features: [...features], supportedOps: supported };
}

/** Fail-closed check ensuring every used operation is known and supported by `capabilities`. */
export function checkTargetCapabilities(usedOps: readonly PlanOpUsage[], capabilities: TargetCapabilitySet): readonly PlanDiagnostic[] {
  const diagnostics: PlanDiagnostic[] = [];
  const inventoryMap = OPERATION_INVENTORY as Readonly<Record<string, OperationInventoryEntry | undefined>>;
  for (const usage of usedOps) {
    const entry = inventoryMap[usage.op];
    if (entry === undefined) {
      diagnostics.push({
        code: 'PLAN_UNKNOWN_OP',
        severity: 'error',
        layer: 'layer_validation',
        target: capabilities.family,
        message: `Unknown semantic operation "${String(usage.op)}" used by "${usage.source.area}.${usage.source.symbol}".`,
        remediation: 'Register the operation in OPERATION_INVENTORY and provide target capability entries before emission.',
        source: usage.source,
      });
      continue;
    }
    const familyStatus = entry.capabilities[capabilities.family];
    if (familyStatus !== 'cap_supported' || !capabilities.supportedOps.has(usage.op)) {
      diagnostics.push({
        code: 'PLAN_UNSUPPORTED_OP',
        severity: 'error',
        layer: entry.layer,
        target: capabilities.family,
        message: `Operation "${usage.op}" is unsupported for target "${capabilities.family}" (used by "${usage.source.area}.${usage.source.symbol}").`,
        remediation: entry.remediation,
        source: usage.source,
      });
    }
  }
  return diagnostics;
}

/** Renders a deterministic Markdown capability matrix derived directly from `OPERATION_INVENTORY`. */
export function deriveSupportMatrix(): string {
  const header = [
    '| Operation | Layer | TS (`fam_ts`) | JS (`fam_js`) | Python (`fam_python`) | Rust (`fam_rust`) | Owner | Findings | Gates |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const rows = ORDERED_OP_IDS.map(opId => {
    const entry = OPERATION_INVENTORY[opId];
    return `| \`${entry.id}\` | \`${entry.layer}\` | \`${entry.capabilities.fam_ts}\` | \`${entry.capabilities.fam_js}\` | \`${entry.capabilities.fam_python}\` | \`${entry.capabilities.fam_rust}\` | \`${entry.semanticsOwner}\` | ${entry.findings.join(', ')} | ${entry.gates.join(', ')} |`;
  });
  return [...header, ...rows].join('\n');
}
