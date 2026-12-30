import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import type { Span } from '../src/core/diagnostics.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import type { SemType } from '../src/core/types.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import {
  executeWorkflow,
  verifyWorkflowCrashStop,
  verifyWorkflowStaleWorker,
  type IrWorkflow,
  type WorkflowPortOpContract,
} from '../src/core/workflow/index.ts';
import { runAreaWorkflowVerification } from '../src/cli/workflow-runner.ts';

const span: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const intTy = { kind: 'int' as const };
const boolTy = { kind: 'bool' as const };
const strTy = { kind: 'string' as const };
const unitTy = { kind: 'unit' as const };

const litInt = (v: bigint): IrExpr => ({ kind: 'int', raw: v.toString(), value: v, type: intTy, span });
const litStr = (v: string): IrExpr => ({ kind: 'string', value: v, type: strTy, span });
const local = (name: string, type: SemType = intTy): IrExpr => ({ kind: 'local', name, type, span });
const stateField = (area: string, field: string, type: SemType = intTy): IrExpr => ({ kind: 'state_field', area, field, type, span });
const bin = (op: '==' | '!=' | '<' | '<=' | '>' | '>=' | '+' | '-' | 'and' | 'or', left: IrExpr, right: IrExpr, type: SemType = boolTy): IrExpr => ({
  kind: 'binary',
  op,
  left,
  right,
  leftType: left.type,
  rightType: right.type,
  type,
  span,
});

function compileArea(src: string, areaName: string) {
  const file = `${areaName}.canon`;
  const parsed = parse(src, file, { checkFileName: false });
  if (!parsed.ast || parsed.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse error: ${parsed.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: parsed.ast } as CheckedFileInput]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) throw new Error(`Check error: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  const area = checked.program.areas.get(areaName)!;
  const init = createRuntimeInitialState(area, checked.program);
  if ('error' in init) throw new Error(init.error.message);
  return { program: checked.program, area, state: init.state };
}

describe('Pure Core workflow simulator & interleaving verifiers (Track 2)', () => {
  test('pure Core boundary: zero node:*, bun:*, typescript, or Bun.* in src/core/workflow/*.ts', () => {
    for (const f of ['eval.ts', 'interleave.ts', 'index.ts']) {
      const src = readFileSync(join(process.cwd(), 'src/core/workflow', f), 'utf8');
      expect(src).not.toMatch(/from\s+['"](?:node:|bun:|typescript)/);
      expect(src).not.toMatch(/\bBun\./);
    }
  });

  test('executeWorkflow handles ok, requires disabled, refuse error, ensures pass/fail, and port contracts', () => {
    const { program, area, state } = compileArea(
      `canon 1.0
area pay
state {
  balance: Int = 100,
  charged: Bool = false,
}
query get_balance() -> Int because "Read current balance." {
  return state.balance
}
action debit(amount: Int) -> Int because "Subtract amount from balance." {
  requires state.balance >= amount
  state.balance := state.balance - amount
  state.charged := true
  return next(state.balance)
}
port Billing because "External payment gateway." {
  op charge(amount: Int) -> Result<String, String> requires amount > 0 because "Charge card."
}
invariant non_neg because "Balance never goes negative." {
  state.balance >= 0
}
`,
      'pay',
    );

    const wf: IrWorkflow = {
      name: 'checkout',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: intTy,
      requires: [bin('>', local('amount'), litInt(0n))],
      refuses: [{ cond: bin('>', local('amount'), litInt(1000n)), error: litStr('over_limit'), span }],
      ensures: [{ binder: 'res', pred: bin('>=', local('res'), litInt(0n)), span }],
      body: [
        { kind: 'wf_step_query', bind: 'bal', area: 'pay', query: 'get_balance', args: [], resultType: intTy, span },
        {
          kind: 'wf_if',
          cond: bin('>=', local('bal'), local('amount')),
          thenStmts: [
            { kind: 'wf_step_port', bind: 'receipt', area: 'pay', port: 'Billing', op: 'charge', args: [local('amount')], resultType: strTy, span },
            { kind: 'wf_step_action', bind: 'after', area: 'pay', action: 'debit', args: [local('amount')], resultType: intTy, span },
            { kind: 'wf_return', value: local('after'), span },
          ],
          elseStmts: [{ kind: 'wf_return', value: litInt(-1n), span }],
          span,
        },
      ],
      span,
    };

    const portContracts = new Map<string, WorkflowPortOpContract>([
      ['pay::Billing.charge', { tags: ['idempotent'], requires: [([a]) => a?.kind === 'int' && a.value > 0n] }],
    ]);
    let portCalls = 0;
    const handler = (ctx: { isRetry: boolean }) => {
      if (!ctx.isRetry) portCalls++;
      return { kind: 'string' as const, value: 'rcpt-1' };
    };

    // ok path
    const okRes = executeWorkflow(wf, [{ kind: 'int', value: 40n }], state, area, program, handler, { portContracts });
    expect(okRes.status).toBe('ok');
    if (okRes.status === 'ok') {
      expect(okRes.value).toEqual({ kind: 'int', value: 60n });
      expect(okRes.state.state.get('balance')).toEqual({ kind: 'int', value: 60n });
      expect(okRes.receipts.length).toBe(1);
    }
    expect(portCalls).toBe(1);

    // requires disabled
    const disRes = executeWorkflow(wf, [{ kind: 'int', value: 0n }], state, area, program, handler, { portContracts });
    expect(disRes.status).toBe('disabled');

    // refuse error
    const refRes = executeWorkflow(wf, [{ kind: 'int', value: 5000n }], state, area, program, handler, { portContracts });
    expect(refRes.status).toBe('refused');
    if (refRes.status === 'refused') expect(refRes.error).toEqual({ kind: 'string', value: 'over_limit' });

    // ensures violation (amount 200 > balance 100 -> returns -1 violating res >= 0)
    const ensRes = executeWorkflow(wf, [{ kind: 'int', value: 200n }], state, area, program, handler, { portContracts });
    expect(ensRes.status).toBe('ensures_violation');
  });

  test('verifyWorkflowCrashStop catches non-idempotent retry and crash-boundary invariant violation', () => {
    const { program, area, state } = compileArea(
      `canon 1.0
area settle
state {
  pending: Bool = false,
  settled: Bool = false,
}
action mark_pending() because "Mark pending before charging." {
  state.pending := true
}
action finalize() because "Commit settled flag." {
  state.pending := false
  state.settled := true
}
port Gateway because "Unsafe non-idempotent gateway." {
  op capture(amount: Int) -> Result<String, String> because "Capture funds without idempotency."
}
port SafeGateway because "Idempotent gateway." {
  @idempotent op capture(amount: Int) -> Result<String, String> because "Capture funds idempotently."
}
invariant not_stuck_pending because "Pending must not remain true across crash boundary." {
  not state.pending
}
`,
      'settle',
    );

    const unsafeWf: IrWorkflow = {
      name: 'unsafe_settle',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_step_action', area: 'settle', action: 'mark_pending', args: [], resultType: unitTy, span },
        { kind: 'wf_step_port', bind: 'rcpt', area: 'settle', port: 'Gateway', op: 'capture', args: [local('amount')], resultType: strTy, span },
        { kind: 'wf_step_action', area: 'settle', action: 'finalize', args: [], resultType: unitTy, span },
      ],
      span,
    };

    const handler = () => ({ kind: 'string' as const, value: 'cap-1' });
    const badReport = verifyWorkflowCrashStop({
      workflow: unsafeWf,
      args: [{ kind: 'int', value: 50n }],
      initialState: state,
      area,
      program,
      portHandler: handler,
    });
    expect(badReport.ok).toBe(false);
    expect(badReport.checkedCrashPoints).toBe(1);
    expect(badReport.findings.some(f => f.kind === 'crash_invariant_violation')).toBe(true);
    expect(badReport.findings.some(f => f.kind === 'non_idempotent_retry')).toBe(true);

    // Clean workflow using idempotent SafeGateway with no intermediate invariant violation passes cleanly
    const cleanWf: IrWorkflow = {
      name: 'safe_settle',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_step_port', bind: 'rcpt', area: 'settle', port: 'SafeGateway', op: 'capture', args: [local('amount')], resultType: strTy, span },
        { kind: 'wf_step_action', area: 'settle', action: 'finalize', args: [], resultType: unitTy, span },
      ],
      span,
    };
    const okReport = verifyWorkflowCrashStop({
      workflow: cleanWf,
      args: [{ kind: 'int', value: 50n }],
      initialState: state,
      area,
      program,
      portHandler: handler,
    });
    expect(okReport.ok).toBe(true);
    expect(okReport.findings).toEqual([]);
  });

  test('verifyWorkflowStaleWorker catches lost-update / overdraft race with minimal A -> B -> A trace', () => {
    const { program, area, state } = compileArea(
      `canon 1.0
area bank
state {
  balance: Int = 100,
  spent: Int = 0,
}
query read_bal() -> Int because "Read current balance." {
  return state.balance
}
action set_bal_and_spend(next_bal: Int, amount: Int) because "Overwrite balance using stale read while recording spend." {
  state.balance := next_bal
  state.spent := state.spent + amount
}
action guarded_debit(amount: Int) because "Atomic debit preserving conservation." {
  requires state.balance >= amount
  state.balance := state.balance - amount
  state.spent := state.spent + amount
}
invariant conservation because "Balance plus spent must always equal initial 100." {
  state.balance + state.spent == 100
}
invariant non_neg because "Balance cannot go negative." {
  state.balance >= 0
}
`,
      'bank',
    );

    const racyWf: IrWorkflow = {
      name: 'racy_withdraw',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: intTy,
      requires: [],
      refuses: [],
      ensures: [{ binder: 'res', pred: bin('>=', stateField('bank', 'balance'), litInt(0n)), span }],
      body: [
        { kind: 'wf_step_query', bind: 'bal', area: 'bank', query: 'read_bal', args: [], resultType: intTy, span },
        {
          kind: 'wf_if',
          cond: bin('>=', local('bal'), local('amount')),
          thenStmts: [
            // BUG: overwrites balance using stale `bal - amount`, breaking balance + spent == 100 when B commits first!
            { kind: 'wf_let', name: 'next_b', value: bin('-', local('bal'), local('amount'), intTy), type: intTy, span },
            { kind: 'wf_step_action', area: 'bank', action: 'set_bal_and_spend', args: [local('next_b'), local('amount')], resultType: unitTy, span },
            { kind: 'wf_return', value: local('next_b'), span },
          ],
          elseStmts: [{ kind: 'wf_return', value: litInt(-1n), span }],
          span,
        },
      ],
      span,
    };

    const racyReport = verifyWorkflowStaleWorker({
      workflow: racyWf,
      workerAArgs: [{ kind: 'int', value: 60n }],
      workerBArgs: [{ kind: 'int', value: 80n }],
      initialState: state,
      area,
      program,
      portHandler: () => ({ kind: 'unit' }),
    });
    expect(racyReport.ok).toBe(false);
    expect(racyReport.checkedPausePoints).toBeGreaterThanOrEqual(1);
    const hit = racyReport.findings.find(f => f.kind === 'stale_invariant_violation' && f.pausedOn === 'read_bal');
    expect(hit).toBeDefined();
    expect(hit!.violatedInvariants).toContain('conservation');
    expect(hit!.interleavedTrace.some(e => e.worker === 'A')).toBe(true);
    expect(hit!.interleavedTrace.some(e => e.worker === 'B')).toBe(true);

    // Safe atomic workflow passes stale-worker verification cleanly
    const safeWf: IrWorkflow = {
      name: 'safe_withdraw',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [{ pred: bin('>=', stateField('bank', 'balance'), litInt(0n)), span }],
      body: [{ kind: 'wf_step_action', area: 'bank', action: 'guarded_debit', args: [local('amount')], resultType: unitTy, span }],
      span,
    };
    const safeReport = verifyWorkflowStaleWorker({
      workflow: safeWf,
      workerAArgs: [{ kind: 'int', value: 60n }],
      workerBArgs: [{ kind: 'int', value: 60n }],
      initialState: state,
      area,
      program,
      portHandler: () => ({ kind: 'unit' }),
    });
    expect(safeReport.ok).toBe(true);
    expect(safeReport.findings).toEqual([]);
  });

  test('CLI runAreaWorkflowVerification reports E506 on failing workflow and [] on clean workflow', () => {
    const { program, area } = compileArea(
      `canon 1.0
area cli_wf
state { n: Int = 0 }
action inc() because "Increment n." { state.n := state.n + 1 }
port P because "Port." {
  op fire() -> Result<String, String> because "Non-idempotent."
  @idempotent op safe() -> Result<String, String> because "Idempotent."
}
`,
      'cli_wf',
    );
    const badWf: IrWorkflow = {
      name: 'bad_wf',
      isPub: true,
      params: [],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_step_port', bind: 'r', area: 'cli_wf', port: 'P', op: 'fire', args: [], resultType: strTy, span },
        { kind: 'wf_step_action', area: 'cli_wf', action: 'inc', args: [], resultType: unitTy, span },
      ],
      span,
    };
    const badSummary = runAreaWorkflowVerification(area, program, { workflows: [badWf] });
    expect(badSummary.workflowsChecked).toBe(1);
    expect(badSummary.diagnostics.some(d => d.code === 'E506' && d.message.includes('non-idempotent'))).toBe(true);

    const goodWf: IrWorkflow = {
      name: 'good_wf',
      isPub: true,
      params: [],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_step_port', bind: 'r', area: 'cli_wf', port: 'P', op: 'safe', args: [], resultType: strTy, span },
        { kind: 'wf_step_action', area: 'cli_wf', action: 'inc', args: [], resultType: unitTy, span },
      ],
      span,
    };
    const goodSummary = runAreaWorkflowVerification(area, program, { workflows: [goodWf] });
    expect(goodSummary.workflowsChecked).toBe(1);
    expect(goodSummary.diagnostics).toEqual([]);
  });

  test('CLI runAreaWorkflowVerification synthesizes type-valid fake port responses from PortOpPlan', () => {
    const { program, area } = compileArea(
      `canon 1.0
area typed_port_wf
pub enum PayStatus = | settled | declined
pub record Receipt { ok_code: Int, note: String }
state { done: Bool = false }
action finish() because "Mark workflow finished." { state.done := true }
port Gateway because "Typed payment gateway." {
  @idempotent op charge(amount: Int) -> Result<Receipt, PayStatus> because "Charge card returning typed Result."
  @idempotent op status() -> Result<PayStatus, String> because "Query status enum."
}
`,
      'typed_port_wf',
    );
    const receiptTy = area.types.get('Receipt')!.semType;
    const payStatusTy = area.types.get('PayStatus')!.semType;
    const resTy: SemType = { kind: 'result', ok: receiptTy, err: payStatusTy };

    const payStatusResTy: SemType = { kind: 'result', ok: payStatusTy, err: strTy };

    const wf: IrWorkflow = {
      name: 'typed_checkout',
      isPub: true,
      params: [{ name: 'amount', type: intTy, span }],
      returnType: payStatusResTy,
      requires: [],
      refuses: [],
      ensures: [{ binder: 'res', pred: { kind: 'builtin', name: 'is_ok', args: [local('res', payStatusResTy)], type: boolTy, span }, span }],
      body: [
        { kind: 'wf_step_port', bind: 'r', area: 'typed_port_wf', port: 'Gateway', op: 'charge', args: [local('amount')], resultType: resTy, span },
        { kind: 'wf_step_port', bind: 'st', area: 'typed_port_wf', port: 'Gateway', op: 'status', args: [], resultType: payStatusResTy, span },
        { kind: 'wf_let', name: 'was_ok', value: { kind: 'builtin', name: 'is_ok', args: [local('r', resTy)], type: boolTy, span }, type: boolTy, span },
        {
          kind: 'wf_if',
          cond: local('was_ok', boolTy),
          thenStmts: [
            { kind: 'wf_step_action', area: 'typed_port_wf', action: 'finish', args: [], resultType: unitTy, span },
            { kind: 'wf_return', value: local('st', payStatusResTy), span },
          ],
          elseStmts: [{ kind: 'wf_return', value: local('st', payStatusResTy), span }],
          span,
        },
      ],
      span,
    };

    // No custom portHandler passed — must synthesize Result<Receipt, PayStatus> and PayStatus from PortOpPlan.
    const summary = runAreaWorkflowVerification(area, program, { workflows: [wf] });
    expect(summary.workflowsChecked).toBe(1);
    expect(summary.diagnostics).toEqual([]);
  });

  test('CLI canon test wires runAreaWorkflowVerification and reports E506 for failing workflow ensures', async () => {
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { spawnSync } = await import('node:child_process');
    const ws = mkdtempSync(join(tmpdir(), 'canon-wf-cli-test-'));
    try {
      mkdirSync(join(ws, 'specs'), { recursive: true });
      writeFileSync(
        join(ws, 'specs/broken_wf.canon'),
        `canon 1.0

area broken_wf

state {
  var count: Int = 0
}

action bump() -> Int
  because "Increments count."
{
  state.count := state.count + 1
  return next(state.count)
}

workflow bad_post() -> Int
  ensures res => res > 100
  because "Violates postcondition after bumping."
{
  step c = bump()
  return c
}
`,
        'utf8',
      );
      const bin = join(process.cwd(), 'src', 'cli', 'bin.ts');
      const res = spawnSync(process.execPath, [bin, 'test', '--in-process', '--json', 'specs/broken_wf.canon'], {
        cwd: ws,
        encoding: 'utf8',
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain('E506');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
