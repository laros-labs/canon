import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram, format, getOrLowerArea, parse, type CheckedFileInput } from '../src/core/index.ts';
import type { IrWorkflow, IrWorkflowStmt } from '../src/core/ir/types.ts';

function parseOk(src: string, file = 'wf_test.canon'): CheckedFileInput {
  const res = parse(src, file, { checkFileName: false });
  expect(res.diagnostics, res.diagnostics.map(d => `${d.code}: ${d.message}`).join('\n')).toEqual([]);
  expect(res.ast).not.toBeNull();
  return { file, ast: res.ast! };
}

describe('Canon 1.0 bounded workflow declarations (Track 1: Spec, Parser, Formatter, Checker, IR)', () => {
  test('pure Core boundary: zero node:*, bun:*, typescript, or Bun.* in new workflow Core modules', () => {
    const files = [
      'src/core/workflow/types.ts',
      'src/core/checker/workflow-check.ts',
      'src/core/formatter/workflow.ts',
    ];
    for (const f of files) {
      const src = readFileSync(join(process.cwd(), f), 'utf8');
      expect(src).not.toMatch(/from\s+['"](?:node:|bun:|typescript)/);
      expect(src).not.toMatch(/\bBun\./);
    }
  });

  test('workflow is a contextual keyword (usable as field, param, and local identifier)', () => {
    const input = parseOk(`canon 1.0
area ctx_kw
record Job { workflow: String }
rule get_workflow(workflow: Int) -> Int because "Uses workflow as parameter and local name." =
  let x = workflow + 1; x
`);
    const checked = checkProgram([input]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('parses, formats deterministically (round-trip idempotent), typechecks, and lowers full workflow to verbatim IrWorkflow', () => {
    const src = `canon 1.0
area checkout_wf

state {
  paid_total: Int = 0,
}

port PaymentPort because "External payment gateway boundary." {
  @idempotent
  op charge(idempotency_key: Int, amount: Int) -> Result<Int, String>
    requires amount > 0
    because "Charge customer with idempotency key."
}

query current_total() -> Int
  because "Read accumulated paid total."
{
  return state.paid_total
}

action record_payment(delta: Int) -> Int
  because "Persist confirmed charge into state."
{
  requires delta > 0
  state.paid_total := state.paid_total + delta
  return state.paid_total
}

pub workflow checkout(order_id: Int, amount: Int) -> Result<Int, String>
  requires amount > 0
  refuse when amount > 10000 with "limit_exceeded" because "Reject charges above single-order cap."
  ensures res => is_ok(res) or is_err(res)
  because "Coordinate external payment charge and transactional state commit."
{
  let total_amt: Int = amount + 5
  step prior = current_total()
  step receipt = PaymentPort.charge(order_id, total_amt)
  if is_ok(receipt) {
    step next_total = record_payment(total_amt)
    return ok(next_total + prior - prior)
  } else {
    return err("charge_failed")
  }
}
`;
    const input = parseOk(src, 'checkout_wf.canon');
    expect(input.ast.decls.some(d => d.kind === 'WorkflowDecl' && d.name.name === 'checkout')).toBe(true);

    // Formatter round-trip & idempotence
    const formatted1 = format(input.ast);
    expect(formatted1).toContain('pub workflow checkout(order_id: Int, amount: Int) -> Result<Int, String>');
    expect(formatted1).toContain('  requires amount > 0');
    expect(formatted1).toContain('  refuse when amount > 10000 with "limit_exceeded" because "Reject charges above single-order cap."');
    expect(formatted1).toContain('  ensures res => is_ok(res) or is_err(res)');
    expect(formatted1).toContain('  step receipt = PaymentPort.charge(order_id, total_amt)');
    const reparsed = parseOk(formatted1, 'checkout_wf.canon');
    const formatted2 = format(reparsed.ast);
    expect(formatted2).toBe(formatted1);

    // Typecheck & AreaEnv registration
    const checked = checkProgram([reparsed]);
    const errs = checked.diagnostics.filter(d => d.severity === 'error');
    expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);

    const area = checked.program.areas.get('checkout_wf')!;
    expect(area.workflows.has('checkout')).toBe(true);

    // Core IR lowering matches pinned IrWorkflow / IrWorkflowStmt contract verbatim
    const irArea = getOrLowerArea(area, checked.program);
    expect(irArea.workflows?.length).toBe(1);
    const wf: IrWorkflow = irArea.workflows![0]!;
    expect(wf.name).toBe('checkout');
    expect(wf.isPub).toBe(true);
    expect(wf.params.map(p => p.name)).toEqual(['order_id', 'amount']);
    expect(wf.requires.length).toBe(1);
    expect(wf.refuses.length).toBe(1);
    expect(wf.refuses[0]!.rationale).toBe('Reject charges above single-order cap.');
    expect(wf.ensures.length).toBe(1);
    expect(wf.ensures[0]!.binder).toBe('res');
    expect(wf.rationale).toBe('Coordinate external payment charge and transactional state commit.');

    const body: readonly IrWorkflowStmt[] = wf.body;
    expect(body.map(s => s.kind)).toEqual(['wf_let', 'wf_step_query', 'wf_step_port', 'wf_if']);

    const sQuery = body[1]!;
    expect(sQuery.kind).toBe('wf_step_query');
    if (sQuery.kind === 'wf_step_query') {
      expect(sQuery.bind).toBe('prior');
      expect(sQuery.area).toBe('checkout_wf');
      expect(sQuery.query).toBe('current_total');
    }

    const sPort = body[2]!;
    expect(sPort.kind).toBe('wf_step_port');
    if (sPort.kind === 'wf_step_port') {
      expect(sPort.bind).toBe('receipt');
      expect(sPort.area).toBe('checkout_wf');
      expect(sPort.port).toBe('PaymentPort');
      expect(sPort.op).toBe('charge');
    }

    const sIf = body[3]!;
    expect(sIf.kind).toBe('wf_if');
    if (sIf.kind === 'wf_if') {
      expect(sIf.thenStmts.map(s => s.kind)).toEqual(['wf_step_action', 'wf_return']);
      expect(sIf.elseStmts.map(s => s.kind)).toEqual(['wf_return']);
      const actStep = sIf.thenStmts[0]!;
      if (actStep.kind === 'wf_step_action') {
        expect(actStep.bind).toBe('next_total');
        expect(actStep.area).toBe('checkout_wf');
        expect(actStep.action).toBe('record_payment');
      }
    }
  });

  test('rejects direct state/entity mutation (:=, create, destroy) inside workflow with E822', () => {
    const input = parseOk(`canon 1.0
area wf_mut_ban
entity Ticket bound 2 { var open: Bool }
state { count: Int = 0 }

workflow bad_assign() -> Int
  because "Attempts direct state assignment inside workflow."
{
  state.count := 1
  return 1
}

workflow bad_create() -> Int
  because "Attempts direct entity create inside workflow."
{
  let t = create Ticket { open: true }
  return 1
}

workflow bad_destroy(t: Ticket) -> Int
  because "Attempts direct entity destroy inside workflow."
{
  destroy t
  return 1
}
`);
    const checked = checkProgram([input]);
    const e822 = checked.diagnostics.filter(d => d.code === 'E822');
    expect(e822.length).toBe(3);
  });

  test('rejects calling a workflow from action, effect, query, or rule with E822', () => {
    const input = parseOk(`canon 1.0
area wf_caller_ban
state { count: Int = 0 }

workflow helper_wf(x: Int) -> Int
  because "Workflow that must not be called from pure or transactional contexts."
{
  return x + 1
}

rule bad_rule(x: Int) -> Int because "Illegal rule calling workflow." = helper_wf(x)

query bad_query(x: Int) -> Int because "Illegal query calling workflow." {
  return helper_wf(x)
}

effect bad_effect(x: Int) because "Illegal effect calling workflow." {
  state.count := helper_wf(x)
}

action bad_action(x: Int) because "Illegal action calling workflow." {
  state.count := helper_wf(x)
}
`);
    const checked = checkProgram([input]);
    const e822 = checked.diagnostics.filter(d => d.code === 'E822');
    expect(e822.length).toBe(4);
  });

  test('rejects self-recursive, mutually-recursive workflows, missing return, and unbound port/query step with E832', () => {
    const input = parseOk(`canon 1.0
area wf_cycles

port EchoPort because "Test port for binding check." {
  @read_only
  op ping(x: Int) -> Result<Int, String> because "Ping endpoint."
}

query read_zero() -> Int because "Return zero." {
  return 0
}

workflow self_rec(n: Int) -> Int
  because "Directly self-recursive workflow."
{
  step r = self_rec(n)
  return r
}

workflow mutual_a(n: Int) -> Int
  because "Mutually recursive workflow A."
{
  step r = mutual_b(n)
  return r
}

workflow mutual_b(n: Int) -> Int
  because "Mutually recursive workflow B."
{
  step r = mutual_a(n)
  return r
}

workflow missing_ret(flag: Bool) -> Int
  because "Missing return on else branch."
{
  if flag {
    return 1
  }
}

workflow unbound_steps() -> Int
  because "Port and query steps missing explicit bindings."
{
  step EchoPort.ping(1)
  step read_zero()
  return 0
}
`);
    const checked = checkProgram([input]);
    const e832 = checked.diagnostics.filter(d => d.code === 'E832');
    expect(e832.length).toBeGreaterThanOrEqual(6);
    expect(e832.some(d => d.message.includes('self_rec'))).toBe(true);
    expect(e832.some(d => d.message.includes('mutual_a'))).toBe(true);
    expect(e832.some(d => d.message.includes('mutual_b'))).toBe(true);
    expect(e832.some(d => d.message.includes('missing_ret'))).toBe(true);
    expect(e832.some(d => d.message.includes('EchoPort.ping'))).toBe(true);
    expect(e832.some(d => d.message.includes('read_zero'))).toBe(true);
  });

  test('rejects pub workflow depending on ghost state or ghost rule with E320 while allowing private workflow', () => {
    const input = parseOk(`canon 1.0
area wf_ghost

state {
  ghost secret_counter: Int = 0,
}

ghost rule ghost_calc(x: Int) -> Int because "Ghost helper." = x + 1

pub workflow bad_pub_state(x: Int) -> Int
  requires state.secret_counter >= 0
  because "Public workflow reading ghost state."
{
  return x
}

pub workflow bad_pub_rule(x: Int) -> Int
  because "Public workflow calling ghost rule."
{
  let y = ghost_calc(x)
  return y
}

workflow private_ghost_ok(x: Int) -> Int
  requires state.secret_counter >= 0
  because "Non-pub workflow may inspect ghost state."
{
  let y = ghost_calc(x)
  return y
}
`);
    const checked = checkProgram([input]);
    const e320 = checked.diagnostics.filter(d => d.code === 'E320');
    expect(e320.length).toBe(2);
    expect(e320.some(d => d.message.includes('bad_pub_state'))).toBe(true);
    expect(e320.some(d => d.message.includes('bad_pub_rule'))).toBe(true);
    expect(e320.some(d => d.message.includes('private_ghost_ok'))).toBe(false);
  });

  test('supports cross-area port/action steps, default ensures binder, unbound action step, and catches contract/arg type errors', () => {
    const billing = parseOk(`canon 1.0
area billing

pub port PayPort because "Cross-area payment port." {
  @idempotent
  op charge(idempotency_key: Int, amount: Int) -> Result<Int, String>
    because "Charge order."
}
`, 'billing.canon');

    const orders = parseOk(`canon 1.0
area orders
  reads billing

state { done: Int = 0 }

action mark_done(id: Int) because "Mark order done." {
  state.done := id
}

pub workflow fulfill(order_id: Int, amount: Int) -> Int
  requires amount > 0
  ensures result == order_id
  because "Charge via billing port then mark done."
{
  step r = billing::PayPort.charge(order_id, amount)
  if is_ok(r) {
    step mark_done(order_id)
    return order_id
  } else {
    return order_id
  }
}
`, 'orders.canon');

    const checked = checkProgram([billing, orders]);
    const errs = checked.diagnostics.filter(d => d.severity === 'error');
    expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toEqual([]);
    const irOrders = getOrLowerArea(checked.program.areas.get('orders')!, checked.program);
    const wf = irOrders.workflows![0]!;
    expect(wf.ensures[0]!.binder).toBe('result');
    const portStep = wf.body[0]!;
    expect(portStep.kind).toBe('wf_step_port');
    if (portStep.kind === 'wf_step_port') {
      expect(portStep.area).toBe('billing');
      expect(portStep.port).toBe('PayPort');
      expect(portStep.op).toBe('charge');
    }
    const ifStmt = wf.body[1]!;
    if (ifStmt.kind === 'wf_if') {
      const actStep = ifStmt.thenStmts[0]!;
      expect(actStep.kind).toBe('wf_step_action');
      if (actStep.kind === 'wf_step_action') {
        expect(actStep.bind).toBeUndefined();
      }
    }

    // Type/arity error checks on requires, ensures, args, and return
    const bad = parseOk(`canon 1.0
area wf_bad_types
action bump(n: Int) because "No-op action." {}
workflow broken(x: Int) -> Int
  requires x
  ensures res => res
  because "Broken contract and arg types."
{
  step bump(1, 2)
  return "not_an_int"
}
`, 'wf_bad_types.canon');
    const badChecked = checkProgram([bad]);
    const badErrs = badChecked.diagnostics.filter(d => d.severity === 'error');
    expect(badErrs.some(d => d.code === 'E204')).toBe(true);
    expect(badErrs.filter(d => d.code === 'E205').length).toBeGreaterThanOrEqual(3);

    // Negative control: omitting `reads billing` for a cross-area workflow step must emit E201
    const ordersNoReads = parseOk(`canon 1.0
area orders_no_reads

pub workflow fulfill_missing_reads(order_id: Int, amount: Int) -> Int
  because "References billing port without reads billing."
{
  step r = billing::PayPort.charge(order_id, amount)
  return order_id
}
`, 'orders_no_reads.canon');
    const missingReadsChecked = checkProgram([billing, ordersNoReads]);
    expect(missingReadsChecked.diagnostics.some(d => d.code === 'E201')).toBe(true);
  });
});
