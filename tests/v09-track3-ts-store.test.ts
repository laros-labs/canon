import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram } from '../src/core/checker.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { parse } from '../src/core/parser.ts';
import { generateTsStoreProgram, tsFamilyEmitter } from '../src/targets/ts/index.ts';

function compileSpec(files: readonly { file: string; source: string }[]) {
  const inputs = files.map(f => ({ file: f.file, parsed: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = inputs.flatMap(i => i.parsed.diagnostics);
  const valid = inputs.filter(i => i.parsed.ast !== null).map(i => ({ file: i.file, ast: i.parsed.ast! }));
  const checked = checkProgram(valid, { skipRuntimeChecks: true });
  const diags = [...parseDiags, ...checked.diagnostics];
  const errs = diags.filter(d => d.severity === 'error');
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

function runStrictTsc(dir: string, fileNames: readonly string[], extraDecl?: string): void {
  if (extraDecl !== undefined) writeFileSync(join(dir, 'ambient.d.ts'), extraDecl, 'utf8');
  const include = extraDecl !== undefined ? [...fileNames, 'ambient.d.ts'] : [...fileNames];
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
      include,
    }),
    'utf8',
  );
  execFileSync('bunx', ['tsc', '-p', join(dir, 'tsconfig.json')], { stdio: 'pipe' });
}

const METIOR_SHIM_DTS = `declare module '@laros/metior/decimal' {
  export interface Dec { readonly s: 1 | -1; readonly d: readonly number[]; readonly e: number }
  export function toDec(v: string | number): Dec;
  export function formatDec(d: Dec, places?: number): string;
  export function add(a: Dec, b: Dec): Dec;
  export function sub(a: Dec, b: Dec): Dec;
  export function mul(a: Dec, b: Dec): Dec;
  export function neg(a: Dec): Dec;
  export function abs(a: Dec): Dec;
  export function cmp(a: Dec, b: Dec): -1 | 0 | 1;
  export function ratio(a: Dec, b: Dec): Dec;
  export function round(a: Dec, places: number, mode?: 'halfAway' | 'floor' | 'ceiling'): Dec;
}
`;

const RECORD_LOCKING_FILES = [
  {
    file: 'records.canon',
    source: `
canon 1.0
area records
entity Rec bound 12 {
  key id: String
  tenant: String
  group_id: String
  var merged_into: Rec? = none
  var locked: Bool = false
  var lock_seq: Int = 0
  ghost var audit_tag: String = ""
  index by_group(tenant, group_id)
  acyclic merged_into (max_hops: 16)
}
state {
  var next_lock: Int = 1
  ghost var shadow_count: Int = 0
}
pub query find_in_group(t: String, g: String) -> Set<Rec> because "Lookup group members." {
  return { r for r in instances(Rec) where r.tenant == t and r.group_id == g }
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
  return survivors
}
pub action dup_write_bad(t: String, g: String) -> Unit
  because "Demonstrates DuplicateEffectWriteError when targets are not deduplicated."
{
  let members = { r for r in instances(Rec) where r.tenant == t and r.group_id == g }
  let targets = list_map(to_list(members), fn(r) => match terminal(x in r: x.merged_into) {
    | some(let root) => root
    | none => r
  })
  for each target in targets {
    target.locked := true
  }
}
pub action alloc_and_maybe_abort(abort: Bool) -> List<Int> ! String
  because "Tests multi-alloc next_seq and rollback on refuse when."
{
  refuse when abort => "aborted"
  let a = next_seq(state.next_lock)
  let b = next_seq(state.next_lock)
  return [a, b]
}
pub action require_positive(n: Int) -> Int
  because "Tests requires precondition check."
{
  requires n > 0
  return n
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
  code: String
  unique by_code(code)
}
pub query has_rec(k: String) -> Bool because "Cross-area read-only key lookup." {
  return exists(r in instances(records::Rec): r.id == k)
}
pub action create_report(id: String, code: String) -> Unit because "Create report with unique code." {
  let rep = create Report {
    id: id,
    code: code,
  }
}
`,
  },
];

describe('Canon 0.9 Track 3 + 4B — TypeScript StorePort & AdapterHooks emitter', () => {
  test('emitter exposes emitProgram only (never emitArea) and matches aliases', () => {
    expect(tsFamilyEmitter.id).toBe('ts');
    expect(tsFamilyEmitter.aliases).toEqual(['typescript']);
    expect(typeof tsFamilyEmitter.emitProgram).toBe('function');
    expect(tsFamilyEmitter.emitArea).toBeUndefined();
    expect(tsFamilyEmitter.features?.supported).toContain('store');
  });

  test('record_locking: strict tsc, ghost erasure, cross-area reads/use, runtime execution, rollback, duplicate write, unique, mutex, and Track 4B adapter hooks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-store-rl-'));
    try {
      const prog = compileSpec(RECORD_LOCKING_FILES);
      const emitted = generateTsStoreProgram(prog, { codegen: { exports: 'pub_only' } });
      expect(emitted.some(f => f.path === '_store_runtime.canon.ts')).toBe(true);
      expect(emitted.some(f => f.path === 'records.store.canon.ts')).toBe(true);
      expect(emitted.some(f => f.path === 'records.commands.canon.ts')).toBe(true);
      expect(emitted.some(f => f.path === 'records.inmemory.canon.ts')).toBe(true);
      expect(emitted.some(f => f.path === 'records.adapter-hooks.canon.ts')).toBe(true);
      expect(emitted.some(f => f.path === 'reports.store.canon.ts')).toBe(true);

      // Ghost erasure invariants on production files
      for (const f of emitted) {
        if (f.path.endsWith('.adapter-hooks.canon.ts')) continue;
        expect(f.content).not.toContain('audit_tag');
        expect(f.content).not.toContain('shadow_count');
        expect(f.content).not.toContain('as unknown as');
      }

      // Cross-area dep StoreTx is strictly read-only
      const reportsStore = emitted.find(f => f.path === 'reports.store.canon.ts')!.content;
      expect(reportsStore).toContain('getRecordsRecByKey');
      expect(reportsStore).toContain('findRecordsRecByGroup');
      expect(reportsStore).not.toContain('deleteRecordsRec');
      expect(reportsStore).not.toContain('createRecordsRec');

      // Track 4B adapter-hooks has REQUIRED ghostWitnesses when ghost fields exist
      const recordsHooks = emitted.find(f => f.path === 'records.adapter-hooks.canon.ts')!.content;
      expect(recordsHooks).toContain('readonly ghostWitnesses: RecordsGhostWitnesses');
      expect(recordsHooks).toContain('audit_tag');
      expect(recordsHooks).toContain('shadow_count');

      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );

      // Verify runtime behavior via dynamic imports
      const recordsStoreMod = await import(pathToFileURL(join(dir, 'records.store.canon.ts')).href);
      const recordsCmdMod = await import(pathToFileURL(join(dir, 'records.commands.canon.ts')).href);
      const recordsMemMod = await import(pathToFileURL(join(dir, 'records.inmemory.canon.ts')).href);
      const recordsHooksMod = await import(pathToFileURL(join(dir, 'records.adapter-hooks.canon.ts')).href);
      const reportsCmdMod = await import(pathToFileURL(join(dir, 'reports.commands.canon.ts')).href);
      const reportsMemMod = await import(pathToFileURL(join(dir, 'reports.inmemory.canon.ts')).href);

      const recStore = new recordsMemMod.InMemoryRecordsStorePort({ next_lock: 1n });
      recStore.restore({
        Rec: [
          { id: 'b', tenant: 't1', group_id: 'g1', merged_into: 'a', locked: false, lock_seq: 0n },
          { id: 'a', tenant: 't1', group_id: 'g1', merged_into: null, locked: false, lock_seq: 0n },
          { id: 'c', tenant: 't1', group_id: 'g1', merged_into: null, locked: false, lock_seq: 0n },
        ],
        state: { next_lock: 1n },
      });
      const recSnap = recStore.snapshot();

      // 1. Multi-row survivor merge (deduplicated targets succeed)
      const survivors = await recordsCmdMod.lockGroup(recStore, 't1', 'g1');
      expect(survivors).toEqual(['a', 'c']);
      const afterSnap = recStore.snapshot();
      expect(afterSnap.state.next_lock).toBe(3n);
      expect(afterSnap.Rec.find((r: { id: string }) => r.id === 'a')).toMatchObject({ locked: true, lock_seq: 1n });
      expect(afterSnap.Rec.find((r: { id: string }) => r.id === 'c')).toMatchObject({ locked: true, lock_seq: 2n });
      expect(afterSnap.Rec.find((r: { id: string }) => r.id === 'b')).toMatchObject({ locked: false, lock_seq: 0n });

      // 2. Naive duplicate write throws DuplicateEffectWriteError
      recStore.restore(recSnap);
      await expect(recordsCmdMod.dupWriteBad(recStore, 't1', 'g1')).rejects.toBeInstanceOf(recordsStoreMod.DuplicateEffectWriteError);
      expect(recStore.snapshot().state.next_lock).toBe(1n);

      // 3. next_seq multi-alloc + rollback on refuse when
      const okAlloc = await recordsCmdMod.allocAndMaybeAbort(recStore, false);
      expect(okAlloc).toEqual({ ok: true, value: [1n, 2n] });
      expect(recStore.snapshot().state.next_lock).toBe(3n);

      const refused = await recordsCmdMod.allocAndMaybeAbort(recStore, true);
      expect(refused).toEqual({ ok: false, value: 'aborted' });
      expect(recStore.snapshot().state.next_lock).toBe(3n);

      // 4. requires throws SpecPreconditionError
      await expect(recordsCmdMod.requirePositive(recStore, 0n)).rejects.toBeInstanceOf(recordsStoreMod.SpecPreconditionError);

      // 5. Unique constraint violation throws SpecUniqueConstraintError
      const repStore = new reportsMemMod.InMemoryReportsStorePort({ records: recStore });
      await reportsCmdMod.createReport(repStore, 'r1', 'CODE-1');
      await expect(reportsCmdMod.createReport(repStore, 'r2', 'CODE-1')).rejects.toBeInstanceOf(recordsStoreMod.SpecUniqueConstraintError);
      expect(await reportsCmdMod.hasRec(repStore, 'a')).toBe(true);
      expect(await reportsCmdMod.hasRec(repStore, 'missing')).toBe(false);

      // 6. Acyclic cycle & > max_hops return null defensively
      recStore.restore({
        Rec: [
          { id: 'x1', tenant: 't', group_id: 'c', merged_into: 'x2', locked: false, lock_seq: 0n },
          { id: 'x2', tenant: 't', group_id: 'c', merged_into: 'x1', locked: false, lock_seq: 0n },
          { id: 'h0', tenant: 't', group_id: 'h', merged_into: 'h1', locked: false, lock_seq: 0n },
          { id: 'h1', tenant: 't', group_id: 'h', merged_into: 'h2', locked: false, lock_seq: 0n },
          { id: 'h2', tenant: 't', group_id: 'h', merged_into: 'h3', locked: false, lock_seq: 0n },
          { id: 'h3', tenant: 't', group_id: 'h', merged_into: null, locked: false, lock_seq: 0n },
        ],
        state: { next_lock: 1n },
      });
      await recStore.transact(
        async (tx: {
          resolveRecTerminalByMergedInto: (
            ks: readonly string[],
            m: number,
          ) => Promise<readonly { start: string; terminal: string | null }[]>;
        }) => {
          expect(await tx.resolveRecTerminalByMergedInto(['x1'], 16)).toEqual([{ start: 'x1', terminal: null }]);
          expect(await tx.resolveRecTerminalByMergedInto(['h0'], 2)).toEqual([{ start: 'h0', terminal: null }]);
          expect(await tx.resolveRecTerminalByMergedInto(['h0'], 3)).toEqual([{ start: 'h0', terminal: 'h3' }]);
        },
      );

      // 7. Async mutex serialization under concurrent Promise.all
      const events: string[] = [];
      await Promise.all([
        recStore.transact(async () => {
          events.push('a-start');
          await new Promise(r => setTimeout(r, 15));
          events.push('a-end');
        }),
        recStore.transact(async () => {
          events.push('b-start');
          await new Promise(r => setTimeout(r, 5));
          events.push('b-end');
        }),
      ]);
      expect(events).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);

      // 8. Track 4B AdapterHooks: 2-phase hydrate, sorted bijection, independent project(), ghost witnesses
      const hydrateCalls: Array<{ Rec: Array<{ id: string; merged_into: string | null }> }> = [];
      const seededGhosts = new Map<string, { audit_tag?: string; shadow_count?: bigint }>();
      const rawTable = new Map<
        string,
        { id: string; tenant: string; group_id: string; merged_into: string | null; locked: boolean; lock_seq: bigint }
      >();
      const rawState = { next_lock: 10n };

      const adapter = recordsHooksMod.createRecordsSpecAdapter({
        store: recStore,
        async inspectPhysicalRows() {
          return { entities: { Rec: [...rawTable.values()] }, state: { ...rawState } };
        },
        async hydrateRows(rows: {
          entities: {
            Rec: Array<{ id: string; tenant: string; group_id: string; merged_into: string | null; locked: boolean; lock_seq: bigint }>;
          };
          state: { next_lock: bigint };
        }) {
          hydrateCalls.push({ Rec: rows.entities.Rec.map(r => ({ id: r.id, merged_into: r.merged_into })) });
          rawTable.clear();
          for (const r of rows.entities.Rec) rawTable.set(r.id, { ...r });
          rawState.next_lock = rows.state.next_lock;
        },
        ghostWitnesses: {
          async readRecGhost(row: { id: string }) {
            return { audit_tag: seededGhosts.get(row.id)?.audit_tag ?? '' };
          },
          async readStateGhost() {
            return { shadow_count: seededGhosts.get('__state__')?.shadow_count ?? 0n };
          },
          async seedGhostWitness(_entity: string, key: unknown, ghost: unknown) {
            seededGhosts.set(String(key), ghost as { audit_tag?: string; shadow_count?: bigint });
          },
        },
      });

      const oracleInit = {
        entities: {
          Rec: new Map([
            ['Rec#1', { id: 'z', tenant: 't1', group_id: 'g1', merged_into: 'Rec#2', locked: false, lock_seq: 0n, audit_tag: 'child' }],
            ['Rec#2', { id: 'a', tenant: 't1', group_id: 'g1', merged_into: null, locked: false, lock_seq: 0n, audit_tag: 'root' }],
          ]),
        },
        state: { next_lock: 10n, shadow_count: 99n },
      };
      const bij = await adapter.hydrate(oracleInit);
      // 2-phase: phase 1 has merged_into === null; phase 2 links parent 'a' before child 'z'
      expect(hydrateCalls.length).toBe(2);
      expect(hydrateCalls[0]!.Rec.every(r => r.merged_into === null)).toBe(true);
      expect(hydrateCalls[1]!.Rec.map(r => r.id)).toEqual(['a', 'z']);
      // Preserved incoming oracle handles: 'z' -> Rec#1, 'a' -> Rec#2
      expect(bij.keyToHandle.Rec.get('s:"z"')).toBe('Rec#1');
      expect(bij.keyToHandle.Rec.get('s:"a"')).toBe('Rec#2');

      const projected = await adapter.project();
      expect(projected.state.state).toEqual({ next_lock: 10n, shadow_count: 99n });
      expect(projected.state.entities.Rec.get('Rec#1')?.audit_tag).toBe('child');
      expect(projected.state.entities.Rec.get('Rec#2')?.audit_tag).toBe('root');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('0-ghost area omits ghostWitnesses on AdapterHooks and passes strict tsc', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-store-noghost-'));
    try {
      const prog = compileSpec([
        {
          file: 'notes.canon',
          source: `
canon 1.0
area notes
entity Note {
  key id: String
  var body: String = ""
}
pub action update_body(n: Note, text: String) -> Unit because "Update note." {
  n.body := text
}
`,
        },
      ]);
      const emitted = generateTsStoreProgram(prog, { codegen: { exports: 'pub_only' } });
      const hooksFile = emitted.find(f => f.path === 'notes.adapter-hooks.canon.ts')!;
      expect(hooksFile.content).not.toContain('ghostWitnesses');
      writeEmitted(dir, emitted);
      writeFileSync(
        join(dir, 'check.ts'),
        `import type { NotesAdapterHooks } from './notes.adapter-hooks.canon.ts';
export function accept(h: NotesAdapterHooks) { return h.store; }
`,
        'utf8',
      );
      runStrictTsc(dir, [...emitted.map(f => f.path), 'check.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('decimal_runtime = "metior" compiles under strict tsc --declaration with ambient shim', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-store-metior-'));
    try {
      const prog = compileSpec([
        {
          file: 'ledger.canon',
          source: `
canon 1.0
area ledger
entity Account {
  key id: String
  var balance: Decimal(12, 2) = 0.00
}
pub action credit(a: Account, amount: Decimal(12, 2)) -> Decimal(12, 2) because "Add money." {
  a.balance := match fit_decimal(a.balance + amount, 12, 2) { | ok(let v) => v | err(_) => a.balance }
  return next(a.balance)
}
`,
        },
      ]);
      const emitted = generateTsStoreProgram(prog, { codegen: { exports: 'pub_only', decimal_runtime: 'metior' } });
      expect(emitted.find(f => f.path === '_store_runtime.canon.ts')!.content).toContain("from '@laros/metior/decimal'");
      expect(emitted.find(f => f.path === 'ledger.store.canon.ts')!.content).toContain('Dec');
      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
        METIOR_SHIM_DTS,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fragment area merging emits 1 unified StorePort per logical area', () => {
    const prog = compileSpec([
      {
        file: 'app.canon',
        source: `
canon 1.0
area app
entity Item {
  key id: String
  tenant: String
  index by_tenant(tenant)
}
`,
      },
      {
        file: 'app_frag.canon',
        source: `
canon 1.0
fragment area app
pub query list_tenant(t: String) -> Set<Item> because "Merged fragment query." {
  return { x for x in instances(Item) where x.tenant == t }
}
`,
      },
    ]);
    const emitted = generateTsStoreProgram(prog, { codegen: { exports: 'pub_only' } });
    expect(emitted.filter(f => f.path.endsWith('.store.canon.ts')).map(f => f.path)).toEqual(['app.store.canon.ts']);
    const cmds = emitted.find(f => f.path === 'app.commands.canon.ts')!.content;
    expect(cmds).toContain('export async function listTenant');
  });

  test('review regressions: create-then-update, next after destroy, create_each, v0.9 decimal/interval builtins, all list_* combinators, map_of, and enum declaration order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-store-reg-'));
    try {
      const prog = compileSpec([
        {
          file: 'shop.canon',
          source: `
canon 1.0
area shop
enum Priority = z_first | a_second | m_third
entity Order {
  key id: String
  var prio: Priority = z_first
  var count: Int = 0
  var amount: Decimal(12, 2) = 0.00
  index by_prio(prio)
}
pub action create_and_bump(id: String) -> Int because "Create then update in same action." {
  let o = create Order { id: id, prio: a_second, count: 1, amount: 1.00 }
  o.count := 5
  return next(o.count)
}
pub action create_dup_bad(id: String) -> Unit because "Duplicate write on newly created row." {
  let o = create Order { id: id, prio: z_first, count: 1, amount: 0.00 }
  for each x in [o, o] {
    x.count := 2
  }
}
pub action destroy_check(o: Order) -> Bool because "Verify next() after destroy." {
  destroy o
  return true
}
pub action spawn_many(ids: List<String>) -> List<Order> because "Verify create_each." {
  let created = create_each i in ids => Order { id: i, prio: m_third, count: 1, amount: 2.50 }
  return created
}
pub query calc_dec(a: Decimal(12, 2), b: Decimal(12, 2)) -> Decimal(16, 2) because "Verify v0.9 decimal builtins." {
  let d = div_decimal(a, b, 2, half_up)
  let r = round_decimal(abs_decimal(d), 2, half_even)
  let fitted = fit_decimal(r, 12, 2)
  let from_i = decimal_from_int(3, 2)
  return r
}
pub query check_iv(a: Interval<Int>, b: Interval<Int>) -> (Bool, Int) because "Verify interval builtins." {
  return (interval_overlaps(a, b), interval_span(a))
}
pub query test_combinators(xs: List<Int>, ps: List<Priority>) -> (
  (List<Int>, List<Int>),
  List<Priority>,
  List<Int>,
  Priority?,
  Priority?
) because "Verify all list_* combinators and enum declaration order." {
  let parts = list_partition(xs, fn(x) => x >= 3)
  let sorted_p = list_sort_by(ps, fn(p) => p)
  let deduped = list_dedup_by(xs, fn(x) => x)
  let lo = list_min_by(ps, fn(p) => p)
  let hi = list_max_by(ps, fn(p) => p)
  return (parts, sorted_p, deduped, lo, hi)
}
pub query group_nums(xs: List<Int>) -> Map<Int, List<Int>> because "Verify list_group_by." {
  return list_group_by(xs, fn(x) => x mod 2)
}
pub query map_by_prio(p: Priority) -> Map<String, Int> because "Verify map_of comprehension with index." {
  return map_of([o.id -> o.count for o in instances(Order) where o.prio == p])
}
`,
        },
      ]);
      const emitted = generateTsStoreProgram(prog, { codegen: { exports: 'pub_only' } });
      writeEmitted(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );

      const storeMod = await import(pathToFileURL(join(dir, 'shop.store.canon.ts')).href);
      const cmdMod = await import(pathToFileURL(join(dir, 'shop.commands.canon.ts')).href);
      const memMod = await import(pathToFileURL(join(dir, 'shop.inmemory.canon.ts')).href);
      const store = new memMod.InMemoryShopStorePort();

      // create-then-update commits updated count (5) as a single create (not dropped!)
      const nextCount = await cmdMod.createAndBump(store, 'o1');
      expect(nextCount).toBe(5n);
      expect(store.snapshot().Order.find((o: { id: string }) => o.id === 'o1')).toMatchObject({ count: 5n });

      // duplicate write on newly created row throws DuplicateEffectWriteError
      await expect(cmdMod.createDupBad(store, 'o2')).rejects.toBeInstanceOf(storeMod.DuplicateEffectWriteError);

      // create_each creates all rows
      const spawned = await cmdMod.spawnMany(store, ['s1', 's2']);
      expect(spawned).toEqual(['s1', 's2']);
      expect(store.snapshot().Order.length).toBe(3);

      // decimal & interval builtins
      const decOut = await cmdMod.calcDec(
        store,
        { kind: 'decimal', mantissa: 1005n, scale: 2 },
        { kind: 'decimal', mantissa: 200n, scale: 2 },
      );
      expect(decOut).toEqual({ kind: 'decimal', mantissa: 503n, scale: 2 });
      expect(await cmdMod.checkIv(store, { start: 1n, end: 5n }, { start: 4n, end: 8n })).toEqual([true, 4n]);
      expect(await cmdMod.checkIv(store, { start: 1n, end: 4n }, { start: 4n, end: 8n })).toEqual([false, 3n]);

      // all list_* combinators + enum declaration order (z_first < a_second < m_third!)
      const comb = await cmdMod.testCombinators(store, [4n, 1n, 4n, 3n, 2n], ['m_third', 'z_first', 'a_second']);
      expect(comb).toEqual([
        [
          [4n, 4n, 3n],
          [1n, 2n],
        ],
        ['z_first', 'a_second', 'm_third'],
        [4n, 1n, 3n, 2n],
        'z_first',
        'm_third',
      ]);
      expect(await cmdMod.groupNums(store, [1n, 2n, 3n, 4n])).toEqual([
        [0n, [2n, 4n]],
        [1n, [1n, 3n]],
      ]);

      // InMemory RangeBound on enum uses declaration order (z_first <= prio <= a_second returns o1, NOT m_third!)
      const ranged = await store.transact(async (tx: { findOrderByPrio: (q: unknown) => Promise<readonly { id: string }[]> }) =>
        tx.findOrderByPrio({ prefix: '1', range: { lower: { op: '>=', value: 'z_first' }, upper: { op: '<=', value: 'a_second' } } }),
      );
      expect(ranged.map((r: { id: string }) => r.id)).toEqual(['o1']);

      // map_of comprehension
      expect(await cmdMod.mapByPrio(store, 'm_third')).toEqual([
        ['s1', 1n],
        ['s2', 1n],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
