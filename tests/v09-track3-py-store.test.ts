import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkProgram, parse } from '../src/core/index.ts';
import { generatePythonStoreFiles, pythonFamilyEmitter } from '../src/targets/python/index.ts';
import { resolvePythonExecutable } from '../src/targets/python/py-exec.ts';

const PYTHON = resolvePythonExecutable(process.cwd());

function compileProgram(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => {
    const res = parse(f.source, f.file);
    const parseErrs = res.diagnostics.filter(d => d.severity === 'error');
    if (parseErrs.length > 0) throw new Error(`Parse errors in ${f.file}: ${parseErrs.map(d => `${d.code}:${d.message}`).join('; ')}`);
    return { file: f.file, ast: res.ast! };
  });
  const checked = checkProgram(inputs);
  const chkErrs = checked.diagnostics.filter(d => d.severity === 'error');
  if (chkErrs.length > 0) throw new Error(`Check errors: ${chkErrs.map(d => `${d.code}:${d.message}`).join('; ')}`);
  return checked.program;
}

function writeAndRunPython(
  emitted: readonly { readonly path: string; readonly content: string }[],
  script: string,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'canon-py-store-'));
  try {
    for (const f of emitted) writeFileSync(join(dir, f.path), f.content, 'utf8');
    // Compile all generated Python files with py_compile
    const pyFiles = emitted.map(f => join(dir, f.path));
    const compile = spawnSync(PYTHON, ['-m', 'py_compile', ...pyFiles], { encoding: 'utf8' });
    if (compile.status !== 0) {
      throw new Error(`py_compile failed:\n${compile.stderr}\n${compile.stdout}`);
    }
    const driver = join(dir, '_driver.py');
    writeFileSync(driver, script, 'utf8');
    const run = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    return { status: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const RECORD_LOCKING_FILES = [
  {
    file: 'records.canon',
    source: `
canon 1.0
area records
entity Rec bound 6 {
  key id: String
  tenant: String
  group_id: String
  var merged_into: Rec? = none
  var locked: Bool = false
  var lock_seq: Int = 0
  ghost var audit_tag: String = ""
  index by_group(tenant, group_id)
  unique by_tenant_id(tenant, id)
  acyclic merged_into (max_hops: 16)
}
state {
  var next_lock: Int = 1
  ghost var ghost_counter: Int = 0
}
pub action lock_group(t: String, g: String) -> List<Rec>
  because "Resolves acyclic merges, deduplicates survivors, allocates sequence numbers, and locks them."
{
  let members = { r for r in instances(Rec) where r.tenant == t and r.group_id == g }
  let survivors = to_list(to_set(list_map(to_list(members), fn(r) => match terminal(x in r: x.merged_into) {
    | some(let root) => root
    | none => r
  })))
  for each s in survivors {
    s.locked := true
    s.lock_seq := next_seq(state.next_lock)
    ghost {
      s.audit_tag := "locked"
    }
  }
  ghost {
    state.ghost_counter := state.ghost_counter + 1
  }
  return survivors
}
pub action lock_list_raw(xs: List<Rec>) -> List<Rec>
  because "Allows testing DuplicateEffectWriteError when duplicate keys appear in a list."
{
  for each s in xs {
    s.locked := true
  }
  return xs
}
pub action refuse_with_seq(t: String, g: String, reject: Bool) -> Int ! String
  because "Verifies next_seq rolls back when refuse when triggers."
{
  let s1 = next_seq(state.next_lock)
  let s2 = next_seq(state.next_lock)
  refuse when reject => "rejected"
  return s1 + s2
}
pub action require_positive(n: Int) -> Int
  because "Verifies requires raises SpecPreconditionError."
{
  requires n > 0
  return n
}
pub query find_in_group(t: String, g: String) -> Set<Rec>
  because "Indexed lookup query."
{
  return { r for r in instances(Rec) where r.tenant == t and r.group_id == g }
}
`,
  },
  {
    file: 'reports.canon',
    source: `
canon 1.0
area reports
  reads records
  use records::Rec
entity Report {
  key id: String
  label: String
}
pub query has_rec(k: String) -> Bool
  because "Cross-area read-only key lookup."
{
  return exists(r in instances(records::Rec): r.id == k)
}
pub query list_reports() -> Set<Report>
  because "Explicit full scan for testing."
{
  return { rp for rp in scan_all(Report) }
}
`,
  },
];

describe('pythonFamilyEmitter store feature (Wave 2B Track 3 + 4B)', () => {
  test('emitter contract: id, aliases, emitProgram only (never emitArea)', () => {
    expect(pythonFamilyEmitter.id).toBe('python');
    expect(pythonFamilyEmitter.aliases).toEqual(['py']);
    expect(pythonFamilyEmitter.features?.supported).toContain('store');
    expect(typeof pythonFamilyEmitter.emitProgram).toBe('function');
    expect(pythonFamilyEmitter.emitArea).toBeUndefined();
  });

  test('ghost erasure in _store_canon.py, _commands_canon.py, and _inmemory_canon.py; retained in _adapter_hooks_canon.py', () => {
    const program = compileProgram(RECORD_LOCKING_FILES);
    const files = generatePythonStoreFiles(program);
    const byPath = new Map(files.map(f => [f.path, f.content]));

    const recStore = byPath.get('records_store_canon.py')!;
    const recCmds = byPath.get('records_commands_canon.py')!;
    const recMem = byPath.get('records_inmemory_canon.py')!;
    const recHooks = byPath.get('records_adapter_hooks_canon.py')!;

    expect(recStore).toBeDefined();
    expect(recCmds).toBeDefined();
    expect(recMem).toBeDefined();
    expect(recHooks).toBeDefined();

    for (const prod of [recStore, recCmds, recMem]) {
      expect(prod).not.toContain('audit_tag');
      expect(prod).not.toContain('ghost_counter');
    }
    expect(recHooks).toContain('audit_tag');
    expect(recHooks).toContain('ghost_counter');
    expect(recHooks).toContain('class RecGhostFields:');
    expect(recHooks).toContain('class RecOracleRow:');
    expect(recHooks).toContain('class RecordsStateGhostFields:');
    expect(recHooks).toContain('class RecordsOracleStateRow:');
    expect(recHooks).toContain('ghost_witnesses: Callable');

    // Cross-area dep in reports: read-only only (no create/update/delete for Rec on ReportsStoreTx)
    const repStore = byPath.get('reports_store_canon.py')!;
    expect(repStore).toContain('async def get_records_rec_by_key(');
    expect(repStore).toContain('async def find_records_rec_by_group(');
    expect(repStore).not.toContain('create_records_rec');
    expect(repStore).not.toContain('update_records_rec');
    expect(repStore).not.toContain('delete_records_rec');

    // 0-ghost area omits ghost_witnesses
    const repHooks = byPath.get('reports_adapter_hooks_canon.py')!;
    expect(repHooks).not.toContain('ghost_witnesses');
  });

  test('record_locking end-to-end: merge survivors, next_seq, refuse rollback, DuplicateEffectWriteError, unique constraint, acyclic cycle/max_hops, cross-area reads, asyncio.gather, and Track 4B hydrate/project', () => {
    const program = compileProgram(RECORD_LOCKING_FILES);
    const files = generatePythonStoreFiles(program);

    const script = `
import asyncio
from records_store_canon import (
    DuplicateEffectWriteError,
    RangeBound,
    RecByGroupQuery,
    RecCreate,
    RecRow,
    RecordsMutationBatch,
    RecordsStateRow,
    SpecPreconditionError,
    SpecUniqueConstraintError,
)
from records_commands_canon import (
    find_in_group,
    lock_group,
    lock_list_raw,
    refuse_with_seq,
    require_positive,
)
from records_inmemory_canon import InMemoryRecordsStorePort
from records_adapter_hooks_canon import (
    RecGhostFields,
    RecOracleRow,
    RecordsAdapterHooks,
    RecordsOracleStateRow,
    RecordsStateGhostFields,
    create_records_spec_adapter,
)
from reports_store_canon import ReportRow
from reports_commands_canon import has_rec
from reports_inmemory_canon import InMemoryReportsStorePort
from reports_adapter_hooks_canon import ReportsAdapterHooks, create_reports_spec_adapter

async def main():
    # 1. Adapted record_locking multi-row survivor merge
    store = InMemoryRecordsStorePort()
    store.seed_rows("Rec", [
        RecRow(id="b", tenant="t1", group_id="g1", merged_into="a", locked=False, lock_seq=0),
        RecRow(id="a", tenant="t1", group_id="g1", merged_into=None, locked=False, lock_seq=0),
        RecRow(id="c", tenant="t1", group_id="g1", merged_into=None, locked=False, lock_seq=0),
    ])
    survivors = await lock_group(store, "t1", "g1")
    assert survivors == ("a", "c"), f"unexpected survivors: {survivors}"
    raw = store.inspect_raw()
    assert raw["state"].next_lock == 3
    assert raw["tables"]["Rec"]["a"].locked is True and raw["tables"]["Rec"]["a"].lock_seq == 1
    assert raw["tables"]["Rec"]["c"].locked is True and raw["tables"]["Rec"]["c"].lock_seq == 2
    assert raw["tables"]["Rec"]["b"].locked is False and raw["tables"]["Rec"]["b"].lock_seq == 0

    # Cross-area read-only query
    rep_store = InMemoryReportsStorePort(deps={"records": store})
    assert await has_rec(rep_store, "a") is True
    assert await has_rec(rep_store, "missing") is False
    # Query accepts either port or tx
    found = await store.transact(lambda tx: find_in_group(tx, "t1", "g1"))
    assert found == ("a", "b", "c")

    # 2. RangeBound prefix query test
    async def check_range(tx):
        rows = await tx.find_rec_by_group(RecByGroupQuery(tenant="t1", group_id_range=RangeBound(lower=(">=", "g1"), upper=("<=", "g1"))))
        assert [r.id for r in rows] == ["a", "b", "c"]
    await store.transact(check_range)

    # 3. DuplicateEffectWriteError on duplicate key in for each list
    try:
        await lock_list_raw(store, ("a", "a"))
        raise AssertionError("expected DuplicateEffectWriteError")
    except DuplicateEffectWriteError:
        pass

    # 4. requires raises SpecPreconditionError
    try:
        await require_positive(store, 0)
        raise AssertionError("expected SpecPreconditionError")
    except SpecPreconditionError:
        pass

    # 5. next_seq multi-alloc + rollback on refuse when
    before_seq = store.inspect_raw()["state"].next_lock
    refused = await refuse_with_seq(store, "t1", "g1", True)
    assert refused == {"ok": False, "value": "rejected"}, f"unexpected refusal: {refused}"
    assert store.inspect_raw()["state"].next_lock == before_seq
    accepted = await refuse_with_seq(store, "t1", "g1", False)
    assert accepted == {"ok": True, "value": before_seq + (before_seq + 1)}
    assert store.inspect_raw()["state"].next_lock == before_seq + 2

    # 6. Key and unique constraint violations
    try:
        async def dup_key(tx):
            await tx.apply_mutation_batch(RecordsMutationBatch(
                create_rec=(RecCreate(row=RecRow(id="a", tenant="t2", group_id="g2", merged_into=None, locked=False, lock_seq=0)),),
            ))
        await store.transact(dup_key)
        raise AssertionError("expected SpecUniqueConstraintError for duplicate key")
    except SpecUniqueConstraintError:
        pass

    # 7. Acyclic cycle detection and max_hops cap -> None
    cyc_store = InMemoryRecordsStorePort()
    cyc_store.seed_rows("Rec", [
        RecRow(id="x", tenant="t1", group_id="g1", merged_into="y", locked=False, lock_seq=0),
        RecRow(id="y", tenant="t1", group_id="g1", merged_into="x", locked=False, lock_seq=0),
        RecRow(id="n1", tenant="t1", group_id="g1", merged_into="n2", locked=False, lock_seq=0),
        RecRow(id="n2", tenant="t1", group_id="g1", merged_into="n3", locked=False, lock_seq=0),
        RecRow(id="n3", tenant="t1", group_id="g1", merged_into=None, locked=False, lock_seq=0),
    ])
    async def check_acyclic(tx):
        cyc = await tx.resolve_rec_terminal_by_merged_into(("x", "y"), 16)
        assert cyc == {"x": None, "y": None}, f"cycle should return None: {cyc}"
        capped = await tx.resolve_rec_terminal_by_merged_into(("n1",), 1)
        assert capped == {"n1": None}, f"exceeding max_hops should return None: {capped}"
        ok_res = await tx.resolve_rec_terminal_by_merged_into(("n1",), 2)
        assert ok_res == {"n1": "n3"}, f"exact max_hops should succeed: {ok_res}"
    await cyc_store.transact(check_acyclic)

    # 8. asyncio.gather serialization via asyncio.Lock
    conc_store = InMemoryRecordsStorePort()
    conc_store.seed_rows("Rec", [
        RecRow(id="r1", tenant="t1", group_id="g1", merged_into=None, locked=False, lock_seq=0),
    ])
    results = await asyncio.gather(
        refuse_with_seq(conc_store, "t1", "g1", False),
        refuse_with_seq(conc_store, "t1", "g1", False),
        refuse_with_seq(conc_store, "t1", "g1", False),
    )
    vals = sorted(r["value"] for r in results)
    assert vals == [1 + 2, 3 + 4, 5 + 6], f"expected serialized seq sums, got {vals}"
    assert conc_store.inspect_raw()["state"].next_lock == 7

    # 9. snapshot / restore
    snap = conc_store.snapshot()
    await refuse_with_seq(conc_store, "t1", "g1", False)
    assert conc_store.inspect_raw()["state"].next_lock == 9
    conc_store.restore(snap)
    assert conc_store.inspect_raw()["state"].next_lock == 7

    # 10. Track 4B AdapterHooks: topological + 2-phase hydrate -> project round-trip with ghost_witnesses
    ad_store = InMemoryRecordsStorePort()
    ghost_db = {"entities": {"Rec": {}}, "state": None}
    phases = []
    def hydrate_rows(phase1_rows, st):
        phases.append({k: [(r.id, r.merged_into) for r in v] for k, v in phase1_rows.items()})
        for ent, rows in phase1_rows.items():
            ad_store._tables[ent] = {r.id: r for r in rows}
        ad_store.set_state(st)
    def seed_ghost(ent_ghosts, st_ghost):
        ghost_db["entities"] = ent_ghosts
        ghost_db["state"] = st_ghost
    def get_ghosts(_raw):
        return ghost_db

    hooks = RecordsAdapterHooks(
        store=ad_store,
        inspect_physical_rows=ad_store.inspect_raw,
        hydrate_rows=hydrate_rows,
        ghost_witnesses=get_ghosts,
        seed_ghost_witness=seed_ghost,
    )
    adapter = create_records_spec_adapter(hooks)
    oracle_in = {
        "entities": {
            "Rec": {
                "Rec#2": RecOracleRow(id="b", tenant="t1", group_id="g1", merged_into="Rec#1", locked=False, lock_seq=0, audit_tag="g-b"),
                "Rec#1": RecOracleRow(id="a", tenant="t1", group_id="g1", merged_into=None, locked=False, lock_seq=0, audit_tag="g-a"),
            }
        },
        "state": RecordsOracleStateRow(next_lock=5, ghost_counter=9),
    }
    await adapter.hydrate(oracle_in)
    # Phase 1 set acyclic self-FK merged_into to None, sorted by key (a before b)
    assert phases[0]["Rec"] == [("a", None), ("b", None)], f"expected 2-phase null first: {phases}"
    # Phase 2 linked b.merged_into -> "a"
    assert ad_store.inspect_raw()["tables"]["Rec"]["b"].merged_into == "a"
    # Project round-trips both physical and ghost fields
    proj = await adapter.project()
    assert proj["state"] == RecordsOracleStateRow(next_lock=5, ghost_counter=9)
    assert proj["entities"]["Rec"]["Rec#2"].merged_into == "Rec#1"
    assert proj["entities"]["Rec"]["Rec#2"].audit_tag == "g-b"
    assert proj["entities"]["Rec"]["Rec#1"].audit_tag == "g-a"

    # 11. 0-ghost area adapter works without ghost_witnesses
    rp_store = InMemoryReportsStorePort()
    def rp_hydrate(p1, st):
        for ent, rows in p1.items():
            rp_store._tables[ent] = {r.id: r for r in rows}
        rp_store.set_state(st)
    rp_adapter = create_reports_spec_adapter(ReportsAdapterHooks(
        store=rp_store,
        inspect_physical_rows=rp_store.inspect_raw,
        hydrate_rows=rp_hydrate,
    ))
    await rp_adapter.hydrate({"entities": {"Report": {"Report#1": {"id": "r1", "label": "ok"}}}, "state": {}})
    rp_proj = await rp_adapter.project()
    assert rp_proj["entities"]["Report"]["Report#1"].id == "r1"

    print("ALL_PY_STORE_TESTS_OK")

asyncio.run(main())
`;
    const run = writeAndRunPython(files, script);
    if (run.status !== 0) {
      throw new Error(`Python test failed (exit ${run.status}):\nSTDERR:\n${run.stderr}\nSTDOUT:\n${run.stdout}`);
    }
    expect(run.stdout).toContain('ALL_PY_STORE_TESTS_OK');
  });

  test('fragment area merging emits exactly 1 unified StorePort module set per logical area', () => {
    const program = compileProgram([
      {
        file: 'orders.canon',
        source: `
canon 1.0
area orders
entity Order bound 2 {
  key id: String
  var total: Int = 0
}
state {
  var seq: Int = 1
}
pub action open_order(k: String) -> Order
  because "Creates an Order so bump is reachable."
{
  let o = create Order { id: k, total: 0 }
  return o
}
`,
      },
      {
        file: 'orders_b.canon',
        source: `
canon 1.0
fragment area orders
pub action bump(o: Order, delta: Int) -> Int
  because "Mutates Order across merged fragments."
{
  let n = next_seq(state.seq)
  o.total := o.total + delta
  return n
}
`,
      },
    ]);
    const files = generatePythonStoreFiles(program, { out_dir: 'gen/py' });
    const paths = files.map(f => f.path).sort();
    expect(paths).toEqual([
      'gen/py/orders_adapter_hooks_canon.py',
      'gen/py/orders_commands_canon.py',
      'gen/py/orders_inmemory_canon.py',
      'gen/py/orders_store_canon.py',
    ]);
    const run = writeAndRunPython(
      files.map(f => ({ path: f.path.replace(/^gen\/py\//, ''), content: f.content })),
      `
import asyncio
from orders_store_canon import OrderRow
from orders_commands_canon import bump
from orders_inmemory_canon import InMemoryOrdersStorePort
async def main():
    s = InMemoryOrdersStorePort()
    s.seed_rows("Order", [OrderRow(id="o1", total=10)])
    n = await bump(s, "o1", 5)
    assert n == 1
    assert s.inspect_raw()["tables"]["Order"]["o1"].total == 15
    assert s.inspect_raw()["state"].seq == 2
    print("FRAG_OK")
asyncio.run(main())
`,
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('FRAG_OK');
  });

  test('review #81 regressions: create-then-update in same action, cross-area FK in Track 4B AdapterHooks, exact Decimal div/-0.00/fit_decimal/Interval, Enum declaration-order sort/range, and single-eval by_key', () => {
    const program = compileProgram([
      {
        file: 'tenants.canon',
        source: `
canon 1.0
area tenants
entity Tenant bound 4 {
  key id: String
  name: String
}
pub action register_tenant(k: String, n: String) -> Tenant
  because "Creates a tenant for cross-area FK testing."
{
  let t = create Tenant { id: k, name: n }
  return t
}
`,
      },
      {
        file: 'items.canon',
        source: `
canon 1.0
area items
  reads tenants
  use tenants::Tenant
enum Priority = urgent | normal | low
lattice Severity = sev_low < sev_med < sev_high
entity Item bound 4 {
  key id: String
  tenant_ref: Tenant
  prio: Priority
  var count: Int = 0
  var amount: Decimal(10, 2) = 0.00
  index by_prio(prio)
}
pub action create_and_bump(k: String, t: Tenant, p: Priority, delta: Int) -> Item
  because "Updates a newly created entity in the same action."
{
  let it = create Item { id: k, tenant_ref: t, prio: p, count: 1, amount: 0.00 }
  it.count := 1 + delta
  it.amount := div_decimal(1.00, 3.00, 2, half_even)
  return it
}
pub action create_and_dup_update(k: String, t: Tenant) -> Item
  because "Verifies duplicate write on newly created entity still raises DuplicateEffectWriteError."
{
  let it = create Item { id: k, tenant_ref: t, prio: urgent, count: 0, amount: 0.00 }
  for each x in [it, it] {
    x.count := 1
  }
  return it
}
pub query sort_by_priority(xs: List<Priority>) -> List<Priority>
  because "Sorts enum values by declaration rank, not alphabetically."
{
  return list_sort_by(xs, fn(p) => p)
}
pub query sev_lt(a: Severity, b: Severity) -> Bool
  because "Compares lattice values by declaration rank."
{
  return a < b
}
pub query get_item_by_key(k: String) -> Set<Item>
  because "Verifies by_key access path hoists keyExpr."
{
  return { it for it in instances(Item) where it.id == k }
}
pub query check_decimal_ops() -> Decimal(10, 2)
  because "Verifies exact Decimal division and -0.00 normalization."
{
  return -0.00 + div_decimal(1.00, 3.00, 2, half_up)
}
pub query check_interval_overlap(a: Int, b: Int, c: Int, d: Int) -> Bool
  because "Verifies Interval<T> helper emission."
{
  return interval_overlaps(interval_of(a, b), interval_of(c, d))
}
`,
      },
    ]);
    const files = generatePythonStoreFiles(program);
    const byPath = new Map(files.map(f => [f.path, f.content]));
    const itemsCmds = byPath.get('items_commands_canon.py')!;
    // Verify by_key hoists keyExpr into a temp var before read_entity lambda
    expect(itemsCmds).toContain('lambda _kv=_k');

    const script = `
import asyncio
from decimal import Decimal
from items_store_canon import DuplicateEffectWriteError, ItemByPrioQuery, ItemRow, RangeBound
from items_commands_canon import (
    check_decimal_ops,
    check_interval_overlap,
    create_and_bump,
    create_and_dup_update,
    sev_lt,
    sort_by_priority,
    _canon_div_decimal,
    _canon_fit_decimal,
    _canon_norm_dec,
)
from items_inmemory_canon import InMemoryItemsStorePort
from items_adapter_hooks_canon import ItemsAdapterHooks, create_items_spec_adapter

async def main():
    store = InMemoryItemsStorePort()

    # 1. Create-then-update in the same action succeeds with single Create row
    k = await create_and_bump(store, "i1", "tenant-a", "urgent", 4)
    assert k == "i1"
    raw = store.inspect_raw()
    assert raw["tables"]["Item"]["i1"].count == 5
    assert raw["tables"]["Item"]["i1"].amount == Decimal("0.33")
    assert raw["tables"]["Item"]["i1"].tenant_ref == "tenant-a"

    # 2. Duplicate write on newly created entity still raises DuplicateEffectWriteError
    try:
        await create_and_dup_update(store, "i2", "tenant-a")
        raise AssertionError("expected DuplicateEffectWriteError on newly created entity")
    except DuplicateEffectWriteError:
        pass

    # 3. Cross-area FK field in Track 4B AdapterHooks hydrate & project (no KeyError!)
    ad_store = InMemoryItemsStorePort()
    def hydrate_rows(p1, st):
        for ent, rows in p1.items():
            ad_store._tables[ent] = {r.id: r for r in rows}
        ad_store.set_state(st)
    adapter = create_items_spec_adapter(ItemsAdapterHooks(
        store=ad_store,
        inspect_physical_rows=ad_store.inspect_raw,
        hydrate_rows=hydrate_rows,
    ))
    await adapter.hydrate({
        "entities": {
            "Item": {
                "Item#1": {"id": "i1", "tenant_ref": "tenant-xyz", "prio": "urgent", "count": 3, "amount": Decimal("1.25")}
            }
        },
        "state": {},
    })
    assert ad_store.inspect_raw()["tables"]["Item"]["i1"].tenant_ref == "tenant-xyz"
    proj = await adapter.project()
    assert proj["entities"]["Item"]["Item#1"].tenant_ref == "tenant-xyz"

    # 4. Exact integer-ratio decimal div (no double-rounding), -0.00 norm, fit_decimal
    assert _canon_div_decimal(Decimal("1.005"), Decimal("1"), 2, "half_up") == Decimal("1.01")
    assert _canon_div_decimal(Decimal("1.005"), Decimal("1"), 2, "half_even") == Decimal("1.00")
    assert str(_canon_norm_dec(Decimal("-0.00"))) == "0.00"
    assert _canon_fit_decimal(Decimal("12.34"), 4, 2) == {"ok": True, "value": Decimal("12.34")}
    assert _canon_fit_decimal(Decimal("123.45"), 4, 2)["ok"] is False
    assert str(await check_decimal_ops(store)) == "0.33"
    assert await check_interval_overlap(store, 0, 5, 3, 8) is True
    assert await check_interval_overlap(store, 0, 3, 3, 8) is False

    # 5. Lattice & Enum declaration-order comparisons (sev_low < sev_high, urgent=0 < normal=1 < low=2, NOT alphabetical!)
    assert await sev_lt(store, "sev_low", "sev_high") is True
    assert await sev_lt(store, "sev_high", "sev_low") is False
    assert await sort_by_priority(store, ("low", "urgent", "normal")) == ("urgent", "normal", "low")

    # 6. InMemory RangeBound on Enum index uses declaration rank
    store.seed_rows("Item", [
        ItemRow(id="i3", tenant_ref="t1", prio="normal", count=0, amount=Decimal("0.00")),
        ItemRow(id="i4", tenant_ref="t1", prio="low", count=0, amount=Decimal("0.00")),
    ])
    async def check_enum_range(tx):
        rows = await tx.find_item_by_prio(ItemByPrioQuery(prio_range=RangeBound(lower=(">=", "urgent"), upper=("<=", "normal"))))
        assert [r.id for r in rows] == ["i1", "i3"], f"unexpected enum range: {rows}"
    await store.transact(check_enum_range)

    print("REGRESSIONS_81_OK")

asyncio.run(main())
`;
    const run = writeAndRunPython(files, script);
    if (run.status !== 0) {
      throw new Error(`Python regression test failed (exit ${run.status}):\nSTDERR:\n${run.stderr}\nSTDOUT:\n${run.stdout}`);
    }
    expect(run.stdout).toContain('REGRESSIONS_81_OK');
  });
});
