import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse, type IrWorkflow, type SemType, type Span } from '../src/core/index.ts';
import { emitPythonWorkflowModule } from '../src/targets/python/codegen/workflow-emit.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from '../src/targets/python/py-runner-adapter.ts';
import { PY_RUNNER_CORE_SCRIPT } from '../src/targets/python/py-runner-core.ts';
import { PY_RUNNER_EXTRA_SCRIPT } from '../src/targets/python/py-runner-extra.ts';
import { PY_RUNNER_HELPERS_SCRIPT } from '../src/targets/python/py-runner-helpers.ts';
import { PY_RUNNER_WITNESS_SCRIPT } from '../src/targets/python/py-runner-witness.ts';
import { pythonTargetPlugin } from '../src/targets/python/plugin.ts';
import { resolvePythonExecutable } from '../src/targets/python/py-exec.ts';

const PYTHON = resolvePythonExecutable(process.cwd());
const ZERO_SPAN: Span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

function runPy(code: string, extraFiles?: Readonly<Record<string, string>>): { status: number; stdout: string; stderr: string; json?: unknown } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-f4-py-'));
  try {
    if (extraFiles !== undefined) {
      for (const [name, content] of Object.entries(extraFiles)) {
        writeFileSync(join(dir, name), content, 'utf8');
      }
    }
    const scriptPath = join(dir, '_driver.py');
    writeFileSync(scriptPath, code, 'utf8');
    const res = spawnSync(PYTHON, [scriptPath, dir], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    let json: unknown;
    if (res.status === 0 && res.stdout.trim().length > 0) {
      try {
        json = JSON.parse(res.stdout.trim());
      } catch {
        json = undefined;
      }
    }
    return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, json };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Slice F4: Python Replay, Workflows & Plugin SDK', () => {
  test('plugin.ts imports Core contracts exclusively from emitter-sdk.ts', () => {
    const src = readFileSync(join(process.cwd(), 'src/targets/python/plugin.ts'), 'utf8');
    expect(src).toContain('../../core/emitter-sdk.ts');
    expect(src).not.toMatch(/from\s+['"]\.\.\/\.\.\/core\/(?!emitter-sdk\.ts)/);
    expect(pythonTargetPlugin.id).toBe('python');
    expect(pythonTargetPlugin.runtime.bindsQualifier).toBe('python');
  });

  test('Point 5b: _sample_fallback & _sample_query_call cover entity, atom, decimal, bytes, interval without starving', () => {
    const driver = `${PY_RUNNER_CORE_SCRIPT}
${PY_RUNNER_HELPERS_SCRIPT}
${PY_RUNNER_WITNESS_SCRIPT}
${PY_RUNNER_ADAPTER_SCRIPT}
${PY_RUNNER_EXTRA_SCRIPT}

class _FakeOracle:
    class QueryCall:
        def __init__(self, query, args):
            self.query = query
            self.args = args
    @staticmethod
    def can_run_query(state, cand):
        return True
    @staticmethod
    def canon_compare(a, b):
        return -1 if a < b else (1 if a > b else 0)
    @staticmethod
    def _canon_dec_from_mantissa(mant, scale):
        return _PyDecimal(mant) / (_PyDecimal(10) ** scale)
    @staticmethod
    def interval_of(s, e):
        return {"start": s, "end": e}

state = {
    "entities": {"Order": {"Order#1": {"id": "Order#1"}, "Order#2": {"id": "Order#2"}}},
    "atoms": {"Tenant": ["Tenant#1"]},
    "imported": {},
}
rng = random.Random(42)
om = _FakeOracle()

q_types = {
    "q_combo": [
        ["o", {"kind": "entity", "name": "Order"}],
        ["t", {"kind": "atom", "name": "Tenant"}],
        ["amt", {"kind": "decimal", "precision": 6, "scale": 2}],
        ["blob", {"kind": "bytes", "min": 2, "max": 4}],
        ["win", {"kind": "interval", "elem": {"kind": "int"}}],
    ],
    "q_other": [],
}
payload = {"queryArgTypes": q_types}
picked = _sample_query_call(om, state, rng, payload, probed_queries=set())
assert picked is not None and picked.query == "q_combo", f"Expected q_combo, got {picked}"
a = picked.args
assert a["o"] in ("Order#1", "Order#2")
assert a["t"] == "Tenant#1"
assert isinstance(a["amt"], _PyDecimal)
assert isinstance(a["blob"], bytes) and 2 <= len(a["blob"]) <= 4
assert isinstance(a["win"], dict) and a["win"]["start"] <= a["win"]["end"]

# Also verify empty entity pool skips cleanly instead of returning invalid None handle
empty_state = {"entities": {}, "atoms": {}, "imported": {}}
empty_pick = _sample_query_call(om, empty_state, rng, payload, probed_queries=set())
assert empty_pick is not None and empty_pick.query == "q_other"
print(json.dumps({"picked": picked.query, "fallback": empty_pick.query, "ok": True}))
`;
    const res = runPy(driver);
    expect(res.status, res.stderr).toBe(0);
    expect(res.json).toEqual({ picked: 'q_combo', fallback: 'q_other', ok: true });
  });

  test('Point 5b: py-runner-adapter records failed_witnesses on query replay step-law failure and skips random runs after E506', () => {
    const driver = `${PY_RUNNER_CORE_SCRIPT}
${PY_RUNNER_HELPERS_SCRIPT}
${PY_RUNNER_WITNESS_SCRIPT}
${PY_RUNNER_ADAPTER_SCRIPT}
${PY_RUNNER_EXTRA_SCRIPT}

init_calls = 0

class _State:
    def __init__(self):
        self.atoms = {}
        self.entities = {}
        self.imported = {}
        self.state = {}
        self.next_id = {}
        self.bounds = {}

class _FakeOracle:
    ACTION_META = {"act": {"is_env": False}}
    @staticmethod
    def create_initial_state(bounds=None): return _State()
    @staticmethod
    def init_law_memory(s): return {}
    @staticmethod
    def check_initial_laws(s, m, ctx): return None
    @staticmethod
    def can_run_action(s, c): return True
    @staticmethod
    def advance_law_memory(s, m, c, nxt, out): return m
    @staticmethod
    def check_step_laws(s, c, nxt, out, m, ctx):
        return {"law": "bad_law", "witness": {"step": 0}}
    @staticmethod
    def step(s, c): return {"next_state": s, "outcome": {"action": "act", "result": 1}}
    @staticmethod
    def action_result_type(name): return {"kind": "int"}

class _FakeAdapter:
    name = "fake_ad"
    supports_env_actions = False
    def init(self, atoms, handles):
        global init_calls
        init_calls += 1
        return {}
    def step(self, driver, call, handles):
        return {"action": "act", "result": 1}
    def query(self, driver, qcall, handles):
        return {"query": qcall["query"], "result": 0}
    def project(self, driver, handles):
        return {"state": {}, "entities": {}}

# Override loader & call decoder for isolated harness check
_load_python_symbol = lambda ws, sf, mp, en: _FakeAdapter()
_decode_example_call = lambda om, st, pl: {"action": "act", "args": {}}
_exec_verified_step = lambda om, ad, drv, cur, hs, call, pl, codec, hint="", stats=None, out_witnesses=None: {"next_state": cur, "outcome": {"action": "act", "result": 1}}

diags = []
failed_w = []
payload = {
    "areaName": "demo",
    "specFile": "demo.canon",
    "areaSpan": {"start": {"line": 1, "col": 1, "offset": 0}, "end": {"line": 1, "col": 1, "offset": 0}},
    "workspaceRoot": ".",
    "codec": {},
    "verification": {"fc_runs": 10, "fc_max_steps": 3, "fc_seed": 1, "progress": False},
    "queryReplayPlans": [{"exampleName": "ex1", "hasCustomSetup": False, "steps": [{"kind": "action", "action": "act", "args": {}}]}],
    "lawFiles": {"bad_law": "demo.canon"},
    "lawSpans": {"bad_law": {"start": {"line": 1, "col": 1, "offset": 0}, "end": {"line": 1, "col": 1, "offset": 0}}},
}
_run_adapter_model_tests(
    _FakeOracle(),
    {"name": "fake_ad", "modulePath": "x.py", "exportName": "Fake", "span": {"start": {"line": 1, "col": 1, "offset": 0}, "end": {"line": 1, "col": 1, "offset": 0}}},
    payload, {}, diags, {}, failed_w, {},
)
assert len(diags) == 1 and diags[0]["code"] == "E506", diags
assert len(failed_w) == 1 and failed_w[0]["adapter"] == "fake_ad", failed_w
assert init_calls == 1, f"Expected 1 init call (no random runs after E506), got {init_calls}"
print(json.dumps({"step_law_witness": len(failed_w), "init_calls": init_calls}))
`;
    const res = runPy(driver);
    expect(res.status, res.stderr).toBe(0);
    expect(res.json).toEqual({ step_law_witness: 1, init_calls: 1 });
  });

  test('Point 2: Python workflows default ensures binder to result, return None for Unit, avoid deps shadowing, rollback Result err, and keep all any_of bindings', () => {
    const intTy: SemType = { kind: 'int' };
    const unitTy: SemType = { kind: 'unit' };
    const optIntTy: SemType = { kind: 'option', elem: intTy };
    const resIntTy: SemType = { kind: 'result', ok: intTy, err: intTy };
    const pairTy: SemType = { kind: 'tuple', elems: [optIntTy, resIntTy] };

    // 1. Unit workflow with implicit return + param named `deps` + unbound `ensures`
    const unitWf: IrWorkflow = {
      name: 'notify_deps',
      isPub: true,
      params: [{ name: 'deps', type: intTy, span: ZERO_SPAN }],
      returnType: unitTy,
      requires: [],
      refuses: [],
      ensures: [{ pred: { kind: 'binary', op: '==', left: { kind: 'local', name: 'result', type: unitTy, span: ZERO_SPAN }, right: { kind: 'unit', type: unitTy, span: ZERO_SPAN }, leftType: unitTy, rightType: unitTy, type: { kind: 'bool' }, span: ZERO_SPAN }, span: ZERO_SPAN }],
      body: [
        { kind: 'wf_step_action', area: 'a', action: 'ping', args: [{ kind: 'local', name: 'deps', type: intTy, span: ZERO_SPAN }], resultType: resIntTy, bind: 'r', span: ZERO_SPAN },
      ],
      span: ZERO_SPAN,
    };

    // 2. Workflow with `any_of` pattern where both branches bind `x` with different extractors (`some(x) | ok(x)`)
    const anyOfWf: IrWorkflow = {
      name: 'extract_any',
      isPub: true,
      params: [{ name: 'inp', type: pairTy, span: ZERO_SPAN }],
      returnType: intTy,
      requires: [],
      refuses: [],
      ensures: [{ pred: { kind: 'binary', op: '>', left: { kind: 'local', name: 'result', type: intTy, span: ZERO_SPAN }, right: { kind: 'int', raw: '0', value: 0n, type: intTy, span: ZERO_SPAN }, leftType: intTy, rightType: intTy, type: { kind: 'bool' }, span: ZERO_SPAN }, span: ZERO_SPAN }],
      body: [
        {
          kind: 'wf_return',
          value: {
            kind: 'match',
            byPriority: false,
            scrutinee: { kind: 'local', name: 'inp', type: pairTy, span: ZERO_SPAN },
            arms: [
              {
                pattern: {
                  kind: 'any_of',
                  type: pairTy,
                  span: ZERO_SPAN,
                  items: [
                    {
                      kind: 'tuple',
                      type: pairTy,
                      elemTypes: [optIntTy, resIntTy],
                      span: ZERO_SPAN,
                      elements: [
                        { kind: 'some', inner: { kind: 'binder', name: 'x', type: intTy, span: ZERO_SPAN }, type: optIntTy, span: ZERO_SPAN },
                        { kind: 'wildcard', type: resIntTy, span: ZERO_SPAN },
                      ],
                    },
                    {
                      kind: 'tuple',
                      type: pairTy,
                      elemTypes: [optIntTy, resIntTy],
                      span: ZERO_SPAN,
                      elements: [
                        { kind: 'none', type: optIntTy, span: ZERO_SPAN },
                        { kind: 'ok', inner: { kind: 'binder', name: 'x', type: intTy, span: ZERO_SPAN }, type: resIntTy, span: ZERO_SPAN },
                      ],
                    },
                  ],
                },
                expr: { kind: 'local', name: 'x', type: intTy, span: ZERO_SPAN },
                span: ZERO_SPAN,
              },
              {
                pattern: { kind: 'wildcard', type: pairTy, span: ZERO_SPAN },
                expr: { kind: 'int', raw: '99', value: 99n, type: intTy, span: ZERO_SPAN },
                span: ZERO_SPAN,
              },
            ],
            type: intTy,
            span: ZERO_SPAN,
          },
          span: ZERO_SPAN,
        },
      ],
      span: ZERO_SPAN,
    };

    const wfSrc = emitPythonWorkflowModule('a', [unitWf, anyOfWf]);
    expect(wfSrc).toContain('async def run_notify_deps(_wf_deps: NotifyDepsDeps, deps: int)');
    expect(wfSrc).not.toContain('getattr(deps, "store"');
    expect(wfSrc).toContain('return _check_ensures(None)');

    // Also test a real parsed spec workflow with unbound ensures clause end-to-end
    const parsed = parse(`canon 1.0
area wf_ens
pub workflow pos_val(n: Int) -> Int
  ensures result > 0
  because "Returns positive n."
{
  return n
}
`, 'wf_ens.canon');
    expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([{ file: 'wf_ens.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const res = runPy(
      `import asyncio, json, py_compile, sys, os
d = sys.argv[1]
sys.path.insert(0, d)
py_compile.compile(os.path.join(d, "wf_mod.py"), doraise=True)
import wf_mod

class _Store:
    def __init__(self): self.events = []
    def begin_tx(self): self.events.append("begin")
    def commit_tx(self): self.events.append("commit")
    def rollback_tx(self): self.events.append("rollback")

class _Act:
    def __init__(self, ret): self.ret = ret
    def ping(self, n): return self.ret(n)

class _NS:
    def __init__(self, a): self.a = a

class _Deps:
    def __init__(self, ret):
        self.store = _Store()
        self.actions = _NS(_Act(ret))

async def main():
    d_err = _Deps(lambda n: {"ok": False, "value": n})
    r_unit_err = await wf_mod.run_notify_deps(d_err, 5)
    d_ok = _Deps(lambda n: {"ok": True, "value": n})
    await wf_mod.run_notify_deps(d_ok, 5)
    d_rec = _Deps(lambda n: {"ok": False, "value": n, "extra": 1})
    await wf_mod.run_notify_deps(d_rec, 5)

    r_some = await wf_mod.run_extract_any(d_ok, (7, {"ok": False, "value": 1}))
    r_ok = await wf_mod.run_extract_any(d_ok, (None, {"ok": True, "value": 11}))
    r_neg = await wf_mod.run_extract_any(d_ok, (None, {"ok": True, "value": -3}))
    return {
        "unit_status": r_unit_err.status,
        "unit_val": r_unit_err.value,
        "tx_err": d_err.store.events,
        "tx_ok": d_ok.store.events,
        "tx_rec": d_rec.store.events,
        "some": (r_some.status, r_some.value),
        "ok": (r_ok.status, r_ok.value),
        "neg": r_neg.status,
    }

print(json.dumps(asyncio.run(main())))`,
      { 'wf_mod.py': wfSrc },
    );
    expect(res.status, res.stderr).toBe(0);
    expect(res.json).toEqual({
      unit_status: 'ok',
      unit_val: null,
      tx_err: ['begin', 'rollback'],
      tx_ok: ['begin', 'commit'],
      tx_rec: ['begin', 'commit'],
      some: ['ok', 7],
      ok: ['ok', 11],
      neg: 'ensures_violation',
    });
  });
});
