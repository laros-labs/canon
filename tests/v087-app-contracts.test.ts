import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc');

function runCanon(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

describe('0.8.7 Generated Application Contracts (ts-app & python-app) and Multi-Target Bindings', () => {
  test('codegen ts-app & py-app compile strictly, enforce wire codecs + refinements, dispatch handlers, and run pure decisions & immutable transitions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-app-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'gen'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "camel"
int = "number"
option = "null"
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/billing.canon'),
        `canon 0.8
area billing
  codec with { enum_variants: { free: "FREE", pro: "PRO" } }

enum Tier = free | pro
type Cents = Int where self >= 0
type Pin = String(len: 1..6, alphabet: digits)

record Invoice {
  account_id: String,
  total_cents: Cents,
  pin_code: Option<Pin>,
}

state {
  settled_total: Int = 0,
}

rule tier_fee(tier: Tier, amt: Cents) -> Int by priority
  because "Free pays 10% fee; Pro pays 0 fee."
{
  when tier == pro => 0
  otherwise => amt div 10
}

action charge(inv: Invoice) -> Int ! String
  because "Charges valid non-zero invoices."
{
  refuse when inv.total_cents == 0 => "zero_invoice"
  state.settled_total := state.settled_total + inv.total_cents
  return next(state.settled_total)
}

query total_settled() -> Int
  because "Reads accumulated total."
{
  return state.settled_total
}

invariant non_negative_settled
  because "Total settled is always non-negative."
{
  state.settled_total >= 0
}
`,
        'utf8',
      );

      // 1. CLI list-targets shows unified Option A targets (ts, python, json-schema)
      const listRes = runCanon(dir, ['codegen', '--list-targets']);
      expect(listRes.status).toBe(0);
      expect(listRes.stdout).toContain('ts — Unified TypeScript target family');
      expect(listRes.stdout).toContain('python — Python 3.12+ family compiler');
      expect(listRes.stdout).toContain('json-schema');

      // 2. Emit ts-app and python-app simultaneously
      const genRes = runCanon(dir, ['codegen', '--target', 'ts,python', '--features', 'app', '--out-dir', 'gen']);
      if (genRes.status !== 0) {
        throw new Error(`codegen failed (${genRes.status}): stdout=${genRes.stdout} stderr=${genRes.stderr}`);
      }
      expect(genRes.status).toBe(0);

      const tsPath = join(dir, 'gen/billing.contract.gen.ts');
      const pyPath = join(dir, 'gen/billing_contract.py');
      expect(existsSync(tsPath)).toBe(true);
      expect(existsSync(pyPath)).toBe(true);

      const tsContent = readFileSync(tsPath, 'utf8');
      const pyContent = readFileSync(pyPath, 'utf8');
      expect(tsContent).not.toContain('fast-check');
      expect(pyContent).not.toContain('hypothesis');

      // 3. Verify TS compiles cleanly under tsc --strict --noUnusedLocals --noEmit
      const tscRes = spawnSync(
        TSC_BIN,
        ['--noEmit', '--strict', '--noUnusedLocals', '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler', tsPath],
        { cwd: dir, encoding: 'utf8', timeout: 30000 },
      );
      if (tscRes.status !== 0) {
        throw new Error(`tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
      }

      // 4. Execute generated TS runtime in-process
      const mod = await import(`${pathToFileURL(tsPath).href}?t=${Date.now()}`);
      const okInv = mod.decodeInvoice({ accountId: 'acc-1', totalCents: 200, pinCode: '1234' });
      expect(okInv.ok).toBe(true);
      expect(okInv.value).toEqual({ accountId: 'acc-1', totalCents: 200, pinCode: '1234' });

      const badInv = mod.decodeInvoice({ accountId: 'acc-1', totalCents: -5, pinCode: 'abc' });
      expect(badInv.ok).toBe(false);
      expect(badInv.errors.some((e: { path: string }) => e.path === 'totalCents')).toBe(true);
      expect(badInv.errors.some((e: { path: string }) => e.path === 'pinCode')).toBe(true);

      // Float rejected for Int
      expect(mod.decodeInvoice({ accountId: 'acc-1', totalCents: 1.5, pinCode: null }).ok).toBe(false);
      expect(() => mod.assertInvoice({ accountId: 'acc-1', totalCents: -1, pinCode: null })).toThrow();

      // Enum codec + pure decision
      expect(mod.tier_fee('FREE', 500)).toBe(50);

      // Dispatcher + Handlers
      const actDecoded = mod.decodeActionInput({ action: 'charge', args: { inv: okInv.value } });
      expect(actDecoded.ok).toBe(true);
      const dispatched = await mod.dispatchBillingAction(
        { charge: async ({ inv }: { inv: { totalCents: number } }) => ({ ok: true, value: inv.totalCents }) },
        actDecoded.value,
      );
      expect(dispatched).toEqual({ action: 'charge', result: { ok: true, value: 200 } });

      // Stateful immutable step transitions & invariants
      const s0 = mod.createInitialBillingState();
      expect(mod.runBillingQuery(s0, { query: 'total_settled', args: {} })).toEqual({ query: 'total_settled', result: 0 });
      expect(mod.checkBillingInvariants(s0)).toEqual([]);

      const step1 = mod.stepBillingAction(s0, actDecoded.value);
      expect(step1.ok).toBe(true);
      expect(step1.outcome).toEqual({ action: 'charge', result: { ok: true, value: 200 } });
      // Verify s0 was NOT mutated!
      expect(mod.runBillingQuery(s0, { query: 'total_settled', args: {} })).toEqual({ query: 'total_settled', result: 0 });
      expect(mod.runBillingQuery(step1.nextState, { query: 'total_settled', args: {} })).toEqual({ query: 'total_settled', result: 200 });
      expect(mod.checkBillingInvariants(step1.nextState)).toEqual([]);

      // 5. Execute generated Python contract under plain stdlib `python3` (NO hypothesis required)
      const pyTestScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'gen'))})
import billing_contract as bc

# Wire decoding & strict bool/float/refinement rejection
ok_inv = bc.decode_invoice({"accountId": "acc-1", "totalCents": 200, "pinCode": "1234"})
assert ok_inv.ok and ok_inv.value.totalCents == 200
assert not bc.decode_invoice({"accountId": "acc-1", "totalCents": True, "pinCode": None}).ok
assert not bc.decode_invoice({"accountId": "acc-1", "totalCents": 1.5, "pinCode": None}).ok
assert not bc.decode_invoice({"accountId": "acc-1", "totalCents": "200", "pinCode": None}).ok
assert not bc.decode_invoice({"accountId": "acc-1", "totalCents": -1, "pinCode": "bad"}).ok

# Pure decision
assert bc.tier_fee("FREE", 500) == 50

# Handlers Protocol + dispatcher
act_in = bc.decode_action_input({"action": "charge", "args": {"inv": {"accountId": "a1", "totalCents": 250, "pinCode": None}}})
assert act_in.ok
class Handlers:
    def charge(self, inv):
        return bc.ok(inv.totalCents)
out = bc.dispatch_billing_action(Handlers(), act_in.value)
assert out.action == "charge" and out.result.ok and out.result.value == 250

# Immutable state transition + queries + invariants
s0 = bc.create_initial_billing_state()
assert bc.run_billing_query(s0, bc.QueryInput("total_settled", {})).result == 0
assert bc.check_billing_invariants(s0) == []
s1_res = bc.step_billing_action(s0, act_in.value)
assert s1_res.ok and s1_res.outcome.result.ok and s1_res.outcome.result.value == 250
assert bc.run_billing_query(s0, bc.QueryInput("total_settled", {})).result == 0
assert bc.run_billing_query(s1_res.next_state, bc.QueryInput("total_settled", {})).result == 250
assert bc.check_billing_invariants(s1_res.next_state) == []
sys.stdout.write("PY_CONTRACT_OK")
`;
      const pyExec = spawnSync('/usr/bin/python3', ['-c', pyTestScript], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      if (pyExec.status !== 0) {
        throw new Error(`Python contract execution failed:\n${pyExec.stdout}\n${pyExec.stderr}`);
      }
      expect(pyExec.stdout).toContain('PY_CONTRACT_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('multi-target bindings (for typescript / for python) check cleanly across targets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-multi-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'py'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
targets = ["typescript", "python"]
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/math_ops.canon'),
        `canon 0.8
area math_ops
  binds fn double_it(x: Int) -> Int for typescript = "../src/ops.ts"::doubleIt
  binds fn double_it(x: Int) -> Int for python = "../py/ops.py"::double_it
`,
        'utf8',
      );
      writeFileSync(join(dir, 'src/ops.ts'), 'export function doubleIt(x: number): number { return x * 2; }\n', 'utf8');
      writeFileSync(join(dir, 'py/ops.py'), 'def double_it(x: int) -> int:\n    return x * 2\n', 'utf8');

      const tsCheck = runCanon(dir, ['check', '--target', 'typescript', '--json']);
      expect(tsCheck.status).toBe(0);

      // Missing TS export triggers E501 only when checking typescript, NOT python!
      rmSync(join(dir, 'src/ops.ts'));
      const pyOnly = runCanon(dir, ['check', '--target', 'python', '--json']);
      expect(pyOnly.status).toBe(0);
      const tsMissing = runCanon(dir, ['check', '--target', 'typescript', '--json']);
      expect(tsMissing.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('app contracts handle P1-P3 edge cases: collections, boxed options, keywords, wire codecs, reads queries, collisions, and tsc --declaration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-app-edge-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'gen'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "preserve"
int = "number"
option = "null"
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/base_ref.canon'),
        `canon 0.8
area base_ref

state {
  base_limit: Int = 50,
}

query read_limit() -> Int
  because "Exposed for child reads area."
{
  return state.base_limit
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/app_edge.canon'),
        `canon 0.8
area app_edge
  reads base_ref
  codec with {
    wire: "string",
    field_options: { note: "omit", opt_num: "undefined" },
    fields: { user_id: "user-id", to_string: "toString" },
    variants: {
      active: { tag_field: "@type", tag: true, fields: ["code"] },
      paused: { tag_field: "@type", tag: false },
    },
  }

use base_ref::read_limit

enum Priority = low | med | high
type Bounded = Int where self >= 0 and self <= 100
opaque type UserId
opaque type UserID
type ModeFlag = active(Int) | paused

record KwFields {
  from: String,
  class: Int,
  user_id: String,
  to_string: String,
  note: Option<String>,
  opt_num: Option<Int>,
  ts: Timestamp,
}

record BoxedWrap {
  nested: Option<Option<Int>>,
  marker: Option<Unit>,
  inline_rec: { a: Int, b: String },
  tags: Set<Priority>,
  counts: Map<String, Int>,
  pair: (Int, String),
  inline_int: Int(range: 0..50),
  flag: ModeFlag,
  uid: UserId,
  uid2: UserID,
}

record DecodeError {
  code: Int,
}

entity Seat bound 2 {
  label: String,
}

atom Badge bound 2 {
  active: Bool,
}

state {
  seen: Int = 0,
  balance: Map<String, Int> = map_empty(),
}

assume positive_badge
  because "At least one badge starts active."
{
  exists(b in instances(Badge): b.active)
}

rule kw_rule(default: Int, s: String) -> String
  because "Exercises JS keyword parameter and braces inside string literals."
  = if default > 0 and s != "{ActionOutcome}" then "ok:{}" else "no"

action record_wrap(w: BoxedWrap, kw: KwFields) -> Result<Int, String>
  because "Updates balance map and returns ok/err Result."
{
  state.seen := state.seen + w.inline_int
  state.balance := put(state.balance, kw.from, w.inline_rec.a)
  return ok(next(state.seen))
}

action add_seat(lbl: String) -> Seat
  because "Allocates a Seat handle."
{
  let s = create Seat { label: lbl }
  return s
}

query check_bal(key: String) -> Int ! String
  because "Looks up a balance entry or fails if missing."
{
  refuse when not (key in keys(state.balance)) => "missing_key"
  return unwrap_or(get(state.balance, key), 0)
}

query list_tags(ts: Set<Priority>) -> Set<Priority>
  because "Returns the priority set sorted in declaration order."
{
  return ts
}

query total_with_base() -> Int
  because "Combines local seen count with imported base_ref limit."
{
  return read_limit() + state.seen
}

query badge_codes_ok() -> Bool
  because "Checks at least one Badge atom satisfies assume positive_badge."
{
  return exists(b in instances(Badge): b.active)
}

invariant seen_non_neg
  because "Seen count never goes negative."
{
  state.seen >= 0
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/bytes_area.canon'),
        `canon 0.8
area bytes_area
  codec with { wire: "bytes" }

opaque type SecretBlob

record BlobHolder {
  payload: SecretBlob,
}

rule echo_blob(h: BlobHolder) -> SecretBlob
  because "Returns the bytes opaque payload."
  = h.payload
`,
        'utf8',
      );

      const genRes = runCanon(dir, ['codegen', '--target', 'ts,python', '--features', 'app', '--out-dir', 'gen']);
      if (genRes.status !== 0) {
        throw new Error(`codegen failed (${genRes.status}):\nstdout=${genRes.stdout}\nstderr=${genRes.stderr}`);
      }

      const baseTs = join(dir, 'gen/base_ref.contract.gen.ts');
      const edgeTs = join(dir, 'gen/app_edge.contract.gen.ts');
      const bytesTs = join(dir, 'gen/bytes_area.contract.gen.ts');
      const edgePy = join(dir, 'gen/app_edge_contract.py');
      const bytesPy = join(dir, 'gen/bytes_area_contract.py');

      // 1. tsc --strict --noUnusedLocals --declaration --emitDeclarationOnly on all TS contracts
      const dtsDir = join(dir, 'gen/dts');
      mkdirSync(dtsDir, { recursive: true });
      const tscRes = spawnSync(
        TSC_BIN,
        [
          '--strict',
          '--noUnusedLocals',
          '--declaration',
          '--emitDeclarationOnly',
          '--outDir',
          dtsDir,
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          baseTs,
          edgeTs,
          bytesTs,
        ],
        { cwd: dir, encoding: 'utf8', timeout: 30000 },
      );
      if (tscRes.status !== 0) {
        throw new Error(`tsc --declaration failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
      }

      // 2. Verify imported query NOT emitted inside switch in runAppEdgeQuery
      const edgeTsSrc = readFileSync(edgeTs, 'utf8');
      const runQuerySlice = edgeTsSrc.slice(edgeTsSrc.indexOf('export function runAppEdgeQuery'));
      expect(runQuerySlice).not.toContain('case "read_limit"');
      const edgePySrc = readFileSync(edgePy, 'utf8');
      const pyQuerySlice = edgePySrc.slice(edgePySrc.indexOf('def run_app_edge_query'));
      expect(pyQuerySlice).not.toContain('query_input.query == "read_limit"');

      // 3. Execute TS edge-case checks
      const baseMod = await import(`${pathToFileURL(baseTs).href}?t=${Date.now()}`);
      const mod = await import(`${pathToFileURL(edgeTs).href}?t=${Date.now()}`);
      const bytesMod = await import(`${pathToFileURL(bytesTs).href}?t=${Date.now()}`);

      expect(mod.kw_rule(1, 'hello')).toBe('ok:{}');
      expect(mod.kw_rule(1, '{ActionOutcome}')).toBe('no');

      // Inline Int bounds & unsafe int rejection (single error)
      expect(
        mod.decodeBoxedWrap({
          nested: { tag: 'some', value: null },
          marker: { tag: 'some', value: undefined },
          inline_rec: { a: 7, b: 'x' },
          tags: ['high', 'low'],
          counts: [['k', 1]],
          pair: [1, 'p'],
          inline_int: Number.MAX_SAFE_INTEGER + 2,
          flag: { '@type': true, code: 4 },
          uid: 'u1',
          uid2: 'u2',
        }).ok,
      ).toBe(false);

      // Valid BoxedWrap + KwFields with field_options omit / undefined
      const okWrap = mod.decodeBoxedWrap({
        nested: { tag: 'some', value: null },
        marker: { tag: 'some', value: null },
        inline_rec: { a: 7, b: 'x' },
        tags: ['high', 'low', 'high'],
        counts: [['k', 1]],
        pair: [1, 'p'],
        inline_int: 12,
        flag: { '@type': true, code: 4 },
        uid: 'u1',
        uid2: 'u2',
      });
      expect(okWrap.ok).toBe(true);
      expect(okWrap.value.nested).toEqual({ tag: 'some', value: null });
      expect(okWrap.value.tags).toEqual(['high', 'low', 'high']);

      const okKw = mod.decodeKwFields({ from: 'src', class: 3, 'user-id': 'u-9', toString: 'ok-str', ts: '12345' });
      expect(okKw.ok).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(okKw.value, 'note')).toBe(false);
      // Explicit null rejected under omit & undefined
      expect(mod.decodeKwFields({ from: 'a', class: 1, 'user-id': 'u', toString: 's', note: null, ts: '1' }).ok).toBe(false);
      expect(mod.decodeKwFields({ from: 'a', class: 1, 'user-id': 'u', toString: 's', opt_num: null, ts: '1' }).ok).toBe(false);
      // Float inline_int fails with single error
      const floatRes = mod.decodeBoxedWrap({ ...okWrap.value, inline_int: 1.5 });
      expect(floatRes.ok).toBe(false);
      expect(floatRes.errors.filter((e: { path: string }) => e.path === 'inline_int').length).toBe(1);

      // Result is_ok / is_err and Map + fallible query + assume & reads enforcement
      const s0 = mod.createInitialAppEdgeState(undefined, { base_ref: baseMod.createInitialBaseRefState() });
      expect(mod.runAppEdgeQuery(s0, { query: 'badge_codes_ok', args: {} })).toEqual({ query: 'badge_codes_ok', result: true });
      expect(mod.runAppEdgeQuery(s0, { query: 'total_with_base', args: {} })).toEqual({ query: 'total_with_base', result: 50 });
      const actIn = mod.decodeActionInput({ action: 'record_wrap', args: { w: okWrap.value, kw: okKw.value } });
      expect(actIn.ok).toBe(true);
      const step1 = mod.stepAppEdgeAction(s0, actIn.value);
      expect(step1.ok).toBe(true);
      expect(step1.outcome.result.ok).toBe(true);
      expect(step1.outcome.result.value).toBe(12);
      const qHit = mod.runAppEdgeQuery(step1.nextState, { query: 'check_bal', args: { key: 'src' } });
      expect(qHit).toEqual({ query: 'check_bal', result: { ok: true, value: 7 } });
      const qMiss = mod.runAppEdgeQuery(step1.nextState, { query: 'check_bal', args: { key: 'nope' } });
      expect(qMiss).toEqual({ query: 'check_bal', result: { ok: false, value: 'missing_key' } });
      expect(mod.runAppEdgeQuery(step1.nextState, { query: 'list_tags', args: { ts: ['high', 'low', 'high'] } })).toEqual({
        query: 'list_tags',
        result: ['low', 'high'],
      });
      // Atom Seat handle round-trip
      const seatStep = mod.stepAppEdgeAction(s0, { action: 'add_seat', args: { lbl: 'vip' } });
      expect(seatStep.ok).toBe(true);
      expect(typeof seatStep.outcome.result).toBe('string');

      // Bytes opaque
      const rawBytes = new Uint8Array([65, 66, 67]);
      const bh = bytesMod.decodeBlobHolder({ payload: rawBytes });
      expect(bh.ok).toBe(true);
      expect(bytesMod.echo_blob(bh.value)).toEqual(rawBytes);

      // 4. Execute Python edge-case contract checks under stdlib /usr/bin/python3
      expect(existsSync(bytesPy)).toBe(true);
      const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'gen'))})
import app_edge_contract as ae
import bytes_area_contract as ba

assert ae.kw_rule(1, "hello") == "ok:{}"
assert ae.kw_rule(1, "{ActionOutcome}") == "no"

# Bool variant tag rejects int 1/0 in Python!
bad_tag = ae.decode_boxedwrap({
    "nested": {"tag": "none"},
    "marker": {"tag": "some", "value": None},
    "inline_rec": {"a": 1, "b": "s"},
    "tags": ["high"],
    "counts": [],
    "pair": [1, "x"],
    "inline_int": 5,
    "flag": {"@type": 1, "code": 4},
    "uid": "u1",
    "uid2": "u2",
})
assert not bad_tag.ok

ok_wrap = ae.decode_boxedwrap({
    "nested": {"tag": "some", "value": None},
    "marker": {"tag": "some", "value": None},
    "inline_rec": {"a": 9, "b": "z"},
    "tags": ["high", "low", "high"],
    "counts": [["k", 1]],
    "pair": [1, "x"],
    "inline_int": 10,
    "flag": {"@type": True, "code": 4},
    "uid": "u1",
    "uid2": "u2",
})
assert ok_wrap.ok
assert ok_wrap.value.tags == ["high", "low", "high"]
assert ae.run_app_edge_query(ae.create_initial_app_edge_state(imported={"base_ref": {"state": {"base_limit": 42}}}), ae.QueryInput("list_tags", {"ts": ["high", "low", "high"]})).result == ["low", "high"]

# Keyword fields, hyphenated wire name, omit/undefined null rejection
assert not ae.decode_kwfields({"from": "a", "class": 1, "user-id": "u", "toString": "s", "note": None, "ts": "1"}).ok
assert not ae.decode_kwfields({"from": "a", "class": 1, "user-id": "u", "toString": "s", "opt_num": None, "ts": "1"}).ok
ok_kw = ae.decode_kwfields({"from": "src", "class": 3, "user-id": "u-9", "toString": "ok-str", "ts": "12345"})
assert ok_kw.ok

# Assume solved + reads SimpleNamespace wrapping
s0 = ae.create_initial_app_edge_state(imported={"base_ref": {"state": {"base_limit": 42}}})
assert ae.run_app_edge_query(s0, ae.QueryInput("badge_codes_ok", {})).result is True
assert ae.run_app_edge_query(s0, ae.QueryInput("total_with_base", {})).result == 42
act_in = ae.decode_action_input({"action": "record_wrap", "args": {"w": ok_wrap.value, "kw": ok_kw.value}})
assert act_in.ok
step1 = ae.step_app_edge_action(s0, act_in.value)
assert step1.ok and step1.outcome.result.ok and step1.outcome.result.value == 10
q_hit = ae.run_app_edge_query(step1.next_state, ae.QueryInput("check_bal", {"key": "src"}))
assert q_hit.result.ok and q_hit.result.value == 9
q_miss = ae.run_app_edge_query(step1.next_state, ae.QueryInput("check_bal", {"key": "nope"}))
assert not q_miss.result.ok and q_miss.result.value == "missing_key"

bh = ba.decode_blobholder({"payload": b"ABC"})
assert bh.ok and ba.echo_blob(bh.value) == b"ABC"
sys.stdout.write("PY_EDGE_OK")
`;
      const pyRes = spawnSync('/usr/bin/python3', ['-c', pyScript], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      if (pyRes.status !== 0) {
        throw new Error(`Python edge script failed:\n${pyRes.stdout}\n${pyRes.stderr}`);
      }
      expect(pyRes.stdout).toContain('PY_EDGE_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test('final audit regressions: pure checkRefinement, alias chains, per-type schema codec propagation, atom readers, partial custom variants, oracle collisions, timestamp bytes, python keyword entity sampler, omit inline round-trip, partial reads merge & atom assume solver', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-app-final-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'gen'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[codec]
field_case = "preserve"
int = "number"
option = "null"
`,
        'utf8',
      );
      // 1. Pure non-stateful area with refined rules & alias chains
      writeFileSync(
        join(dir, 'specs/pure_alias.canon'),
        `canon 0.8
area pure_alias
  binds schema BigRec for typescript = "../src/s.ts"::BigRec with { int: "bigint", wire: "bytes" }
  binds schema BigRec for python = "../src/s.py"::BigRec with { int: "bigint", wire: "bytes" }

type PosInt = Int where self > 0
type SmallPos = PosInt where self < 100
type AliasPos = SmallPos
enum Tier = free | pro
type AliasTier = Tier
type PaidTier = Tier where self != free
type PartialU = tag_a(Int) | plain_b

record RangeRec { lo: Int, hi: Int }
type ValidRange = RangeRec where self.lo <= self.hi
type AliasRange = ValidRange

record BigRec {
  opt_id: Option<Int>,
  ids: List<Int>,
  pair: (Int, String),
  counts: Map<String, Int>,
  ts_list: List<Timestamp>,
  sub: { n: Int, opt_n: Option<Int> },
}

rule inc_pos(x: SmallPos) -> PosInt
  because "Pure refined return emits checkRefinement even when area is non-stateful."
  = x

rule echo_paid(t: PaidTier) -> AliasTier
  because "Delegates through PaidTier/AliasTier."
  = t
`,
        'utf8',
      );
      // Keep codec with partial variants valid separately so BigRec + partial variants are both covered cleanly
      writeFileSync(
        join(dir, 'specs/part_var.canon'),
        `canon 0.8
area part_var
  codec with {
    wire: "bytes",
    variants: {
      tag_a: { tag_field: "type", tag: true, fields: ["code"] },
    },
  }

type PartialU = tag_a(Int) | plain_b
type AliasU = PartialU
record OmitHolder {
  inner: { req: Int, opt: Option<Int> },
  step_action: Int,
  ts: Timestamp,
}
record ActionRunResult { y: Int }
record ImportedStates { z: Int }

rule echo_u(u: AliasU) -> PartialU
  because "Partial custom variants + AliasU delegate cleanly."
  = u

action touch(h: OmitHolder, u: AliasU, a: ActionRunResult, im: ImportedStates) -> OmitHolder
  because "Uses record names colliding with internal oracle symbols and omit inline record."
{
  return h
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/dep_one.canon'),
        'canon 0.8\narea dep_one\nstate { v1: Int = 10 }\nquery q1() -> Int because "dep1" { return state.v1 }\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/dep_two.canon'),
        'canon 0.8\narea dep_two\nstate { v2: Int = 20 }\nquery q2() -> Int because "dep2" { return state.v2 }\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/atom_host.canon'),
        `canon 0.8
area atom_host
  reads dep_one
  reads dep_two
use dep_one::q1
use dep_two::q2

atom LevelBadge bound 2 {
  level: Int,
}
entity KwEnt bound 2 {
  var from: Int(range: 0..10),
}
state { dummy: Int = 0 }

assume badge_positive
  because "Requires non-default Int atom level > 0."
{
  exists(b in instances(LevelBadge): b.level > 0)
}

rule is_badge_pos(b: LevelBadge) -> Bool
  because "Reads atom field — must NOT be emitted as 0-ctx public wrapper."
  = b.level > 0

action mk_kw() -> KwEnt
  because "Creates KwEnt."
{
  let e = create KwEnt { from: 0 }
  return e
}

action set_from(e: KwEnt, v: Int(range: 0..10))
  because "Mutates refined keyword field."
{
  e.from := v
}

query sum_deps() -> Int
  because "Reads both dependencies."
{
  return q1() + q2()
}
`,
        'utf8',
      );

      // Generate ts-app, py-app, AND plain python oracle (for KwEnt sampler)
      const genApp = runCanon(dir, ['codegen', '--target', 'ts,python', '--features', 'app', '--out-dir', 'gen']);
      if (genApp.status !== 0) {
        throw new Error(`codegen app failed (${genApp.status}):\nstdout=${genApp.stdout}\nstderr=${genApp.stderr}`);
      }
      const genPyOracle = runCanon(dir, ['codegen', '--target', 'python', '--out-dir', 'gen']);
      expect(genPyOracle.status).toBe(0);

      // Strict tsc --declaration on all emitted TS contracts
      const tsFiles = [
        'pure_alias.contract.gen.ts',
        'part_var.contract.gen.ts',
        'dep_one.contract.gen.ts',
        'dep_two.contract.gen.ts',
        'atom_host.contract.gen.ts',
      ].map(f => join(dir, 'gen', f));
      const dtsDir = join(dir, 'gen/dts');
      mkdirSync(dtsDir, { recursive: true });
      const tscRes = spawnSync(
        TSC_BIN,
        [
          '--strict',
          '--noUnusedLocals',
          '--declaration',
          '--emitDeclarationOnly',
          '--outDir',
          dtsDir,
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          ...tsFiles,
        ],
        { cwd: dir, encoding: 'utf8', timeout: 30000 },
      );
      if (tscRes.status !== 0) {
        throw new Error(`tsc --declaration failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
      }

      // Execute TS contracts runtime checks
      const pureTs = await import(`${pathToFileURL(tsFiles[0]!).href}?t=${Date.now()}`);
      const partTs = await import(`${pathToFileURL(tsFiles[1]!).href}?t=${Date.now()}`);
      const atomTs = await import(`${pathToFileURL(tsFiles[4]!).href}?t=${Date.now()}`);
      expect(pureTs.inc_pos(5)).toBe(5);
      expect(pureTs.decodeSmallPos(-5).ok).toBe(false);
      expect(pureTs.decodeSmallPos(150).ok).toBe(false);
      expect(pureTs.decodeAliasPos(-5).ok).toBe(false);
      expect(pureTs.decodeAliasPos(42)).toEqual({ ok: true, value: 42 });
      expect(pureTs.decodePaidTier('free').ok).toBe(false);
      expect(pureTs.decodeAliasTier('BOGUS').ok).toBe(false);
      expect(pureTs.decodeAliasRange({ lo: 5, hi: 2 }).ok).toBe(false);
      expect(pureTs.decodeAliasRange({ lo: 2, hi: 5 }).ok).toBe(true);
      expect(
        pureTs.decodeBigRec({
          opt_id: 1n,
          ids: [2n, 3n],
          pair: [4n, 'ok'],
          counts: [['k', 5n]],
          ts_list: [new TextEncoder().encode('99')],
          sub: { n: 7n, opt_n: 8n },
        }).ok,
      ).toBe(true);
      expect(pureTs.decodeBigRec({ opt_id: 1, ids: [], pair: [1, 'no'], counts: [], ts_list: [], sub: { n: 1, opt_n: null } }).ok).toBe(
        false,
      );

      expect(partTs.decodeAliasU({ type: true, code: 7 }).ok).toBe(true);
      expect(partTs.decodeAliasU({ kind: 'plain_b' }).ok).toBe(true);
      expect(partTs.decodeOmitHolder({ inner: { req: 1, opt: 2 }, step_action: 9, ts: new TextEncoder().encode('not_num') }).ok).toBe(
        false,
      );
      expect(partTs.decodeSpec_ActionRunResult({ y: 3 }).ok).toBe(true);
      expect(partTs.decodeSpec_ImportedStates({ z: 4 }).ok).toBe(true);
      expect(atomTs.is_badge_pos).toBeUndefined();

      // Execute Python contracts + Python oracle KwEnt sampler under /usr/bin/python3
      const pyTest = `
import sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'gen'))})
import pure_alias_contract as pa
import part_var_contract as pv
import atom_host_contract as ah
import atom_host_oracle_gen as aho

assert pa.inc_pos(5) == 5
assert not pa.decode_smallpos(-5).ok
assert not pa.decode_smallpos(150).ok
assert not pa.decode_aliaspos(-5).ok
assert pa.decode_aliaspos(42).ok
assert not pa.decode_paidtier("free").ok
assert not pa.decode_aliastier("BOGUS").ok
assert not pa.decode_aliasrange({"lo": 5, "hi": 2}).ok
assert pa.decode_aliasrange({"lo": 2, "hi": 5}).ok
assert pa.decode_bigrec({"opt_id": 1, "ids": [2], "pair": [3, "x"], "counts": [["k", 4]], "ts_list": [b"123"], "sub": {"n": 5, "opt_n": None}}).ok
assert not pa.decode_bigrec({"opt_id": 1, "ids": [2], "pair": [3, "x"], "counts": [["k", 4]], "ts_list": [b"bad"], "sub": {"n": 5, "opt_n": None}}).ok

# OmitHolder with option="omit" (Wait: here part_var uses option="null", check ImportedStates + timestamp bytes rejection + step_action field)
assert not pv.decode_omitholder({"inner": {"req": 1, "opt": 2}, "step_action": 9, "ts": b"not_num"}).ok
ok_h = pv.decode_omitholder({"inner": {"req": 1, "opt": 2}, "step_action": 9, "ts": b"42"})
assert ok_h.ok
pv_s0 = pv.create_initial_part_var_state()
assert pv.decode_spec_importedstates({"z": 2}).ok
pv_step = pv.step_part_var_action(pv_s0, pv.ActionInput("touch", {"h": ok_h.value, "u": {"kind": "plain_b"}, "a": pv.ActionRunResult(1), "im": pv.Spec_ImportedStates(2)}))
assert pv_step.ok and pv_step.outcome.result.step_action == 9

# Atom host: non-default atom Int assume solver + partial reads merge preserving dep_two!
assert not hasattr(ah, "is_badge_pos")
s_ah = ah.create_initial_atom_host_state(imported={"dep_one": {"atoms": {}, "atom_fields": {}, "entities": {}, "next_id": {}, "state": {"v1": 100}, "imported": None, "bounds": {}}})
assert ah.run_atom_host_query(s_ah, ah.QueryInput("sum_deps", {})).result == 120

# KwEnt refined keyword field compiles & samples without SyntaxError/TypeError
w = aho.sample_valid_world()
assert isinstance(w, aho.AreaOracleState)
sys.stdout.write("FINAL_AUDIT_PY_OK")
`;
      const pyRes = spawnSync('/usr/bin/python3', ['-c', pyTest], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      if (pyRes.status !== 0) {
        throw new Error(`Python final audit script failed:\n${pyRes.stdout}\n${pyRes.stderr}`);
      }
      expect(pyRes.stdout).toContain('FINAL_AUDIT_PY_OK');

      // Verify Python inline record option = "omit" round-trip explicitly
      writeFileSync(
        join(dir, 'specs/py_omit_inline.canon'),
        `canon 0.8
area py_omit_inline
  codec with { option: "omit" }
record OuterInline { inner: { req: Int, opt: Option<Int> } }
action echo_inline(o: OuterInline) -> OuterInline because "Round-trips omitted inline record field." { return o }
`,
        'utf8',
      );
      expect(
        runCanon(dir, ['codegen', '--target', 'python', '--features', 'app', '--out-dir', 'gen', 'specs/py_omit_inline.canon']).status,
      ).toBe(0);
      const omitTest = `
import sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'gen'))})
import py_omit_inline_contract as po
d1 = po.decode_outerinline({"inner": {"req": 5}})
assert d1.ok and "opt" not in d1.value.inner
s0 = po.create_initial_py_omit_inline_state()
st = po.step_py_omit_inline_action(s0, po.ActionInput("echo_inline", {"o": d1.value}))
assert st.ok and "opt" not in st.outcome.result.inner
d2 = po.decode_outerinline({"inner": st.outcome.result.inner})
assert d2.ok and "opt" not in d2.value.inner
sys.stdout.write("PY_OMIT_RT_OK")
`;
      const omitRes = spawnSync('/usr/bin/python3', ['-c', omitTest], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      if (omitRes.status !== 0) {
        throw new Error(`Python omit inline round-trip failed:\n${omitRes.stdout}\n${omitRes.stderr}`);
      }
      expect(omitRes.stdout).toContain('PY_OMIT_RT_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test('Bugs 1-6 regressions: Unit query preconditions, safe-int outputs, imported wire codecs, wire action/query args, rule decoder & keyword collisions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-bugs1to6-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'gen'), { recursive: true });
      writeFileSync(join(dir, 'canon.toml'), '[project]\nspecs_dir = "specs"\ngen_dir = "gen"\n', 'utf8');

      // Shared type-defining area with camelCase codec
      writeFileSync(
        join(dir, 'specs/shared_defs.canon'),
        `canon 0.8
area shared_defs
  codec with { field_case: "camel" }
record Payload { user_id: Int }
`,
        'utf8',
      );
      // Consumer area importing shared_defs::Payload without specifying codec
      writeFileSync(
        join(dir, 'specs/consumer_app.canon'),
        `canon 0.8
area consumer_app
  imports only shared_defs
use shared_defs::Payload
record Req { payload: Payload }
rule req_uid(r: Req) -> Int because "Reads user_id." = r.payload.user_id
`,
        'utf8',
      );
      // Area exercising Bug 1 (Unit query requires), Bug 2 (safe int output), Bug 4 (action & query wire args), Bug 5 (decode_action_input rule), Bug 6 (class + class_)
      writeFileSync(
        join(dir, 'specs/edge_ops.canon'),
        `canon 0.8
area edge_ops
  codec with { field_case: "camel", int: "number" }

state {
  enabled: Bool = false
  total: Int = 0
}

rule twice_plus_one(n: Int) -> Int
  because "Computes 2*n+1 cleanly inside bigint oracle and checks safe bounds at output."
  = 2 * n + 1

rule decode_action_input(x: Int) -> Int
  because "Colliding rule name must not overwrite generated decoder."
  = x + 1

action enable()
  because "Enables gate."
{
  state.enabled := true
}

action charge(total_cents: Int) -> Int
  because "Accumulates camel-cased total_cents."
{
  state.total := state.total + total_cents
  return next(state.total)
}

action tag(class: Int, class_: Int) -> Int
  because "Keeps class and class_ parameters distinct in Python/TS."
{
  return class - class_
}

query assert_enabled()
  because "Unit query enforcing requires precondition."
{
  requires state.enabled
}

query calc_fee(base_cents: Int) -> Int
  because "Query accepting camel-cased base_cents."
{
  return base_cents * 2 + state.total
}
`,
        'utf8',
      );

      const genApp = runCanon(dir, ['codegen', '--target', 'ts,python', '--features', 'app', '--out-dir', 'gen']);
      if (genApp.status !== 0) {
        throw new Error(`codegen bugs 1-6 failed:\nstdout=${genApp.stdout}\nstderr=${genApp.stderr}`);
      }

      const consumerTsPath = join(dir, 'gen/consumer_app.contract.gen.ts');
      const edgeTsPath = join(dir, 'gen/edge_ops.contract.gen.ts');
      const dtsDir = join(dir, 'gen/dts');
      mkdirSync(dtsDir, { recursive: true });
      const tscRes = spawnSync(
        TSC_BIN,
        [
          '--strict',
          '--noUnusedLocals',
          '--declaration',
          '--emitDeclarationOnly',
          '--outDir',
          dtsDir,
          '--target',
          'ES2022',
          '--module',
          'ESNext',
          '--moduleResolution',
          'bundler',
          consumerTsPath,
          edgeTsPath,
        ],
        { cwd: dir, encoding: 'utf8', timeout: 30000 },
      );
      if (tscRes.status !== 0) {
        throw new Error(`tsc --declaration failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
      }

      const consumerTs = await import(`${pathToFileURL(consumerTsPath).href}?t=${Date.now()}`);
      const edgeTs = await import(`${pathToFileURL(edgeTsPath).href}?t=${Date.now()}`);

      // Bug 3 (TS): imported Payload preserves camelCase userId
      expect(consumerTs.decodeReq({ payload: { userId: 1 } }).ok).toBe(true);
      expect(consumerTs.decodeReq({ payload: { user_id: 1 } }).ok).toBe(false);

      // Bug 2 (TS): 2 * 2^52 + 1 overflows JS safe integer -> throws RangeError instead of silent 9007199254740992
      expect(() => edgeTs.twice_plus_one(2 ** 52)).toThrow(RangeError);
      expect(edgeTs.twice_plus_one(2 ** 52 - 1)).toBe(9007199254740991);

      // Bug 1 (TS): Unit query enforces requires precondition
      const s0 = edgeTs.createInitialEdgeOpsState();
      expect(() => edgeTs.runEdgeOpsQuery(s0, { query: 'assert_enabled', args: {} })).toThrow();
      const s1Res = edgeTs.stepEdgeOpsAction(s0, { action: 'enable', args: {} });
      expect(s1Res.ok).toBe(true);
      if (s1Res.ok) {
        expect(edgeTs.runEdgeOpsQuery(s1Res.nextState, { query: 'assert_enabled', args: {} })).toEqual({
          query: 'assert_enabled',
          result: undefined,
        });
      }

      // Bug 4 (TS): action & query wire arg casing uses totalCents / baseCents
      const chDec = edgeTs.decodeActionInput({ action: 'charge', args: { totalCents: 100 } });
      expect(chDec.ok).toBe(true);
      expect(edgeTs.decodeActionInput({ action: 'charge', args: { total_cents: 100 } }).ok).toBe(false);
      const qDec = edgeTs.decodeQueryInput({ query: 'calc_fee', args: { baseCents: 25 } });
      expect(qDec.ok).toBe(true);
      expect(edgeTs.decodeQueryInput({ query: 'calc_fee', args: { base_cents: 25 } }).ok).toBe(false);
      if (chDec.ok && qDec.ok) {
        const sCh = edgeTs.stepEdgeOpsAction(s0, chDec.value);
        expect(sCh.ok && sCh.outcome.result === 100).toBe(true);
        if (sCh.ok) {
          expect(edgeTs.runEdgeOpsQuery(sCh.nextState, qDec.value).result).toBe(150);
        }
      }

      // Bug 5 (TS): pure rule decode_action_input disambiguated cleanly without clobbering decoder
      expect(edgeTs.decode_action_input(7)).toBe(8);
      expect(typeof edgeTs.decodeActionInput).toBe('function');

      // Bugs 3-6 (Python)
      const pyScript = `
import sys
sys.path.insert(0, ${JSON.stringify(join(dir, 'gen'))})
import consumer_app_contract as ca
import edge_ops_contract as eo

# Bug 3: imported Payload preserves camelCase userId
assert ca.decode_req({"payload": {"userId": 1}}).ok
assert not ca.decode_req({"payload": {"user_id": 1}}).ok

# Bug 5: rule named decode_action_input does not overwrite public decoder
assert eo.decode_action_input_rule(7) == 8
ch_dec = eo.decode_action_input({"action": "charge", "args": {"totalCents": 100}})
assert ch_dec.ok
assert not eo.decode_action_input({"action": "charge", "args": {"total_cents": 100}}).ok

# Bug 4: action & query wire args in camelCase
s0 = eo.create_initial_edge_ops_state()
s_ch = eo.step_edge_ops_action(s0, ch_dec.value)
assert s_ch.ok and s_ch.outcome.result == 100
q_dec = eo.decode_query_input({"query": "calc_fee", "args": {"baseCents": 25}})
assert q_dec.ok
assert not eo.decode_query_input({"query": "calc_fee", "args": {"base_cents": 25}}).ok
assert eo.run_edge_ops_query(s_ch.next_state, q_dec.value).result == 150

# Bug 6: class + class_ params stay distinct on Handlers and dispatch
tag_dec = eo.decode_action_input({"action": "tag", "args": {"class": 10, "class_": 3}})
assert tag_dec.ok
s_tag = eo.step_edge_ops_action(s0, tag_dec.value)
assert s_tag.ok and s_tag.outcome.result == 7
class H:
    def enable(self) -> None: return None
    def charge(self, totalCents: int) -> int: return totalCents
    def tag(self, class__: int, class_: int) -> int: return class__ - class_
assert eo.dispatch_edge_ops_action(H(), ch_dec.value).result == 100
assert eo.dispatch_edge_ops_action(H(), tag_dec.value).result == 7
sys.stdout.write("BUGS1TO6_PY_OK")
`;
      const pyRes = spawnSync('/usr/bin/python3', ['-c', pyScript], { cwd: dir, encoding: 'utf8', timeout: 20000 });
      if (pyRes.status !== 0) {
        throw new Error(`Python Bugs 3-6 script failed:\n${pyRes.stdout}\n${pyRes.stderr}`);
      }
      expect(pyRes.stdout).toContain('BUGS1TO6_PY_OK');

      // Audit P2.8: resolveAreaAppCodec includes local area binds schema even when local area is omitted from program.areaOrder
      const { checkProgram, DEFAULT_CANON_CONFIG, parse } = await import('../src/core/index.ts');
      const { resolveAreaAppCodec, codecForTypeEntry } = await import('../src/core/app-codec.ts');
      const localAst = parse(
        'canon 0.8\narea iso\n  binds schema Item = "./i.ts"::ItemSchema with { field_case: "camel" }\nrecord Item { item_id: Int }\n',
        'specs/iso.canon',
      ).ast!;
      const otherAst = parse('canon 0.8\narea other\n', 'specs/other.canon').ast!;
      const checked = checkProgram([
        { file: 'specs/iso.canon', ast: localAst },
        { file: 'specs/other.canon', ast: otherAst },
      ]);
      const syntheticProg = { ...checked.program, areaOrder: checked.program.areaOrder.filter(a => a.areaName !== 'iso') };
      const isoMeta = resolveAreaAppCodec(checked.program.areas.get('iso')!, DEFAULT_CANON_CONFIG.codec, 'typescript', syntheticProg);
      expect(codecForTypeEntry('iso', 'Item', isoMeta).field_case).toBe('camel');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
});
