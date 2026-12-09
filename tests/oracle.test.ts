import { afterAll, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  parse,
} from '../src/core/index.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';

function checkSource(src: string, file = 'sample.canon', opts?: { draft?: boolean }) {
  const parsed = parse(src, file);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  return checkProgram([{ file, ast: parsed.ast! }], opts);
}

const TSC_JS = join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc');

let batchDir: string | null = null;
let batchCounter = 0;
const queuedTscFiles: string[] = [];

function queueStrictTsc(paths: readonly string[]): void {
  if (batchDir === null) {
    batchDir = makeTempTestDir('oracle-tsc-batch');
  }
  const subDir = join(batchDir, `b${++batchCounter}`);
  mkdirSync(subDir, { recursive: true });
  for (const p of paths) {
    const dest = join(subDir, basename(p));
    copyFileSync(p, dest);
    queuedTscFiles.push(dest);
  }
}

afterAll(() => {
  try {
    if (queuedTscFiles.length > 0) {
      const tsc = Bun.spawnSync({
        cmd: [
          process.execPath,
          TSC_JS,
          '--noEmit',
          '--strict',
          '--noUncheckedIndexedAccess',
          '--erasableSyntaxOnly',
          '--verbatimModuleSyntax',
          '--noUnusedLocals',
          '--noPropertyAccessFromIndexSignature',
          '--target',
          'ES2023',
          '--module',
          'preserve',
          '--moduleResolution',
          'bundler',
          ...queuedTscFiles,
        ],
        cwd: process.cwd(),
      });
      if (tsc.exitCode !== 0) {
        throw new Error(`tsc failed:\n${tsc.stderr.toString()}\n${tsc.stdout.toString()}`);
      }
    }
  } finally {
    if (batchDir !== null) {
      rmSync(batchDir, { recursive: true, force: true });
      batchDir = null;
    }
  }
}, 30_000);

function makeTempTestDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-${prefix}-`));
  symlinkSync(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

describe('Phase 4 runtime examples (E401, E402, E405, E407)', () => {
  test('E401: catches failing expect assertion and unexpected ok on step err(...)', () => {
    const failExpect = checkSource(`canon 0.8
area sample
enum Code = bad
state { count: Int = 0 }
action bump() -> Int ! Code because "Increments count." {
  refuse when false => bad
  state.count := state.count + 1
  return state.count
}
example "wrong expectation" because "Count should be 1, not 2." {
  step ok(v) = bump()
  expect v == 2
}
`);
    expect(failExpect.diagnostics.some((d) => d.code === 'E401')).toBe(true);

    const failStepErr = checkSource(`canon 0.8
area sample
enum Code = bad
action ping() -> Bool ! Code because "Always succeeds." {
  refuse when false => bad
  return true
}
example "unexpected ok" because "Expects err but gets ok." {
  step err(c) = ping()
  expect c == bad
}
`);
    expect(failStepErr.diagnostics.some((d) => d.code === 'E401')).toBe(true);
  });

  test('E402: catches disabled requires and unexpected refusal on step ok(...)', () => {
    const failRequires = checkSource(`canon 0.8
area sample
state { ready: Bool = false }
action unlock() because "Makes ready true." {
  state.ready := true
}
action use_it() -> Bool because "Requires ready." {
  requires state.ready
  return true
}
example "called while disabled" because "Fails requires check in step." {
  step r = use_it()
  expect r
}
`);
    expect(failRequires.diagnostics.some((d) => d.code === 'E402')).toBe(true);

    const failStepOk = checkSource(`canon 0.8
area sample
enum Code = barred
action guard(flag: Bool) -> Bool ! Code because "Refuses when flag is false." {
  refuse when not flag => barred
  return true
}
example "unexpected refusal" because "Expects ok but refuses." {
  step ok(v) = guard(false)
  expect v
}
`);
    expect(failStepOk.diagnostics.some((d) => d.code === 'E402')).toBe(true);
  });

  test('E401 vs E402: example step eval_error emits E401 while failed requires emits E402', () => {
    const evalErrStep = checkSource(`canon 0.8
area sample
state { n: Int = 0 }
action div_step() -> Int because "Passes requires then aborts with division by zero." {
  requires state.n >= 0
  let q = 1 div state.n
  return q
}
example "step aborts on eval_error" because "Division by zero inside step must emit E401, not E402." {
  step v = div_step()
  expect v == 0
}
`);
    expect(evalErrStep.diagnostics.some((d) => d.code === 'E401')).toBe(true);
    expect(evalErrStep.diagnostics.some((d) => d.code === 'E402')).toBe(false);

    const disabledStep = checkSource(`canon 0.8
area sample
state { n: Int = 0 }
action guarded_div() -> Int because "Fails requires when state.n == 0." {
  requires state.n > 0
  let q = 1 div state.n
  return q
}
example "step fails requires" because "Disabled step must still emit E402." {
  step v = guarded_div()
  expect v == 0
}
`);
    expect(disabledStep.diagnostics.some((d) => d.code === 'E402')).toBe(true);
    expect(disabledStep.diagnostics.some((d) => d.code === 'E401')).toBe(false);
  });

  test('E405: detects unreachable actions via bounded BFS', () => {
    const dead = checkSource(`canon 0.8
area sample
state { x: Int(min: 0, max: 1) = 0 }
action alive() because "Reachable action." {
  requires state.x == 0
  state.x := 1
}
action dead_one() because "Impossible precondition." {
  requires state.x < 0
  state.x := 1
}
`);
    const e405 = dead.diagnostics.filter((d) => d.code === 'E405');
    expect(e405.length).toBe(1);
    expect(e405[0]!.message).toContain('dead_one');
  });

  test('E407: detects dangling entity reference after destroy and refinement violation', () => {
    const dangling = checkSource(`canon 0.8
area sample
entity Box bound 2 {
  var label: String
}
state {
  pinned: Box? = none
}
action make_and_pin() -> Box because "Creates and pins Box." {
  let b = create Box { label: "hi" }
  state.pinned := some(b)
  return b
}
action drop(b: Box) because "Destroys Box without clearing state.pinned." {
  destroy b
}
example "leaves dangling pointer" because "Destroying pinned entity violates E407." {
  step b = make_and_pin()
  step drop(b)
  expect true
}
`);
    expect(dangling.diagnostics.some((d) => d.code === 'E407')).toBe(true);

    const refErr = checkSource(`canon 0.8
area sample
type PosInt = Int where self > 0
state { n: PosInt = 1 }
action set_bad() because "Sets state.n outside PosInt refinement." {
  state.n := 0
}
example "negative fails PosInt" because "Triggers E407 on state update." {
  step set_bad()
  expect state.n == 0
}
`);
    expect(refErr.diagnostics.some((d) => d.code === 'E407')).toBe(true);
  });

  test('§6.1 step order: refusal succeeds even at full bound B, and multi-create preserves let order', () => {
    const src = `canon 0.8
area sample
enum Code = dup
entity Slot bound 2 {
  static key: Int
}
action allocate_pair(k1: Int, k2: Int) -> Slot ! Code because "Allocates two slots unless keys duplicate an existing slot." {
  let s1 = create Slot { key: k1 }
  let s2 = create Slot { key: k2 }
  refuse when exists(x in instances(Slot): x.key == k1 or x.key == k2) => dup
  return s1
}
action remove_slot(s: Slot) because "Destroys slot." {
  destroy s
}
example "refuses at full pool bound" because "Refusal precedes capacity guard at bound 2." {
  step ok(a) = allocate_pair(10, 20)
  step err(c) = allocate_pair(10, 30)
  expect c == dup
}
`;
    const checked = checkSource(src);
    expect(checked.diagnostics).toEqual([]);
  });
});

describe('Phase 4 TS Oracle Codegen & Execution', () => {
  test('keeps rule exports distinct, rejects dangling nested returns, and respects refined law domains', async () => {
    const checked = checkSource(`canon 0.8
area sample
type Enabled = Bool where self == true
type Allowed = Enabled where true
entity Job {
  var active: Bool,
}
action start_job() -> Job because "Creates a live job." {
  let job = create Job { active: true }
  return job
}
action retire(job: Job) -> List<Job> because "Retires a job." {
  destroy job
  return [job]
}
rule run_start_job() -> Bool because "Has a public name matching the old runner." = true
law only_enabled [reachable] because "All Allowed values are true." {
  for any enabled: Allowed:
    enabled
}
`);
    expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const dir = makeTempTestDir('oracle-reviewed');
    try {
      const path = join(dir, 'sample.oracle.gen.ts');
      writeFileSync(path, generateOracleCode(checked.program.areaOrder[0]!, checked.program));
      queueStrictTsc([path]);
      const oracle = await import(pathToFileURL(path).href);
      const initial = oracle.createInitialState();
      expect(oracle.run_start_job()).toBe(true);
      expect(oracle.checkInitialLaws(initial, oracle.initLawMemory(initial))).toBeNull();
      const started = oracle.stepAction(initial, { action: 'start_job', args: {} });
      const job = started.outcome.result;
      expect(() => oracle.stepAction(started.nextState, { action: 'retire', args: { job } }))
        .toThrow(oracle.SpecDanglingReferenceError);
      expect(started.nextState.entities.Job.has(job)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('payments.oracle.gen.ts & routing.oracle.gen.ts pass strict tsc --noEmit and run fast-check fuzzing cleanly', async () => {
    const tmpDir = makeTempTestDir('oracle-examples');
    try {
      const paymentsSrc = readFileSync(resolve('examples/payments.canon'), 'utf8');
      const routingSrc = readFileSync(resolve('examples/routing.canon'), 'utf8');
      const paymentsParsed = parse(paymentsSrc, 'payments.canon');
      const routingParsed = parse(routingSrc, 'routing.canon');
      expect(paymentsParsed.ast).not.toBeNull();
      expect(routingParsed.ast).not.toBeNull();

      const res = checkProgram([
        { file: 'payments.canon', ast: paymentsParsed.ast! },
        { file: 'routing.canon', ast: routingParsed.ast! },
      ]);
      expect(res.diagnostics).toEqual([]);

      const paymentsOracleCode = generateOracleCode(res.program.areas.get('payments')!, res.program);
      const routingOracleCode = generateOracleCode(res.program.areas.get('routing')!, res.program);

      const paymentsPath = join(tmpDir, 'payments.oracle.gen.ts');
      const routingPath = join(tmpDir, 'routing.oracle.gen.ts');
      writeFileSync(paymentsPath, paymentsOracleCode, 'utf8');
      writeFileSync(routingPath, routingOracleCode, 'utf8');

      queueStrictTsc([paymentsPath, routingPath]);

      const paymentsMod = await import(pathToFileURL(paymentsPath).href);
      const routingMod = await import(pathToFileURL(routingPath).href);

      // Run explicit late-settlement scenario on payments oracle + full-pool refusal test
      let ps = paymentsMod.createInitialState();
      let pMem = paymentsMod.initLawMemory(ps);
      expect(paymentsMod.checkInitialLaws(ps, pMem)).toBeNull();

      const k1 = ps.atoms.IdempotencyKey[0]!;
      const k2 = ps.atoms.IdempotencyKey[1]!;
      const stepAuth1 = paymentsMod.stepAction(ps, { action: 'authorize', args: { key: k1 } });
      expect(stepAuth1.createdQueue).toEqual(['Hold#1']);
      ps = stepAuth1.nextState;
      pMem = paymentsMod.advanceLawMemory(pMem, ps);
      expect(
        paymentsMod.checkStepLaws(
          paymentsMod.createInitialState(),
          { action: 'authorize', args: { key: k1 } },
          ps,
          stepAuth1.outcome,
          pMem,
        ),
      ).toBeNull();

      const h1 = stepAuth1.outcome.result;
      const stepExpire = paymentsMod.stepAction(ps, { action: 'expire_window', args: { h: h1 } });
      expect(
        paymentsMod.checkStepLaws(ps, { action: 'expire_window', args: { h: h1 } }, stepExpire.nextState, stepExpire.outcome, pMem),
      ).toBeNull();
      ps = stepExpire.nextState;

      const stepSettle = paymentsMod.stepAction(ps, {
        action: 'settle_hold',
        args: { h: h1, outcome: 'captured' },
      });
      expect(
        paymentsMod.checkStepLaws(
          ps,
          { action: 'settle_hold', args: { h: h1, outcome: 'captured' } },
          stepSettle.nextState,
          stepSettle.outcome,
          pMem,
        ),
      ).toBeNull();
      ps = stepSettle.nextState;

      const retryMismatch = paymentsMod.stepAction(ps, { action: 'retry_authorize', args: { h: h1, key: k2 } });
      expect(retryMismatch.outcome.result).toEqual({ ok: false, value: 'key_conflict' });
      const retryOk = paymentsMod.stepAction(ps, { action: 'retry_authorize', args: { h: h1, key: k1 } });
      expect(retryOk.outcome.result).toEqual({ ok: true, value: 'expired' });

      // fast-check trace fuzzing on payments oracle
      fc.assert(
        fc.property(fc.infiniteStream(fc.integer({ min: 0, max: 1_000_000 })), fc.integer({ min: 1, max: 15 }), (seeds, len) => {
          let state = paymentsMod.createInitialState();
          let mem = paymentsMod.initLawMemory(state);
          expect(paymentsMod.checkInitialLaws(state, mem)).toBeNull();
          const iter = seeds[Symbol.iterator]();
          for (let i = 0; i < len; i++) {
            const seed = iter.next().value ?? 42;
            const samples = fc.sample(paymentsMod.arbActionCall(state), { seed, numRuns: 1 });
            const call = samples[0]!;
            if (!paymentsMod.canRunAction(state, call)) continue;
            const res = paymentsMod.stepAction(state, call);
            const nextMem = paymentsMod.advanceLawMemory(mem, res.nextState);
            const fail = paymentsMod.checkStepLaws(state, call, res.nextState, res.outcome, nextMem);
            expect(fail).toBeNull();
            state = res.nextState;
            mem = nextMem;
          }
        }),
        { numRuns: 25 },
      );

      // fast-check trace fuzzing on routing oracle
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 1000 }), (seed) => {
          let state = routingMod.createInitialState();
          let mem = routingMod.initLawMemory(state);
          expect(routingMod.checkInitialLaws(state, mem)).toBeNull();
          for (let i = 0; i < 8; i++) {
            const call = fc.sample(routingMod.arbActionCall(state), { seed: seed + i, numRuns: 1 })[0]!;
            expect(routingMod.canRunAction(state, call)).toBe(true);
            const res = routingMod.stepAction(state, call);
            const nextMem = routingMod.advanceLawMemory(mem, res.nextState);
            const fail = routingMod.checkStepLaws(state, call, res.nextState, res.outcome, nextMem);
            expect(fail).toBeNull();
            state = res.nextState;
            mem = nextMem;
          }
        }),
        { numRuns: 20 },
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('temporal once/historically registers, two-pass @label diagnosis, duplicate write, multi-create & §8.1 helpers', async () => {
    const spec = `canon 0.8
area temporal_diag

enum Code = full

entity Job bound 3 {
  var active: Bool
}

state {
  armed: Bool = false
  broken_trigger: Bool = false
}

action spawn_pair() -> Job because "Creates two jobs in lexical order." {
  let j1 = create Job { active: true }
  let j2 = create Job { active: false }
  return j1
}

action arm() because "Sets armed to true." {
  state.armed := true
}

action trigger_bug() because "Sets broken_trigger to true." {
  state.broken_trigger := true
}

action write_twice(j1: Job, j2: Job) ! Code because "Writes j1.active and j2.active." {
  refuse when false => full
  j1.active := true
  j2.active := false
}

law sticky_hist [reachable]
  because "Historically unarmed unless bug triggered."
{
  for any s: Job:
    @outer_lbl: (
      not state.broken_trigger
      or (@inner_lbl: once(state.armed) and @hist_lbl: historically(not state.broken_trigger))
    )
}
`;
    const checked = checkSource(spec, 'temporal_diag.canon');
    expect(checked.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-temporal');
    try {
      const code = generateOracleCode(checked.program.areas.get('temporal_diag')!, checked.program);
      const outFile = join(tmpDir, 'temporal_diag.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');

      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // UTF-32 code point order & entity handle numeric ordering
      expect(mod.compareCodePoints('\u{E000}', '\u{1F600}')).toBeLessThan(0);
      expect(mod.canonCompare('Job#1', 'Job#2')).toBeLessThan(0);
      expect(mod.compareHandles('Job#2', 'Job#10')).toBeLessThan(0);
      expect(JSON.parse(mod.serializeCanonJson({ count: 42n, ok: true }))).toEqual({
        count: { $int: '42' },
        ok: true,
      });

      // Multi-create createdQueue order & monotonic IDs
      let st = mod.createInitialState();
      let mem = mod.initLawMemory(st);
      const sp = mod.stepAction(st, { action: 'spawn_pair', args: {} });
      expect(sp.createdQueue).toEqual(['Job#1', 'Job#2']);
      st = sp.nextState;
      mem = mod.advanceLawMemory(mem, st);
      expect(mod.checkStepLaws(mod.createInitialState(), { action: 'spawn_pair', args: {} }, st, sp.outcome, mem)).toBeNull();

      // Arm once(), then trigger_bug() breaks historically(not broken_trigger) -> diagnose @hist_lbl!
      const sArm = mod.stepAction(st, { action: 'arm', args: {} });
      st = sArm.nextState;
      mem = mod.advanceLawMemory(mem, st);
      expect(mem).toEqual([true, true]); // once(armed)=true, historically(not broken_trigger)=true

      const prevBeforeBug = st;
      const sBug = mod.stepAction(st, { action: 'trigger_bug', args: {} });
      st = sBug.nextState;
      mem = mod.advanceLawMemory(mem, st);
      expect(mem).toEqual([true, false]); // once(armed) stays true! historically(not broken_trigger) flips false!

      const failure = mod.checkStepLaws(prevBeforeBug, { action: 'trigger_bug', args: {} }, st, sBug.outcome, mem);
      expect(failure).not.toBeNull();
      expect(failure!.law).toBe('sticky_hist');
      expect(failure!.label).toBe('hist_lbl');

      // Duplicate write on alias handles triggers SpecDuplicateWriteError
      expect(() =>
        mod.stepAction(st, {
          action: 'write_twice',
          args: { j1: 'Job#1', j2: 'Job#1' },
        }),
      ).toThrow(mod.SpecDuplicateWriteError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('CLI canon codegen --out-dir generates oracle files and enforces error exit codes', () => {
    const tmpDir = makeTempTestDir('cli-codegen');
    try {
      const okProc = Bun.spawnSync({
        cmd: [
          process.execPath,
          'src/cli/bin.ts',
          'codegen',
          '--out-dir',
          tmpDir,
          'examples/payments.canon',
          'examples/routing.canon',
        ],
        cwd: process.cwd(),
      });
      expect(okProc.exitCode).toBe(0);
      expect(existsSync(join(tmpDir, 'payments.oracle.gen.ts'))).toBe(true);
      expect(existsSync(join(tmpDir, 'routing.oracle.gen.ts'))).toBe(true);

      const badUsage = Bun.spawnSync({
        cmd: [process.execPath, 'src/cli/bin.ts', 'codegen', '--out-dir'],
        cwd: process.cwd(),
      });
      expect(badUsage.exitCode).toBe(2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Phase 4 reviewer regression checks', () => {
  test('Bug 1–3: non-alpha enum set pattern, String content vs dangling ref, canonEq/canonSort string vs handle', async () => {
    const spec = `canon 0.8
area bug123

enum NonAlpha = zed | alpha

entity Row bound 3 {
  var content: String
}

rule match_nonalpha(s: Set<NonAlpha>) -> Bool
  because "Matches set pattern in NonAlpha declaration order."
  = match s {
    | {alpha, zed} => true
    | {zed}, {alpha}, {} => false
  }

rule sort_strings(xs: Set<String>) -> Set<String>
  because "Strings sort by UTF-32 code points rather than handle numeric suffix."
  = xs

action make_row(text: String) -> Row because "Creates a Row." {
  let r = create Row { content: text }
  return r
}

action drop_row(r: Row) because "Destroys a Row without tainting String fields on surviving rows." {
  destroy r
}
`;
    const checked = checkSource(spec, 'bug123.canon');
    expect(checked.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-bug123');
    try {
      const code = generateOracleCode(checked.program.areas.get('bug123')!, checked.program);
      const outFile = join(tmpDir, 'bug123.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // Bug 1: {zed, alpha} set literal sorted by ordinal matches {alpha, zed} pattern
      expect(mod.match_nonalpha(['zed', 'alpha'])).toBe(true);

      // Bug 2: destroying Row#2 must NOT throw SpecDanglingReferenceError when Row#1.content == "Row#99"
      let st = mod.createInitialState();
      const s1 = mod.stepAction(st, { action: 'make_row', args: { text: 'Row#99' } });
      const s2 = mod.stepAction(s1.nextState, { action: 'make_row', args: { text: 'ok' } });
      const s3 = mod.stepAction(s2.nextState, { action: 'drop_row', args: { r: s2.outcome.result } });
      expect(s3.nextState.entities.Row.get(s1.outcome.result)?.content).toBe('Row#99');

      // Bug 3: exact string equality & UTF-32 string ordering vs handle ordering
      expect(mod.canonEq('Row#01', 'Row#1')).toBe(false);
      expect(mod.canonCompare('Row#2', 'Row#10')).toBeGreaterThan(0);
      expect(mod.compareHandles('Row#2', 'Row#10')).toBeLessThan(0);
      expect(mod.compareCodePoints('Alpha', 'Ticket#2')).toBeLessThan(0);
      const arbSetStr = mod.canonSort(['Ticket#2', 'Alpha'], mod.compareCodePoints);
      expect(arbSetStr).toEqual(['Alpha', 'Ticket#2']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('Bug 4: dynamic refinement checks run on typed let and return in both runtime and generated TS oracle', async () => {
    const badLetRuntime = checkSource(`canon 0.8
area bug4let
type PosInt = Int where self > 0
action do_bad_let() -> Int because "Typed let violates PosInt." {
  let x: PosInt = 0
  return x
}
example "catches let refinement" because "Should fail with E407." {
  step v = do_bad_let()
  expect v == 0
}
`, 'bug4let.canon');
    expect(badLetRuntime.diagnostics.some((d) => d.code === 'E407')).toBe(true);

    const badRetRuntime = checkSource(`canon 0.8
area bug4ret
type PosInt = Int where self > 0
action bad_return() -> PosInt because "Return violates PosInt." {
  return 0
}
example "catches return refinement" because "Should fail with E407." {
  step v = bad_return()
  expect v == 0
}
`, 'bug4ret.canon');
    expect(badRetRuntime.diagnostics.some((d) => d.code === 'E407')).toBe(true);

    const oracleSpec = checkSource(`canon 0.8
area bug4oracle
type PosInt = Int where self > 0
rule rule_bad_let() -> Int because "Inner let refinement check." =
  let x: PosInt = 0; x
rule rule_bad_ret() -> PosInt because "Rule return refinement check." = 0
action act_bad_let(flag: Bool) -> Int because "Action let refinement check." {
  let x: PosInt = if flag then 1 else 0
  return x
}
action act_bad_ret(flag: Bool) -> PosInt because "Action return refinement check." {
  return if flag then 1 else 0
}
`, 'bug4oracle.canon');
    expect(oracleSpec.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-bug4');
    try {
      const code = generateOracleCode(oracleSpec.program.areas.get('bug4oracle')!, oracleSpec.program);
      const outFile = join(tmpDir, 'bug4oracle.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);
      expect(() => mod.rule_bad_let()).toThrow(mod.SpecRefinementError);
      expect(() => mod.rule_bad_ret()).toThrow(mod.SpecRefinementError);

      const st = mod.createInitialState();
      expect(() => mod.stepAction(st, { action: 'act_bad_let', args: { flag: false } })).toThrow(
        mod.SpecRefinementError,
      );
      expect(() => mod.stepAction(st, { action: 'act_bad_ret', args: { flag: false } })).toThrow(
        mod.SpecRefinementError,
      );
      expect(mod.stepAction(st, { action: 'act_bad_ret', args: { flag: true } }).outcome.result).toBe(1n);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('Bug 5 & Bug 6: rejects non-closed once/historically (E213) and handles multi-arg unions in checkDeadActions', async () => {
    const openTemporal = checkSource(`canon 0.8
area bug5open
entity Job bound 2 {
  var done: Bool
}
action mk() -> Job because "Creates job." {
  let j = create Job { done: false }
  return j
}
law bad_open [reachable] because "Uses free quantifier var j inside once()." {
  for any j: Job:
    once(j.done) implies true
}
`, 'bug5open.canon');
    expect(openTemporal.diagnostics.some((d) => d.code === 'E213')).toBe(true);

    const closedAndMultiArg = checkSource(`canon 0.8
area bug56
type Pair = pair(Int, Bool) | none_pair
entity Job bound 2 {
  var done: Bool
}
action mk(p: Pair) -> Job because "Accepts 2-arg union variant without false E405." {
  let j = create Job { done: match p { | pair(let n, let b) => b and n >= 0 | none_pair => false } }
  return j
}
law closed_quant [reachable] because "Quantifies inside once() so state formula is closed." {
  for any step:
    once(exists(j in instances(Job): j.done)) implies true
}
`, 'bug56.canon');
    expect(closedAndMultiArg.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-bug56');
    try {
      const code = generateOracleCode(closedAndMultiArg.program.areas.get('bug56')!, closedAndMultiArg.program);
      const outFile = join(tmpDir, 'bug56.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('Full-repo Audit Phase 3–4 HIGH fixes (#21, #23–#30)', () => {
  test('#21, #23, #24: given EvalAbortError -> E401, errored actions not E405, 8-enum action reachable, and W411 on binds fn example', () => {
    const spec = `canon 0.8
area rt_audit
  binds fn ext(x: Int) -> Int = "./ext.ts"::ext

enum Eight = e1 | e2 | e3 | e4 | e5 | e6 | e7 | e8

record DivBox {
  n: Int
}

state {
  denom: Int = 0
}

action only_eighth(k: Eight) because "Needs 8th variant beyond old 6-cap." {
  requires k == e8
  state.denom := 1
}

action div_action() because "Passes requires then fails with div-by-zero; must NOT trigger E405." {
  requires true
  let x = 1 div state.denom
}

example "given div by zero emits E401" because "Must not crash canon check." {
  given b: DivBox { n: 1 div 0 }
  expect b.n == 0
}

example "uses binds fn emits W411" because "Must warn instead of silently passing." {
  let y = ext(1)
  expect y == 2
}
`;
    const res = checkSource(spec, 'rt_audit.canon');
    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toContain('E401');
    expect(codes).toContain('W411');
    expect(codes).not.toContain('E405');
  });

  test('#25–#30: nested Option<Option<Int>>/Option<Unit>, declaration-order & string ordering, reachable Int law, identifier collisions, == bounds, and entity arbitraries', async () => {
    const spec = `canon 0.8
area cg_audit

enum Kind = second | first

record OrderRec {
  z_text: String
  a_kind: Kind
}

type Record = Int where self >= 5 and self == 10
type Contradict = Int where self >= 10 and self <= 5

entity Box bound 2 {
  var tag: String
}

record BoxHolder {
  box: Box
}

rule fc(x: Int) -> Int because "Reserved identifier fc collides with fast-check import if unguarded." = x
rule eval(x: Int) -> Int because "Reserved strict identifier eval." = x

rule opt_distinguish(x: Option<Int?>) -> Int because "Nested Option<Option<Int>> preserves none vs some(none)."
  = match x {
    | none => 0
    | some(none) => 1
    | some(some(let n)) => n + 10
  }

rule opt_unit(x: Option<Unit>) -> Int because "Option<Unit> distinguishes none from some(())."
  = match x {
    | none => 0
    | some(_) => 1
  }

rule sort_plain_str(s: Set<String>) -> Set<String> because "Plain strings never use handle numeric heuristics." = s

action mk() -> Box because "Creates a Box." {
  let b = create Box { tag: "Hold#10" }
  return b
}

law falsifiable_int [reachable] because "Must evaluate unenumerable Int quantifier via fc.sample." {
  for any x: Int:
    x < 0 implies x != x
}
`;
    const checked = checkSource(spec, 'cg_audit.canon');
    const errors = checked.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-cg-audit');
    try {
      const code = generateOracleCode(checked.program.areas.get('cg_audit')!, checked.program);
      const outFile = join(tmpDir, 'cg_audit.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // #25 Nested Option & Option<Unit>
      expect(mod.opt_distinguish(mod.canonNone())).toBe(0n);
      expect(mod.opt_distinguish(mod.canonSome(null))).toBe(1n);
      expect(mod.opt_distinguish(mod.canonSome(5n))).toBe(15n);
      expect(mod.opt_distinguish(mod.canonNone()) === mod.opt_distinguish(mod.canonSome(null))).toBe(false);
      expect(mod.opt_unit(mod.canonNone())).toBe(0n);
      expect(mod.opt_unit(mod.canonSome(undefined))).toBe(1n);

      // #26 Plain String "Hold#10" < "Hold#2" and declaration-order record comparator
      expect(mod.canonSort(['Hold#2', 'Hold#10'], mod.compareCodePoints)).toEqual(['Hold#10', 'Hold#2']);
      expect(
        mod.canonCompare({ z_text: 'a', a_kind: 'second' }, { z_text: 'b', a_kind: 'first' }),
      ).toBeLessThan(0);

      // #27 Reachable Int law executes and falsifies rather than skipping vacuously
      const s0 = mod.createInitialState();
      const lawFail = mod.checkInitialLaws(s0, mod.initLawMemory(s0));
      expect(lawFail).not.toBeNull();
      expect(lawFail.law).toBe('falsifiable_int');

      // #28 Reserved exports work cleanly
      expect(mod.Spec_fc(3n)).toBe(3n);
      expect(mod.Spec_eval(4n)).toBe(4n);

      // #29 Tightened Record arbitrary (=10) & unsat Contradict does not throw Minimum > Maximum on fc.bigInt
      const recSample = mod.arbitraries.Record();
      expect(recSample).toBeDefined();
      expect(() => mod.arbitraries.Contradict()).not.toThrow();

      // #30 BoxHolder arbitrary accepts active state containing Box handles without throwing
      const s1 = mod.stepAction(s0, { action: 'mk', args: {} }).nextState;
      const holderArb = mod.arbitraries.BoxHolder(s1);
      expect(holderArb).toBeDefined();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});

describe('Codegen HIGH #1–#5 & MEDIUM fixes', () => {
  test('HIGH #1, #2, #4, #5 & MEDIUMs: unsat Int law, unwrap_or(none, ...), unrefined aliases + Extract, branded Option compare, empty pool arbActionCall, atom defaults, create/let refinements', async () => {
    const spec = `canon 0.8
area cg_fixes

enum Color = red | blue
  subset Primary = red | blue
type PosInt = Int where self >= 1 and self <= 5
type EmptyInt = Int where self >= 10 and self <= 5

record Extract {
  tag: String
  name: String
}

type EvalCtx = Int
type AliasRec = Extract
type AliasColor = Color

atom Slot bound 3 {
  flag: Bool
  color: Color
  prim: Primary
  n: Int(range: 2..4)
  code: String(len: 3..4, alphabet: digits)
  pos: PosInt
}

entity Box bound 2 {
  var count: PosInt
}

rule u_nested() -> Option<Int>
  because "unwrap_or(none, some(1)) on nested Option compiles and returns some(1)."
  = unwrap_or(none, some(1))

rule u_unit() -> Unit
  because "unwrap_or(none, unit) on Option<Unit> compiles and returns unit."
  = unwrap_or(none, unit)

rule u_some_none(x: Option<Option<Int>>) -> Option<Int>
  because "unwrap_or(x, some(2)) on nested Option<Option<Int>> preserves some(none)."
  = unwrap_or(x, some(2))

action accept_opt_box(b: Box?) -> Bool
  because "Accepts optional Box even when Box pool is empty."
{
  return match b {
    | none => false
    | some(_) => true
  }
}

action accept_list_box(bs: List<Box>) -> Int
  because "Accepts List<Box> even when Box pool is empty."
{
  return len(bs)
}

action bad_create(flag: Bool) -> Box
  because "Creates Box with possibly invalid PosInt field."
{
  let b = create Box { count: if flag then 1 else 0 }
  return b
}

action bad_let(flag: Bool) -> Int
  because "Checks let PosInt refinement in both stepAction and canRunAction."
{
  let x: PosInt = if flag then 1 else 0
  return x
}

law unsat_domain_no_hang [reachable]
  because "Unsatisfiable Int quantifier must terminate immediately rather than hang."
{
  for any x: EmptyInt:
    x > 0
}
`;
    const checked = checkSource(spec, 'cg_fixes.canon');
    const errors = checked.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-cg-fixes');
    try {
      const code = generateOracleCode(checked.program.areas.get('cg_fixes')!, checked.program);
      const outFile = join(tmpDir, 'cg_fixes.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // HIGH #1: unsat Int domain does not hang checkInitialLaws and throws immediately when sampled directly
      const s0 = mod.createInitialState();
      expect(mod.checkInitialLaws(s0, mod.initLawMemory(s0))).toBeNull();
      expect(() => fc.sample(mod.arbitraries.EmptyInt(), { numRuns: 1, seed: 1 })).toThrow(
        'Unsatisfiable Int refinement domain',
      );

      // HIGH #2: unwrap_or(none, some(1)) & unwrap_or(none, unit)
      expect(mod.u_nested()).toBe(1n);
      expect(mod.u_unit()).toBeUndefined();
      expect(mod.u_some_none(mod.canonSome(null))).toBeNull();
      expect(mod.u_some_none(mod.canonNone())).toBe(2n);

      // HIGH #4: unrefined aliases & Extract collision guard
      expect(fc.sample(mod.arbitraries.EvalCtx(), { numRuns: 2, seed: 1 }).length).toBe(2);
      expect(fc.sample(mod.arbitraries.AliasRec(), { numRuns: 2, seed: 1 }).length).toBe(2);
      expect(fc.sample(mod.arbitraries.AliasColor(), { numRuns: 2, seed: 1 }).length).toBe(2);

      // HIGH #5: canonCompare does not confuse { tag: 'none', name } records with CanonOption
      expect(mod.canonCompare({ tag: 'none', name: 'a' }, { tag: 'none', name: 'b' })).toBeLessThan(0);
      expect(mod.canonCompare(mod.canonNone(), mod.canonSome(1n))).toBeLessThan(0);
      expect(JSON.parse(mod.serializeCanonJson(mod.canonSome(1n)))).toEqual({
        tag: 'some',
        value: { $int: '1' },
      });

      // MEDIUM: atom default field initialization cycles/satisfies refinements
      expect(s0.atomFields.Slot.get('Slot#1')).toEqual({
        flag: false,
        color: 'red',
        prim: 'red',
        n: 2n,
        code: '000',
        pos: 1n,
      });
      expect(s0.atomFields.Slot.get('Slot#2')).toEqual({
        flag: true,
        color: 'blue',
        prim: 'blue',
        n: 3n,
        code: '000',
        pos: 2n,
      });
      expect(s0.atomFields.Slot.get('Slot#3')).toEqual({
        flag: false,
        color: 'red',
        prim: 'red',
        n: 4n,
        code: '000',
        pos: 3n,
      });

      // MEDIUM: empty entity pool guards in arbActionCall & arbitraries
      expect(() => mod.arbitraries.Box(s0)).not.toThrow();
      expect(() => fc.sample(mod.arbitraries.Box(s0), { numRuns: 1, seed: 1 })).toThrow('Empty entity pool Box');
      const sampledCalls = fc.sample(mod.arbActionCall(s0), { numRuns: 20, seed: 7 }) as { action: string }[];
      expect(sampledCalls.length).toBe(20);
      expect(sampledCalls.some((c) => c.action === 'accept_opt_box')).toBe(true);
      expect(sampledCalls.some((c) => c.action === 'accept_list_box')).toBe(true);

      // MEDIUM: create field refinement failure & canRunAction not swallowing let SpecRefinementError
      expect(() => mod.stepAction(s0, { action: 'bad_create', args: { flag: false } })).toThrow(mod.SpecRefinementError);
      expect(() => mod.canRunAction(s0, { action: 'bad_create', args: { flag: false } })).toThrow(mod.SpecRefinementError);
      expect(() => mod.stepAction(s0, { action: 'bad_let', args: { flag: false } })).toThrow(mod.SpecRefinementError);
      expect(() => mod.canRunAction(s0, { action: 'bad_let', args: { flag: false } })).toThrow(mod.SpecRefinementError);
      expect(mod.canRunAction(s0, { action: 'bad_let', args: { flag: true } })).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('HIGH #3: unenumerable [reachable] law body exceptions propagate instead of passing vacuously', async () => {
    const spec = `canon 0.8
area cg_divzero

law div_zero_in_body [reachable]
  because "Division by zero inside law body must throw, not pass vacuously."
{
  for any x: Int:
    (1 div 0) == 0
}
`;
    const checked = checkSource(spec, 'cg_divzero.canon');
    expect(checked.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-cg-divzero');
    try {
      const code = generateOracleCode(checked.program.areas.get('cg_divzero')!, checked.program);
      const outFile = join(tmpDir, 'cg_divzero.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);
      const s0 = mod.createInitialState();
      expect(() => mod.checkInitialLaws(s0, mod.initLawMemory(s0))).toThrow('Integer division by zero');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('HIGH #1 & MEDIUM #4, #5, #6: nested option inference, transitive cross-area calls, nested temporal, and permutation laws', async () => {
    const libSpec = `canon 0.8
area lib

enum Tier = low | high

type PosScore = Int where self > 0

record Tag {
  tier: Tier
  score: PosScore
}

rule helper_tag(t: Tag) -> Int
  because "Unimported helper uses private Tier/PosScore/Tag types."
  = match t.tier {
    | low => t.score
    | high => t.score * 10
  }

rule pub_fn(n: Int, flag: Bool) -> Int
  because "Exported rule calls unimported lib::helper_tag."
  = let s: PosScore = if flag then 4 else 3; let t = Tag { tier: if flag then high else low, score: s }; helper_tag(t) + n
`;

    const appSpec = `canon 0.8
area app
use lib::pub_fn

state {
  ok: Bool = true
  items: List<Int> = [1, 2, 3]
}

rule classify(x: Option<Option<Int>>) -> Int
  because "Classifies Option<Option<Int>> into distinct integers."
  = match x {
    | none => 0
    | some(none) => 1
    | some(some(let n)) => n
  }

rule branch_nested_opt(b: Bool) -> Int
  because "HIGH #1: if-branch none vs some(some(7)) preserves boxed Option<Option<Int>>."
  = let x = if b then none else some(some(7)); classify(x)

rule list_nested_opt() -> List<Int>
  because "HIGH #1: list literal [none, some(some(7))] preserves boxed Option<Option<Int>>."
  = let xs = [none, some(some(7))]; [classify(x) for x in xs]

rule cmp_some_none() -> Bool
  because "HIGH #1: some(none) == none compares Option<Option<Int>> cleanly."
  = some(none) == none

rule call_pub(n: Int, flag: Bool) -> Int
  because "Calls imported lib::pub_fn which transitively calls lib::helper_tag."
  = pub_fn(n, flag)

action set_ok(v: Bool)
  because "Updates state.ok for temporal testing."
{
  state.ok := v
}

law nested_temporal [reachable]
  because "MEDIUM #5: nested temporal once(historically(state.ok)) holds when initially true."
{
  once(historically(state.ok))
}

law perm_inv [reachable]
  because "MEDIUM #6: permutation quantifier preserves length."
{
  for any p: permutation(state.items):
    len(p) == len(state.items)
}
`;

    const libParsed = parse(libSpec, 'lib.canon');
    const appParsed = parse(appSpec, 'app.canon');
    expect(libParsed.diagnostics).toEqual([]);
    expect(appParsed.diagnostics).toEqual([]);

    const checked = checkProgram([
      { file: 'lib.canon', ast: libParsed.ast! },
      { file: 'app.canon', ast: appParsed.ast! },
    ]);
    const errors = checked.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-medium-456');
    try {
      const appCode = generateOracleCode(checked.program.areas.get('app')!, checked.program);
      const outFile = join(tmpDir, 'app.oracle.gen.ts');
      writeFileSync(outFile, appCode, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // HIGH #1: nested Option<Option<Int>> across if, list_lit, and ==
      expect(mod.branch_nested_opt(true)).toBe(0n);
      expect(mod.branch_nested_opt(false)).toBe(7n);
      expect(mod.list_nested_opt()).toEqual([0n, 7n]);
      expect(mod.cmp_some_none()).toBe(false);

      // MEDIUM #4: transitive cross-area rule call & unimported foreign types
      expect(mod.call_pub(4n, false)).toBe(7n);
      expect(mod.call_pub(4n, true)).toBe(44n);

      // MEDIUM #5: nested temporal once(historically(state.ok))
      const s0 = mod.createInitialState();
      const mem0 = mod.initLawMemory(s0);
      expect(mem0).toEqual([true, true]);
      expect(mod.checkInitialLaws(s0, mem0)).toBeNull();

      const step1 = mod.stepAction(s0, { action: 'set_ok', args: { v: false } });
      const mem1 = mod.advanceLawMemory(mem0, step1.nextState);
      expect(mem1).toEqual([false, true]);
      expect(
        mod.checkStepLaws(
          s0,
          { action: 'set_ok', args: { v: false } },
          step1.nextState,
          step1.outcome,
          mem1,
        ),
      ).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('MEDIUM #6: permutation quantifier falsifies order-dependent property', async () => {
    const spec = `canon 0.8
area perm_fail

state {
  items: List<Int> = [1, 2, 3]
}

law order_sensitive [reachable]
  because "Order-sensitive check must fail on non-identity permutation."
{
  for any p: permutation(state.items):
    p == state.items
}
`;
    const parsed = parse(spec, 'perm_fail.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'perm_fail.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics).toEqual([]);

    const tmpDir = makeTempTestDir('oracle-perm-fail');
    try {
      const code = generateOracleCode(checked.program.areas.get('perm_fail')!, checked.program);
      const outFile = join(tmpDir, 'perm_fail.oracle.gen.ts');
      writeFileSync(outFile, code, 'utf8');
      queueStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);
      const s0 = mod.createInitialState();
      const fail = mod.checkInitialLaws(s0, mod.initLawMemory(s0));
      expect(fail).not.toBeNull();
      expect(fail.law).toBe('order_sensitive');
      expect(fail.witness.p).toEqual([3n, 2n, 1n]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});
