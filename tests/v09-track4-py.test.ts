import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUDGET_EXHAUSTED_NOTE,
  checkProgram,
  formatCoverageReportJson,
  makeDiagnostic,
  parse,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  witnessFileNameForObligation,
  type CoverageWitnessFile,
} from '../src/core/index.ts';
import {
  buildPythonAreaCoverageReport,
  generatePythonAdapterProgram,
  pythonFamilyEmitter,
  resolvePythonExecutable,
} from '../src/targets/python/index.ts';

const PYTHON = resolvePythonExecutable(process.cwd());

function compileSpec(sources: Readonly<Record<string, string>>) {
  const parsed = Object.entries(sources).map(([file, text]) => {
    const res = parse(text, file);
    const parseErrs = res.diagnostics.filter(d => d.severity === 'error');
    if (parseErrs.length > 0) {
      throw new Error(`Parse errors in ${file}:\n${parseErrs.map(d => `${d.code}: ${d.message}`).join('\n')}`);
    }
    return { file, ast: res.ast! };
  });
  const checked = checkProgram(parsed);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0) {
    throw new Error(`Check errors:\n${errs.map(d => `${d.code}: ${d.message}`).join('\n')}`);
  }
  return checked.program;
}

function runPy(dir: string, script: string): string {
  const entry = join(dir, '_run_test.py');
  writeFileSync(entry, script, 'utf8');
  return execFileSync(PYTHON, [entry], { cwd: dir, encoding: 'utf8' });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v09-t4-py-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('v0.9 Track 4 Python general adapter factory', () => {
  test('emitter metadata uses emitProgram only', () => {
    expect(pythonFamilyEmitter.id).toBe('python');
    expect(pythonFamilyEmitter.aliases).toEqual(['py']);
    expect(pythonFamilyEmitter.features?.supported).toContain('adapter');
    expect(typeof pythonFamilyEmitter.emitProgram).toBe('function');
    expect('emitArea' in pythonFamilyEmitter && pythonFamilyEmitter.emitArea !== undefined).toBe(false);
  });

  test('unkeyed stateful area: driver-passing SpecAdapter protocol, fallible ! Err vs unwrapped infallible, hydrate+handles, teardown, replay_trace_twice', () => {
    const env = compileSpec({
      'wallet.canon': `
canon 1.0
area wallet

enum Err = insufficient | bad_amount

state {
  var balance: Int = 0
}

pub action deposit(amount: Int) -> Int ! Err
  because "Credits wallet balance or rejects non-positive amounts."
{
  refuse when amount <= 0 => bad_amount
  state.balance := state.balance + amount
  return state.balance
}

action withdraw_internal(amount: Int) -> Int ! Err
  because "Debits balance or fails with insufficient funds."
{
  refuse when amount <= 0 => bad_amount
  refuse when amount > state.balance => insufficient
  state.balance := state.balance - amount
  return state.balance
}

pub action set_note_count(n: Int) -> Int
  because "Infallible action returning unwrapped value."
{
  return n + 1
}

pub query get_balance() -> Int
  because "Reads current balance."
{
  return state.balance
}
`,
    });

    const defaultFiles = generatePythonAdapterProgram(env);
    expect(defaultFiles).toHaveLength(1);
    expect(defaultFiles[0]!.path).toBe('wallet_adapter_canon.py');
    expect(defaultFiles[0]!.content).toContain('"withdraw_internal"');
    expect(defaultFiles[0]!.content).not.toContain('ghost_witnesses');

    const pubFiles = generatePythonAdapterProgram(env, { codegen: { out_dir: 'gen/adapters', exports: 'pub_only', file_suffix: '_adp.py' } });
    expect(pubFiles[0]!.path).toBe('gen/adapters/wallet_adp.py');
    expect(pubFiles[0]!.content).toContain('"deposit"');
    expect(pubFiles[0]!.content).not.toContain('"withdraw_internal"');

    withTempDir(dir => {
      const modPath = join(dir, 'wallet_adapter_canon.py');
      writeFileSync(modPath, defaultFiles[0]!.content, 'utf8');
      execFileSync(PYTHON, ['-m', 'py_compile', modPath], { encoding: 'utf8' });

      const out = runPy(
        dir,
        `
import json
from dataclasses import fields
from wallet_adapter_canon import (
    FALLIBLE_ACTIONS,
    FALLIBLE_QUERIES,
    WalletAdapterHooks,
    _LocalHandleTable,
    create_wallet_spec_adapter,
    replay_trace_twice,
)

# 0-ghost area omits ghost_witnesses
assert "ghost_witnesses" not in [f.name for f in fields(WalletAdapterHooks)]
assert FALLIBLE_ACTIONS == frozenset({"deposit", "withdraw_internal"})
assert FALLIBLE_QUERIES == frozenset()

events = []
init_seen = []
hydrate_seen = []

def init_fn(world_seed=None, atoms=None, handles=None):
    init_seen.append((world_seed, atoms, handles))
    return {"balance": 0 if world_seed is None else int(world_seed)}

def hydrate_fn(driver, state, handles):
    hydrate_seen.append((driver, state, handles))
    driver["balance"] = int(state["state"]["balance"])
    return driver

def deposit_fn(driver, args, handles):
    amt = args["amount"]
    if amt <= 0:
        return {"ok": False, "value": "bad_amount"}
    driver["balance"] += amt
    return {"ok": True, "value": driver["balance"]}

def withdraw_fn(driver, args, handles):
    amt = args["amount"]
    if amt <= 0:
        return {"ok": False, "value": "bad_amount"}
    if amt > driver["balance"]:
        return {"ok": False, "value": "insufficient"}
    driver["balance"] -= amt
    return {"ok": True, "value": driver["balance"]}

def set_note_count_fn(driver, args, handles):
    return args["n"] + 1

def get_balance_fn(driver, args, handles):
    return driver["balance"]

def project_fn(driver, handles):
    return {"entities": {}, "state": {"balance": driver["balance"]}}

def teardown_fn(driver):
    events.append(("teardown", driver["balance"]))

adapter = create_wallet_spec_adapter(WalletAdapterHooks(
    name="wallet_mem",
    init=init_fn,
    hydrate=hydrate_fn,
    actions={
        "deposit": deposit_fn,
        "withdraw_internal": withdraw_fn,
        "set_note_count": set_note_count_fn,
    },
    queries={"get_balance": get_balance_fn},
    project=project_fn,
    teardown=teardown_fn,
))

# Verify Canon _AdapterProxy contract: init, step, apply, query, project, hydrate, teardown all callable
for attr in ("init", "step", "apply", "query", "project", "hydrate", "teardown"):
    assert callable(getattr(adapter, attr)), attr
assert adapter.capabilities.hydrate is True
assert adapter.capabilities.query is True
assert adapter.capabilities.concurrency is False

steps = [
    {"action": "deposit", "args": {"amount": 50}},
    {"action": "withdraw_internal", "args": {"amount": 80}},
    {"action": "set_note_count", "args": {"n": 4}},
    {"query": "get_balance", "args": {}},
    {"action": "withdraw_internal", "args": {"amount": 20}},
]
rep = replay_trace_twice(adapter, steps, init_seed=10)
assert rep["identical"] is True, rep
assert rep["first_outcomes"] == [
    {"action": "deposit", "result": {"ok": True, "value": 60}},
    {"action": "withdraw_internal", "result": {"ok": False, "value": "insufficient"}},
    {"action": "set_note_count", "result": 5},
    {"query": "get_balance", "result": 60},
    {"action": "withdraw_internal", "result": {"ok": True, "value": 40}},
], rep["first_outcomes"]
assert rep["first_state"] == {"entities": {}, "state": {"balance": 40}}
assert events == [("teardown", 40), ("teardown", 40)]
assert init_seen[0][0] == 10 and init_seen[1][0] == 10

# Hydrate passes driver, state, and handles cleanly
h = _LocalHandleTable()
drv_h = adapter.hydrate({"atoms": {"Tag": ["Tag#1"]}, "state": {"balance": 99}}, handles=h)
assert hydrate_seen[0][2] is h
assert h.to_real("Tag#1") == "Tag#1"
assert adapter.project(drv_h, h) == {"entities": {}, "state": {"balance": 99}}

# Minimal adapter without hydrate/queries/teardown exposes None (honest capability discovery)
min_adapter = create_wallet_spec_adapter(WalletAdapterHooks(
    name="wallet_min",
    init=init_fn,
    actions={"deposit": lambda d, a, _h: {"ok": False}},
    project=project_fn,
))
assert min_adapter.hydrate is None
assert min_adapter.query is None
assert min_adapter.teardown is None
try:
    min_adapter.step(min_adapter.init({}, _LocalHandleTable()), {"action": "deposit", "args": {"amount": 1}}, _LocalHandleTable())
    raise AssertionError("Expected ValueError for fallible dict missing 'value'")
except ValueError:
    pass

# Non-deterministic adapter caught by replay_trace_twice
counter = {"n": 0}
def nd_deposit(driver, args, handles):
    counter["n"] += 1
    driver["balance"] += counter["n"]
    return {"ok": True, "value": driver["balance"]}

nd_adapter = create_wallet_spec_adapter(WalletAdapterHooks(
    name="wallet_nd",
    init=init_fn,
    actions={"deposit": nd_deposit},
    project=project_fn,
))
nd_rep = replay_trace_twice(nd_adapter, [{"action": "deposit", "args": {"amount": 1}}])
assert nd_rep["identical"] is False
assert nd_rep["mismatch"] == "outcomes_differ"

print(json.dumps({"ok": True, "balance": rep["first_state"]["state"]["balance"]}))
`,
      );
      expect(JSON.parse(out)).toEqual({ ok: true, balance: 40 });
    });
  });

  test('keyed area with entities works via driver-passing step/project/handles', () => {
    const env = compileSpec({
      'inventory.canon': `
canon 1.0
area inventory

entity Item bound 8 {
  key sku: String = ""
  var qty: Int = 0
}

action stock(sku: String, delta: Int) -> Item
  because "Creates or updates stock for a keyed item."
{
  let item = create Item { sku: sku, qty: delta }
  return item
}
`,
    });

    const files = generatePythonAdapterProgram(env);
    expect(files).toHaveLength(1);
    withTempDir(dir => {
      const modPath = join(dir, 'inventory_adapter_canon.py');
      writeFileSync(modPath, files[0]!.content, 'utf8');
      execFileSync(PYTHON, ['-m', 'py_compile', modPath], { encoding: 'utf8' });

      const out = runPy(
        dir,
        `
import json
from inventory_adapter_canon import InventoryAdapterHooks, create_inventory_spec_adapter, replay_trace_twice

def init_fn(world_seed=None, atoms=None, handles=None):
    return {}

def stock_fn(driver, args, handles):
    sku, delta = args["sku"], args["delta"]
    h = handles.created("Item", sku)
    driver[sku] = {"sku": sku, "qty": delta}
    return h

def project_fn(driver, handles):
    pool = {handles.to_spec("Item", sku): dict(row) for sku, row in sorted(driver.items())}
    return {"entities": {"Item": pool}, "state": {}}

adapter = create_inventory_spec_adapter(InventoryAdapterHooks(
    name="inv_mem",
    init=init_fn,
    actions={"stock": stock_fn},
    project=project_fn,
))
rep = replay_trace_twice(adapter, [{"action": "stock", "args": {"sku": "SKU-1", "delta": 5}}])
assert rep["identical"] is True, rep
assert rep["first_outcomes"] == [{"action": "stock", "result": "Item#1"}]
assert rep["first_state"]["entities"]["Item"]["Item#1"] == {"sku": "SKU-1", "qty": 5}
print(json.dumps({"ok": True}))
`,
      );
      expect(JSON.parse(out)).toEqual({ ok: true });
    });
  });

  test('ghost area requires ghost_witnesses and merges entity + state ghosts in project()', () => {
    const env = compileSpec({
      'ledger.canon': `
canon 1.0
area ledger

entity Entry bound 8 {
  var amount: Int = 0
  ghost var origin_tag: String = ""
}

state {
  ghost var audit_count: Int = 0
}

action add_entry(amount: Int) -> Entry
  because "Records a ledger entry and updates ghost audit metadata."
{
  let e = create Entry { amount: amount, origin_tag: "live" }
  state.audit_count := state.audit_count + 1
  return e
}
`,
    });

    const files = generatePythonAdapterProgram(env);
    expect(files[0]!.content).toContain('ghost_witnesses: Callable[..., Any]');

    withTempDir(dir => {
      const modPath = join(dir, 'ledger_adapter_canon.py');
      writeFileSync(modPath, files[0]!.content, 'utf8');
      execFileSync(PYTHON, ['-m', 'py_compile', modPath], { encoding: 'utf8' });

      const out = runPy(
        dir,
        `
import json
from dataclasses import fields
from ledger_adapter_canon import LedgerAdapterHooks, _LocalHandleTable, create_ledger_spec_adapter

assert "ghost_witnesses" in [f.name for f in fields(LedgerAdapterHooks)]

def init_fn(world_seed=None, atoms=None, handles=None):
    return {"entries": {}, "audit": 0}

def add_entry_fn(driver, args, handles):
    h = handles.created("Entry", f"row-{len(driver['entries']) + 1}")
    driver["entries"][h] = {"amount": args["amount"]}
    driver["audit"] += 1
    return h

def project_fn(driver, handles):
    return {"entities": {"Entry": dict(driver["entries"])}, "state": {}}

try:
    LedgerAdapterHooks(name="bad", init=init_fn, actions={"add_entry": add_entry_fn}, project=project_fn)
    raise AssertionError("Expected TypeError when ghost_witnesses omitted")
except TypeError:
    pass

try:
    LedgerAdapterHooks(name="bad2", init=init_fn, actions={"add_entry": add_entry_fn}, project=project_fn, ghost_witnesses=None)
    raise AssertionError("Expected ValueError when ghost_witnesses is None")
except ValueError:
    pass

def ghost_fn(projected):
    ents = projected.get("entities", {}).get("Entry", {})
    return {
        "entities": {"Entry": {h: {"origin_tag": f"witness:{h}"} for h in ents}},
        "state": {"audit_count": len(ents)},
    }

adapter = create_ledger_spec_adapter(LedgerAdapterHooks(
    name="ledger_mem",
    init=init_fn,
    actions={"add_entry": add_entry_fn},
    project=project_fn,
    ghost_witnesses=ghost_fn,
))
h = _LocalHandleTable()
drv = adapter.init({}, h)
adapter.step(drv, {"action": "add_entry", "args": {"amount": 42}}, h)
proj = adapter.project(drv, h)
assert proj["entities"]["Entry"]["Entry#1"] == {"amount": 42, "origin_tag": "witness:Entry#1"}, proj
assert proj["state"] == {"audit_count": 1}, proj

bad_adapter = create_ledger_spec_adapter(LedgerAdapterHooks(
    name="ledger_missing",
    init=init_fn,
    actions={"add_entry": add_entry_fn},
    project=project_fn,
    ghost_witnesses=lambda _p: {"entities": {"Entry": {}}, "state": {"audit_count": 1}},
))
h2 = _LocalHandleTable()
drv2 = bad_adapter.init({}, h2)
bad_adapter.step(drv2, {"action": "add_entry", "args": {"amount": 7}}, h2)
try:
    bad_adapter.project(drv2, h2)
    raise AssertionError("Expected ValueError for missing entity ghost witness")
except ValueError:
    pass

print(json.dumps({"ok": True}))
`,
      );
      expect(JSON.parse(out)).toEqual({ ok: true });
    });
  });
});

describe('v0.9 Track 4 Python obligation report & witness cache parity', () => {
  test('honest classification: separates model_only vs adapter_observed, all 5 statuses, crash/unexecuted safety, no hollow cache writes', () => {
    const env = compileSpec({
      'orders.canon': `
canon 1.0
area orders

state {
  var count: Int = 0
}

rule positive(x: Int) -> Bool
  because "Checks positive inputs."
  = x > 0

action bump(n: Int) -> Int
  because "Increments counter."
{
  state.count := state.count + n
  return state.count
}

law pure_pos [pure]
  because "Pure conditional law must only be model_only."
{
  for any x: Int:
    x > 10 implies positive(x)
}

law reach_big [reachable]
  because "Reaching high count satisfies non-negative."
{
  for any x: Int where x > 0:
    state.count >= 5 implies x > 0
}

law fail_law [reachable]
  because "Test law for failed status."
{
  for any x: Int where x > 0:
    state.count >= 1 implies x > 100
}

law cap_law [reachable]
  because "Test law for missing_adapter_capability status."
{
  for any x: Int where x > 0:
    state.count >= 2 implies x >= 0
}

law pure_unsup [pure]
  because "Test law for unsupported status when pure decode fails."
{
  for any x: Int:
    x < -5 implies not positive(x)
}
`,
    });

    const area = env.areas.get('orders')!;
    const span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

    withTempDir(dir => {
      const cacheDir = join(dir, 'witnesses');
      const diags = [
        makeDiagnostic('E506', 'orders.canon', span, 'Reachable law "fail_law" failed on adapter "py_mem": boom', { area: 'orders' }),
        makeDiagnostic('E403', 'orders.canon', span, 'Pure law wire decode error: bad int', { area: 'orders' }),
      ];

      const sampleTrace = { version: 1, area: 'orders', steps: [{ kind: 'action' as const, action: 'bump', args: { n: 5 } }] };

      const res1 = buildPythonAreaCoverageReport({
        area,
        program: env,
        workspaceRoot: dir,
        witnessCacheDir: cacheDir,
        selectedAdapterIds: ['py_mem'],
        executedAdapters: ['py_mem'],
        cliRuns: 50,
        cliSeed: 7,
        diagnostics: diags,
        vacuousLaws: [{ law: 'reach_big', runs: 50, adapter: undefined }],
        lawHits: [{ law: 'reach_big', context: 'adapter_observed', adapter: 'py_mem', hits: 1, runs: 50 }],
        missingCapabilitiesByAdapter: { py_mem: { cap_law: 'hydrate' } },
        coverageWitnessData: { 'orders::reach_big::adapter_observed::py_mem': { trace: sampleTrace, seed: 7, stateOrigin: 'reached' } },
      });

      const obs = res1.report.obligations;
      // Pure laws with empty adapters stay model_only only.
      expect(obs.filter(o => o.law === 'pure_pos').map(o => o.context)).toEqual(['model_only']);
      expect(obs.filter(o => o.law === 'pure_unsup').map(o => o.context)).toEqual(['model_only']);

      const reachModel = obs.find(o => o.law === 'reach_big' && o.context === 'model_only')!;
      const reachAdapter = obs.find(o => o.law === 'reach_big' && o.context === 'adapter_observed' && o.adapter === 'py_mem')!;
      const failAdapter = obs.find(o => o.law === 'fail_law' && o.context === 'adapter_observed' && o.adapter === 'py_mem')!;
      expect(reachModel.status).toBe('budget_exhausted');
      expect(reachAdapter.status).toBe('covered');
      expect(failAdapter.status).toBe('failed');

      const statuses = new Set(obs.map(o => o.status));
      expect(statuses.has('covered')).toBe(true);
      expect(statuses.has('failed')).toBe(true);
      expect(statuses.has('budget_exhausted')).toBe(true);
      expect(statuses.has('unsupported')).toBe(true);
      expect(statuses.has('missing_adapter_capability')).toBe(true);

      const parsed = JSON.parse(formatCoverageReportJson(res1.report)) as {
        version: number;
        note: string;
        summary: Record<string, number>;
      };
      expect(parsed.version).toBe(1);
      expect(parsed.note).toBe(BUDGET_EXHAUSTED_NOTE);

      // Non-hollow coverage witness persisted ONLY where real trace/pureArgs evidence existed.
      const reachCacheFile = join(cacheDir, witnessFileNameForObligation(reachAdapter.obligationId));
      const noEvidenceFile = join(cacheDir, witnessFileNameForObligation('orders::pure_pos::model_only::model'));
      expect(existsSync(reachCacheFile)).toBe(true);
      expect(existsSync(noEvidenceFile)).toBe(false);
      const saved = parseCoverageWitnessJson(readFileSync(reachCacheFile, 'utf8'), reachCacheFile);
      expect(saved.trace?.steps).toHaveLength(1);

      // Without run results, freshCached MUST NOT be trusted blindly as covered!
      const resUnverified = buildPythonAreaCoverageReport({
        area,
        program: env,
        workspaceRoot: dir,
        witnessCacheDir: cacheDir,
        selectedAdapterIds: ['py_mem'],
      });
      expect(resUnverified.cacheHits).toBe(1);
      expect(resUnverified.report.obligations.every(o => o.status === 'budget_exhausted')).toBe(true);

      // Adapter crash (E509) MUST NOT mark adapter obligations covered.
      const resCrash = buildPythonAreaCoverageReport({
        area,
        program: env,
        workspaceRoot: dir,
        selectedAdapterIds: ['py_mem'],
        diagnostics: [makeDiagnostic('E509', 'orders.canon', span, "Adapter 'py_mem' crashed on handle bind.", { area: 'orders' })],
      });
      expect(resCrash.report.obligations.filter(o => o.context === 'adapter_observed').every(o => o.status === 'unsupported')).toBe(true);

      // Unexecuted adapter MUST NOT mark adapter obligations covered.
      const resSkip = buildPythonAreaCoverageReport({
        area,
        program: env,
        workspaceRoot: dir,
        selectedAdapterIds: ['py_mem'],
        executedAdapters: [],
        diagnostics: [],
      });
      expect(resSkip.report.obligations.filter(o => o.context === 'adapter_observed').every(o => o.status === 'budget_exhausted')).toBe(
        true,
      );

      // Stale guardFingerprint invalidation & regeneration with real evidence.
      const stale: CoverageWitnessFile = { ...saved, guardFingerprint: 'v1:00000000deadbeef' };
      writeFileSync(reachCacheFile, serializeCoverageWitnessJson(stale), 'utf8');
      const resStale = buildPythonAreaCoverageReport({
        area,
        program: env,
        workspaceRoot: dir,
        witnessCacheDir: cacheDir,
        selectedAdapterIds: ['py_mem'],
        executedAdapters: ['py_mem'],
        diagnostics: [],
        lawHits: [{ law: 'reach_big', context: 'adapter_observed', adapter: 'py_mem', hits: 1, runs: 50 }],
        coverageWitnessData: { 'orders::reach_big::adapter_observed::py_mem': { trace: sampleTrace, seed: 7, stateOrigin: 'reached' } },
      });
      expect(resStale.staleCacheCount).toBe(1);
      const regenerated = parseCoverageWitnessJson(readFileSync(reachCacheFile, 'utf8'), reachCacheFile);
      expect(regenerated.guardFingerprint).toBe(reachAdapter.guardFingerprint);
    });
  });
});
