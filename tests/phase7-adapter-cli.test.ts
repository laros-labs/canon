import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { formatCliDiagnosticsHuman, shouldColorCliStderr } from '../src/cli/args.ts';
import { createNodeLockdirHost } from '../src/cli/lockdir-node.ts';
import {
  acquireLockdirSlot,
  checkProgram,
  HandleTable,
  makeDiagnostic,
  makeSpan,
  parse,
  parseCanonicalTraceJson,
  replayCanonicalTrace,
  type EntityHandle,
} from '../src/core/index.ts';
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';
import { runAdapterModelTests } from '../src/targets/ts/test-runner.ts';

const ROOT = resolve(import.meta.dir, '..');

function makeTempProject(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-p7a-${prefix}-`));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}

function runCli(args: readonly string[], cwd = ROOT, env?: Record<string, string>) {
  return spawnSync(process.execPath, [join(ROOT, 'src/cli/bin.ts'), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...(env ?? {}) },
  });
}

describe('Phase 7 (7A): CLI parseArgs, styleText & OS Lockdir Semaphore', () => {
  test('CLI parseArgs handles canon test usage errors (exit 2) and styleText respects NO_COLOR/non-TTY', () => {
    expect(runCli(['test', '--help']).status).toBe(0);
    expect(runCli(['test', '--unknown-flag']).status).toBe(2);
    expect(runCli(['test', '--runs', '0', 'examples/payments.canon']).status).toBe(2);
    expect(runCli(['test', '--config', '--json']).status).toBe(2);
    expect(runCli(['check', '--config', '--json']).status).toBe(2);
    expect(runCli(['test', '--adapter', 'nonexistent_adapter', 'examples/payments.canon']).status).toBe(2);
    expect(runCli(['test', '--replay-witnesses', 'does-not-exist-dir', 'examples/payments.canon']).status).toBe(2);

    const prevNoColor = process.env.NO_COLOR;
    try {
      process.env.NO_COLOR = '1';
      expect(shouldColorCliStderr()).toBe(false);
      const diag = makeDiagnostic(
        'E506',
        'specs/a.canon',
        makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 5, offset: 4 }),
        'oracle mismatch',
      );
      const rendered = formatCliDiagnosticsHuman([diag]);
      expect(rendered).not.toContain('\x1b[');
    } finally {
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
    }
  });

  test('acquireLockdirSlot honors max_parallel_slots and reclaims stale dead-PID lockdirs', async () => {
    const dir = makeTempProject('lockdir');
    try {
      const host = createNodeLockdirHost();
      const l1 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
      const l2 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
      expect(l1.slotIndex).not.toBe(l2.slotIndex);

      await expect(
        acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 40 }),
      ).rejects.toThrow(/Timed out/);

      l1.release();
      const l3 = await acquireLockdirSlot(dir, 2, host, { pollIntervalMs: 5, timeoutMs: 500 });
      expect(l3.slotIndex).toBe(l1.slotIndex);
      l2.release();
      l3.release();

      // Reclaim stale lockdir left by a dead PID
      const staleSlot = join(dir, 'slot-0.lock');
      mkdirSync(staleSlot, { recursive: true });
      writeFileSync(join(staleSlot, 'pid'), '99999999\n', 'utf8');
      const reclaimed = await acquireLockdirSlot(dir, 1, host, { pollIntervalMs: 5, timeoutMs: 500 });
      expect(reclaimed.slotIndex).toBe(0);
      reclaimed.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 7 (7B & 7F): SpecAdapter Handles, Stateful Runner, Queries, W406 & Witness Replay', () => {
  test('optimistic StepHandles created/chose, query probes, E506 shrinking, E509, E510, supportsEnvActions & W406', async () => {
    const dir = makeTempProject('runner');
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });

      const specSrc = `canon 0.8

area alloc
  binds adapter good = "../src/adapters.ts"::goodAdapter
  binds adapter bad_order = "../src/adapters.ts"::badOrderAdapter
  binds adapter bad_choose = "../src/adapters.ts"::badChooseAdapter
  binds adapter bad_refuse_create = "../src/adapters.ts"::badRefuseCreateAdapter
  binds adapter bad_query = "../src/adapters.ts"::badQueryAdapter
  binds adapter ignore_env = "../src/adapters.ts"::ignoreEnvAdapter
  binds adapter check_env = "../src/adapters.ts"::checkEnvAdapter

enum Err = empty_items | negative_tag

atom Key bound 2

entity Item bound 4 {
  static key: Key
  static pick: Int
  var tag: Int
}

state {
  total: Int = 0
}

query item_tag(i: Item) -> Int
  because "Reads current item tag."
{
  return i.tag
}

action spawn_chosen(k: Key, cands: List<Int>) -> List<Item> ! Err
  because "Chooses a positive candidate then allocates one Item per cand."
{
  refuse when len(cands) == 0 => empty_items
  let picked = choose x in cands where x > 0
  refuse when picked < 2 => negative_tag
  let created_items = create_each c in [1, 2] => Item {
    key: k,
    pick: picked,
    tag: c,
  }
  state.total := state.total + len(created_items)
  return created_items
}

env action tick()
  because "Environment step advancing total counter."
{
  state.total := state.total + 100
}

law positive_total [reachable]
  because "State total stays non-negative."
{
  state.total >= 0
}

law impossible_trigger [reachable]
  because "Triggers W406 when never executed in tests."
{
  for any step -> res:
    state.total == -999999 implies is_ok(res)
}
`;
      writeFileSync(join(dir, 'specs/alloc.canon'), specSrc, 'utf8');

      const adapterSrc = `
import type { EntityHandle, InitHandles, QueryHandles, SpecAdapter, StepHandles } from ${JSON.stringify(join(ROOT, 'src/core/adapter.ts'))};
import { ok, err, type CanonResult } from ${JSON.stringify(join(ROOT, '.canon-gen/alloc.oracle.gen.ts').replace('.canon-gen', 'gen'))};
`;
      void adapterSrc;

      writeFileSync(join(dir, 'canon.toml'), `
[project]
specs_dir = "specs"
gen_dir = "gen"

[verification]
fc_runs = 15
fc_max_steps = 8
max_parallel_slots = 2
`, 'utf8');

      const parsed = parse(specSrc, 'specs/alloc.canon');
      expect(parsed.diagnostics).toEqual([]);
      const checked = checkProgram([{ file: 'specs/alloc.canon', ast: parsed.ast! }]);
      expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);

      const genDir = join(dir, 'gen');
      const { oraclePath, oracle } = await writeAndLoadAreaOracle(checked.program.areaOrder[0]!, checked.program, genDir);

      writeFileSync(join(dir, 'src/adapters.ts'), `
import { ok, err } from ${JSON.stringify(oraclePath)};

interface Driver {
  items: Map<string, { key: string; pick: bigint; tag: bigint }>;
  total: bigint;
  nextId: number;
}

function makeAdapter(name: string, opts?: {
  supportsEnv?: boolean;
  omitProject?: boolean;
  reverseCreates?: boolean;
  badChoose?: boolean;
  createOnRefuse?: boolean;
  badQuery?: boolean;
  wrongEnvStep?: boolean;
}) {
  const base = {
    name,
    ...(opts?.supportsEnv !== undefined ? { supportsEnvActions: opts.supportsEnv } : {}),
    async init(_atoms: unknown, _handles: unknown): Promise<Driver> {
      return { items: new Map(), total: 0n, nextId: 1 };
    },
    async step(driver: Driver, call: { action: string; args: Record<string, unknown> }, handles: {
      toReal(h: string): string;
      toSpec(k: string, r: string): string | undefined;
      created(k: string, r: string): string;
      chose(v: string, val: unknown): void;
    }) {
      if (call.action === 'tick') {
        driver.total += opts?.wrongEnvStep ? 999n : 100n;
        return { action: 'tick', result: undefined };
      }
      const cands = call.args.cands as readonly bigint[];
      if (cands.length === 0) {
        if (opts?.createOnRefuse) handles.created('Item', 'ghost-id');
        return { action: 'spawn_chosen', result: err('empty_items') };
      }
      const positives = cands.filter((x) => x > 0n);
      const picked = opts?.badChoose ? -5n : positives[positives.length - 1]!;
      handles.chose('x', picked);
      if (picked < 2n) {
        if (opts?.createOnRefuse) handles.created('Item', 'ghost-id');
        return { action: 'spawn_chosen', result: err('negative_tag') };
      }
      const specs: string[] = [];
      for (const tag of [1n, 2n]) {
        const realId = 'item-' + (driver.nextId++);
        const specH = handles.created('Item', realId);
        driver.items.set(realId, { key: handles.toReal(call.args.k as string), pick: picked, tag });
        specs.push(specH);
      }
      if (opts?.reverseCreates) {
        handles.created('Item', 'extra-' + (driver.nextId++));
      }
      driver.total += 2n;
      return { action: 'spawn_chosen', result: ok(specs) };
    },
    async query(driver: Driver, call: { query: string; args: Record<string, unknown> }, handles: { toReal(h: string): string }) {
      const realId = handles.toReal(call.args.i as string);
      const row = driver.items.get(realId)!;
      return { query: 'item_tag', result: opts?.badQuery ? row.tag + 1n : row.tag };
    },
    async hydrate(state: { entities: { Item: Map<string, { key: string; pick: bigint; tag: bigint }> }; state: { total: bigint } }, handles: { bind(h: string, r: string): void; toReal(h: string): string }) {
      const d: Driver = { items: new Map(), total: state.state.total, nextId: state.entities.Item.size + 1 };
      for (const [h, row] of state.entities.Item) {
        const realId = 'hyd-' + h.replace('#', '-');
        handles.bind(h, realId);
        d.items.set(realId, { key: handles.toReal(row.key), pick: row.pick, tag: row.tag });
      }
      return d;
    },
    async teardown() {},
    ...(opts?.omitProject ? {} : {
      async project(driver: Driver, handles: { toSpec(k: string, r: string): string | undefined }) {
        const Item = new Map<string, { key: string; pick: bigint; tag: bigint }>();
        for (const [realId, row] of driver.items) {
          const h = handles.toSpec('Item', realId);
          if (h !== undefined) Item.set(h, { key: handles.toSpec('Key', row.key) ?? row.key, pick: row.pick, tag: row.tag });
        }
        return { entities: { Item }, state: { total: driver.total } };
      },
    }),
  };
  return base;
}

export const goodAdapter = makeAdapter('good');
export const badOrderAdapter = makeAdapter('bad_order', { reverseCreates: true });
export const badChooseAdapter = makeAdapter('bad_choose', { badChoose: true });
export const badRefuseCreateAdapter = makeAdapter('bad_refuse_create', { createOnRefuse: true });
export const noProjectAdapter = makeAdapter('no_project', { omitProject: true });
export const badQueryAdapter = makeAdapter('bad_query', { badQuery: true });
export const ignoreEnvAdapter = makeAdapter('ignore_env', { supportsEnv: false, wrongEnvStep: true });
export const checkEnvAdapter = makeAdapter('check_env', { supportsEnv: true, wrongEnvStep: true });
`, 'utf8');

      const area = checked.program.areaOrder[0]!;
      const loaded = await loadAreaBoundAdapters(area, dir, 'tsconfig.json');
      expect(loaded.diagnostics).toEqual([]);

      const runOne = async (specName: string) => {
        const found = loaded.adapters.find((a) => a.specName === specName)!;
        return runAdapterModelTests(
          {
            area,
            program: checked.program,
            config: (await import('../src/core/config.ts')).DEFAULT_CANON_CONFIG,
            workspaceRoot: dir,
            oracle,
            oraclePath,
            cliRuns: 8,
            boundAdapters: [found],
          },
          found,
        );
      };

      const goodRes = await runOne('good');
      expect(goodRes.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(goodRes.diagnostics.some((d) => d.code === 'W406' && d.message.includes('impossible_trigger'))).toBe(true);

      expect((await runOne('bad_order')).diagnostics.map((d) => d.code)).toContain('E509');
      expect((await runOne('bad_refuse_create')).diagnostics.map((d) => d.code)).toContain('E509');
      expect((await runOne('bad_choose')).diagnostics.map((d) => d.code)).toContain('E506');
      expect((await runOne('bad_query')).diagnostics.map((d) => d.code)).toContain('E506');

      // Missing adapter.project() on multi-create action emits E510 in runAdapterModelTests
      const noProjRes = await runAdapterModelTests(
        {
          area,
          program: checked.program,
          config: (await import('../src/core/config.ts')).DEFAULT_CANON_CONFIG,
          workspaceRoot: dir,
          oracle,
          oraclePath,
          cliRuns: 4,
          boundAdapters: [loaded.adapters.find((a) => a.specName === 'good')!],
        },
        {
          specName: 'no_project',
          exportName: 'noProjectAdapter',
          moduleSpec: '../src/adapters.ts',
          endpoint: loaded.adapters[0]!.endpoint,
          adapter: (await import(join(dir, 'src/adapters.ts'))).noProjectAdapter,
        },
      );
      expect(noProjRes.diagnostics.map((d) => d.code)).toContain('E510');

      // supportsEnvActions gating
      expect((await runOne('ignore_env')).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect((await runOne('check_env')).diagnostics.map((d) => d.code)).toContain('E506');

      // HandleTable hydrate completeness check (E509)
      const ht = new HandleTable();
      const sHyd = {
        ...oracle.createInitialState(),
        entities: { Item: new Map<EntityHandle, unknown>([['Item#1', { key: 'Key#1', pick: 2n, tag: 1n }]]) },
      };
      expect(() => ht.finalizeHydrate(sHyd)).toThrow(/Item#1/);

      // 7F Witness replay: pass + malformed JSON + custom initialState hydrate + divergence
      const witnessObj = {
        area: 'alloc',
        steps: [
          { action: 'spawn_chosen', args: { k: 'Key#1', cands: [{ $int: '2' }, { $int: '5' }] }, witnesses: { x: { $int: '2' } } },
          { query: 'item_tag', args: { i: 'Item#1' }, expectedOutcome: { query: 'item_tag', result: { $int: '1' } } },
        ],
      };
      const parsedTrace = parseCanonicalTraceJson(JSON.stringify(witnessObj), 'witness.json');
      const goodBound = loaded.adapters.find((a) => a.specName === 'good')!.adapter;
      const repGood = await replayCanonicalTrace({ trace: parsedTrace, filePath: 'witness.json', area, oracle, adapter: goodBound });
      expect(repGood.diagnostics).toEqual([]);
      expect(repGood.stepsReplayed).toBe(2);

      const badQueryBound = loaded.adapters.find((a) => a.specName === 'bad_query')!.adapter;
      const repBadQ = await replayCanonicalTrace({ trace: parsedTrace, filePath: 'witness.json', area, oracle, adapter: badQueryBound });
      expect(repBadQ.diagnostics.map((d) => d.code)).toEqual(['E506']);

      // CLI end-to-end canon test --adapter good --replay-witnesses
      mkdirSync(join(dir, 'witnesses'), { recursive: true });
      writeFileSync(join(dir, 'witnesses/w1.json'), JSON.stringify(witnessObj), 'utf8');
      const cliOk = runCli(['test', '--json', '--adapter', 'good', '--runs', '4', '--replay-witnesses', 'witnesses'], dir);
      expect(cliOk.status).toBe(0);
      const cliDiags = JSON.parse(cliOk.stdout) as { code: string }[];
      expect(cliDiags.some((d) => d.code === 'W406')).toBe(true);

      const cliFail = runCli(['test', '--adapter', 'bad_choose', '--runs', '4'], dir);
      expect(cliFail.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
