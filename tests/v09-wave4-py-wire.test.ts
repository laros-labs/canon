import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEmitterProgramBundle, checkProgram, DEFAULT_CANON_CONFIG, parse, parseCanonConfig } from '../src/core/index.ts';
import { compilePythonFamily, generatePythonAppCode, generatePythonPydanticCode, pythonFamilyEmitter, pythonTargetPlugin } from '../src/targets/python/index.ts';

const VENV_PY = '/home/marti/repos/specs/.venv/bin/python';

function checkSpec(source: string, file = 'wave4_py.canon') {
  const parsed = parse(source, file);
  const parseErrs = parsed.diagnostics.filter(d => d.severity === 'error');
  expect(parseErrs).toEqual([]);
  expect(parsed.ast).not.toBeNull();
  const checked = checkProgram([{ file, ast: parsed.ast! }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  expect(errs).toEqual([]);
  return checked.program;
}

function runVenvPy(
  modules: Readonly<Record<string, string>>,
  script: string,
): { status: number; stdout: string; stderr: string; parsed?: unknown } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w4-py-'));
  try {
    for (const [name, content] of Object.entries(modules)) {
      writeFileSync(join(dir, name), content, 'utf8');
    }
    const res = spawnSync(VENV_PY, ['-c', script, dir], { encoding: 'utf8', cwd: dir });
    let parsed: unknown;
    if (res.status === 0 && res.stdout.trim().length > 0) {
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch {
        parsed = undefined;
      }
    }
    return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, parsed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Wave 4 Python family, Pydantic & wire codec fixes', () => {
  test('family.ts preserves top-level features/area_features, wires adapter_out_dir/enum_strip_prefix, and fails on PLAN_INVALID_DEFAULT', () => {
    const src = `canon 1.0
area fam_a
pub enum Status = status_ok | status_err
pub record Item { id: Int, status: Status }
`;
    const program = checkSpec(src, 'fam_a.canon');
    const files = compilePythonFamily(program, {
      features: ['validator', 'adapter'],
      codegen: { out_dir: 'gen_py', adapter_out_dir: 'gen_adapters', enum_strip_prefix: true },
    });
    const paths = files.map(f => f.path);
    expect(paths).toContain('gen_py/fam_a_pydantic_canon.py');
    expect(paths).toContain('gen_adapters/fam_a_adapter_canon.py');
    const pydFile = files.find(f => f.path.endsWith('_pydantic_canon.py'))!;
    expect(pydFile.content).toContain('"ok"');
    expect(pydFile.content).toContain('"err"');

    // Non-closed default (references external binds fn) fails via PLAN_INVALID_DEFAULT
    const badDefSrc = `canon 1.0
area bad_def
pub type Msg =
  | ping { v: Int = 1 div 0 }
`;
    const badProg = checkSpec(badDefSrc, 'bad_def.canon');
    expect(() => compilePythonFamily(badProg, { features: ['validator'] })).toThrow(/PLAN_INVALID_DEFAULT/);
  });

  test('runtime-v09.ts _canon_decimal_from_int honors optional max_precision', () => {
    const src = `canon 1.0
area dec_int_py
pub rule make_dec(n: Int) -> Decimal(21, 2)
  because "Constructs decimal from int."
  = decimal_from_int(n, 2)
`;
    const program = checkSpec(src, 'dec_int_py.canon');
    const area = program.areas.get('dec_int_py')!;
    const pyApp = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const run = runVenvPy(
      { 'dec_int_py.py': pyApp },
      `import json, sys
sys.path.insert(0, sys.argv[1])
import dec_int_py as m
ok_default = str(m._canon_decimal_from_int(123, 2))
ok_custom = str(m._canon_decimal_from_int(99, 2, 4))
overflow_custom = False
try:
    m._canon_decimal_from_int(100, 2, 4)
except ValueError:
    overflow_custom = True
print(json.dumps({"ok_default": ok_default, "ok_custom": ok_custom, "overflow_custom": overflow_custom}))`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ ok_default: '123.00', ok_custom: '99.00', overflow_custom: true });
  });

  test('W-P0-1: numeric enum where in Pydantic emits integer literals and validates properly', () => {
    const src = `canon 1.0
area num_enum_w
pub enum HttpCode: Int =
  | status_ok = 200
  | created = 201
  | bad_request = 400
pub type SuccessCode = HttpCode where self == status_ok or self == created
pub record Resp {
  code: HttpCode,
  retries: Int,
} where self.code == status_ok implies self.retries == 0
`;
    const program = checkSpec(src, 'num_enum_w.canon');
    const area = program.areas.get('num_enum_w')!;
    const pyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    expect(pyd).toContain('200');
    expect(pyd).not.toContain('== "status_ok"');

    const run = runVenvPy(
      { 'num_enum_w.py': pyd },
      `import json, sys
from pydantic import TypeAdapter, ValidationError
sys.path.insert(0, sys.argv[1])
import num_enum_w as m
ta = TypeAdapter(m.SuccessCode)
def ok_ta(v):
    try: ta.validate_python(v); return True
    except ValidationError: return False
def ok_rec(v):
    try: m.Resp.model_validate(v); return True
    except ValidationError: return False
print(json.dumps({
    "s200": ok_ta(200),
    "s201": ok_ta(201),
    "s400": ok_ta(400),
    "r_ok": ok_rec({"code": 200, "retries": 0}),
    "r_bad": ok_rec({"code": 200, "retries": 2}),
    "r_err": ok_rec({"code": 400, "retries": 2}),
}))`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ s200: true, s201: true, s400: false, r_ok: true, r_bad: false, r_err: true });
  });

  test('W-P0-2: Pydantic model_config / [from, from_] record where and anonymous refined record alias', () => {
    const src = `canon 1.0
area kw_rec
pub record Tricky {
  model_config: Int,
  from: Int,
  from_: Int,
} where self.model_config > 0 and self.from < self.from_

pub type PosPoint = { x: Int, y: Int } where self.x > 0 and self.y >= 0
`;
    const program = checkSpec(src, 'kw_rec.canon');
    const area = program.areas.get('kw_rec')!;
    const pyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    const run = runVenvPy(
      { 'kw_rec.py': pyd },
      `import json, sys
from pydantic import TypeAdapter, ValidationError
sys.path.insert(0, sys.argv[1])
import kw_rec as m
def ok_t(d):
    try: m.Tricky.model_validate(d); return True
    except ValidationError: return False
ta = TypeAdapter(m.PosPoint)
def ok_p(d):
    try: ta.validate_python(d); return True
    except ValidationError: return False
print(json.dumps({
    "t_ok": ok_t({"model_config": 1, "from": 2, "from_": 5}),
    "t_bad_mc": ok_t({"model_config": 0, "from": 2, "from_": 5}),
    "t_bad_ord": ok_t({"model_config": 1, "from": 5, "from_": 2}),
    "p_ok": ok_p({"x": 3, "y": 0}),
    "p_bad": ok_p({"x": 0, "y": 1}),
}))`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ t_ok: true, t_bad_mc: false, t_bad_ord: false, p_ok: true, p_bad: false });
  });

  test('W-P0-3 (F17): temporal_api normalizes to UTC datetime and rejects naive strings/datetimes in Timestamp and Interval<Timestamp>', () => {
    const src = `canon 1.0
area ts_api
pub record Window {
  at: Timestamp,
  span: Interval<Timestamp>,
} codec with { temporal: "temporal_api" }
`;
    const program = checkSpec(src, 'ts_api.canon');
    const area = program.areas.get('ts_api')!;
    const pyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    const run = runVenvPy(
      { 'ts_api.py': pyd },
      `import json, sys
from datetime import datetime, timezone
from pydantic import ValidationError
sys.path.insert(0, sys.argv[1])
import ts_api as m
w = m.Window.model_validate({
    "at": "2025-01-01T02:00:00+02:00",
    "span": {"start": "2025-01-01T02:00:00+02:00", "end": "2025-01-01T01:00:00Z"},
})
utc_ok = (w.at == datetime(2025, 1, 1, 0, 0, 0, tzinfo=timezone.utc))
naive_ts_rejected = False
try:
    m.Window.model_validate({"at": "2025-01-01T00:00:00", "span": {"start": "2025-01-01T00:00:00Z", "end": "2025-01-01T01:00:00Z"}})
except ValidationError:
    naive_ts_rejected = True
mixed_iv_rejected = False
try:
    m.Window.model_validate({"at": "2025-01-01T00:00:00Z", "span": {"start": "2025-01-01T00:00:00", "end": "2025-01-01T01:00:00Z"}})
except ValidationError:
    mixed_iv_rejected = True
reversed_iv_rejected = False
try:
    m.Window.model_validate({"at": "2025-01-01T00:00:00Z", "span": {"start": "2025-01-01T01:00:00Z", "end": "2025-01-01T02:00:00+02:00"}})
except ValidationError:
    reversed_iv_rejected = True
print(json.dumps({
    "utc_ok": utc_ok,
    "naive_ts_rejected": naive_ts_rejected,
    "mixed_iv_rejected": mixed_iv_rejected,
    "reversed_iv_rejected": reversed_iv_rejected,
}))`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({ utc_ok: true, naive_ts_rejected: true, mixed_iv_rejected: true, reversed_iv_rejected: true });
  });

  test('P1: Interval<NumericEnum>, Map lenBounds & F14 (frozenset + BaseModel/dataclass nested Timestamp/Decimal), untagged union, rec alias cycle guard', () => {
    const src = `canon 1.0
area p1_all
pub enum Level: Int = low = 10 | mid = 20 | high = 30
pub record KeyRec {
  ts: Timestamp,
  amt: Decimal(8, 2),
} codec with { temporal: "iso_string", decimal: "string" }

pub record Container {
  iv: Interval<Level>,
  bounded_map: Map<String, Int>(len: 1..2),
  set_key_map: Map<Set<Int>, String>,
  rec_key_map: Map<KeyRec, Int>,
} codec with { temporal: "iso_string", decimal: "string" }

pub type LooseUnion =
  | first { a: Int }
  | second { a: Int }
  codec with { union_style: "untagged" }

pub rec record Node depth 4 {
  val: Int,
  next: Option<NodeRef>,
}
pub type NodeRef = Node
`;
    const program = checkSpec(src, 'p1_all.canon');
    const area = program.areas.get('p1_all')!;
    const pyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const app = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    const runPyd = runVenvPy(
      { 'p1_pyd.py': pyd },
      `import json, sys
from pydantic import TypeAdapter, ValidationError
sys.path.insert(0, sys.argv[1])
import p1_pyd as m
def ok_c(d):
    try: m.Container.model_validate(d); return True
    except ValidationError: return False
base = {
    "iv": {"start": 10, "end": 30},
    "bounded_map": [["a", 1]],
    "set_key_map": [[[1, 2], "x"]],
    "rec_key_map": [[{"ts": "2025-01-01T00:00:00Z", "amt": "1.00"}, 1]],
}
ta_u = TypeAdapter(m.LooseUnion)
u_res = ta_u.validate_python({"a": 7})
print(json.dumps({
    "base_ok": ok_c(base),
    "iv_bad": ok_c({**base, "iv": {"start": 30, "end": 10}}),
    "map_empty_bad": ok_c({**base, "bounded_map": []}),
    "map_too_many_bad": ok_c({**base, "bounded_map": [["a", 1], ["b", 2], ["c", 3]]}),
    "fset_dup_bad": ok_c({**base, "set_key_map": [[[1, 2], "x"], [[2, 1], "y"]]}),
    "rec_dup_bad": ok_c({**base, "rec_key_map": [
        [{"ts": "2025-01-01T00:00:00Z", "amt": "1.00"}, 1],
        [{"ts": "2025-01-01T02:00:00+02:00", "amt": "1.00"}, 2],
    ]}),
    "untagged_first": type(u_res).__name__ == "LooseUnion_First" and u_res.a == 7,
}))`,
    );
    expect(runPyd.status, runPyd.stderr).toBe(0);
    expect(runPyd.parsed).toEqual({
      base_ok: true,
      iv_bad: false,
      map_empty_bad: false,
      map_too_many_bad: false,
      fset_dup_bad: false,
      rec_dup_bad: false,
      untagged_first: true,
    });

    const runApp = runVenvPy(
      { 'p1_app.py': app },
      `import json, sys
sys.path.insert(0, sys.argv[1])
import p1_app as m
base = {
    "iv": {"start": 10, "end": 30},
    "bounded_map": [["a", 1]],
    "set_key_map": [[[1, 2], "x"]],
    "rec_key_map": [[{"ts": "2025-01-01T00:00:00Z", "amt": "1.00"}, 1]],
}
u_dec = m.decode_looseunion({"a": 7})
print(json.dumps({
    "base_ok": m.decode_container(base).ok,
    "iv_bad": m.decode_container({**base, "iv": {"start": 30, "end": 10}}).ok,
    "map_empty_bad": m.decode_container({**base, "bounded_map": []}).ok,
    "map_too_many_bad": m.decode_container({**base, "bounded_map": [["a", 1], ["b", 2], ["c", 3]]}).ok,
    "rec_dup_bad": m.decode_container({**base, "rec_key_map": [
        [{"ts": "2025-01-01T00:00:00Z", "amt": "1.00"}, 1],
        [{"ts": "2025-01-01T02:00:00+02:00", "amt": "1.00"}, 2],
    ]}).ok,
    "untagged_ok": u_dec.ok and u_dec.value == {"a": 7},
}))`,
    );
    expect(runApp.status, runApp.stderr).toBe(0);
    expect(runApp.parsed).toEqual({
      base_ok: true,
      iv_bad: false,
      map_empty_bad: false,
      map_too_many_bad: false,
      rec_dup_bad: false,
      untagged_ok: true,
    });
  });

  test('P1: closed defaults for interval, result, timestamp, duration + record extra_keys & ..rest round-trip', () => {
    const src = `canon 1.0
area p1_rest_def
pub type WithDefs =
  | entry {
      iv: Interval<Int> = interval_of(1, 5),
      res: Result<Int, String> = ok(42),
      ts: Timestamp = timestamp_of(1700000000000),
      dur: Duration = duration_of(2500),
    }
  codec with { temporal: "iso_string" }

pub record StrictRec {
  id: Int,
}

pub record PassRec {
  id: Int,
} codec with { extra_keys: "passthrough" }

pub record RestRec {
  id: Int,
  ..extra: Map<String, Int>(len: 1..2),
} where size(self.extra) <= 2

pub rule echo_rest(r: RestRec) -> RestRec
  because "Round-trips a rest record."
  = r
`;
    const program = checkSpec(src, 'p1_rest_def.canon');
    const area = program.areas.get('p1_rest_def')!;
    const pyd = generatePythonPydanticCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });
    const app = generatePythonAppCode({ area, program, options: { codec: DEFAULT_CANON_CONFIG.codec } });

    const runPyd = runVenvPy(
      { 'p1_rd_pyd.py': pyd },
      `import json, sys
from pydantic import TypeAdapter, ValidationError
sys.path.insert(0, sys.argv[1])
import p1_rd_pyd as m
e = m.WithDefs_Entry.model_validate({"tag": "entry"})
def ok_rest(d):
    try: m.RestRec.model_validate(d); return True
    except ValidationError: return False
print(json.dumps({
    "iv": [e.iv.start, e.iv.end],
    "res": [e.res.ok, e.res.value],
    "ts": e.ts,
    "dur": e.dur,
    "rest_ok": ok_rest({"id": 1, "a": 10}),
    "rest_empty_bad": ok_rest({"id": 1}),
    "rest_too_many_bad": ok_rest({"id": 1, "a": 1, "b": 2, "c": 3}),
}))`,
    );
    expect(runPyd.status, runPyd.stderr).toBe(0);
    expect(runPyd.parsed).toEqual({
      iv: [1, 5],
      res: [true, 42],
      ts: '2023-11-14T22:13:20Z',
      dur: 'PT2.5S',
      rest_ok: true,
      rest_empty_bad: false,
      rest_too_many_bad: false,
    });

    const runApp = runVenvPy(
      { 'p1_rd_app.py': app },
      `import json, sys
sys.path.insert(0, sys.argv[1])
import p1_rd_app as m
strict_extra = m.decode_strictrec({"id": 1, "nope": 2}).ok
pass_res = m.decode_passrec({"id": 1, "keep": "yes"})
rest_empty = m.decode_restrec({"id": 1}).ok
rest_many = m.decode_restrec({"id": 1, "a": 1, "b": 2, "c": 3}).ok
rest_ok = m.decode_restrec({"id": 1, "a": 10, "b": 20})
rt = m.echo_rest(rest_ok.value)
def_res = m.decode_withdefs({"tag": "entry"})
print(json.dumps({
    "strict_extra": strict_extra,
    "pass_ok": pass_res.ok and pass_res.value == {"id": 1, "keep": "yes"},
    "rest_empty": rest_empty,
    "rest_many": rest_many,
    "rest_rt": rest_ok.ok and rt == {"id": 1, "a": 10, "b": 20},
    "def_ok": def_res.ok and def_res.value["iv"] == {"start": 1, "end": 5} and def_res.value["ts"] == "2023-11-14T22:13:20Z" and def_res.value["dur"] == "PT2.5S",
}))`,
    );
    expect(runApp.status, runApp.stderr).toBe(0);
    expect(runApp.parsed).toEqual({ strict_extra: false, pass_ok: true, rest_empty: false, rest_many: false, rest_rt: true, def_ok: true });
  });

  test('Canon 1.0 Python family contract: default [app], reject pydantic, adapter_out_dir wins over areas, store externs scoped, plugin runtime', () => {
    expect(pythonFamilyEmitter.id).toBe('python');
    expect(pythonFamilyEmitter.aliases).toEqual(['py']);
    expect(pythonFamilyEmitter.kind).toBe('emitter_language');
    expect(pythonFamilyEmitter.manifestKey).toBe('python');
    expect(pythonFamilyEmitter.features?.supported).toEqual(['oracle', 'app', 'validator', 'store', 'adapter', 'port']);
    expect(pythonFamilyEmitter.features?.defaults).toEqual(['app']);
    expect(pythonTargetPlugin.emitter).toBe(pythonFamilyEmitter);
    expect(pythonTargetPlugin.runtime.bindsQualifier).toBe('python');
    expect(pythonTargetPlugin.runtime.sourceExtensions).toEqual(['.py']);
    expect(pythonTargetPlugin.runtime.skipDirs).toContain('__pycache__');

    const cfg = parseCanonConfig(`
[project]
specs_dir = "specs"
[codegen.python]
features = ["app", "validator"]
out_dir = "gen_py"
adapter_out_dir = "gen_adapters"
[codegen.python.areas]
a_ext = "custom_a"
`);
    expect(pythonFamilyEmitter.isConfigured?.(cfg)).toBe(true);
    const bareCfg = parseCanonConfig(`[project]\nspecs_dir = "specs"\n`);
    expect(pythonFamilyEmitter.isConfigured?.(bareCfg)).toBe(false);
    expect(pythonTargetPlugin.cacheInputFingerprint?.({ program: checkSpec('canon 1.0\narea empty_a\n', 'empty_a.canon'), config: cfg, workspaceRoot: '.' }).length).toBeGreaterThan(0);

    const aSrc = `canon 1.0
area a_ext
extern fn helper_a(x: Int) -> Int because "Ext A."
entity ItemA bound 4 {
  key id: String
  var count: Int = 0
}
pub action inc_a(item: ItemA) -> Int because "Inc A." {
  item.count := item.count + 1
  return item.count
}
`;
    const bSrc = `canon 1.0
area b_ext
extern fn helper_b(x: Int) -> Int because "Ext B."
pub rule double_b(x: Int) -> Int because "Double B." = helper_b(x)
`;
    const checked = checkProgram([
      { file: 'a_ext.canon', ast: parse(aSrc, 'a_ext.canon').ast! },
      { file: 'b_ext.canon', ast: parse(bSrc, 'b_ext.canon').ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const prog = checked.program;

    // Reject legacy 'pydantic' feature name
    expect(() => compilePythonFamily(prog, { features: ['pydantic' as never] })).toThrow(/not allowed/i);

    // Default emission uses ['app'] (never ['oracle'])
    const defFiles = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(prog, DEFAULT_CANON_CONFIG.codec, 'python'),
    });
    const defPaths = defFiles.map(f => f.path);
    expect(defPaths).toContain('a_ext_contract.py');
    expect(defPaths).toContain('b_ext_contract.py');
    expect(defPaths.some(p => p.endsWith('_oracle_gen.py'))).toBe(false);

    // adapter_out_dir wins over areas; store .externs scoped strictly to storeAreas (not b_ext)
    const scopedFiles = compilePythonFamily(prog, {
      area_features: { a_ext: ['store', 'adapter'], b_ext: ['validator'] },
      out_dir: 'gen_py',
      adapter_out_dir: 'gen_adapters',
      areas: { a_ext: 'custom_a', b_ext: 'custom_b' },
    });
    const scopedPaths = scopedFiles.map(f => f.path);
    expect(scopedPaths).toContain('gen_adapters/a_ext_adapter_canon.py');
    expect(scopedPaths).not.toContain('custom_a/a_ext_adapter_canon.py');
    expect(scopedPaths).toContain('custom_a/a_ext_externs_canon.py');
    expect(scopedPaths).not.toContain('custom_b/b_ext_externs_canon.py');

    // resolveOptions & getOutputDirs & getGeneratedSuffixes
    const res = pythonFamilyEmitter.resolveOptions!({
      config: cfg,
      program: prog,
      cliFeatures: ['app'],
      usedExplicitOutDir: false,
    });
    expect(res.routedToWorkspace).toBe(true);
    expect(res.lockKey).toBe('python:app');
    expect(res.activeFeatures).toEqual(['app']);
    expect(pythonFamilyEmitter.getOutputDirs?.(cfg.codegen.python!, prog)).toEqual(['custom_a', 'gen_adapters', 'gen_py']);
    expect(pythonFamilyEmitter.getGeneratedSuffixes?.(cfg.codegen.python!)).toContain('_workflows_canon.py');
  });

  test('Canon 1.0 Python family automatically emits _workflows_canon.py under app and runs via py_compile + asyncio.run', () => {
    const wfSrc = `canon 1.0
area wf_orders

pub enum OrderStatus = pending | paid

pub record OrderReceipt {
  order_id: Int,
  total: Int,
  status: OrderStatus,
}

state {
  var running_total: Int = 0
}

pub action record_order(order_id: Int, amount: Int) -> Int
  because "Adds amount to running total."
{
  state.running_total := state.running_total + amount
  return state.running_total
}

pub query get_total() -> Int
  because "Reads current running total."
{
  return state.running_total
}

pub workflow checkout(order_id: Int, amount: Int) -> OrderReceipt
  requires order_id > 0
  refuse when amount <= 0 with "non_positive_amount"
    because "Order amount must be positive."
  ensures r => r.total > 0
  because "Records order and returns receipt."
{
  step next_total = record_order(order_id, amount)
  step observed = get_total()
  return OrderReceipt { order_id: order_id, total: observed, status: paid }
}
`;
    const noWfSrc = `canon 1.0
area no_wf
pub rule ping(x: Int) -> Int because "Identity rule." = x
`;
    const wfParsed = parse(wfSrc, 'wf_orders.canon');
    const noWfParsed = parse(noWfSrc, 'no_wf.canon');
    expect(wfParsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(noWfParsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([
      { file: 'wf_orders.canon', ast: wfParsed.ast! },
      { file: 'no_wf.canon', ast: noWfParsed.ast! },
    ]);
    expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

    const files = pythonFamilyEmitter.emitProgram!({
      bundle: buildEmitterProgramBundle(checked.program, DEFAULT_CANON_CONFIG.codec, 'python'),
    });
    const byPath = new Map(files.map(f => [f.path, f.content]));
    expect(byPath.has('wf_orders_contract.py')).toBe(true);
    expect(byPath.has('wf_orders_workflows_canon.py')).toBe(true);
    expect(byPath.has('no_wf_contract.py')).toBe(true);
    expect(byPath.has('no_wf_workflows_canon.py')).toBe(false);

    const modules: Record<string, string> = {};
    for (const f of files) modules[f.path] = f.content;

    const run = runVenvPy(
      modules,
      `import asyncio, json, py_compile, sys, os
d = sys.argv[1]
sys.path.insert(0, d)
for name in ("wf_orders_contract.py", "wf_orders_workflows_canon.py", "no_wf_contract.py"):
    py_compile.compile(os.path.join(d, name), doraise=True)
import wf_orders_workflows_canon as wf

class _Store:
    def __init__(self):
        self.events = []
    def begin_tx(self): self.events.append("begin")
    def commit_tx(self): self.events.append("commit")
    def rollback_tx(self): self.events.append("rollback")

class _Actions:
    def __init__(self, state): self.state = state
    async def record_order(self, order_id, amount):
        self.state["total"] += amount
        return self.state["total"]

class _Queries:
    def __init__(self, state): self.state = state
    def get_total(self):
        return self.state["total"]

class _ActionsNS:
    def __init__(self, a): self.wf_orders = a

class _QueriesNS:
    def __init__(self, q): self.wf_orders = q

class _Deps:
    def __init__(self):
        self.state = {"total": 0}
        self.store = _Store()
        self.actions = _ActionsNS(_Actions(self.state))
        self.queries = _QueriesNS(_Queries(self.state))

async def main():
    deps = _Deps()
    disabled = await wf.run_checkout(deps, 0, 50)
    refused = await wf.run_checkout(deps, 1, 0)
    ok = await wf.run_checkout(deps, 7, 42)
    return {
        "disabled": disabled.status,
        "refused": refused.status,
        "refused_err": getattr(refused, "error", None),
        "ok": ok.status,
        "ok_val": ok.value if isinstance(ok.value, dict) else ok.value.__dict__,
        "tx": deps.store.events,
    }

print(json.dumps(asyncio.run(main())))`,
    );
    expect(run.status, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      disabled: 'disabled',
      refused: 'refused',
      refused_err: 'non_positive_amount',
      ok: 'ok',
      ok_val: { order_id: 7, total: 42, status: 'paid' },
      tx: ['begin', 'commit'],
    });
  });
});
