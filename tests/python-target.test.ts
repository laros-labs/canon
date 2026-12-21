import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { CanonConfigError, checkProgram, parse, parseCanonConfig, type CheckedFileInput } from '../src/core/index.ts';
import { generatePythonOracleCode, pythonTargetPlugin } from '../src/targets/python/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3') ? '/tmp/canon-py-venv/bin/python3' : 'python3';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-test-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN } });
}

function runPy(cwd: string, code: string) {
  return spawnSync(PY_BIN, ['-c', code], { cwd, encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
}

function checkSpecs(entries: readonly { readonly file: string; readonly source: string }[]) {
  const inputs: CheckedFileInput[] = entries.map(e => {
    const p = parse(e.source, e.file, { checkFileName: false });
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(p.ast).not.toBeNull();
    return { file: e.file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

const MERGE_GATE_SPEC = `canon 0.8

area merge_gate

enum PullState = open | merged | closed
enum ChecksState = pending | passing | failing
enum ReviewState = unreviewed | approved | changes_requested
  subset SubmittedVerdict = approved | changes_requested
enum MergeRefusal = checks_not_passing | approval_required
atom CommitSha bound 3

entity PullRequest bound 3 {
  var head: CommitSha
  var status: PullState
  var checks: ChecksState
  var review: ReviewState
}

grid merge_decision(checks: ChecksState, review: ReviewState) -> Result<Unit, MergeRefusal>
  because "Merging requires passing checks and approval."
{
  | checks  | review            | => decision                |
  | passing | approved          | => ok(unit)                |
  | passing | unreviewed        | => err(approval_required)  |
  | passing | changes_requested | => err(approval_required)  |
  | pending | _                 | => err(checks_not_passing) |
  | failing | _                 | => err(checks_not_passing) |
}

action open_pr(commit: CommitSha) -> PullRequest
  because "Opens PR."
{
  let pr = create PullRequest { head: commit, status: open, checks: pending, review: unreviewed }
  return pr
}

action record_checks(pr: PullRequest, outcome: ChecksState)
  because "Updates checks."
{
  requires pr.status == open
  pr.checks := outcome
}

action submit_review(pr: PullRequest, verdict: SubmittedVerdict)
  because "Submits review."
{
  requires pr.status == open
  pr.review := verdict
}

action push_commit(pr: PullRequest, next_commit: CommitSha)
  because "Resets checks and review on new commit."
{
  requires pr.status == open and pr.head != next_commit
  pr.head := next_commit
  pr.checks := pending
  pr.review := unreviewed
}

action merge_pr(pr: PullRequest) -> CommitSha ! MergeRefusal
  because "Merges when checks pass and approved."
{
  requires pr.status == open
  let gate = merge_decision(pr.checks, pr.review)
  refuse when gate == err(checks_not_passing) => checks_not_passing
  refuse when gate == err(approval_required) => approval_required
  pr.status := merged
  return pr.head
}

law merged_commit_is_immutable [reachable]
  because "Merged PR stays merged."
{
  for any step, pr: PullRequest:
    pr.status == merged implies (@stays_live: next(live(pr)) and @stays_merged: next(pr.status) == merged and @head_locked: next(pr.head) == pr.head)
}
`;

describe('Python target emitter, AST analyzer, and test runner', () => {
  test('emits and executes Python oracles for merge_gate, payments, routing, reads, div/mod, and Hypothesis', () => {
    const paymentsSrc = readFileSync(join(ROOT, 'examples/payments.canon'), 'utf8');
    const routingSrc = readFileSync(join(ROOT, 'examples/routing.canon'), 'utf8');

    const mgProg = checkSpecs([{ file: 'merge_gate.canon', source: MERGE_GATE_SPEC }]);
    const payProg = checkSpecs([{ file: 'payments.canon', source: paymentsSrc }]);
    const rtgProg = checkSpecs([{ file: 'routing.canon', source: routingSrc }]);
    const extraProg = checkSpecs([
      {
        file: 'base_cfg.canon',
        source: `canon 0.8
area base_cfg
state {
  limit: Int = 10
}
rule get_limit() -> Int because "Reads base_cfg limit." = state.limit
rule neg_div(a: Int, b: Int) -> Int because "Truncates toward zero." = a div b
rule neg_mod(a: Int, b: Int) -> Int because "Remainder keeps dividend sign." = a mod b
`,
      },
      {
        file: 'consumer.canon',
        source: `canon 0.8
area consumer
  reads base_cfg

use base_cfg::{ get_limit }

rule doubled_limit() -> Int because "Reads base_cfg limit." = get_limit() * 2
rule bool_ne_int() -> Bool because "Bool and Int are distinct." = canon_bool_check(true)
rule canon_bool_check(b: Bool) -> Bool because "Returns b." = b
`,
      },
    ]);

    const dir = makeWorkspace({
      'merge_gate_oracle_gen.py': generatePythonOracleCode(mgProg.areas.get('merge_gate')!, mgProg),
      'payments_oracle_gen.py': generatePythonOracleCode(payProg.areas.get('payments')!, payProg),
      'routing_oracle_gen.py': generatePythonOracleCode(rtgProg.areas.get('routing')!, rtgProg),
      'consumer_oracle_gen.py': generatePythonOracleCode(extraProg.areas.get('consumer')!, extraProg),
    });

    const pyCheck = runPy(
      dir,
      `
import merge_gate_oracle_gen as mg
import payments_oracle_gen as pay
import routing_oracle_gen as rtg
import consumer_oracle_gen as cons

# 1. merge_gate stateful execution, refusal rollback, and reachable law
s = mg.create_initial_state()
m = mg.init_law_memory(s)
assert mg.check_initial_laws(s, m) is None
c1, c2 = s.atoms['CommitSha'][0], s.atoms['CommitSha'][1]
res1 = mg.step_action(s, mg.ActionCall('open_pr', {'commit': c1}))
pr = res1.outcome.result
res2 = mg.step_action(res1.next_state, mg.ActionCall('record_checks', {'pr': pr, 'outcome': 'passing'}))
res3 = mg.step_action(res2.next_state, mg.ActionCall('submit_review', {'pr': pr, 'verdict': 'approved'}))
res4 = mg.step_action(res3.next_state, mg.ActionCall('push_commit', {'pr': pr, 'next_commit': c2}))
res5 = mg.step_action(res4.next_state, mg.ActionCall('record_checks', {'pr': pr, 'outcome': 'passing'}))
res6 = mg.step_action(res5.next_state, mg.ActionCall('merge_pr', {'pr': pr}))
assert res6.outcome.result == mg.err('approval_required')
assert mg.states_equal(res5.next_state, res6.next_state)

# Hypothesis strategies smoke
strats = mg.build_strategies()
assert 'PullState' in strats and strats['PullState'] is not None
sample = strats['PullState'].example()
assert sample in mg.MEMBERS_PullState

# 2. payments
ps = pay.create_initial_state()
pm = pay.init_law_memory(ps)
p1 = pay.step_action(ps, pay.ActionCall('authorize', {'key': ps.atoms['IdempotencyKey'][0]}))
h = p1.outcome.result
p2 = pay.step_action(p1.next_state, pay.ActionCall('expire_window', {'h': h}))
p3 = pay.step_action(p2.next_state, pay.ActionCall('settle_hold', {'h': h, 'outcome': 'captured'}))
p4 = pay.step_action(p3.next_state, pay.ActionCall('retry_authorize', {'h': h, 'key': ps.atoms['IdempotencyKey'][0]}))
assert p4.outcome.result == pay.ok('expired')
assert pay.check_step_laws(p3.next_state, pay.ActionCall('retry_authorize', {'h': h, 'key': ps.atoms['IdempotencyKey'][0]}), p4.next_state, p4.outcome, pm) is None

# 3. routing (lattice, grid, priority rule, union, state, [any] law)
rs = rtg.create_initial_state()
pools = rtg.eligible_pools('standard', 'deploy')
assert pools == ('reserved',)
plan = rtg.select_pool(('shared', 'reserved'), ('standard',), (), 'deploy')
assert plan == rtg.CanonVariant('assigned', ('reserved',))
assert rtg.describe_schedule(plan, 'deploy', 'ok') == 'release_annotated'
assert rtg.check_any_laws([rs]) is None

# 4. reads, div/mod truncation, bool != int
cs = cons.create_initial_state()
assert cons.doubled_limit(cs) == 20
assert cons.div_int(-7, 2) == -3
assert cons.mod_int(-7, 2) == -1
assert cons.canon_eq(True, 1) is False
assert cons.canon_eq(False, 0) is False
print('PY_ORACLE_OK')
`,
    );
    expect(pyCheck.status).toBe(0);
    expect(pyCheck.stdout).toContain('PY_ORACLE_OK');
  });

  test('CLI canon codegen --list-targets and --target python work and validate [targets.*] config', () => {
    const listRes = runCli(ROOT, ['codegen', '--list-targets']);
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('ts (aliases: typescript, ts-oracle)');
    expect(listRes.stdout).toContain('python (aliases: py, py-oracle)');

    const dir = makeWorkspace({});
    const outDir = join(dir, 'py_out');
    const genRes = runCli(ROOT, ['codegen', '--target', 'python', '--out-dir', outDir, 'examples/payments.canon']);
    expect(genRes.status).toBe(0);
    expect(existsSync(join(outDir, 'payments_oracle_gen.py'))).toBe(true);
    const pyImport = runPy(outDir, 'import payments_oracle_gen as p; s = p.create_initial_state(); print(len(s.atoms["IdempotencyKey"]))');
    expect(pyImport.status).toBe(0);
    expect(pyImport.stdout.trim()).toBe('3');

    // Target config validation
    const pyCfg = parseCanonConfig('[project]\ntarget = "python"\n[targets.python]\ntest_runner = "pytest"\n');
    expect(() => pythonTargetPlugin.validateConfig!(pyCfg)).not.toThrow();
    const badPyCfg = parseCanonConfig('[project]\ntarget = "python"\n[targets.python]\ntest_runner = "jest"\n');
    expect(() => pythonTargetPlugin.validateConfig!(badPyCfg)).toThrow(CanonConfigError);
    const badTsCfg = parseCanonConfig('[project]\ntarget = "typescript"\n[targets.typescript]\ntest_runner = "pytest"\n');
    expect(() => tsTargetPlugin.validateConfig!(badTsCfg)).toThrow(CanonConfigError);
  });

  test('Python canon check & canon diff enforce E504, E505, E512, E513, E501, E502, W514, W515, and code_surface', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[targets.python]
test_runner = "pytest"

[boundaries]
only_in = [{ packages = ["httpx"], folders = ["src/net/"] }]
banned_calls = [{ folders = ["src/billing/"], patterns = ["eval"] }]

[hygiene]
max_code_lines = 12
min_clone_nodes = 15
`,
      'specs/auth.canon': `canon 0.8
area auth
  owns code "src/auth/"
  owns enum Role

enum Role = admin | user
`,
      'specs/billing.canon': `canon 0.8
area billing
  owns code "src/billing/"
  binds schema Invoice = "../src/billing/models.py"::InvoiceModel
  binds fn missing_fn(x: Int) -> Int = "../src/billing/models.py"::nope

record Invoice {
  amount: Int
  currency: String
}
`,
      'src/auth/tokens.py': `def make_token(user_id: str) -> str:
    return f"tok_{user_id}"
`,
      'src/billing/models.py': `from pydantic import BaseModel
from src.auth.tokens import make_token
import httpx

class InvoiceModel(BaseModel):
    amount: int

def bad_eval(x: int) -> int:
    return eval("x + 1")

def shadowed_eval(eval):
    return eval(1)

def branch_role(r: str) -> int:
    match r:
        case "admin":
            return 1
        case "user":
            return 2

def clone_a(a: int, b: int) -> int:
    x = a + b
    if x > 10:
        return x * 2
    return x + 1

def clone_b(p: int, q: int) -> int:
    y = p + q
    if y > 10:
        return y * 2
    return y + 1
`,
    });

    const chk = runCli(dir, ['check', '--json']);
    expect(chk.status).toBe(1);
    const diags = JSON.parse(chk.stdout) as { code: string; message: string }[];
    const codes = new Set(diags.map(d => d.code));
    expect(codes.has('E504')).toBe(true);
    expect(codes.has('E505')).toBe(true);
    expect(codes.has('E512')).toBe(true);
    expect(codes.has('E513')).toBe(true);
    expect(diags.filter(d => d.code === 'E513')).toHaveLength(1);
    expect(codes.has('E501')).toBe(true);
    expect(codes.has('E502')).toBe(true);
    expect(codes.has('W514')).toBe(true);
    expect(codes.has('W515')).toBe(true);

    // Git diff code_surface check
    spawnSync('git', ['init', '-b', 'main'], { cwd: dir });
    spawnSync('git', ['config', 'user.email', 'test@laros.systems'], { cwd: dir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
    spawnSync('git', ['add', '.'], { cwd: dir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: dir });

    writeFileSync(
      join(dir, 'src/billing/extra.py'),
      `class LedgerRow:\n    __tablename__ = "ledger_rows"\n\ndef compute_fee(n: int) -> int:\n    return n + 1\n`,
      'utf8',
    );
    const diffRes = runCli(dir, ['diff', 'main', '--json']);
    expect(diffRes.status).toBe(0);
    const report = JSON.parse(diffRes.stdout) as { code_surface?: { newExports: string[]; newTypes: string[]; newTables: string[] } };
    expect(report.code_surface?.newExports).toContain('src/billing/extra.py::compute_fee');
    expect(report.code_surface?.newTypes).toContain('src/billing/extra.py::LedgerRow');
    expect(report.code_surface?.newTables).toContain('src/billing/extra.py::ledger_rows');
  });

  test('Python canon test verifies Pydantic binds schema, resolves W411 binds fn, and catches buggy SpecAdapter (E506)', () => {
    const adapterSpec = `canon 0.8

area counter
  owns code "src/counter/"
  binds schema CounterPayload = "../src/counter/impl.py"::CounterPayload
  binds fn double_positive(n: Int) -> Int = "../src/counter/impl.py"::double_positive
  binds adapter memory = "../src/counter/impl.py"::CounterAdapter

record CounterPayload {
  delta: Int
}

type SmallInt = Int where self >= 0 and self <= 10

state {
  total: Int = 0
}

action add(p: CounterPayload) -> Int
  because "Adds delta to total."
{
  state.total := state.total + p.delta
  return next(state.total)
}

law non_neg_double [pure]
  because "double_positive doubles input."
{
  for any x: SmallInt:
    double_positive(x) == x * 2
}

example "double_positive works via binds fn"
  because "Verifies W411 resolution during canon test."
{
  expect double_positive(4) == 8
}
`;

    const implValid = `from pydantic import BaseModel

class CounterPayload(BaseModel):
    delta: int

def double_positive(n: int) -> int:
    return n * 2

class CounterAdapter:
    def init(self, _atoms, _handles):
        return {"total": 0}

    def step(self, drv, call, _handles):
        if call["action"] == "add":
            drv["total"] += call["args"]["p"]["delta"]
            return {"action": "add", "result": drv["total"]}
        raise RuntimeError("unknown action")

    def project(self, drv, _handles):
        return {"state": {"total": drv["total"]}}
`;

    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[targets.python]
test_runner = "pytest"

[verification]
fc_runs = 15
fc_max_steps = 6
`,
      'specs/counter.canon': adapterSpec,
      'src/counter/impl.py': implValid,
    });

    const passRes = runCli(dir, ['test', '--json']);
    expect(passRes.status).toBe(0);
    const passDiags = JSON.parse(passRes.stdout) as { code: string }[];
    expect(passDiags.filter(d => d.code === 'W411' || d.code === 'E506' || d.code === 'E502')).toEqual([]);

    // Plant bug in adapter (adds 1 instead of delta) -> E506
    writeFileSync(
      join(dir, 'src/counter/impl.py'),
      implValid.replace('drv["total"] += call["args"]["p"]["delta"]', 'drv["total"] += 1'),
      'utf8',
    );
    const failRes = runCli(dir, ['test', '--json']);
    expect(failRes.status).toBe(1);
    const failDiags = JSON.parse(failRes.stdout) as { code: string }[];
    expect(failDiags.some(d => d.code === 'E506')).toBe(true);
  });

  test.each([
    ['rejects incorrect projected state even when the outcome matches', 'return 1', 2, "projected state mismatch after 'bump'"],
    [
      'reports an unexpected exception from a sequential adapter step',
      'raise RuntimeError("step sentinel")',
      1,
      'runtime error: step sentinel',
    ],
  ] as const)('Python canon test %s', (_name, step, projectedTotal, expectedMessage) => {
    const dir = makeWorkspace({
      'canon.toml': '[project]\ntarget = "python"\n[verification]\nfc_max_steps = 1\n',
      'specs/counter.canon': `canon 0.8
area counter
  binds adapter demo = "../adapter.py"::Adapter

state {
  total: Int = 0
}

action bump() -> Int
  because "Increments and returns the counter."
{
  state.total := state.total + 1
  return next(state.total)
}
`,
      'adapter.py': `class Adapter:
    def init(self, _atoms, _handles):
        return None

    def step(self, _driver, _call, _handles):
        ${step}

    def project(self, _driver, _handles):
        return {"state": {"total": ${projectedTotal}}}
`,
    });

    const result = runCli(dir, ['test', '--runs', '1', '--json']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual([
      expect.objectContaining({ code: 'E506', message: expect.stringContaining(expectedMessage) }),
    ]);
  });

  test('Python SpecAdapter sampling respects refined action types and shrinks multi-step E506 witness traces', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[verification]
fc_runs = 10
fc_max_steps = 8
fc_seed = 7
`,
      'specs/quota.canon': `canon 0.8

area quota
  owns code "src/quota/"
  binds adapter memory = "../src/quota/impl.py"::QuotaAdapter

type PosAmt = Int where self >= 1 and self <= 5

state {
  used: Int = 0
}

action noop(amt: PosAmt) -> Int
  because "Returns amt cleanly."
{
  return amt
}

action spend(amt: PosAmt) -> Bool
  because "Deducts amt if within limit 6."
{
  let allowed = state.used + amt <= 6
  if allowed {
    state.used := state.used + amt
  }
  return allowed
}
`,
      'src/quota/impl.py': `class QuotaAdapter:
    def init(self, _atoms, _handles):
        return {"used": 0}

    def step(self, drv, call, _handles):
        amt = call["args"]["amt"]
        assert 1 <= amt <= 5, f"Unrefined amt leaked: {amt}"
        if call["action"] == "noop":
            return {"action": "noop", "result": amt}
        # Buggy spend: burns quota even when rejected!
        drv["used"] += amt
        ok = drv["used"] <= 6
        return {"action": "spend", "result": ok}
`,
    });

    const res = runCli(dir, ['test', '--json']);
    expect(res.status).toBe(1);
    const diags = JSON.parse(res.stdout) as { code: string; message: string }[];
    const e506 = diags.find(d => d.code === 'E506');
    expect(e506).toBeDefined();
    expect(e506!.message).toContain('witness=');
    expect(e506!.message).not.toContain('Unrefined amt leaked');
    expect(e506!.message).not.toContain("'noop'");
  });

  test('Python --concurrency enforces E510, passes safe async/sync adapters with concurrent entity creation, and catches racy async/sync adapters (E506) including canon task verify', () => {
    const bankSpec = `canon 0.8

area conc_bank
  owns code "src/bank/"
  binds adapter no_hyd = "../src/bank/adapters.py"::no_hyd_adapter
  binds adapter safe_async = "../src/bank/adapters.py"::safe_async_adapter
  binds adapter racy_async = "../src/bank/adapters.py"::racy_async_adapter
  binds adapter safe_sync = "../src/bank/adapters.py"::safe_sync_adapter
  binds adapter racy_sync = "../src/bank/adapters.py"::racy_sync_adapter

entity Bucket bound 3 {
  var units: Int
}

type SmallInt = Int where self >= 1 and self <= 5

state {
  reserved: Int = 0
}

action open_bucket() -> Bucket
  because "Creates a funded bucket."
{
  let b = create Bucket { units: 5 }
  return b
}

action reserve(b: Bucket, n: SmallInt) -> Bool
  because "Atomically reserves up to available bucket units."
{
  let can_take = b.units >= n
  if can_take {
    b.units := b.units - n
    state.reserved := state.reserved + n
  }
  return can_take
}
`;

    const adaptersPy = `import asyncio
import threading
import time

class NoHydrateAdapter:
    name = "no_hyd"
    def init(self, _atoms, _handles):
        return {}
    def step(self, _drv, _call, _handles):
        return True

def _make_async_adapter(name: str, racy: bool):
    class AsyncBankAdapter:
        def __init__(self):
            self.name = name
        async def init(self, _atoms, _handles):
            return {"seq": 0, "buckets": {}, "reserved": 0, "lock": asyncio.Lock()}
        async def hydrate(self, s, handles):
            buckets = {}
            max_seq = 0
            for h, row in s.entities["Bucket"].items():
                rid = f"b-{h}"
                handles.bind(h, rid)
                buckets[rid] = row.units
                max_seq += 1
            return {"seq": max_seq, "buckets": buckets, "reserved": s.state["reserved"], "lock": asyncio.Lock()}
        async def project(self, drv, handles):
            return {
                "entities": {"Bucket": {handles.to_spec("Bucket", rid): {"units": units} for rid, units in drv["buckets"].items()}},
                "state": {"reserved": drv["reserved"]},
            }
        async def step(self, drv, call, handles):
            async def _exec():
                if call["action"] == "open_bucket":
                    drv["seq"] += 1
                    rid = f"b-{drv['seq']}-{len(drv['buckets'])}"
                    drv["buckets"][rid] = 5
                    return {"action": "open_bucket", "result": handles.created("Bucket", rid)}
                if call["action"] == "reserve":
                    rid = handles.to_real(call["args"]["b"])
                    n = call["args"]["n"]
                    avail = drv["buckets"].get(rid, 0)
                    await asyncio.sleep(0)
                    if avail >= n:
                        drv["buckets"][rid] = avail - n
                        drv["reserved"] += n
                        return {"action": "reserve", "result": True}
                    return {"action": "reserve", "result": False}
                raise RuntimeError(f"Unknown action {call['action']}")
            if racy:
                return await _exec()
            async with drv["lock"]:
                return await _exec()
    return AsyncBankAdapter()

def _make_sync_adapter(name: str, racy: bool):
    class SyncBankAdapter:
        def __init__(self):
            self.name = name
        def init(self, _atoms, _handles):
            return {"seq": 0, "buckets": {}, "reserved": 0, "lock": threading.Lock()}
        def hydrate(self, s, handles):
            buckets = {}
            max_seq = 0
            for h, row in s.entities["Bucket"].items():
                rid = f"b-{h}"
                handles.bind(h, rid)
                buckets[rid] = row.units
                max_seq += 1
            return {"seq": max_seq, "buckets": buckets, "reserved": s.state["reserved"], "lock": threading.Lock()}
        def project(self, drv, handles):
            return {
                "entities": {"Bucket": {handles.to_spec("Bucket", rid): {"units": units} for rid, units in drv["buckets"].items()}},
                "state": {"reserved": drv["reserved"]},
            }
        def step(self, drv, call, handles):
            def _exec():
                if call["action"] == "open_bucket":
                    drv["seq"] += 1
                    rid = f"b-{drv['seq']}-{len(drv['buckets'])}"
                    drv["buckets"][rid] = 5
                    return {"action": "open_bucket", "result": handles.created("Bucket", rid)}
                if call["action"] == "reserve":
                    rid = handles.to_real(call["args"]["b"])
                    n = call["args"]["n"]
                    avail = drv["buckets"].get(rid, 0)
                    if racy:
                        time.sleep(0.002)
                    if avail >= n:
                        drv["buckets"][rid] = avail - n
                        drv["reserved"] += n
                        return {"action": "reserve", "result": True}
                    return {"action": "reserve", "result": False}
                raise RuntimeError(f"Unknown action {call['action']}")
            if racy:
                return _exec()
            with drv["lock"]:
                return _exec()
    return SyncBankAdapter()

no_hyd_adapter = NoHydrateAdapter()
safe_async_adapter = _make_async_adapter("safe_async", False)
racy_async_adapter = _make_async_adapter("racy_async", True)
safe_sync_adapter = _make_sync_adapter("safe_sync", False)
racy_sync_adapter = _make_sync_adapter("racy_sync", True)
`;

    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[verification]
fc_runs = 6
fc_max_steps = 4
fc_seed = 42

[verification.adapters.safe_async]
concurrency_trials = 3

[verification.adapters.racy_async]
concurrency_trials = 4

[verification.adapters.safe_sync]
concurrency_trials = 3

[verification.adapters.racy_sync]
concurrency_trials = 4
`,
      'specs/conc_bank.canon': bankSpec,
      'src/bank/adapters.py': adaptersPy,
    });

    // 1. Missing hydrate()/project() -> E510
    const noHydRes = runCli(dir, ['test', '--adapter', 'no_hyd', '--concurrency', '--runs', '4', '--json']);
    expect(noHydRes.status).toBe(1);
    expect((JSON.parse(noHydRes.stdout) as { code: string }[]).some(d => d.code === 'E510')).toBe(true);

    // 2. Async mutexed adapter passes sequential & concurrency
    const safeAsyncRes = runCli(dir, ['test', '--adapter', 'safe_async', '--concurrency', '--runs', '6', '--json']);
    expect(safeAsyncRes.status).toBe(0);
    expect(JSON.parse(safeAsyncRes.stdout)).toEqual([]);

    // 3. Async racy adapter passes sequential but fails concurrency with E506
    const racyAsyncSeq = runCli(dir, ['test', '--adapter', 'racy_async', '--runs', '6', '--json']);
    expect(racyAsyncSeq.status).toBe(0);
    const racyAsyncConc = runCli(dir, ['test', '--adapter', 'racy_async', '--concurrency', '--runs', '6', '--json']);
    expect(racyAsyncConc.status).toBe(1);
    expect((JSON.parse(racyAsyncConc.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    // 4. Sync Lock-protected adapter passes sequential & concurrency
    const safeSyncRes = runCli(dir, ['test', '--adapter', 'safe_sync', '--concurrency', '--runs', '6', '--json']);
    expect(safeSyncRes.status).toBe(0);
    expect(JSON.parse(safeSyncRes.stdout)).toEqual([]);

    // 5. Sync racy adapter passes sequential but fails concurrency with E506
    const racySyncSeq = runCli(dir, ['test', '--adapter', 'racy_sync', '--runs', '6', '--json']);
    expect(racySyncSeq.status).toBe(0);
    const racySyncConc = runCli(dir, ['test', '--adapter', 'racy_sync', '--concurrency', '--runs', '6', '--json']);
    expect(racySyncConc.status).toBe(1);
    expect((JSON.parse(racySyncConc.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    // 6. canon task verify respects verify.concurrency on Python targets
    const safeOnlySpec = bankSpec
      .split('\n')
      .filter(l => !l.includes('racy_') && !l.includes('no_hyd'))
      .join('\n');
    const taskDir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[verification]
fc_runs = 6
fc_max_steps = 4
fc_seed = 42
`,
      'specs/conc_bank.canon': safeOnlySpec,
      'src/bank/adapters.py': adaptersPy,
    });
    spawnSync('git', ['init', '-b', 'main'], { cwd: taskDir });
    spawnSync('git', ['config', 'user.email', 'test@laros.systems'], { cwd: taskDir });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: taskDir });
    spawnSync('git', ['add', '.'], { cwd: taskDir });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: taskDir });

    writeFileSync(
      join(taskDir, 'src/bank/adapters.py'),
      adaptersPy.replace('_make_async_adapter("safe_async", False)', '_make_async_adapter("safe_async", True)'),
      'utf8',
    );
    mkdirSync(join(taskDir, '.canon'), { recursive: true });
    writeFileSync(
      join(taskDir, '.canon/task.canon'),
      `canon task 0.8

task refactor "Verify Python concurrency in task verify" {
  base: "main"
  decision: "ADR-099"
  scope {
    allow_code: [owns(conc_bank)]
  }
  verify {
    areas: [conc_bank]
    concurrency: true
  }
}
`,
      'utf8',
    );
    const taskVerifyRes = runCli(taskDir, ['task', 'verify', '--json']);
    expect(taskVerifyRes.status).toBe(1);
    expect((JSON.parse(taskVerifyRes.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);
  }, 30_000);

  test('Python --concurrency regression fixes: initial-state race, one-order pairs, empty-pool W406, typed handle remapping, shared self.lock, and wrapped async methods', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[verification]
fc_runs = 8
fc_max_steps = 4
fc_seed = 42
`,
      'specs/init_race.canon': `canon 0.8

area init_race
  owns code "src/init_race/"
  binds adapter init_ad = "../src/init_race/ad.py"::init_adapter

type SmallInt = Int where self >= 1 and self <= 3

state {
  count: Int = 0
}

action inc(d: SmallInt) -> Int
  because "Increments count."
{
  if state.count < 10 {
    state.count := state.count + d
  }
  return next(state.count)
}
`,
      'src/init_race/ad.py': `import asyncio

class InitRaceAdapter:
    def __init__(self):
        self.lock = asyncio.Lock()

    async def init(self, _a, _h):
        return {"count": 0}

    async def hydrate(self, s, _h):
        return {"count": s.state["count"]}

    async def project(self, drv, _h):
        return {"state": {"count": drv["count"]}}

    async def step(self, drv, call, _h):
        d = call["args"]["d"]
        if drv["count"] == 0:
            cur = drv["count"]
            await asyncio.sleep(0)
            if cur < 10:
                drv["count"] = cur + d
            return {"action": "inc", "result": drv["count"]}
        async with self.lock:
            await asyncio.sleep(0)
            if drv["count"] < 10:
                drv["count"] += d
            return {"action": "inc", "result": drv["count"]}

init_adapter = InitRaceAdapter()
`,
      'specs/one_shot.canon': `canon 0.8

area one_shot
  owns code "src/one_shot/"
  binds adapter shot_ad = "../src/one_shot/ad.py"::shot_adapter

state {
  claimed: Bool = false
}

action claim() -> Bool
  because "One-shot claim disabled once claimed."
{
  requires not state.claimed
  state.claimed := true
  return true
}
`,
      'src/one_shot/ad.py': `class OneShotAdapter:
    def init(self, _a, _h):
        return {"claimed": False}
    def hydrate(self, s, _h):
        return {"claimed": s.state["claimed"]}
    def project(self, drv, _h):
        return {"state": {"claimed": drv["claimed"]}}
    def step(self, drv, _c, _h):
        drv["claimed"] = True
        return {"action": "claim", "result": True}

shot_adapter = OneShotAdapter()
`,
      'specs/one_order.canon': `canon 0.8

area one_order
  owns code "src/one_order/"
  binds adapter racy_order = "../src/one_order/ad.py"::racy_order

state {
  claimed: Bool = false
  reads: Int = 0
}

action peek() -> Int
  because "Reads counter while unclaimed."
{
  requires not state.claimed
  state.reads := state.reads + 1
  return next(state.reads)
}

action claim() -> Bool
  because "Claims once."
{
  requires not state.claimed
  state.claimed := true
  return true
}
`,
      'src/one_order/ad.py': `import asyncio

class RacyOneOrderAdapter:
    async def init(self, _a, _h):
        return {"claimed": False, "reads": 0}
    async def hydrate(self, s, _h):
        return {"claimed": s.state["claimed"], "reads": s.state["reads"]}
    async def project(self, drv, _h):
        return {"state": {"claimed": drv["claimed"], "reads": drv["reads"]}}
    async def step(self, drv, call, _h):
        if call["action"] == "peek":
            cur = drv["reads"]
            await asyncio.sleep(0)
            drv["reads"] = cur + 1
            return {"action": "peek", "result": drv["reads"]}
        await asyncio.sleep(0)
        if drv["claimed"]:
            raise RuntimeError("already claimed")
        drv["claimed"] = True
        return {"action": "claim", "result": True}

racy_order = RacyOneOrderAdapter()
`,
      'specs/typed_str.canon': `canon 0.8

area typed_str
  owns code "src/typed_str/"
  binds adapter lock_str = "../src/typed_str/ad.py"::lock_str
  binds adapter safe_wrapped = "../src/typed_str/ad.py"::safe_wrapped
  binds adapter racy_wrapped = "../src/typed_str/ad.py"::racy_wrapped

entity Bucket bound 3 {
  var label: String
}

action open_literal() -> List<String>
  because "Creates a Bucket but returns literal strings including Bucket#0."
{
  let b = create Bucket { label: "x" }
  return ["Bucket#0", "ok"]
}
`,
      'src/typed_str/ad.py': `import asyncio

class SharedLockStringAdapter:
    def __init__(self):
        self.lock = asyncio.Lock()

    async def init(self, _a, _h):
        return {"seq": 0, "buckets": {}}

    async def hydrate(self, s, handles):
        buckets = {}
        for h, row in s.entities["Bucket"].items():
            rid = f"b-{h}"
            handles.bind(h, rid)
            buckets[rid] = row.label
        return {"seq": len(buckets), "buckets": buckets}

    async def project(self, drv, handles):
        return {
            "entities": {"Bucket": {handles.to_spec("Bucket", rid): {"label": lbl} for rid, lbl in drv["buckets"].items()}},
            "state": {},
        }

    async def step(self, drv, _call, handles):
        async with self.lock:
            await asyncio.sleep(0)
            drv["seq"] += 1
            rid = f"b-{drv['seq']}-{len(drv['buckets'])}"
            drv["buckets"][rid] = "x"
            handles.created("Bucket", rid)
            return {"action": "open_literal", "result": ["Bucket#0", "ok"]}

class WrappedAsyncAdapter:
    def __init__(self, racy: bool):
        self.racy = racy
        self.lock = asyncio.Lock()

    def init(self, _a, _h):
        async def _fn():
            return {"seq": 0, "buckets": {}}
        return _fn()

    def hydrate(self, s, handles):
        async def _fn():
            buckets = {}
            for h, row in s.entities["Bucket"].items():
                rid = f"w-{h}"
                handles.bind(h, rid)
                buckets[rid] = row.label
            return {"seq": len(buckets), "buckets": buckets}
        return _fn()

    def project(self, drv, handles):
        async def _fn():
            return {
                "entities": {"Bucket": {handles.to_spec("Bucket", rid): {"label": lbl} for rid, lbl in drv["buckets"].items()}},
                "state": {},
            }
        return _fn()

    def step(self, drv, _call, handles):
        async def _fn():
            if self.racy:
                seq = drv["seq"]
                await asyncio.sleep(0)
                drv["seq"] = seq + 1
                rid = f"w-{drv['seq']}-{len(drv['buckets'])}"
                if len(drv["buckets"]) == 0:
                    drv["buckets"][rid] = "x"
                handles.created("Bucket", rid)
                return {"action": "open_literal", "result": ["Bucket#0", "ok"]}
            async with self.lock:
                await asyncio.sleep(0)
                drv["seq"] += 1
                rid = f"w-{drv['seq']}-{len(drv['buckets'])}"
                drv["buckets"][rid] = "x"
                handles.created("Bucket", rid)
                return {"action": "open_literal", "result": ["Bucket#0", "ok"]}
        return _fn()

lock_str = SharedLockStringAdapter()
safe_wrapped = WrappedAsyncAdapter(False)
racy_wrapped = WrappedAsyncAdapter(True)
`,
    });

    // 1. Initial-state race (only count == 0 is racy) is caught under --concurrency
    const initSeq = runCli(dir, ['test', '--area', 'init_race', '--runs', '8', '--json']);
    expect(initSeq.status).toBe(0);
    const initConc = runCli(dir, ['test', '--area', 'init_race', '--concurrency', '--runs', '8', '--json']);
    expect(initConc.status).toBe(1);
    expect((JSON.parse(initConc.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    // 2. Empty concurrency trial pool emits explicit W406 warning
    const emptyConc = runCli(dir, ['test', '--area', 'one_shot', '--concurrency', '--runs', '4', '--json']);
    expect(emptyConc.status).toBe(0);
    const emptyDiags = JSON.parse(emptyConc.stdout) as { code: string; message: string }[];
    expect(emptyDiags.some(d => d.code === 'W406' && d.message.includes('exercised 0 trials'))).toBe(true);

    // 3. One-legal-order pair (peek -> claim) runs trials and catches racy adapter with E506
    const oneOrderConc = runCli(dir, ['test', '--area', 'one_order', '--concurrency', '--runs', '6', '--json']);
    expect(oneOrderConc.status).toBe(1);
    expect((JSON.parse(oneOrderConc.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);

    // 4. Shared self.lock across trials + type-directed handle remapping (literal "Bucket#0" preserved)
    const lockStrConc = runCli(dir, ['test', '--area', 'typed_str', '--adapter', 'lock_str', '--concurrency', '--runs', '8', '--json']);
    expect(lockStrConc.status).toBe(0);
    expect(JSON.parse(lockStrConc.stdout)).toEqual([]);

    // 5. Wrapped async def methods (returning coroutines) pass when safe and fail with E506 when racy
    const safeWrapConc = runCli(dir, [
      'test',
      '--area',
      'typed_str',
      '--adapter',
      'safe_wrapped',
      '--concurrency',
      '--runs',
      '6',
      '--json',
    ]);
    expect(safeWrapConc.status).toBe(0);
    expect(JSON.parse(safeWrapConc.stdout)).toEqual([]);
    const racyWrapConc = runCli(dir, [
      'test',
      '--area',
      'typed_str',
      '--adapter',
      'racy_wrapped',
      '--concurrency',
      '--runs',
      '6',
      '--json',
    ]);
    expect(racyWrapConc.status).toBe(1);
    expect((JSON.parse(racyWrapConc.stdout) as { code: string }[]).some(d => d.code === 'E506')).toBe(true);
  }, 30_000);

  test('Python --concurrency preserves sync exceptions containing "event loop" (E506) and awaits wrapped async teardown', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
specs_dir = "specs"
gen_dir = "gen"
target = "python"

[verification]
fc_runs = 6
fc_max_steps = 3
fc_seed = 42
`,
      'specs/sync_wrap.canon': `canon 0.8

area sync_wrap
  owns code "src/sync_wrap/"
  binds adapter sync_err = "../src/sync_wrap/ad.py"::sync_err
  binds adapter sync_td = "../src/sync_wrap/ad.py"::sync_td

state {
  ticks: Int = 0
}

action tick() -> Int
  because "Advances tick."
{
  state.ticks := state.ticks + 1
  return next(state.ticks)
}
`,
      'src/sync_wrap/ad.py': `import threading
import time

class SyncOverlapErrorAdapter:
    def __init__(self):
        self.guard = threading.Lock()
        self.in_flight = 0

    def init(self, _a, _h):
        return {"ticks": 0}

    def hydrate(self, s, _h):
        return {"ticks": s.state["ticks"]}

    def project(self, drv, _h):
        return {"state": {"ticks": drv["ticks"]}}

    def step(self, drv, _c, _h):
        with self.guard:
            self.in_flight += 1
            concurrent = self.in_flight > 1
        try:
            time.sleep(0.005)
            with self.guard:
                concurrent = concurrent or self.in_flight > 1
            if concurrent:
                raise RuntimeError("overlapping sync step outside event loop")
            with self.guard:
                drv["ticks"] += 1
                return {"action": "tick", "result": drv["ticks"]}
        finally:
            with self.guard:
                self.in_flight -= 1

class WrappedTeardownAdapter:
    def __init__(self):
        self.busy = False
        self.lock = threading.Lock()

    def init(self, _a, _h):
        return {"ticks": 0}

    def hydrate(self, s, _h):
        if self.busy:
            raise RuntimeError("previous trial teardown was skipped")
        self.busy = True
        return {"ticks": s.state["ticks"]}

    def project(self, drv, _h):
        return {"state": {"ticks": drv["ticks"]}}

    def step(self, drv, _c, _h):
        with self.lock:
            drv["ticks"] += 1
            return {"action": "tick", "result": drv["ticks"]}

    def teardown(self, _drv):
        async def _cleanup():
            self.busy = False
        return _cleanup()

sync_err = SyncOverlapErrorAdapter()
sync_td = WrappedTeardownAdapter()
`,
    });

    // 1. Sync adapter throwing RuntimeError("...event loop...") on overlap must fail E506 (not retry serially on asyncio)
    const errSeq = runCli(dir, ['test', '--adapter', 'sync_err', '--runs', '4', '--json']);
    expect(errSeq.status).toBe(0);
    const errConc = runCli(dir, ['test', '--adapter', 'sync_err', '--concurrency', '--runs', '6', '--json']);
    expect(errConc.status).toBe(1);
    const errDiags = JSON.parse(errConc.stdout) as { code: string; message: string }[];
    expect(errDiags.some(d => d.code === 'E506' && d.message.includes('overlapping sync step outside event loop'))).toBe(true);

    // 2. Plain def teardown() returning a coroutine is awaited before the next trial starts
    const tdConc = runCli(dir, ['test', '--adapter', 'sync_td', '--concurrency', '--runs', '6', '--json']);
    expect(tdConc.status).toBe(0);
    expect(JSON.parse(tdConc.stdout)).toEqual([]);
  }, 20_000);

  test('Python --concurrency remaps entity handles nested in record returns', () => {
    const dir = makeWorkspace({
      'canon.toml': '[project]\ntarget = "python"\n[verification]\nfc_max_steps = 3\n',
      'specs/buckets.canon': `canon 0.8
area buckets
  binds adapter demo = "../adapter.py"::Adapter

entity Bucket bound 3 {
  var units: Int
}

record OpenedBucket {
  refs: List<Bucket>
  label: String
}

action open_bucket() -> OpenedBucket
  because "Returns a new entity and an unrelated handle-shaped label."
{
  let b = create Bucket { units: 5 }
  return OpenedBucket { refs: [b], label: "Bucket#0" }
}
`,
      'adapter.py': `from threading import Lock

class Adapter:
    def init(self, _atoms, _handles):
        return {}, Lock()

    def hydrate(self, snapshot, handles):
        rows = {}
        for handle, bucket in snapshot.entities["Bucket"].items():
            real_id = f"restored-{handle}"
            handles.bind(handle, real_id)
            rows[real_id] = bucket.units
        return rows, Lock()

    def step(self, driver, _call, handles):
        rows, lock = driver
        with lock:
            real_id = f"new-{len(rows)}"
            rows[real_id] = 5
            handle = handles.created("Bucket", real_id)
            return {"action": "open_bucket", "result": {"refs": [handle], "label": "Bucket#0"}}

    def project(self, driver, handles):
        rows, _ = driver
        return {"entities": {"Bucket": {handles.to_spec("Bucket", real_id): {"units": units} for real_id, units in rows.items()}}}
`,
    });

    const result = runCli(dir, ['test', '--concurrency', '--runs', '8', '--seed', '42', '--json']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([]);
  });

  test.each([
    [
      'rejects extra tuple items',
      { declarations: '', returnType: '(Int, Bool)', oracleValue: '(7, true)', validValue: '(7, True)', invalidValue: '(7, True, 99)' },
    ],
    [
      'rejects a numeric Result.ok tag',
      {
        declarations: 'enum Failure = inactive\n\n',
        returnType: 'Int ! Failure',
        oracleValue: '7',
        validValue: '{"ok": True, "value": 7}',
        invalidValue: '{"ok": 1, "value": 7}',
      },
    ],
  ] as const)('Python compound return decoding %s', (_name, fixture) => {
    const workspaceFor = (adapterValue: string): string =>
      makeWorkspace({
        'canon.toml': '[project]\ntarget = "python"\n[verification]\nfc_max_steps = 1\n',
        'specs/compound.canon': `canon 0.8
area compound
  binds adapter demo = "../adapter.py"::Adapter

${fixture.declarations}action inspect_value() -> ${fixture.returnType}
  because "Returns the expected compound value."
{
  return ${fixture.oracleValue}
}
`,
        'adapter.py': `class Adapter:
    def init(self, _atoms, _handles):
        return None

    def step(self, _driver, _call, _handles):
        return {"action": "inspect_value", "result": ${adapterValue}}
`,
      });
    const args = ['test', '--runs', '1', '--json'];

    const valid = runCli(workspaceFor(fixture.validValue), args);
    expect(valid.status).toBe(0);
    expect(JSON.parse(valid.stdout)).toEqual([]);

    const invalid = runCli(workspaceFor(fixture.invalidValue), args);
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout)).toEqual([
      expect.objectContaining({ code: 'E506', message: expect.stringContaining("outcome mismatch on 'inspect_value'") }),
    ]);
  });

  test('Python strict wire decoding rejects coerced Int/Bool/String/Unit in adapters and binds fn (E506/E401/E403)', () => {
    const dir = makeWorkspace({
      'canon.toml': `[project]
target = "python"

[codec]
int = "number"
`,
      'specs/counting.canon': `canon 0.8
area counting
  binds adapter demo = "../adapter.py"::Adapter

action count_items() -> Int
  because "The count is one."
{
  return 1
}
`,
      'adapter.py': `import os

class Adapter:
    def init(self, _atoms, _handles):
        return None

    def step(self, _driver, _call, _handles):
        return {
            "exact_int": 1,
            "fraction": 1.5,
            "whole_float": 1.0,
            "string": "1",
            "boolean": True,
        }[os.environ["CASE"]]
`,
    });

    const runWithCase = (cwd: string, variant: string, extraArgs: string[] = []) =>
      spawnSync('bun', [BIN, 'test', '--runs', '1', '--json', ...extraArgs], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN, CASE: variant },
      });

    const passRes = runWithCase(dir, 'exact_int');
    expect(passRes.status).toBe(0);
    expect(JSON.parse(passRes.stdout)).toEqual([]);

    const expectedGot: Record<string, string> = { fraction: 'got 1.5.', whole_float: 'got 1.0.', string: "got '1'.", boolean: 'got True.' };
    for (const variant of ['fraction', 'whole_float', 'string', 'boolean'] as const) {
      const failRes = runWithCase(dir, variant);
      expect(failRes.status).toBe(1);
      const diags = JSON.parse(failRes.stdout) as { code: string; message: string }[];
      expect(diags.some(d => d.code === 'E506' && d.message.includes(expectedGot[variant]!))).toBe(true);
    }

    // Strict decoding for Bool, String, Unit actions and mistyped binds fn
    const primDir = makeWorkspace({
      'canon.toml': `[project]
target = "python"

[codec]
int = "number"
`,
      'specs/prims.canon': `canon 0.8
area prims
  binds adapter demo = "../adapter.py"::PrimAdapter
  binds fn ext_int() -> Int = "../adapter.py"::ext_int

action get_bool() -> Bool because "Always true." { return true }
action get_str() -> String because "Always ok." { return "ok" }
action do_unit() -> Unit because "Returns unit." {}

law ext_matches [pure] because "ext_int must return strict Int == 1." {
  ext_int() == 1
}

example "ext_int strict check" because "Fails when ext_int returns mistyped value." {
  expect ext_int() == 1
}
`,
      'adapter.py': `import os

def ext_int():
    return {"ok": 1, "bool": True, "float": 1.5, "str": "1"}[os.environ.get("EXT_CASE", "ok")]

class PrimAdapter:
    def init(self, _atoms, _handles):
        return None

    def step(self, _driver, call, _handles):
        act = call["action"]
        bad = os.environ.get("BAD_ACT", "")
        if act == "get_bool":
            return {"int": 1, "str": "true"}.get(bad, True) if bad in ("int", "str") else True
        if act == "get_str":
            return 1 if bad == "get_str" else "ok"
        if act == "do_unit":
            return 1 if bad == "do_unit" else None
        return None
`,
    });

    const runPrim = (envVars: Record<string, string>) =>
      spawnSync('bun', [BIN, 'test', '--runs', '5', '--json'], {
        cwd: primDir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN, ...envVars },
      });

    const primOk = runPrim({});
    expect(primOk.status).toBe(0);
    expect(JSON.parse(primOk.stdout)).toEqual([]);

    for (const badAct of ['int', 'str', 'get_str', 'do_unit']) {
      const res = runPrim({ BAD_ACT: badAct });
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string }[];
      expect(diags.some(d => d.code === 'E506')).toBe(true);
    }

    for (const extCase of ['bool', 'float', 'str']) {
      const res = runPrim({ EXT_CASE: extCase });
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string }[];
      expect(diags.some(d => d.code === 'E401' || d.code === 'E403')).toBe(true);
    }

    // Union variant payload arity check (must reject extra, missing, or omitted args)
    const unionDir = makeWorkspace({
      'canon.toml': `[project]
target = "python"

[codec]
int = "number"
`,
      'specs/events.canon': `canon 0.8
area events
  binds adapter demo = "../adapter.py"::EventAdapter

type Event = empty | received(Int)

action emit_received() -> Event because "Emits received(7)." { return received(7) }
action emit_empty() -> Event because "Emits empty." { return empty }
`,
      'adapter.py': `import os

class EventAdapter:
    def init(self, _atoms, _handles):
        return None

    def step(self, _driver, call, _handles):
        mode = os.environ.get("EV_MODE", "ok")
        if call["action"] == "emit_received":
            return {
                "ok": {"kind": "received", "args": [7]},
                "extra": {"kind": "received", "args": [7, 99]},
                "missing": {"kind": "received", "args": []},
                "omitted": {"kind": "received"},
            }.get(mode, {"kind": "received", "args": [7]})
        return {
            "empty_extra": {"kind": "empty", "args": [1]},
        }.get(mode, {"kind": "empty"})
`,
    });

    const runUnion = (mode: string) =>
      spawnSync('bun', [BIN, 'test', '--runs', '4', '--json'], {
        cwd: unionDir,
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN, EV_MODE: mode },
      });

    const uOk = runUnion('ok');
    expect(uOk.status).toBe(0);
    expect(JSON.parse(uOk.stdout)).toEqual([]);

    for (const badMode of ['extra', 'missing', 'omitted', 'empty_extra']) {
      const res = runUnion(badMode);
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string }[];
      expect(diags.some(d => d.code === 'E506')).toBe(true);
    }
  }, 20_000);
});
