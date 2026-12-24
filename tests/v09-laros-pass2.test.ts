import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AnySpecAdapter, OracleModuleLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { getOrLowerArea } from '../src/core/ir/lower.ts';
import { extractAreaLawObligations } from '../src/core/law-obligations.ts';
import { parse } from '../src/core/parser.ts';
import { wrapAdapterWithCodec } from '../src/targets/ts/adapter-codec.ts';
import { generateTsAdapterProgram } from '../src/targets/ts/adapter-emitter.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';
import { collectAreaExampleSeeds } from '../src/targets/ts/example-seeds.ts';
import { runLawObligations } from '../src/targets/ts/law-obligations-runner.ts';
import { searchReachableLawWitness } from '../src/targets/ts/law-search.ts';
import { runTsGeneratedModule } from './consolidation/observation-runner.ts';

function compile(files: readonly { readonly file: string; readonly source: string }[]) {
  const inputs = files.map(f => {
    const p = parse(f.source, f.file, { checkFileName: false });
    expect(
      p.diagnostics.filter(d => d.severity === 'error'),
      p.diagnostics.map(d => `${d.code}:${d.message}`).join('\n'),
    ).toHaveLength(0);
    return { file: f.file, ast: p.ast! };
  });
  const checked = checkProgram(inputs, { skipRuntimeChecks: true });
  expect(
    checked.diagnostics.filter(d => d.severity === 'error'),
    checked.diagnostics.map(d => `${d.code}:${d.message}`).join('\n'),
  ).toHaveLength(0);
  return checked.program;
}

describe('Laros 15-area pass 2 fixes (Bugs 1, 3, 4, 5)', () => {
  test('Bug 1 & Bug 4: hydrate forwards state.imported + full OracleState; ghostWitnesses receives driver & handles', () => {
    const program = compile([
      { file: 'upstream.canon', source: `canon 0.9\narea upstream\natom Org\n` },
      {
        file: 'svc.canon',
        source: `canon 0.9
area svc
reads upstream
entity Item {
  label: String
  ghost verified: Bool
}
state {
  ghost var ready: Bool = false
}
action make_item(label: String) -> Item because "create item" {
  let x = create Item { label: label, verified: true }
  return x
}
`,
      },
    ]);
    const cfg = parseCanonConfig('[project]\nspec_version = "0.9"\n[codegen.ts]\nint = "number"\n');
    const adapterCode = generateTsAdapterProgram(program, { codec: cfg.codec, codegen: cfg.codegen.ts }).find(f =>
      f.path.includes('svc'),
    )!.content;
    const run = runTsGeneratedModule(
      { 'svc.adapter.ts': adapterCode },
      `import { createSvcSpecAdapter } from './svc.adapter.ts';
let seenImported: unknown;
let seenHydrateImported: unknown;
let seenEntDriver: unknown;
let seenEntHandles: unknown;
let seenStateDriver: unknown;
let seenStateHandles: unknown;
const adapter = createSvcSpecAdapter<{ tag: string }>({
  init(_seed, _atoms, _handles, imported) {
    seenImported = imported;
    return { tag: 'drv-1' };
  },
  hydrate(_driver, state, _handles) {
    seenHydrateImported = state.imported;
  },
  actions: {
    make_item() { return 'Item#1' as never; },
  },
  project() {
    return {
      entities: { Item: new Map([['Item#1' as never, { label: 'a' }]]) },
      state: {},
    };
  },
  ghostWitnesses: {
    readItemGhost(_row, _handle, _audit, driver, handles) {
      seenEntDriver = driver;
      seenEntHandles = typeof handles?.toReal;
      return { verified: true };
    },
    readStateGhost(_audit, driver, handles) {
      seenStateDriver = driver;
      seenStateHandles = typeof handles?.toReal;
      return { ready: true };
    },
  },
});
const h = { bind() {}, toReal: (x: unknown) => String(x), toSpec: (_k: string, id: string) => id as never };
const imp = { upstream: { atoms: { Org: ['Org#1'] } } };
const drv = await adapter.hydrate!({ entities: { Item: new Map() }, state: { ready: true }, atoms: {}, imported: imp }, h);
const proj = await adapter.project(drv, h);
console.log(JSON.stringify({
  seenImported,
  seenHydrateImported,
  seenEntDriver,
  seenEntHandles,
  seenStateDriver,
  seenStateHandles,
  verified: proj.entities.Item.get('Item#1' as never)?.verified,
  ready: proj.state.ready,
}));`,
      { runtime: 'bun' },
    );
    expect(run.tscOk, run.tscOutput).toBe(true);
    expect(run.runStatus, run.stderr).toBe(0);
    expect(run.parsed).toEqual({
      seenImported: { upstream: { atoms: { Org: ['Org#1'] } } },
      seenHydrateImported: { upstream: { atoms: { Org: ['Org#1'] } } },
      seenEntDriver: { tag: 'drv-1' },
      seenEntHandles: 'function',
      seenStateDriver: { tag: 'drv-1' },
      seenStateHandles: 'function',
      verified: true,
      ready: true,
    });
  });

  test('Bug 3: wrapAdapterWithCodec forwards worldSeed and preserves capabilities', async () => {
    const program = compile([
      {
        file: 'wrap_seed.canon',
        source: `canon 0.9\narea wrap_seed\nstate { var n: Int = 0 }\naction bump() -> Int because "bump" {\n  state.n := state.n + 1\n  return state.n\n}\n`,
      },
    ]);
    const area = program.areas.get('wrap_seed')!;
    let gotSeed: number | undefined;
    const caps = { concurrency: false, hydrate: false, query: false };
    const raw: AnySpecAdapter = {
      name: 'raw-seed',
      capabilities: caps,
      async init(_atoms, _handles, _imported, worldSeed) {
        gotSeed = worldSeed;
        return { ok: true };
      },
      async step(_driver, call) {
        return { action: (call as { action: string }).action, result: 1 };
      },
    };
    const wrapped = wrapAdapterWithCodec(raw, area, program, { int: 'number' });
    expect(wrapped.capabilities).toEqual(caps);
    await wrapped.init({}, { bind() {}, toReal: () => '', toSpec: () => undefined }, undefined, 12345);
    expect(gotSeed).toBe(12345);
  });

  test('Bug 5: [reachable] search replays init()-rooted example prefixes when supportsHydrate is false', async () => {
    const program = compile([
      {
        file: 'reach_ex.canon',
        source: `canon 0.9
area reach_ex
state { var count: Int = 0 }
pub action inc() -> Int because "increment" {
  state.count := state.count + 1
  return state.count
}
law reached_two [reachable] because "reaches count 2" {
  for any step:
    (state.count == 1 and next(state.count) == 2) implies next(state.count) > state.count
}
example "reach two" because "demo" {
  step inc()
  step inc()
  expect state.count == 2
}
`,
      },
    ]);
    const area = program.areas.get('reach_ex')!;
    const oracleSrc = generateOracleCode(area, program);
    const tmp = mkdtempSync(join(tmpdir(), 'canon-reach-ex-'));
    try {
      symlinkSync(join(resolve(import.meta.dirname, '..'), 'node_modules'), join(tmp, 'node_modules'));
      const modPath = join(tmp, 'reach_ex.oracle.ts');
      writeFileSync(modPath, oracleSrc, 'utf8');
      const oracle = (await import(pathToFileURL(modPath).href)) as OracleModuleLike;
      const irArea = getOrLowerArea(area, program);
      const irLaw = irArea.laws.find(l => l.name === 'reached_two')!;
      const ob = extractAreaLawObligations(area, program).find(o => o.law === 'reached_two')!;
      const res = searchReachableLawWitness({
        irLaw,
        plan: ob.plan,
        irArea,
        area,
        program,
        oracle,
        seed: 7,
        maxDepth: 0,
        maxNodes: 0,
        allowEnv: true,
        supportsHydrate: false,
      });
      expect(res.status).toBe('hit_ok');
      expect(res.stateOrigin).toBe('reached');
      expect(res.initialState?.state.count).toBe(0n);
      expect(res.trace?.length).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Root Cause 1: 25-step example does not evict a 9-step full example from collectAreaExampleSeeds().prefixes', async () => {
    const longSteps = Array.from({ length: 25 }, () => '  step add(2)').join('\n');
    const shortSteps = Array.from({ length: 9 }, () => '  step add(1)').join('\n');
    const program = compile([
      {
        file: 'rc1_seeds.canon',
        source: `canon 0.9
area rc1_seeds
state { var total: Int = 0 }
pub action add(delta: Int) -> Int because "add" {
  state.total := state.total + delta
  return state.total
}
example "long twenty five" because "long" {
${longSteps}
  expect state.total == 50
}
example "short nine" because "short" {
${shortSteps}
  expect state.total == 9
}
`,
      },
    ]);
    const area = program.areas.get('rc1_seeds')!;
    const oracleSrc = generateOracleCode(area, program);
    const tmp = mkdtempSync(join(tmpdir(), 'canon-rc1-'));
    try {
      symlinkSync(join(resolve(import.meta.dirname, '..'), 'node_modules'), join(tmp, 'node_modules'));
      const modPath = join(tmp, 'rc1_seeds.oracle.ts');
      writeFileSync(modPath, oracleSrc, 'utf8');
      const oracle = (await import(pathToFileURL(modPath).href)) as OracleModuleLike;
      const seeds = collectAreaExampleSeeds(area, program, oracle, true, [oracle.createInitialState()]);
      const hasNineOnes = seeds.prefixes.some(p => p.length === 9 && p.every(c => c.action === 'add' && c.args.delta === 1n));
      const hasTwentyFiveTwos = seeds.prefixes.some(p => p.length === 25 && p.every(c => c.action === 'add' && c.args.delta === 2n));
      expect(hasTwentyFiveTwos).toBe(true);
      expect(hasNineOnes).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Root Cause 2: cross-area reads spec with given-seeded example reaches [reachable] guard and calls hydrate()', async () => {
    const program = compile([
      {
        file: 'upstream.canon',
        source: `canon 0.9
area upstream
pub entity Gate { ready: Bool }
`,
      },
      {
        file: 'downstream.canon',
        source: `canon 0.9
area downstream
reads upstream
binds adapter live_egress = "./live_egress.ts"::LiveAdapter
state { var synced: Bool = false }
pub action sync(g: upstream::Gate) -> Bool because "sync when upstream gate ready" {
  requires g.ready == true
  state.synced := true
  return true
}
law synced_from_ready [reachable] because "reaches synced from upstream gate" {
  for any step:
    (state.synced == false and next(state.synced) == true) implies next(state.synced) == true
}
example "given upstream gate" because "cross-area seed" {
  given g: upstream::Gate { ready: true }
  step sync(g)
  expect state.synced == true
}
`,
      },
    ]);
    const upArea = program.areas.get('upstream')!;
    const downArea = program.areas.get('downstream')!;
    const tmp = mkdtempSync(join(tmpdir(), 'canon-rc2-'));
    try {
      symlinkSync(join(resolve(import.meta.dirname, '..'), 'node_modules'), join(tmp, 'node_modules'));
      const upPath = join(tmp, 'upstream.oracle.ts');
      const downPath = join(tmp, 'downstream.oracle.ts');
      writeFileSync(upPath, generateOracleCode(upArea, program), 'utf8');
      writeFileSync(downPath, generateOracleCode(downArea, program), 'utf8');
      const oracle = (await import(pathToFileURL(downPath).href)) as OracleModuleLike;
      const cfg = parseCanonConfig('[project]\nspec_version = "0.9"\n[verification]\nfc_runs = 20\nfc_seed = 7\n');
      let hydrateCalls = 0;
      let sawReadyImported = false;
      const drvState = { ready: false, synced: false };
      const adapter: AnySpecAdapter = {
        name: 'live_egress',
        capabilities: { concurrency: false, hydrate: true, query: false },
        async init(_atoms, _handles, imported) {
          const up = (imported as { upstream?: { entities?: { Gate?: Map<string, { ready?: boolean }> } } } | undefined)?.upstream;
          drvState.ready = [...(up?.entities?.Gate?.values() ?? [])].some(g => g.ready === true);
          drvState.synced = false;
          return drvState;
        },
        async hydrate(st) {
          hydrateCalls++;
          const stRec = st as {
            imported?: { upstream?: { entities?: { Gate?: Map<string, { ready?: boolean }> } } };
            state?: { synced?: boolean };
          };
          const up = stRec.imported?.upstream;
          if ([...(up?.entities?.Gate?.values() ?? [])].some(g => g.ready === true)) {
            sawReadyImported = true;
            drvState.ready = true;
          }
          drvState.synced = stRec.state?.synced === true;
          return drvState;
        },
        async step(_driver, call) {
          if ((call as { action: string }).action === 'sync') {
            if (!drvState.ready) throw new Error('upstream gate not ready');
            drvState.synced = true;
            return { action: 'sync', result: true };
          }
          throw new Error('unknown action');
        },
        async project() {
          return { entities: {}, state: { synced: drvState.synced } };
        },
      };
      const res = await runLawObligations({
        area: downArea,
        program,
        config: cfg,
        oracle,
        oraclePath: downPath,
        workspaceRoot: tmp,
        boundAdapters: [
          {
            specName: 'live_egress',
            exportName: 'LiveAdapter',
            moduleSpec: './live_egress.ts',
            endpoint: { kind: 'symbol', name: 'LiveAdapter' } as never,
            adapter,
          },
        ],
        cliRuns: 20,
        cliSeed: 7,
      });
      const ob = res.outcomes.find(o => o.law === 'synced_from_ready' && o.context === 'adapter_observed');
      expect(ob?.status).toBe('covered');
      expect(hydrateCalls).toBeGreaterThan(0);
      expect(sawReadyImported).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
