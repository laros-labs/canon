import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkProgram,
  createDefaultVerificationBackendRegistry,
  createZ3VerificationBackend,
  escalateAreaObligationsWithPortfolio,
  extractAreaLawObligations,
  getOrLowerArea,
  parse,
  runPureLawPortfolio,
  type ObligationOutcome,
} from '../src/core/index.ts';
import { encodeView2SafetySmt, verifyView2SafetyWithSmt } from '../src/core/smt/view-ni.ts';
import type { SmtRawResult, SmtSolverExecutor } from '../src/core/smt/types.ts';
import { makeWitnessVerdict } from '../src/core/verification/types.ts';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');

function parseAndCheck(src: string, file = 'specs/test_area.canon') {
  const p = parse(src, file, { checkFileName: false });
  expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file, ast: p.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked;
}

function makeMockExecutor(fn: (smt: string, timeoutMs: number) => SmtRawResult): SmtSolverExecutor {
  return {
    id: 'mock-z3',
    async solve(smt, timeoutMs) {
      return fn(smt, timeoutMs);
    },
  };
}

function withTempWorkspace(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'canon-rc-t1-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(resolve(abs, '..'), { recursive: true });
      writeFileSync(abs, content, 'utf8');
    }
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runCanon(args: readonly string[], cwd: string) {
  return spawnSync('bun', [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
}

describe('RC-01 — CLI pure-law solver escalation independent of --coverage-report and outcomes.length', () => {
  test('live CLI catches unguarded pure law needle (x = 123456) on cold/warm caches, --coverage-report on/off, and --json/text', () => {
    const spec = `canon 1.0
area live_wasm_sat
law live_wasm_sat [pure]
  because "Unbounded integer needle missed by random sampling."
{
  for any x: Int: x * 3 + 7 != 370375
}
`;
    withTempWorkspace(
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 20\n`,
        'specs/live_wasm_sat.canon': spec,
      },
      dir => {
        // 1. Cold cache, --coverage-report OFF, --json
        const coldNoCov = runCanon(['test', '--solver', 'z3', '--json', '--in-process'], dir);
        expect(coldNoCov.status, `${coldNoCov.stdout}\n${coldNoCov.stderr}`).toBe(1);
        const coldJson = JSON.parse(coldNoCov.stdout) as { ok: boolean; diagnostics: Array<{ code: string; message: string }> };
        expect(coldJson.ok).toBe(false);
        expect(coldJson.diagnostics.some(d => d.code === 'E506' && d.message.includes('x = 123456'))).toBe(true);

        // 2. Warm cache, --coverage-report OFF, human text
        const warmText = runCanon(['test', '--solver', 'z3', '--in-process'], dir);
        expect(warmText.status, `${warmText.stdout}\n${warmText.stderr}`).toBe(1);
        const combinedText = `${warmText.stdout}\n${warmText.stderr}`;
        expect(combinedText).toContain('E506');
        expect(combinedText).toContain('x = 123456');

        // 3. --coverage-report ON, --json
        const withCov = runCanon(['test', '--solver', 'z3', '--coverage-report', '--json', '--in-process'], dir);
        expect(withCov.status, `${withCov.stdout}\n${withCov.stderr}`).toBe(1);
        const covJson = JSON.parse(withCov.stdout) as { ok: boolean; diagnostics: Array<{ code: string; message: string }> };
        expect(covJson.ok).toBe(false);
        expect(covJson.diagnostics.some(d => d.code === 'E506' && d.message.includes('x = 123456'))).toBe(true);
      },
    );
  });

  test('true pure law passes under --solver z3, while unsupported fragments and timeouts never claim proof', async () => {
    const trueSpec = `canon 1.0
area pure_ok
law add_comm [pure]
  because "Integer addition commutes."
{
  for any a, b: Int: a + b == b + a
}
`;
    withTempWorkspace(
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 20\n`,
        'specs/pure_ok.canon': trueSpec,
      },
      dir => {
        const res = runCanon(['test', '--solver', 'z3', '--json', '--in-process'], dir);
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        const body = JSON.parse(res.stdout) as { ok: boolean; diagnostics: Array<{ code: string }> };
        expect(body.ok).toBe(true);
        expect(body.diagnostics).toEqual([]);
      },
    );

    // Unsupported fragment (List) and solver timeout never claim proof (provedUnbounded === false)
    const unsupChecked = parseAndCheck(`canon 1.0
area pure_unsup
law list_len [pure]
  because "List length is non-negative."
{
  for any xs: List<Int>: len(xs) >= 0
}
`);
    const unsupArea = unsupChecked.program.areas.get('pure_unsup')!;
    const unsupLaw = getOrLowerArea(unsupArea, unsupChecked.program).laws[0]!;
    const z3Timeout = createZ3VerificationBackend(makeMockExecutor(() => ({ status: 'timeout', elapsedMs: 500 })));
    const reg = createDefaultVerificationBackendRegistry().register(z3Timeout);

    const unsupRes = await runPureLawPortfolio({
      law: unsupLaw,
      area: unsupArea,
      program: unsupChecked.program,
      registry: reg,
      preferredSolverId: z3Timeout.id,
    });
    expect(unsupRes.verdict.kind).toBe('unknown');
    expect(unsupRes.provedUnbounded).toBe(false);
    expect(unsupRes.diagnostics).toEqual([]);

    const timeoutChecked = parseAndCheck(`canon 1.0
area pure_timeout
law int_prop [pure]
  because "Unbounded int check."
{
  for any x: Int: x + 1 > x
}
`);
    const tArea = timeoutChecked.program.areas.get('pure_timeout')!;
    const tLaw = getOrLowerArea(tArea, timeoutChecked.program).laws[0]!;
    const tRes = await runPureLawPortfolio({
      law: tLaw,
      area: tArea,
      program: timeoutChecked.program,
      registry: reg,
      preferredSolverId: z3Timeout.id,
    });
    expect(tRes.verdict.kind).toBe('unknown');
    expect(tRes.provedUnbounded).toBe(false);
    expect(tRes.diagnostics.some(d => d.code === 'W308')).toBe(true);
    expect(tRes.diagnostics.some(d => d.code === 'E506')).toBe(false);
  });
});

describe('RC-02 — View 2-safety trust-boundary replay rejects spurious witnesses', () => {
  test('rejects malformed models, out-of-domain values, non-low-equivalent worlds, and authorization/declassify mismatches', async () => {
    const checked = parseAndCheck(`canon 1.0
area view_trust
type PosInt = Int(min: 0)
record Account { id: PosInt, balance: Int, secret_pin: Int }
rule bucket(n: Int) -> Int because "Coarse bucket." = if n >= 100 then 1 else 0
pub view SafeAccount of Account for (is_admin: Bool)
  because "Safe projection with declassify."
{
  keep id
  redact balance when is_admin
  drop secret_pin
  compute tier: Int because "Coarse bucket." = bucket(declassify(self.balance))
}
`);
    const area = checked.program.areas.get('view_trust')!;
    const view = getOrLowerArea(area, checked.program).views![0]!;

    // 1. Out-of-domain refined int (id = -5 violates PosInt min: 0) -> rejected
    const badDomain = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 (- 5)) (w1_balance_2 50) (w1_secret_pin_3 1) (w2_id_4 (- 5)) (w2_balance_5 50) (w2_secret_pin_6 2) (vp_is_admin_7 false))',
        elapsedMs: 1,
      })),
    });
    expect(badDomain.verdict.kind).toBe('unknown');
    expect(badDomain.diagnostics).toEqual([]);

    // 2. Non-low-equivalent kept field (w1.id=1 != w2.id=2) -> rejected even though outputs differ!
    const badKept = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 1) (w1_balance_2 50) (w1_secret_pin_3 1) (w2_id_4 2) (w2_balance_5 50) (w2_secret_pin_6 1) (vp_is_admin_7 false))',
        elapsedMs: 1,
      })),
    });
    expect(badKept.verdict.kind).toBe('unknown');
    expect(badKept.diagnostics).toEqual([]);

    // 3. Changed authorization: is_admin = true with differing balance violates low-equivalence of authorized redact field -> rejected!
    const badAuth = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 1) (w1_balance_2 50) (w1_secret_pin_3 1) (w2_id_4 1) (w2_balance_5 200) (w2_secret_pin_6 1) (vp_is_admin_7 true))',
        elapsedMs: 1,
      })),
    });
    expect(badAuth.verdict.kind).toBe('unknown');
    expect(badAuth.diagnostics).toEqual([]);

    // 4. Violated declassify low-equivalence (is_admin = false, w1.balance=50 != w2.balance=200 violates declassify(self.balance) eq) -> rejected!
    const badDeclassify = await verifyView2SafetyWithSmt({
      view,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText: '((w1_id_1 1) (w1_balance_2 50) (w1_secret_pin_3 1) (w2_id_4 1) (w2_balance_5 200) (w2_secret_pin_6 1) (vp_is_admin_7 false))',
        elapsedMs: 1,
      })),
    });
    expect(badDeclassify.verdict.kind).toBe('unknown');
    expect(badDeclassify.diagnostics).toEqual([]);
  });

  test('validates nested views in SMT encoding and Core projection replay (rejects spurious, catches genuine leak)', async () => {
    const src = `canon 1.0
area nested_views
record Inner { tag: Int, val: Int, pin: Int }
record Outer { id: Int, inner: Inner }
pub view SafeInner of Inner
  because "Hides inner pin."
{
  keep tag
  keep val
  drop pin
}
pub view SafeOuter of Outer for (is_admin: Bool)
  because "Projects inner safely."
{
  keep id
  redact inner as SafeInner when is_admin => SafeInner(self.inner) else SafeInner(self.inner)
}
pub view LeakyInner of Inner
  because "Leaks inner pin via redact guard."
{
  keep tag
  redact val when self.pin > 50
  drop pin
}
pub view LeakyOuter of Outer for (is_admin: Bool)
  because "Projects leaky inner."
{
  keep id
  redact inner as LeakyInner when is_admin => LeakyInner(self.inner) else LeakyInner(self.inner)
}
`;
    const p = parse(src, 'specs/nested_views.canon', { checkFileName: false });
    expect(p.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    const checked = checkProgram([{ file: 'specs/nested_views.canon', ast: p.ast! }]);
    const area = checked.program.areas.get('nested_views')!;
    const views = getOrLowerArea(area, checked.program).views!;
    const safeOuter = views.find(v => v.name === 'SafeOuter')!;
    const leakyOuter = views.find(v => v.name === 'LeakyOuter')!;

    expect(encodeView2SafetySmt(safeOuter, area, checked.program).supported).toBe(true);
    // Spurious SAT differing only on dropped inner.pin projects identically -> rejected!
    const safeSpurious = await verifyView2SafetyWithSmt({
      view: safeOuter,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText:
          '((w1_id_1 1) (w1_inner_tag_2 7) (w1_inner_val_3 100) (w1_inner_pin_4 10) (w2_id_5 1) (w2_inner_tag_6 7) (w2_inner_val_7 100) (w2_inner_pin_8 99) (vp_is_admin_9 false))',
        elapsedMs: 1,
      })),
    });
    expect(safeSpurious.verdict.kind).toBe('unknown');
    expect(safeSpurious.diagnostics).toEqual([]);

    // Genuine nested leak: inner.pin 10 vs 99 flips LeakyInner redact guard -> confirmed E352!
    const leakyConfirmed = await verifyView2SafetyWithSmt({
      view: leakyOuter,
      area,
      program: checked.program,
      executor: makeMockExecutor(() => ({
        status: 'sat',
        modelText:
          '((w1_id_1 1) (w1_inner_tag_2 7) (w1_inner_val_3 100) (w1_inner_pin_4 10) (w2_id_5 1) (w2_inner_tag_6 7) (w2_inner_val_7 100) (w2_inner_pin_8 99) (vp_is_admin_9 false))',
        elapsedMs: 1,
      })),
    });
    expect(leakyConfirmed.verdict.kind).toBe('witness');
    expect(leakyConfirmed.diagnostics.some(d => d.code === 'E352')).toBe(true);
  });
});

describe('RC-07 — Solver witness clears contradictory native evidence, conjuncts, and stale W406', () => {
  test('portfolio clears stale message/conjuncts on covered transition and never increments guardHits on rejected witness', async () => {
    const checked = parseAndCheck(`canon 1.0
area guard_ev
law rare_guard [pure]
  because "Rare guard covered by solver."
{
  for any x: Int: (x == 123456) implies (x > 0)
}
`);
    const area = checked.program.areas.get('guard_ev')!;
    const obs = extractAreaLawObligations(area, checked.program);
    expect(obs.length).toBe(1);
    const ob = obs[0]!;
    const nativeExhausted: ObligationOutcome = {
      obligationId: ob.id,
      area: ob.area,
      law: ob.law,
      mode: ob.mode,
      context: ob.context,
      status: 'budget_exhausted',
      guardFingerprint: ob.guardFingerprint,
      guardHits: 0,
      attempts: 100,
      message: 'No qualifying witness found within 100 attempts.',
      replayHint: 'Try increasing runs.',
      conjuncts: [{ text: 'x == 123456', span: ob.conjuncts[0]!.span, hits: 0, evals: 100, status: 'always_false' }],
    };

    // 1. Rejected / spurious witness MUST NOT increment guardHits!
    const badSolverReg = createDefaultVerificationBackendRegistry().register({
      id: 'bad-solver',
      capabilities: ['solve_guard'],
      async verify() {
        return makeWitnessVerdict('bad-solver', { kind: 'ir_binding', bindings: { x: { kind: 'int', value: 7n } } });
      },
    });
    const rejRes = await escalateAreaObligationsWithPortfolio(obs, [nativeExhausted], area, checked.program, {
      registry: badSolverReg,
      preferredSolverId: 'bad-solver',
    });
    expect(rejRes.outcomes[0]!.status).toBe('budget_exhausted');
    expect(rejRes.outcomes[0]!.guardHits).toBe(0);

    // 2. Valid witness transitions to covered and clears stale message, replayHint, and 0-hit conjuncts!
    const goodSolverReg = createDefaultVerificationBackendRegistry().register({
      id: 'good-solver',
      capabilities: ['solve_guard'],
      async verify() {
        return makeWitnessVerdict('good-solver', { kind: 'ir_binding', bindings: { x: { kind: 'int', value: 123456n } } });
      },
    });
    const covRes = await escalateAreaObligationsWithPortfolio(obs, [nativeExhausted], area, checked.program, {
      registry: goodSolverReg,
      preferredSolverId: 'good-solver',
    });
    const out = covRes.outcomes[0]!;
    expect(out.status).toBe('covered');
    expect(out.guardHits).toBeGreaterThanOrEqual(1);
    expect(out.message).not.toContain('No qualifying witness found');
    expect(out.message).toContain('good-solver');
    expect(out.conjuncts).toBeUndefined();
    expect(out.replayHint).toBeUndefined();
  });

  test('live CLI guard probe shows status covered without contradictory message, conjuncts, or stale W406', () => {
    const spec = `canon 1.0
area guard
law rare_guard [pure]
  because "Rare guard covered by Z3."
{
  for any x: Int: (x * 3 + 7 == 370375) implies (x > 0)
}
`;
    withTempWorkspace(
      {
        'canon.toml': `[project]\nspecs_dir = "specs"\n[verification]\nfc_runs = 20\n`,
        'specs/guard.canon': spec,
      },
      dir => {
        const res = runCanon(['test', '--solver', 'z3', '--coverage-report', '--json', '--in-process'], dir);
        expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
        const body = JSON.parse(res.stdout) as {
          ok: boolean;
          diagnostics: Array<{ code: string; message: string }>;
          coverageReport?: {
            summary: { covered: number; budgetExhausted: number };
            obligations: Array<{ status: string; guardHits: number; message?: string; conjuncts?: unknown }>;
          };
        };
        expect(body.ok).toBe(true);
        expect(body.diagnostics.some(d => d.code === 'W406')).toBe(false);
        expect(body.coverageReport?.summary.covered).toBe(1);
        expect(body.coverageReport?.summary.budgetExhausted).toBe(0);
        const ob = body.coverageReport!.obligations[0]!;
        expect(ob.status).toBe('covered');
        expect(ob.guardHits).toBeGreaterThanOrEqual(1);
        expect(ob.message ?? '').not.toContain('No qualifying witness found');
        expect(ob.conjuncts).toBeUndefined();
      },
    );
  });
});
