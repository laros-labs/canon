import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as fc from 'fast-check';
import type { EntityHandle, InitHandles, QueryHandles, SpecAdapter, StepHandles } from '../src/core/adapter.ts';
import type { ActionCallLike, AnySpecAdapter, OracleStateLike } from '../src/core/adapter-step.ts';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  parse,
  parseCanonicalTraceJson,
  replayCanonicalTrace,
} from '../src/core/index.ts';
import { generateOracleCode, type AreaRunnerContext, type LoadedBoundAdapter } from '../src/targets/ts/index.ts';
import { writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';
import { runAdapterModelTests } from '../src/targets/ts/test-runner.ts';
import { runTwinAdapterTests } from '../src/targets/ts/twin-runner.ts';

const ROOT = resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string, linkNodeModules = true): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  if (linkNodeModules && !existsSync(join(dir, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  return dir;
}

function strictCheckGeneratedTs(code: string): string {
  const dir = makeTempDir('canon-laros-tsc-');
  const fullPath = join(dir, 'oracle.ts');
  writeFileSync(fullPath, code, 'utf8');
  const tscBin = join(ROOT, 'node_modules/.bin/tsc');
  const res = spawnSync(
    tscBin,
    [
      '--noEmit',
      '--strict',
      '--noUnusedLocals',
      '--noPropertyAccessFromIndexSignature',
      '--target',
      'ES2023',
      '--module',
      'Preserve',
      '--moduleResolution',
      'Bundler',
      '--skipLibCheck',
      fullPath,
    ],
    { cwd: dir, encoding: 'utf8' },
  );
  return res.status === 0 ? '' : `${res.stdout}${res.stderr}`;
}

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe('Phase 7 regressions reported before laros dogfooding', () => {
  test('Bug #1: destroy -> recreate targets entity handles beyond bound in canon test', async () => {
    const spec = `canon 0.8
area pool_churn
entity Hold bound 2 {
  var inspected: Bool
}
action create_hold() -> Hold
  because "Creates hold."
{
  let h = create Hold { inspected: false }
  return h
}
action release_hold(h: Hold)
  because "Releases hold."
{
  destroy h
}
action inspect_hold(h: Hold) -> Bool
  because "Inspects live hold."
{
  h.inspected := true
  return true
}
`;
    const parsed = parse(spec, 'specs/pool_churn.canon');
    expect(parsed.diagnostics).toEqual([]);
    const checked = checkProgram([{ file: 'specs/pool_churn.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics).toEqual([]);

    const outDir = makeTempDir('canon-laros-bug1-');
    const area = checked.program.areas.get('pool_churn')!;
    const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, checked.program, outDir);

    const inspectedRealIds: string[] = [];
    let seq = 0;
    const adapter: SpecAdapter<Map<string, { inspected: boolean }>, OracleStateLike, ActionCallLike, unknown> = {
      name: 'churn_adapter',
      async init() {
        seq = 0;
        return new Map();
      },
      async step(drv, call, handles: StepHandles) {
        if (call.action === 'create_hold') {
          const rid = `h-${++seq}`;
          drv.set(rid, { inspected: false });
          return { action: 'create_hold', result: handles.created('Hold', rid as EntityHandle<'Hold'>) };
        }
        const rid = handles.toReal(call.args.h as EntityHandle);
        if (call.action === 'release_hold') {
          drv.delete(rid);
          return { action: 'release_hold', result: undefined };
        }
        inspectedRealIds.push(rid);
        drv.set(rid, { inspected: true });
        return { action: 'inspect_hold', result: true };
      },
    };

    const config = {
      ...DEFAULT_CANON_CONFIG,
      verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 100, fc_max_steps: 24 },
    };
    const ep = area.header.span;
    const fakeEndpoint = { kind: 'Endpoint' as const, module: { value: './a.ts', span: ep }, exportName: { name: 'a', span: ep }, span: ep };
    const ctx: AreaRunnerContext = {
      area,
      program: checked.program,
      config,
      workspaceRoot: outDir,
      oracle,
      oraclePath,
      boundAdapters: [{ specName: 'churn_adapter', exportName: 'a', moduleSpec: './a.ts', endpoint: fakeEndpoint, adapter: adapter as AnySpecAdapter }],
    };

    const res = await runAdapterModelTests(ctx, ctx.boundAdapters[0]!);
    expect(res.crashes).toEqual([]);
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    expect(inspectedRealIds.some((id) => Number(id.replace('h-', '')) >= 3)).toBe(true);
  });

  test('Bug #2: $createImportedStates solves dep assumes and handles 2-hop transitive reads', async () => {
    const tenancySpec = `canon 0.8
area tenancy
enum Tier = free | pro
atom Tenant bound 2 {
  tier: Tier
}
assume pro_only
  because "Tenants start on pro tier."
  { all(t in instances(Tenant): t.tier == pro) }
entity Vault bound 2 {
  static owner: Tenant
}
rule is_pro_vault(v: Vault) -> Bool
  because "Checks pro tier."
  = v.owner.tier == pro
action create_vault(t: Tenant) -> Vault
  because "Creates vault."
{
  let v = create Vault { owner: t }
  return v
}
`;
    const dataSpec = `canon 0.8
area data
  imports only tenancy
  reads tenancy
use tenancy::{ Tenant, Vault, is_pro_vault }
entity Dataset bound 2 {
  static vault: Vault
}
rule dataset_is_pro(d: Dataset) -> Bool
  because "Checks dataset vault recursively across tenancy."
  = is_pro_vault(d.vault)
action create_dataset(v: Vault) -> Dataset
  because "Creates dataset on pro vault."
{
  requires is_pro_vault(v)
  let d = create Dataset { vault: v }
  return d
}
`;
    const egressSpec = `canon 0.8
area egress
  imports only data
  reads data
use data::{ Dataset, dataset_is_pro }
query dataset_ok(d: Dataset) -> Bool
  because "Checks dataset vault transitively."
  { return dataset_is_pro(d) }
action emit_egress(d_opt: Option<Dataset>) -> Bool
  because "Emits egress."
  {
    return match d_opt {
      | some(let d) => dataset_is_pro(d)
      | none => true
    }
  }
`;
    const p1 = parse(tenancySpec, 'tenancy.canon');
    const p2 = parse(dataSpec, 'data.canon');
    const p3 = parse(egressSpec, 'egress.canon');
    const checked = checkProgram([
      { file: 'tenancy.canon', ast: p1.ast! },
      { file: 'data.canon', ast: p2.ast! },
      { file: 'egress.canon', ast: p3.ast! },
    ]);
    expect(checked.diagnostics).toEqual([]);

    const egressArea = checked.program.areas.get('egress')!;
    const tsCode = generateOracleCode(egressArea, checked.program);
    expect(strictCheckGeneratedTs(tsCode)).toBe('');

    const outDir = makeTempDir('canon-laros-bug2-');
    const { oracle } = await writeAndLoadAreaOracle(egressArea, checked.program, outDir);
    const s0 = oracle.createInitialState() as unknown as {
      imported: {
        tenancy: {
          atoms: { Tenant: EntityHandle[] };
          atomFields: { Tenant: ReadonlyMap<EntityHandle, { tier: string }> };
          entities: { Vault: ReadonlyMap<EntityHandle, unknown> };
        };
        data: {
          entities: { Dataset: ReadonlyMap<EntityHandle, unknown> };
          imported: { tenancy: unknown };
        };
      };
    };
    for (const h of s0.imported.tenancy.atoms.Tenant) {
      expect(s0.imported.tenancy.atomFields.Tenant.get(h)?.tier).toBe('pro');
    }

    const worlds = fc.sample(oracle.arbValidWorld() as unknown as fc.Arbitrary<typeof s0>, { numRuns: 24, seed: 42 });
    expect(worlds.some((w) => w.imported.tenancy.entities.Vault.size > 0 && w.imported.data.entities.Dataset.size > 0)).toBe(true);
  });

  test('Bug #3: Node 22+ executes node dist/cli/bin.js test with local .ts adapter + helper imports', () => {
    const binJs = join(ROOT, 'dist/cli/bin.js');
    if (!existsSync(binJs)) {
      const built = spawnSync('npm', ['run', 'build'], { cwd: ROOT, encoding: 'utf8' });
      expect(built.status).toBe(0);
    }

    const ws = makeTempDir('canon-laros-bug3-');
    mkdirSync(join(ws, 'specs'), { recursive: true });
    writeFileSync(
      join(ws, 'canon.toml'),
      `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 6\nfc_max_steps = 5\n`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'helper.ts'),
      `export enum ItemTag {\n  Alpha = 'alpha',\n}\nexport function formatItemId(n: number, tag: ItemTag): string {\n  return \`item-\${tag}-\${n}\`;\n}\n`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'widget-adapter.ts'),
      `import type { SpecAdapter } from ${JSON.stringify(join(ROOT, 'dist/core/adapter.js'))};
import { ItemTag, formatItemId } from './helper.ts';
export const widgetAdapter: SpecAdapter<{ count: number; seq: number }, unknown, { action: string; args: Record<string, unknown> }, unknown> = {
  name: 'widget_adapter',
  async init() { return { count: 0, seq: 0 }; },
  async step(drv, _call, handles) {
    drv.count += 1;
    const id = formatItemId(++drv.seq, ItemTag.Alpha);
    handles.created('Widget', id);
    return { action: 'add_widget', result: BigInt(drv.count) };
  },
};
`,
      'utf8',
    );
    writeFileSync(
      join(ws, 'specs/widget.canon'),
      `canon 0.8

area widget
  binds adapter widget_adapter = "../widget-adapter.ts"::widgetAdapter

entity Widget bound 3 {
  var tag: Int
}

action add_widget() -> Int
  because "Adds a widget."
{
  let w = create Widget { tag: 1 }
  return next(size(instances(Widget)))
}
`,
      'utf8',
    );

    const res = spawnSync(process.env['NODE'] ?? 'node', [binJs, 'test', '--json'], {
      cwd: ws,
      encoding: 'utf8',
    });
    expect(res.stderr).toBe('');
    expect(JSON.parse(res.stdout)).toEqual([]);
    expect(res.status).toBe(0);
  }, 20_000);

  test('Bug #4: twin-runner permits distinct legal choose picks while flagging illegal picks', async () => {
    const spec = `canon 0.8
area twin_choose
type Slot = Int where self >= 0 and self <= 1
enum Err = full
entity Lease bound 2 {
  static slot: Slot
}
action alloc() -> Slot ! Err
  because "Chooses free slot."
{
  refuse when size(instances(Lease)) >= 2 => full
  let s = choose x: Slot where not (exists(l in instances(Lease): l.slot == x))
  let _l = create Lease { slot: s }
  return s
}
action release(l: Lease)
  because "Releases slot."
{
  destroy l
}
`;
    const parsed = parse(spec, 'specs/twin_choose.canon');
    const checked = checkProgram([{ file: 'specs/twin_choose.canon', ast: parsed.ast! }]);
    expect(checked.diagnostics).toEqual([]);

    const outDir = makeTempDir('canon-laros-bug4-');
    const area = checked.program.areas.get('twin_choose')!;
    const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, checked.program, outDir);

    const makeSlotAdapter = (name: string, order: readonly bigint[], corrupt = false): SpecAdapter<Map<string, bigint>, OracleStateLike, ActionCallLike, unknown> => {
      let seq = 0;
      return {
        name,
        async init() {
          seq = 0;
          return new Map();
        },
        async step(drv, call, handles: StepHandles) {
          if (call.action === 'release') {
            drv.delete(handles.toReal(call.args.l as EntityHandle));
            return { action: 'release', result: undefined };
          }
          if (drv.size >= 2) return { action: 'alloc', result: { ok: false, value: 'full' } };
          const freeSlot = order.find((s) => ![...drv.values()].includes(s))!;
          const picked = corrupt ? freeSlot : freeSlot;
          const outSlot = corrupt && freeSlot === 0n ? 1n : picked;
          if (!corrupt || freeSlot !== 0n) {
            handles.chose('x', picked);
          } else {
            handles.chose('x', outSlot);
          }
          const rid = `${name}-${++seq}`;
          drv.set(rid, outSlot);
          handles.created('Lease', rid as EntityHandle<'Lease'>);
          return { action: 'alloc', result: { ok: true, value: outSlot } };
        },
        async project(drv, handles: QueryHandles) {
          const Lease = new Map<EntityHandle<'Lease'>, { readonly slot: bigint }>();
          for (const [rid, slot] of drv) {
            const h = handles.toSpec('Lease', rid) as EntityHandle<'Lease'> | undefined;
            if (h !== undefined) Lease.set(h, { slot });
          }
          return { entities: { Lease }, state: {} };
        },
      };
    };

    const ep = area.header.span;
    const fakeEndpoint = { kind: 'Endpoint' as const, module: { value: './t.ts', span: ep }, exportName: { name: 't', span: ep }, span: ep };
    const wrap = (a: SpecAdapter<Map<string, bigint>, OracleStateLike, ActionCallLike, unknown>): LoadedBoundAdapter => ({
      specName: a.name,
      exportName: a.name,
      moduleSpec: './t.ts',
      endpoint: fakeEndpoint,
      adapter: a as AnySpecAdapter,
    });
    const config = {
      ...DEFAULT_CANON_CONFIG,
      verification: { ...DEFAULT_CANON_CONFIG.verification, fc_runs: 15, fc_max_steps: 10 },
    };
    const left = wrap(makeSlotAdapter('left_asc', [0n, 1n]));
    const right = wrap(makeSlotAdapter('right_desc', [1n, 0n]));
    const ctx: AreaRunnerContext = {
      area,
      program: checked.program,
      config,
      workspaceRoot: outDir,
      oracle,
      oraclePath,
      boundAdapters: [left, right],
    };

    const okTwin = await runTwinAdapterTests(ctx, left, right);
    expect(okTwin.crashes).toEqual([]);
    expect(okTwin.diagnostics).toEqual([]);

    const badRight: LoadedBoundAdapter = wrap({
      name: 'bad_duplicate',
      async init() {
        return new Map<string, bigint>();
      },
      async step(drv, call, handles: StepHandles) {
        if (call.action === 'release') {
          drv.delete(handles.toReal(call.args.l as EntityHandle));
          return { action: 'release', result: undefined };
        }
        if (drv.size >= 2) return { action: 'alloc', result: { ok: false, value: 'full' } };
        handles.chose('x', 0n);
        const rid = `bad-${drv.size + 1}`;
        drv.set(rid, 0n);
        handles.created('Lease', rid as EntityHandle<'Lease'>);
        return { action: 'alloc', result: { ok: true, value: 0n } };
      },
      async project(drv, handles: QueryHandles) {
        const Lease = new Map<EntityHandle<'Lease'>, { readonly slot: bigint }>();
        for (const [rid, slot] of drv) {
          const h = handles.toSpec('Lease', rid) as EntityHandle<'Lease'> | undefined;
          if (h !== undefined) Lease.set(h, { slot });
        }
        return { entities: { Lease }, state: {} };
      },
    });
    const failTwin = await runTwinAdapterTests(ctx, left, badRight);
    expect(failTwin.diagnostics.some((d) => d.code === 'E506')).toBe(true);
  });

  test('Bug #5: witness-replay auto-bumps nextEntityIds past pre-hydrated handles', async () => {
    const spec = `canon 0.8
area witness_ids
entity Hold bound 4 {
  var note: String
}
action create_hold() -> Hold
  because "Creates hold."
{
  let h = create Hold { note: "new" }
  return h
}
`;
    const parsed = parse(spec, 'specs/witness_ids.canon');
    const checked = checkProgram([{ file: 'specs/witness_ids.canon', ast: parsed.ast! }]);
    const outDir = makeTempDir('canon-laros-bug5-');
    const area = checked.program.areas.get('witness_ids')!;
    const { oracle } = await writeAndLoadAreaOracle(area, checked.program, outDir);

    const trace = parseCanonicalTraceJson(
      JSON.stringify({
        area: 'witness_ids',
        initialState: {
          entities: {
            Hold: {
              'Hold#1': { note: 'one' },
              'Hold#2': { note: 'two' },
            },
          },
        },
        steps: [
          {
            action: 'create_hold',
            args: {},
            expectedOutcome: { action: 'create_hold', result: 'Hold#3' },
          },
        ],
      }),
      'witness_ids.json',
    );

    const oracleReplay = await replayCanonicalTrace({ trace, filePath: 'witness_ids.json', area, oracle });
    expect(oracleReplay.diagnostics).toEqual([]);
    expect(oracleReplay.stepsReplayed).toBe(1);

    let seq = 2;
    const adapter: AnySpecAdapter = {
      name: 'witness_adapter',
      async init() {
        return new Map<string, string>();
      },
      async hydrate(state: OracleStateLike, handles: InitHandles) {
        const drv = new Map<string, string>();
        for (const [h, row] of state.entities.Hold!.entries()) {
          const rid = `real-${h.replace('#', '-')}`;
          handles.bind(h, rid);
          drv.set(rid, (row as { note: string }).note);
        }
        return drv;
      },
      async step(drv, _call, handles: StepHandles) {
        const map = drv as Map<string, string>;
        const rid = `real-Hold-${++seq}`;
        map.set(rid, 'new');
        return { action: 'create_hold', result: handles.created('Hold', rid as EntityHandle<'Hold'>) };
      },
    };
    const adapterReplay = await replayCanonicalTrace({ trace, filePath: 'witness_ids.json', area, oracle, adapter });
    expect(adapterReplay.diagnostics).toEqual([]);
    expect(adapterReplay.stepsReplayed).toBe(1);
    expect(readFileSync(join(outDir, 'witness_ids.oracle.gen.ts'), 'utf8')).toContain('Hold#');
  });
});
