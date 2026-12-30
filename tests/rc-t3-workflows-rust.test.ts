import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Span } from '../src/core/diagnostics.ts';
import { buildEmitterProgramBundle } from '../src/core/emitter-sdk.ts';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import { emitRustWorkflowModule, type IrWorkflow } from '../src/targets/rust/codegen/workflow-emit.ts';
import { rustFamilyEmitter } from '../src/targets/rust/family.ts';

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

function compileAndRunRust(files: Record<string, string>, mainRs: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rc-t3-rs-'));
  try {
    for (const [p, content] of Object.entries(files)) {
      writeFileSync(join(dir, p), content, 'utf8');
    }
    writeFileSync(join(dir, 'main.rs'), mainRs, 'utf8');
    const bin = join(dir, 'bin');
    execFileSync('rustc', ['--edition', '2024', '-D', 'warnings', join(dir, 'main.rs'), '-o', bin], {
      env: { ...process.env, TMPDIR: '/tmp' },
      stdio: 'pipe',
    });
    return execFileSync(bin, [], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/tmp' } }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('RC-03 / RC-05 / RC-06: Rust workflow parity', () => {
  test('RC-03: unbound refused Result action rolls back and stops before subsequent port call', () => {
    const spec = parseOk(`canon 1.0
area pay_rc03
state { done: Bool = false }

action reserve(amount: Int) -> Int ! String
  because "Reserve funds or refuse when over limit."
{
  refuse when amount > 50 => "limit_exceeded"
  state.done := true
  return amount
}

port Notify because "External notification port." {
  @idempotent
  op send(idempotency_key: Int, amount: Int) -> Result<String, String>
    because "Send confirmation notification."
}

pub workflow checkout_unbound(amount: Int) -> Int
  requires amount > 0
  because "Reserve unbound then notify external port."
{
  step reserve(amount)
  step r = Notify.send(amount, amount)
  return amount
}

pub workflow checkout_bound(amount: Int) -> Bool
  requires amount > 0
  because "Reserve bound and inspect Result outcome."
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
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'rust');
    const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;

    const out = compileAndRunRust(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "pay_rc03.rs"]
mod pay_rc03;
#[path = "pay_rc03.workflows.rs"]
mod pay_rc03_wf;

struct Mock {
    refuse: bool,
    port_calls: usize,
    begins: usize,
    commits: usize,
    rollbacks: usize,
}
impl pay_rc03_wf::CheckoutUnboundDeps for Mock {
    fn action_pay_rc03_reserve(&mut self, amt: i64) -> Result<i64, String> {
        if self.refuse { Err("limit_exceeded".to_string()) } else { Ok(amt) }
    }
    fn port_pay_rc03_notify_send(&mut self, _k: i64, _a: i64) -> Result<String, String> {
        self.port_calls += 1;
        Ok("sent".to_string())
    }
    fn begin_tx(&mut self) { self.begins += 1; }
    fn commit_tx(&mut self) { self.commits += 1; }
    fn rollback_tx(&mut self) { self.rollbacks += 1; }
}
impl pay_rc03_wf::CheckoutBoundDeps for Mock {
    fn action_pay_rc03_reserve(&mut self, amt: i64) -> Result<i64, String> {
        if self.refuse { Err("limit_exceeded".to_string()) } else { Ok(amt) }
    }
    fn port_pay_rc03_notify_send(&mut self, _k: i64, _a: i64) -> Result<String, String> {
        self.port_calls += 1;
        Ok("sent".to_string())
    }
    fn begin_tx(&mut self) { self.begins += 1; }
    fn commit_tx(&mut self) { self.commits += 1; }
    fn rollback_tx(&mut self) { self.rollbacks += 1; }
}

fn main() {
    let mut m = Mock { refuse: true, port_calls: 0, begins: 0, commits: 0, rollbacks: 0 };
    assert_eq!(
        pay_rc03_wf::run_checkout_unbound(&mut m, 100),
        pay_rc03_wf::WorkflowOutcome::Refused("limit_exceeded".to_string())
    );
    assert_eq!((m.begins, m.commits, m.rollbacks, m.port_calls), (1, 0, 1, 0));

    let mut m2 = Mock { refuse: false, port_calls: 0, begins: 0, commits: 0, rollbacks: 0 };
    assert_eq!(
        pay_rc03_wf::run_checkout_unbound(&mut m2, 10),
        pay_rc03_wf::WorkflowOutcome::Ok(10)
    );
    assert_eq!((m2.begins, m2.commits, m2.rollbacks, m2.port_calls), (1, 1, 0, 1));

    let mut m3 = Mock { refuse: false, port_calls: 0, begins: 0, commits: 0, rollbacks: 0 };
    assert_eq!(
        pay_rc03_wf::run_checkout_unbound(&mut m3, 0),
        pay_rc03_wf::WorkflowOutcome::Disabled
    );
    assert_eq!((m3.begins, m3.port_calls), (0, 0));

    let mut m4 = Mock { refuse: true, port_calls: 0, begins: 0, commits: 0, rollbacks: 0 };
    assert_eq!(
        pay_rc03_wf::run_checkout_bound(&mut m4, 100),
        pay_rc03_wf::WorkflowOutcome::Ok(false)
    );
    assert_eq!((m4.rollbacks, m4.port_calls), (1, 0));
    println!("RC03_RS_OK");
}
`,
    );
    expect(out).toBe('RC03_RS_OK');
  });

  test('RC-05: exact CanonDecimal arithmetic with signed inputs, different scales, carries, unary minus, and comparisons', () => {
    const spec = parseOk(`canon 1.0
area dec_rc05

pub workflow sum_exact(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(12, 2)
  ensures res => res >= 0.00
  because "Exact scaled decimal addition, subtraction, negation, and abs_decimal."
{
  let total = a + b
  let diff = total - (-0.01)
  return if total >= 0.00 then diff else abs_decimal(diff)
}
`, 'dec_rc05.canon');
    const checked = checkOk([spec]);
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'rust');
    const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;

    const out = compileAndRunRust(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "dec_rc05.rs"]
mod dec_rc05;
#[path = "dec_rc05.workflows.rs"]
mod dec_rc05_wf;

use _runtime::CanonDecimal;

struct Mock;
impl dec_rc05_wf::SumExactDeps for Mock {}

fn main() {
    let mut m = Mock;
    let r = dec_rc05_wf::run_sum_exact(
        &mut m,
        CanonDecimal { mantissa: 150, scale: 2 },
        CanonDecimal { mantissa: 200, scale: 2 },
    );
    assert_eq!(r, dec_rc05_wf::WorkflowOutcome::Ok(CanonDecimal { mantissa: 351, scale: 2 }));

    // Carry across cents boundary: 0.99 + 0.02 + 0.01 == 1.02
    let r_carry = dec_rc05_wf::run_sum_exact(
        &mut m,
        CanonDecimal { mantissa: 99, scale: 2 },
        CanonDecimal { mantissa: 2, scale: 2 },
    );
    assert_eq!(r_carry, dec_rc05_wf::WorkflowOutcome::Ok(CanonDecimal { mantissa: 102, scale: 2 }));

    // Signed negative sum exercises abs_decimal(total - (-0.01)) = abs(-1.50 + 0.01) = 1.49
    let r_neg = dec_rc05_wf::run_sum_exact(
        &mut m,
        CanonDecimal { mantissa: -250, scale: 2 },
        CanonDecimal { mantissa: 100, scale: 2 },
    );
    assert_eq!(r_neg, dec_rc05_wf::WorkflowOutcome::Ok(CanonDecimal { mantissa: 149, scale: 2 }));

    // Cross-scale comparison: 1.5 == 1.50
    assert_eq!(CanonDecimal { mantissa: 15, scale: 1 }, CanonDecimal { mantissa: 150, scale: 2 });
    println!("RC05_RS_OK");
}
`,
    );
    expect(out).toBe('RC05_RS_OK');
  });

  test('RC-06a: local/cross-area rules, state_reader rules, and initial + post-action state_field reads', () => {
    const fees = parseOk(`canon 1.0
area fees_rc06

pub rule calc_fee(x: Int) -> Int
  because "Flat 10% fee rounded down."
  = x div 10
`, 'fees_rc06.canon');

    const orders = parseOk(`canon 1.0
area orders_rc06
  reads fees_rc06

state {
  balance: Int = 100
  bonus: Int = 5
}

rule effective_balance() -> Int
  because "Sum current balance and bonus state fields."
  = state.balance + state.bonus

rule apply_bonus(x: Int) -> Int
  because "Add cross-area fee and current effective balance."
  = x + fees_rc06::calc_fee(x) + effective_balance()

action deduct(amt: Int) -> Unit
  because "Deduct amount from balance."
{
  requires state.balance >= amt
  state.balance := state.balance - amt
}

pub workflow settle_with_state(amt: Int) -> Int
  requires state.balance >= amt
  because "Read state via state_reader rule before and after action."
{
  let before = apply_bonus(amt)
  step deduct(amt)
  let after = state.balance
  return before + after
}
`, 'orders_rc06.canon');

    const checked = checkOk([fees, orders]);
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'rust');
    const emitted = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const files: Record<string, string> = {};
    for (const f of emitted) files[f.path.replace('.canon.rs', '.rs')] = f.content;

    const out = compileAndRunRust(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "fees_rc06.rs"]
mod fees_rc06;
#[path = "orders_rc06.rs"]
mod orders_rc06;
#[path = "orders_rc06.workflows.rs"]
mod orders_rc06_wf;

struct Mock { balance: i64, bonus: i64 }
impl orders_rc06_wf::SettleWithStateDeps for Mock {
    fn action_orders_rc06_deduct(&mut self, amt: i64) { self.balance -= amt; }
    fn state(&self) -> orders_rc06_wf::SettleWithStateStateSnapshot {
        orders_rc06_wf::SettleWithStateStateSnapshot {
            orders_rc06: orders_rc06_wf::OrdersRc06State {
                balance: self.balance,
                bonus: self.bonus,
            },
        }
    }
}

fn main() {
    let mut m = Mock { balance: 100, bonus: 5 };
    // before = 20 + (20 div 10) + (100 + 5) = 20 + 2 + 105 = 127
    // after deduct(20): balance = 80
    // return 127 + 80 = 207
    assert_eq!(
        orders_rc06_wf::run_settle_with_state(&mut m, 20),
        orders_rc06_wf::WorkflowOutcome::Ok(207)
    );
    assert_eq!(m.balance, 80);

    // Requires fails when state.balance (80) < amt (90)
    assert_eq!(
        orders_rc06_wf::run_settle_with_state(&mut m, 90),
        orders_rc06_wf::WorkflowOutcome::Disabled
    );
    println!("RC06A_RS_OK");
}
`,
    );
    expect(out).toBe('RC06A_RS_OK');
  });

  test('RC-06b: throws explicitly at emit time on unsupported IrExpr kind instead of emitting panic', () => {
    const holeExpr: IrExpr = { kind: 'hole', question: 'unsupported', type: { kind: 'int' }, span: Z };
    const wf: IrWorkflow = {
      name: 'bad_expr_wf',
      isPub: true,
      params: [],
      returnType: { kind: 'int' },
      requires: [],
      refuses: [],
      ensures: [],
      body: [{ kind: 'wf_return', value: holeExpr, span: Z }],
      span: Z,
    };
    expect(() => emitRustWorkflowModule('bad_rc06', [wf])).toThrow(/Unsupported workflow expression kind "hole"/);

    // Sanity check standalone decimal module (no super::_runtime) also compiles clean
    const decSpec = parseOk(`canon 1.0
area dec_sa_rc05
pub workflow add_dec(a: Decimal(10, 2), b: Decimal(10, 2)) -> Decimal(11, 2)
  because "Standalone decimal workflow."
{
  return a + b
}
`, 'dec_sa_rc05.canon');
    const decChecked = checkOk([decSpec]);
    const decIr = getOrLowerArea(decChecked.program.areas.get('dec_sa_rc05')!, decChecked.program);
    const saCode = emitRustWorkflowModule('dec_sa_rc05', decIr.workflows!, {
      area: decChecked.program.areas.get('dec_sa_rc05')!,
      program: decChecked.program,
    });
    const saOut = compileAndRunRust(
      { 'wf.rs': saCode },
      `
#[path = "wf.rs"]
mod wf;
struct Mock;
impl wf::AddDecDeps for Mock {}
fn main() {
    let mut m = Mock;
    let res = wf::run_add_dec(
        &mut m,
        wf::CanonDecimal { mantissa: 150, scale: 2 },
        wf::CanonDecimal { mantissa: 200, scale: 2 },
    );
    assert_eq!(res, wf::WorkflowOutcome::Ok(wf::CanonDecimal { mantissa: 350, scale: 2 }));
    // Verify canonical HalfEven rounding in mul_dec (0.5 * 0.5 = 0.25 -> 0.2 under HalfEven, NOT 0.25/trunc)
    let rounded = wf::CanonDecimal { mantissa: 5, scale: 1 }
        .mul_dec(wf::CanonDecimal { mantissa: 5, scale: 1 }, 4, 1, wf::CanonRoundingMode::HalfEven)
        .expect("mul_dec ok");
    assert_eq!(rounded, wf::CanonDecimal { mantissa: 2, scale: 1 });
    let rounded_up = wf::CanonDecimal { mantissa: 5, scale: 1 }
        .mul_dec(wf::CanonDecimal { mantissa: 5, scale: 1 }, 4, 1, wf::CanonRoundingMode::HalfUp)
        .expect("mul_dec up ok");
    assert_eq!(rounded_up, wf::CanonDecimal { mantissa: 3, scale: 1 });
    println!("SA_DEC_OK");
}
`,
    );
    expect(saOut).toBe('SA_DEC_OK');
  });

  test('Wave 2 P0 regressions: in_subset pattern, skip when + guarded condition on inlined rules, and Display/Error on WorkflowOutcome', () => {
    const spec = parseOk(`canon 1.0
area wave2_regs

enum JobState =
  | js_queued
  | js_running
  | js_done
  subset ActiveJob = js_queued | js_running

rule classify_active(s: JobState, priority: Int) -> Int by priority
  because "Private helper exercising in_subset, skip when, and guarded when conditions."
{
  skip when priority < 0 because "Negative priority is invalid."
  when s in ActiveJob and priority >= 10 => 2
  when s in ActiveJob => 1
  otherwise => 0
}

pub workflow check_job(s: JobState, priority: Int) -> Int
  because "Call inlined rule exercising in_subset, skip when, and guarded when."
{
  return classify_active(s, priority)
}
`, 'wave2_regs.canon');

    const checked = checkOk([spec]);
    const bundle = buildEmitterProgramBundle(checked.program, undefined, 'rust');
    // 1. Under default auto exports, workflow reuses super::wave2_regs::classify_active directly (zero duplicate)
    const emittedAuto = rustFamilyEmitter.emitProgram!({ bundle, options: { features: ['app'], out_dir: '' } });
    const wfAuto = emittedAuto.find(f => f.path === 'wave2_regs.workflows.canon.rs')!;
    expect(wfAuto).toBeDefined();
    expect(wfAuto.content).toContain('#![allow(dead_code)]');
    expect(wfAuto.content).not.toContain('unused_parens');
    expect(wfAuto.content).toContain('super::wave2_regs::classify_active(s, priority)');
    expect(wfAuto.content).not.toContain('struct CheckJobInput');

    // 2. Standalone / inlined mode (no super::wave2_regs export) exercises emitRustRuleBody: skip when, in_subset, guarded when
    const irArea = getOrLowerArea(checked.program.areas.get('wave2_regs')!, checked.program);
    const inlinedWfCode = emitRustWorkflowModule('wave2_regs', irArea.workflows!, {
      area: checked.program.areas.get('wave2_regs')!,
      program: checked.program,
    });
    expect(inlinedWfCode).toContain('skipped condition');
    expect(inlinedWfCode).toContain('matches!(s, JobState::JsQueued | JobState::JsRunning)');
    expect(inlinedWfCode).not.toContain('unused_parens');

    const files: Record<string, string> = {};
    for (const f of emittedAuto) files[f.path.replace('.canon.rs', '.rs')] = f.content;
    const out = compileAndRunRust(
      files,
      `
#[path = "_runtime.rs"]
mod _runtime;
#[path = "wave2_regs.rs"]
mod wave2_regs;
#[path = "wave2_regs.workflows.rs"]
mod wf;

struct Mock;
impl wf::CheckJobDeps for Mock {}

fn main() {
    let mut m = Mock;
    assert_eq!(wf::run_check_job(&mut m, wave2_regs::JobState::JsQueued, 10), wf::WorkflowOutcome::Ok(2));
    assert_eq!(wf::run_check_job(&mut m, wave2_regs::JobState::JsRunning, 5), wf::WorkflowOutcome::Ok(1));
    assert_eq!(wf::run_check_job(&mut m, wave2_regs::JobState::JsDone, 20), wf::WorkflowOutcome::Ok(0));
    let outcome: wf::WorkflowOutcome<i64, String> = wf::WorkflowOutcome::Refused("bad".to_string());
    assert_eq!(format!("{outcome}"), "refused: bad");
    println!("WAVE2_REGS_OK");
}
`,
    );
    expect(out).toBe('WAVE2_REGS_OK');

    // Also compile and run the standalone inlined workflow module with -D warnings
    const inlinedOut = compileAndRunRust(
      { 'inlined.rs': inlinedWfCode },
      `
#[path = "inlined.rs"]
mod wf;
struct Mock;
impl wf::CheckJobDeps for Mock {}
fn main() {
    let mut m = Mock;
    assert_eq!(wf::run_check_job(&mut m, wf::JobState::JsQueued, 10), wf::WorkflowOutcome::Ok(2));
    assert_eq!(wf::run_check_job(&mut m, wf::JobState::JsRunning, 5), wf::WorkflowOutcome::Ok(1));
    assert_eq!(wf::run_check_job(&mut m, wf::JobState::JsDone, 20), wf::WorkflowOutcome::Ok(0));
    println!("WAVE2_INLINED_OK");
}
`,
    );
    expect(inlinedOut).toBe('WAVE2_INLINED_OK');
  });
});
