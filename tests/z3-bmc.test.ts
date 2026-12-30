import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { extractAreaLawObligations } from '../src/core/law-obligations.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import {
  decodeBmcModel,
  encodeReachTraceStep,
  extractSmtModelBindings,
  parseSmtSExprs,
  runZ3ReachTraceBmc,
  type SmtRawResult,
  type SmtSolverExecutor,
} from '../src/core/smt/bmc.ts';
import { canonValueToSym } from '../src/core/smt/bmc-layout.ts';
import { replayActionTraceWitness, replayActionTraceWitnessSync } from '../src/core/verification/replay-law.ts';
import type { ReachTraceQuestion } from '../src/core/verification/types.ts';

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

function compileSpec(sources: Readonly<Record<string, string>>, areaName: string) {
  const inputs: CheckedFileInput[] = Object.entries(sources).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`Parse error in ${file}: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
    }
    return { file, ast: p.ast };
  });
  const checked = checkProgram(inputs);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || checked.program === null) {
    throw new Error(`Check errors: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const area = checked.program.areas.get(areaName)!;
  const irArea = getOrLowerArea(area, checked.program);
  return { program: checked.program, area, irArea };
}

function makeQuestion(
  compiled: ReturnType<typeof compileSpec>,
  lawName: string,
  extra?: Partial<ReachTraceQuestion>,
): ReachTraceQuestion {
  const law = compiled.irArea.laws.find(l => l.name === lawName);
  if (!law) throw new Error(`Law "${lawName}" not found.`);
  const obligations = extractAreaLawObligations(compiled.area, compiled.program);
  const obligation = obligations.find(o => o.law === lawName);
  if (!obligation) throw new Error(`Obligation for "${lawName}" not found.`);
  return {
    capability: 'reach_trace',
    area: compiled.area,
    irArea: compiled.irArea,
    program: compiled.program,
    law,
    obligation,
    ...extra,
  };
}

describe('Z3-BMC pure Core reach_trace encoder & runner (Track 2)', () => {
  test('pure Core boundary: zero node:*, bun:*, or typescript imports in src/core/smt/bmc*.ts', () => {
    const files = ['bmc-types.ts', 'bmc-layout.ts', 'bmc-expr.ts', 'bmc-effects.ts', 'bmc-encode.ts', 'bmc-decode.ts', 'bmc.ts'];
    for (const f of files) {
      const src = readFileSync(join(process.cwd(), 'src/core/smt', f), 'utf8');
      expect(src).not.toMatch(/from\s+['"](?:node:|bun:|typescript)/);
      expect(src).not.toMatch(/\bBun\./);
    }
  });

  test('S-expression parser handles get-value, negative ints, escaped strings, and define-fun models', () => {
    const parsed = parseSmtSExprs('((act__0 1) (arg__0__x__0 (- 5)) (arg__0__s__0 "hi ""z3"""))');
    expect(parsed.length).toBe(1);
    const compiled = compileSpec(
      {
        'chain.canon': `canon 1.0
area chain
state { stage: Int = 0 }
action adv(delta: Int) because "Advance stage." {
  requires delta > 0
  state.stage := state.stage + delta
}
law reached_four [reachable] because "Stage reaches 4." {
  state.stage == 4 implies state.stage >= 4
}
`,
      },
      'chain',
    );
    const q = makeQuestion(compiled, 'reached_four');
    const enc = encodeReachTraceStep(q, 2, 2);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    const dec = decodeBmcModel(enc.plan, '(model (define-fun act__0 () Int 0) (define-fun arg__0__delta__0 () Int 2) (define-fun act__1 () Int 0) (define-fun arg__0__delta__1 () Int 2))');
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;
    expect(dec.steps.length).toBe(2);
    expect(dec.steps[0]!.args['delta']).toEqual({ kind: 'int', value: 2n });
  });

  test('iterative deepening finds shortest 4-step causal chain and replays via replayActionTraceWitness', async () => {
    const compiled = compileSpec(
      {
        'causal.canon': `canon 1.0
area causal
state {
  stage: Int = 0,
  token: String = "",
}
action step_one() because "0 -> 1" {
  requires state.stage == 0
  state.stage := 1
  state.token := "a"
}
action step_two(tag: String) because "1 -> 2" {
  requires state.stage == 1
  requires len(tag) == 1
  state.stage := 2
  state.token := concat_str(state.token, tag)
}
action step_three() because "2 -> 3" {
  requires state.stage == 2
  state.stage := 3
}
action step_four() because "3 -> 4" {
  requires state.stage == 3
  state.stage := 4
}
law hit_stage_four [reachable] because "Reach stage 4 via exact 4-step chain." {
  state.stage == 4 implies state.token != ""
}
`,
      },
      'causal',
    );
    const q = makeQuestion(compiled, 'hit_stage_four', { maxSteps: 6 });
    const seenHorizons: number[] = [];
    const mockExecutor: SmtSolverExecutor = {
      id: 'mock-z3',
      async solve(smtLib2: string): Promise<SmtRawResult> {
        const match = smtLib2.match(/act__(\d+)/g);
        const k = match ? Math.max(...match.map(m => Number(m.split('__')[1]!))) + 1 : 0;
        seenHorizons.push(k);
        expect(smtLib2).toContain('s__causal__stage__');
        if (k < 4) return { status: 'unsat', elapsedMs: 1 };
        // Actions in IrArea are ordered: 0=step_four, 1=step_one, 2=step_three, 3=step_two
        return {
          status: 'sat',
          elapsedMs: 2,
          modelText: '((act__0 1) (act__1 3) (arg__3__tag__1 "b") (act__2 2) (act__3 0))',
        };
      },
    };

    const verdict = await runZ3ReachTraceBmc(q, mockExecutor, { maxSteps: 6, timeoutMs: 5000 });
    expect(seenHorizons).toEqual([0, 1, 2, 3, 4]);
    expect(verdict.kind, verdict.kind === 'unknown' ? verdict.detail : undefined).toBe('witness');
    if (verdict.kind !== 'witness') return;
    expect(verdict.witness.steps.length).toBe(4);
    expect(verdict.witness.steps.map(s => s.action)).toEqual(['step_one', 'step_two', 'step_three', 'step_four']);

    const replay = await replayActionTraceWitness({
      witness: verdict.witness,
      law: q.law,
      plan: q.obligation.plan,
      obligation: q.obligation,
      questionIsGuard: true,
      irArea: q.irArea,
      area: q.area,
      program: q.program,
    });
    expect(replay.verdict).toBe('replay_confirmed_guard_hit');
    expect(replay.guardHit).toBe(true);
    expect(replay.strippedStillHits).toBe(false);
  });

  test('cross-area reads state is framed constant across steps and encoded with dep area prefix', async () => {
    const compiled = compileSpec(
      {
        'cfg.canon': `canon 1.0
area cfg
state { max_count: Int = 2 }
pub rule cap() -> Int because "Exposed cap." = state.max_count
`,
        'worker.canon': `canon 1.0
area worker
  reads cfg
state { count: Int = 0 }
action bump() because "Increment up to cfg::cap()." {
  requires state.count < cfg::cap()
  state.count := state.count + 1
}
law at_cap [reachable] because "Count reaches cfg::cap()." {
  state.count == cfg::cap() implies state.count > 0
}
`,
      },
      'worker',
    );
    const q = makeQuestion(compiled, 'at_cap', { maxSteps: 3 });
    const enc = encodeReachTraceStep(q, 2, 2);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    expect(enc.smtLib2).toContain('s__cfg__max_count__0');
    expect(enc.smtLib2).toContain('s__cfg__max_count__1');
    expect(enc.smtLib2).toContain('s__cfg__max_count__2');
    // Verify frame invariant equating imported area across steps
    expect(enc.smtLib2).toContain('(assert (= s__cfg__max_count__1 s__cfg__max_count__0))');
    expect(enc.smtLib2).toContain('(assert (= s__cfg__max_count__2 s__cfg__max_count__1))');
  });

  test('entity lifecycle (create + assign_entity) encodes bounded slots and replays cleanly', async () => {
    const compiled = compileSpec(
      {
        'orders.canon': `canon 1.0
area orders
entity Order bound 2 { var paid: Bool }
state { last_paid: Bool = false }
action open_and_pay() because "Create an Order and mark it paid." {
  let o = create Order { paid: false }
  o.paid := true
  state.last_paid := true
}
law paid_seen [reachable] because "Reach a live paid Order." {
  for any o: Order: (live(o) and o.paid) implies state.last_paid
}
`,
      },
      'orders',
    );
    const init = createRuntimeInitialState(compiled.area, compiled.program);
    if ('error' in init) throw new Error(init.error.message);
    const q = makeQuestion(compiled, 'paid_seen', { maxSteps: 2, initialState: init.state });
    const enc = encodeReachTraceStep(q, 1, 2);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    expect(enc.smtLib2).toContain('ent_live__Order__1__0');
    expect(enc.smtLib2).toContain('ent_live__Order__1__1');
    expect(enc.smtLib2).toContain('ent_f__Order__paid__1__1');
    expect(enc.smtLib2).toContain('ent_next__Order__0');

    const mockExecutor: SmtSolverExecutor = {
      id: 'mock-z3',
      async solve(smtLib2: string): Promise<SmtRawResult> {
        if (!smtLib2.includes('act__0')) return { status: 'unsat', elapsedMs: 1 };
        return {
          status: 'sat',
          elapsedMs: 1,
          modelText: '((act__0 0) (qv__o 1))',
        };
      },
    };
    const verdict = await runZ3ReachTraceBmc(q, mockExecutor, { maxSteps: 2, defaultAtoms: 2 });
    expect(verdict.kind).toBe('witness');
    if (verdict.kind !== 'witness') return;
    expect(verdict.witness.bindings?.['o']).toEqual({ kind: 'handle', entityKind: 'Order', id: 1 });
    const replay = await replayActionTraceWitness({
      witness: verdict.witness,
      law: q.law,
      plan: q.obligation.plan,
      obligation: q.obligation,
      questionIsGuard: true,
      irArea: q.irArea,
      area: q.area,
      program: q.program,
    });
    expect(replay.verdict).toBe('replay_confirmed_guard_hit');
  });

  test('UNSAT up to maxSteps returns honest bounded proof (never smt_unsat)', async () => {
    const compiled = compileSpec(
      {
        'unreach.canon': `canon 1.0
area unreach
state { n: Int = 0 }
action inc() because "Increment n." {
  state.n := state.n + 1
}
law impossible [reachable] because "n == -5 is unreachable." {
  state.n == -5 implies false
}
`,
      },
      'unreach',
    );
    const q = makeQuestion(compiled, 'impossible', { maxSteps: 3 });
    const mockExecutor: SmtSolverExecutor = {
      id: 'mock-z3',
      async solve(): Promise<SmtRawResult> {
        return { status: 'unsat', elapsedMs: 1 };
      },
    };
    const verdict = await runZ3ReachTraceBmc(q, mockExecutor, { maxSteps: 3, defaultAtoms: 5 });
    expect(verdict.kind).toBe('proved');
    if (verdict.kind !== 'proved') return;
    expect(verdict.strength).toEqual({ tag: 'bounded', steps: 3, atoms: 5, int_bits: 0 });
  });

  test('timeout returns unknown(timeout, W308) and unsupported dynamic List returns unsupported_fragment', async () => {
    const compiled = compileSpec(
      {
        'timeout_demo.canon': `canon 1.0
area timeout_demo
state { n: Int = 0 }
action inc() because "Increment n." {
  state.n := state.n + 1
}
law hit_ten [reachable] because "Reach 10." {
  state.n == 10 implies state.n > 0
}
`,
      },
      'timeout_demo',
    );
    const qTimeout = makeQuestion(compiled, 'hit_ten', { maxSteps: 2 });
    const timeoutExec: SmtSolverExecutor = {
      id: 'mock-z3',
      async solve(): Promise<SmtRawResult> {
        return { status: 'timeout', elapsedMs: 100, reason: 'deadline hit' };
      },
    };
    const vTimeout = await runZ3ReachTraceBmc(qTimeout, timeoutExec, { timeoutMs: 100 });
    expect(vTimeout.kind).toBe('unknown');
    if (vTimeout.kind !== 'unknown') return;
    expect(vTimeout.reason).toBe('timeout');
    expect(vTimeout.diagnosticCode).toBe('W308');

    const unsupportedCompiled = compileSpec(
      {
        'dyn_list.canon': `canon 1.0
area dyn_list
state { xs: List<Int> = [] }
action add(x: Int) because "Append x." {
  state.xs := concat(state.xs, [x])
}
law nonempty [reachable] because "List grows." {
  len(state.xs) > 0 implies len(state.xs) >= 1
}
`,
      },
      'dyn_list',
    );
    const qUnsup = makeQuestion(unsupportedCompiled, 'nonempty', { maxSteps: 2 });
    const neverExec: SmtSolverExecutor = {
      id: 'mock-z3',
      async solve(): Promise<SmtRawResult> {
        throw new Error('Solver should not be invoked for unsupported fragment');
      },
    };
    const vUnsup = await runZ3ReachTraceBmc(qUnsup, neverExec);
    expect(vUnsup.kind).toBe('unknown');
    if (vUnsup.kind !== 'unknown') return;
    expect(vUnsup.reason).toBe('unsupported_fragment');
  });

  test('live Z3 (native or z3-solver WASM) solves 4-step causal chain and passes replayActionTraceWitnessSync', async () => {
    const exec = await loadLiveZ3Executor();
    if (!exec) return;

    const compiled = compileSpec({ 'chain.canon': `canon 1.0
area live_bmc_chain
state {
  stage: Int(min: 0, max: 4) = 0
}
action s1() because "step 1" {
  requires state.stage == 0
  state.stage := 1
}
action s2() because "step 2" {
  requires state.stage == 1
  state.stage := 2
}
action s3() because "step 3" {
  requires state.stage == 2
  state.stage := 3
}
action s4() because "step 4" {
  requires state.stage == 3
  state.stage := 4
}
law reach_stage4 [reachable] because "4-step causal chain" {
  state.stage == 4 implies state.stage >= 4
}` }, 'live_bmc_chain');
    const q = makeQuestion(compiled, 'reach_stage4', { maxSteps: 6 });
    const verdict = await runZ3ReachTraceBmc(q, exec, { maxSteps: 6, timeoutMs: 10_000 });
    expect(verdict.kind, verdict.kind === 'unknown' ? verdict.detail : undefined).toBe('witness');
    if (verdict.kind !== 'witness') return;
    expect(verdict.witness.steps.map(s => s.action)).toEqual(['s1', 's2', 's3', 's4']);
    const rep = replayActionTraceWitnessSync({
      witness: verdict.witness,
      law: q.law,
      plan: q.obligation.plan,
      questionIsGuard: true,
      irArea: q.irArea,
      area: q.area,
      program: q.program,
    });
    expect(rep.verdict).toBe('replay_confirmed_guard_hit');
  }, 30_000);

  test('CRITICAL #3: BMC uses Canon truncating-toward-zero div/mod and rejects unguarded variable divisors', async () => {
    const compiled = compileSpec({
      'divmod.canon': `canon 1.0
area bmc_divmod
state { q: Int = 0, r: Int = 0 }
action compute() because "Truncating div/mod on negative dividend." {
  state.q := (-7) div 3
  state.r := (-7) mod 3
}
law trunc_ok [reachable] because "(-7) div 3 == -2 and (-7) mod 3 == -1" {
  state.q == -2 and state.r == -1 implies true
}
law euclid_bad [reachable] because "Euclidean -3 must be unreachable" {
  state.q == -3 implies false
}
`,
    }, 'bmc_divmod');

    const badDiv = compileSpec({
      'dyn_div.canon': `canon 1.0
area bmc_dyn_div
state { v: Int = 0 }
action divide(x: Int, y: Int) because "Dynamic variable divisor." {
  state.v := x div y
}
law hit [reachable] because "Reach v == 1." {
  state.v == 1 implies true
}
`,
    }, 'bmc_dyn_div');
    expect(encodeReachTraceStep(makeQuestion(badDiv, 'hit'), 1, 2).ok).toBe(false);

    const exec = await loadLiveZ3Executor();
    if (!exec) return;
    const vOk = await runZ3ReachTraceBmc(makeQuestion(compiled, 'trunc_ok'), exec, { maxSteps: 1, timeoutMs: 10_000 });
    expect(vOk.kind).toBe('witness');
    const vBad = await runZ3ReachTraceBmc(makeQuestion(compiled, 'euclid_bad'), exec, { maxSteps: 1, timeoutMs: 10_000 });
    expect(vBad.kind).toBe('proved');
  }, 30_000);

  test('CRITICAL #4: BMC Decimal aligns scales in ==, <, +, -, *, enforces |m| < 10^P, and checks downscaling', async () => {
    const badScale = canonValueToSym(
      { kind: 'decimal', mantissa: 1234n, scale: 3 },
      { kind: 'decimal', precision: 5, scale: 2, semType: { kind: 'decimal', precision: 5, scale: 2 } },
    );
    expect(badScale.ok).toBe(false);

    const compiled = compileSpec({
      'dec.canon': `canon 1.0
area bmc_dec
state { x: Decimal(5, 2) = 1.50, prod: Decimal(5, 2) = 0.00 }
action calc() because "Multiply 1.5 * 0.2 and check scale alignment." {
  requires 1.5 == state.x
  requires not (1.5 < 0.20)
  state.prod := 1.5 * 0.2
}
law prod_ok [reachable] because "1.5 * 0.2 == 0.30" {
  state.prod == 0.30 implies true
}
`,
    }, 'bmc_dec');
    const q = makeQuestion(compiled, 'prod_ok');
    const enc = encodeReachTraceStep(q, 1, 2);
    expect(enc.ok).toBe(true);
    if (enc.ok) {
      expect(enc.smtLib2).toContain('(- 99999)');
      expect(enc.smtLib2).toContain('99999');
    }

    const exec = await loadLiveZ3Executor();
    if (!exec) return;
    const v = await runZ3ReachTraceBmc(q, exec, { maxSteps: 1, timeoutMs: 10_000 });
    expect(v.kind).toBe('witness');
    if (v.kind === 'witness') {
      const rep = replayActionTraceWitnessSync({
        witness: v.witness,
        law: q.law,
        plan: q.obligation.plan,
        questionIsGuard: true,
        irArea: q.irArea,
        area: q.area,
        program: q.program,
      });
      expect(rep.verdict).toBe('replay_confirmed_guard_hit');
    }
  }, 30_000);

  test('CRITICAL #5: create tentative visibility, create when Option/capacity, destroy+recreate, and choose in domain + binderName', async () => {
    const compiled = compileSpec({
      'lifecycle.canon': `canon 1.0
area bmc_lifecycle
enum Color = red | green | blue
entity Box bound 1 { var tag: Int }
state {
  saw_tentative: Bool = false,
  skipped_create: Bool = false,
  recreated: Int = 0,
  allowed: Set<Color> = {green},
  picked: Color = red,
}
action create_and_read() because "Read tentative entity field immediately." {
  let b = create Box { tag: 7 }
  let seen = b.tag == 7 and not live(b)
  state.saw_tentative := seen
}
action maybe_create(flag: Bool) because "Conditional create does not block when pool full and flag false." {
  let opt = create Box { tag: 9 } when flag
  if is_none(opt) {
    state.skipped_create := true
  }
}
action drop_box(b: Box) because "Destroy live Box." {
  destroy b
}
action count_recreate() because "Create again after destroy." {
  let b = create Box { tag: 11 }
  state.recreated := b.tag
}
action pick_allowed() because "Choose from state.allowed." {
  let chosen = choose c in state.allowed
  state.picked := chosen
}
law tentative_and_skip [reachable] because "Reach create then conditional skipped create at full capacity." {
  state.saw_tentative and state.skipped_create implies true
}
law destroy_then_recreate [reachable] because "Create, destroy, then create again in bound-1 pool." {
  state.recreated == 11 and state.saw_tentative implies true
}
law choose_from_set [reachable] because "Pick green from {green}." {
  state.picked == green implies true
}
law choose_cannot_pick_blue [reachable] because "Blue is not in {green}." {
  state.picked == blue implies false
}
`,
    }, 'bmc_lifecycle');

    const exec = await loadLiveZ3Executor();
    if (!exec) return;

    for (const lawName of ['tentative_and_skip', 'destroy_then_recreate', 'choose_from_set'] as const) {
      const q = makeQuestion(compiled, lawName, { maxSteps: 3 });
      const v = await runZ3ReachTraceBmc(q, exec, { maxSteps: 3, timeoutMs: 10_000 });
      expect(v.kind, `${lawName}: ${v.kind === 'unknown' ? v.detail : ''}`).toBe('witness');
      if (v.kind === 'witness') {
        const rep = replayActionTraceWitnessSync({
          witness: v.witness,
          law: q.law,
          plan: q.obligation.plan,
          questionIsGuard: true,
          irArea: q.irArea,
          area: q.area,
          program: q.program,
        });
        expect(rep.verdict).toBe('replay_confirmed_guard_hit');
      }
    }

    const qNoBlue = makeQuestion(compiled, 'choose_cannot_pick_blue', { maxSteps: 2 });
    const vNoBlue = await runZ3ReachTraceBmc(qNoBlue, exec, { maxSteps: 2, timeoutMs: 10_000 });
    expect(vNoBlue.kind).toBe('proved');
  }, 30_000);

  test('HIGH #8, HIGH #11, MEDIUM #14/#15, LOW #17: lattice/enum ordering, refinements, duplicate writes, 0-action BMC, and SMT-LIB 2.6 decoding', async () => {
    // MEDIUM #14: strict S-expr parser & SMT-LIB 2.6 ((define-fun ...))
    expect(parseSmtSExprs('((act__0 0')).toEqual([]);
    const b26 = extractSmtModelBindings('((define-fun act__0 () Int 0) (define-fun s () String "\\u0041\\u{ffffff}"))');
    expect(b26.get('act__0')).toEqual({ kind: 'atom', value: '0' });
    expect(b26.get('s')).toEqual({ kind: 'string', value: 'A\\u{ffffff}' });

    // HIGH #11: reject refined_alias, record where, String pattern; enforce String min/max & Set<Subset>
    const refAlias = compileSpec({
      'ref_alias.canon': `canon 1.0
area bmc_ref_alias
type Even = Int(min: 0, max: 10) where self mod 2 == 0
state { n: Even = 0 }
action set_n(v: Even) because "set" { state.n := v }
law hit [reachable] because "hit" { state.n == 4 implies true }
`,
    }, 'bmc_ref_alias');
    expect(encodeReachTraceStep(makeQuestion(refAlias, 'hit'), 1, 2).ok).toBe(false);

    const strPat = compileSpec({
      'str_pat.canon': `canon 1.0
area bmc_str_pat
state { s: String(pattern: "^a+$") = "a" }
action set_s(v: String(pattern: "^a+$")) because "set" { state.s := v }
law hit [reachable] because "hit" { state.s == "aa" implies true }
`,
    }, 'bmc_str_pat');
    expect(encodeReachTraceStep(makeQuestion(strPat, 'hit'), 1, 2).ok).toBe(false);

    const strSub = compileSpec({
      'str_sub.canon': `canon 1.0
area bmc_str_sub
enum E = a | b | c
subset Sub = a | b
state { s: String(len: 2..4) = "hi", xs: Set<Sub> = {} }
action update_str(v: String(len: 2..4), ys: Set<Sub>) because "Update string and subset state fields." {
  state.s := v
  state.xs := ys
}
law hit [reachable] because "Reach s equal to hey." { state.s == "hey" implies true }
`,
    }, 'bmc_str_sub');
    const encStrSub = encodeReachTraceStep(makeQuestion(strSub, 'hit'), 1, 2);
    expect(encStrSub.ok).toBe(true);
    if (encStrSub.ok) {
      expect(encStrSub.smtLib2).toContain('(set-logic QF_SLIA)');
      expect(encStrSub.smtLib2).toContain('(>= (str.len ');
      expect(encStrSub.smtLib2).toContain('(<= (str.len ');
      expect(encStrSub.smtLib2).toContain('(not s__bmc_str_sub__xs__0__b2)');
    }

    // LOW #17: 0-action area at horizon > 0 returns honest bounded proof with backendId 'z3'
    const zeroAct = compileSpec({
      'zero_act.canon': `canon 1.0
area bmc_zero_act
state { n: Int = 0 }
law never [reachable] because "unreachable without actions" { state.n == 1 implies false }
`,
    }, 'bmc_zero_act');
    const vZero = await runZ3ReachTraceBmc(
      makeQuestion(zeroAct, 'never', { maxSteps: 3 }),
      { id: 'mock', async solve() { return { status: 'unsat', elapsedMs: 1 }; } },
      { maxSteps: 3, defaultAtoms: 2 },
    );
    expect(vZero.kind).toBe('proved');
    expect(vZero.backendId).toBe('z3');
    if (vZero.kind === 'proved') expect(vZero.strength.tag).toBe('bounded');

    // HIGH #8 + MEDIUM #15 live with Z3 WASM
    const exec = await loadLiveZ3Executor();
    if (!exec) return;

    const orderSpec = compileSpec({
      'order.canon': `canon 1.0
area bmc_order
lattice Diamond {
  d_bot < d_left < d_top,
  d_bot < d_right < d_top,
}
enum Priority: Int = low = 100 | high = 10
state { ok_enum: Bool = false, bad_lat: Bool = false }
action check_order() because "Compare enum intValues and diamond lattice." {
  state.ok_enum := high < low
  state.bad_lat := d_left <= d_right
}
law enum_val_order [reachable] because "high (10) < low (100)" { state.ok_enum implies true }
law diamond_incomp [reachable] because "d_left <= d_right must be false" { state.bad_lat implies false }
`,
    }, 'bmc_order');
    const vEnum = await runZ3ReachTraceBmc(makeQuestion(orderSpec, 'enum_val_order'), exec, { maxSteps: 1, timeoutMs: 10_000 });
    expect(vEnum.kind).toBe('witness');
    const vLat = await runZ3ReachTraceBmc(makeQuestion(orderSpec, 'diamond_incomp'), exec, { maxSteps: 1, timeoutMs: 10_000 });
    expect(vLat.kind).toBe('proved');

    // MEDIUM #15: duplicate write to aliased entity field (x == y) is disallowed by noDupConstraints
    const dupSpec = compileSpec({
      'dup_write.canon': `canon 1.0
area bmc_dup
entity Item bound 2 { var v: Int }
action add_one() because "Create a single Item." {
  let a = create Item { v: 1 }
}
action dup_entity(x: Item, y: Item) because "Writes v twice; only valid when x != y." {
  x.v := 10
  y.v := 20
}
law hit_dup_entity [reachable] because "With only 1 live Item, x == y triggers duplicate_write." {
  for any it: Item: (live(it) and it.v == 20) implies true
}
`,
    }, 'bmc_dup');
    const vDupEnt = await runZ3ReachTraceBmc(makeQuestion(dupSpec, 'hit_dup_entity'), exec, { maxSteps: 2, timeoutMs: 10_000 });
    expect(vDupEnt.kind).toBe('proved');
    // With 2 live Items (3 steps: add_one, add_one, dup_entity(1, 2)), x != y IS valid and replays cleanly!
    const qDupOk = makeQuestion(dupSpec, 'hit_dup_entity', { maxSteps: 3 });
    const vDupOk = await runZ3ReachTraceBmc(qDupOk, exec, { maxSteps: 3, timeoutMs: 10_000 });
    expect(vDupOk.kind).toBe('witness');
    if (vDupOk.kind === 'witness') {
      const rep = replayActionTraceWitnessSync({
        witness: vDupOk.witness,
        law: qDupOk.law,
        plan: qDupOk.obligation.plan,
        questionIsGuard: true,
        irArea: qDupOk.irArea,
        area: qDupOk.area,
        program: qDupOk.program,
      });
      expect(rep.verdict).toBe('replay_confirmed_guard_hit');
    }
  }, 30_000);
});
