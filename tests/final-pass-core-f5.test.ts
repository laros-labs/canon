import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  createRuntimeInitialState,
  emitWithRegistry,
  EmitterRegistry,
  extractAreaLawObligations,
  getOrLowerArea,
  parse,
  parseCanonConfig,
  type CanonEmitter,
} from '../src/core/index.ts';
import {
  createDefaultVerificationBackendRegistry,
  nativeVerificationBackend,
} from '../src/core/verification/index.ts';
import { validateRuntimeCanonValue } from '../src/core/verification/replay-value.ts';
import { decodeProofStrength } from '../src/core/verification/canon_verification_backend.types.canon.ts';
import { encodeReachTraceStep } from '../src/core/smt/bmc-encode.ts';
import { lowerBuiltinToSmt } from '../src/core/smt/lower-ops.ts';
import { createSmtLowerContext } from '../src/core/smt/lower-type.ts';
import { encodeView2SafetySmt } from '../src/core/smt/view-ni.ts';
import { executeWorkflow, verifyWorkflowStaleWorker } from '../src/core/workflow/index.ts';
import { resolveCliCheckDiagnostics, type CliVerificationSetup } from '../src/cli/solver-setup.ts';
import { createWasmZ3ExecutorFromApi } from '../src/cli/z3-driver.ts';
import { runAreaWorkflowVerification } from '../src/cli/workflow-runner.ts';
import { compileTsFamily, tsFamilyEmitter } from '../src/targets/ts/family.ts';
import { emitJsFromProgram, jsFamilyEmitter } from '../src/targets/js/family.ts';

type Z3WasmApi = Parameters<typeof createWasmZ3ExecutorFromApi>[0];

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');

function parseAndCheck(files: Record<string, string>) {
  const inputs = Object.entries(files).map(([file, src]) => {
    const p = parse(src, file, { checkFileName: false });
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    return { file, ast: p.ast! };
  });
  return checkProgram(inputs);
}

describe('Slice F5 — Point 1: Z3/SMT/BMC & Trust Boundary', () => {
  test('checkProgram returns collectedMatches for non-rule matches and async solver preserves E302', async () => {
    const src = `canon 1.0
area non_rule_match
enum Mode = a | b | c
state { last: Int = 0 }
action set_from_mode(m: Mode)
  because "Updates state based on mode."
{
  let v = match m {
    | a => 1
    | b => 2
  }
  state.last := v
}
`;
    const res = parseAndCheck({ 'specs/non_rule_match.canon': src });
    expect(res.diagnostics.some(d => d.code === 'E302')).toBe(true);
    expect((res.collectedMatches ?? []).length).toBeGreaterThanOrEqual(1);

    const reg = createDefaultVerificationBackendRegistry();
    reg.register({
      id: 'async-mock',
      capabilities: ['check_decision'],
      async verify(q) {
        return nativeVerificationBackend.verify!(q);
      },
    });
    const setup: CliVerificationSetup = {
      mode: 'z3',
      registry: reg,
      solverBackendId: 'async-mock',
      z3Executor: null,
      budget: { timeoutMs: 2000 },
      warnings: [],
    };
    const resolved = await resolveCliCheckDiagnostics({
      setup,
      program: res.program,
      staticDiags: res.diagnostics,
      collectedMatches: res.collectedMatches,
    });
    expect(resolved.some(d => d.code === 'E302')).toBe(true);
  });

  test('createWasmZ3ExecutorFromApi serializes concurrent solves, guards null malloc, and avoids raw del_context on Context wrapper', async () => {
    let activeCalls = 0;
    let maxConcurrent = 0;
    const freedPtrs: number[] = [];
    const deletedRawCtxs: unknown[] = [];

    const api: Z3WasmApi = {
      Context: class {
        ptr = 999;
      },
      em: {
        HEAPU8: new Uint8Array(4096),
        _malloc: () => 64,
        _free: ptr => {
          freedPtrs.push(ptr);
        },
        async async_call(fn) {
          activeCalls++;
          maxConcurrent = Math.max(maxConcurrent, activeCalls);
          fn();
          await new Promise(r => setTimeout(r, 15));
          activeCalls--;
          return 'unsat\n';
        },
        _async_Z3_eval_smtlib2_string: () => {},
      },
      Z3: {
        mk_config: () => 1,
        del_config: () => {},
        mk_context: () => 2,
        del_context: ctx => {
          deletedRawCtxs.push(ctx);
        },
        eval_smtlib2_string: () => 'unsat\n',
      },
    };
    const exec = createWasmZ3ExecutorFromApi(api);
    const [r1, r2] = await Promise.all([exec.solve('(check-sat)', 500), exec.solve('(check-sat)', 500)]);
    expect(r1.status).toBe('unsat');
    expect(r2.status).toBe('unsat');
    expect(maxConcurrent).toBe(1);
    expect(freedPtrs).toEqual([64, 64]);
    expect(deletedRawCtxs).toEqual([2, 2]);

    // Guard em._malloc === 0
    const oomApi: Z3WasmApi = {
      ...api,
      em: { ...api.em!, _malloc: () => 0, _free: () => { throw new Error('must not free 0'); } },
    };
    const oomRes = await createWasmZ3ExecutorFromApi(oomApi).solve('(check-sat)', 500);
    expect(oomRes.status).toBe('error');
    expect(oomRes.reason).toContain('_malloc');

    // Fallback high-level Context must NOT call raw Z3.del_context(ctx.ptr)
    let fallbackDelCalled = false;
    const fallbackApi: Z3WasmApi = {
      Context: class {
        ptr = 777;
      },
      Z3: {
        eval_smtlib2_string: async () => 'unsat\n',
        del_context: () => {
          fallbackDelCalled = true;
        },
      },
    };
    const fbRes = await createWasmZ3ExecutorFromApi(fallbackApi).solve('(check-sat)', 500);
    expect(fbRes.status).toBe('unsat');
    expect(fallbackDelCalled).toBe(false);
  });

  test('ProofStrength accepts bounded int_bits: 0 for unbounded SMT Int', () => {
    const dec = decodeProofStrength({ tag: 'bounded', steps: 3, atoms: 4, int_bits: 0 });
    expect(dec.ok).toBe(true);
  });

  test('validateRuntimeCanonValue rejects malformed timestamp/duration/interval and spoofed enum intValue', () => {
    const src = `canon 1.0
area val_check
enum Plain = a | b
enum Coded: Int = low = 10 | high = 20
`;
    const res = parseAndCheck({ 'specs/val_check.canon': src });
    const area = res.program.areas.get('val_check')!;
    const plainTy = area.types.get('Plain')!.semType;
    const codedTy = area.types.get('Coded')!.semType;

    expect(validateRuntimeCanonValue({ kind: 'timestamp', ticks: 'bad' }, { kind: 'timestamp' }, area, res.program).ok).toBe(false);
    expect(validateRuntimeCanonValue({ kind: 'timestamp', ticks: 100n }, { kind: 'timestamp' }, area, res.program).ok).toBe(true);
    expect(validateRuntimeCanonValue({ kind: 'duration', ticks: 12 }, { kind: 'duration' }, area, res.program).ok).toBe(false);
    expect(validateRuntimeCanonValue({ kind: 'duration', ticks: 12n }, { kind: 'duration' }, area, res.program).ok).toBe(true);
    expect(
      validateRuntimeCanonValue(
        { kind: 'interval', start: { kind: 'int', value: 'bad' }, end: { kind: 'int', value: 5n } },
        { kind: 'interval', elem: { kind: 'int' } },
        area,
        res.program,
      ).ok,
    ).toBe(false);
    expect(
      validateRuntimeCanonValue(
        { kind: 'interval', start: { kind: 'int', value: 1n }, end: { kind: 'int', value: 5n } },
        { kind: 'interval', elem: { kind: 'int' } },
        area,
        res.program,
      ).ok,
    ).toBe(true);

    expect(
      validateRuntimeCanonValue({ kind: 'enum', area: 'val_check', name: 'Plain', member: 'a', ordinal: 0, intValue: 999 }, plainTy, area, res.program).ok,
    ).toBe(false);
    expect(
      validateRuntimeCanonValue({ kind: 'enum', area: 'val_check', name: 'Plain', member: 'a', ordinal: 0 }, plainTy, area, res.program).ok,
    ).toBe(true);
    expect(
      validateRuntimeCanonValue({ kind: 'enum', area: 'val_check', name: 'Coded', member: 'low', ordinal: 0, intValue: 999 }, codedTy, area, res.program).ok,
    ).toBe(false);
    expect(
      validateRuntimeCanonValue({ kind: 'enum', area: 'val_check', name: 'Coded', member: 'low', ordinal: 0, intValue: 10 }, codedTy, area, res.program).ok,
    ).toBe(true);
  });

  test('BMC handles duplicate choose binder names, enforces let/create/block refinements, and uses sumBoolTerms for 1-element enum sets', () => {
    const src = `canon 1.0
area bmc_fix
enum One = only
enum Two = x | y
type Pos = Int(min: 1, max: 10)
entity Box {
  static val: Pos
}
state { total: Int = 0 }
effect add_pos(v: Pos)
  because "Adds a positive value."
{
  state.total := state.total + v
}
action dual_choose(s1: Set<One>, s2: Set<Two>, n: Pos)
  because "Exercises choose and refined bindings."
{
  let a = choose k1 in s1
  let b = choose k2 in s2
  let p: Pos = n
  let bx = create Box { val: p }
  effect add_pos(p)
}
law total_non_neg [reachable]
  because "Total stays non-negative."
{
  state.total >= 1 implies state.total >= 1
}
`;
    const res = parseAndCheck({ 'specs/bmc_fix.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('bmc_fix')!;
    const rawIrArea = getOrLowerArea(area, res.program);
    // Simulate duplicate choose binder names (`k` twice) AND a refined block binding whose RHS is an arithmetic expr
    // so we prove peIdx lookup avoids duplicate `(declare-const ...)` AND bmc-effects asserts block refinement bounds.
    const dupIrArea = {
      ...rawIrArea,
      actions: rawIrArea.actions.map(act => ({
        ...act,
        preEffects: act.preEffects.map(pe => (pe.kind === 'choose' ? { ...pe, binderName: 'k' } : pe)),
        effects: act.effects.map(eff =>
          eff.kind === 'block'
            ? {
                ...eff,
                bindings: eff.bindings.map(b => ({
                  ...b,
                  value: {
                    kind: 'binary' as const,
                    op: '+' as const,
                    left: b.value,
                    right: { kind: 'int' as const, raw: '1', value: 1n, type: { kind: 'int' as const }, span: b.value.span },
                    leftType: { kind: 'int' as const },
                    rightType: { kind: 'int' as const },
                    type: { kind: 'int' as const },
                    span: b.value.span,
                  },
                })),
              }
            : eff,
        ),
      })),
    };
    const law = dupIrArea.laws[0]!;
    const ob = extractAreaLawObligations(area, res.program)[0]!;
    const enc = encodeReachTraceStep(
      {
        capability: 'reach_trace',
        area,
        irArea: dupIrArea,
        program: res.program,
        law,
        obligation: ob,
        maxSteps: 1,
      },
      1,
    );
    expect(enc.ok).toBe(true);
    if (enc.ok) {
      const decls = enc.smtLib2.match(/\(declare-const ch__0__\d+__k__0 Int\)/g) ?? [];
      expect(decls.length).toBe(2);
      expect(new Set(decls).size).toBe(2);
      // Refinement constraints for Pos (min: 1, max: 10) emitted specifically for the effect block binding (+ arg__0__n__0 1)
      expect(enc.smtLib2).toContain('(>= (+ arg__0__n__0 1) 1)');
      expect(enc.smtLib2).toContain('(<= (+ arg__0__n__0 1) 10)');
    }

    // lower-ops sumBoolTerms: 0 bits -> '0', 1 bit -> '(ite b 1 0)' (no unary '(+ ...)')
    const smtCtx = createSmtLowerContext(area, res.program);
    const oneBitRes = lowerBuiltinToSmt(
      'size',
      [{ kind: 'local', name: 's', type: { kind: 'set', elem: area.types.get('One')!.semType }, span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } } }],
      { kind: 'int' },
      () => ({
        supported: true,
        value: {
          kind: 'finite_set',
          bits: [{ member: 'only', ordinal: 0, bit: 'b0', value: { kind: 'enum', area: 'bmc_fix', name: 'One', member: 'only', ordinal: 0 } }],
          elemType: area.types.get('One')!.semType,
          type: { kind: 'set', elem: area.types.get('One')!.semType },
        },
      }),
      smtCtx,
    );
    expect(oneBitRes.supported).toBe(true);
    if (oneBitRes.supported && oneBitRes.value.kind === 'int') {
      expect(oneBitRes.value.expr).toBe('(ite b0 1 0)');
    }
  });

  test('encodeView2SafetySmt guards conditional declassify by enclosing branch condition', () => {
    const src = `canon 1.0
area view_guard
record Doc { pub_id: Int, secret: Int }
pub view DocView of Doc for (is_admin: Bool)
  because "Declassifies secret only for admins."
{
  keep pub_id
  redact secret when is_admin
  compute disclosed: Int because "Admin audit." = if is_admin then declassify(self.secret) else 0
}
`;
    const res = parseAndCheck({ 'specs/view_guard.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('view_guard')!;
    const irArea = getOrLowerArea(area, res.program);
    const enc = encodeView2SafetySmt(irArea.views![0]!, area, res.program);
    expect(enc.supported).toBe(true);
    if (enc.supported) {
      // Must NOT assert unconditional (= w1_secret_... w2_secret_...); must guard by vp_is_admin!
      expect(enc.value.smtLib2).not.toMatch(/\(assert \(= w1_secret_\d+ w2_secret_\d+\)\)/);
      expect(enc.value.smtLib2).toMatch(/\(assert \(=> \(and vp_is_admin_\d+ vp_is_admin_\d+\) \(= w1_secret_\d+ w2_secret_\d+\)\)\)/);
    }
  });
});

describe('Slice F5 — Point 2: Core Workflow Checker, Eval, Interleave & Runner', () => {
  test('workflow checker rejects workflow-to-workflow step (E832), unimported cross-area step, and ghost entity field (E320)', () => {
    const files = {
      'specs/other.canon': `canon 1.0
area other
state { x: Int = 0 }
action bump()
  because "Bumps x."
{
  state.x := state.x + 1
}
`,
      'specs/wf_bad.canon': `canon 1.0
area wf_bad
entity SecretItem {
  static id: String
  ghost static pin: Int
}
state { n: Int = 0 }
action inc() -> Int
  because "Increments n."
{
  state.n := state.n + 1
  return state.n
}
workflow helper() -> Int
  because "Helper workflow."
{
  step v = inc()
  return v
}
pub workflow caller(item: SecretItem) -> Int
  because "Calls another workflow, unimported action, and reads ghost field."
{
  let leaked = item.pin
  step h = helper()
  step other::bump()
  return h + leaked
}
`,
    };
    const res = parseAndCheck(files);
    const codes = res.diagnostics.map(d => d.code);
    expect(codes).toContain('E832'); // workflow-to-workflow step
    expect(codes).toContain('E201'); // unimported other::bump
    expect(codes).toContain('E320'); // ghost entity field item.pin
  });

  test('workflow eval binds default result in ensures, wraps Result on error-typed steps, restores wf_if scope, and updates cross-area imported state', () => {
    const files = {
      'specs/dep_inv.canon': `canon 1.0
area dep_inv
state { stock: Int = 5 }
action reserve(qty: Int) -> Int ! String
  because "Reserves inventory or refuses."
{
  refuse when qty > state.stock => "out_of_stock"
  state.stock := state.stock - qty
  return next(state.stock)
}
`,
      'specs/ord_wf.canon': `canon 1.0
area ord_wf
  reads dep_inv
pub workflow try_reserve(qty: Int) -> Int
  ensures result >= -1
  because "Attempts reservation and handles refusal cleanly."
{
  let marker = 10
  if qty > 0 {
    let inner_only = 99
  }
  step r = dep_inv::reserve(qty)
  let out = match r {
    | ok(let rem) => rem + marker
    | err(_) => -1
  }
  return out
}
`,
    };
    const res = parseAndCheck(files);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('ord_wf')!;
    const irArea = getOrLowerArea(area, res.program);
    const wf = irArea.workflows![0]!;
    expect(wf.ensures[0]?.binder).toBe('result');

    const initRes = createRuntimeInitialState(area, res.program);
    expect('error' in initRes).toBe(false);
    if ('error' in initRes) return;

    // Verify wf_if pops its lexical scope cleanly (inner_only does NOT leak after if exits)
    const pausedAfterStep = executeWorkflow(wf, [{ kind: 'int', value: 2n }], initRes.state, area, res.program, () => ({ kind: 'unit' }), {
      pauseAfterStep: 0,
    });
    expect(pausedAfterStep.status).toBe('paused');
    if (pausedAfterStep.status === 'paused') {
      expect(pausedAfterStep.snapshot.env.has('inner_only')).toBe(false);
      expect(pausedAfterStep.snapshot.env.get('marker')).toEqual({ kind: 'int', value: 10n });
    }

    // Success path: reserves 2 from stock=5 -> rem=3, marker=10 -> returns 13; imported stock updated to 3
    const okOut = executeWorkflow(wf, [{ kind: 'int', value: 2n }], initRes.state, area, res.program, () => ({ kind: 'unit' }));
    expect(okOut.status).toBe('ok');
    if (okOut.status === 'ok') {
      expect(okOut.value).toEqual({ kind: 'int', value: 13n });
      expect(okOut.state.imported?.get('dep_inv')?.state.get('stock')).toEqual({ kind: 'int', value: 3n });
    }

    // Refused path: qty=99 > stock=5 -> bound as err("out_of_stock"), workflow handles it and returns -1!
    const refOut = executeWorkflow(wf, [{ kind: 'int', value: 99n }], initRes.state, area, res.program, () => ({ kind: 'unit' }));
    expect(refOut.status).toBe('ok');
    if (refOut.status === 'ok') {
      expect(refOut.value).toEqual({ kind: 'int', value: -1n });
    }
  });

  test('verifyWorkflowStaleWorker gives Worker B fresh receipts and reports Worker B ensures violations', () => {
    const src = `canon 1.0
area stale_b
port Api because "External API." {
  op ping(id: Int) -> Result<Int, String>
    because "Pings remote API."
}
state { runs: Int = 0 }
action tick() -> Int
  because "Counts runs."
{
  state.runs := state.runs + 1
  return next(state.runs)
}
workflow run_once(id: Int) -> Int
  ensures r => r <= 1
  because "Fails Worker B ensures when second run occurs."
{
  step p = Api.ping(id)
  step c = tick()
  let pv = match p {
    | ok(let v) => v
    | err(_) => 0
  }
  return c + pv - pv
}
`;
    const res = parseAndCheck({ 'specs/stale_b.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('stale_b')!;
    const irArea = getOrLowerArea(area, res.program);
    const wf = irArea.workflows![0]!;
    const initRes = createRuntimeInitialState(area, res.program);
    expect('error' in initRes).toBe(false);
    if ('error' in initRes) return;

    let portCalls = 0;
    const report = verifyWorkflowStaleWorker({
      workflow: wf,
      workerAArgs: [{ kind: 'int', value: 1n }],
      initialState: initRes.state,
      area,
      program: res.program,
      portHandler: ctx => {
        portCalls++;
        expect(ctx.priorReceipt).toBeUndefined(); // Worker B gets fresh receipts (never inherits pausedA.receipts)
        return { kind: 'result', ok: true, value: { kind: 'int', value: BigInt(portCalls) } };
      },
    });
    expect(report.ok).toBe(false);
    expect(report.findings.some(f => f.kind === 'stale_ensures_violation' && f.workerBOutcome === 'ensures_violation')).toBe(true);
  });

  test('workflow-runner passes state atoms to placeholder synthesis and warns W406 when default args fail requires', () => {
    const src = `canon 1.0
area wf_runner_check
atom UserId
workflow needs_pos(u: UserId, x: Int) -> Int
  requires x > 0
  because "Requires positive x."
{
  return x
}
`;
    const res = parseAndCheck({ 'specs/wf_runner_check.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('wf_runner_check')!;
    const summary = runAreaWorkflowVerification(area, res.program);
    expect(summary.diagnostics.some(d => d.code === 'W406' && d.severity === 'warning')).toBe(true);
  });
});

describe('Slice F5 — Point 6: Core Emitter, TS/JS Flavor Isolation & package.json', () => {
  test('emitWithRegistry computes wirePlans per target and rejects features on featureless emitters', () => {
    const src = `canon 1.0
area multi_emit
  binds schema Item for ts = "./ts-item.ts"::Item with { field_case: "preserve" }
  binds schema Item for js = "./js-item.js"::Item with { field_case: "camel" }
pub record Item { unit_price: Int }
`;
    const res = parseAndCheck({ 'specs/multi_emit.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const reg = new EmitterRegistry();
    reg.register(tsFamilyEmitter).register(jsFamilyEmitter);
    const outs = emitWithRegistry(res.program, reg, { targets: ['ts', 'js'] });
    const tsTypes = outs.find(o => o.targetId === 'ts')!.files.find(f => f.path.includes('multi_emit') && f.path.endsWith('.canon.ts'))!.content;
    const jsTypes = outs.find(o => o.targetId === 'js')!.files.find(f => f.path.includes('multi_emit') && f.path.endsWith('.canon.js'))!.content;
    expect(tsTypes).toContain('unit_price');
    expect(jsTypes).toContain('unitPrice');

    // Direct emitJsFromProgram vs compileTsFamily isolation
    const jsDirect = emitJsFromProgram(res.program, { features: ['app'] }).find(f => f.path.includes('multi_emit') && f.path.endsWith('.canon.js'))!.content;
    const tsDirect = compileTsFamily(res.program, { features: ['app'] }).find(f => f.path.includes('multi_emit') && f.path.endsWith('.canon.ts'))!.content;
    expect(jsDirect).toContain('unitPrice');
    expect(tsDirect).toContain('unit_price');

    // Featureless emitter rejects non-empty features in emitWithRegistry
    const featureless: CanonEmitter = {
      id: 'plain-doc',
      kind: 'emitter_docs',
      emitProgram: () => [{ path: 'out.txt', content: 'ok' }],
    };
    const reg2 = new EmitterRegistry().register(featureless);
    expect(() =>
      emitWithRegistry(res.program, reg2, {
        targets: ['plain-doc'],
        targetOptions: { 'plain-doc': { features: ['app'] } },
      }),
    ).toThrow(/does not support composable feature flags/);

    // CLI canon codegen --target json-schema --features app rejects with exit 2
    const dir = mkdtempSync(join(tmpdir(), 'canon-f5-feat-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs', 'a.canon'), `canon 1.0\narea a\npub record R { id: Int }\n`, 'utf8');
      const run = spawnSync('bun', [CLI_BIN, 'codegen', '--target', 'json-schema', '--features', 'app', 'specs/a.canon'], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain('does not support composable feature flags');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ts/js resolveOptions aligns routedToWorkspace with Python/Rust and package.json exports new targets', () => {
    const src = `canon 1.0\narea rtest\npub record R { id: Int }\n`;
    const res = parseAndCheck({ 'specs/rtest.canon': src });
    const cfgNoOut = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[codegen.ts]\nfeatures = ["app"]\n`);
    const resolvedNoOut = tsFamilyEmitter.resolveOptions!({
      config: cfgNoOut,
      program: res.program,
      defaultOutDir: 'tests/.canon-gen',
    });
    expect(resolvedNoOut.routedToWorkspace).toBe(false);

    const cfgWithOut = parseCanonConfig(`[project]\nspecs_dir = "specs"\n[codegen.ts]\nout_dir = "src/gen"\nfeatures = ["app"]\n`);
    const resolvedWithOut = tsFamilyEmitter.resolveOptions!({
      config: cfgWithOut,
      program: res.program,
      defaultOutDir: 'tests/.canon-gen',
    });
    expect(resolvedWithOut.routedToWorkspace).toBe(true);

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
      description: string;
      exports: Record<string, { types: string; default: string }>;
    };
    expect(pkg.description).toContain('JavaScript');
    expect(pkg.exports['./targets/js']).toEqual({ types: './dist/targets/js/index.d.ts', default: './dist/targets/js/index.js' });
    expect(pkg.exports['./targets/markdown']).toEqual({ types: './dist/targets/markdown/emitter.d.ts', default: './dist/targets/markdown/emitter.js' });
    expect(pkg.exports['./targets/json-schema']).toEqual({
      types: './dist/targets/json-schema/emitter.d.ts',
      default: './dist/targets/json-schema/emitter.js',
    });
  });

  test('lowerAreaViews rewrites bare redact field refs to self.<field> (zero unresolved nodes, shadowing preserved)', async () => {
    const src = `canon 1.0
area v_redact
pub record Item {
  item_id: String
  price: Int
}
pub view PublicItem of Item
  because "Test view redaction lowering."
{
  keep item_id
  redact price when true => price + 1 else match some(0) { | some(let price) => price | none => 0 }
}
`;
    const res = parseAndCheck({ 'specs/v_redact.canon': src });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const area = res.program.areas.get('v_redact')!;
    const { getOrLowerArea } = await import('../src/core/ir/lower.ts');
    const irArea = getOrLowerArea(area, res.program);
    const pubView = irArea.views?.find(v => v.name === 'PublicItem');
    expect(pubView).toBeDefined();
    const redactClause = pubView!.clauses.find(c => c.kind === 'redact');
    expect(redactClause?.kind).toBe('redact');
    if (redactClause?.kind === 'redact') {
      // `price + 1` -> `self.price + 1` (no `unresolved` node)
      expect(redactClause.thenExpr.kind).toBe('binary');
      if (redactClause.thenExpr.kind === 'binary') {
        expect(redactClause.thenExpr.left.kind).toBe('field');
        if (redactClause.thenExpr.left.kind === 'field') {
          expect(redactClause.thenExpr.left.target.kind).toBe('self');
          expect(redactClause.thenExpr.left.field).toBe('price');
        }
      }
      // `match 0 { | price => price }` preserves the shadowed pattern binding
      expect(redactClause.elseExpr.kind).toBe('match');
      if (redactClause.elseExpr.kind === 'match') {
        expect(redactClause.elseExpr.arms[0]!.expr.kind).toBe('local');
      }
    }
  });
});
