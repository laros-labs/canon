import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AnySpecAdapter } from '../src/core/adapter-step.ts';
import { DEFAULT_CANON_CONFIG, checkProgram, parse } from '../src/core/index.ts';
import { createQueryCoverageTracker } from '../src/core/query-schedule.ts';
import { verifyExamples } from '../src/core/runtime/examples.ts';
import { generateRustOracleCode } from '../src/targets/rust/emitter.ts';
import { generateRustRuntimeFile } from '../src/targets/rust/codegen/runtime-v09.ts';
import { runLiveRustAdapterChecks } from '../src/targets/rust/rs-runner-adapters.ts';
import { type AreaRunnerContext } from '../src/targets/ts/index.ts';
import { writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';
import { runAdapterModelTests } from '../src/targets/ts/test-runner.ts';

const ROOT = resolve(import.meta.dir, '..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string, linkNodeModules = true): string {
  const d = mkdtempSync(join(tmpdir(), `canon-qreplay-${prefix}-`));
  tempDirs.push(d);
  if (linkNodeModules && existsSync(join(ROOT, 'node_modules')) && !existsSync(join(d, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(d, 'node_modules'), 'dir');
  }
  return d;
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function checkSingleSpec(spec: string, file = 'demo.canon') {
  const p = parse(spec, file, { checkFileName: false });
  if (p.ast === null || p.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`Parse error: ${p.diagnostics.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file, ast: p.ast }]);
  const errs = checked.diagnostics.filter(d => d.severity === 'error');
  if (errs.length > 0 || checked.program === null) {
    throw new Error(`Check error: ${errs.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return { area: checked.program.areaOrder[0]!, program: checked.program };
}

async function runInMemoryTsAdapter(params: {
  readonly spec: string;
  readonly specFile: string;
  readonly adapterName: string;
  readonly adapter: Record<string, unknown>;
  readonly fcRuns: number;
  readonly fcSeed: number;
  readonly fcMaxSteps: number;
}) {
  const ws = makeTempDir('ts-run');
  const { area, program } = checkSingleSpec(params.spec, params.specFile);
  const { oracle, oraclePath } = await writeAndLoadAreaOracle(area, program, ws);
  const ep = area.header.span;
  const fakeEndpoint = {
    kind: 'Endpoint' as const,
    module: { value: './a.ts', span: ep },
    exportName: { name: 'a', span: ep },
    span: ep,
  };
  const bound = {
    specName: params.adapterName,
    exportName: 'a',
    moduleSpec: './a.ts',
    endpoint: fakeEndpoint,
    adapter: params.adapter as unknown as AnySpecAdapter,
  };
  const config = {
    ...DEFAULT_CANON_CONFIG,
    verification: {
      ...DEFAULT_CANON_CONFIG.verification,
      fc_runs: params.fcRuns,
      fc_seed: params.fcSeed,
      fc_max_steps: params.fcMaxSteps,
    },
  };
  const ctx: AreaRunnerContext = {
    area,
    program,
    config,
    workspaceRoot: ws,
    oracle,
    oraclePath,
    cliRuns: params.fcRuns,
    cliSeed: params.fcSeed,
    boundAdapters: [bound],
  };
  return runAdapterModelTests(ctx, bound);
}

describe('Stateful query replay and non-starving query scheduling', () => {
  test('Core verifyExamples extracts standalone given+query and post-action query replay plans', () => {
    const spec = `canon 1.0
area vault
state {
  count: Int = 0,
  locked: Bool = false,
}
action inc(delta: Int) -> Int because "Increment counter." {
  requires delta > 0
  let nv = state.count + delta
  state.count := nv
  return nv
}
query read_count() -> Int because "Read current counter." {
  return state.count
}
query is_locked() -> Bool because "Read lock status." {
  return state.locked
}
example "post-action query" because "Verify read_count after inc." {
  step inc(3)
  step c = read_count()
  expect c == 3
  step inc(1)
}
example "standalone given query" because "Verify is_locked on custom state." {
  given state.locked = true
  step l = is_locked()
  expect l == true
}
`;
    const { area, program } = checkSingleSpec(spec, 'vault.canon');
    const info = verifyExamples(area, program, [], undefined, { draft: true, seedCollection: true });
    const plans = info.queryReplayPlans ?? [];
    expect(plans.length).toBe(2);

    const postAct = plans.find(p => p.exampleName === 'post-action query')!;
    expect(postAct.hasCustomSetup).toBe(false);
    expect(postAct.steps.map(s => `${s.kind}:${s.name}`)).toEqual(['action:inc', 'query:read_count']);

    const standalone = plans.find(p => p.exampleName === 'standalone given query')!;
    expect(standalone.hasCustomSetup).toBe(true);
    expect(standalone.initialState).toBeDefined();
    expect(standalone.steps.map(s => `${s.kind}:${s.name}`)).toEqual(['query:is_locked']);
  });

  test('Core QueryCoverageTracker visits all uncovered queries round-robin before cycling', () => {
    const names = Array.from({ length: 36 }, (_, i) => `q_${String(i).padStart(2, '0')}`);
    const tracker = createQueryCoverageTracker(names);
    expect(tracker.uncoveredCount).toBe(36);
    const seen = new Set<string>();
    for (let i = 0; i < 36; i++) {
      const next = tracker.nextUncovered(i);
      expect(next).toBeDefined();
      expect(seen.has(next!)).toBe(false);
      seen.add(next!);
      tracker.markProbed(next!);
    }
    expect(tracker.coveredCount).toBe(36);
    expect(tracker.uncoveredCount).toBe(0);
    expect(tracker.nextUncovered(0)).toBeUndefined();
  });

  test('TS runner replays standalone given+query and post-action query deterministically at --runs 1', async () => {
    const spec = `canon 1.0
area vault
state {
  count: Int = 0,
  locked: Bool = false,
}
action inc(delta: Int) -> Int because "Increment counter." {
  requires delta > 0 and delta <= 5
  let nv = state.count + delta
  state.count := nv
  return nv
}
query read_count() -> Int because "Read current counter." {
  return state.count
}
query is_locked() -> Bool because "Read lock status." {
  return state.locked
}
example "post-action query" because "Verify read_count after inc." {
  step inc(3)
  step c = read_count()
  expect c == 3
}
example "standalone given query" because "Verify is_locked on custom state." {
  given state.locked = true
  step l = is_locked()
  expect l == true
}
`;
    const seenQueries: string[] = [];
    const goodRes = await runInMemoryTsAdapter({
      spec,
      specFile: 'vault.canon',
      adapterName: 'live_vault',
      fcRuns: 1,
      fcSeed: 7,
      fcMaxSteps: 2,
      adapter: {
        name: 'live_vault',
        async init() {
          return { count: 0n, locked: false };
        },
        async hydrate(s: { state: { count: bigint; locked: boolean } }) {
          return { count: s.state.count, locked: s.state.locked };
        },
        async step(d: { count: bigint; locked: boolean }, call: { action: string; args: { delta: bigint } }) {
          if (call.action === 'inc') {
            d.count += call.args.delta;
            return { action: 'inc', result: d.count };
          }
          throw new Error('unknown action');
        },
        async query(d: { count: bigint; locked: boolean }, call: { query: string }) {
          seenQueries.push(call.query);
          if (call.query === 'read_count') return { query: 'read_count', result: d.count };
          if (call.query === 'is_locked') return { query: 'is_locked', result: d.locked };
          throw new Error('unknown query');
        },
        async project(d: { count: bigint; locked: boolean }) {
          return { entities: {}, state: { count: d.count, locked: d.locked } };
        },
      },
    });
    expect(goodRes.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(seenQueries).toContain('read_count');
    expect(seenQueries).toContain('is_locked');

    // Buggy adapter fails ONLY on standalone given+query -> caught with E506 at --runs 1.
    const badRes = await runInMemoryTsAdapter({
      spec,
      specFile: 'vault.canon',
      adapterName: 'live_vault',
      fcRuns: 1,
      fcSeed: 7,
      fcMaxSteps: 2,
      adapter: {
        name: 'live_vault',
        async init() {
          return { count: 0n, locked: false };
        },
        async hydrate(s: { state: { count: bigint; locked: boolean } }) {
          return { count: s.state.count, locked: s.state.locked };
        },
        async step(d: { count: bigint; locked: boolean }, call: { action: string; args: { delta: bigint } }) {
          if (call.action === 'inc') {
            d.count += call.args.delta;
            return { action: 'inc', result: d.count };
          }
          throw new Error('unknown action');
        },
        async query(d: { count: bigint; locked: boolean }, call: { query: string }) {
          if (call.query === 'read_count') return { query: 'read_count', result: d.count };
          if (call.query === 'is_locked') return { query: 'is_locked', result: false };
          throw new Error('unknown query');
        },
        async project(d: { count: bigint; locked: boolean }) {
          return { entities: {}, state: { count: d.count, locked: d.locked } };
        },
      },
    });
    expect(badRes.diagnostics.some(d => d.code === 'E506' && d.message.includes('is_locked'))).toBe(true);
  });

  test('TS runner covers all 36 queries without starvation at --runs 2', async () => {
    const queryDecls = Array.from({ length: 36 }, (_, i) => {
      const id = String(i).padStart(2, '0');
      return `query q_${id}() -> Int because "Return constant offset ${id}." { return state.v + ${i} }`;
    }).join('\n');
    const spec = `canon 1.0
area bigq
state { v: Int = 0 }
action bump() -> Int because "Bump v." {
  let nv = state.v + 1
  state.v := nv
  return nv
}
${queryDecls}
`;
    const probed = new Set<string>();
    const res = await runInMemoryTsAdapter({
      spec,
      specFile: 'bigq.canon',
      adapterName: 'live_bigq',
      fcRuns: 2,
      fcSeed: 11,
      fcMaxSteps: 20,
      adapter: {
        name: 'live_bigq',
        async init() {
          return { v: 0n };
        },
        async step(d: { v: bigint }, call: { action: string }) {
          if (call.action === 'bump') {
            d.v += 1n;
            return { action: 'bump', result: d.v };
          }
          throw new Error('unknown action');
        },
        async query(d: { v: bigint }, call: { query: string }) {
          probed.add(call.query);
          const offset = BigInt(call.query.slice(2));
          return { query: call.query, result: d.v + offset };
        },
        async project(d: { v: bigint }) {
          return { entities: {}, state: { v: d.v } };
        },
      },
    });
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(probed.size).toBe(36);
  });

  test('Rust live adapter runner replays deterministic example queries and catches E506 mismatches', () => {
    const ws = makeTempDir('rs-replay', false);
    mkdirSync(join(ws, 'specs'), { recursive: true });
    const specPath = join(ws, 'specs/rs_vault.canon');
    const goodAdPath = join(ws, 'good_ad.rs');
    const badAdPath = join(ws, 'bad_ad.rs');

    const makeSpec = (adFile: string) => `canon 1.0
area rs_vault
  binds adapter live_rs = "${adFile}"::RsVaultAdapter
state {
  count: Int = 0,
}
action inc(delta: Int) -> Int because "Increment counter." {
  let nv = state.count + delta
  state.count := nv
  return nv
}
query read_count() -> Int because "Read current counter." {
  return state.count
}
example "post-action query" because "Verify read_count after inc." {
  step inc(3)
  step c = read_count()
  expect c == 3
}
`;
    const makeRustAdapter = (buggyQuery: boolean) => `use crate::rs_vault::*;
pub struct RsVaultAdapter { count: i64 }
impl RsVaultAdapter {
  pub fn new() -> Self { Self { count: 0 } }
  pub fn step_action(&mut self, op: &ActionInput) -> (ActionOutcome, Vec<(String, String)>) {
    match op {
      ActionInput::Inc { delta } => {
        self.count += *delta;
        (ActionOutcome::Inc(self.count), Vec::new())
      }
    }
  }
  pub fn run_query(&self, q: &QueryInput) -> QueryOutcome {
    match q {
      QueryInput::ReadCount => QueryOutcome::ReadCount(${buggyQuery ? 'self.count + 99' : 'self.count'}),
    }
  }
  pub fn project_state(&self) -> RsVaultState {
    RsVaultState { count: self.count }
  }
}
`;
    writeFileSync(goodAdPath, makeRustAdapter(false), 'utf8');
    writeFileSync(badAdPath, makeRustAdapter(true), 'utf8');

    const goodParsed = checkSingleSpec(makeSpec(goodAdPath), specPath);
    const runtimeRs = generateRustRuntimeFile();
    const goodOracle = generateRustOracleCode(goodParsed.area, goodParsed.program);
    const goodOut = runLiveRustAdapterChecks({
      area: goodParsed.area,
      program: goodParsed.program,
      workspaceRoot: ws,
      runtimeRs,
      oracleCode: goodOracle,
      seed: 7,
    });
    expect(goodOut.diagnostics).toEqual([]);
    expect(goodOut.queriesRun).toBeGreaterThanOrEqual(2);

    const badParsed = checkSingleSpec(makeSpec(badAdPath), specPath);
    const badOracle = generateRustOracleCode(badParsed.area, badParsed.program);
    const badOut = runLiveRustAdapterChecks({
      area: badParsed.area,
      program: badParsed.program,
      workspaceRoot: ws,
      runtimeRs,
      oracleCode: badOracle,
      seed: 7,
    });
    expect(badOut.diagnostics.some(d => d.code === 'E506')).toBe(true);
  }, 30_000);
});
