import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { EmitterRegistry, emitWithRegistry } from '../src/core/emitter.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import {
  collectWorkflowDeps,
  executeWorkflow,
  verifyWorkflowCrashStop,
  verifyWorkflowStaleWorker,
  type IrWorkflow,
} from '../src/core/workflow/index.ts';
import { runAreaWorkflowVerification } from '../src/cli/workflow-runner.ts';
import { emitJsFromProgram } from '../src/targets/js/index.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';
import { emitTsWorkflowModule } from '../src/targets/ts/codegen/workflow-emit.ts';
import type { Span } from '../src/core/diagnostics.ts';

const Z: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

function parseOk(src: string, file: string): CheckedFileInput {
  const res = parse(src, file, { checkFileName: false });
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return { file, ast: res.ast! };
}

function checkOk(inputs: readonly CheckedFileInput[]) {
  const res = checkProgram([...inputs]);
  const errs = res.diagnostics.filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
  return res;
}

function runTsc(args: string[]): void {
  const tscBin = join(process.cwd(), 'node_modules/.bin/tsc');
  if (!existsSync(tscBin)) return;
  const res = spawnSync(tscBin, args, { encoding: 'utf8' });
  expect(res.status, `tsc failed:\n${res.stdout}\n${res.stderr}`).toBe(0);
}

describe('RC-03: refused unbound Result action in TS/JS workflows', () => {
  test('TS and JS workflows roll back and stop before subsequent port calls on refused unbound action', async () => {
    const spec = parseOk(`canon 1.0
area pay_rc03
state { done: Bool = false }

action reserve(amount: Int) -> Int ! String
  because "Reserve funds or refuse."
{
  refuse when amount > 50 => "limit_exceeded"
  state.done := true
  return amount
}

port Notify because "External notification port." {
  @idempotent
  op send(idempotency_key: Int, amount: Int) -> Result<String, String>
    because "Send confirmation."
}

pub workflow checkout_unbound(amount: Int) -> Int
  requires amount > 0
  because "Reserve unbound then notify."
{
  step reserve(amount)
  step r = Notify.send(amount, amount)
  return amount
}

pub workflow checkout_bound(amount: Int) -> Bool
  requires amount > 0
  because "Reserve bound and inspect Result."
{
  step res = reserve(amount)
  if is_ok(res) {
    step n = Notify.send(amount, amount)
    return true
  } else {
    return false
  }
}
`, 'pay_rc03.canon');
    const checked = checkOk([spec]);
    const ir = getOrLowerArea(checked.program.areas.get('pay_rc03')!, checked.program);
    const tsCode = emitTsWorkflowModule('pay_rc03', ir.workflows!, {
      area: checked.program.areas.get('pay_rc03')!,
      program: checked.program,
    });
    const jsBundle = emitJsFromProgram(checked.program, { codegen: { features: ['app'] } });
    const jsWfFile = jsBundle.find(f => f.path === 'pay_rc03.workflows.canon.js');
    expect(jsWfFile).toBeDefined();

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc03-'));
    try {
      const tsPath = join(dir, 'pay_rc03.workflows.ts');
      writeFileSync(tsPath, tsCode, 'utf8');
      runTsc(['--strict', '--noEmit', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', tsPath]);

      const jsPath = join(dir, 'pay_rc03.workflows.canon.js');
      writeFileSync(jsPath, jsWfFile!.content, 'utf8');
      const typesJs = jsBundle.find(f => f.path === 'pay_rc03.types.canon.js');
      const rtJs = jsBundle.find(f => f.path === '_runtime.canon.js');
      if (typesJs) writeFileSync(join(dir, typesJs.path), typesJs.content, 'utf8');
      if (rtJs) writeFileSync(join(dir, rtJs.path), rtJs.content, 'utf8');
      const rulesJs = jsBundle.find(f => f.path === 'pay_rc03.rules.canon.js');
      if (rulesJs) writeFileSync(join(dir, rulesJs.path), rulesJs.content, 'utf8');

      for (const targetFile of [tsPath, jsPath]) {
        const mod = await import(`${pathToFileURL(targetFile).href}?t=${Date.now()}_${Math.random()}`);
        let portCalls = 0;
        let begins = 0;
        let commits = 0;
        let rollbacks = 0;
        const makeDeps = (actionImpl: (a: number) => unknown) => ({
          actions: { pay_rc03: { reserve: actionImpl } },
          ports: {
            pay_rc03: {
              Notify: {
                send: () => {
                  portCalls++;
                  return { ok: true, value: 'sent' };
                },
              },
            },
          },
          store: {
            beginTx: () => { begins++; },
            commitTx: () => { commits++; },
            rollbackTx: () => { rollbacks++; },
          },
        });

        // 1. Refused unbound action -> rollback, portCalls === 0, status === 'refused'
        const refRes = await mod.runCheckoutUnbound(makeDeps(() => ({ ok: false, value: 'limit_exceeded' })), { amount: 100 });
        expect(refRes).toEqual({ status: 'refused', error: 'limit_exceeded' });
        expect(begins).toBe(1);
        expect(commits).toBe(0);
        expect(rollbacks).toBe(1);
        expect(portCalls).toBe(0);

        // 2. Disabled workflow -> action/port never run
        begins = commits = rollbacks = portCalls = 0;
        const disRes = await mod.runCheckoutUnbound(makeDeps(() => ({ ok: true, value: 1 })), { amount: 0 });
        expect(disRes).toEqual({ status: 'disabled' });
        expect(begins).toBe(0);
        expect(portCalls).toBe(0);

        // 3. Success unbound action -> commit, portCalls === 1
        begins = commits = rollbacks = portCalls = 0;
        const okRes = await mod.runCheckoutUnbound(makeDeps((a: number) => ({ ok: true, value: a })), { amount: 10 });
        expect(okRes).toEqual({ status: 'ok', value: 10 });
        expect(begins).toBe(1);
        expect(commits).toBe(1);
        expect(rollbacks).toBe(0);
        expect(portCalls).toBe(1);

        // 4. Exception rollback -> portCalls === 0
        begins = commits = rollbacks = portCalls = 0;
        await expect(
          mod.runCheckoutUnbound(makeDeps(() => { throw new Error('boom'); }), { amount: 10 }),
        ).rejects.toThrow('boom');
        expect(begins).toBe(1);
        expect(commits).toBe(0);
        expect(rollbacks).toBe(1);
        expect(portCalls).toBe(0);

        // 5. Bound Result action -> rollback, workflow handles err branch cleanly
        begins = commits = rollbacks = portCalls = 0;
        const boundRes = await mod.runCheckoutBound(makeDeps(() => ({ ok: false, value: 'limit_exceeded' })), { amount: 100 });
        expect(boundRes).toEqual({ status: 'ok', value: false });
        expect(rollbacks).toBe(1);
        expect(portCalls).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RC-04: PortOpDecl requires/ensures enforcement in Core workflow & runner', () => {
  test('enforces declared requires before invocation and ensures after response (incl. overrides, crash-stop, stale-worker, cross-area)', () => {
    const billing = parseOk(`canon 1.0
area billing_rc04

pub port PayPort because "Cross-area payment port." {
  @idempotent
  op charge(idempotency_key: Int, amount: Int) -> Result<Int, String>
    requires amount > 0
    ensures r => match r {
      | ok(let v) => v == amount
      | err(_) => true
    }
    because "Charge exact positive amount."
}
`, 'billing_rc04.canon');

    const orders = parseOk(`canon 1.0
area orders_rc04
  reads billing_rc04

state { charged: Int = 0 }

action record_charge(a: Int) because "Record charge." {
  state.charged := a
}

pub workflow pay(amount: Int) -> Int
  because "Charge via billing port."
{
  step r = billing_rc04::PayPort.charge(1, amount)
  let amt = match r {
    | ok(let v) => v
    | err(_) => 0
  }
  step record_charge(amt)
  return amt
}
`, 'orders_rc04.canon');

    const checked = checkOk([billing, orders]);
    const ordersArea = checked.program.areas.get('orders_rc04')!;
    const init = createRuntimeInitialState(ordersArea, checked.program);
    if ('error' in init) throw new Error(init.error.message);
    const wf = getOrLowerArea(ordersArea, checked.program).workflows![0]!;

    // 1. Negative input violates requires -> port NEVER called, status error
    let calls = 0;
    const negRes = executeWorkflow(wf, [{ kind: 'int', value: -5n }], init.state, ordersArea, checked.program, () => {
      calls++;
      return { kind: 'result', ok: true, value: { kind: 'int', value: -5n } };
    });
    expect(negRes.status).toBe('error');
    expect(calls).toBe(0);
    if (negRes.status === 'error') expect(negRes.message).toContain('requires');

    // 2. Positive input with valid response succeeds & receipt reused on replay
    calls = 0;
    const okHandler = () => { calls++; return { kind: 'result' as const, ok: true, value: { kind: 'int' as const, value: 42n } }; };
    const okRes = executeWorkflow(wf, [{ kind: 'int', value: 42n }], init.state, ordersArea, checked.program, okHandler);
    expect(okRes.status).toBe('ok');
    expect(calls).toBe(1);
    const replayRes = executeWorkflow(wf, [{ kind: 'int', value: 42n }], init.state, ordersArea, checked.program, okHandler, {
      receipts: okRes.receipts,
      // Tag-only override MUST NOT bypass declared requires/ensures
      portContracts: new Map([['billing_rc04::PayPort.charge', { tags: ['idempotent'] }]]),
    });
    expect(replayRes.status).toBe('ok');
    expect(calls).toBe(1);

    // 3. Tag-only override with negative input still fails declared requires
    calls = 0;
    const overrideNeg = executeWorkflow(wf, [{ kind: 'int', value: -1n }], init.state, ordersArea, checked.program, okHandler, {
      portContracts: new Map([['billing_rc04::PayPort.charge', { tags: ['idempotent'] }]]),
    });
    expect(overrideNeg.status).toBe('error');
    expect(calls).toBe(0);

    // 4. Invalid response violates ensures -> error across direct, crash-stop, stale-worker, and runner
    const badFake = () => ({ kind: 'result' as const, ok: true, value: { kind: 'int' as const, value: 999n } });
    const badEns = executeWorkflow(wf, [{ kind: 'int', value: 42n }], init.state, ordersArea, checked.program, badFake);
    expect(badEns.status).toBe('error');
    if (badEns.status === 'error') expect(badEns.message).toContain('ensures');

    const crash = verifyWorkflowCrashStop({
      workflow: wf,
      args: [{ kind: 'int', value: 42n }],
      initialState: init.state,
      area: ordersArea,
      program: checked.program,
      portHandler: badFake,
    });
    // Baseline fails on ensures, no false green!
    const runnerBad = runAreaWorkflowVerification(ordersArea, checked.program, {
      sampleArgs: new Map([['pay', [{ kind: 'int', value: 42n }]]]),
      portHandler: badFake,
    });
    expect(runnerBad.diagnostics.some(d => d.code === 'E506' && d.message.includes('ensures'))).toBe(true);
    expect(crash.ok).toBe(true); // baseline stopped before recording port step

    const runnerNeg = runAreaWorkflowVerification(ordersArea, checked.program, {
      sampleArgs: new Map([['pay', [{ kind: 'int', value: -3n }]]]),
      portHandler: okHandler,
    });
    expect(runnerNeg.diagnostics.some(d => d.code === 'E506' && d.message.includes('requires'))).toBe(true);

    const stale = verifyWorkflowStaleWorker({
      workflow: wf,
      workerAArgs: [{ kind: 'int', value: 42n }],
      workerBArgs: [{ kind: 'int', value: -1n }],
      initialState: init.state,
      area: ordersArea,
      program: checked.program,
      portHandler: okHandler,
    });
    expect(stale.ok).toBe(false);
    expect(stale.findings.some(f => f.kind === 'stale_execution_error' && f.message.includes('requires'))).toBe(true);
  });
});

describe('RC-05: exact scaled-BigInt Decimal arithmetic in TS/JS workflows', () => {
  test('handles addition, subtraction, multiplication, negation, carries, mixed scales, and large decimals without float conversion', async () => {
    const spec = parseOk(`canon 1.0
area dec_rc05

pub workflow calc(a: Decimal(24, 4), b: Decimal(24, 4)) -> Decimal(25, 4)
  because "Exact decimal math."
{
  return a + b
}

pub workflow sub_and_cmp(a: Decimal(24, 4), b: Decimal(24, 4)) -> Bool
  because "Compare and subtract exact decimals."
{
  let d = a - b
  return d == 0.0 and -a == -a
}

pub workflow carries_and_mul(a: Decimal(12, 4), b: Decimal(12, 4)) -> Decimal(24, 8)
  because "Test multiplication and unary negation."
{
  let p = a * b
  if p < 0.0 {
    return -p
  } else {
    return p
  }
}
`, 'dec_rc05.canon');
    const checked = checkOk([spec]);
    const jsFiles = emitJsFromProgram(checked.program, { codegen: { features: ['app'] } });
    const jsWf = jsFiles.find(f => f.path === 'dec_rc05.workflows.canon.js')!;
    expect(jsWf).toBeDefined();
    expect(jsWf.content).toContain('_decAdd');
    expect(jsWf.content).not.toContain('return (a + b)');

    const dir = mkdtempSync(join(tmpdir(), 'canon-rc05-'));
    try {
      const jsPath = join(dir, 'dec_rc05.workflows.canon.js');
      writeFileSync(jsPath, jsWf.content, 'utf8');
      const mod = await import(`${pathToFileURL(jsPath).href}?t=${Date.now()}`);

      expect(await mod.runCalc({}, { a: '1.50', b: '2.00' })).toEqual({ status: 'ok', value: '3.50' });
      expect(await mod.runCalc({}, { a: '9.99', b: '0.01' })).toEqual({ status: 'ok', value: '10.00' });
      expect(await mod.runCalc({}, { a: '-1.25', b: '2.500' })).toEqual({ status: 'ok', value: '1.250' });
      expect(await mod.runCalc({}, { a: '99999999999999999999.99', b: '0.01' })).toEqual({
        status: 'ok',
        value: '100000000000000000000.00',
      });
      expect(await mod.runSubAndCmp({}, { a: '1.5', b: '1.500' })).toEqual({ status: 'ok', value: true });
      expect(await mod.runSubAndCmp({}, { a: '1.5', b: '1.501' })).toEqual({ status: 'ok', value: false });
      expect(await mod.runCarriesAndMul({}, { a: '-2.5', b: '4.00' })).toEqual({ status: 'ok', value: '10.000' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RC-06: workflow rule deps, private/reader rules, state_field reads, and emit-time errors', () => {
  test('collectWorkflowDeps captures rules, state_fields, actions, queries, and ports', () => {
    const spec = parseOk(`canon 1.0
area deps_rc06
state { fee_bps: Int = 50, total: Int = 0 }
pub rule calc_fee(x: Int) -> Int because "Compute fee." = x + 1
rule helper(x: Int) -> Int because "Read state." = x + state.fee_bps
action add_total(n: Int) because "Add total." { state.total := state.total + n }
pub workflow run(amount: Int) -> Int
  requires state.fee_bps > 0
  because "Use rules and state."
{
  let f = calc_fee(amount)
  let h = helper(f)
  step add_total(h)
  return state.total
}
`, 'deps_rc06.canon');
    const checked = checkOk([spec]);
    const wf = getOrLowerArea(checked.program.areas.get('deps_rc06')!, checked.program).workflows![0]!;
    const deps = collectWorkflowDeps(wf, 'deps_rc06');
    expect([...deps.rules.keys()].sort()).toEqual(['deps_rc06::calc_fee', 'deps_rc06::helper']);
    expect([...deps.stateFields.keys()].sort()).toEqual(['deps_rc06::fee_bps', 'deps_rc06::total']);
    expect([...deps.actions.keys()]).toEqual(['deps_rc06::add_total']);
  });

  test('TS and JS workflows import pub rules, inline private/state_reader rules, read initial & post-action state, and avoid name collisions', async () => {
    const tax = parseOk(`canon 1.0
area tax_rc06
pub rule add_tax(n: Int) -> Int because "Add flat tax." = n + 3
`, 'tax_rc06.canon');

    const orders = parseOk(`canon 1.0
area orders_rc06
  reads tax_rc06
state { fee_bps: Int = 5, total: Int = 0 }

pub rule calc_fee(amount: Int) -> Int because "Public fee rule." = amount * 2
rule with_state(x: Int) -> Int because "Private state reader." = x + state.fee_bps

action add_total(n: Int) because "Commit new total." {
  state.total := state.total + n
}

pub workflow quote(calc_fee: Int) -> Int
  requires state.fee_bps >= 0
  because "Verify collision-safe rule import, cross-area rule, private reader, and post-action state read."
{
  let a = calc_fee(calc_fee)
  let b = tax_rc06::add_tax(a)
  let c = with_state(b)
  step add_total(c)
  return state.total
}
`, 'orders_rc06.canon');

    const checked = checkOk([tax, orders]);
    const tsOut = emitWithRegistry(checked.program, new EmitterRegistry().register(tsFamilyEmitter), {
      targets: ['ts'],
      targetOptions: { ts: { features: ['app'], codegen: { features: ['app'], exports: 'pub_only' } } },
    });
    const tsWf = tsOut[0]!.files.find(f => f.path === 'orders_rc06.workflows.canon.ts')!;
    expect(tsWf).toBeDefined();
    expect(tsWf.content).toContain('orders_rc06.rules.canon.ts');
    expect(tsWf.content).toContain('tax_rc06.rules.canon.ts');

    const jsFiles = emitJsFromProgram(checked.program, { codegen: { features: ['app'], exports: 'pub_only' } });
    const dir = mkdtempSync(join(tmpdir(), 'canon-rc06-'));
    try {
      for (const f of jsFiles) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const wfJsPath = join(dir, 'orders_rc06.workflows.canon.js');
      const mod = await import(`${pathToFileURL(wfJsPath).href}?t=${Date.now()}`);

      const liveState = { orders_rc06: { fee_bps: 5, total: 100 } };
      const res = await mod.runQuote(
        {
          state: liveState,
          actions: {
            orders_rc06: {
              addTotal: (n: number) => {
                liveState.orders_rc06.total += n;
              },
            },
          },
        },
        { calc_fee: 10 },
      );
      // calc_fee(10) = 20, add_tax(20) = 23, with_state(23) = 28, total = 100 + 28 = 128
      expect(res).toEqual({ status: 'ok', value: 128 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects genuinely unsupported IrExpr kind at emit time instead of emitting runtime throw', () => {
    const wf: IrWorkflow = {
      name: 'bad_expr',
      isPub: true,
      params: [],
      returnType: { kind: 'bool' },
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        {
          kind: 'wf_return',
          value: { kind: 'unchanged_all', type: { kind: 'bool' }, span: Z } as IrExpr,
          span: Z,
        },
      ],
      span: Z,
    };
    expect(() => emitTsWorkflowModule('bad_rc06', [wf])).toThrow(/Unsupported workflow expression kind/);
  });
});
