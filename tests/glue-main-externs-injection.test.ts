import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkProgram, parse, type SourceFileInput } from '../src/core/index.ts';
import { compileTsFamily } from '../src/targets/ts/family.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';

function parseAndCheck(files: readonly SourceFileInput[]) {
  const checked = [];
  const diags = [];
  for (const f of files) {
    const p = parse(f.content, f.path);
    diags.push(...p.diagnostics);
    if (p.ast !== null) checked.push({ file: f.path, ast: p.ast });
  }
  const res = checkProgram(checked);
  diags.push(...res.diagnostics);
  return { program: res.program, diagnostics: diags };
}

function writeFiles(dir: string, files: readonly { readonly path: string; readonly content: string }[]): void {
  for (const f of files) {
    const full = join(dir, f.path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, f.content, 'utf8');
  }
}

const RATES_SPEC = `canon 1.0
area rates

pub extern fn lookup_bps(tier: Int) -> Int
  requires tier >= 0
  ensures result >= 0
  because "Host supplies basis-point table."

pub rule apply_bps(amount: Int, tier: Int) -> Int
  because "Computes fee using external basis points."
  = (amount * lookup_bps(tier)) div 10000
`;

const QUOTES_SPEC = `canon 1.0
area quotes
use rates::{ apply_bps }

pub rule quote_fee(amount: Int, tier: Int) -> Int
  because "Cross-area wrapper calling an extern-backed helper."
  = apply_bps(amount, tier)

pub rule pure_identity(amount: Int) -> Int
  because "Pure rule with zero extern reachability."
  = amount
`;

const BILLING_SPEC = `canon 1.0
area billing

pub extern fn calc_tax(amount: Int) -> Int
  requires amount >= 0
  ensures result >= 0
  because "Host supplies deterministic tax calculation."

pub type RawBytes = Bytes codec with { bytes_encoding: "raw" }

pub extern fn echo_bytes(payload: Bytes) -> Bytes
  ensures byte_len(result) == byte_len(payload)
  because "Host transforms or echoes wire base64 bytes."

pub extern fn echo_raw_bytes(payload: RawBytes) -> RawBytes
  ensures byte_len(result) == byte_len(payload)
  because "Host transforms or echoes raw bytes."

pub extern fn scale_dec(v: Decimal(18, 6), factor: Decimal(18, 6)) -> Decimal(18, 6)
  because "Host applies exact decimal scaling."

pub rule total_with_tax(amount: Int) -> Int
  because "Adds tax to subtotal."
  = amount + calc_tax(amount)

pub rule pure_double(amount: Int) -> Int
  because "Pure rule with zero extern dependencies."
  = amount * 2

pub rule roundtrip_bytes(payload: Bytes) -> Bytes
  because "Passes bytes through guarded extern."
  = echo_bytes(payload)

pub rule scaled_price(v: Decimal(18, 6), factor: Decimal(18, 6)) -> Decimal(18, 6)
  because "Scales decimal via guarded extern."
  = scale_dec(v, factor)

pub record InvoiceRec {
  id: String
  amount: Int
  tax: Int
}

pub view PublicInvoice of InvoiceRec
  because "Redacts tax when extern tax exceeds threshold."
{
  keep id, amount
  redact tax when calc_tax(self.amount) <= 100
}
`;

const LEDGER_SPEC = `canon 1.0
area ledger

pub extern fn calc_fee(amount: Int) -> Int
  requires amount >= 0
  ensures result >= 0
  because "Host supplies deterministic ledger fee."

entity LedgerEntry bound 8 {
  key id: String
  amount: Int
  fee: Int
}

state {
  total_fees: Int = 0
}

pub query preview_fee(amount: Int) -> Int
  because "Computes fee without mutating state."
{
  return calc_fee(amount)
}

pub action record_entry(id: String, amount: Int)
  because "Computes fee via extern and records entry atomically."
{
  let fee = calc_fee(amount)
  let entry = create LedgerEntry { id: id, amount: amount, fee: fee }
  state.total_fees := state.total_fees + fee
}
`;

const PURE_SPEC = `canon 1.0
area pure_only

entity Note bound 4 {
  key id: String
  body: String
}

pub rule add_one(n: Int) -> Int
  because "Pure arithmetic."
  = n + 1

pub action save_note(id: String, body: String)
  because "Pure store write."
{
  let note = create Note { id: id, body: body }
}
`;

describe('PR #10 Part 1B: Main TS & Python app/store externs injection', () => {
  test('backward compatibility: pure zero-extern areas emit unchanged signatures', () => {
    const checked = parseAndCheck([{ path: 'pure_only.canon', content: PURE_SPEC }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const tsFiles = compileTsFamily(checked.program, { features: ['app', 'store'], codegen: { split: ['types', 'rules', 'machine'] } });
    const tsRules = tsFiles.find(f => f.path.includes('pure_only.rules.'))!.content;
    const tsInMem = tsFiles.find(f => f.path.includes('pure_only.inmemory.'))!.content;
    const tsCmds = tsFiles.find(f => f.path.includes('pure_only.commands.'))!.content;
    expect(tsRules).not.toContain('Externs');
    expect(tsRules).not.toContain('createPureOnlyRules');
    expect(tsRules).toContain('export function add_one(n: number): number');
    expect(tsInMem).not.toContain('Externs');
    expect(tsInMem).toContain('constructor()');
    expect(tsCmds).not.toContain('externs');

    const pyFiles = compilePythonFamily(checked.program, { features: ['app', 'store'] });
    const pyApp = pyFiles.find(f => f.path.includes('pure_only_contract.py'))!.content;
    const pyInMem = pyFiles.find(f => f.path.includes('pure_only_inmemory_canon.py'))!.content;
    expect(pyApp).not.toContain('Externs');
    expect(pyApp).not.toContain('bind_pure_only_app');
    expect(pyInMem).not.toContain('externs:');
  });

  test('TS app & store: rules, views, cross-area externs, Bytes copy, Decimal, and rollback on E506 (tsc --strict --declaration)', () => {
    const checked = parseAndCheck([
      { path: 'rates.canon', content: RATES_SPEC },
      { path: 'quotes.canon', content: QUOTES_SPEC },
      { path: 'billing.canon', content: BILLING_SPEC },
      { path: 'ledger.canon', content: LEDGER_SPEC },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const tsFiles = compileTsFamily(checked.program, { features: ['app', 'store'], codegen: { split: ['types', 'rules', 'machine'] } });

    // Zero host provider imports in generated main app/store modules.
    for (const f of tsFiles) {
      expect(f.content).not.toMatch(/^import\b.*["'](?:node:|bun:)/m);
    }

    const dir = mkdtempSync(join(tmpdir(), 'canon-p10-ts-'));
    try {
      writeFiles(dir, tsFiles);
      const harnessPath = join(dir, 'harness.ts');
      writeFileSync(
        harnessPath,
        `
import { total_with_tax, pure_double, roundtrip_bytes, scaled_price, createBillingRules } from './billing.rules.gen.ts';
import { project_PublicInvoice } from './billing.types.gen.ts';
import { quote_fee, pure_identity, createQuotesRules } from './quotes.rules.gen.ts';
import { InMemoryLedgerStorePort } from './ledger.inmemory.canon.ts';
import { previewFee, recordEntry } from './ledger.commands.canon.ts';

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}

let taxMode: 'ok' | 'neg' = 'ok';
let heldBytes: Uint8Array | null = null;
const billingRaw = {
  calcTax(amount: bigint): bigint {
    return taxMode === 'neg' ? -5n : amount / 10n;
  },
  echoBytes(payload: string): string {
    return payload;
  },
  echoRawBytes(payload: Uint8Array): Uint8Array {
    heldBytes = payload;
    return payload;
  },
  scaleDec(v: string, f: string): string {
    return (Number(v) * Number(f)).toFixed(6);
  },
};

// Pure rule stays pure.
assert(pure_double(21) === 42, 'pure_double');
assert(pure_identity(99) === 99, 'pure_identity');

// Direct rule call wraps & enforces E506 contracts.
assert(total_with_tax(100, billingRaw) === 110, 'total_with_tax direct');
taxMode = 'neg';
let sawE506 = false;
try { total_with_tax(100, billingRaw); } catch (e) { sawE506 = (e as { code?: string }).code === 'E506'; }
assert(sawE506, 'direct caller must receive E506 on postcondition violation');
taxMode = 'ok';

// Factory wraps once & exposes domain-only parameter lists.
const bRules = createBillingRules(billingRaw);
assert(bRules.total_with_tax(200) === 220, 'bound total_with_tax');
assert(bRules.pure_double(5) === 10, 'bound pure_double');

// Defensive Bytes copy via generated guarded extern wrapper + wire base64 roundtrip.
const inputBuf = new Uint8Array([1, 2, 3]);
const b64In = btoa(String.fromCharCode(...inputBuf));
const b64Out = roundtrip_bytes(b64In, billingRaw);
assert(b64Out === b64In, 'roundtrip_bytes wire base64');
import { createGuardedBillingExterns } from './billing.externs.canon.ts';
const guardedB = createGuardedBillingExterns(billingRaw);
const outBuf = guardedB.echoRawBytes(inputBuf);
inputBuf[0] = 99;
assert(outBuf[0] === 1 && heldBytes !== null && heldBytes[0] === 1, 'input bytes defensively copied');
outBuf[1] = 88;
assert(heldBytes !== null && heldBytes[1] === 2, 'return bytes defensively copied');

// Decimal precision roundtrip.
assert(scaled_price('12.500000', '2.000000', billingRaw) === '25.000000', 'scaled_price decimal');

// View using extern redact clause.
const vLow = project_PublicInvoice({ id: 'i1', amount: 500, tax: 50 }, billingRaw);
const vHigh = project_PublicInvoice({ id: 'i2', amount: 2000, tax: 200 }, billingRaw);
assert(vLow.tax === 50 && vHigh.tax === null, 'view extern redaction');

// Cross-area uses extern helper (quotes has zero local externs).
const ratesRaw = { lookupBps(tier: bigint): bigint { return tier === 1n ? 250n : 500n; } };
assert(quote_fee(10000, 1, ratesRaw) === 250, 'cross-area quote_fee');
const qRules = createQuotesRules(ratesRaw);
assert(qRules.quote_fee(10000, 2) === 500, 'bound cross-area quote_fee');

// StorePort: wraps once at construction, rolls back completely on E506 postcondition failure.
let feeMode: 'ok' | 'bad' = 'ok';
const ledgerStore = new InMemoryLedgerStorePort({
  externs: {
    calcFee(amount: bigint): bigint {
      return feeMode === 'bad' ? -1n : amount / 20n;
    },
  },
});
async function runStore(): Promise<void> {
  assert((await previewFee(ledgerStore, 1000n)) === 50n, 'previewFee');
  await recordEntry(ledgerStore, 'e1', 1000n);
  assert(ledgerStore.snapshot().LedgerEntry.length === 1 && ledgerStore.snapshot().state.total_fees === 50n, 'committed e1');
  feeMode = 'bad';
  let storeE506 = false;
  try { await recordEntry(ledgerStore, 'e2', 2000n); } catch (e) { storeE506 = (e as { code?: string }).code === 'E506'; }
  assert(storeE506, 'store action must throw E506 on extern postcondition failure');
  const snap = ledgerStore.snapshot();
  assert(snap.LedgerEntry.length === 1 && snap.state.total_fees === 50n, 'store must remain unmodified after E506 abort');
}
runStore().then(() => console.log('TS_OK'));
`,
      );

      const tscRes = execFileSync(
        process.execPath,
        [
          join(process.cwd(), 'node_modules/typescript/bin/tsc'),
          '--noEmit',
          '--strict',
          '--declaration',
          '--module',
          'NodeNext',
          '--moduleResolution',
          'NodeNext',
          '--target',
          'ES2022',
          '--allowImportingTsExtensions',
          '--rewriteRelativeImportExtensions',
          harnessPath,
        ],
        { cwd: dir, encoding: 'utf8' },
      );
      void tscRes;

      const out = execFileSync(process.execPath, [harnessPath], { cwd: dir, encoding: 'utf8' }).trim();
      expect(out).toBe('TS_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python app & store: rules, views, cross-area externs, Bytes copy, Decimal, and rollback on E506', () => {
    const checked = parseAndCheck([
      { path: 'rates.canon', content: RATES_SPEC },
      { path: 'quotes.canon', content: QUOTES_SPEC },
      { path: 'billing.canon', content: BILLING_SPEC },
      { path: 'ledger.canon', content: LEDGER_SPEC },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const pyFiles = compilePythonFamily(checked.program, { features: ['app', 'store'] });
    const pyBin = process.env.CANON_PYTHON ?? 'python3';
    const dir = mkdtempSync(join(tmpdir(), 'canon-p10-py-'));
    try {
      writeFiles(dir, pyFiles);
      const harnessPath = join(dir, 'run_py.py');
      writeFileSync(
        harnessPath,
        `
import asyncio
from decimal import Decimal
import billing_contract as bc
from billing_externs_canon import CanonExternContractError
import quotes_contract as qc
from ledger_inmemory_canon import InMemoryLedgerStorePort
from ledger_commands_canon import preview_fee, record_entry
from ledger_externs_canon import CanonExternContractError as LedgerExtErr

class BillingImpl:
    def __init__(self):
        self.neg = False
    def calc_tax(self, amount: int) -> int:
        return -5 if self.neg else amount // 10
    def echo_bytes(self, payload: bytes) -> bytes:
        assert isinstance(payload, bytes)
        return bytes(payload)
    def echo_raw_bytes(self, payload: bytes) -> bytes:
        assert isinstance(payload, bytes)
        return bytes(payload)
    def scale_dec(self, v: Decimal, factor: Decimal) -> Decimal:
        return (v * factor).quantize(Decimal("0.000001"))

b_impl = BillingImpl()
assert bc.pure_double(21) == 42
assert qc.pure_identity(99) == 99
assert bc.total_with_tax(100, b_impl) == 110

b_impl.neg = True
saw_e506 = False
try:
    bc.total_with_tax(100, b_impl)
except CanonExternContractError as exc:
    saw_e506 = exc.code == "E506"
assert saw_e506
b_impl.neg = False

bound_b = bc.bind_billing_app(b_impl)
assert bound_b.total_with_tax(200) == 220
assert bound_b.pure_double(5) == 10

import base64
b64 = base64.b64encode(bytes([1, 2, 3])).decode("ascii")
assert bc.roundtrip_bytes(b64, b_impl) == b64
assert bc.scaled_price("12.500000", "2.000000", b_impl) == "25.000000"

class RatesImpl:
    def lookup_bps(self, tier: int) -> int:
        return 250 if tier == 1 else 500

r_impl = RatesImpl()
assert qc.quote_fee(10000, 1, r_impl) == 250
bound_q = qc.bind_quotes_app(r_impl)
assert bound_q.quote_fee(10000, 2) == 500

class LedgerImpl:
    def __init__(self):
        self.bad = False
    def calc_fee(self, amount: int) -> int:
        return -1 if self.bad else amount // 20

async def main():
    l_impl = LedgerImpl()
    store = InMemoryLedgerStorePort(externs=l_impl)
    assert await preview_fee(store, 1000) == 50
    await record_entry(store, "e1", 1000)
    snap = store.snapshot()
    assert len(snap["tables"]["LedgerEntry"]) == 1 and snap["state"].total_fees == 50
    l_impl.bad = True
    saw_store_e506 = False
    try:
        await record_entry(store, "e2", 2000)
    except LedgerExtErr as exc:
        saw_store_e506 = exc.code == "E506"
    assert saw_store_e506
    snap2 = store.snapshot()
    assert len(snap2["tables"]["LedgerEntry"]) == 1 and snap2["state"].total_fees == 50

asyncio.run(main())
print("PY_OK")
`,
      );
      const out = execFileSync(pyBin, [harnessPath], { cwd: dir, encoding: 'utf8' }).trim();
      expect(out).toBe('PY_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
