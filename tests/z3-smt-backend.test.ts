import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  checkDecisionsAsync,
  checkProgram,
  classifySemTypeFragment,
  createDefaultVerificationBackendRegistry,
  createZ3VerificationBackend,
  decodeSmtTerm,
  encodeDecisionCheckSmt,
  encodeProvePureSmt,
  encodeSolveGuardSmt,
  encodeView2SafetySmt,
  escalateAreaObligationsWithPortfolio,
  evalSExprBigInt,
  evalSExprBool,
  evalSExprString,
  extractAreaLawObligations,
  getOrLowerArea,
  lowerIrPatToSmt,
  makeProvedVerdict,
  parse,
  parseSExprs,
  parseSmtModelValues,
  runPureLawPortfolio,
  smtIdent,
  smtIntLit,
  smtStringLit,
  verifyView2SafetyWithSmt,
  type ObligationOutcome,
  type SmtLowerContext,
  type SmtRawResult,
  type SmtSolverExecutor,
} from '../src/core/index.ts';

let cachedWasmApi: {
  em: {
    _malloc: (n: number) => number;
    _free: (p: number) => void;
    HEAPU8: Uint8Array;
    async_call: (fn: () => void) => Promise<string>;
    _async_Z3_eval_smtlib2_string: (ctx: unknown, ptr: number) => void;
  };
  Z3: { mk_config: () => unknown; del_config: (c: unknown) => void; mk_context: (c: unknown) => unknown; del_context: (c: unknown) => void };
} | null | undefined;

async function loadLiveZ3Executor(): Promise<SmtSolverExecutor | null> {
  const driverPath = '../src/cli/z3-driver.ts';
  try {
    const mod = (await import(driverPath)) as { detectZ3Executor?: () => Promise<SmtSolverExecutor | null> };
    if (typeof mod.detectZ3Executor === 'function') {
      const det = await mod.detectZ3Executor();
      if (det !== null) return det;
    }
  } catch {
    // CLI driver absent in isolated Core worktree; try direct z3-solver WASM fallback.
  }
  try {
    if (cachedWasmApi === undefined) {
      const z3Pkg = process.env.CANON_Z3_SOLVER_PATH ?? 'z3-solver';
      const mod = (await import(z3Pkg)) as { init: () => Promise<typeof cachedWasmApi> };
      cachedWasmApi = await mod.init();
    }
    if (!cachedWasmApi) return null;
    const api = cachedWasmApi;
    return {
      id: 'z3-wasm-test',
      async solve(smtLib2: string, timeoutMs: number): Promise<SmtRawResult> {
        const t0 = Date.now();
        const cfg = api.Z3.mk_config();
        const ctx = api.Z3.mk_context(cfg);
        api.Z3.del_config(cfg);
        const withTimeout = `(set-option :timeout ${Math.max(1, Math.trunc(timeoutMs))})\n${smtLib2}`;
        const bytes = new TextEncoder().encode(withTimeout);
        const ptr = api.em._malloc(bytes.length + 1);
        try {
          api.em.HEAPU8.set(bytes, ptr);
          api.em.HEAPU8[ptr + bytes.length] = 0;
          const out = await api.em.async_call(() => api.em._async_Z3_eval_smtlib2_string(ctx, ptr));
          const elapsedMs = Date.now() - t0;
          const lines = out.trim().split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
          const statusIdx = lines.findIndex(l => l === 'sat' || l === 'unsat' || l === 'unknown');
          const preLines = statusIdx >= 0 ? lines.slice(0, statusIdx) : lines;
          if (preLines.some(l => l.startsWith('(error'))) {
            return { status: 'error', reason: out.trim(), elapsedMs };
          }
          const first = statusIdx >= 0 ? lines[statusIdx] : undefined;
          if (first === 'sat') return { status: 'sat', modelText: lines.slice(statusIdx + 1).join('\n'), elapsedMs };
          if (first === 'unsat') return { status: 'unsat', elapsedMs };
          if (first === 'unknown') return { status: out.includes('timeout') ? 'timeout' : 'unknown', reason: out.trim(), elapsedMs };
          return { status: 'error', reason: out.trim(), elapsedMs };
        } finally {
          api.em._free(ptr);
          api.Z3.del_context(ctx);
        }
      },
    };
  } catch {
    return null;
  }
}

function parseInline(src: string, file = 'smt_test.canon') {
  const parsed = parse(src, file, { checkFileName: false });
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  return { file, ast: parsed.ast! };
}

function makeMockExecutor(
  handler: (smtLib2: string, timeoutMs: number) => SmtRawResult,
  opts?: { readonly sync?: boolean },
): SmtSolverExecutor {
  return {
    id: 'mock_z3',
    solve: async (smtLib2, timeoutMs) => handler(smtLib2, timeoutMs),
    ...(opts?.sync !== false ? { solveSync: (smtLib2, timeoutMs) => handler(smtLib2, timeoutMs) } : {}),
  };
}

describe('SMT-LIB2 S-expression printer & model parser', () => {
  test('formats negative ints and escaped strings and parses get-value and define-fun models', () => {
    expect(smtIntLit(42n)).toBe('42');
    expect(smtIntLit(-7n)).toBe('(- 7)');
    expect(smtStringLit('a"b\n')).toBe('"a""b\\u{a}"');

    const getVal = parseSmtModelValues('((x 42) (y (- 15)) (ok true) (msg "hi""there\\u{21}"))');
    expect(evalSExprBigInt(getVal.get('x'))).toBe(42n);
    expect(evalSExprBigInt(getVal.get('y'))).toBe(-15n);
    expect(evalSExprBool(getVal.get('ok'))).toBe(true);
    expect(evalSExprString(getVal.get('msg'))).toBe('hi"there!');

    const defFun = parseSmtModelValues(`(model
      (define-fun q_a_1 () Int (- 3))
      (define-fun q_b_2 () Bool false)
      (define-fun q_s_3 () String "ok")
    )`);
    expect(evalSExprBigInt(defFun.get('q_a_1'))).toBe(-3n);
    expect(evalSExprBool(defFun.get('q_b_2'))).toBe(false);
    expect(evalSExprString(defFun.get('q_s_3'))).toBe('ok');
  });
});

describe('SMT Core IR encoding across types & expressions', () => {
  test('encodes Decimal, Interval, refined_alias, Set<FiniteEnum>, Option, Record, Tuple, String, and pure rule inlining', () => {
    const file = parseInline(`canon 1.0
area rich_smt
enum Role = guest | member | admin
type EvenPos = Int(min: 2, max: 100) where self mod 2 == 0
record Order { qty: EvenPos, price: Decimal(10, 2), window: Interval<Int>, roles: Set<Role>, tag: String?, note: String }
rule has_admin(rs: Set<Role>) -> Bool because "checks admin role" = admin in rs
law rich_guard [pure] because "exercises every supported SMT type & op" {
  for any o: Order:
    (o.qty >= 4 and o.price >= 10.50 and interval_span(o.window) > 0 and has_admin(o.roles) and is_some(o.tag) and starts_with(o.note, "ord_")) implies o.qty >= 2
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('rich_smt')!;
    const irArea = getOrLowerArea(area, checked.program);
    const ob = extractAreaLawObligations(area, checked.program, { includeModel: true })[0]!;
    const encoded = encodeSolveGuardSmt({
      capability: 'solve_guard',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws[0]!,
      obligation: ob,
    });
    expect(encoded.supported).toBe(true);
    if (!encoded.supported) return;
    expect(encoded.value.smtLib2).toContain('(set-logic QF_SLIA)');
    expect(encoded.value.smtLib2).toContain('(str.prefixof "ord_"');
    expect(encoded.value.smtLib2).toContain('(assert (and (>= ');
    expect(encoded.value.smtLib2).toContain('1050'); // Decimal(10, 2) 10.50 scaled fixed-point
    expect(encoded.value.smtLib2).toContain('(check-sat)');
    expect(encoded.value.smtLib2).toContain('(get-value (');
  });

  test('explicitly rejects unsupported constructs (List, String regex/format) without silently dropping constraints', () => {
    const file = parseInline(`canon 1.0
area unsup_smt
law list_law [pure] because "uses unsupported List" {
  for any xs: List<Int>: len(xs) >= 0
}
law email_law [pure] because "uses unsupported String format" {
  for any s: String(format: email): len(s) >= 3
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('unsup_smt')!;
    const irArea = getOrLowerArea(area, checked.program);

    const encList = encodeProvePureSmt({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'list_law')!,
    });
    expect(encList.supported).toBe(false);

    const encEmail = encodeProvePureSmt({
      capability: 'prove_pure',
      area,
      irArea,
      program: checked.program,
      law: irArea.laws.find(l => l.name === 'email_law')!,
    });
    expect(encEmail.supported).toBe(false);
  });
});

describe('createZ3VerificationBackend portfolio integration (decisions, guards, pure laws, reach_trace hook)', () => {
  test('escalates oversized skip-when grid via checkProgram & checkDecisionsAsync (smt_unsat, confirmed E302, spurious rejected, timeout->W308)', async () => {
    const file = parseInline(`canon 1.0
area big_smt_grid
enum D = d0 | d1 | d2 | d3 | d4 | d5 | d6 | d7 | d8 | d9 | d10 | d11 | d12 | d13 | d14 | d15
grid classify(a: D, b: D, c: D, d: D, e: D) -> Int
  because "oversized grid with skip when"
{
  skip when a == d0 and b == d0 because "reserved pair"
  | a  | b  | c | d | e | => out |
  | d1 | d1 | _ | _ | _ | => 1   |
}`, 'big_smt_grid.canon');

    // 1. Verify SMT encoding contains skip exclusion and uncovered query
    const baseChecked = checkProgram([file]);
    const area = baseChecked.program.areas.get('big_smt_grid')!;
    const irArea = getOrLowerArea(area, baseChecked.program);
    const gridDecl = area.spec.decls.find(d => d.kind === 'GridDecl')!;
    const enc = encodeDecisionCheckSmt({
      capability: 'check_decision',
      area,
      irArea,
      program: baseChecked.program,
      target: { kind: 'grid', decl: gridDecl },
    });
    expect(enc.supported).toBe(true);
    if (enc.supported) {
      expect(enc.value.queries.map(q => q.kind)).toEqual(['uncovered']);
      expect(enc.value.queries[0]!.smtLib2).toContain('(set-logic QF_LIA)');
    }

    // 2. Mock Z3 returns UNSAT -> smt_unsat clears E306 cleanly!
    const z3Unsat = createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 2 })));
    const regUnsat = createDefaultVerificationBackendRegistry().register(z3Unsat);
    const resUnsat = checkProgram([file], { verificationBackends: regUnsat });
    expect(resUnsat.diagnostics).toEqual([]);
    expect(resUnsat.decisionVerdicts?.get('big_smt_grid::grid::classify')?.kind).toBe('proved');

    // 3. Mock Z3 returns SAT with genuine uncovered tuple (d2, d2, d0, d0, d0) -> replayed & confirmed E302!
    const z3Uncov = createZ3VerificationBackend(
      makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((p_a_1 2) (p_b_2 2) (p_c_3 0) (p_d_4 0) (p_e_5 0))',
        elapsedMs: 3,
      })),
    );
    const resUncov = checkProgram([file], { verificationBackends: createDefaultVerificationBackendRegistry().register(z3Uncov) });
    expect(resUncov.diagnostics.some(d => d.code === 'E302')).toBe(true);
    expect(resUncov.diagnostics.some(d => d.code === 'E306')).toBe(false);

    // 4. Mock Z3 returns spurious SAT tuple (d0, d0, ...) excluded by skip when -> rejected, E306 fallback preserved!
    const z3Spurious = createZ3VerificationBackend(
      makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((p_a_1 0) (p_b_2 0) (p_c_3 0) (p_d_4 0) (p_e_5 0))',
        elapsedMs: 2,
      })),
    );
    const resSpurious = checkProgram([file], { verificationBackends: createDefaultVerificationBackendRegistry().register(z3Spurious) });
    expect(resSpurious.diagnostics.some(d => d.code === 'E306')).toBe(true);
    expect(resSpurious.diagnostics.some(d => d.code === 'E302')).toBe(false);

    // 5. Async-only WASM Z3 timeout via checkDecisionsAsync -> W308!
    const z3TimeoutAsync = createZ3VerificationBackend(
      makeMockExecutor(() => ({ status: 'timeout', reason: 'exceeded 250ms', elapsedMs: 250 }), { sync: false }),
    );
    const asyncDiags = await checkDecisionsAsync(baseChecked.program, [], [], {
      verificationBackends: createDefaultVerificationBackendRegistry().register(z3TimeoutAsync),
      verificationBudget: { timeoutMs: 250 },
    });
    expect(asyncDiags.some(d => d.code === 'W308')).toBe(true);
  });

  test('escalates budget_exhausted guard & unbounded pure law through replay trust boundary', async () => {
    const file = parseInline(`canon 1.0
area z3_laws
type Even = Int(min: 0, max: 1000) where self mod 2 == 0
law sparse_even [pure] because "sparse guard over Even" {
  for any x: Even: x == 778 implies x > 0
}
law unbounded_pos [pure] because "fails for negative integers" {
  for any x: Int: x >= 0
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('z3_laws')!;
    const irArea = getOrLowerArea(area, checked.program);
    const ob = extractAreaLawObligations(area, checked.program, { includeModel: true }).find(o => o.law === 'sparse_even')!;
    const nativeOutcome: ObligationOutcome = {
      obligationId: ob.id,
      area: ob.area,
      law: ob.law,
      mode: ob.mode,
      context: ob.context,
      status: 'budget_exhausted',
      guardFingerprint: ob.guardFingerprint,
      guardHits: 0,
      attempts: 30,
    };

    // Valid Even witness (778) -> replayed & promoted to covered!
    const regGood = createDefaultVerificationBackendRegistry().register(
      createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'sat', modelText: '((q_x_1 778))', elapsedMs: 1 }))),
    );
    const passGood = await escalateAreaObligationsWithPortfolio([ob], [nativeOutcome], area, checked.program, { registry: regGood });
    expect(passGood.outcomes[0]!.status).toBe('covered');
    expect(passGood.outcomes[0]!.backendId).toBe('z3');

    // Spurious witness violating Even refinement (777) -> rejected!
    const regBadRef = createDefaultVerificationBackendRegistry().register(
      createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'sat', modelText: '((q_x_1 777))', elapsedMs: 1 }))),
    );
    const passBad = await escalateAreaObligationsWithPortfolio([ob], [nativeOutcome], area, checked.program, { registry: regBadRef });
    expect(passBad.outcomes[0]!.status).toBe('budget_exhausted');

    // prove_pure counterexample (-5) -> replayed & confirmed E506!
    const unbLaw = irArea.laws.find(l => l.name === 'unbounded_pos')!;
    const regCex = createDefaultVerificationBackendRegistry().register(
      createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'sat', modelText: '((q_x_1 (- 5)))', elapsedMs: 2 }))),
    );
    const resCex = await runPureLawPortfolio({ law: unbLaw, area, program: checked.program, registry: regCex });
    expect(resCex.escalated).toBe(true);
    expect(resCex.provedUnbounded).toBe(false);
    expect(resCex.diagnostics.some(d => d.code === 'E506')).toBe(true);

    // prove_pure UNSAT -> provedUnbounded = true!
    const regProved = createDefaultVerificationBackendRegistry().register(
      createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 2 }))),
    );
    const resProved = await runPureLawPortfolio({ law: unbLaw, area, program: checked.program, registry: regProved });
    expect(resProved.verdict.kind).toBe('proved');
    expect(resProved.provedUnbounded).toBe(true);
  });

  test('exposes reach_trace by default via Z3-BMC and allows disabling via reachTraceHandler: null', async () => {
    const base = createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 1 })));
    expect(base.capabilities).toEqual(['check_decision', 'solve_guard', 'prove_pure', 'reach_trace']);

    const disabled = createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 1 })), {
      reachTraceHandler: null,
    });
    expect(disabled.capabilities).toEqual(['check_decision', 'solve_guard', 'prove_pure']);

    let bmcCalled = false;
    const withBmc = createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 1 })), {
      reachTraceHandler: async () => {
        bmcCalled = true;
        return makeProvedVerdict('z3', { tag: 'bounded', steps: 12, atoms: 3, int_bits: 0 });
      },
    });
    expect(withBmc.capabilities).toEqual(['check_decision', 'solve_guard', 'prove_pure', 'reach_trace']);
    const dummyRes = await withBmc.verify!({
      capability: 'reach_trace',
    } as never);
    expect(bmcCalled).toBe(true);
    expect(dummyRes.kind).toBe('proved');
  });
});

describe('view 2-safety non-interference (E352) SMT encoding & verification', () => {
  test('encodes two worlds agreeing on kept fields and declassify, detects E352 leaks, and proves safe views UNSAT', async () => {
    const file = parseInline(`canon 1.0
area view_ni
record Account { id: Int, balance: Int, secret_pin: Int }
rule bucket(n: Int) -> Int because "coarse balance bucket" = if n >= 100 then 1 else 0
pub view SafeAccount of Account for (is_admin: Bool)
  because "Authorized projection hiding secret_pin and redacting balance."
{
  keep id
  redact balance when is_admin
  drop secret_pin
  compute tier: Int because "Explicitly declassified coarse bucket." = bucket(declassify(self.balance))
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('view_ni')!;
    const irArea = getOrLowerArea(area, checked.program);
    const view = irArea.views![0]!;

    const encoded = encodeView2SafetySmt(view, area, checked.program);
    expect(encoded.supported).toBe(true);
    if (!encoded.supported) return;
    expect(encoded.value.smtLib2).toContain('w1_id_');
    expect(encoded.value.smtLib2).toContain('w2_id_');
    expect(encoded.value.smtLib2).toContain('vp_is_admin_');
    expect(encoded.value.smtLib2).toContain('(assert (= w1_id_');
    expect(encoded.value.smtLib2).toContain('(check-sat)');

    // UNSAT -> 2-safety proved!
    const safeRes = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({ status: 'unsat', elapsedMs: 1 })),
    });
    expect(safeRes.verdict.kind).toBe('proved');
    expect(safeRes.diagnostics).toEqual([]);

    // RC-02 negative control: SAT model differing ONLY on dropped secret_pin projects identically -> MUST reject (unknown, zero E352)
    const spuriousRes = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 1) (w1_balance_2 50) (w1_secret_pin_3 1111) (w2_id_4 1) (w2_balance_5 50) (w2_secret_pin_6 9999) (vp_is_admin_7 false))',
        elapsedMs: 2,
      })),
    });
    expect(spuriousRes.verdict.kind).toBe('unknown');
    expect(spuriousRes.diagnostics).toEqual([]);
    expect(spuriousRes.counterexample).toBeUndefined();

    // Genuine leak control: secret-dependent redact guard causes distinct visible projections -> MUST emit E352
    const leakyFile = parseInline(`canon 1.0
area view_ni_leak
record Account { id: Int, balance: Int, secret_pin: Int }
pub view LeakyAccount of Account
  because "Leaks secret_pin via redact guard."
{
  keep id
  redact balance when self.secret_pin > 5000
  drop secret_pin
}`);
    const leakyChecked = checkProgram([leakyFile]);
    const leakyArea = leakyChecked.program.areas.get('view_ni_leak')!;
    const leakyView = getOrLowerArea(leakyArea, leakyChecked.program).views![0]!;
    const leakRes = await verifyView2SafetyWithSmt({
      view: leakyView,
      area: leakyArea,
      program: leakyChecked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 1) (w1_balance_2 50) (w1_secret_pin_3 100) (w2_id_4 1) (w2_balance_5 50) (w2_secret_pin_6 9000))',
        elapsedMs: 2,
      })),
    });
    expect(leakRes.verdict.kind).toBe('witness');
    expect(leakRes.diagnostics.some(d => d.code === 'E352')).toBe(true);
    expect(leakRes.counterexample).toBeDefined();

    // Timeout -> emits W308!
    const timeoutRes = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({ status: 'timeout', elapsedMs: 500 })),
    });
    expect(timeoutRes.verdict.kind).toBe('unknown');
    expect(timeoutRes.diagnostics.some(d => d.code === 'W308')).toBe(true);
  });
});

const HAS_LIVE_Z3 = spawnSync('z3', ['--version'], { encoding: 'utf8' }).status === 0;

describe.if(HAS_LIVE_Z3)('Optional live Z3 smoke test (runs when z3 is on PATH)', () => {
  test('proves pure unbounded integer arithmetic law with real z3 binary', async () => {
    const file = parseInline(`canon 1.0
area live_z3_smoke
law add_comm [pure] because "integer addition commutes" {
  for any a, b: Int: a + b == b + a
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('live_z3_smoke')!;
    const irArea = getOrLowerArea(area, checked.program);

    const liveExec: SmtSolverExecutor = {
      id: 'live_z3',
      solve: async (smtLib2, timeoutMs) => {
        const res = spawnSync('z3', ['-smt2', '-in'], { input: smtLib2, encoding: 'utf8', timeout: timeoutMs });
        const firstLine = (res.stdout ?? '').trim().split(/\r?\n/)[0]?.trim();
        const status = firstLine === 'sat' || firstLine === 'unsat' || firstLine === 'unknown' ? firstLine : 'error';
        return { status, modelText: res.stdout, elapsedMs: 1 };
      },
    };
    const reg = createDefaultVerificationBackendRegistry().register(createZ3VerificationBackend(liveExec));
    const res = await runPureLawPortfolio({ law: irArea.laws[0]!, area, program: checked.program, registry: reg });
    expect(res.verdict.kind).toBe('proved');
    expect(res.provedUnbounded).toBe(true);
  });
});

describe('Live Z3 (native or z3-solver WASM) end-to-end tests', () => {
  test('proves pure law, finds & replays huge Int counterexample, checks 1M-cell grid, and proves view 2-safety', async () => {
    const exec = await loadLiveZ3Executor();
    if (!exec) return;

    const reg = createDefaultVerificationBackendRegistry().register(createZ3VerificationBackend(exec));

    // 1. Unbounded pure law proof (smt_unsat)
    const f1 = parseInline(`canon 1.0
area live_wasm_unsat
law double_eq [pure] because "x + x == 2 * x for all integers" {
  for any x: Int: (x + x) == (2 * x)
}`);
    const c1 = checkProgram([f1]);
    const a1 = c1.program.areas.get('live_wasm_unsat')!;
    const ir1 = getOrLowerArea(a1, c1.program);
    const r1 = await runPureLawPortfolio({ law: ir1.laws[0]!, area: a1, program: c1.program, registry: reg });
    expect(r1.verdict.kind).toBe('proved');
    expect(r1.provedUnbounded).toBe(true);

    // 2. Unbounded pure law counterexample far beyond finite sampling
    const f2 = parseInline(`canon 1.0
area live_wasm_sat
law no_magic [pure] because "must not equal 123456" {
  for any x: Int: x != 123456
}`);
    const c2 = checkProgram([f2]);
    const a2 = c2.program.areas.get('live_wasm_sat')!;
    const ir2 = getOrLowerArea(a2, c2.program);
    const r2 = await runPureLawPortfolio({ law: ir2.laws[0]!, area: a2, program: c2.program, registry: reg });
    expect(r2.verdict.kind).toBe('witness');
    if (r2.verdict.kind === 'witness' && r2.verdict.witness.kind === 'ir_binding') {
      expect(r2.verdict.witness.bindings.x).toEqual({ kind: 'int', value: 123456n });
    }

    // 3. 1M-cell decision grid overlap confirmed by Z3 + runtime replay
    const f3 = parseInline(`canon 1.0
area live_wasm_grid
enum D = d0 | d1 | d2 | d3 | d4 | d5 | d6 | d7 | d8 | d9 | d10 | d11 | d12 | d13 | d14 | d15
grid classify(a: D, b: D, c: D, d: D, e: D) -> Int
  because "1M-cell grid checked via Z3"
{
  skip when a == d15 and b == d15 and c == d15 and d == d15 and e == d15 because "excluded"
  | a | b | c | d | e | => out |
  | d0 | _ | _ | _ | _ | => 0 |
  | _ | _ | _ | _ | _ | => 1 |
}`);
    const c3 = checkProgram([f3]);
    const d3 = await checkDecisionsAsync(c3.program, c3.diagnostics.filter(d => d.severity === 'error' && d.code !== 'E306'), [], {
      verificationBackends: reg,
      solverBackendId: 'z3',
      verificationBudget: { timeoutMs: 10_000 },
    });
    expect(d3.some(d => d.code === 'E303')).toBe(true);

    // 4. Safe view 2-safety non-interference proved UNSAT live
    const f4 = parseInline(`canon 1.0
area live_wasm_view
record Account { id: Int, balance: Int, secret_pin: Int }
rule bucket(n: Int) -> Int because "coarse bucket" = if n >= 100 then 1 else 0
pub view SafeAccount of Account for (is_admin: Bool)
  because "Hides secret_pin and redacts balance."
{
  keep id
  redact balance when is_admin
  drop secret_pin
  compute tier: Int because "Declassified coarse bucket." = bucket(declassify(self.balance))
}`);
    const c4 = checkProgram([f4]);
    const a4 = c4.program.areas.get('live_wasm_view')!;
    const ir4 = getOrLowerArea(a4, c4.program);
    const vRes = await verifyView2SafetyWithSmt({ view: ir4.views![0]!, area: a4, program: c4.program, executor: exec });
    expect(vRes.verdict.kind).toBe('proved');
    expect(vRes.diagnostics).toEqual([]);
  }, 30_000);
});

describe('SMT Core soundness & edge-case regressions (audit #32)', () => {
  test('CRITICAL #1: never pushes global assertions for dynamic div/mod or interval_of inside conditionals', () => {
    const file = parseInline(`canon 1.0
area cond_definedness
law bad_div [pure] because "false on else branch when y == 0" {
  for any x, y: Int: if y != 0 then (x div y) >= 0 else false
}
law bad_iv [pure] because "false on else branch when a > b" {
  for any a, b: Int: if a <= b then interval_span(interval_of(a, b)) >= 0 else false
}
law good_div [pure] because "statically non-zero divisor is sound" {
  for any x: Int, y: Int(min: 1, max: 10): (x div y) * y + (x mod y) == x
}
law good_iv [pure] because "constant ordered interval_of is sound" {
  for any x: Int: interval_span(interval_of(1, 5)) == 4
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('cond_definedness')!;
    const irArea = getOrLowerArea(area, checked.program);

    const encBadDiv = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws.find(l => l.name === 'bad_div')! });
    expect(encBadDiv.supported).toBe(false);

    const encBadIv = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws.find(l => l.name === 'bad_iv')! });
    expect(encBadIv.supported).toBe(false);

    const encGoodDiv = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws.find(l => l.name === 'good_div')! });
    expect(encGoodDiv.supported).toBe(true);
    if (encGoodDiv.supported) expect(encGoodDiv.value.smtLib2).not.toContain('(assert (not (= q_y_2 0)))');

    const encGoodIv = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws.find(l => l.name === 'good_iv')! });
    expect(encGoodIv.supported).toBe(true);
  });

  test('CRITICAL #2: view 2-safety detects secret-dependent redact guard as E352 (no forced g1 == g2)', async () => {
    const file = parseInline(`canon 1.0
area leaky_redact
record Account { id: Int, balance: Int, secret_pin: Int }
rule pin_match(p: Int) -> Bool because "checks pin" = p == 1234
pub view LeakyAccount of Account for (viewer: Int)
  because "Leaky guard branching on dropped secret_pin"
{
  keep id
  redact balance when pin_match(self.secret_pin)
  drop secret_pin
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('leaky_redact')!;
    const irArea = getOrLowerArea(area, checked.program);
    const view = irArea.views![0]!;
    const enc = encodeView2SafetySmt(view, area, checked.program);
    expect(enc.supported).toBe(true);
    if (!enc.supported) return;
    // Must guard field equality by (and g1 g2) rather than asserting (= g1 g2)
    expect(enc.value.smtLib2).toContain('(=> (and (= w1_secret_pin_');

    const exec = await loadLiveZ3Executor();
    if (!exec) return;
    const res = await verifyView2SafetyWithSmt({ view, area, program: checked.program, executor: exec });
    expect(res.verdict.kind).toBe('witness');
    expect(res.diagnostics.some(d => d.code === 'E352')).toBe(true);
  }, 30_000);

  test('HIGH #8: diamond lattice ordering uses leqMatrix disjunctions (not linear ordinal)', async () => {
    const file = parseInline(`canon 1.0
area diamond_smt
lattice Diamond {
  d_bot < d_left < d_top,
  d_bot < d_right < d_top,
}
law incomparable [pure] because "d_left and d_right are incomparable" {
  for any x: Diamond: not (d_left <= d_right)
}
law not_total [pure] because "partial order is not total" {
  for any a, b: Diamond: a <= b or b <= a
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('diamond_smt')!;
    const irArea = getOrLowerArea(area, checked.program);
    const exec = await loadLiveZ3Executor();
    if (!exec) return;
    const reg = createDefaultVerificationBackendRegistry().register(createZ3VerificationBackend(exec));

    const r1 = await runPureLawPortfolio({ law: irArea.laws.find(l => l.name === 'incomparable')!, area, program: checked.program, registry: reg });
    expect(r1.verdict.kind).toBe('proved');

    const r2 = await runPureLawPortfolio({ law: irArea.laws.find(l => l.name === 'not_total')!, area, program: checked.program, registry: reg });
    expect(r2.verdict.kind).toBe('witness');
  }, 30_000);

  test('HIGH #9: inlinePureRuleCall rejects grids/cases rules with skip-when clauses', () => {
    const file = parseInline(`canon 1.0
area skip_inline
enum E = a | b
grid g(x: E) -> Int because "has skip" {
  skip when x == a because "skip a"
  | x | => out |
  | b | => 1 |
}
law call_g [pure] because "calls skipped grid" {
  for any x: E: g(x) == 1
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('skip_inline')!;
    const irArea = getOrLowerArea(area, checked.program);
    const enc = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws[0]! });
    expect(enc.supported).toBe(false);
    if (!enc.supported) expect(enc.reason).toContain('skip-when');
  });

  test('HIGH #10: finite-set ops align by ordinal across subsets & set pattern rejects absent members', async () => {
    const file = parseInline(`canon 1.0
area subset_sets
enum E = a | b | c | d
subset S1 = a | b
subset S2 = c | d
law disjoint_subsets [pure] because "{a} != {c} across distinct subsets" {
  for any s1: Set<S1>, s2: Set<S2>: (a in s1 and c in s2) implies s1 != s2
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('subset_sets')!;
    const irArea = getOrLowerArea(area, checked.program);
    const exec = await loadLiveZ3Executor();
    if (exec) {
      const reg = createDefaultVerificationBackendRegistry().register(createZ3VerificationBackend(exec));
      const res = await runPureLawPortfolio({ law: irArea.laws[0]!, area, program: checked.program, registry: reg });
      expect(res.verdict.kind).toBe('proved');
    }

    // Set pattern with member absent from scrutinee.bits yields cond: 'false'
    const patRes = lowerIrPatToSmt(
      {
        kind: 'set',
        items: ['c'],
        elemType: { kind: 'bool' },
        type: { kind: 'set', elem: { kind: 'bool' } },
        span: irArea.laws[0]!.span,
      },
      {
        kind: 'finite_set',
        bits: [
          { member: 'a', ordinal: 0, bit: 'b0', value: { kind: 'enum', area: 'subset_sets', name: 'E', member: 'a', ordinal: 0 } },
          { member: 'b', ordinal: 1, bit: 'b1', value: { kind: 'enum', area: 'subset_sets', name: 'E', member: 'b', ordinal: 1 } },
        ],
        elemType: { kind: 'bool' },
        type: { kind: 'bool' },
      },
      {} as SmtLowerContext,
    );
    expect(patRes.supported).toBe(true);
    if (patRes.supported) expect(patRes.value.cond).toBe('false');
  }, 30_000);

  test('MEDIUM #14: strict S-expr parser, backslash escape, pipe-quoted symbols, and SMT-LIB 2.6 models', () => {
    expect(parseSExprs('(a (b')).toEqual([]);
    expect(parseSExprs('"unclosed')).toEqual([]);
    expect(parseSExprs('|unclosed')).toEqual([]);
    expect(smtStringLit('a\\u{41}b')).toBe('"a\\u{5c}u{41}b"');

    const v26 = parseSmtModelValues('((define-fun x () Int 7) (define-fun s () String "\\u0041\\u{ffffff}"))');
    expect(evalSExprBigInt(v26.get('x'))).toBe(7n);
    expect(evalSExprString(v26.get('s'))).toBe('A\\u{ffffff}');

    const pipedSym = smtIdent('my sym');
    expect(pipedSym).toBe('|my sym|');
    const pipedModel = parseSmtModelValues(`((${pipedSym} 42))`);
    expect(decodeSmtTerm({ kind: 'int', expr: pipedSym, type: { kind: 'int' } }, pipedModel)).toEqual({ kind: 'int', value: 42n });
  });

  test('MEDIUM #16: Option<Uninhabited> preserves none satisfiability & classifySemTypeFragment recurses into records/tuples', async () => {
    const file = parseInline(`canon 1.0
area opt_uninhabited
type Empty = Int(min: 1, max: 10) where self < 0
record BadRec { xs: List<Int> }
law must_be_some [pure] because "none must still be a valid counterexample" {
  for any opt: Empty?: is_some(opt)
}`);
    const checked = checkProgram([file]);
    const area = checked.program.areas.get('opt_uninhabited')!;
    const irArea = getOrLowerArea(area, checked.program);

    const badRecType = area.types.get('BadRec')!.semType;
    expect(classifySemTypeFragment(badRecType, checked.program)).toBe('frag_unsupported_type');
    expect(classifySemTypeFragment({ kind: 'tuple', elems: [{ kind: 'int' }, { kind: 'list', elem: { kind: 'int' } }] }, checked.program)).toBe('frag_unsupported_type');

    const enc = encodeProvePureSmt({ capability: 'prove_pure', area, irArea, program: checked.program, law: irArea.laws[0]! });
    expect(enc.supported).toBe(true);
    if (enc.supported) expect(enc.value.smtLib2).toContain('(=> q_opt_some_');

    const exec = await loadLiveZ3Executor();
    if (!exec) return;
    const reg = createDefaultVerificationBackendRegistry().register(createZ3VerificationBackend(exec));
    const res = await runPureLawPortfolio({ law: irArea.laws[0]!, area, program: checked.program, registry: reg });
    expect(res.verdict.kind).toBe('witness');
    if (res.verdict.kind === 'witness' && res.verdict.witness.kind === 'ir_binding') {
      expect(res.verdict.witness.bindings.opt).toEqual({ kind: 'option', value: null });
    }
  }, 30_000);
});
