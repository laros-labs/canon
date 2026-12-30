import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEmitterProgramBundle, checkProgram, DEFAULT_CANON_CONFIG, parse, type CheckedFileInput, type IrExpr, type Span } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { emitPythonWorkflowModule, type IrWorkflow } from '../src/targets/python/codegen/workflow-emit.ts';
import { pythonFamilyEmitter } from '../src/targets/python/family.ts';
import { resolvePythonExecutable } from '../src/targets/python/py-exec.ts';

const PYTHON = resolvePythonExecutable(process.cwd());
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

function runPyModules(
  modules: Readonly<Record<string, string>>,
  script: string,
): { status: number; stdout: string; stderr: string; parsed?: unknown } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rc-t3-py-'));
  try {
    for (const [name, content] of Object.entries(modules)) {
      const abs = join(dir, name);
      writeFileSync(abs, content, 'utf8');
      const cmp = spawnSync(PYTHON, ['-m', 'py_compile', abs], { encoding: 'utf8' });
      if (cmp.status !== 0) {
        throw new Error(`py_compile failed for ${name}:\n${cmp.stderr}\n--- source ---\n${content}`);
      }
    }
    const driver = join(dir, '_driver.py');
    writeFileSync(driver, script, 'utf8');
    const res = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    let parsed: unknown;
    if (res.status === 0 && res.stdout.trim().length > 0) {
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, parsed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('RC-03: refused unbound Result action in Python workflows', () => {
  test('rolls back and stops before subsequent port calls on refused unbound action', () => {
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
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    expect(modules['pay_rc03_workflows_canon.py']).toBeDefined();

    const run = runPyModules(
      modules,
      `import asyncio, json
import pay_rc03_workflows_canon as wf

class _Store:
    def __init__(self): self.begins = self.commits = self.rollbacks = 0
    def begin_tx(self): self.begins += 1
    def commit_tx(self): self.commits += 1
    def rollback_tx(self): self.rollbacks += 1

class _Actions:
    def __init__(self, impl): self._impl = impl
    def reserve(self, amount): return self._impl(amount)

class _Notify:
    def __init__(self, state): self._state = state
    def send(self, k, amount):
        self._state["ports"] += 1
        return {"ok": True, "value": "sent"}

class _NS:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)

def mk(impl):
    st = {"ports": 0}
    store = _Store()
    deps = _NS(
        actions=_NS(pay_rc03=_Actions(impl)),
        ports=_NS(pay_rc03=_NS(Notify=_Notify(st))),
        store=store,
    )
    return deps, store, st

async def main():
    out = {}
    # 1. Refused unbound -> rollback, 0 port calls, refused status
    d, s, st = mk(lambda a: {"ok": False, "value": "limit_exceeded"})
    r = await wf.run_checkout_unbound(d, 100)
    out["refused"] = {"status": r.status, "error": r.error, "b": s.begins, "c": s.commits, "rb": s.rollbacks, "p": st["ports"]}

    # 2. Disabled -> nothing runs
    d, s, st = mk(lambda a: {"ok": True, "value": 1})
    r = await wf.run_checkout_unbound(d, 0)
    out["disabled"] = {"status": r.status, "b": s.begins, "p": st["ports"]}

    # 3. Success unbound -> commit, 1 port call
    d, s, st = mk(lambda a: {"ok": True, "value": a})
    r = await wf.run_checkout_unbound(d, 10)
    out["ok"] = {"status": r.status, "value": r.value, "b": s.begins, "c": s.commits, "rb": s.rollbacks, "p": st["ports"]}

    # 4. Exception -> rollback, 0 port calls
    def boom(_a): raise RuntimeError("boom")
    d, s, st = mk(boom)
    threw = False
    try:
        await wf.run_checkout_unbound(d, 10)
    except RuntimeError as e:
        threw = (str(e) == "boom")
    out["exc"] = {"threw": threw, "b": s.begins, "c": s.commits, "rb": s.rollbacks, "p": st["ports"]}

    # 5. Bound Result -> rollback, workflow handles err branch cleanly
    d, s, st = mk(lambda a: {"ok": False, "value": "limit_exceeded"})
    r = await wf.run_checkout_bound(d, 100)
    out["bound"] = {"status": r.status, "value": r.value, "rb": s.rollbacks, "p": st["ports"]}

    print(json.dumps(out))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      refused: { status: 'refused', error: 'limit_exceeded', b: 1, c: 0, rb: 1, p: 0 },
      disabled: { status: 'disabled', b: 0, p: 0 },
      ok: { status: 'ok', value: 10, b: 1, c: 1, rb: 0, p: 1 },
      exc: { threw: true, b: 1, c: 0, rb: 1, p: 0 },
      bound: { status: 'ok', value: false, rb: 1, p: 0 },
    });
  });
});

describe('RC-05: exact Decimal arithmetic in Python workflows', () => {
  test('handles string/Decimal inputs, carries, signed inputs, mixed scales, huge decimals, comparisons, negation, min/max/abs', () => {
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
    const ir = getOrLowerArea(checked.program.areas.get('dec_rc05')!, checked.program);
    const wfPy = emitPythonWorkflowModule('dec_rc05', ir.workflows!, {
      area: checked.program.areas.get('dec_rc05')!,
      program: checked.program,
    });
    expect(wfPy).toContain('_wf_dec_add');
    expect(wfPy).not.toContain('return (a + b)');

    const run = runPyModules(
      { 'dec_rc05_wf.py': wfPy },
      `import asyncio, json
from decimal import Decimal
import dec_rc05_wf as wf

async def main():
    out = {
        "add1": (await wf.run_calc({}, "1.50", "2.00")).value,
        "add2": (await wf.run_calc({}, "9.99", "0.01")).value,
        "add3": (await wf.run_calc({}, "-1.25", "2.500")).value,
        "add4": (await wf.run_calc({}, "99999999999999999999.99", "0.01")).value,
        "add_dec": (await wf.run_calc({}, Decimal("1.50"), Decimal("2.00"))).value,
        "cmp_eq": (await wf.run_sub_and_cmp({}, "1.5", "1.500")).value,
        "cmp_ne": (await wf.run_sub_and_cmp({}, "1.5", "1.501")).value,
        "mul": (await wf.run_carries_and_mul({}, "-2.5", "4.00")).value,
        "neg_zero": (await wf.run_calc({}, "-0.00", "0.00")).value,
        "min": wf._wf_dec_min("-3.25", "1.10"),
        "max": wf._wf_dec_max("-3.25", "1.10"),
        "abs": wf._wf_dec_abs("-3.25"),
    }
    print(json.dumps(out))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      add1: '3.50',
      add2: '10.00',
      add3: '1.250',
      add4: '100000000000000000000.00',
      add_dec: '3.50',
      cmp_eq: true,
      cmp_ne: false,
      mul: '10.000',
      neg_zero: '0.00',
      min: '-3.25',
      max: '1.10',
      abs: '3.25',
    });
  });
});

describe('RC-06: Python workflow rule deps, state_field reads, and emit-time errors', () => {
  test('resolves local colliding rule, cross-area rule, private state_reader rule, and initial/post-action state reads', () => {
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
  because "Verify collision-safe rule call, cross-area rule, private reader, and post-action state read."
{
  let a = calc_fee(calc_fee)
  let b = tax_rc06::add_tax(a)
  let c = with_state(b)
  step add_total(c)
  return state.total
}
`, 'orders_rc06.canon');

    const checked = checkOk([tax, orders]);
    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
    });
    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;
    const wfPy = modules['orders_rc06_workflows_canon.py']!;
    expect(wfPy).toBeDefined();
    expect(wfPy).toContain('_wf_rule_orders_rc06_calc_fee');
    expect(wfPy).toContain('_wf_rule_tax_rc06_add_tax');
    expect(wfPy).toContain('_wf_rule_orders_rc06_with_state');

    const run = runPyModules(
      modules,
      `import asyncio, json
import orders_rc06_workflows_canon as wf

class _NS:
    def __init__(self, **kw):
        for k, v in kw.items(): setattr(self, k, v)

class _Actions:
    def __init__(self, st): self._st = st
    def add_total(self, n): self._st["orders_rc06"]["total"] += n

async def main():
    live = {"orders_rc06": {"fee_bps": 5, "total": 100}}
    deps = _NS(state=live, actions=_NS(orders_rc06=_Actions(live)))
    ok = await wf.run_quote(deps, 10)
    live_neg = {"orders_rc06": {"fee_bps": -1, "total": 0}}
    deps_neg = _NS(state=live_neg, actions=_NS(orders_rc06=_Actions(live_neg)))
    dis = await wf.run_quote(deps_neg, 10)
    print(json.dumps({"ok": [ok.status, ok.value], "dis": dis.status}))

asyncio.run(main())`,
    );
    expect(run.status, run.stderr).toBe(0);
    // calc_fee(10) = 20, add_tax(20) = 23, with_state(23) = 28, total = 100 + 28 = 128
    expect(run.parsed).toEqual({ ok: ['ok', 128], dis: 'disabled' });
  });

  test('throws at emit time on genuinely unsupported IrExpr kind', () => {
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
    expect(() => emitPythonWorkflowModule('bad_rc06', [wf])).toThrow(/Unsupported workflow expression kind/);
  });
});
