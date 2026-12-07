import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  checkProgram,
  generateOracleCode,
  parse,
} from '../src/core/index.ts';

function checkSource(src: string, file = 'sample.canon', opts?: { draft?: boolean }) {
  const parsed = parse(src, file);
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  return checkProgram([{ file, ast: parsed.ast! }], opts);
}

const TSC_JS = join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc');

function runStrictTsc(paths: readonly string[]): void {
  const tsc = Bun.spawnSync({
    cmd: [
      'bun',
      TSC_JS,
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--erasableSyntaxOnly',
      '--verbatimModuleSyntax',
      '--target',
      'ES2023',
      '--module',
      'preserve',
      '--moduleResolution',
      'bundler',
      ...paths,
    ],
    cwd: process.cwd(),
  });
  if (tsc.exitCode !== 0) {
    throw new Error(`tsc failed:\n${tsc.stderr.toString()}\n${tsc.stdout.toString()}`);
  }
}

function makeTempTestDir(prefix: string): string {
  const base = join(process.cwd(), `.tmp-${prefix}-${Math.random().toString(36).slice(2, 10)}`);
  mkdirSync(base, { recursive: true });
  return base;
}

describe('Phase 4 runtime examples (E401, E402, E405, E407)', () => {
  test('E401: catches failing expect assertion and unexpected ok on step err(...)', () => {
    const failExpect = checkSource(`canon 0.5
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

    const failStepErr = checkSource(`canon 0.5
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
    const failRequires = checkSource(`canon 0.5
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

    const failStepOk = checkSource(`canon 0.5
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

  test('E405: detects unreachable actions via bounded BFS', () => {
    const dead = checkSource(`canon 0.5
area sample
state { x: Int = 0 }
action alive() because "Reachable action." {
  state.x := state.x + 1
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
    const dangling = checkSource(`canon 0.5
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

    const refErr = checkSource(`canon 0.5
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
    const src = `canon 0.5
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

      runStrictTsc([paymentsPath, routingPath]);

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
    const spec = `canon 0.5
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

      runStrictTsc([outFile]);

      const mod = await import(pathToFileURL(outFile).href);

      // UTF-32 code point order & entity handle numeric ordering
      expect(mod.compareCodePoints('\u{E000}', '\u{1F600}')).toBeLessThan(0);
      expect(mod.canonCompare('Job#1', 'Job#2')).toBeLessThan(0);
      expect(mod.canonCompare('Job#2', 'Job#10')).toBeLessThan(0);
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
          'bun',
          'src/cli/index.ts',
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
        cmd: ['bun', 'src/cli/index.ts', 'codegen', '--out-dir'],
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
    const spec = `canon 0.5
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
      runStrictTsc([outFile]);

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
      expect(mod.canonCompare('Row#2', 'Row#10')).toBeLessThan(0);
      expect(mod.compareHandles('Row#2', 'Row#10')).toBeLessThan(0);
      expect(mod.compareCodePoints('Alpha', 'Ticket#2')).toBeLessThan(0);
      const arbSetStr = mod.canonSort(['Ticket#2', 'Alpha'], mod.compareCodePoints);
      expect(arbSetStr).toEqual(['Alpha', 'Ticket#2']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('Bug 4: dynamic refinement checks run on typed let and return in both runtime and generated TS oracle', async () => {
    const badLetRuntime = checkSource(`canon 0.5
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

    const badRetRuntime = checkSource(`canon 0.5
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

    const oracleSpec = checkSource(`canon 0.5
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
      runStrictTsc([outFile]);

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
    const openTemporal = checkSource(`canon 0.5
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

    const closedAndMultiArg = checkSource(`canon 0.5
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
      runStrictTsc([outFile]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});
