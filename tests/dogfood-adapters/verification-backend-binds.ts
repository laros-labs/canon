import {
  checkProgram,
  createDefaultVerificationBackendRegistry,
  escalateDecisionCheck,
  escalateLawObligationSync,
  extractAreaLawObligations,
  fromSpecObligationStatus,
  getOrLowerArea,
  isUnboundedProofStrength,
  makeProvedVerdict,
  makeUnknownVerdict,
  makeWitnessVerdict,
  parse,
  replayIrBindingWitnessSync,
  toSpecObligationStatus,
  type DecisionSolverOutcome,
  type EscalationAction,
  type ProofStrength,
  type ProofStrengthKind,
  type SolverVerdict,
  type UnknownReason,
  type VerdictKind,
  type WitnessReplayVerdict,
} from '../../src/core/index.ts';
import type { EvidenceContext as SpecEvidenceContext, ObligationStatus as SpecObligationStatus } from '../../src/core/canon_core.types.canon.ts';

function checkInline(src: string, file = 'vb_probe.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  if (parsed.ast === null) throw new Error(`Parse failed: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
  return checkProgram([{ file, ast: parsed.ast }]);
}

export function liveUnknownReasonDiagnostic(reason: UnknownReason): string | null {
  return makeUnknownVerdict('mock_solver', reason).diagnosticCode ?? null;
}

export function liveProofStrengthUnbounded(kind: ProofStrengthKind): boolean {
  const strength: ProofStrength =
    kind === 'strength_exhaustive_finite'
      ? { tag: 'exhaustive_finite' }
      : kind === 'strength_smt_unsat'
        ? { tag: 'smt_unsat' }
        : { tag: 'bounded', steps: 8, atoms: 3, int_bits: 16 };
  return isUnboundedProofStrength(strength);
}

const PURE_LAW_SPEC = `canon 1.0
area vb_replay
law bounded_pos [pure]
  because "Positive refined integer law for live replay probe."
{
  for any x: Int(min: 0, max: 10):
    x >= 5 implies x < 8
}`;

const CACHED_REPLAY_CHECK = checkInline(PURE_LAW_SPEC, 'vb_replay.canon');

export function liveWitnessReplayVerdict(
  questionIsGuard: boolean,
  replayValidInputs: boolean,
  guardHit: boolean,
  propertyHolds: boolean,
  adapterAgrees: boolean,
): WitnessReplayVerdict {
  const area = CACHED_REPLAY_CHECK.program.areas.get('vb_replay')!;
  const irArea = getOrLowerArea(area, CACHED_REPLAY_CHECK.program);
  const law = irArea.laws[0]!;
  const obligation = extractAreaLawObligations(area, CACHED_REPLAY_CHECK.program, { includeModel: true })[0]!;

  const xVal = !replayValidInputs
    ? -1n
    : questionIsGuard
      ? !guardHit
        ? 2n
        : propertyHolds
          ? 6n
          : 9n
      : propertyHolds
        ? 6n
        : 9n;

  const res = replayIrBindingWitnessSync({
    witness: { kind: 'ir_binding', bindings: { x: { kind: 'int', value: xVal } } },
    law,
    ...(questionIsGuard ? { plan: obligation.plan } : {}),
    questionIsGuard,
    irArea,
    area,
    program: CACHED_REPLAY_CHECK.program,
    adapterCheck: () => adapterAgrees,
  });
  return res.verdict;
}

const CLEAN_GRID_SPEC = `canon 1.0
area vb_clean
grid f(a: Bool) -> Int because "clean exhaustive grid" {
  | a     | => out |
  | true  | => 1   |
  | false | => 0   |
}`;

const UNCOVERED_GRID_SPEC = `canon 1.0
area vb_uncov
grid f(a: Bool) -> Int because "non-exhaustive grid" {
  | a    | => out |
  | true | => 1   |
}`;

const OVERSIZED_SKIP_SPEC = `canon 1.0
area vb_oversized
enum D = d0 | d1 | d2 | d3 | d4 | d5 | d6 | d7 | d8 | d9 | d10 | d11 | d12 | d13 | d14 | d15
grid f(a: D, b: D, c: D, d: D, e: D) -> Int because "oversized grid with skip when" {
  skip when a == d0 and b == d0 because "reserved pair"
  | a  | b  | c | d | e | => out |
  | d1 | d1 | _ | _ | _ | => 1   |
}`;

const CACHED_CLEAN = checkInline(CLEAN_GRID_SPEC, 'vb_clean.canon');
const CACHED_UNCOV = checkInline(UNCOVERED_GRID_SPEC, 'vb_uncov.canon');
const CACHED_OVERSIZED = checkInline(OVERSIZED_SKIP_SPEC, 'vb_oversized.canon');

export function liveDecisionEscalationCheck(
  nativeVerdict: VerdictKind,
  nativeUnknown: UnknownReason | null,
  hasSolver: boolean,
): EscalationAction {
  const checked =
    nativeVerdict === 'verdict_proved'
      ? CACHED_CLEAN
      : nativeVerdict === 'verdict_witness'
        ? CACHED_UNCOV
        : CACHED_OVERSIZED;
  const area = checked.program.areaOrder[0]!;
  const irArea = getOrLowerArea(area, checked.program);
  const gridDecl = area.spec.decls.find(d => d.kind === 'GridDecl')!;

  const registry = createDefaultVerificationBackendRegistry();
  if (nativeVerdict === 'verdict_unknown' && nativeUnknown !== null) {
    registry.register(
      {
        id: 'native',
        capabilities: ['check_decision'],
        verifySync: () => makeUnknownVerdict('native', nativeUnknown),
      },
      { override: true },
    );
  }
  let solverCalled = false;
  if (hasSolver) {
    registry.register({
      id: 'mock_sync',
      capabilities: ['check_decision'],
      verifySync: () => {
        solverCalled = true;
        return makeProvedVerdict('mock_sync', { tag: 'smt_unsat' });
      },
    });
  }
  const res = escalateDecisionCheck(
    {
      capability: 'check_decision',
      area,
      irArea,
      program: checked.program,
      target: { kind: 'grid', decl: gridDecl },
    },
    registry,
  );
  if (res.escalated && solverCalled) return 'escalate_to_solver';
  if (res.diagnostics.some(d => d.code === 'W308' || d.code === 'W409')) return 'emit_unknown_diagnostic';
  return 'keep_native_result';
}

export function liveDecisionSolverOutcome(
  verdict: VerdictKind,
  strength: ProofStrengthKind | null,
  replay: WitnessReplayVerdict,
): DecisionSolverOutcome {
  const area = CACHED_OVERSIZED.program.areas.get('vb_oversized')!;
  const irArea = getOrLowerArea(area, CACHED_OVERSIZED.program);
  const gridDecl = area.spec.decls.find(d => d.kind === 'GridDecl')!;

  let solverVerdict: SolverVerdict;
  if (verdict === 'verdict_proved') {
    const s: ProofStrength =
      strength === 'strength_exhaustive_finite'
        ? { tag: 'exhaustive_finite' }
        : strength === 'strength_smt_unsat'
          ? { tag: 'smt_unsat' }
          : { tag: 'bounded', steps: 4, atoms: 2, int_bits: 8 };
    solverVerdict = makeProvedVerdict('mock_solver', s);
  } else if (verdict === 'verdict_unknown') {
    solverVerdict = makeUnknownVerdict('mock_solver', 'budget_exhausted');
  } else {
    // Confirmed uncovered: (d2, d2, d0, d0, d0). Spurious (covered by row 1): (d1, d1, d0, d0, d0).
    const uncovered = replay === 'replay_confirmed_violation';
    const member = uncovered ? 'd2' : 'd1';
    const ordinal = uncovered ? 2 : 1;
    solverVerdict = makeWitnessVerdict('mock_solver', {
      kind: 'ir_binding',
      bindings: {
        a: { kind: 'enum', area: 'vb_oversized', name: 'D', member, ordinal },
        b: { kind: 'enum', area: 'vb_oversized', name: 'D', member, ordinal },
        c: { kind: 'enum', area: 'vb_oversized', name: 'D', member: 'd0', ordinal: 0 },
        d: { kind: 'enum', area: 'vb_oversized', name: 'D', member: 'd0', ordinal: 0 },
        e: { kind: 'enum', area: 'vb_oversized', name: 'D', member: 'd0', ordinal: 0 },
      },
    });
  }

  const registry = createDefaultVerificationBackendRegistry().register({
    id: 'mock_solver',
    capabilities: ['check_decision'],
    verifySync: () => solverVerdict,
  });
  const res = escalateDecisionCheck(
    {
      capability: 'check_decision',
      area,
      irArea,
      program: CACHED_OVERSIZED.program,
      target: { kind: 'grid', decl: gridDecl },
    },
    registry,
  );
  if (verdict === 'verdict_proved') {
    return res.diagnostics.length === 0 ? 'decision_proved_clean' : 'decision_keep_bounded_fallback';
  }
  if (verdict === 'verdict_witness') {
    return res.diagnostics.some(d => d.code === 'E302' || d.code === 'E303')
      ? 'decision_confirmed_violation'
      : 'decision_reject_spurious';
  }
  return 'decision_unknown_fallback';
}

const REACH_LAW_SPEC = `canon 1.0
area vb_reach
state {
  var n: Int = 0
}
action noop() -> Unit
  because "no-op action for prefix redundancy probe"
{
  state.n := state.n
}
action inc() -> Unit
  because "increment counter"
{
  state.n := state.n + 1
}
law reaches_one [reachable]
  because "guard hits once n >= 1 and fails when n >= 3"
{
  state.n >= 1 implies state.n < 3
}`;

const CACHED_REACH = checkInline(REACH_LAW_SPEC, 'vb_reach.canon');

export function liveObligationEscalationAction(
  nativeStatus: SpecObligationStatus,
  context: SpecEvidenceContext,
  hasSolverWithCap: boolean,
  hasAdapterCheck: boolean,
): EscalationAction {
  const area = CACHED_REACH.program.areas.get('vb_reach')!;
  const ob = extractAreaLawObligations(area, CACHED_REACH.program, {
    includeModel: true,
    adapters: ['mem'],
  }).find(o => o.context === (context === 'ctx_model_only' ? 'model_only' : 'adapter_observed'))!;

  const nativeOutcome = {
    obligationId: ob.id,
    area: ob.area,
    law: ob.law,
    mode: ob.mode,
    context: ob.context,
    ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
    status: fromSpecObligationStatus(nativeStatus),
    guardFingerprint: ob.guardFingerprint,
    guardHits: nativeStatus === 'ob_covered' ? 1 : 0,
    attempts: 1,
  };

  const registry = createDefaultVerificationBackendRegistry();
  if (hasSolverWithCap) {
    registry.register({
      id: 'mock_solver',
      capabilities: ['reach_trace'],
      verifySync: () => makeWitnessVerdict('mock_solver', { kind: 'action_trace', steps: [{ action: 'inc', args: {} }] }),
    });
  }

  const res = escalateLawObligationSync(ob, nativeOutcome, area, CACHED_REACH.program, {
    registry,
    ...(hasAdapterCheck ? { adapterCheck: () => true } : {}),
  });
  return res.escalated ? 'escalate_to_solver' : 'keep_native_result';
}

export function liveObligationEscalationStatus(
  verdict: VerdictKind,
  replay: WitnessReplayVerdict,
  strippedStillHits: boolean,
  unknownReason: UnknownReason | null,
): string {
  const area = CACHED_REACH.program.areas.get('vb_reach')!;
  const ob = extractAreaLawObligations(area, CACHED_REACH.program, { includeModel: true })[0]!;
  const nativeOutcome = {
    obligationId: ob.id,
    area: ob.area,
    law: ob.law,
    mode: ob.mode,
    context: ob.context,
    status: 'budget_exhausted' as const,
    guardFingerprint: ob.guardFingerprint,
    guardHits: 0,
    attempts: 1,
  };

  let solverVerdict: SolverVerdict;
  let adapterAgrees = true;

  if (verdict === 'verdict_proved') {
    solverVerdict = makeProvedVerdict('mock_solver', { tag: 'smt_unsat' });
  } else if (verdict === 'verdict_unknown') {
    solverVerdict = makeUnknownVerdict('mock_solver', unknownReason ?? 'budget_exhausted');
  } else {
    const incStep = { action: 'inc', args: {} };
    const steps =
      replay === 'replay_spurious_witness'
        ? []
        : replay === 'replay_confirmed_violation'
          ? [incStep, incStep, incStep]
          : replay === 'replay_adapter_mismatch'
            ? [incStep]
            : strippedStillHits
              ? [incStep, incStep]
              : [incStep];
    if (replay === 'replay_adapter_mismatch') adapterAgrees = false;
    solverVerdict = makeWitnessVerdict('mock_solver', { kind: 'action_trace', steps });
  }

  const registry = createDefaultVerificationBackendRegistry().register({
    id: 'mock_solver',
    capabilities: ['reach_trace'],
    verifySync: () => solverVerdict,
  });

  const res = escalateLawObligationSync(ob, nativeOutcome, area, CACHED_REACH.program, {
    registry,
    adapterCheck: () => adapterAgrees,
  });
  return toSpecObligationStatus(res.outcome.status);
}

export function livePrefixRedundantTraceStatus(): string {
  const area = CACHED_REACH.program.areas.get('vb_reach')!;
  const ob = extractAreaLawObligations(area, CACHED_REACH.program, { includeModel: true })[0]!;
  const nativeOutcome = {
    obligationId: ob.id,
    area: ob.area,
    law: ob.law,
    mode: ob.mode,
    context: ob.context,
    status: 'budget_exhausted' as const,
    guardFingerprint: ob.guardFingerprint,
    guardHits: 0,
    attempts: 1,
  };
  const registry = createDefaultVerificationBackendRegistry().register({
    id: 'mock_solver',
    capabilities: ['reach_trace'],
    verifySync: () =>
      makeWitnessVerdict('mock_solver', {
        kind: 'action_trace',
        steps: [
          { action: 'noop', args: {} },
          { action: 'inc', args: {} },
        ],
      }),
  });
  const res = escalateLawObligationSync(ob, nativeOutcome, area, CACHED_REACH.program, { registry });
  return toSpecObligationStatus(res.outcome.status);
}
