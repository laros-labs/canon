import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EntityHandle } from '../src/core/adapter.ts';
import type { AnySpecAdapter, OracleModuleLike } from '../src/core/adapter-step.ts';
import { checkProgram } from '../src/core/checker.ts';
import { parseCanonConfig } from '../src/core/config.ts';
import { parse } from '../src/core/parser.ts';
import { verifyExamples } from '../src/core/runtime/examples.ts';
import { generateOracleCode } from '../src/targets/ts/emitter.ts';
import { runLawObligations } from '../src/targets/ts/law-obligations-runner.ts';

const TWELVE_ARG_SPEC_BASE = (lawBody: string) => `canon 0.9
area hyd_replay
binds adapter mem = "./mem.ts"::MemAdapter

entity Token bound 3 {
  seq: Int
  var used: Bool
}

state {
  var next_seq: Int = 1
  var approved: Bool = false
}

invariant token_seq_below_next
  because "Every live token sequence number must precede next_seq."
{
  all(t in instances(Token): t.seq < state.next_seq)
}

pub action issue_token() -> Token
  because "Issues a token with the current sequence number and advances next_seq."
{
  let s = state.next_seq
  let t = create Token { seq: s, used: false }
  state.next_seq := s + 1
  return t
}

pub action unlock_exact(
  tok: Token,
  a1: String,
  a2: String,
  a3: String,
  a4: String,
  a5: String,
  a6: String,
  a7: Int,
  a8: Int,
  a9: Int,
  a10: Int,
  a11: Int
) -> Bool
  because "Unlocks only when all 12 magic inputs match."
{
  requires tok.used == false
  requires tok.seq == 1
  requires state.next_seq == 2
  requires a1 == "alpha-magic-1"
  requires a2 == "beta-magic-2"
  requires a3 == "gamma-magic-3"
  requires a4 == "delta-magic-4"
  requires a5 == "epsilon-magic-5"
  requires a6 == "zeta-magic-6"
  requires a7 == 1011
  requires a8 == 2023
  requires a9 == 3037
  requires a10 == 4049
  requires a11 == 5059
  tok.used := true
  state.approved := true
  return true
}

law exact_unlock_holds [reachable]
  because "Exact 12-arg unlock must transition approved cleanly."
{
  ${lawBody}
}

example "given-seeded 12-arg unlock"
  because "Replays exact 12-arg step from given entity and state."
{
  given tok = create Token { seq: 1, used: false }
  given state.next_seq = 2
  step unlock_exact(
    tok,
    "alpha-magic-1",
    "beta-magic-2",
    "gamma-magic-3",
    "delta-magic-4",
    "epsilon-magic-5",
    "zeta-magic-6",
    1011,
    2023,
    3037,
    4049,
    5059
  )
  expect state.approved == true
}
`;

function compileSpec(source: string, skipRuntimeChecks = false) {
  const p = parse(source, 'hyd_replay.canon', { checkFileName: false });
  expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file: 'hyd_replay.canon', ast: p.ast! }], { skipRuntimeChecks });
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return { area: checked.program.areas.get('hyd_replay')!, program: checked.program, diags: checked.diagnostics };
}

async function runWithLiveAdapter(source: string, skipRuntimeChecks = false) {
  const { area, program, diags } = compileSpec(source, skipRuntimeChecks);
  const tmp = mkdtempSync(join(tmpdir(), 'canon-hyd-replay-'));
  try {
    symlinkSync(join(resolve(import.meta.dirname, '..'), 'node_modules'), join(tmp, 'node_modules'));
    const oraclePath = join(tmp, 'hyd_replay.oracle.ts');
    writeFileSync(oraclePath, generateOracleCode(area, program), 'utf8');
    const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
    const cfg = parseCanonConfig('[project]\nspec_version = "0.9"\n[verification]\nfc_runs = 10\nfc_seed = 7\n');

    let hydrateCalls = 0;
    let sawNextSeq2 = false;
    let stepCalls = 0;
    const drv = { tokens: new Map<string, { seq: bigint; used: boolean }>(), nextSeq: 1n, approved: false };

    const adapter: AnySpecAdapter = {
      name: 'mem',
      capabilities: { concurrency: false, hydrate: true, query: false },
      async init() {
        drv.tokens.clear();
        drv.nextSeq = 1n;
        drv.approved = false;
        return drv;
      },
      async hydrate(st, handles) {
        hydrateCalls++;
        drv.tokens.clear();
        const stRec = st as unknown as {
          entities: { Token?: ReadonlyMap<EntityHandle, { seq: bigint; used: boolean }> };
          state: { next_seq: bigint; approved: boolean };
        };
        if (stRec.state.next_seq === 2n) sawNextSeq2 = true;
        drv.nextSeq = stRec.state.next_seq;
        drv.approved = stRec.state.approved;
        for (const [h, row] of stRec.entities.Token ?? []) {
          const rid = `tok-${h.split('#')[1]}`;
          handles.bind(h, rid);
          drv.tokens.set(rid, { seq: row.seq, used: row.used });
        }
        return drv;
      },
      async step(_d, call, handles) {
        const c = call as { action: string; args: { tok: EntityHandle } };
        if (c.action === 'issue_token') {
          const rid = `tok-${drv.nextSeq}`;
          drv.tokens.set(rid, { seq: drv.nextSeq, used: false });
          drv.nextSeq += 1n;
          return { action: 'issue_token', result: handles.created('Token', rid) };
        }
        if (c.action !== 'unlock_exact') throw new Error(`unexpected action ${c.action}`);
        stepCalls++;
        const tok = drv.tokens.get(handles.toReal(c.args.tok));
        if (!tok || tok.used) throw new Error('token unavailable');
        tok.used = true;
        drv.approved = true;
        return { action: 'unlock_exact', result: true };
      },
      async project(_d, handles) {
        const Token = new Map<EntityHandle, { seq: bigint; used: boolean }>();
        for (const [rid, row] of drv.tokens) {
          const h = handles.toSpec('Token', rid);
          if (h !== undefined) Token.set(h, { seq: row.seq, used: row.used });
        }
        return { entities: { Token }, state: { next_seq: drv.nextSeq, approved: drv.approved } };
      },
    };

    const res = await runLawObligations({
      area,
      program,
      config: cfg,
      oracle,
      oraclePath,
      workspaceRoot: tmp,
      boundAdapters: [
        {
          specName: 'mem',
          exportName: 'MemAdapter',
          moduleSpec: './mem.ts',
          endpoint: { kind: 'symbol', name: 'MemAdapter' } as never,
          adapter,
        },
      ],
      cliRuns: 10,
      cliSeed: 7,
    });
    return { res, diags, hydrateCalls, sawNextSeq2, stepCalls };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('hydrateTraces direct step replay for given-rooted examples', () => {
  test('covers both model_only and adapter_observed for a 12-arg given-seeded action with zero W406', async () => {
    const spec = TWELVE_ARG_SPEC_BASE(
      'for any step:\n    (state.approved == false and next(state.approved) == true) implies next(state.approved) == true',
    );
    const { res, diags, hydrateCalls, sawNextSeq2, stepCalls } = await runWithLiveAdapter(spec);
    expect(diags.filter(d => d.code === 'W406')).toEqual([]);
    expect(res.report.summary.failed).toBe(0);
    expect(res.report.summary.budgetExhausted).toBe(0);
    const modelOb = res.outcomes.find(o => o.law === 'exact_unlock_holds' && o.context === 'model_only');
    const adapterOb = res.outcomes.find(o => o.law === 'exact_unlock_holds' && o.context === 'adapter_observed');
    expect(modelOb?.status).toBe('covered');
    expect(modelOb?.stateOrigin).toBe('constructed');
    expect(adapterOb?.status).toBe('covered');
    expect(adapterOb?.stateOrigin).toBe('constructed');
    expect(hydrateCalls).toBeGreaterThan(0);
    expect(sawNextSeq2).toBe(true);
    expect(stepCalls).toBeGreaterThan(0);
  });

  test('catches falsified [reachable] law triggered by a given-rooted 12-arg step with E506', async () => {
    const spec = TWELVE_ARG_SPEC_BASE(
      'for any step:\n    (state.approved == false and next(state.approved) == true) implies state.next_seq == 99',
    );
    const { res } = await runWithLiveAdapter(spec, true);
    const modelOb = res.outcomes.find(o => o.law === 'exact_unlock_holds' && o.context === 'model_only');
    const adapterOb = res.outcomes.find(o => o.law === 'exact_unlock_holds' && o.context === 'adapter_observed');
    expect(modelOb?.status).toBe('failed');
    expect(adapterOb?.status).toBe('failed');
    expect(res.diagnostics.some(d => d.code === 'E506')).toBe(true);
  });
});

const REFUSED_SPEC = (opts: { withGiven: boolean; lawBody: string }) => `canon 0.9
area ref_replay
binds adapter mem = "./mem.ts"::MemAdapter

enum RefErr = bad_code

entity Token bound 3 {
  seq: Int
  var used: Bool
}

state {
  var next_seq: Int = 1
  var approved: Bool = false
}

pub action issue_token() -> Token
  because "Issues a token with the current sequence number and advances next_seq."
{
  let s = state.next_seq
  let t = create Token { seq: s, used: false }
  state.next_seq := s + 1
  return t
}

pub action try_unlock(
  a1: String,
  a2: String,
  a3: String,
  a4: String,
  a5: String,
  a6: String,
  a7: Int,
  a8: Int,
  a9: Int,
  a10: Int,
  a11: Int
) -> Bool ! RefErr
  because "Refuses with bad_code when the hard-to-guess magic tuple matches."
{
  refuse when a1 == "ref-1" and a2 == "ref-2" and a3 == "ref-3" and a4 == "ref-4" and a5 == "ref-5" and a6 == "ref-6" and a7 == 7001 and a8 == 7002 and a9 == 7003 and a10 == 7004 and a11 == 7005 => bad_code
  state.approved := true
  return true
}

law refused_step_law [reachable]
  because "Checks behavior when try_unlock refuses on exact magic arguments."
{
  ${opts.lawBody}
}

example "refused_trace"
  because "Records a passing setup step followed by a refused action step."
{
${opts.withGiven ? '  given tok = create Token { seq: 1, used: false }\n  given state.next_seq = 2\n' : ''}  step issue_token()
  step err(e) = try_unlock("ref-1", "ref-2", "ref-3", "ref-4", "ref-5", "ref-6", 7001, 7002, 7003, 7004, 7005)
  expect e == bad_code
}
`;

function compileRefused(source: string, skipRuntimeChecks = false) {
  const p = parse(source, 'ref_replay.canon', { checkFileName: false });
  expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file: 'ref_replay.canon', ast: p.ast! }], { skipRuntimeChecks });
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return { area: checked.program.areas.get('ref_replay')!, program: checked.program, diags: checked.diagnostics };
}

async function runRefusedWithAdapter(source: string, withHydrate: boolean, skipRuntimeChecks = false) {
  const { area, program, diags } = compileRefused(source, skipRuntimeChecks);
  const tmp = mkdtempSync(join(tmpdir(), 'canon-ref-replay-'));
  try {
    symlinkSync(join(resolve(import.meta.dirname, '..'), 'node_modules'), join(tmp, 'node_modules'));
    const oraclePath = join(tmp, 'ref_replay.oracle.ts');
    writeFileSync(oraclePath, generateOracleCode(area, program), 'utf8');
    const oracle = (await import(pathToFileURL(oraclePath).href)) as OracleModuleLike;
    const cfg = parseCanonConfig('[project]\nspec_version = "0.9"\n[verification]\nfc_runs = 10\nfc_seed = 7\n');

    const drv = { tokens: new Map<string, { seq: bigint; used: boolean }>(), nextSeq: 1n, approved: false };
    const adapter: AnySpecAdapter = {
      name: 'mem',
      capabilities: { concurrency: false, hydrate: withHydrate, query: false },
      async init() {
        drv.tokens.clear();
        drv.nextSeq = 1n;
        drv.approved = false;
        return drv;
      },
      ...(withHydrate
        ? {
            async hydrate(st: unknown, handles: { bind: (h: EntityHandle, rid: string) => void }) {
              drv.tokens.clear();
              const s = st as {
                entities: { Token?: ReadonlyMap<EntityHandle, { seq: bigint; used: boolean }> };
                state: { next_seq: bigint; approved: boolean };
              };
              drv.nextSeq = s.state.next_seq;
              drv.approved = s.state.approved;
              for (const [h, row] of s.entities.Token ?? []) {
                const rid = `tok-${h.split('#')[1]}`;
                handles.bind(h, rid);
                drv.tokens.set(rid, { seq: row.seq, used: row.used });
              }
              return drv;
            },
          }
        : {}),
      async step(_d, call, handles) {
        const c = call as { action: string; args: { a1?: string } };
        if (c.action === 'issue_token') {
          const rid = `tok-${drv.nextSeq}`;
          drv.tokens.set(rid, { seq: drv.nextSeq, used: false });
          drv.nextSeq += 1n;
          return { action: 'issue_token', result: handles.created('Token', rid) };
        }
        if (c.args.a1 === 'ref-1') return { action: 'try_unlock', result: { ok: false, value: 'bad_code' } };
        drv.approved = true;
        return { action: 'try_unlock', result: { ok: true, value: true } };
      },
      async project(_d, handles) {
        const Token = new Map<EntityHandle, { seq: bigint; used: boolean }>();
        for (const [rid, row] of drv.tokens) {
          const h = handles.toSpec('Token', rid);
          if (h !== undefined) Token.set(h, { seq: row.seq, used: row.used });
        }
        return { entities: { Token }, state: { next_seq: drv.nextSeq, approved: drv.approved } };
      },
    };

    const res = await runLawObligations({
      area,
      program,
      config: cfg,
      oracle,
      oraclePath,
      workspaceRoot: tmp,
      boundAdapters: [
        {
          specName: 'mem',
          exportName: 'MemAdapter',
          moduleSpec: './mem.ts',
          endpoint: { kind: 'symbol', name: 'MemAdapter' } as never,
          adapter,
        },
      ],
      cliRuns: 10,
      cliSeed: 7,
    });
    return { res, diags };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe('refused action steps preserved in example seed traces', () => {
  const REF_OK_LAW = 'for any step -> res:\n    res == err(bad_code) implies next(state.approved) == state.approved';
  const REF_BAD_LAW = 'for any step -> res:\n    res == err(bad_code) implies next(state.approved) == true';

  test('verifyExamples records both ok and refused steps while keeping validStates/reachableStates ok-only', () => {
    for (const withGiven of [false, true]) {
      const { area, program } = compileRefused(REFUSED_SPEC({ withGiven, lawBody: REF_OK_LAW }));
      const diags: ReturnType<typeof compileRefused>['diags'][number][] = [];
      const seeds = verifyExamples(area, program, diags);
      expect(diags.filter(d => d.severity === 'error')).toEqual([]);
      if (!withGiven) {
        expect(seeds.exampleActionTraces).toHaveLength(1);
        expect(seeds.exampleActionTraces![0]!.map(s => s.action)).toEqual(['issue_token', 'try_unlock']);
        expect(seeds.s0ReachableStates).toHaveLength(1);
        expect(seeds.allValidStates).toHaveLength(2);
      } else {
        expect(seeds.customSetupExamples).toHaveLength(1);
        expect(seeds.customSetupExamples![0]!.steps.map(s => s.action)).toEqual(['issue_token', 'try_unlock']);
        expect(seeds.customSetupExamples![0]!.reachedStates).toHaveLength(1);
        expect(seeds.allValidStates).toHaveLength(2);
      }
    }
  });

  test('covers init()-rooted refused step law for model_only and adapter_observed with stateOrigin reached', async () => {
    const { res, diags } = await runRefusedWithAdapter(REFUSED_SPEC({ withGiven: false, lawBody: REF_OK_LAW }), false);
    expect(diags.filter(d => d.code === 'W406')).toEqual([]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(res.report.summary.failed).toBe(0);
    expect(res.report.summary.budgetExhausted).toBe(0);
    for (const ctx of ['model_only', 'adapter_observed'] as const) {
      const ob = res.outcomes.find(o => o.law === 'refused_step_law' && o.context === ctx);
      expect(ob?.status).toBe('covered');
      expect(ob?.guardHits).toBeGreaterThanOrEqual(1);
      expect(ob?.stateOrigin).toBe('reached');
    }
  });

  test('covers given-rooted refused step law for model_only and adapter_observed (hydrate) with stateOrigin constructed', async () => {
    const { res, diags } = await runRefusedWithAdapter(REFUSED_SPEC({ withGiven: true, lawBody: REF_OK_LAW }), true);
    expect(diags.filter(d => d.code === 'W406')).toEqual([]);
    expect(res.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(res.report.summary.failed).toBe(0);
    expect(res.report.summary.budgetExhausted).toBe(0);
    for (const ctx of ['model_only', 'adapter_observed'] as const) {
      const ob = res.outcomes.find(o => o.law === 'refused_step_law' && o.context === ctx);
      expect(ob?.status).toBe('covered');
      expect(ob?.guardHits).toBeGreaterThanOrEqual(1);
      expect(ob?.stateOrigin).toBe('constructed');
    }
  });

  test('catches falsified refused-step [reachable] law with status failed and E506', async () => {
    const { res } = await runRefusedWithAdapter(REFUSED_SPEC({ withGiven: false, lawBody: REF_BAD_LAW }), false, true);
    const modelOb = res.outcomes.find(o => o.law === 'refused_step_law' && o.context === 'model_only');
    expect(modelOb?.status).toBe('failed');
    expect(res.report.summary.failed).toBeGreaterThanOrEqual(1);
    expect(res.diagnostics.some(d => d.code === 'E506')).toBe(true);
  });
});
