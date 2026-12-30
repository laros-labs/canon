/**
 * Question & Verdict boundary for Canon's pluggable `VerificationBackend` contract over Core IR.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { GridDecl, RuleDecl } from '../ast.ts';
import type { CollectedMatch } from '../decision/common.ts';
import type { Diagnostic } from '../diagnostics.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { CanonValue } from '../eval/values.ts';
import type { IrArea, IrExpr, IrLaw, IrRule } from '../ir/types.ts';
import type { LawObligation } from '../law-obligations.ts';
import { hasValidPluginIdentity } from '../plugin-registry.ts';
import type { RuntimeState } from '../runtime/types.ts';
import type { CanonicalTrace } from '../runtime/witness-replay.ts';
import {
  proofStrengthIsUnbounded,
  proofStrengthKind,
  unknownReasonDiagnostic,
} from './canon_verification_backend.rules.canon.ts';
import {
  VERIFICATION_CAPABILITY_MEMBERS,
  type ProofStrength,
  type ProofStrengthKind,
  type UnknownReason,
  type VerdictKind,
  type VerificationCapability,
} from './canon_verification_backend.types.canon.ts';

export {
  assertDecisionSolverOutcome,
  assertEscalationAction,
  assertProofStrength,
  assertProofStrengthKind,
  assertUnknownReason,
  assertVerdictKind,
  assertVerificationCapability,
  assertWitnessReplayVerdict,
  DECISION_SOLVER_OUTCOME_MEMBERS,
  decodeDecisionSolverOutcome,
  decodeEscalationAction,
  decodeProofStrength,
  decodeProofStrengthKind,
  decodeUnknownReason,
  decodeVerdictKind,
  decodeVerificationCapability,
  decodeWitnessReplayVerdict,
  ESCALATION_ACTION_MEMBERS,
  PROOF_STRENGTH_KIND_MEMBERS,
  UNKNOWN_REASON_MEMBERS,
  VERDICT_KIND_MEMBERS,
  VERIFICATION_CAPABILITY_MEMBERS,
  WITNESS_REPLAY_VERDICT_MEMBERS,
  type DecisionSolverOutcome,
  type EscalationAction,
  type ProofStrength,
  type ProofStrengthKind,
  type UnknownReason,
  type VerdictKind,
  type VerificationCapability,
  type WitnessReplayVerdict,
} from './canon_verification_backend.types.canon.ts';

export type UnknownDiagnosticCode = 'W308' | 'W409';

/** Canonical binding key for match scrutinee witnesses when `scrutineeValue` is not set directly. */
export const MATCH_SCRUTINEE_BINDING = '$scrutinee';

export interface VerificationBudget {
  readonly timeoutMs?: number;
  readonly maxSteps?: number;
  readonly maxAtoms?: number;
  readonly intBits?: number;
  readonly maxCandidates?: number;
}

export type DecisionQuestionTarget =
  | { readonly kind: 'grid'; readonly decl: GridDecl; readonly irRule?: IrRule }
  | { readonly kind: 'rule'; readonly decl: RuleDecl; readonly irRule?: IrRule }
  | { readonly kind: 'match'; readonly match: CollectedMatch; readonly irExpr?: IrExpr };

export interface CheckDecisionQuestion {
  readonly capability: 'check_decision';
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly target: DecisionQuestionTarget;
  readonly existingDiagnostics?: readonly Diagnostic[];
  readonly budget?: VerificationBudget;
}

export interface SolveGuardQuestion {
  readonly capability: 'solve_guard';
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly law: IrLaw;
  readonly obligation: LawObligation;
  readonly initialState?: RuntimeState;
  readonly bounds?: Readonly<Record<string, number>>;
  readonly budget?: VerificationBudget;
}

export interface ReachTraceQuestion {
  readonly capability: 'reach_trace';
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly law: IrLaw;
  readonly obligation: LawObligation;
  readonly maxSteps?: number;
  readonly initialState?: RuntimeState;
  readonly bounds?: Readonly<Record<string, number>>;
  readonly budget?: VerificationBudget;
}

export interface ProvePureQuestion {
  readonly capability: 'prove_pure';
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly program: ProgramEnv;
  readonly law: IrLaw;
  readonly budget?: VerificationBudget;
}

export type VerificationQuestion =
  | CheckDecisionQuestion
  | SolveGuardQuestion
  | ReachTraceQuestion
  | ProvePureQuestion;

export interface VerificationTraceStep {
  readonly action: string;
  readonly args: Readonly<Record<string, CanonValue>>;
  readonly witnesses?: Readonly<Record<string, CanonValue>>;
}

export interface IrBindingWitness {
  readonly kind: 'ir_binding';
  readonly bindings: Readonly<Record<string, CanonValue>>;
  /** Explicit scrutinee value for `match` decision targets (preferred over magic binding keys). */
  readonly scrutineeValue?: CanonValue;
  /** Optional constructed state for stateful `[any]` laws carrying entity/state references. */
  readonly state?: RuntimeState;
  readonly decisionKind?: 'uncovered' | 'overlap' | 'dead_clause';
  readonly clauseIndices?: readonly number[];
  readonly diagnostics?: readonly Diagnostic[];
}

export interface ActionTraceWitness {
  readonly kind: 'action_trace';
  readonly steps: readonly VerificationTraceStep[];
  /** Optional quantified transition step (S -> S') distinct from prefix `steps` for `for any step` laws. */
  readonly transitionStep?: VerificationTraceStep;
  readonly bindings?: Readonly<Record<string, CanonValue>>;
  /** Optional BMC initial state, bounds, atom field assignments, and imported area states. */
  readonly initialState?: RuntimeState;
  readonly atomFields?: Readonly<Record<string, Readonly<Record<number, Readonly<Record<string, CanonValue>>>>>>;
  readonly bounds?: Readonly<Record<string, number>>;
  readonly imported?: ReadonlyMap<string, RuntimeState>;
  readonly canonicalTrace?: CanonicalTrace;
}

export type VerificationWitness = IrBindingWitness | ActionTraceWitness;

export type SolverVerdict<TWitness extends VerificationWitness = VerificationWitness> =
  | {
      readonly kind: 'witness';
      readonly backendId: string;
      readonly witness: TWitness;
      readonly detail?: string;
    }
  | {
      readonly kind: 'proved';
      readonly backendId: string;
      readonly strength: ProofStrength;
      readonly detail?: string;
    }
  | {
      readonly kind: 'unknown';
      readonly backendId: string;
      readonly reason: UnknownReason;
      readonly diagnosticCode?: UnknownDiagnosticCode;
      readonly fallbackDiagnostics?: readonly Diagnostic[];
      readonly detail?: string;
    };

/**
 * Pluggable verification backend contract built over Canon Core IR.
 *
 * Implementations (e.g. `'native'`, future `'z3'`, `'alloy'`) declare their supported
 * capabilities and implement `verifySync` (for synchronous static passes like `checkDecisions`)
 * and/or `verify` (for asynchronous obligation/property/decision verification).
 */
export interface VerificationBackend {
  readonly id: string;
  readonly description?: string;
  readonly aliases?: readonly string[];
  readonly capabilities: readonly VerificationCapability[];
  verifySync?(question: VerificationQuestion): SolverVerdict;
  verify?(question: VerificationQuestion): Promise<SolverVerdict> | SolverVerdict;
}

const CAPABILITY_SET: ReadonlySet<string> = new Set(VERIFICATION_CAPABILITY_MEMBERS);

/** Runtime type guard verifying that an unknown value satisfies {@link VerificationBackend}. */
export function isVerificationBackend(value: unknown): value is VerificationBackend {
  if (!hasValidPluginIdentity(value)) return false;
  if (!Array.isArray(value.capabilities) || value.capabilities.length === 0) return false;
  for (const cap of value.capabilities) {
    if (typeof cap !== 'string' || !CAPABILITY_SET.has(cap)) return false;
  }
  return typeof value.verifySync === 'function' || typeof value.verify === 'function';
}

/** Maps an {@link UnknownReason} to its Canon diagnostic warning code (`W308`/`W409`) or `undefined`. */
export function diagnosticCodeForUnknownReason(reason: UnknownReason): UnknownDiagnosticCode | undefined {
  const code = unknownReasonDiagnostic(reason);
  return code === 'W308' || code === 'W409' ? code : undefined;
}

/** Classifies a {@link ProofStrength} via the spec-generated rule. */
export function classifyProofStrength(strength: ProofStrength): ProofStrengthKind {
  return proofStrengthKind(strength);
}

/** Returns `true` when `strength` establishes an unbounded proof (`exhaustive_finite` or `smt_unsat`). */
export function isUnboundedProofStrength(strength: ProofStrength): boolean {
  return proofStrengthIsUnbounded(proofStrengthKind(strength));
}

/** Maps a {@link SolverVerdict} to its spec-level {@link VerdictKind}. */
export function verdictKindOf(verdict: SolverVerdict): VerdictKind {
  switch (verdict.kind) {
    case 'witness':
      return 'verdict_witness';
    case 'proved':
      return 'verdict_proved';
    case 'unknown':
      return 'verdict_unknown';
  }
}

export function makeWitnessVerdict<TWitness extends VerificationWitness>(
  backendId: string,
  witness: TWitness,
  detail?: string,
): Extract<SolverVerdict<TWitness>, { readonly kind: 'witness' }> {
  return {
    kind: 'witness',
    backendId,
    witness,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function makeProvedVerdict(
  backendId: string,
  strength: ProofStrength,
  detail?: string,
): Extract<SolverVerdict, { readonly kind: 'proved' }> {
  return {
    kind: 'proved',
    backendId,
    strength,
    ...(detail !== undefined ? { detail } : {}),
  };
}

export function makeUnknownVerdict(
  backendId: string,
  reason: UnknownReason,
  opts?: { readonly detail?: string; readonly fallbackDiagnostics?: readonly Diagnostic[] },
): Extract<SolverVerdict, { readonly kind: 'unknown' }> {
  const diagnosticCode = diagnosticCodeForUnknownReason(reason);
  return {
    kind: 'unknown',
    backendId,
    reason,
    ...(diagnosticCode !== undefined ? { diagnosticCode } : {}),
    ...(opts?.fallbackDiagnostics !== undefined ? { fallbackDiagnostics: opts.fallbackDiagnostics } : {}),
    ...(opts?.detail !== undefined ? { detail: opts.detail } : {}),
  };
}

export function backendSupportsCapability(backend: VerificationBackend, capability: VerificationCapability): boolean {
  return backend.capabilities.includes(capability);
}
