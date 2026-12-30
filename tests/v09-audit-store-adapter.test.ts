import { describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkProgram } from '../src/core/checker.ts';
import type { EmittedFile } from '../src/core/emitter.ts';
import { getOrLowerArea, lowerProgram } from '../src/core/ir/lower.ts';
import { planTransaction } from '../src/core/ir/plan-transaction.ts';
import { parse } from '../src/core/parser.ts';
import { generateTsStoreProgram } from '../src/targets/ts/index.ts';
import { emitGeneralAdapterFile } from '../src/targets/ts/codegen/adapter-factory.ts';
import { compileStoreBuiltin } from '../src/targets/ts/codegen/store-combinators-emit.ts';
import { emitStoreCommandsFile } from '../src/targets/ts/codegen/store-commands.ts';
import { collectStoreAreaPlan } from '../src/targets/ts/codegen/store-types.ts';
import { stripGhostIr } from '../src/core/ir/strip-ghost.ts';
import { generatePythonStoreFiles } from '../src/targets/python/index.ts';
import { buildPythonAdapterFiles } from '../src/targets/python/codegen/adapter-factory.ts';
import { emitStoreCommandsPy } from '../src/targets/python/codegen/store-commands.ts';
import { collectStoreAreaMeta } from '../src/targets/python/codegen/store-types.ts';
import { resolvePythonExecutable } from '../src/targets/python/py-exec.ts';

const PYTHON = resolvePythonExecutable(process.cwd());

function compileSpec(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => ({ file: f.file, parsed: parse(f.source, f.file, { checkFileName: false }) }));
  const parseDiags = inputs.flatMap(i => i.parsed.diagnostics);
  const valid = inputs.filter(i => i.parsed.ast !== null).map(i => ({ file: i.file, ast: i.parsed.ast! }));
  const checked = checkProgram(valid, { skipRuntimeChecks: true });
  const errs = [...parseDiags, ...checked.diagnostics].filter(d => d.severity === 'error');
  expect(errs, errs.map(e => `${e.code}: ${e.message}`).join('\n')).toHaveLength(0);
  return checked.program;
}

function writeFiles(dir: string, files: readonly EmittedFile[]): void {
  for (const f of files) {
    const abs = join(dir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function runStrictTsc(dir: string, include: readonly string[]): void {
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

function runPython(files: readonly { readonly path: string; readonly content: string }[], script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-audit-py-'));
  try {
    for (const f of files) {
      const abs = join(dir, f.path);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, f.content, 'utf8');
    }
    const comp = spawnSync(PYTHON, ['-m', 'py_compile', ...files.map(f => join(dir, f.path))], { encoding: 'utf8' });
    expect(comp.status, `py_compile failed:\n${comp.stderr}\n${comp.stdout}`).toBe(0);
    const driver = join(dir, '_driver.py');
    writeFileSync(driver, script, 'utf8');
    const run = spawnSync(PYTHON, [driver], { cwd: dir, encoding: 'utf8', env: { ...process.env, PYTHONPATH: dir } });
    expect(run.status, `python failed:\n${run.stderr}\n${run.stdout}`).toBe(0);
    return run.stdout.trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const AUDIT_STORE_SPEC = `
canon 1.0
area audit_store
entity Item bound 8 {
  key id: String
  code: String
  tag: String
  var score: Int = 0
  unique by_code(code)
}
state {
  var total: Int = 0
}
rule helper_double(x: Int) -> Int because "Private helper rule." = x * 2
query priv_item_score(it: Item) -> Int because "Private helper query." {
  return helper_double(it.score)
}
pub query pub_item_score(it: Item) -> Int because "Public query calling private query." {
  return priv_item_score(it)
}
pub query count_items() -> Int because "Counts persisted Item rows." {
  return size(scan_all(Item))
}
pub action spawn_many(ids: List<String>) -> List<Item>
  because "Creates one Item per id; must reject duplicate staged keys and roll back."
{
  let created = create_each id in ids => Item { id: id, code: concat_str("c_", id), tag: "t", score: 1 }
  return created
}
pub action spawn_pair_same_code(id1: String, id2: String, code: String) -> Unit
  because "Creates two items sharing a unique code."
{
  let a = create Item { id: id1, code: code, tag: "a", score: 1 }
  let b = create Item { id: id2, code: code, tag: "b", score: 2 }
}
pub action create_and_destroy(id: String, code: String) -> Unit
  because "Creates and destroys same key inside one action."
{
  let a = create Item { id: id, code: code, tag: "first", score: 1 }
  destroy a
}
pub action seed_one(id: String, code: String, tag: String, score: Int) -> Item
  because "Seeds a single Item."
{
  let it = create Item { id: id, code: code, tag: tag, score: score }
  return it
}
pub action create_dup_after_read(id: String, code: String) -> Item
  because "Reads pre-state then attempts duplicate create."
{
  let existing = scan_all(Item)
  let it = create Item { id: id, code: code, tag: "dup", score: 9 }
  return it
}
pub query lookup_or_zero(xs: Map<String, Int>, k: String) -> Int
  because "Exercises unwrap_or(get(xs, k), 0)."
{
  return unwrap_or(get(xs, k), 0)
}
pub query std_builtins_check(s: String, m: Map<String, Int>, a: Set<String>, b: Set<String>, xs: List<Int>) -> Bool
  because "Exercises standard builtins in StorePort codegen."
{
  let m2 = put(remove(m, "z"), "k", 7)
  let ks = keys(m2)
  let vs = values(m2)
  let es = entries(m2)
  let empty: Map<String, Int> = map_empty()
  return contains(lower_ascii(trim(s)), "hi")
    and starts_with(upper_ascii(trim(s)), "HI")
    and ends_with(trim(s), "!")
    and len(slice(xs, 0, 2)) >= 0
    and unwrap_or(nth(xs, 0), 0) >= 0
    and (disjoint(a, b) == (not subset_of(a, b)) or size(a) >= 0)
}
pub query item_tag_in(it: Item, allowed: Set<String>) -> Bool
  because "Entity field read inside in operator."
{
  return it.tag in allowed and not (it.tag not in allowed)
}
rule inter_helper(a: Set<String>, b: Set<String>) -> Set<String> because "Helper for inter." = a inter b
pub query set_ops_with_reads(it: Item, other: Item, allowed: Set<String>) -> Set<String>
  because "Entity field reads inside set inter/diff."
{
  let s1 = { it.tag, other.tag }
  let s2 = inter_helper(s1, allowed)
  return s2 diff { "blocked" }
}
pub query find_opt(xs: List<Option<Int>>) -> Option<Option<Int>>
  because "Distinguishes empty list from list containing none."
{
  return list_find(xs, fn(x) => true)
}
pub query min_opt(xs: List<Option<Int>>) -> Option<Option<Int>>
  because "Distinguishes empty list from list containing none in list_min_by."
{
  return list_min_by(xs, fn(x) => unwrap_or(x, 0))
}
pub query max_opt(xs: List<Option<Int>>) -> Option<Option<Int>>
  because "Distinguishes empty list from list containing none in list_max_by."
{
  return list_max_by(xs, fn(x) => unwrap_or(x, 0))
}
pub query sort_div_check(xs: List<Int>, d: Int) -> List<Int>
  because "Schwartzian transform evaluates div key even for singleton lists."
{
  return list_sort_by(xs, fn(x) => x div d)
}
`;

const ADAPTER_ATOM_SPEC = `
canon 1.0
area atom_box
atom User
state {
  var last_user: User? = none
}
pub action touch(u: User) -> User because "Records last touched user." {
  state.last_user := some(u)
  return u
}
`;

function buildIrWithBogusBuiltin(program: ReturnType<typeof compileSpec>) {
  const area = program.areas.get('audit_store')!;
  const ir = stripGhostIr(lowerProgram(program)).areas.get('audit_store')!;
  return { area, ir };
}

describe('v09 audit: StorePort & Adapter Factories (#2, #9, #10, #11, #12, #15/#22 parity)', () => {
  test('TS store: #2 duplicate creates & unique index, #9 builtins, #10 no await-in-sync-cb, #11 pub_only closure, #15/#22 combinators', async () => {
    const program = compileSpec([{ file: 'audit_store.canon', source: AUDIT_STORE_SPEC }]);
    const emitted = generateTsStoreProgram(program, { codegen: { exports: 'pub_only' } });
    const cmdFile = emitted.find(f => f.path.endsWith('.commands.canon.ts'))!;
    expect(cmdFile).toBeDefined();

    // #10: zero `await` inside sync `.some(` / `.every(` / `.filter(` callbacks
    expect(cmdFile.content).not.toMatch(/\.some\([^)]*\bawait\b/);
    expect(cmdFile.content).not.toMatch(/\.every\([^)]*\bawait\b/);
    expect(cmdFile.content).not.toMatch(/\.filter\([^)]*\bawait\b/);
    // #11: private helper query emitted as unexported `_query_privItemScore`, not `export async function privItemScore`
    expect(cmdFile.content).toContain('async function _query_privItemScore(');
    expect(cmdFile.content).not.toContain('export async function privItemScore(');
    expect(cmdFile.content).not.toContain('export async function helperDouble(');
    expect(cmdFile.content).toContain('async function helperDouble(');

    const dir = mkdtempSync(join(tmpdir(), 'canon-audit-ts-store-'));
    try {
      writeFiles(dir, emitted);
      runStrictTsc(
        dir,
        emitted.map(f => f.path),
      );

      const cmds = await import(pathToFileURL(join(dir, cmdFile.path)).href);
      const memFile = emitted.find(f => f.path.endsWith('.inmemory.canon.ts'))!;
      const memMod = await import(pathToFileURL(join(dir, memFile.path)).href);
      const rtFile = emitted.find(f => f.path.endsWith('_store_runtime.canon.ts'))!;
      const rtMod = await import(pathToFileURL(join(dir, rtFile.path)).href);

      const store = new memMod.InMemoryAuditStoreStorePort();

      // #2: spawnMany(store, ['x', 'x']) throws SpecUniqueConstraintError & persists 0 rows
      await expect(cmds.spawnMany(store, ['x', 'x'])).rejects.toBeInstanceOf(rtMod.SpecUniqueConstraintError);
      expect(await cmds.countItems(store)).toBe(0n);

      // #2: unique index collision across staged creates throws SpecUniqueConstraintError & persists 0 rows
      await expect(cmds.spawnPairSameCode(store, 'a1', 'a2', 'SAME')).rejects.toBeInstanceOf(rtMod.SpecUniqueConstraintError);
      expect(await cmds.countItems(store)).toBe(0n);

      // #2: create -> destroy in same action persists 0 rows, then seed_one with same key succeeds
      await cmds.createAndDestroy(store, 'r1', 'RC1');
      expect(await cmds.countItems(store)).toBe(0n);
      await cmds.seedOne(store, 'r1', 'RC1', 'second', 2n);

      // #2: pre-state existing key caught after reading cache
      await cmds.seedOne(store, 's1', 'SC1', 'ok', 21n);
      await expect(cmds.createDupAfterRead(store, 's1', 'SC_DUP')).rejects.toBeInstanceOf(rtMod.SpecUniqueConstraintError);

      // #11: public query calling private query calling private rule
      expect(await cmds.pubItemScore(store, 's1')).toBe(42n);

      // #9: unwrap_or(get(xs, k), 0)
      expect(await cmds.lookupOrZero(store, [['a', 9n]], 'a')).toBe(9n);
      expect(await cmds.lookupOrZero(store, [['a', 9n]], 'missing')).toBe(0n);
      expect(await cmds.stdBuiltinsCheck(store, '  hi! ', [['z', 1n]], ['x'], ['y'], [1n, 2n, 3n])).toBe(true);

      // #10: entity field read inside `in` / `not in` / `inter` / `diff`
      expect(await cmds.itemTagIn(store, 's1', ['ok', 'other'])).toBe(true);
      expect(await cmds.itemTagIn(store, 's1', ['nope'])).toBe(false);
      await cmds.seedOne(store, 's2', 'SC2', 'blocked', 1n);
      expect(await cmds.setOpsWithReads(store, 's1', 's2', ['ok', 'blocked'])).toEqual(['ok']);

      // #15: nested Option<Option<Int>> in list_find, list_min_by, list_max_by
      expect(await cmds.findOpt(store, [])).toEqual({ tag: 'none' });
      expect(await cmds.findOpt(store, [null])).toEqual({ tag: 'some', value: null });
      expect(await cmds.minOpt(store, [])).toEqual({ tag: 'none' });
      expect(await cmds.minOpt(store, [null])).toEqual({ tag: 'some', value: null });
      expect(await cmds.maxOpt(store, [])).toEqual({ tag: 'none' });
      expect(await cmds.maxOpt(store, [null])).toEqual({ tag: 'some', value: null });

      // #22: Schwartzian transform evaluates key on singleton list (div-by-zero throws)
      await expect(cmds.sortDivCheck(store, [5n], 0n)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python store: #2 duplicate creates & unique index, #9 builtins, #11 pub_only closure', () => {
    const program = compileSpec([{ file: 'audit_store.canon', source: AUDIT_STORE_SPEC }]);
    const emitted = generatePythonStoreFiles(program, { exports: 'pub_only' });
    const cmdFile = emitted.find(f => f.path.endsWith('_commands_canon.py'))!;
    expect(cmdFile).toBeDefined();
    expect(cmdFile.content).toContain('async def _query_priv_item_score(');
    expect(cmdFile.content).not.toContain('async def priv_item_score(');
    expect(cmdFile.content).toContain('__all__ = [');
    expect(cmdFile.content).not.toContain('"priv_item_score"');

    const out = runPython(
      emitted,
      `
import asyncio
import json
from audit_store_commands_canon import (
    spawn_many, spawn_pair_same_code, create_and_destroy, seed_one, create_dup_after_read,
    pub_item_score, lookup_or_zero, std_builtins_check, item_tag_in, set_ops_with_reads,
)
from audit_store_inmemory_canon import InMemoryAuditStoreStorePort
from audit_store_store_canon import SpecUniqueConstraintError

async def main():
    store = InMemoryAuditStoreStorePort()
    threw_dup = False
    try:
        await spawn_many(store, ("x", "x"))
    except SpecUniqueConstraintError:
        threw_dup = True
    assert threw_dup, "Expected SpecUniqueConstraintError for duplicate staged create"
    async def count_items(tx):
        return len(await tx.list_all_item())
    assert await store.transact(count_items) == 0, "Expected 0 persisted rows after rollback"

    threw_uniq = False
    try:
        await spawn_pair_same_code(store, "a1", "a2", "SAME")
    except SpecUniqueConstraintError:
        threw_uniq = True
    assert threw_uniq, "Expected SpecUniqueConstraintError for unique tuple collision"
    assert await store.transact(count_items) == 0

    await create_and_destroy(store, "r1", "RC1")
    assert await store.transact(count_items) == 0
    await seed_one(store, "r1", "RC1", "second", 2)
    await seed_one(store, "s1", "SC1", "ok", 21)
    threw_pre = False
    try:
        await create_dup_after_read(store, "s1", "SC_DUP")
    except SpecUniqueConstraintError:
        threw_pre = True
    assert threw_pre, "Expected SpecUniqueConstraintError for cached pre-state duplicate"

    assert await pub_item_score(store, "s1") == 42
    assert await lookup_or_zero(store, (("a", 9),), "a") == 9
    assert await lookup_or_zero(store, (("a", 9),), "missing") == 0
    assert await std_builtins_check(store, "  hi! ", (("z", 1),), ("x",), ("y",), (1, 2, 3)) is True
    assert await item_tag_in(store, "s1", ("ok", "other")) is True
    await seed_one(store, "s2", "SC2", "blocked", 1)
    assert await set_ops_with_reads(store, "s1", "s2", ("ok", "blocked")) == ("ok",)
    print(json.dumps({"ok": True}))

asyncio.run(main())
`,
    );
    expect(JSON.parse(out)).toEqual({ ok: true });
  });

  test('#9 codegen throws explicit Error on unsupported builtin (never silent undefined/None)', () => {
    const program = compileSpec([{ file: 'audit_store.canon', source: AUDIT_STORE_SPEC }]);
    const { area, ir } = buildIrWithBogusBuiltin(program);
    const plan = collectStoreAreaPlan(area, ir, ir, program);
    expect(() =>
      compileStoreBuiltin(
        '__unsupported_builtin__',
        [],
        { kind: 'int' },
        {
          plan,
          txPlan: planTransaction(area, program),
          vars: new Map(),
          varTypes: new Map(),
          inNext: false,
          usesBigInt: true,
          tmp: { value: 0 },
        },
        () => '0n',
        n => `${n}n`,
      ),
    ).toThrow('Unsupported builtin "__unsupported_builtin__" in StorePort codegen');

    const badIr = {
      ...ir,
      queries: ir.queries.map(q =>
        q.name === 'lookup_or_zero'
          ? {
              ...q,
              returnExpr: {
                kind: 'builtin' as const,
                name: '__unsupported_builtin__',
                args: [],
                type: { kind: 'int' as const },
                span: q.span,
              },
            }
          : q,
      ),
    };
    const tsPlan = collectStoreAreaPlan(area, badIr, badIr, program);
    expect(() => emitStoreCommandsFile(tsPlan, './s', './r', false, program)).toThrow(
      'Unsupported builtin "__unsupported_builtin__" in StorePort codegen',
    );
    const pyMeta = collectStoreAreaMeta(area, badIr, badIr, program);
    expect(() => emitStoreCommandsPy(pyMeta, program, false)).toThrow('Unsupported builtin "__unsupported_builtin__" in StorePort codegen');
  });

  test('#12 adapter factories skip atoms already bound to custom DB IDs (TS & Python, zero E509)', async () => {
    const program = compileSpec([{ file: 'atom_box.canon', source: ADAPTER_ATOM_SPEC }]);
    const area = program.areas.get('atom_box')!;
    const ir = getOrLowerArea(area, program);
    const tsCode = emitGeneralAdapterFile(area, ir, program, undefined, undefined);
    const dir = mkdtempSync(join(tmpdir(), 'canon-audit-ts-adapter-'));
    try {
      const fPath = join(dir, 'atom_box.adapter.canon.ts');
      writeFileSync(fPath, tsCode, 'utf8');
      runStrictTsc(dir, ['atom_box.adapter.canon.ts']);
      const mod = await import(pathToFileURL(fPath).href);
      const s2r = new Map<string, string>();
      const r2s = new Map<string, string>();
      const handles = {
        bind(h: string, rid: string) {
          if (s2r.has(h) && s2r.get(h) !== rid) throw new Error(`E509 double bind ${h}`);
          s2r.set(h, rid);
          r2s.set(`${h.split('#')[0]}\0${rid}`, h);
        },
        toReal(h: string) {
          const found = s2r.get(h);
          if (found === undefined) throw new Error(`E509 unmapped ${h}`);
          return found;
        },
        toSpec(kind: string, rid: string) {
          return r2s.get(`${kind}\0${rid}`);
        },
      };
      const adapter = mod.createAtomBoxSpecAdapter({
        init(_seed: number | undefined, atoms: { User: string[] }, h: typeof handles) {
          h.bind(atoms.User[0]!, 'db_uuid_42');
          return { last: null as string | null };
        },
        hydrate() {},
        actions: {
          touch(d: { last: string | null }, args: { u: string }, h: typeof handles) {
            d.last = h.toReal(args.u);
            return args.u;
          },
        },
        project(d: { last: string | null }, h: typeof handles) {
          return { entities: {}, state: { last_user: d.last === null ? null : (h.toSpec('User', d.last) ?? null) } };
        },
      });
      const drv = await adapter.init({ User: ['User#1', 'User#2'] }, handles);
      expect(handles.toReal('User#1')).toBe('db_uuid_42');
      expect(handles.toReal('User#2')).toBe('User#2');
      const drv2 = await adapter.hydrate({ atoms: { User: ['User#1', 'User#2'] }, entities: {}, state: { last_user: 'User#1' } }, handles);
      expect(drv2).toBeDefined();
      expect(drv).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const pyFiles = buildPythonAdapterFiles(program, {});
    const pyOut = runPython(
      pyFiles,
      `
import json
from atom_box_adapter_canon import AtomBoxAdapterHooks, create_atom_box_spec_adapter

class StrictHandles:
    def __init__(self):
        self.s2r = {}
        self.r2s = {}
    def bind(self, h, rid):
        if h in self.s2r and self.s2r[h] != rid:
            raise RuntimeError(f"E509 double bind {h}: {self.s2r[h]} vs {rid}")
        self.s2r[h] = rid
        self.r2s[(h.split("#", 1)[0], rid)] = h
    def to_real(self, h):
        if h not in self.s2r:
            raise RuntimeError(f"E509 unmapped {h}")
        return self.s2r[h]
    def to_spec(self, kind, rid):
        return self.r2s.get((kind, rid))

def init_fn(world_seed=None, atoms=None, handles=None):
    handles.bind(atoms["User"][0], "db_uuid_42")
    return {"last": None}

def hydrate_fn(driver, state, handles):
    pass

ad = create_atom_box_spec_adapter(AtomBoxAdapterHooks(
    name="t",
    init=init_fn,
    hydrate=hydrate_fn,
    actions={"touch": lambda d, a, h: a["u"]},
    project=lambda d, h: {"entities": {}, "state": {"last_user": None}},
))
hs = StrictHandles()
ad.init({"User": ["User#1", "User#2"]}, hs)
assert hs.to_real("User#1") == "db_uuid_42"
assert hs.to_real("User#2") == "User#2"
ad.hydrate({"atoms": {"User": ["User#1", "User#2"]}, "entities": {}, "state": {"last_user": "User#1"}}, hs)
print(json.dumps({"ok": True}))
`,
    );
    expect(JSON.parse(pyOut)).toEqual({ ok: true });
  });
});
