import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Span } from '../src/core/diagnostics.ts';
import type { IrExpr } from '../src/core/ir/types.ts';
import type { SemType } from '../src/core/types.ts';
import { buildEmitterProgramBundle, EmitterRegistry, emitWithRegistry } from '../src/core/emitter.ts';
import { checkProgram, parse, type CheckedFileInput } from '../src/core/index.ts';
import { jsFamilyEmitter } from '../src/targets/js/family.ts';
import { emitPythonWorkflowModule } from '../src/targets/python/codegen/workflow-emit.ts';
import { emitRustWorkflowModule } from '../src/targets/rust/codegen/workflow-emit.ts';
import { emitTsWorkflowModule, type IrWorkflow } from '../src/targets/ts/codegen/workflow-emit.ts';
import { tsFamilyEmitter } from '../src/targets/ts/family.ts';

const T_BOOL: SemType = { kind: 'bool' };
const T_INT: SemType = { kind: 'int' };
const T_STRING: SemType = { kind: 'string' };
const T_UNIT: SemType = { kind: 'unit' };

const Z: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
const loc = (name: string, type: SemType): IrExpr => ({ kind: 'local', name, type, span: Z });
const intLit = (v: number): IrExpr => ({ kind: 'int', raw: String(v), value: BigInt(v), type: T_INT, span: Z });
const strLit = (v: string): IrExpr => ({ kind: 'string', value: v, type: T_STRING, span: Z });
const bin = (op: '==' | '!=' | '<' | '<=' | '>' | '>=' | '+' | '-' | 'and' | 'or', left: IrExpr, right: IrExpr, type: SemType = T_BOOL): IrExpr => ({
  kind: 'binary',
  op,
  left,
  right,
  leftType: left.type,
  rightType: right.type,
  type,
  span: Z,
});
const field = (target: IrExpr, name: string, type: SemType): IrExpr => ({
  kind: 'field',
  target,
  field: name,
  targetKind: 'record',
  type,
  span: Z,
});
const T_RECEIPT: SemType = {
  kind: 'record',
  fields: new Map<string, SemType>([
    ['charged', T_INT],
    ['receipt_id', T_STRING],
  ]),
};

function makeCheckoutWorkflow(isPub = true): IrWorkflow {
  return {
    name: 'checkout_order',
    isPub,
    params: [
      { name: 'order_id', type: T_STRING, span: Z },
      { name: 'amount', type: T_INT, span: Z },
      { name: 'limit', type: T_INT, span: Z },
    ],
    returnType: T_RECEIPT,
    requires: [bin('>', loc('amount', T_INT), intLit(0))],
    refuses: [
      {
        cond: bin('>', loc('amount', T_INT), loc('limit', T_INT)),
        error: strLit('over_limit'),
        rationale: 'Reject charges exceeding caller limit.',
        span: Z,
      },
    ],
    ensures: [
      {
        binder: 'res',
        pred: bin('>=', field(loc('res', T_RECEIPT), 'charged', T_INT), loc('amount', T_INT)),
        span: Z,
      },
    ],
    body: [
      {
        kind: 'wf_step_query',
        bind: 'current',
        area: 'orders',
        query: 'get_balance',
        args: [loc('order_id', T_STRING)],
        resultType: T_INT,
        span: Z,
      },
      {
        kind: 'wf_let',
        name: 'needed',
        value: bin('-', loc('amount', T_INT), loc('current', T_INT), T_INT),
        type: T_INT,
        span: Z,
      },
      {
        kind: 'wf_if',
        cond: bin('>', loc('needed', T_INT), intLit(0)),
        thenStmts: [
          {
            kind: 'wf_step_port',
            bind: 'receipt',
            area: 'payments',
            port: 'card_gateway',
            op: 'charge_card',
            args: [loc('order_id', T_STRING), loc('needed', T_INT)],
            resultType: T_STRING,
            span: Z,
          },
          {
            kind: 'wf_step_action',
            area: 'orders',
            action: 'mark_paid',
            args: [loc('order_id', T_STRING), loc('amount', T_INT)],
            resultType: T_UNIT,
            span: Z,
          },
          {
            kind: 'wf_return',
            value: {
              kind: 'record_lit',
              fields: [
                { name: 'charged', value: loc('needed', T_INT), span: Z },
                { name: 'receipt_id', value: loc('receipt', T_STRING), span: Z },
              ],
              type: T_RECEIPT,
              span: Z,
            },
            span: Z,
          },
        ],
        elseStmts: [
          {
            kind: 'wf_return',
            value: {
              kind: 'record_lit',
              fields: [
                { name: 'charged', value: loc('amount', T_INT), span: Z },
                { name: 'receipt_id', value: strLit('prepaid'), span: Z },
              ],
              type: T_RECEIPT,
              span: Z,
            },
            span: Z,
          },
        ],
        span: Z,
      },
    ],
    rationale: 'Charge remaining balance via gateway then commit order payment.',
    span: Z,
  };
}

describe('Track 3: TS & Python workflow codegen emitters', () => {
  test('filters private workflows unless includePrivate is true', () => {
    const pubWf = makeCheckoutWorkflow(true);
    const privWf: IrWorkflow = { ...makeCheckoutWorkflow(false), name: 'internal_sync' };

    const tsPub = emitTsWorkflowModule('orders', [pubWf, privWf]);
    expect(tsPub).toContain('runCheckoutOrder');
    expect(tsPub).not.toContain('runInternalSync');

    const tsAll = emitTsWorkflowModule('orders', [pubWf, privWf], { includePrivate: true });
    expect(tsAll).toContain('runCheckoutOrder');
    expect(tsAll).toContain('runInternalSync');

    const pyPub = emitPythonWorkflowModule('orders', [pubWf, privWf]);
    expect(pyPub).toContain('run_checkout_order');
    expect(pyPub).not.toContain('run_internal_sync');

    const pyAll = emitPythonWorkflowModule('orders', [pubWf, privWf], { includePrivate: true });
    expect(pyAll).toContain('run_checkout_order');
    expect(pyAll).toContain('run_internal_sync');

    const rsPub = emitRustWorkflowModule('orders', [pubWf, privWf]);
    expect(rsPub).toContain('run_checkout_order');
    expect(rsPub).not.toContain('run_internal_sync');

    const rsAll = emitRustWorkflowModule('orders', [pubWf, privWf], { includePrivate: true });
    expect(rsAll).toContain('run_checkout_order');
    expect(rsAll).toContain('run_internal_sync');
  });

  test('TS emitter passes strict tsc and covers ok, disabled, refused, ensures_violation, and tx hooks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-ts-'));
    try {
      const wfCode = emitTsWorkflowModule('orders', [makeCheckoutWorkflow(true)]);
      const wfPath = join(dir, 'orders.workflows.ts');
      const driverPath = join(dir, 'driver.ts');
      writeFileSync(wfPath, wfCode, 'utf8');
      writeFileSync(
        driverPath,
        `import { runCheckoutOrder, type CheckoutOrderDeps } from './orders.workflows.ts';

export async function runAll() {
  const trace: string[] = [];
  const makeDeps = (balance: number): CheckoutOrderDeps => ({
    queries: { orders: { async getBalance(_id) { trace.push('query'); return balance; } } },
    ports: { payments: { CardGateway: { async chargeCard(_id, amt) { trace.push('port:' + amt); return 'rcpt_1'; } } } },
    actions: { orders: { async markPaid(_id, amt) { trace.push('action:' + amt); } } },
    store: {
      beginTx() { trace.push('beginTx'); },
      commitTx() { trace.push('commitTx'); },
      rollbackTx() { trace.push('rollbackTx'); },
    },
  });

  const disabled = await runCheckoutOrder(makeDeps(0), { order_id: 'o1', amount: 0, limit: 100 });
  const refused = await runCheckoutOrder(makeDeps(0), { order_id: 'o2', amount: 150, limit: 100 });
  // balance 0 -> needed 100 >= amount 100 -> ok (and port runs outside beginTx/commitTx)
  trace.length = 0;
  const okRes = await runCheckoutOrder(makeDeps(0), { order_id: 'o3', amount: 100, limit: 100 });
  const okTrace = [...trace];
  // balance 40, amount 100 -> needed 60 < amount 100 -> ensures violation!
  const violRes = await runCheckoutOrder(makeDeps(40), { order_id: 'o4', amount: 100, limit: 100 });
  // balance 120 -> else branch (prepaid), returns charged = amount -> ok
  const prepaidRes = await runCheckoutOrder(makeDeps(120), { order_id: 'o5', amount: 100, limit: 100 });
  return { disabled, refused, okRes, okTrace, violRes, prepaidRes };
}
`,
        'utf8',
      );

      // Strict tsc check
      const tscBin = process.env.TSC_BIN ?? join(process.cwd(), 'node_modules/typescript/bin/tsc');
      const tscRes = spawnSync(
        'node',
        [tscBin, '--noEmit', '--strict', '--noUnusedLocals', '--noUnusedParameters', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions', driverPath],
        { encoding: 'utf8' },
      );
      if (tscRes.status !== 0) {
        throw new Error(`tsc --strict failed:\n${tscRes.stdout}\n${tscRes.stderr}\n--- emitted ---\n${wfCode}`);
      }

      // Runtime execution via Bun
      const mod = await import(driverPath);
      const res = await mod.runAll();
      expect(res.disabled).toEqual({ status: 'disabled' });
      expect(res.refused).toEqual({ status: 'refused', error: 'over_limit' });
      expect(res.okRes).toEqual({ status: 'ok', value: { charged: 100, receipt_id: 'rcpt_1' } });
      expect(res.okTrace).toEqual(['query', 'port:100', 'beginTx', 'action:100', 'commitTx']);
      expect(res.violRes.status).toBe('ensures_violation');
      expect(res.violRes.message).toContain('checkout_order');
      expect(res.prepaidRes).toEqual({ status: 'ok', value: { charged: 100, receipt_id: 'prepaid' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Python emitter passes py_compile and asyncio.run covers ok, disabled, refused, ensures_violation, and tx hooks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-py-'));
    try {
      const pyCode = emitPythonWorkflowModule('orders', [makeCheckoutWorkflow(true)]);
      const pyPath = join(dir, 'orders_workflows.py');
      writeFileSync(pyPath, pyCode, 'utf8');

      const compileRes = spawnSync('python3', ['-m', 'py_compile', pyPath], { encoding: 'utf8' });
      if (compileRes.status !== 0) {
        throw new Error(`py_compile failed:\n${compileRes.stderr}\n--- emitted ---\n${pyCode}`);
      }

      const driver = `
import asyncio, json
from orders_workflows import run_checkout_order

trace = []

class Store:
    def begin_tx(self): trace.append("begin_tx")
    async def commit_tx(self): trace.append("commit_tx")
    def rollback_tx(self): trace.append("rollback_tx")

class OrdersQ:
    def __init__(self, bal): self.bal = bal
    def get_balance(self, _oid): trace.append("query"); return self.bal

class CardGw:
    async def charge_card(self, _oid, amt): trace.append(f"port:{amt}"); return "rcpt_py"

class OrdersA:
    async def mark_paid(self, _oid, amt): trace.append(f"action:{amt}")

class Queries:
    def __init__(self, bal): self.orders = OrdersQ(bal)

class Ports:
    class Payments:
        CardGateway = CardGw()
    payments = Payments()

class Actions:
    orders = OrdersA()

class Deps:
    def __init__(self, bal):
        self.queries = Queries(bal)
        self.ports = Ports()
        self.actions = Actions()
        self.store = Store()

async def main():
    disabled = await run_checkout_order(Deps(0), "o1", 0, 100)
    refused = await run_checkout_order(Deps(0), "o2", 150, 100)
    trace.clear()
    ok_res = await run_checkout_order(Deps(0), "o3", 100, 100)
    ok_trace = list(trace)
    viol_res = await run_checkout_order(Deps(40), "o4", 100, 100)
    prepaid = await run_checkout_order(Deps(120), "o5", 100, 100)
    print(json.dumps({
        "disabled": disabled.status,
        "refused": [refused.status, refused.error],
        "ok": [ok_res.status, ok_res.value],
        "ok_trace": ok_trace,
        "viol": viol_res.status,
        "prepaid": [prepaid.status, prepaid.value],
    }))

asyncio.run(main())
`;
      const runRes = spawnSync('python3', ['-c', driver], { cwd: dir, encoding: 'utf8' });
      if (runRes.status !== 0) {
        throw new Error(`python3 asyncio.run failed:\n${runRes.stderr}\n--- emitted ---\n${pyCode}`);
      }
      const parsed = JSON.parse(runRes.stdout.trim());
      expect(parsed.disabled).toBe('disabled');
      expect(parsed.refused).toEqual(['refused', 'over_limit']);
      expect(parsed.ok).toEqual(['ok', { charged: 100, receipt_id: 'rcpt_py' }]);
      expect(parsed.ok_trace).toEqual(['query', 'port:100', 'begin_tx', 'action:100', 'commit_tx']);
      expect(parsed.viol).toBe('ensures_violation');
      expect(parsed.prepaid).toEqual(['ok', { charged: 100, receipt_id: 'prepaid' }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('Rust Edition 2024 emitter compiles with -D warnings and covers ok, disabled, refused, ensures_violation, and tx hooks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-rs-'));
    try {
      const wfCode = emitRustWorkflowModule('orders', [makeCheckoutWorkflow(true)]);
      const mainRs = `${wfCode}

struct MockDeps {
    balance: i64,
    trace: Vec<String>,
}

impl CheckoutOrderDeps for MockDeps {
    fn query_orders_get_balance(&mut self, _order_id: String) -> i64 {
        self.trace.push("query".to_string());
        self.balance
    }
    fn port_payments_card_gateway_charge_card(&mut self, _order_id: String, amt: i64) -> String {
        self.trace.push(format!("port:{amt}"));
        "rcpt_rs".to_string()
    }
    fn action_orders_mark_paid(&mut self, _order_id: String, amt: i64) {
        self.trace.push(format!("action:{amt}"));
    }
    fn begin_tx(&mut self) {
        self.trace.push("begin_tx".to_string());
    }
    fn commit_tx(&mut self) {
        self.trace.push("commit_tx".to_string());
    }
}

fn main() {
    let mut d = MockDeps { balance: 0, trace: Vec::new() };
    assert_eq!(
        run_checkout_order(&mut d, CheckoutOrderInput { order_id: "o1".into(), amount: 0, limit: 100 }),
        WorkflowOutcome::Disabled
    );
    assert_eq!(
        run_checkout_order(&mut d, CheckoutOrderInput { order_id: "o2".into(), amount: 150, limit: 100 }),
        WorkflowOutcome::Refused("over_limit".to_string())
    );
    d.trace.clear();
    assert_eq!(
        run_checkout_order(&mut d, CheckoutOrderInput { order_id: "o3".into(), amount: 100, limit: 100 }),
        WorkflowOutcome::Ok(CheckoutOrderRecord1 { charged: 100, receipt_id: "rcpt_rs".to_string() })
    );
    assert_eq!(d.trace, vec!["query", "port:100", "begin_tx", "action:100", "commit_tx"]);
    d.balance = 40;
    match run_checkout_order(&mut d, CheckoutOrderInput { order_id: "o4".into(), amount: 100, limit: 100 }) {
        WorkflowOutcome::EnsuresViolation(msg) => assert!(msg.contains("checkout_order")),
        other => panic!("expected EnsuresViolation, got {other:?}"),
    }
    d.balance = 120;
    assert_eq!(
        run_checkout_order(&mut d, CheckoutOrderInput { order_id: "o5".into(), amount: 100, limit: 100 }),
        WorkflowOutcome::Ok(CheckoutOrderRecord1 { charged: 100, receipt_id: "prepaid".to_string() })
    );
    println!("RUST_WF_OK");
}
`;
      const rsPath = join(dir, 'main.rs');
      const binPath = join(dir, 'wf_bin');
      writeFileSync(rsPath, mainRs, 'utf8');

      const compileRes = spawnSync('rustc', ['--edition', '2024', '-D', 'warnings', rsPath, '-o', binPath], {
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: '/tmp' },
      });
      if (compileRes.status !== 0) {
        throw new Error(`rustc failed:\n${compileRes.stderr}\n--- emitted ---\n${wfCode}`);
      }
      const runRes = spawnSync(binPath, [], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/tmp' } });
      expect(runRes.status).toBe(0);
      expect(runRes.stdout.trim()).toBe('RUST_WF_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Wave 1B TS: imports named types + CanonResult, emits sorted-array sets, { tag } unions, decimal, map_of, match, comps, combinators', async () => {
    const T_STATUS: SemType = { kind: 'enum', area: 'orders', name: 'OrderStatus', members: ['pending', 'paid'] };
    const T_OUTCOME_U: SemType = {
      kind: 'union',
      area: 'orders',
      name: 'PayReply',
      variants: new Map<string, readonly SemType[]>([
        ['approved', [T_STRING]],
        ['declined', []],
      ]),
    };
    const T_RES: SemType = { kind: 'result', ok: T_INT, err: T_STRING };
    const T_SET_INT: SemType = { kind: 'set', elem: T_INT };
    const T_LIST_INT: SemType = { kind: 'list', elem: T_INT };
    const T_MAP_SI: SemType = { kind: 'map', key: T_STRING, value: T_INT };
    const T_DEC: SemType = { kind: 'decimal', precision: 10, scale: 2 };
    const T_NAMED_REC: SemType = {
      kind: 'record',
      area: 'orders',
      name: 'Invoice',
      fields: new Map<string, SemType>([
        ['status', T_STATUS],
        ['total', T_DEC],
        ['tags', T_SET_INT],
        ['scores', T_MAP_SI],
        ['reply_ok', T_BOOL],
        ['mapped_sum', T_INT],
        ['matched', T_STRING],
      ]),
    };

    const wf: IrWorkflow = {
      name: 'inspect_invoice',
      isPub: true,
      params: [
        { name: 'status', type: T_STATUS, span: Z },
        { name: 'reply', type: T_OUTCOME_U, span: Z },
        { name: 'res', type: T_RES, span: Z },
        { name: 'nums', type: T_LIST_INT, span: Z },
      ],
      returnType: T_NAMED_REC,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_let', name: 'tags', value: { kind: 'set_lit', elements: [intLit(3), intLit(1), intLit(3)], elemType: T_INT, type: T_SET_INT, span: Z }, type: T_SET_INT, span: Z },
        {
          kind: 'wf_let',
          name: 'scores',
          value: { kind: 'map_of', entries: [{ key: strLit('a'), value: intLit(1), span: Z }, { key: strLit('b'), value: intLit(2), span: Z }], keyType: T_STRING, valType: T_INT, type: T_MAP_SI, span: Z },
          type: T_MAP_SI,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'doubled',
          value: { kind: 'list_comp', expr: bin('+', loc('x', T_INT), loc('x', T_INT), T_INT), item: 'x', itemType: T_INT, iter: loc('nums', T_LIST_INT), where: bin('>', loc('x', T_INT), intLit(0)), type: T_LIST_INT, span: Z },
          type: T_LIST_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'total_i',
          value: { kind: 'combinator', combinator: 'list_fold', list: loc('doubled', T_LIST_INT), elemType: T_INT, init: intLit(0), accParam: 'acc', accType: T_INT, itemParam: 'x', body: bin('+', loc('acc', T_INT), loc('x', T_INT), T_INT), type: T_INT, span: Z },
          type: T_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'matched',
          value: {
            kind: 'match',
            byPriority: false,
            scrutinee: loc('reply', T_OUTCOME_U),
            arms: [
              { pattern: { kind: 'variant', targetKind: 'union', typeName: 'PayReply', variantName: 'approved', args: [{ kind: 'binder', name: 'code', type: T_STRING, span: Z }], argTypes: [T_STRING], type: T_OUTCOME_U, span: Z }, expr: loc('code', T_STRING), span: Z },
              { pattern: { kind: 'variant', targetKind: 'union', typeName: 'PayReply', variantName: 'declined', args: [], argTypes: [], type: T_OUTCOME_U, span: Z }, expr: strLit('no'), span: Z },
            ],
            type: T_STRING,
            span: Z,
          },
          type: T_STRING,
          span: Z,
        },
        {
          kind: 'wf_return',
          value: {
            kind: 'record_lit',
            fields: [
              { name: 'status', value: loc('status', T_STATUS), span: Z },
              { name: 'total', value: { kind: 'decimal', raw: '12.34', mantissa: 1234n, scale: 2, type: T_DEC, span: Z }, span: Z },
              { name: 'tags', value: loc('tags', T_SET_INT), span: Z },
              { name: 'scores', value: loc('scores', T_MAP_SI), span: Z },
              { name: 'reply_ok', value: { kind: 'builtin', name: 'is_ok', args: [loc('res', T_RES)], type: T_BOOL, span: Z }, span: Z },
              { name: 'mapped_sum', value: loc('total_i', T_INT), span: Z },
              { name: 'matched', value: loc('matched', T_STRING), span: Z },
            ],
            type: T_NAMED_REC,
            span: Z,
          },
          span: Z,
        },
      ],
      span: Z,
    };

    const standalone = emitTsWorkflowModule('orders', [wf]);
    expect(standalone).toContain('export type CanonResult<T, E>');
    expect(standalone).not.toContain('new Set(');
    expect(standalone).not.toContain('{ kind:');
    expect(standalone).toContain('.tag === "approved"');
    expect(standalone).toContain('"12.34"');

    const withImports = emitTsWorkflowModule('orders', [wf], {
      importTypesFrom: './orders.types.ts',
      runtimeImportFrom: './runtime.ts',
    });
    expect(withImports).toContain('import type { CanonResult } from "./runtime.ts";');
    expect(withImports).toContain('import type { Invoice, OrderStatus, PayReply } from "./orders.types.ts";');

    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-ts-1b-'));
    try {
      writeFileSync(
        join(dir, 'runtime.ts'),
        'export type CanonResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'orders.types.ts'),
        `export type OrderStatus = "pending" | "paid";
export type PayReply = { readonly kind: "approved"; readonly value: string } | { readonly kind: "declined" };
export interface Invoice {
  readonly status: OrderStatus;
  readonly total: string;
  readonly tags: readonly (number)[];
  readonly scores: ReadonlyMap<string, number>;
  readonly reply_ok: boolean;
  readonly mapped_sum: number;
  readonly matched: string;
}
`,
        'utf8',
      );
      writeFileSync(join(dir, 'orders.workflows.ts'), withImports, 'utf8');
      const driverPath = join(dir, 'driver.ts');
      writeFileSync(
        driverPath,
        `import { runInspectInvoice } from './orders.workflows.ts';
export async function run() {
  const ok = await runInspectInvoice({}, {
    status: 'paid',
    reply: { kind: 'approved', value: 'A1' },
    res: { ok: true, value: 7 },
    nums: [-2, 3, 5],
  });
  return ok;
}
`,
        'utf8',
      );
      const tscBin = process.env.TSC_BIN ?? join(process.cwd(), 'node_modules/typescript/bin/tsc');
      if (existsSync(tscBin)) {
        const tscRes = spawnSync(
          'node',
          [tscBin, '--noEmit', '--strict', '--noUnusedLocals', '--noUnusedParameters', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', '--allowImportingTsExtensions', driverPath],
          { encoding: 'utf8' },
        );
        if (tscRes.status !== 0) {
          throw new Error(`tsc --strict failed:\n${tscRes.stdout}\n${tscRes.stderr}\n--- emitted ---\n${withImports}`);
        }
      }
      const mod = await import(driverPath);
      const out = await mod.run();
      expect(out.status).toBe('ok');
      expect(out.value.tags).toEqual([1, 3]);
      expect(out.value.total).toBe('12.34');
      expect(out.value.scores.get('b')).toBe(2);
      expect(out.value.reply_ok).toBe(true);
      expect(out.value.mapped_sum).toBe(16);
      expect(out.value.matched).toBe('A1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Wave 1B Python: real named types, importTypesFrom, match, map_of, comps, and list_* combinators', () => {
    const T_STATUS: SemType = { kind: 'enum', area: 'orders', name: 'OrderStatus', members: ['pending', 'paid'] };
    const T_ITEM: SemType = {
      kind: 'record',
      area: 'orders',
      name: 'LineItem',
      fields: new Map<string, SemType>([['sku', T_STRING], ['qty', T_INT]]),
    };
    const T_MAP_SI: SemType = { kind: 'map', key: T_STRING, value: T_INT };
    const T_LIST_INT: SemType = { kind: 'list', elem: T_INT };

    const wf: IrWorkflow = {
      name: 'summarize_item',
      isPub: true,
      params: [
        { name: 'item', type: T_ITEM, span: Z },
        { name: 'status', type: T_STATUS, span: Z },
        { name: 'nums', type: T_LIST_INT, span: Z },
      ],
      returnType: T_INT,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        {
          kind: 'wf_let',
          name: 'mp',
          value: { kind: 'map_of', entries: [{ key: field(loc('item', T_ITEM), 'sku', T_STRING), value: field(loc('item', T_ITEM), 'qty', T_INT), span: Z }], keyType: T_STRING, valType: T_INT, type: T_MAP_SI, span: Z },
          type: T_MAP_SI,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'pos',
          value: { kind: 'list_comp', expr: loc('x', T_INT), item: 'x', itemType: T_INT, iter: loc('nums', T_LIST_INT), where: bin('>', loc('x', T_INT), intLit(0)), type: T_LIST_INT, span: Z },
          type: T_LIST_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 's',
          value: { kind: 'combinator', combinator: 'list_fold', list: loc('pos', T_LIST_INT), elemType: T_INT, init: intLit(0), accParam: 'acc', accType: T_INT, itemParam: 'x', body: bin('+', loc('acc', T_INT), loc('x', T_INT), T_INT), type: T_INT, span: Z },
          type: T_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'bonus',
          value: {
            kind: 'match',
            byPriority: false,
            scrutinee: loc('status', T_STATUS),
            arms: [
              { pattern: { kind: 'variant', targetKind: 'enum', typeName: 'OrderStatus', variantName: 'paid', args: [], argTypes: [], type: T_STATUS, span: Z }, expr: intLit(10), span: Z },
              { pattern: { kind: 'wildcard', type: T_STATUS, span: Z }, expr: intLit(0), span: Z },
            ],
            type: T_INT,
            span: Z,
          },
          type: T_INT,
          span: Z,
        },
        { kind: 'wf_return', value: bin('+', bin('+', loc('s', T_INT), loc('bonus', T_INT), T_INT), { kind: 'builtin', name: 'len', args: [loc('mp', T_MAP_SI)], type: T_INT, span: Z }, T_INT), span: Z },
      ],
      span: Z,
    };

    const standalone = emitPythonWorkflowModule('orders', [wf]);
    expect(standalone).toContain('OrderStatus = Literal["pending", "paid"]');
    expect(standalone).toContain('class LineItem:');
    expect(standalone).not.toContain('item: dict[str, Any]');

    const imported = emitPythonWorkflowModule('orders', [wf], { importTypesFrom: 'orders_types' });
    expect(imported).toContain('from orders_types import LineItem, OrderStatus');
    expect(imported).not.toContain('class LineItem:');

    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-py-1b-'));
    try {
      writeFileSync(
        join(dir, 'orders_types.py'),
        'from dataclasses import dataclass\nfrom typing import Literal\nOrderStatus = Literal["pending", "paid"]\n@dataclass(frozen=True)\nclass LineItem:\n    sku: str\n    qty: int\n',
        'utf8',
      );
      const wfPath = join(dir, 'orders_workflows.py');
      writeFileSync(wfPath, imported, 'utf8');
      const compileRes = spawnSync('python3', ['-m', 'py_compile', wfPath], { encoding: 'utf8' });
      if (compileRes.status !== 0) throw new Error(`py_compile failed:\n${compileRes.stderr}\n${imported}`);
      const runRes = spawnSync(
        'python3',
        ['-c', 'import asyncio; from orders_types import LineItem; from orders_workflows import run_summarize_item; res = asyncio.run(run_summarize_item(object(), LineItem("a", 2), "paid", [-1, 3, 4])); assert res.status == "ok" and res.value == 18, res; print("PY_1B_OK")'],
        { cwd: dir, encoding: 'utf8' },
      );
      if (runRes.status !== 0) throw new Error(`python3 failed:\n${runRes.stderr}\n${imported}`);
      expect(runRes.stdout.trim()).toBe('PY_1B_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test('Wave 1B Rust: preamble, UTF-8 len, map has, typed None, 1-tuple, recursive recordShapeKey, match, map_of, importTypesFrom', () => {
    const T_LIST_INT: SemType = { kind: 'list', elem: T_INT };
    const T_LIST_STR: SemType = { kind: 'list', elem: T_STRING };
    const T_OPT_INT: SemType = { kind: 'option', elem: T_INT };
    const T_MAP_SI: SemType = { kind: 'map', key: T_STRING, value: T_INT };
    const T_TUP1: SemType = { kind: 'tuple', elems: [T_INT] };
    const T_REC_INTS: SemType = { kind: 'record', fields: new Map<string, SemType>([['items', T_LIST_INT]]) };
    const T_REC_STRS: SemType = { kind: 'record', fields: new Map<string, SemType>([['items', T_LIST_STR]]) };
    const T_STATUS: SemType = { kind: 'enum', area: 'orders', name: 'OrderStatus', members: ['pending', 'paid'] };

    const wf: IrWorkflow = {
      name: 'audit_rs_1b',
      isPub: true,
      params: [
        { name: 'a', type: T_REC_INTS, span: Z },
        { name: 'b', type: T_REC_STRS, span: Z },
        { name: 'st', type: T_STATUS, span: Z },
        { name: 'label', type: T_STRING, span: Z },
      ],
      returnType: T_TUP1,
      requires: [],
      refuses: [],
      ensures: [],
      body: [
        { kind: 'wf_let', name: 'char_len', value: { kind: 'builtin', name: 'len', args: [loc('label', T_STRING)], type: T_INT, span: Z }, type: T_INT, span: Z },
        { kind: 'wf_let', name: 'mp', value: { kind: 'map_of', entries: [{ key: strLit('k'), value: intLit(1), span: Z }], keyType: T_STRING, valType: T_INT, type: T_MAP_SI, span: Z }, type: T_MAP_SI, span: Z },
        { kind: 'wf_let', name: 'has_k', value: { kind: 'builtin', name: 'has', args: [loc('mp', T_MAP_SI), strLit('k')], type: T_BOOL, span: Z }, type: T_BOOL, span: Z },
        { kind: 'wf_let', name: 'empty_opt', value: { kind: 'none', type: T_OPT_INT, span: Z }, type: T_OPT_INT, span: Z },
        {
          kind: 'wf_let',
          name: 'bonus',
          value: {
            kind: 'match',
            byPriority: false,
            scrutinee: loc('st', T_STATUS),
            arms: [
              { pattern: { kind: 'variant', targetKind: 'enum', typeName: 'OrderStatus', variantName: 'paid', args: [], argTypes: [], type: T_STATUS, span: Z }, expr: intLit(5), span: Z },
              { pattern: { kind: 'wildcard', type: T_STATUS, span: Z }, expr: intLit(0), span: Z },
            ],
            type: T_INT,
            span: Z,
          },
          type: T_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'extra',
          value: { kind: 'if', cond: loc('has_k', T_BOOL), thenExpr: intLit(1), elseExpr: intLit(0), type: T_INT, span: Z },
          type: T_INT,
          span: Z,
        },
        {
          kind: 'wf_let',
          name: 'opt_add',
          value: { kind: 'if', cond: { kind: 'builtin', name: 'is_none', args: [loc('empty_opt', T_OPT_INT)], type: T_BOOL, span: Z }, thenExpr: intLit(10), elseExpr: intLit(0), type: T_INT, span: Z },
          type: T_INT,
          span: Z,
        },
        {
          kind: 'wf_return',
          value: {
            kind: 'tuple_lit',
            elements: [bin('+', bin('+', loc('char_len', T_INT), loc('bonus', T_INT), T_INT), bin('+', loc('extra', T_INT), loc('opt_add', T_INT), T_INT), T_INT)],
            elemTypes: [T_INT],
            type: T_TUP1,
            span: Z,
          },
          span: Z,
        },
      ],
      span: Z,
    };

    const wfCode = emitRustWorkflowModule('orders', [wf]);
    expect(wfCode).toContain('#![forbid(unsafe_code)]');
    expect(wfCode).toContain('chars().count()');
    expect(wfCode).toContain('contains_key(');
    expect(wfCode).toContain('Option::<i64>::None');
    expect(wfCode).toContain('pub enum OrderStatus');
    expect(wfCode).toContain('AuditRs1bRecord1');
    expect(wfCode).toContain('AuditRs1bRecord2');

    const withUse = emitRustWorkflowModule('orders', [wf], { importTypesFrom: 'crate::orders_types' });
    expect(withUse).toContain('use crate::orders_types::*;');
    expect(withUse).not.toContain('pub enum OrderStatus');

    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-rs-1b-'));
    try {
      const mainRs = `${wfCode}
struct NoDeps;
impl AuditRs1bDeps for NoDeps {}

fn main() {
    let mut d = NoDeps;
    let out = run_audit_rs_1b(&mut d, AuditRs1bInput {
        a: AuditRs1bRecord1 { items: vec![1, 2] },
        b: AuditRs1bRecord2 { items: vec!["x".to_string()] },
        st: OrderStatus::Paid,
        label: "café".to_string(),
    });
    // len("café") = 4 (UTF-8 chars, not 5 bytes) + paid(5) + has_k(1) + is_none(10) = 20
    assert_eq!(out, WorkflowOutcome::Ok((20_i64,)));
    println!("RUST_1B_OK");
}
`;
      const rsPath = join(dir, 'main.rs');
      const binPath = join(dir, 'wf1b_bin');
      writeFileSync(rsPath, mainRs, 'utf8');
      const compileRes = spawnSync('rustc', ['--edition', '2024', '-D', 'warnings', rsPath, '-o', binPath], {
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: '/tmp' },
      });
      if (compileRes.status !== 0) throw new Error(`rustc failed:\n${compileRes.stderr}\n${wfCode}`);
      const runRes = spawnSync(binPath, [], { encoding: 'utf8', env: { ...process.env, TMPDIR: '/tmp' } });
      expect(runRes.status).toBe(0);
      expect(runRes.stdout.trim()).toBe('RUST_1B_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('Wave 2 TS & JS family emitters auto-emit workflows only for areas declaring workflow blocks', () => {
    const plainSrc = `canon 1.0
area plain
pub rule add_one(x: Int) -> Int because "Simple pure helper." = x + 1
`;
    const wfSrc = `canon 1.0
area wf_orders
state {
  balance: Int = 100,
}
query get_balance() -> Int because "Read current balance." {
  return state.balance
}
action mark_paid(amount: Int) because "Debit balance." {
  requires state.balance >= amount
  state.balance := state.balance - amount
}
port CardGateway because "Payment gateway." {
  @idempotent
  op charge(idempotency_key: Int, amount: Int) -> Result<Int, String>
    requires amount > 0
    because "Charge card."
}
pub workflow checkout(order_id: Int, amount: Int) -> Result<Int, String>
  requires amount > 0
  refuse when amount > 10000 with "limit_exceeded" because "Reject charges above cap."
  ensures res => is_ok(res) or is_err(res)
  because "Charge card then mark paid."
{
  step bal = get_balance()
  if bal >= amount {
    step rcpt = CardGateway.charge(order_id, amount)
    if is_ok(rcpt) {
      step mark_paid(amount)
      return rcpt
    } else {
      return err("declined")
    }
  } else {
    return err("insufficient")
  }
}
`;
    const p1 = parse(plainSrc, 'plain.canon', { checkFileName: false });
    const p2 = parse(wfSrc, 'wf_orders.canon', { checkFileName: false });
    expect(p1.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(p2.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([
      { file: 'plain.canon', ast: p1.ast! } as CheckedFileInput,
      { file: 'wf_orders.canon', ast: p2.ast! } as CheckedFileInput,
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const tsOut = emitWithRegistry(checked.program, new EmitterRegistry().register(tsFamilyEmitter), { targets: ['ts'] });
    const tsPaths = tsOut[0]!.files.map(f => f.path);
    expect(tsPaths).toContain('wf_orders.workflows.canon.ts');
    expect(tsPaths).not.toContain('plain.workflows.canon.ts');
    const tsWfFile = tsOut[0]!.files.find(f => f.path === 'wf_orders.workflows.canon.ts')!;
    expect(tsWfFile.content).toContain('runCheckout');
    expect(tsWfFile.content).toContain('CanonResult');

    // Verify JS emitter produces ESM + JSDoc .workflows.canon.js and omits plain.workflows.canon.js
    const jsBundle = buildEmitterProgramBundle(checked.program, undefined, 'js');
    const jsFiles = jsFamilyEmitter.emitProgram!({ bundle: jsBundle });
    const jsPaths = jsFiles.map(f => f.path);
    expect(jsPaths).toContain('wf_orders.workflows.canon.js');
    expect(jsPaths).not.toContain('plain.workflows.canon.js');

    const dir = mkdtempSync(join(tmpdir(), 'canon-wf-js-fam-'));
    try {
      for (const f of jsFiles) writeFileSync(join(dir, f.path), f.content, 'utf8');
      const tscBin = process.env.TSC_BIN ?? join(process.cwd(), 'node_modules/typescript/bin/tsc');
      if (existsSync(tscBin)) {
        const res = spawnSync(
          'node',
          [tscBin, '--allowJs', '--checkJs', '--strict', '--noEmit', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', join(dir, 'wf_orders.workflows.canon.js')],
          { encoding: 'utf8' },
        );
        if (res.status !== 0) {
          throw new Error(`checkJs failed on emitted JS workflow:\n${res.stdout}\n${res.stderr}`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
