/**
 * Decision-table (`grid`, `cases` rule, `match`) portfolio escalation (`check_decision`).
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { makeDiagnostic, type Diagnostic, type Span } from '../diagnostics.ts';
import { fileForSpan } from '../env.ts';
import {
  classifyDecisionSolverOutcome,
  decisionEscalationAction,
  proofStrengthKind,
} from './canon_verification_backend.rules.canon.ts';
import { nativeVerificationBackend } from './native-backend.ts';
import type { VerificationBackendRegistry } from './registry.ts';
import { replayDecisionWitness } from './replay-decision.ts';
import {
  diagnosticCodeForUnknownReason,
  makeUnknownVerdict,
  verdictKindOf,
  type CheckDecisionQuestion,
  type SolverVerdict,
  type VerificationBackend,
  type VerificationQuestion,
} from './types.ts';

export function makeUnknownWarningDiagnostic(
  verdict: Extract<SolverVerdict, { readonly kind: 'unknown' }>,
  file: string,
  span: Span,
  areaName: string,
  subject: string,
): Diagnostic | undefined {
  const code = verdict.diagnosticCode ?? diagnosticCodeForUnknownReason(verdict.reason);
  if (code === undefined) return undefined;
  const detail = verdict.detail !== undefined ? `: ${verdict.detail}` : '';
  const msg =
    code === 'W308'
      ? `Verification backend "${verdict.backendId}" timed out while checking ${subject}${detail}.`
      : `Verification backend "${verdict.backendId}" hit integer bitwidth saturation while checking ${subject}${detail}.`;
  return makeDiagnostic(code, file, span, msg, { area: areaName });
}

export async function runBackendAsync(backend: VerificationBackend, question: VerificationQuestion): Promise<SolverVerdict> {
  if (typeof backend.verify === 'function') return await backend.verify(question);
  return backend.verifySync!(question);
}

export interface DecisionEscalationResult {
  readonly verdict: SolverVerdict;
  readonly diagnostics: readonly Diagnostic[];
  readonly escalated: boolean;
}

function spanAndNameOfDecision(q: CheckDecisionQuestion): { readonly span: Span; readonly label: string } {
  if (q.target.kind === 'grid') return { span: q.target.decl.name.span, label: `grid "${q.target.decl.name.name}"` };
  if (q.target.kind === 'rule') return { span: q.target.decl.name.span, label: `rule "${q.target.decl.name.name}"` };
  return { span: q.target.match.expr.span, label: 'match expression' };
}

function isNonEscalatableDecision(q: CheckDecisionQuestion): boolean {
  if (q.target.kind !== 'rule') return false;
  const entry = q.area.callables.get(q.target.decl.name.name);
  return entry !== undefined && entry.kind === 'rule' && entry.purity !== 'pure';
}

function extractNativeDecisionDiagnostics(verdict: SolverVerdict): readonly Diagnostic[] {
  if (verdict.kind === 'witness') return verdict.witness.kind === 'ir_binding' ? (verdict.witness.diagnostics ?? []) : [];
  if (verdict.kind === 'unknown') return verdict.fallbackDiagnostics ?? [];
  return [];
}

function finalizeDecisionSolverVerdict(
  question: CheckDecisionQuestion,
  nativeVerdict: SolverVerdict,
  solverVerdict: SolverVerdict,
): DecisionEscalationResult {
  const { span, label } = spanAndNameOfDecision(question);
  const file = fileForSpan(question.area, span);
  const nativeFallback = nativeVerdict.kind === 'unknown' ? (nativeVerdict.fallbackDiagnostics ?? []) : [];

  const replayed =
    solverVerdict.kind === 'witness' && solverVerdict.witness.kind === 'ir_binding'
      ? replayDecisionWitness({
          witness: solverVerdict.witness,
          target: question.target,
          area: question.area,
          program: question.program,
        })
      : undefined;

  const strengthKind = solverVerdict.kind === 'proved' ? proofStrengthKind(solverVerdict.strength) : null;
  const outcome = classifyDecisionSolverOutcome(
    verdictKindOf(solverVerdict),
    strengthKind,
    replayed?.verdict ?? 'replay_spurious_witness',
  );

  if (outcome === 'decision_proved_clean') {
    return { verdict: solverVerdict, diagnostics: [], escalated: true };
  }
  if (outcome === 'decision_keep_bounded_fallback') {
    return { verdict: solverVerdict, diagnostics: nativeFallback, escalated: true };
  }
  if (outcome === 'decision_confirmed_violation' && replayed?.confirmedKind !== undefined) {
    const code = replayed.confirmedKind === 'uncovered' ? 'E302' : 'E303';
    const wText = replayed.formattedWitness ?? '<witness>';
    const msg =
      code === 'E302'
        ? `Non-exhaustive ${label} (confirmed by "${solverVerdict.backendId}" + runtime replay); uncovered case: ${wText}.`
        : `Overlapping clauses in ${label} (confirmed by "${solverVerdict.backendId}" + runtime replay) on ${wText}.`;
    const diag = makeDiagnostic(code, file, span, msg, { area: question.area.areaName });
    return { verdict: solverVerdict, diagnostics: [diag], escalated: true };
  }
  if (outcome === 'decision_reject_spurious') {
    const rejected = makeUnknownVerdict(solverVerdict.backendId, 'budget_exhausted', {
      detail: `Rejected spurious witness from "${solverVerdict.backendId}": ${replayed?.reason ?? 'failed runtime replay'}`,
      fallbackDiagnostics: nativeFallback,
    });
    return { verdict: rejected, diagnostics: nativeFallback, escalated: true };
  }
  if (solverVerdict.kind === 'unknown') {
    const warn = makeUnknownWarningDiagnostic(solverVerdict, file, span, question.area.areaName, label);
    return {
      verdict: solverVerdict,
      diagnostics: warn !== undefined ? [warn, ...nativeFallback] : nativeFallback,
      escalated: true,
    };
  }
  return { verdict: nativeVerdict, diagnostics: nativeFallback, escalated: true };
}

function decideNativeFastPath(
  question: CheckDecisionQuestion,
  nativeVerdict: SolverVerdict,
  hasSolver: boolean,
): DecisionEscalationResult | null {
  const { span, label } = spanAndNameOfDecision(question);
  const file = fileForSpan(question.area, span);
  const nativeDiags = extractNativeDecisionDiagnostics(nativeVerdict);

  if (isNonEscalatableDecision(question)) {
    return { verdict: nativeVerdict, diagnostics: nativeDiags, escalated: false };
  }
  const nativeUnknown = nativeVerdict.kind === 'unknown' ? nativeVerdict.reason : null;
  const action = decisionEscalationAction(verdictKindOf(nativeVerdict), nativeUnknown, hasSolver);

  if (action === 'keep_native_result') {
    return { verdict: nativeVerdict, diagnostics: nativeDiags, escalated: false };
  }
  if (action === 'emit_unknown_diagnostic' && nativeVerdict.kind === 'unknown') {
    const warn = makeUnknownWarningDiagnostic(nativeVerdict, file, span, question.area.areaName, label);
    return { verdict: nativeVerdict, diagnostics: warn !== undefined ? [warn, ...nativeDiags] : nativeDiags, escalated: false };
  }
  return null;
}

function runNativeSync(registry: VerificationBackendRegistry, question: VerificationQuestion): SolverVerdict {
  const native = registry.get('native') ?? nativeVerificationBackend;
  const fn = typeof native.verifySync === 'function' ? native.verifySync.bind(native) : nativeVerificationBackend.verifySync!;
  return fn(question);
}

/** Synchronous portfolio escalation for `check_decision` (used by `checkDecisions` / `checkProgram`). */
export function escalateDecisionCheck(
  question: CheckDecisionQuestion,
  registry: VerificationBackendRegistry,
  options?: { readonly preferredSolverId?: string },
): DecisionEscalationResult {
  const nativeVerdict = runNativeSync(registry, question);
  const solver = registry.findSolverFor('check_decision', {
    ...(options?.preferredSolverId !== undefined ? { preferredId: options.preferredSolverId } : {}),
    excludeNative: true,
    syncOnly: true,
  });
  const fast = decideNativeFastPath(question, nativeVerdict, solver !== undefined);
  if (fast !== null || solver === undefined) {
    return fast ?? { verdict: nativeVerdict, diagnostics: extractNativeDecisionDiagnostics(nativeVerdict), escalated: false };
  }
  return finalizeDecisionSolverVerdict(question, nativeVerdict, solver.verifySync!(question));
}

/** Asynchronous portfolio escalation for `check_decision` (enables async WASM Z3 solvers). */
export async function escalateDecisionCheckAsync(
  question: CheckDecisionQuestion,
  registry: VerificationBackendRegistry,
  options?: { readonly preferredSolverId?: string },
): Promise<DecisionEscalationResult> {
  const native = registry.get('native') ?? nativeVerificationBackend;
  const nativeVerdict = await runBackendAsync(native, question);
  const solver = registry.findSolverFor('check_decision', {
    ...(options?.preferredSolverId !== undefined ? { preferredId: options.preferredSolverId } : {}),
    excludeNative: true,
  });
  const fast = decideNativeFastPath(question, nativeVerdict, solver !== undefined);
  if (fast !== null || solver === undefined) {
    return fast ?? { verdict: nativeVerdict, diagnostics: extractNativeDecisionDiagnostics(nativeVerdict), escalated: false };
  }
  const solverVerdict = await runBackendAsync(solver, question);
  return finalizeDecisionSolverVerdict(question, nativeVerdict, solverVerdict);
}
