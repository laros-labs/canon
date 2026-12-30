import { describe, expect, test } from 'bun:test';
import {
  checkDecisionsAsync,
  checkProgram,
  createDefaultVerificationBackendRegistry,
  escalateAreaObligationsWithPortfolio,
  extractAreaLawObligations,
  getOrLowerArea,
  isUnboundedProofStrength,
  isVerificationBackend,
  makeProvedVerdict,
  makeUnknownVerdict,
  makeWitnessVerdict,
  MATCH_SCRUTINEE_BINDING,
  NATIVE_BACKEND_ID,
  nativeVerificationBackend,
  parse,
  replayActionTraceWitness,
  replayDecisionWitness,
  replayIrBindingWitness,
  runPureLawPortfolio,
  VerificationBackendRegistry,
  type ObligationOutcome,
  type VerificationBackend,
} from '../src/core/index.ts';

function parseInline(src: string, file = 'test.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  return { file, ast: parsed.ast! };
}

const OVERSIZED_SKIP_GRID_SRC = `canon 1.0
area big_grid
enum D = d0 | d1 | d2 | d3 | d4 | d5 | d6 | d7 | d8 | d9 | d10 | d11 | d12 | d13 | d14 | d15
grid classify(a: D, b: D, c: D, d: D, e: D) -> Int
  because "oversized grid with skip when exceeding 65536 combinations"
{
  skip when a == d0 and b == d0 because "reserved pair"
  | a  | b  | c | d | e | => out |
  | d1 | d1 | _ | _ | _ | => 1   |
  | d1 | d1 | _ | _ | _ | => 2   |
}`;

const CLEAN_GRID_SRC = `canon 1.0
area clean_grid
grid toggle(a: Bool) -> Bool
  because "exhaustive boolean grid"
{
  | a     | => out   |
  | true  | => false |
  | false | => true  |
}`;

describe('VerificationBackendRegistry', () => {
  test('registers, resolves aliases, enforces conflicts, overrides, clones, and filters by capability', () => {
    expect(new VerificationBackendRegistry().list()).toEqual([]);
    const reg = createDefaultVerificationBackendRegistry();
    expect(reg.has(NATIVE_BACKEND_ID)).toBe(true);
    expect(reg.get('default')?.id).toBe('native');
    expect(reg.get('canon')?.id).toBe('native');
    expect(reg.findSolverFor('check_decision')).toBeUndefined();

    const mockZ3: VerificationBackend = {
      id: 'z3',
      aliases: ['smt'],
      description: 'Mock SMT solver',
      capabilities: ['check_decision', 'solve_guard', 'prove_pure'],
      verifySync: () => makeProvedVerdict('z3', { tag: 'smt_unsat' }),
    };
    const mockAlloy: VerificationBackend = {
      id: 'alloy',
      aliases: ['bounded'],
      capabilities: ['reach_trace'],
      verify: async () => makeProvedVerdict('alloy', { tag: 'bounded', steps: 10, atoms: 4, int_bits: 16 }),
    };

    reg.register(mockZ3).register(mockAlloy);
    expect(reg.get('smt')?.id).toBe('z3');
    expect(reg.get('bounded')?.id).toBe('alloy');
    expect(reg.findSolverFor('check_decision')?.id).toBe('z3');
    expect(reg.findSolverFor('reach_trace')?.id).toBe('alloy');
    expect(reg.findSolverFor('reach_trace', { syncOnly: true })).toBeUndefined();
    expect(reg.findSolverFor('check_decision', { preferredId: 'alloy' })).toBeUndefined();
    expect(reg.listByCapability('solve_guard', { excludeIds: ['native'] }).map(b => b.id)).toEqual(['z3']);

    // Duplicate & alias collision rejection
    expect(() => reg.register(mockZ3)).toThrow(/already registered/);
    expect(() =>
      reg.register({
        id: 'smt',
        capabilities: ['prove_pure'],
        verify: () => makeUnknownVerdict('smt', 'timeout'),
      }),
    ).toThrow(/conflicts with existing alias/);

    // Override replaces aliases cleanly
    reg.register({ ...mockZ3, aliases: ['smt2'] }, { override: true });
    expect(reg.get('smt')).toBeUndefined();
    expect(reg.get('smt2')?.id).toBe('z3');

    // Clone isolates mutations
    const copy = reg.clone();
    copy.register({
      id: 'cvc5',
      capabilities: ['prove_pure'],
      verify: () => makeUnknownVerdict('cvc5', 'budget_exhausted'),
    });
    expect(copy.has('cvc5')).toBe(true);
    expect(reg.has('cvc5')).toBe(false);
  });

  test('isVerificationBackend validates shape, capabilities, and handlers', () => {
    expect(isVerificationBackend(nativeVerificationBackend)).toBe(true);
    expect(isVerificationBackend({ id: '', capabilities: ['prove_pure'], verifySync: () => ({}) })).toBe(false);
    expect(isVerificationBackend({ id: 'x', capabilities: [], verifySync: () => ({}) })).toBe(false);
    expect(isVerificationBackend({ id: 'x', capabilities: ['bogus'], verifySync: () => ({}) })).toBe(false);
    expect(isVerificationBackend({ id: 'x', capabilities: ['prove_pure'] })).toBe(false);
  });
});

describe('ProofStrength & UnknownReason diagnostics', () => {
  test('distinguishes unbounded proofs from bounded proofs and maps W308 / W409', () => {
    expect(isUnboundedProofStrength({ tag: 'exhaustive_finite' })).toBe(true);
    expect(isUnboundedProofStrength({ tag: 'smt_unsat' })).toBe(true);
    expect(isUnboundedProofStrength({ tag: 'bounded', steps: 12, atoms: 4, int_bits: 16 })).toBe(false);

    expect(makeUnknownVerdict('z3', 'timeout').diagnosticCode).toBe('W308');
    expect(makeUnknownVerdict('z3', 'int_bitwidth_saturated').diagnosticCode).toBe('W409');
    expect(makeUnknownVerdict('z3', 'budget_exhausted').diagnosticCode).toBeUndefined();
    expect(makeUnknownVerdict('z3', 'unsupported_fragment').diagnosticCode).toBeUndefined();
  });
});

describe('Native VerificationBackend fast path', () => {
  test('prove_pure proves finite laws, catches counterexamples, and returns unknown for unbounded/oversized', () => {
    const file = parseInline(`canon 1.0
area pure_laws
law holds [pure] because "always true on 0..5" {
  for any x: Int(min: 0, max: 5): x + 1 > x
}
law fails [pure] because "fails at x == 5" {
  for any x: Int(min: 0, max: 5): x < 5
}
law unbounded [pure] because "unbounded Int" {
  for any x: Int: x == x
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('pure_laws')!;
    const irArea = getOrLowerArea(area, checked.program);

    const vHolds = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'holds')!,
    });
    expect(vHolds.kind).toBe('proved');
    if (vHolds.kind === 'proved') expect(vHolds.strength).toEqual({ tag: 'exhaustive_finite' });

    const vFails = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'fails')!,
    });
    expect(vFails.kind).toBe('witness');
    if (vFails.kind === 'witness' && vFails.witness.kind === 'ir_binding') {
      expect(vFails.witness.bindings['x']).toEqual({ kind: 'int', value: 5n });
    }

    const vBudget = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'holds')!,
      budget: { maxCandidates: 2 },
    });
    expect(vBudget.kind).toBe('unknown');
    if (vBudget.kind === 'unknown') expect(vBudget.reason).toBe('budget_exhausted');

    const vUnbounded = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'unbounded')!,
    });
    expect(vUnbounded.kind).toBe('unknown');
    if (vUnbounded.kind === 'unknown') expect(vUnbounded.reason).toBe('unsupported_fragment');
  });

  test('solve_guard and reach_trace find concrete witnesses via native engine', () => {
    const file = parseInline(`canon 1.0
area guard_reach
state { var count: Int = 0 }
action bump() -> Unit because "bump counter" { state.count := state.count + 1 }
law guard_sat [pure] because "hits at x == 4" {
  for any x: Int(min: 0, max: 5): x == 4 implies x > 0
}
law guard_unsat [pure] because "never hits" {
  for any x: Int(min: 0, max: 5): x == 9 implies x > 0
}
law reaches_two [reachable] because "reaches count == 2 in 2 steps" {
  state.count == 2 implies state.count >= 2
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('guard_reach')!;
    const irArea = getOrLowerArea(area, checked.program);
    const obligations = extractAreaLawObligations(area, checked.program, { includeModel: true });

    const obSat = obligations.find(o => o.law === 'guard_sat')!;
    const vSat = nativeVerificationBackend.verifySync!({
      capability: 'solve_guard',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'guard_sat')!,
      obligation: obSat,
    });
    expect(vSat.kind).toBe('witness');
    if (vSat.kind === 'witness' && vSat.witness.kind === 'ir_binding') {
      expect(vSat.witness.bindings['x']).toEqual({ kind: 'int', value: 4n });
    }

    const obUnsat = obligations.find(o => o.law === 'guard_unsat')!;
    const vUnsat = nativeVerificationBackend.verifySync!({
      capability: 'solve_guard',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'guard_unsat')!,
      obligation: obUnsat,
    });
    expect(vUnsat.kind).toBe('proved');

    const obReach = obligations.find(o => o.law === 'reaches_two')!;
    const vReach = nativeVerificationBackend.verifySync!({
      capability: 'reach_trace',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'reaches_two')!,
      obligation: obReach,
    });
    expect(vReach.kind).toBe('witness');
    if (vReach.kind === 'witness' && vReach.witness.kind === 'action_trace') {
      expect(vReach.witness.steps.length).toBe(2);
    }
  });
});

describe('Portfolio escalation in checkProgram / checkDecisions', () => {
  test('native fast path never invokes solver on clean exhaustive grid', () => {
    let solverCalls = 0;
    const registry = createDefaultVerificationBackendRegistry().register({
      id: 'mock_smt',
      capabilities: ['check_decision'],
      verifySync: () => {
        solverCalls += 1;
        return makeProvedVerdict('mock_smt', { tag: 'smt_unsat' });
      },
    });
    const res = checkProgram([parseInline(CLEAN_GRID_SRC, 'clean_grid.canon')], { verificationBackends: registry });
    expect(res.diagnostics).toEqual([]);
    expect(solverCalls).toBe(0);
    expect(res.decisionVerdicts?.get('clean_grid::grid::toggle')?.kind).toBe('proved');
  });

  test('oversized skip-when grid escalates to solver: proved suppresses E306, replayed witnesses emit E302/E303, spurious rejected, timeout->W308, bitwidth->W409', () => {
    const file = parseInline(OVERSIZED_SKIP_GRID_SRC, 'big_grid.canon');

    // Without solver -> preserves native E306
    const baseline = checkProgram([file]);
    expect(baseline.diagnostics.some(d => d.code === 'E306')).toBe(true);

    // 1. Solver proves smt_unsat -> suppresses E306
    const regProved = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () => makeProvedVerdict('mock_z3', { tag: 'smt_unsat' }),
    });
    const resProved = checkProgram([file], { verificationBackends: regProved });
    expect(resProved.diagnostics).toEqual([]);
    const vProved = resProved.decisionVerdicts?.get('big_grid::grid::classify');
    expect(vProved?.kind).toBe('proved');

    // 2. Solver returns genuine uncovered tuple -> replayed & confirmed as E302
    const regUncovered = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () =>
        makeWitnessVerdict('mock_z3', {
          kind: 'ir_binding',
          bindings: {
            a: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd2', ordinal: 2 },
            b: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd2', ordinal: 2 },
            c: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            d: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            e: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
          },
        }),
    });
    const resUncov = checkProgram([file], { verificationBackends: regUncovered });
    expect(resUncov.diagnostics.some(d => d.code === 'E302')).toBe(true);
    expect(resUncov.diagnostics.some(d => d.code === 'E306')).toBe(false);

    // 3. Solver returns genuine overlap tuple (d1, d1, ...) -> confirmed as E303
    const regOverlap = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () =>
        makeWitnessVerdict('mock_z3', {
          kind: 'ir_binding',
          bindings: {
            a: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd1', ordinal: 1 },
            b: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd1', ordinal: 1 },
            c: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            d: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            e: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
          },
        }),
    });
    const resOverlap = checkProgram([file], { verificationBackends: regOverlap });
    expect(resOverlap.diagnostics.some(d => d.code === 'E303')).toBe(true);

    // 4. Solver returns spurious witness (hits skip when a==d0 and b==d0) -> rejected, fallback E306 preserved
    const regSpurious = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () =>
        makeWitnessVerdict('mock_z3', {
          kind: 'ir_binding',
          bindings: {
            a: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            b: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            c: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            d: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
            e: { kind: 'enum', area: 'big_grid', name: 'D', member: 'd0', ordinal: 0 },
          },
        }),
    });
    const resSpurious = checkProgram([file], { verificationBackends: regSpurious });
    expect(resSpurious.diagnostics.some(d => d.code === 'E306')).toBe(true);
    expect(resSpurious.diagnostics.some(d => d.code === 'E302' || d.code === 'E303')).toBe(false);

    // 5. Solver timeout -> W308; int_bitwidth_saturated -> W409
    const regTimeout = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () => makeUnknownVerdict('mock_z3', 'timeout', { detail: '500ms budget' }),
    });
    expect(checkProgram([file], { verificationBackends: regTimeout }).diagnostics.some(d => d.code === 'W308')).toBe(true);

    const regBitwidth = createDefaultVerificationBackendRegistry().register({
      id: 'mock_alloy',
      capabilities: ['check_decision'],
      verifySync: () => makeUnknownVerdict('mock_alloy', 'int_bitwidth_saturated', { detail: '4-bit int overflow' }),
    });
    expect(checkProgram([file], { verificationBackends: regBitwidth }).diagnostics.some(d => d.code === 'W409')).toBe(true);
  });
});

describe('Portfolio escalation for law obligations & pure laws + replay trust boundary', () => {
  test('escalateAreaObligationsWithPortfolio enforces Release Gate #2, #6, adapter agreement, and W308/W409', async () => {
    const file = parseInline(`canon 1.0
area ob_port
state { var x: Int = 0 }
action inc() -> Unit because "inc" { state.x := state.x + 1 }
law sparse_pure [pure] because "sparse guard on refined int" {
  for any n: Int(min: 0, max: 1000): n == 777 implies n > 0
}
law deep_reach [reachable] because "reaches x >= 2" {
  state.x >= 2 implies state.x < 4
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('ob_port')!;
    const obligations = extractAreaLawObligations(area, checked.program, { includeModel: true });
    const pureOb = obligations.find(o => o.law === 'sparse_pure')!;
    const reachOb = obligations.find(o => o.law === 'deep_reach')!;

    const nativeOutcomes: ObligationOutcome[] = [
      {
        obligationId: pureOb.id,
        area: pureOb.area,
        law: pureOb.law,
        mode: pureOb.mode,
        context: pureOb.context,
        status: 'budget_exhausted',
        guardFingerprint: pureOb.guardFingerprint,
        guardHits: 0,
        attempts: 30,
      },
      {
        obligationId: reachOb.id,
        area: reachOb.area,
        law: reachOb.law,
        mode: reachOb.mode,
        context: reachOb.context,
        status: 'budget_exhausted',
        guardFingerprint: reachOb.guardFingerprint,
        guardHits: 0,
        attempts: 30,
      },
    ];

    // Valid witnesses for both -> both promoted to covered after runtime replay!
    const regGood = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['solve_guard', 'reach_trace'],
      verify: q => {
        if (q.capability === 'solve_guard') {
          return makeWitnessVerdict('mock_z3', { kind: 'ir_binding', bindings: { n: { kind: 'int', value: 777n } } });
        }
        return makeWitnessVerdict('mock_z3', {
          kind: 'action_trace',
          steps: [
            { action: 'inc', args: {} },
            { action: 'inc', args: {} },
          ],
        });
      },
    });

    const passGood = await escalateAreaObligationsWithPortfolio(obligations, nativeOutcomes, area, checked.program, {
      registry: regGood,
    });
    expect(passGood.diagnostics).toEqual([]);
    expect(passGood.escalatedIds).toEqual([pureOb.id, reachOb.id]);
    expect(passGood.report.summary.covered).toBe(2);

    // Out-of-domain refined witness (n == 9999) + proved-UNSAT reach guard -> NEITHER counts as covered!
    const regBad = createDefaultVerificationBackendRegistry().register({
      id: 'mock_bad',
      capabilities: ['solve_guard', 'reach_trace'],
      verify: q =>
        q.capability === 'solve_guard'
          ? makeWitnessVerdict('mock_bad', { kind: 'ir_binding', bindings: { n: { kind: 'int', value: 9999n } } })
          : makeProvedVerdict('mock_bad', { tag: 'smt_unsat' }),
    });
    const passBad = await escalateAreaObligationsWithPortfolio(obligations, nativeOutcomes, area, checked.program, {
      registry: regBad,
    });
    expect(passBad.report.summary.covered).toBe(0);
    expect(passBad.report.summary.budgetExhausted).toBe(2);

    // Adapter disagreement -> fails with E506!
    const passMismatch = await escalateAreaObligationsWithPortfolio(obligations, [nativeOutcomes[1]!], area, checked.program, {
      registry: regGood,
      adapterCheck: () => false,
    });
    expect(passMismatch.outcomes[0]!.status).toBe('failed');
    expect(passMismatch.diagnostics.some(d => d.code === 'E506')).toBe(true);

    // Already-covered native outcome is never escalated
    let invoked = false;
    const regSpy = createDefaultVerificationBackendRegistry().register({
      id: 'spy',
      capabilities: ['solve_guard'],
      verify: () => {
        invoked = true;
        return makeUnknownVerdict('spy', 'timeout');
      },
    });
    const alreadyCovered: ObligationOutcome = { ...nativeOutcomes[0]!, status: 'covered', guardHits: 1 };
    const passSkip = await escalateAreaObligationsWithPortfolio(obligations, [alreadyCovered], area, checked.program, {
      registry: regSpy,
    });
    expect(invoked).toBe(false);
    expect(passSkip.escalatedIds).toEqual([]);
  });

  test('runPureLawPortfolio escalates unbounded pure law and replays counterexamples', async () => {
    const file = parseInline(`canon 1.0
area pure_port
law unbounded_law [pure] because "unbounded int law" {
  for any x: Int: x < 100
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('pure_port')!;
    const irArea = getOrLowerArea(area, checked.program);
    const law = irArea.laws[0]!;

    // Confirmed counterexample x = 150 -> E506
    const regCex = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['prove_pure'],
      verify: () => makeWitnessVerdict('mock_z3', { kind: 'ir_binding', bindings: { x: { kind: 'int', value: 150n } } }),
    });
    const resCex = await runPureLawPortfolio({ law, area, program: checked.program, registry: regCex });
    expect(resCex.escalated).toBe(true);
    expect(resCex.diagnostics.some(d => d.code === 'E506')).toBe(true);

    // Spurious counterexample x = 10 (law holds!) -> rejected, no E506
    const regSpurious = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['prove_pure'],
      verify: () => makeWitnessVerdict('mock_z3', { kind: 'ir_binding', bindings: { x: { kind: 'int', value: 10n } } }),
    });
    const resSpurious = await runPureLawPortfolio({ law, area, program: checked.program, registry: regSpurious });
    expect(resSpurious.diagnostics).toEqual([]);
    expect(resSpurious.verdict.kind).toBe('unknown');

    // Timeout -> W308
    const regTimeout = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['prove_pure'],
      verify: () => makeUnknownVerdict('mock_z3', 'timeout'),
    });
    const resTimeout = await runPureLawPortfolio({ law, area, program: checked.program, registry: regTimeout });
    expect(resTimeout.diagnostics.some(d => d.code === 'W308')).toBe(true);
  });

  test('replay helpers directly validate IrBindingWitness, ActionTraceWitness, and DecisionQuestionTarget', async () => {
    const file = parseInline(`canon 1.0
area direct_replay
state { var n: Int = 0 }
action inc() -> Unit because "inc" { state.n := state.n + 1 }
law l [reachable] because "hits at n >= 1" {
  state.n >= 1 implies state.n < 2
}
grid g(b: Bool) -> Int because "simple grid" {
  | b    | => out |
  | true | => 1   |
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('direct_replay')!;
    const irArea = getOrLowerArea(area, checked.program);
    const law = irArea.laws[0]!;
    const ob = extractAreaLawObligations(area, checked.program, { includeModel: true })[0]!;

    const repTrace = await replayActionTraceWitness({
      witness: { kind: 'action_trace', steps: [{ action: 'inc', args: {} }] },
      law,
      plan: ob.plan,
      questionIsGuard: true,
      irArea,
      area,
      program: checked.program,
    });
    expect(repTrace.verdict).toBe('replay_confirmed_guard_hit');
    expect(repTrace.strippedStillHits).toBe(false);

    const gridDecl = area.spec.decls.find(d => d.kind === 'GridDecl')!;
    const repDec = replayDecisionWitness({
      witness: { kind: 'ir_binding', bindings: { b: { kind: 'bool', value: false } } },
      target: { kind: 'grid', decl: gridDecl },
      area,
      program: checked.program,
    });
    expect(repDec.verdict).toBe('replay_confirmed_violation');
    expect(repDec.confirmedKind).toBe('uncovered');

    const repIr = await replayIrBindingWitness({
      witness: { kind: 'ir_binding', bindings: {} },
      law,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(repIr.validInputs).toBe(false);
    expect(repIr.verdict).toBe('replay_spurious_witness');
  });
});

describe('Review hardening regressions (CRITICAL #1-#3, HIGH #4-#6, MEDIUM #7-#9)', () => {
  test('CRITICAL #1: bounded decision proof preserves E306 fallback; bounded pure proof sets provedUnbounded=false', async () => {
    const file = parseInline(OVERSIZED_SKIP_GRID_SRC, 'big_grid.canon');
    const regBounded = createDefaultVerificationBackendRegistry().register({
      id: 'mock_bmc',
      capabilities: ['check_decision', 'prove_pure'],
      verifySync: () => makeProvedVerdict('mock_bmc', { tag: 'bounded', steps: 8, atoms: 3, int_bits: 16 }),
      verify: () => makeProvedVerdict('mock_bmc', { tag: 'bounded', steps: 8, atoms: 3, int_bits: 16 }),
    });
    const checked = checkProgram([file], { verificationBackends: regBounded });
    expect(checked.diagnostics.some(d => d.code === 'E306')).toBe(true);
    expect(checked.decisionVerdicts?.get('big_grid::grid::classify')?.kind).toBe('proved');

    const pureFile = parseInline(`canon 1.0
area bounded_pure
law unbounded [pure] because "unbounded int law" {
  for any x: Int: x == x
}`);
    const pureChecked = checkProgram([pureFile]);
    const area = pureChecked.program.areas.get('bounded_pure')!;
    const irArea = getOrLowerArea(area, pureChecked.program);
    const pureRes = await runPureLawPortfolio({ law: irArea.laws[0]!, area, program: pureChecked.program, registry: regBounded });
    expect(pureRes.verdict.kind).toBe('proved');
    expect(pureRes.provedUnbounded).toBe(false);
  });

  test('CRITICAL #2: native prove_pure and solve_guard clamp > MAX_PRODUCT_DOMAIN and never return proved on 0 evaluations', () => {
    const file = parseInline(`canon 1.0
area huge_finite
law falsifiable [pure] because "fails at x==0 and y==0 over 100000 combos" {
  for any x: Int(min: 0, max: 999), y: Int(min: 0, max: 99):
    x > 0 or y > 0
}
law guard_sat [pure] because "guard satisfied over 100000 combos" {
  for any x: Int(min: 0, max: 999), y: Int(min: 0, max: 99):
    (x == 1 and y == 1) implies x == 1
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('huge_finite')!;
    const irArea = getOrLowerArea(area, checked.program);
    const obs = extractAreaLawObligations(area, checked.program, { includeModel: true });

    const vProve = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'falsifiable')!,
      budget: { maxCandidates: 200_000 },
    });
    expect(vProve.kind).toBe('unknown');
    if (vProve.kind === 'unknown') expect(vProve.reason).toBe('budget_exhausted');

    const vGuard = nativeVerificationBackend.verifySync!({
      capability: 'solve_guard',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'guard_sat')!,
      obligation: obs.find(o => o.law === 'guard_sat')!,
      budget: { maxCandidates: 200_000 },
    });
    expect(vGuard.kind).toBe('unknown');
    if (vGuard.kind === 'unknown') expect(vGuard.reason).toBe('budget_exhausted');
  });

  test('CRITICAL #3: adapter_observed never escalates/covers without an executed adapterCheck; supports per-adapter adapterChecks map', async () => {
    const file = parseInline(`canon 1.0
area adap_gate
state { var x: Int = 0 }
action inc() -> Unit because "inc" { state.x := state.x + 1 }
law hit_x [reachable] because "reaches x >= 1" {
  state.x >= 1 implies state.x < 5
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('adap_gate')!;
    const obs = extractAreaLawObligations(area, checked.program, { includeModel: false, adapters: ['pg', 'mem'] });
    const nativeOutcomes: ObligationOutcome[] = obs.map(ob => ({
      obligationId: ob.id,
      area: ob.area,
      law: ob.law,
      mode: ob.mode,
      context: ob.context,
      ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
      status: 'budget_exhausted',
      guardFingerprint: ob.guardFingerprint,
      guardHits: 0,
      attempts: 10,
    }));

    const reg = createDefaultVerificationBackendRegistry().register({
      id: 'mock_bmc',
      capabilities: ['reach_trace'],
      verify: () => makeWitnessVerdict('mock_bmc', { kind: 'action_trace', steps: [{ action: 'inc', args: {} }] }),
    });

    // Without adapterCheck -> neither adapter_observed obligation is escalated or covered
    const noAdap = await escalateAreaObligationsWithPortfolio(obs, nativeOutcomes, area, checked.program, { registry: reg });
    expect(noAdap.escalatedIds).toEqual([]);
    expect(noAdap.report.summary.covered).toBe(0);

    // With per-adapter adapterChecks map -> pg passes, mem disagrees -> pg covered, mem failed with E506 + counterexample!
    const seenAdapters: string[] = [];
    const withMap = await escalateAreaObligationsWithPortfolio(obs, nativeOutcomes, area, checked.program, {
      registry: reg,
      adapterChecks: {
        pg: (_w, ob) => {
          seenAdapters.push(ob?.adapter ?? '');
          return true;
        },
        mem: (_w, ob) => {
          seenAdapters.push(ob?.adapter ?? '');
          return false;
        },
      },
    });
    expect(seenAdapters).toEqual(['pg', 'mem']);
    expect(withMap.outcomes.find(o => o.adapter === 'pg')?.status).toBe('covered');
    const memOut = withMap.outcomes.find(o => o.adapter === 'mem')!;
    expect(memOut.status).toBe('failed');
    expect(memOut.counterexample).toBeDefined();
    expect(withMap.diagnostics.some(d => d.code === 'E506')).toBe(true);
  });

  test('HIGH #4: defensive CanonValue validation rejects malformed values without crashing, catches prefix redundancy, and rejects step quantifiers', async () => {
    const file = parseInline(`canon 1.0
area harden_replay
enum Color = red | blue
atom Tok bound 2
entity Item bound 2 { var v: Int = 0 }
state { var n: Int = 0 }
action noop() -> Unit because "noop" { state.n := state.n }
action inc() -> Unit because "inc" { state.n := state.n + 1 }
law color_law [pure] because "color law" { for any c: Color: c == red }
law tok_law [pure] because "atom law" { for any t: Tok: t == t }
law ent_law [any] because "entity law" { for any it: Item: it.v >= 0 }
law step_law [reachable] because "step law" { for any step: next(state.n) >= state.n }
law reach_n [reachable] because "reach n >= 1" { state.n >= 1 implies state.n < 5 }`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('harden_replay')!;
    const irArea = getOrLowerArea(area, checked.program);

    // Null/undefined value does not crash
    const rNull = await replayIrBindingWitness({
      witness: { kind: 'ir_binding', bindings: { c: null as never } },
      law: irArea.laws.find(l => l.name === 'color_law')!,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(rNull.verdict).toBe('replay_spurious_witness');

    // Spoofed enum area / ordinal rejected
    const rBadEnum = await replayIrBindingWitness({
      witness: { kind: 'ir_binding', bindings: { c: { kind: 'enum', area: 'other', name: 'Color', member: 'red', ordinal: 99 } } },
      law: irArea.laws.find(l => l.name === 'color_law')!,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(rBadEnum.verdict).toBe('replay_spurious_witness');

    // Atom handle exceeding bound 2 rejected
    const rBadAtom = await replayIrBindingWitness({
      witness: { kind: 'ir_binding', bindings: { t: { kind: 'handle', entityKind: 'Tok', id: 5 } } },
      law: irArea.laws.find(l => l.name === 'tok_law')!,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(rBadAtom.verdict).toBe('replay_spurious_witness');

    // Entity handle without RuntimeState rejected
    const rNoStateEnt = await replayIrBindingWitness({
      witness: { kind: 'ir_binding', bindings: { it: { kind: 'handle', entityKind: 'Item', id: 1 } } },
      law: irArea.laws.find(l => l.name === 'ent_law')!,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(rNoStateEnt.verdict).toBe('replay_spurious_witness');

    // Step quantifier explicitly rejected
    const rStep = await replayActionTraceWitness({
      witness: { kind: 'action_trace', steps: [{ action: 'inc', args: {} }] },
      law: irArea.laws.find(l => l.name === 'step_law')!,
      questionIsGuard: false,
      irArea,
      area,
      program: checked.program,
    });
    expect(rStep.verdict).toBe('replay_spurious_witness');
    expect(rStep.reason).toContain('Step-quantified');

    // Prefix redundancy [noop, inc] detected as strippedStillHits=true and does not bump guardHits
    const obReach = extractAreaLawObligations(area, checked.program, { includeModel: true }).find(o => o.law === 'reach_n')!;
    const rPrefix = await replayActionTraceWitness({
      witness: { kind: 'action_trace', steps: [{ action: 'noop', args: {} }, { action: 'inc', args: {} }] },
      law: irArea.laws.find(l => l.name === 'reach_n')!,
      plan: obReach.plan,
      questionIsGuard: true,
      irArea,
      area,
      program: checked.program,
    });
    expect(rPrefix.strippedStillHits).toBe(true);

    const regPrefix = createDefaultVerificationBackendRegistry().register({
      id: 'mock_bmc',
      capabilities: ['reach_trace'],
      verify: () =>
        makeWitnessVerdict('mock_bmc', { kind: 'action_trace', steps: [{ action: 'noop', args: {} }, { action: 'inc', args: {} }] }),
    });
    const escPrefix = await escalateAreaObligationsWithPortfolio(
      [obReach],
      [{
        obligationId: obReach.id,
        area: obReach.area,
        law: obReach.law,
        mode: obReach.mode,
        context: obReach.context,
        status: 'budget_exhausted',
        guardFingerprint: obReach.guardFingerprint,
        guardHits: 0,
        attempts: 1,
      }],
      area,
      checked.program,
      { registry: regPrefix },
    );
    expect(escPrefix.outcomes[0]!.status).toBe('budget_exhausted');
    expect(escPrefix.outcomes[0]!.guardHits).toBe(0);
  });

  test('HIGH #5 & #6 & MEDIUM #7-#9: refined_alias filtering, unverified catch-all honesty, StateReader non-escalation, dead_clause rejection, async checkDecisionsAsync, and scrutineeValue', async () => {
    // HIGH #5: refined_alias where predicate respected by native prove_pure
    const evenFile = parseInline(`canon 1.0
area even_area
type Even = Int(min: 0, max: 10) where self mod 2 == 0
law all_even [pure] because "every Even is divisible by 2" {
  for any x: Even: x mod 2 == 0
}`);
    const evenChecked = checkProgram([evenFile]);
    const evenArea = evenChecked.program.areas.get('even_area')!;
    const evenIr = getOrLowerArea(evenArea, evenChecked.program);
    const vEven = nativeVerificationBackend.verifySync!({
      capability: 'prove_pure',
      area: evenArea,
      irArea: evenIr,
      program: evenChecked.program,
      law: evenIr.laws[0]!,
    });
    expect(vEven.kind).toBe('proved');

    // HIGH #6 + MEDIUM #7: non-finite by priority rule is NOT proved exhaustive_finite; StateReader E306 never escalated
    const srFile = parseInline(`canon 1.0
area sr_area
state { var flag: Bool = false }
rule ok_sr(x: Int) -> Int by priority because "syntactic fallback" {
  when state.flag => 1
  otherwise => 0
}
rule bad_sr(x: Int) -> Int because "missing by priority + otherwise" {
  when state.flag => 1
}`);
    let solverCalls = 0;
    const regSolver = createDefaultVerificationBackendRegistry().register({
      id: 'mock_z3',
      capabilities: ['check_decision'],
      verifySync: () => {
        solverCalls += 1;
        return makeProvedVerdict('mock_z3', { tag: 'smt_unsat' });
      },
    });
    const srChecked = checkProgram([srFile], { verificationBackends: regSolver });
    expect(srChecked.decisionVerdicts?.get('sr_area::rule::ok_sr')?.kind).toBe('unknown');
    expect(srChecked.diagnostics.some(d => d.code === 'E306')).toBe(true);
    expect(solverCalls).toBe(0);

    // MEDIUM #7: dead_clause rejected as single-binding witness + byPriority short-circuits rule replay
    const prioFile = parseInline(`canon 1.0
area prio_area
rule safe_div(x: Int) -> Int by priority because "guard shields division" {
  when x == 0 => 0
  when 10 div x > 1 => 1
  otherwise => 2
}`);
    const prioChecked = checkProgram([prioFile]);
    const prioArea = prioChecked.program.areas.get('prio_area')!;
    const prioRule = prioArea.spec.decls.find(d => d.kind === 'RuleDecl')!;
    const repPrio = replayDecisionWitness({
      witness: { kind: 'ir_binding', bindings: { x: { kind: 'int', value: 0n } } },
      target: { kind: 'rule', decl: prioRule },
      area: prioArea,
      program: prioChecked.program,
    });
    expect(repPrio.validInputs).toBe(true);
    expect(repPrio.matchedClauses).toEqual([0]);

    const repDead = replayDecisionWitness({
      witness: { kind: 'ir_binding', decisionKind: 'dead_clause', bindings: { x: { kind: 'int', value: 0n } } },
      target: { kind: 'rule', decl: prioRule },
      area: prioArea,
      program: prioChecked.program,
    });
    expect(repDead.validInputs).toBe(false);

    // MEDIUM #8: wrong witness kind in prove_pure rejected cleanly
    const pureUnb = parseInline(`canon 1.0
area wrong_wk
law l [pure] because "unbounded" { for any x: Int: x >= 0 }`);
    const pureUnbChecked = checkProgram([pureUnb]);
    const wArea = pureUnbChecked.program.areas.get('wrong_wk')!;
    const wIr = getOrLowerArea(wArea, pureUnbChecked.program);
    const regWrongKind = createDefaultVerificationBackendRegistry().register({
      id: 'buggy',
      capabilities: ['prove_pure'],
      verify: () => makeWitnessVerdict('buggy', { kind: 'action_trace', steps: [] }),
    });
    const wrongRes = await runPureLawPortfolio({
      law: wIr.laws[0]!,
      area: wArea,
      program: pureUnbChecked.program,
      registry: regWrongKind,
    });
    expect(wrongRes.verdict.kind).toBe('unknown');

    // MEDIUM #9: checkDecisionsAsync supports async-only WASM Z3 solvers & forwards verificationBudget
    const bigChecked = checkProgram([parseInline(OVERSIZED_SKIP_GRID_SRC, 'big_grid.canon')], { skipStaticChecks: false });
    let seenBudgetTimeout: number | undefined;
    const asyncReg = createDefaultVerificationBackendRegistry().register({
      id: 'async_z3',
      capabilities: ['check_decision'],
      verify: async q => {
        seenBudgetTimeout = q.budget?.timeoutMs;
        return makeProvedVerdict('async_z3', { tag: 'smt_unsat' });
      },
    });
    const verdicts = new Map();
    const asyncDiags = await checkDecisionsAsync(bigChecked.program, [], [], {
      verificationBackends: asyncReg,
      verificationBudget: { timeoutMs: 1234 },
      decisionVerdicts: verdicts,
    });
    expect(asyncDiags).toEqual([]);
    expect(seenBudgetTimeout).toBe(1234);
    expect(verdicts.get('big_grid::grid::classify')?.kind).toBe('proved');

    // MEDIUM #9: explicit scrutineeValue / MATCH_SCRUTINEE_BINDING for match replay
    const matchFile = parseInline(`canon 1.0
area match_area
rule m(b: Bool) -> Int because "non-exhaustive match" = match b {
  | true => 1
}`);
    const matchChecked = checkProgram([matchFile]);
    const mArea = matchChecked.program.areas.get('match_area')!;
    const mRule = mArea.spec.decls.find(d => d.kind === 'RuleDecl')!;
    const matchExpr = mRule.body.kind === 'expr' && mRule.body.expr.kind === 'match' ? mRule.body.expr : undefined;
    expect(matchExpr).toBeDefined();
    const repMatch = replayDecisionWitness({
      witness: { kind: 'ir_binding', bindings: {}, scrutineeValue: { kind: 'bool', value: false } },
      target: { kind: 'match', match: { expr: matchExpr!, scrutineeType: { kind: 'bool' }, area: mArea } },
      area: mArea,
      program: matchChecked.program,
    });
    expect(repMatch.verdict).toBe('replay_confirmed_violation');
    expect(repMatch.confirmedKind).toBe('uncovered');
    expect(MATCH_SCRUTINEE_BINDING).toBe('$scrutinee');
  });
});
