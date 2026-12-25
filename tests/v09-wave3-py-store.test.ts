import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { createRuntimeInitialState } from '../src/core/runtime/state.ts';
import { runRuntimeAction } from '../src/core/runtime/step.ts';
import type { CanonValue } from '../src/core/eval/values.ts';
import { generatePythonOracleCode, generatePythonStoreFiles } from '../src/targets/python/index.ts';
import { buildPythonAdapterFiles } from '../src/targets/python/codegen/adapter-factory.ts';

const PYTHON = '/home/marti/repos/specs/.venv/bin/python';

function compileProgram(source: string, file = 'spec.canon') {
  const res = parse(source, file);
  const parseErrs = res.diagnostics.filter(d => d.severity === 'error');
  if (parseErrs.length > 0) throw new Error(`Parse errors: ${parseErrs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  const checked = checkProgram([{ file, ast: res.ast! }]);
  const chkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  if (chkErrs.length > 0) throw new Error(`Check errors: ${chkErrs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

function runPython(
  files: readonly { readonly path: string; readonly content: string }[],
  script: string,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-w3-py-'));
  try {
    for (const f of files) writeFileSync(join(dir, f.path), f.content, 'utf8');
    const pyFiles = files.map(f => join(dir, f.path));
    const comp = spawnSync(PYTHON, ['-m', 'py_compile', ...pyFiles], { encoding: 'utf8' });
    if (comp.status !== 0) throw new Error(`py_compile failed:\n${comp.stderr}\n${comp.stdout}`);
    const driver = join(dir, '_driver.py');
    writeFileSync(driver, script, 'utf8');
    const run = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    return { status: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeInitialState(program: ReturnType<typeof compileProgram>, areaName: string) {
  const area = program.areas.get(areaName)!;
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) throw new Error(`Initial state error: ${init.error.message}`);
  return init.state;
}

function runCoreAction(
  program: ReturnType<typeof compileProgram>,
  areaName: string,
  actionName: string,
  args: readonly CanonValue[],
  state = makeInitialState(program, areaName),
) {
  const area = program.areas.get(areaName)!;
  const entry = area.callables.get(actionName);
  if (entry === undefined || entry.kind !== 'action') throw new Error(`Missing action ${actionName}`);
  return runRuntimeAction(entry, args, state, area, program);
}

describe('Wave 3 Python StorePort, Oracle & Async Adapter', () => {
  test('S-P0-1: Py StorePort grid helpers compile skips and pattern rows with bindings (differential vs Core)', () => {
    const src = `
canon 0.9
area grid_area
enum Role = guest | member | admin
entity Item bound 4 {
  key id: String
}
state {
  var total: Int = 0
}
grid score(r: Role, boosted: Bool?) -> Int
  because "Computes score by role and optional boost."
{
  skip when r == guest and boosted == none because "guests without boost are skipped"
  | r      | boosted     | => result |
  | admin  | some(true)  | => 100    |
  | member | some(true)  | => 50     |
  | guest  | some(true)  | => 20     |
  | _      | none        | => 10     |
  | _      | some(false) | => 5      |
}
pub action apply_score(r: Role, boosted: Bool?) -> Int
  because "Applies grid score to state.total."
{
  let s = score(r, boosted)
  state.total := state.total + s
  return s
}
`;
    const prog = compileProgram(src, 'grid_area.canon');
    let st = makeInitialState(prog, 'grid_area');

    const c1 = runCoreAction(
      prog,
      'grid_area',
      'apply_score',
      [
        { kind: 'enum', area: 'grid_area', name: 'Role', member: 'admin', ordinal: 2 },
        { kind: 'option', value: { kind: 'bool', value: true } },
      ],
      st,
    );
    expect(c1.status).toBe('ok');
    if (c1.status === 'ok') {
      expect(c1.value).toEqual({ kind: 'int', value: 100n });
      st = c1.nextState;
    }

    const c2 = runCoreAction(
      prog,
      'grid_area',
      'apply_score',
      [
        { kind: 'enum', area: 'grid_area', name: 'Role', member: 'member', ordinal: 1 },
        { kind: 'option', value: null },
      ],
      st,
    );
    expect(c2.status).toBe('ok');
    if (c2.status === 'ok') expect(c2.value).toEqual({ kind: 'int', value: 10n });

    const cSkip = runCoreAction(
      prog,
      'grid_area',
      'apply_score',
      [
        { kind: 'enum', area: 'grid_area', name: 'Role', member: 'guest', ordinal: 0 },
        { kind: 'option', value: null },
      ],
      st,
    );
    expect(cSkip.status).toBe('error');

    const files = generatePythonStoreFiles(prog);
    const res = runPython(
      files,
      `
import asyncio, json
from grid_area_inmemory_canon import InMemoryGridAreaStorePort
from grid_area_commands_canon import apply_score
from grid_area_store_canon import SpecPreconditionError

async def main():
    port = InMemoryGridAreaStorePort()
    r1 = await apply_score(port, "admin", True)
    r2 = await apply_score(port, "member", None)
    r3 = await apply_score(port, "guest", False)
    skipped = False
    try:
        await apply_score(port, "guest", None)
    except SpecPreconditionError:
        skipped = True
    print(json.dumps({"r1": r1, "r2": r2, "r3": r3, "skipped": skipped, "total": port.inspect_raw()["state"].total}))

asyncio.run(main())
`,
    );
    expect(res.status, res.stderr).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out).toEqual({ r1: 100, r2: 10, r3: 5, skipped: true, total: 115 });
  });

  test('S-P0-2 & S-P0-7: Py post-state acyclic, max_hops & dangling FK checks in StorePort InMemory AND Oracle actions', () => {
    const src = `
canon 0.9
area graph_area
entity Node bound 6 {
  key id: String
  var parent: Node? = none
  acyclic parent (max_hops: 2)
}
state {
  var pinned: Node? = none
}
pub action add_node(k: String, p: Node?) -> Node
  because "Creates a node with optional parent."
{
  let n = create Node { id: k, parent: p }
  return n
}
pub action set_parent(n: Node, p: Node?) -> Unit
  because "Links a node to a parent."
{
  n.parent := p
}
pub action pin_node(n: Node?) -> Unit
  because "Pins a node in state."
{
  state.pinned := n
}
pub action remove_node(n: Node) -> Unit
  because "Destroys a node."
{
  destroy n
}
`;
    const prog = compileProgram(src, 'graph_area.canon');

    // 1. StorePort InMemory checks
    const storeFiles = generatePythonStoreFiles(prog);
    const storeRes = runPython(
      storeFiles,
      `
import asyncio, json
from graph_area_inmemory_canon import InMemoryGraphAreaStorePort
from graph_area_commands_canon import add_node, set_parent, pin_node, remove_node
from graph_area_store_canon import SpecAcyclicConstraintError, SpecDanglingReferenceError

async def main():
    port = InMemoryGraphAreaStorePort()
    a = await add_node(port, "a", None)
    b = await add_node(port, "b", a)
    c = await add_node(port, "c", b)
    # Chain c -> b -> a has 2 hops (allowed)
    cycle_err = False
    try:
        await set_parent(port, a, c)
    except SpecAcyclicConstraintError:
        cycle_err = True
    # Adding d -> c would create 3 hops > max_hops(2)
    hops_err = False
    try:
        await add_node(port, "d", c)
    except SpecAcyclicConstraintError:
        hops_err = True
    # Destroying 'a' while 'b.parent == a' must fail with SpecDanglingReferenceError
    fk_ent_err = False
    try:
        await remove_node(port, a)
    except SpecDanglingReferenceError:
        fk_ent_err = True
    # Pin 'c' in state and try destroying 'c' -> must fail with SpecDanglingReferenceError
    await pin_node(port, c)
    fk_state_err = False
    try:
        await remove_node(port, c)
    except SpecDanglingReferenceError:
        fk_state_err = True
    # Unpin 'c' and destroy 'c' -> succeeds!
    await pin_node(port, None)
    await remove_node(port, c)
    surviving = sorted(port.inspect_raw()["tables"]["Node"].keys())
    print(json.dumps({
        "cycle_err": cycle_err,
        "hops_err": hops_err,
        "fk_ent_err": fk_ent_err,
        "fk_state_err": fk_state_err,
        "surviving": surviving,
    }))

asyncio.run(main())
`,
    );
    expect(storeRes.status, storeRes.stderr).toBe(0);
    expect(JSON.parse(storeRes.stdout.trim())).toEqual({
      cycle_err: true,
      hops_err: true,
      fk_ent_err: true,
      fk_state_err: true,
      surviving: ['a', 'b'],
    });

    // 2. Python Oracle actions.ts acyclic & max_hops checks (differential vs Core)
    const oracleCode = generatePythonOracleCode(prog.areas.get('graph_area')!, prog);
    const oracleRes = runPython(
      [{ path: 'graph_area_canon.py', content: oracleCode }],
      `
import json
from graph_area_canon import ActionCall, create_initial_state, step_action, SpecExecutionAbortError

st = create_initial_state()
s1 = step_action(st, ActionCall("add_node", {"k": "a", "p": None}))
a = s1.outcome.result
s2 = step_action(s1.next_state, ActionCall("add_node", {"k": "b", "p": a}))
b = s2.outcome.result
s3 = step_action(s2.next_state, ActionCall("add_node", {"k": "c", "p": b}))
c = s3.outcome.result

cycle_aborted = False
try:
    step_action(s3.next_state, ActionCall("set_parent", {"n": a, "p": c}))
except SpecExecutionAbortError:
    cycle_aborted = True

hops_aborted = False
try:
    step_action(s3.next_state, ActionCall("add_node", {"k": "d", "p": c}))
except SpecExecutionAbortError:
    hops_aborted = True

print(json.dumps({"cycle_aborted": cycle_aborted, "hops_aborted": hops_aborted}))
`,
    );
    expect(oracleRes.status, oracleRes.stderr).toBe(0);
    expect(JSON.parse(oracleRes.stdout.trim())).toEqual({ cycle_aborted: true, hops_aborted: true });
  });

  test('S-P0-3 & S-P0-4: Py next() post-state overlay (live/scan_all/by_index/terminal/helper query) & same-key create isolation', () => {
    const src = `
canon 0.9
area overlay_area
entity Item bound 6 {
  key id: String
  var tag: String
  var parent: Item? = none
  index by_tag(tag)
  acyclic parent (max_hops: 4)
}
state {
  var last_count: Int = 0
}
query tagged_count(t: String) -> Int
  because "Counts items matching an indexed tag."
{
  return count({ x for x in instances(Item) where x.tag == t })
}
pub action create_if_absent(k: String, t: String) -> (String, Int) ! String
  because "Creates item before refuse check to test pre-state isolation."
{
  let it = create Item { id: k, tag: t, parent: none }
  refuse when exists(x in scan_all(Item): x.id == k) => "already_exists"
  return (it.id, next(tagged_count(t)))
}
pub action replace_item(old: Item, new_tag: String) -> (Bool, Int, Int)
  because "Destroys old and creates replacement with same key, then inspects next()."
{
  let rep = create Item { id: old.id, tag: new_tag, parent: none }
  destroy old
  return (
    next(live(rep)),
    next(count(scan_all(Item))),
    next(tagged_count(new_tag))
  )
}
pub action link_and_check_terminal(child: Item, par: Item) -> Item?
  because "Updates acyclic parent and inspects next(terminal(...))."
{
  child.parent := some(par)
  return next(terminal(x in child: x.parent))
}
`;
    const prog = compileProgram(src, 'overlay_area.canon');

    // Differential check against Core for create_if_absent
    let st = makeInitialState(prog, 'overlay_area');
    const coreC1 = runCoreAction(
      prog,
      'overlay_area',
      'create_if_absent',
      [
        { kind: 'string', value: 'k1' },
        { kind: 'string', value: 'hot' },
      ],
      st,
    );
    expect(coreC1.status).toBe('ok');
    if (coreC1.status === 'ok') {
      expect(coreC1.value).toEqual({
        kind: 'tuple',
        elements: [
          { kind: 'string', value: 'k1' },
          { kind: 'int', value: 1n },
        ],
      });
      st = coreC1.nextState;
    }
    const coreC2 = runCoreAction(
      prog,
      'overlay_area',
      'create_if_absent',
      [
        { kind: 'string', value: 'k1' },
        { kind: 'string', value: 'hot' },
      ],
      st,
    );
    expect(coreC2.status).toBe('refused');
    if (coreC2.status === 'refused') {
      expect(coreC2.error).toEqual({ kind: 'string', value: 'already_exists' });
    }

    const files = generatePythonStoreFiles(prog);
    const res = runPython(
      files,
      `
import asyncio, json
from overlay_area_inmemory_canon import InMemoryOverlayAreaStorePort
from overlay_area_commands_canon import create_if_absent, replace_item, link_and_check_terminal

async def main():
    port = InMemoryOverlayAreaStorePort()
    r1 = await create_if_absent(port, "k1", "hot")
    r2 = await create_if_absent(port, "k1", "hot")
    r3 = await create_if_absent(port, "k2", "cold")
    rep = await replace_item(port, "k1", "warm")
    term = await link_and_check_terminal(port, "k1", "k2")
    raw = port.inspect_raw()
    print(json.dumps({
        "r1": {"ok": r1["ok"], "value": list(r1["value"])} if r1["ok"] else r1,
        "r2": r2,
        "r3": {"ok": r3["ok"], "value": list(r3["value"])} if r3["ok"] else r3,
        "rep": list(rep),
        "term": term,
        "k1_tag": raw["tables"]["Item"]["k1"].tag,
    }))

asyncio.run(main())
`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      r1: { ok: true, value: ['k1', 1] },
      r2: { ok: false, value: 'already_exists' },
      r3: { ok: true, value: ['k2', 1] },
      rep: [true, 2, 1],
      term: 'k2',
      k1_tag: 'warm',
    });
  });

  test('S-P0-6 & P1-1: Py ord_map / _canon_sem_key sorting & unique NamedUnion hashing + recursive FK mapper', () => {
    const src = `
canon 0.9
area ord_area
lattice Sev = low < high < critical
type Tag = plain | labeled { label: String, sev: Sev }
type Box = { sev: Sev, n: Int }
entity Node bound 6 {
  key id: String
  tag: Tag
  sev: Sev
  unique by_tag(tag)
}
record RefBundle { target: Node }
type RefUnion = single(Node) | named { target: Node }
state {
  var pair_ref: (Node, Int)? = none
  var rec_ref: RefBundle? = none
  var map_ref: Map<Node, Node> = map_empty()
  var union_ref: RefUnion? = none
  var res_ref: Result<Node, Node>? = none
}
pub action test_ordering(a: Sev, b: Sev) -> (Sev, Sev, List<Sev>, List<(Sev, Int)>, List<(Sev, List<Int>)>, Int)
  because "Verifies declaration-order sorting for linear lattices and unorderable set elements."
{
  let mn = min(a, b)
  let mx = max(a, b)
  let s = to_list(to_set([critical, low, high, low]))
  let mp = entries(put(map_of([high -> 2, low -> 1]), critical, 3))
  let grp = entries(list_group_by([1, 2, 3], fn(x) => if x == 1 then critical else if x == 2 then low else high))
  let rec_set = { { sev: high, n: 1 }, { sev: low, n: 2 } }
  let iv_set = { interval_of(1, 3), interval_of(2, 4) }
  let opt_set = { some(2), none, some(1) }
  return (mn, mx, s, mp, grp, count(rec_set) + count(iv_set) + count(opt_set))
}
pub action add_node(id: String, label: String, sev: Sev) -> Node
  because "Creates node with NamedUnion unique column."
{
  let n = create Node { id: id, tag: labeled { label: label, sev: sev }, sev: sev }
  return n
}
`;
    const prog = compileProgram(src, 'ord_area.canon');

    // Differential check against Core for test_ordering
    const coreOrd = runCoreAction(prog, 'ord_area', 'test_ordering', [
      { kind: 'lattice', area: 'ord_area', name: 'Sev', member: 'low', ordinal: 0 },
      { kind: 'lattice', area: 'ord_area', name: 'Sev', member: 'high', ordinal: 1 },
    ]);
    expect(coreOrd.status).toBe('ok');

    const files = generatePythonStoreFiles(prog);
    const res = runPython(
      files,
      `
import asyncio, json
from ord_area_inmemory_canon import InMemoryOrdAreaStorePort
from ord_area_commands_canon import test_ordering, add_node
from ord_area_store_canon import SpecUniqueConstraintError, CanonVariant, RefBundle
from ord_area_adapter_hooks_canon import OrdAreaAdapterHooks, create_ord_area_spec_adapter

async def main():
    port = InMemoryOrdAreaStorePort()
    mn, mx, s, mp, grp, set_sum = await test_ordering(port, "low", "high")
    # NamedUnion unique index column must hash cleanly and reject duplicates
    await add_node(port, "n1", "alpha", "low")
    dup_err = False
    try:
        await add_node(port, "n2", "alpha", "low")
    except SpecUniqueConstraintError:
        dup_err = True
    await add_node(port, "n2", "beta", "high")

    # Test recursive FK mapper in AdapterHooks (hydrate -> project)
    port2 = InMemoryOrdAreaStorePort()
    hooks = OrdAreaAdapterHooks(
        store=port2,
        inspect_physical_rows=lambda: port2.inspect_raw(),
        hydrate_rows=lambda rows, st: (
            [port2.seed_rows(e, rs) for e, rs in rows.items()],
            port2.set_state(st),
        ),
    )
    adapter = create_ord_area_spec_adapter(hooks)
    oracle_in = {
        "entities": {
            "Node": {
                "Node#1": {"id": "k1", "tag": {"tag": "plain"}, "sev": "low"},
                "Node#2": {"id": "k2", "tag": {"tag": "labeled", "label": "x", "sev": "high"}, "sev": "high"},
            }
        },
        "state": {
            "pair_ref": ("Node#1", 42),
            "rec_ref": RefBundle(target="Node#2"),
            "map_ref": (("Node#1", "Node#2"),),
            "union_ref": CanonVariant(kind="single", args=("Node#1",)),
            "res_ref": {"ok": True, "value": "Node#2"},
        },
    }
    await adapter.hydrate(oracle_in)
    phys_st = port2.inspect_raw()["state"]
    proj = await adapter.project()
    proj_st = proj["state"]
    print(json.dumps({
        "mn": mn,
        "mx": mx,
        "s": list(s),
        "mp": [[k, v] for k, v in mp],
        "grp": [[k, list(vs)] for k, vs in grp],
        "set_sum": set_sum,
        "dup_err": dup_err,
        "phys_pair": list(phys_st.pair_ref),
        "phys_rec": phys_st.rec_ref.target,
        "phys_map": [list(p) for p in phys_st.map_ref],
        "phys_union": phys_st.union_ref.args[0],
        "phys_res": phys_st.res_ref,
        "proj_pair": list(proj_st.pair_ref),
        "proj_rec": proj_st.rec_ref.target,
        "proj_map": [list(p) for p in proj_st.map_ref],
        "proj_union": proj_st.union_ref.args[0],
        "proj_res": proj_st.res_ref,
    }))

asyncio.run(main())
`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      mn: 'low',
      mx: 'high',
      s: ['low', 'high', 'critical'],
      mp: [
        ['low', 1],
        ['high', 2],
        ['critical', 3],
      ],
      grp: [
        ['low', [2]],
        ['high', [3]],
        ['critical', [1]],
      ],
      set_sum: 7,
      dup_err: true,
      phys_pair: ['k1', 42],
      phys_rec: 'k2',
      phys_map: [['k1', 'k2']],
      phys_union: 'k1',
      phys_res: { ok: true, value: 'k2' },
      proj_pair: ['Node#1', 42],
      proj_rec: 'Node#2',
      proj_map: [['Node#1', 'Node#2']],
      proj_union: 'Node#1',
      proj_res: { ok: true, value: 'Node#2' },
    });
  });

  test('P1-6: Py <Area>SpecAdapter supports both sync and async def hooks cleanly', () => {
    const src = `
canon 0.9
area counter_area
state {
  var count: Int = 0
  ghost var shadow: Int = 0
}
pub action inc(delta: Int) -> Int ! String
  because "Increments counter."
{
  refuse when delta < 0 => "neg"
  state.count := state.count + delta
  ghost {
    state.shadow := state.shadow + delta
  }
  return state.count + delta
}
pub query current() -> Int
  because "Reads current counter."
{
  return state.count
}
`;
    const prog = compileProgram(src, 'counter_area.canon');
    const files = buildPythonAdapterFiles(prog);
    const res = runPython(
      files,
      `
import asyncio, inspect, json
from counter_area_adapter_canon import (
    CounterAreaAdapterHooks,
    create_counter_area_spec_adapter,
    replay_trace_twice,
    replay_trace_twice_async,
)

# 1. Synchronous hooks stay synchronous
sync_adapter = create_counter_area_spec_adapter(
    CounterAreaAdapterHooks(
        name="sync_counter",
        init=lambda **kw: {"n": 0},
        actions={"inc": lambda d, args, h: (d.__setitem__("n", d["n"] + args["by"]), {"ok": True, "value": d["n"]})[1]},
        queries={"current": lambda d, args, h: d["n"]},
        project=lambda d, h: {"state": {"count": d["n"]}},
        ghost_witnesses=lambda proj: {"state": {"shadow": proj["state"]["count"]}},
    )
)
sync_drv = sync_adapter.init()
assert not inspect.isawaitable(sync_drv)
sync_step = sync_adapter.step(sync_drv, {"action": "inc", "args": {"by": 3}})
assert not inspect.isawaitable(sync_step)
sync_proj = sync_adapter.project(sync_drv)
assert not inspect.isawaitable(sync_proj)
sync_replay = replay_trace_twice(sync_adapter, [{"action": "inc", "args": {"by": 2}}, {"query": "current", "args": {}}])

# 2. Async def hooks work via await AND via sync replay_trace_twice (asyncio.run)
async def a_init(**kw):
    await asyncio.sleep(0)
    return {"n": 0}

async def a_inc(d, args, h):
    await asyncio.sleep(0)
    d["n"] += args["by"]
    return {"ok": True, "value": d["n"]}

async def a_cur(d, args, h):
    await asyncio.sleep(0)
    return d["n"]

async def a_proj(d, h):
    await asyncio.sleep(0)
    return {"state": {"count": d["n"]}}

async def a_gw(proj):
    await asyncio.sleep(0)
    return {"state": {"shadow": proj["state"]["count"]}}

async def a_td(d):
    await asyncio.sleep(0)
    d["closed"] = True

async_adapter = create_counter_area_spec_adapter(
    CounterAreaAdapterHooks(
        name="async_counter",
        init=a_init,
        actions={"inc": a_inc},
        queries={"current": a_cur},
        project=a_proj,
        ghost_witnesses=a_gw,
        teardown=a_td,
    )
)
async_replay_via_sync = replay_trace_twice(async_adapter, [{"action": "inc", "args": {"by": 4}}, {"query": "current", "args": {}}])

async def run_direct():
    d = await async_adapter.init()
    s = await async_adapter.step(d, {"action": "inc", "args": {"by": 5}})
    q = await async_adapter.query(d, {"query": "current", "args": {}})
    p = await async_adapter.project(d)
    await async_adapter.teardown(d)
    r = await replay_trace_twice_async(async_adapter, [{"action": "inc", "args": {"by": 4}}])
    return {"s": s, "q": q, "p": p, "closed": d.get("closed"), "identical": r["identical"]}

direct = asyncio.run(run_direct())
print(json.dumps({
    "sync_identical": sync_replay["identical"],
    "sync_state": sync_replay["first_state"],
    "async_via_sync_identical": async_replay_via_sync["identical"],
    "async_via_sync_state": async_replay_via_sync["first_state"],
    "direct": direct,
}))
`,
    );
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({
      sync_identical: true,
      sync_state: { state: { count: 2, shadow: 2 } },
      async_via_sync_identical: true,
      async_via_sync_state: { state: { count: 4, shadow: 4 } },
      direct: {
        s: { action: 'inc', result: { ok: true, value: 5 } },
        q: { query: 'current', result: 5 },
        p: { state: { count: 5, shadow: 5 } },
        closed: true,
        identical: true,
      },
    });
  });
});
