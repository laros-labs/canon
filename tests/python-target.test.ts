import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  CanonConfigError,
  checkProgram,
  parse,
  parseCanonConfig,
  type CheckedFileInput,
} from '../src/core/index.ts';
import { generatePythonOracleCode, pythonTargetPlugin } from '../src/targets/python/index.ts';
import { tsTargetPlugin } from '../src/targets/ts/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const PY_BIN = existsSync('/tmp/canon-py-venv/bin/python3')
  ? '/tmp/canon-py-venv/bin/python3'
  : 'python3';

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
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', CANON_PYTHON: PY_BIN },
  });
}

function runPy(cwd: string, code: string) {
  return spawnSync(PY_BIN, ['-c', code], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
}

function checkSpecs(entries: readonly { readonly file: string; readonly source: string }[]) {
  const inputs: CheckedFileInput[] = entries.map((e) => {
    const p = parse(e.source, e.file, { checkFileName: false });
    expect(p.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(p.ast).not.toBeNull();
    return { file: e.file, ast: p.ast! };
  });
  const checked = checkProgram(inputs);
  expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  return checked.program;
}

const MERGE_GATE_SPEC = `canon 0.6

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
        source: `canon 0.6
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
        source: `canon 0.6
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
      'specs/auth.canon': `canon 0.6
area auth
  owns code "src/auth/"
  owns enum Role

enum Role = admin | user
`,
      'specs/billing.canon': `canon 0.6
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
    const codes = new Set(diags.map((d) => d.code));
    expect(codes.has('E504')).toBe(true);
    expect(codes.has('E505')).toBe(true);
    expect(codes.has('E512')).toBe(true);
    expect(codes.has('E513')).toBe(true);
    expect(diags.filter((d) => d.code === 'E513')).toHaveLength(1);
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
    const report = JSON.parse(diffRes.stdout) as {
      code_surface?: { newExports: string[]; newTypes: string[]; newTables: string[] };
    };
    expect(report.code_surface?.newExports).toContain('src/billing/extra.py::compute_fee');
    expect(report.code_surface?.newTypes).toContain('src/billing/extra.py::LedgerRow');
    expect(report.code_surface?.newTables).toContain('src/billing/extra.py::ledger_rows');
  });

  test('Python canon test verifies Pydantic binds schema, resolves W411 binds fn, and catches buggy SpecAdapter (E506)', () => {
    const adapterSpec = `canon 0.6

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
    expect(passDiags.filter((d) => d.code === 'W411' || d.code === 'E506' || d.code === 'E502')).toEqual([]);

    // Plant bug in adapter (adds 1 instead of delta) -> E506
    writeFileSync(
      join(dir, 'src/counter/impl.py'),
      implValid.replace('drv["total"] += call["args"]["p"]["delta"]', 'drv["total"] += 1'),
      'utf8',
    );
    const failRes = runCli(dir, ['test', '--json']);
    expect(failRes.status).toBe(1);
    const failDiags = JSON.parse(failRes.stdout) as { code: string }[];
    expect(failDiags.some((d) => d.code === 'E506')).toBe(true);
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
      'specs/quota.canon': `canon 0.6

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
    const e506 = diags.find((d) => d.code === 'E506');
    expect(e506).toBeDefined();
    expect(e506!.message).toContain('witness=');
    expect(e506!.message).not.toContain('Unrefined amt leaked');
    expect(e506!.message).not.toContain("'noop'");
  });
});
