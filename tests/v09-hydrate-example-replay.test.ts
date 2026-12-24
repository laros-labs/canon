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
