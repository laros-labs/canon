import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { executeVerifiedAdapterStep } from '../src/core/adapter-step.ts';
import { HandleTable } from '../src/core/adapter.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { parse } from '../src/core/parser.ts';
import { analyzeTsHygiene, generateOracleCode, generateTsAdapterProgram } from '../src/targets/ts/index.ts';

function compileSpec(files: readonly { file: string; source: string }[]) {
  const inputs = files.map(f => ({ file: f.file, parsed: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = inputs.flatMap(i => i.parsed.diagnostics);
  const valid = inputs.filter(i => i.parsed.ast !== null).map(i => ({ file: i.file, ast: i.parsed.ast! }));
  const checked = checkProgram(valid, { skipRuntimeChecks: true });
  const errs = [...parseDiags, ...checked.diagnostics].filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  return checked.program;
}

function writeEmitted(dir: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function runStrictTsc(dir: string, fileNames: readonly string[]): void {
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        strict: true,
        declaration: true,
        noEmit: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
      },
      include: [...fileNames],
    }),
    'utf8',
  );
  execFileSync('bunx', ['tsc', '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
}

describe('tsAdapterEmitter (general SpecAdapter factory)', () => {
  test('emits strict-clean adapter for unkeyed stateful area with actions, queries, entities, and double replay', async () => {
    const program = compileSpec([
      {
        file: 'cart.canon',
        source: `
canon 1.0
area cart
enum ItemState = pending | reserved | released
entity CartItem bound 8 {
  var state: ItemState = pending
  var qty: Int = 1
}
state {
  var total_qty: Int = 0
}
query get_total() -> Int
  because "Returns the total quantity across all cart items."
{
  return state.total_qty
}
action add_item(qty: Int) -> CartItem
  because "Adds a reserved item with positive quantity to the cart."
{
  requires qty > 0
  let item = create CartItem { state: reserved, qty: qty }
  state.total_qty := state.total_qty + qty
  return item
}
`,
      },
    ]);

    const files = generateTsAdapterProgram(program, { codegen: { int: 'number' } });
    expect(files.map(f => f.path)).toEqual(['cart.adapter.canon.ts']);
    const code = files[0]!.content;
    expect(code).not.toContain('as unknown as');
    expect(code).not.toContain('ghostWitnesses');
    expect(code).toContain('export type CartActionCall =');
    expect(code).toContain('export type CartQueryCall =');
    expect(code).toContain('export interface CartProjectedState');
    expect(code).toContain('export function createCartSpecAdapter');
    expect(code).toContain('export async function replayTraceTwice');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-t4-unkeyed-'));
    try {
      writeEmitted(tmp, files);
      const harness = `
import { createCartSpecAdapter, replayTraceTwice, type EntityHandle } from './cart.adapter.canon.ts';

interface Driver { items: Map<string, { state: 'pending' | 'reserved' | 'released'; qty: number }>; nextId: number; total_qty: number; tornDown: boolean; }

export async function run() {
  const drivers: Driver[] = [];
  const adapter = createCartSpecAdapter<Driver>({
    name: 'cart-mem',
    init() {
      const d: Driver = { items: new Map(), nextId: 1, total_qty: 0, tornDown: false };
      drivers.push(d);
      return d;
    },
    actions: {
      add_item(driver, args, handles) {
        const realId = 'item-' + String(driver.nextId++);
        driver.items.set(realId, { state: 'reserved', qty: args.qty });
        driver.total_qty += args.qty;
        return handles.created('CartItem', realId);
      },
    },
    queries: {
      get_total(driver) {
        return driver.total_qty;
      },
    },
    project(driver, handles) {
      const map = new Map<EntityHandle<'CartItem'>, { state: 'pending' | 'reserved' | 'released'; qty: number }>();
      for (const [rid, row] of driver.items) {
        const h = handles.toSpec('CartItem', rid) as EntityHandle<'CartItem'> | undefined;
        if (h !== undefined) map.set(h, { ...row });
      }
      return { entities: { CartItem: map }, state: { total_qty: driver.total_qty } };
    },
    teardown(driver) {
      driver.tornDown = true;
    },
    capabilities: { concurrency: true },
  });

  const replay = await replayTraceTwice(adapter, [
    { action: 'add_item', args: { qty: 2 } },
    { action: 'add_item', args: { qty: 5 } },
  ], 42);
  const queryOut = adapter.query ? await adapter.query(drivers[0]!, { query: 'get_total', args: {} }, { toReal: h => h, toSpec: () => undefined }) : undefined;
  return {
    matches: replay.matches,
    caps: adapter.capabilities,
    tornDownCount: drivers.filter(d => d.tornDown).length,
    total: replay.first.projection.state.total_qty,
    queryOut,
  };
}
`;
      writeFileSync(join(tmp, 'harness.ts'), harness, 'utf8');
      runStrictTsc(tmp, ['cart.adapter.canon.ts', 'harness.ts']);
      const mod = await import(pathToFileURL(join(tmp, 'harness.ts')).href);
      const res = await mod.run();
      expect(res.matches).toBe(true);
      expect(res.caps).toEqual({ concurrency: true, hydrate: false, query: true });
      expect(res.tornDownCount).toBe(2);
      expect(res.total).toBe(7);
      expect(res.queryOut).toEqual({ query: 'get_total', result: 7 });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('requires ghostWitnesses iff area has ghost entity or ghost state fields', async () => {
    const program = compileSpec([
      {
        file: 'ledger.canon',
        source: `
canon 1.0
area ledger
entity Entry bound 8 {
  var amount: Int = 0
  ghost var seen_by_audit: Bool = false
}
state {
  var count: Int = 0
  ghost var last_reason: String = ""
}
action log_entry(amount: Int) -> Entry
  because "Logs an entry and updates audit ghost state."
{
  let e = create Entry { amount: amount, seen_by_audit: true }
  state.count := state.count + 1
  state.last_reason := "ok"
  return e
}
`,
      },
    ]);

    const files = generateTsAdapterProgram(program, { codegen: { int: 'number' } });
    const code = files[0]!.content;
    expect(code).toContain('export interface LedgerGhostWitnesses');
    expect(code).toContain('readonly ghostWitnesses: LedgerGhostWitnesses<Driver, RawAudit>;');
    expect(code).toContain('readEntryGhost(');
    expect(code).toContain('readStateGhost(');
    expect(code).not.toContain('as unknown as');

    const tmp = mkdtempSync(join(tmpdir(), 'canon-t4-ghost-'));
    try {
      writeEmitted(tmp, files);
      const harness = `
import { createLedgerSpecAdapter, replayTraceTwice, type EntityHandle } from './ledger.adapter.canon.ts';

interface Db { entries: Map<string, { amount: number }>; count: number; }
interface Audit { reason: string; }

export async function run() {
  const adapter = createLedgerSpecAdapter<Db, Audit>({
    init: () => ({ entries: new Map(), count: 0 }),
    actions: {
      log_entry(db, args, handles) {
        const rid = 'e-' + String(db.count + 1);
        db.entries.set(rid, { amount: args.amount });
        db.count += 1;
        return handles.created('Entry', rid);
      },
    },
    project(db, handles) {
      const m = new Map<EntityHandle<'Entry'>, { amount: number }>();
      for (const [rid, row] of db.entries) {
        const h = handles.toSpec('Entry', rid) as EntityHandle<'Entry'> | undefined;
        if (h !== undefined) m.set(h, row);
      }
      return { entities: { Entry: m }, state: { count: db.count } };
    },
    ghostWitnesses: {
      readEntryGhost: () => ({ seen_by_audit: true }),
      readStateGhost: (_state, audit) => ({ last_reason: audit?.reason ?? 'ok' }),
    },
  });
  const res = await replayTraceTwice(adapter, [{ action: 'log_entry', args: { amount: 10 } }]);
  const firstEntry = [...res.first.projection.entities.Entry.values()][0];
  return { matches: res.matches, firstEntry, state: res.first.projection.state };
}
`;
      writeFileSync(join(tmp, 'harness.ts'), harness, 'utf8');
      runStrictTsc(tmp, ['ledger.adapter.canon.ts', 'harness.ts']);
      const mod = await import(pathToFileURL(join(tmp, 'harness.ts')).href);
      const res = await mod.run();
      expect(res.matches).toBe(true);
      expect(res.firstEntry).toEqual({ amount: 10, seen_by_audit: true });
      expect(res.state).toEqual({ count: 1, last_reason: 'ok' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('executes fallible (! Err) action and hydrate with InitHandles against real generated oracle', async () => {
    const program = compileSpec([
      {
        file: 'wallet.canon',
        source: `
canon 1.0
area wallet
enum WalletErr = insufficient_funds
enum CoinStatus = coin_active | coin_frozen | coin_closed
entity Wallet bound 4 {
  key id: String
  var balance: Int = 0
  var status: CoinStatus = coin_active
}
action debit(w: Wallet, amount: Int) -> Int ! WalletErr
  because "Debits a wallet balance or refuses with insufficient_funds."
{
  requires amount > 0
  refuse when w.balance < amount => insufficient_funds
  w.balance := w.balance - amount
  return w.balance
}
`,
      },
    ]);
    const area = program.areaOrder[0]!;
    const adapterFiles = generateTsAdapterProgram(program, { codegen: { int: 'number', enum_strip_prefix: true } });
    expect(adapterFiles[0]!.content).toContain('WalletWireCodec');
    expect(adapterFiles[0]!.content).toContain('{ readonly ok: false; readonly value: E }');
    const oracleCode = generateOracleCode(area, program);
    const tmp = mkdtempSync(join(tmpdir(), 'canon-t4-oracle-'));
    try {
      writeEmitted(tmp, adapterFiles);
      symlinkSync(resolve(import.meta.dirname, '..', 'node_modules'), join(tmp, 'node_modules'));
      writeFileSync(join(tmp, 'wallet.oracle.ts'), oracleCode, 'utf8');
      const oracle = await import(pathToFileURL(join(tmp, 'wallet.oracle.ts')).href);
      const factory = await import(pathToFileURL(join(tmp, 'wallet.adapter.canon.ts')).href);
      const adapter = factory.createWalletSpecAdapter({
        init: () => ({ wallets: new Map<string, { id: string; balance: bigint; status: string }>() }),
        hydrate(
          db: { wallets: Map<string, { id: string; balance: bigint; status: string }> },
          st: { entities: { Wallet: ReadonlyMap<string, { id: string; balance: number; status: string }> } },
          handles: { bind(h: string, rid: string): void },
        ) {
          for (const [h, row] of st.entities.Wallet) {
            handles.bind(h, `real-${row.id}`);
            db.wallets.set(`real-${row.id}`, { id: row.id, balance: BigInt(row.balance), status: row.status });
          }
        },
        actions: {
          debit(
            db: { wallets: Map<string, { id: string; balance: bigint; status: string }> },
            args: { w: string; amount: number },
            handles: { toReal(h: string): string },
          ) {
            const row = db.wallets.get(handles.toReal(args.w))!;
            if (Number(row.balance) < args.amount) return { ok: false, value: 'insufficient_funds' };
            row.balance -= BigInt(args.amount);
            return { ok: true, value: Number(row.balance) };
          },
        },
        project(
          db: { wallets: Map<string, { id: string; balance: bigint; status: string }> },
          handles: { toSpec(k: string, rid: string): string | undefined },
        ) {
          const map = new Map();
          for (const [rid, row] of db.wallets) {
            const h = handles.toSpec('Wallet', rid);
            if (h !== undefined) map.set(h, { id: row.id, balance: row.balance, status: row.status });
          }
          return { entities: { Wallet: map }, state: {} };
        },
      });
      const handles = new HandleTable();
      const baseState = oracle.createInitialState();
      const hydratedOracle = {
        ...baseState,
        entities: { Wallet: new Map([['Wallet#1', { id: 'w1', balance: 5n, status: 'coin_active' }]]) },
        nextEntityIds: { Wallet: 2 },
      };
      const db = await adapter.hydrate(hydratedOracle, handles.createInitHandles(hydratedOracle));
      handles.finalizeHydrate(hydratedOracle);
      // Fallible action returning Err must match oracle via ok: false, value: ...
      const stepRes = await executeVerifiedAdapterStep({
        oracle: {
          ...oracle,
          stepAction: (st, call, w) => oracle.stepAction(st, call, w),
          canonEq: (a, b) => {
            const norm = (v: unknown): unknown => {
              if (v !== null && typeof v === 'object' && 'result' in v) {
                const r = (v as { result: unknown }).result;
                if (r !== null && typeof r === 'object' && 'ok' in r && 'value' in r) {
                  const rr = r as { ok: boolean; value: unknown };
                  return { ...(v as object), result: { ok: rr.ok, value: typeof rr.value === 'number' ? BigInt(rr.value) : rr.value } };
                }
              }
              return v;
            };
            return oracle.canonEq(norm(a), norm(b));
          },
        },
        adapter: {
          ...adapter,
          step: async (d, call, h) => {
            const c = call as { action: string; args: { w: string; amount: bigint } };
            return await adapter.step(d, { action: c.action, args: { w: c.args.w, amount: Number(c.args.amount) } }, h);
          },
        },
        driver: db,
        state: hydratedOracle,
        handles,
        call: { action: 'debit', args: { w: 'Wallet#1', amount: 10n } },
        checkProjection: false,
      });
      expect((stepRes.outcome as { result: { ok: boolean; value: unknown } }).result).toEqual({ ok: false, value: 'insufficient_funds' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('contract-dupes-v09 reuse follow-up detectors', () => {
  const SPEC = `
canon 1.0
area orders
binds schema OrderDto for typescript = "../src/bound.ts"::BoundOrderSchema
enum OrderStatus = pending | paid | shipped | cancelled
lattice TrustLevel = untrusted < basic < verified < admin
record OrderDto {
  order_id: String
  customer_id: String
  status: OrderStatus
}
type PaymentEvent =
  | Authorized { amount: Int }
  | Captured { amount: Int }
  | Refunded { amount: Int }
`;

  function runHygiene(files: readonly { path: string; content: string }[], extraToml = '') {
    const parsed = parse(SPEC, 'specs/orders.canon', { checkFileName: false });
    const checked = checkProgram([{ file: 'specs/orders.canon', ast: parsed.ast! }], { skipRuntimeChecks: true });
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toHaveLength(0);
    const config = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[hygiene]
${extraToml}

[hygiene.clones]
generated_type_clones = "warn"
generated_member_clones = "warn"
[codegen.ts]
features = ["app", "validator"]
out_dir = "gen"
file_suffix = ".canon.ts"
`);
    return analyzeTsHygiene({ program: checked.program, config, workspaceRoot: '', files });
  }

  test('detects all 4 follow-up patterns (record/union, enum map/switch, lattice rank/helper, zod schemas)', () => {
    const diags = runHygiene([
      {
        path: 'src/dupes.ts',
        content: `
import { z } from 'zod';

export interface OrderDto {
  readonly order_id: string;
  readonly customer_id: string;
  readonly status: string;
}

export type PaymentEvent =
  | { readonly tag: 'Authorized'; readonly amount: number }
  | { readonly tag: 'Captured'; readonly amount: number }
  | { readonly tag: 'Refunded'; readonly amount: number };

export const STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  paid: 'Paid',
  shipped: 'Shipped',
  cancelled: 'Cancelled',
};

export function statusCode(s: string): string {
  switch (s) {
    case 'pending': return 'P';
    case 'paid': return 'A';
    case 'shipped': return 'S';
    case 'cancelled': return 'C';
    default: return '?';
  }
}

export const TRUST_RANK: Record<string, number> = {
  untrusted: 0,
  basic: 1,
  verified: 2,
  admin: 3,
};

export function joinTrustLevel(a: string, b: string): string {
  return a > b ? a : b;
}

export const OrderDtoSchema = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  status: z.string(),
});

export const OrderStatusSchema = z.enum(['pending', 'paid', 'shipped', 'cancelled']);

export const PaymentEventSchema = z.discriminatedUnion('tag', [
  z.object({ tag: z.literal('Authorized') }),
  z.object({ tag: z.literal('Captured') }),
  z.object({ tag: z.literal('Refunded') }),
]);
`,
      },
    ]);
    const msgs = diags.map(d => `${d.code}:${d.message}`);
    expect(msgs.some(m => m.includes('W525') && m.includes('interface "OrderDto"'))).toBe(true);
    expect(msgs.some(m => m.includes('W525') && m.includes('tagged union "PaymentEvent"'))).toBe(true);
    expect(msgs.some(m => m.includes('W526') && m.includes('Record mapping table "STATUS_LABELS"'))).toBe(true);
    expect(msgs.some(m => m.includes('W526') && m.includes('switch mapping in "statusCode"'))).toBe(true);
    expect(msgs.some(m => m.includes('W526') && m.includes('lattice rank table "TRUST_RANK"'))).toBe(true);
    expect(msgs.some(m => m.includes('W526') && m.includes('lattice helper "joinTrustLevel"'))).toBe(true);
    expect(msgs.some(m => m.includes('W525') && m.includes('Zod object schema "OrderDtoSchema"'))).toBe(true);
    expect(msgs.some(m => m.includes('W525') && m.includes('Zod enum schema "OrderStatusSchema"'))).toBe(true);
    expect(msgs.some(m => m.includes('W525') && m.includes('Zod discriminatedUnion "PaymentEventSchema"'))).toBe(true);
  });

  test('exempts binds schema exports, contract_allowlist entries, and generated suffixes', () => {
    const diags = runHygiene(
      [
        {
          path: 'src/bound.ts',
          content: `
import { z } from 'zod';
export const BoundOrderSchema = z.object({
  order_id: z.string(),
  customer_id: z.string(),
  status: z.string(),
});
`,
        },
        {
          path: 'src/allowed.ts',
          content: `
export interface OrderDto {
  readonly order_id: string;
  readonly customer_id: string;
  readonly status: string;
}
`,
        },
        {
          path: 'other/orders.zod.canon.ts',
          content: `
import { z } from 'zod';
export const OrderStatusSchema = z.enum(['pending', 'paid', 'shipped', 'cancelled']);
`,
        },
      ],
      `contract_allowlist = ["src/allowed.ts::OrderDto|orders::OrderDto"]`,
    );
    expect(diags.filter(d => d.code === 'W525' || d.code === 'W526')).toHaveLength(0);
  });

  test('detects z.enum in ts_zod-only enum-only specs and exempts type-importing enum consumers', () => {
    const enumOnly = parse('canon 1.0\narea flags\nenum FlagState = on | off | paused\n', 'specs/flags.canon', { checkFileName: false });
    const enumChecked = checkProgram([{ file: 'specs/flags.canon', ast: enumOnly.ast! }], { skipRuntimeChecks: true });
    const zodOnlyCfg = parseCanonConfig(`
[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[hygiene.clones]
generated_type_clones = "warn"
generated_member_clones = "warn"
[codegen.ts]
features = ["validator"]
out_dir = "gen"
`);
    const zodDiags = analyzeTsHygiene({
      program: enumChecked.program,
      config: zodOnlyCfg,
      workspaceRoot: '',
      files: [
        { path: 'src/flags.ts', content: `import { z } from 'zod';\nexport const FlagStateSchema = z.enum(['on', 'off', 'paused']);\n` },
      ],
    });
    expect(zodDiags.some(d => d.code === 'W525' && d.message.includes('FlagStateSchema'))).toBe(true);

    const cleanConsumer = runHygiene([
      {
        path: 'src/consumer.ts',
        content: `
import type { OrderStatus } from '../gen/orders.canon.ts';
export const LABELS: Record<OrderStatus, string> = {
  pending: 'P',
  paid: 'A',
  shipped: 'S',
  cancelled: 'C',
};
export function labelOf(s: OrderStatus): string {
  switch (s) {
    case 'pending': return 'P';
    case 'paid': return 'A';
    case 'shipped': return 'S';
    case 'cancelled': return 'C';
  }
}
`,
      },
    ]);
    expect(cleanConsumer.filter(d => d.code === 'W526')).toHaveLength(0);
  });
});
