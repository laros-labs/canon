import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { CanonConfigError, parseCanonConfig, resolveEffectiveFcRuns } from '../src/core/index.ts';
import { PY_RUNNER_ADAPTER_SCRIPT } from '../src/targets/python/py-runner-adapter.ts';
import { PY_RUNNER_CONCURRENCY_SCRIPT } from '../src/targets/python/py-runner-concurrency.ts';
import { PY_RUNNER_EXTRA_SCRIPT } from '../src/targets/python/py-runner-extra.ts';

const ROOT = resolve(import.meta.dirname, '..');
const CLI_DIST = join(ROOT, 'dist/cli/bin.js');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-ux-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

describe('0.8.9 Workstream C — canon test UX (per-area fc_runs, progress, hygiene separation)', () => {
  test('parses [verification.areas.<area>].fc_runs, rejects invalid values & runs alias, and resolves precedence', () => {
    const cfg = parseCanonConfig(`[project]
spec_version = "1.0"
specs_dir = "specs"

[verification]
fc_runs = 150

[verification.areas.recall]
fc_runs = 25

[verification.adapters.live_recall]
fc_runs = 10
`);
    expect(cfg.verification.fc_runs).toBe(150);
    expect(cfg.verification.areas.recall?.fc_runs).toBe(25);
    expect(cfg.verification.adapters.live_recall?.fc_runs).toBe(10);

    // Precedence: CLI --runs > adapter fc_runs > area fc_runs > global fc_runs > capDefault
    expect(resolveEffectiveFcRuns({ cliRuns: 4, verification: cfg.verification, areaName: 'recall', adapterNames: ['live_recall'] })).toBe(
      4,
    );
    expect(resolveEffectiveFcRuns({ verification: cfg.verification, areaName: 'recall', adapterNames: ['live_recall'] })).toBe(10);
    expect(resolveEffectiveFcRuns({ verification: cfg.verification, areaName: 'recall', adapterNames: ['other_ad'] })).toBe(25);
    expect(resolveEffectiveFcRuns({ verification: cfg.verification, areaName: 'fast', adapterNames: ['other_ad'] })).toBe(150);
    expect(resolveEffectiveFcRuns({ verification: cfg.verification, areaName: 'fast', capDefault: 25 })).toBe(25);
    expect(resolveEffectiveFcRuns({ verification: cfg.verification, areaName: 'recall', capDefault: 25 })).toBe(25);

    expect(() => parseCanonConfig(`[project]\nspec_version = "1.0"\n[verification.areas.recall]\nruns = 25\n`)).toThrow(CanonConfigError);
    expect(() => parseCanonConfig(`[project]\nspec_version = "1.0"\n[verification.areas.recall]\nfc_runs = 0\n`)).toThrow(CanonConfigError);
  });

  test('Python runner scripts enforce cli_runs > adapter fc_runs > area fc_runs > global fc_runs', () => {
    expect(PY_RUNNER_EXTRA_SCRIPT).toContain('ar.get("fc_runs", ver["fc_runs"])');
    expect(PY_RUNNER_EXTRA_SCRIPT).toContain(
      'int(ver["cli_runs"]) if ver.get("cli_runs") is not None else int(ov.get("fc_runs", ar.get("fc_runs", ver["fc_runs"])))',
    );
    expect(PY_RUNNER_ADAPTER_SCRIPT).toContain('_ad_runs_seed(ver, area, ad.name, ad_cfg["name"])');
    expect(PY_RUNNER_CONCURRENCY_SCRIPT).toContain('default_conc = int(area_ov["fc_runs"])');
    expect(PY_RUNNER_CONCURRENCY_SCRIPT).toContain('scheduler_runs = int(cli_runs) if cli_runs is not None');
  });

  test('per-area fc_runs, stderr streaming progress (--json suppression), and W514/W515 separation end-to-end', () => {
    const longFile = `${Array.from({ length: 45 }, (_, i) => `export const line_${i} = ${i};`).join('\n')}\n`;
    const ws = makeWs('ux-e2e', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[hygiene]
max_code_lines = 10

[verification]
fc_runs = 12

[verification.areas.slow_area]
fc_runs = 3
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/slow_area.canon': `canon 1.0
area slow_area
  owns code "src/slow/"
  binds adapter mem = "../tests/slow.adapter.ts"::slowAdapter

state {
  count: Int = 0
}

action bump() -> Int
  because "Increments count."
{
  state.count := state.count + 1
  return next(state.count)
}

law always_nonneg [reachable]
  because "Count stays >= 0."
{
  state.count >= 0
}

example "bump works"
  because "Checks initial bump."
{
  step r = bump()
  expect r == 1
}
`,
      'specs/fast_area.canon': `canon 1.0
area fast_area
  owns code "src/fast/"
  binds adapter mem = "../tests/fast.adapter.ts"::fastAdapter

state {
  ticks: Int = 0
}

action tick() -> Int
  because "Increments ticks."
{
  state.ticks := state.ticks + 1
  return next(state.ticks)
}

law vacuous_ticks [reachable]
  because "Exercises W406 survival during canon test."
{
  state.ticks > 99999 implies state.ticks > 0
}

example "tick works"
  because "Checks initial tick."
{
  step r = tick()
  expect r == 1
}
`,
      'src/slow/mod.ts': longFile,
      'src/fast/mod.ts': `export const ok = 1;\n`,
      'tests/slow.adapter.ts': `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export const slowAdapter = {
  name: 'mem',
  async init(_a: unknown, _h: unknown, _i: unknown) {
    appendFileSync(join(process.cwd(), 'slow-runs.log'), '1\\n');
    return { n: 0 };
  },
  async step(d: { n: number }, call: { action: string }) {
    if (call.action === 'bump') { d.n += 1; return { action: 'bump', result: d.n }; }
    return { action: call.action, result: 0 };
  },
};
`,
      'tests/fast.adapter.ts': `import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
export const fastAdapter = {
  name: 'mem',
  async init(_a: unknown, _h: unknown, _i: unknown) {
    appendFileSync(join(process.cwd(), 'fast-runs.log'), '1\\n');
    return { t: 0 };
  },
  async step(d: { t: number }, call: { action: string }) {
    if (call.action === 'tick') { d.t += 1; return { action: 'tick', result: d.t }; }
    return { action: call.action, result: 0 };
  },
};
`,
    });

    // 1. canon check emits W514 for src/slow/mod.ts (>10 lines)
    const chk = spawnSync(process.execPath, [CLI_DIST, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
    expect({ status: chk.status, out: chk.stdout, err: chk.stderr }).toMatchObject({ status: 0 });
    const chkDiags = JSON.parse(chk.stdout) as { code: string; file: string }[];
    expect(chkDiags.some(d => d.code === 'W514' && d.file === 'src/slow/mod.ts')).toBe(true);

    // 2. canon test uses area fc_runs (3 vs 12), streams progress on stderr, suppresses W514, keeps W406
    const tst = spawnSync(process.execPath, [CLI_DIST, 'test'], {
      cwd: ws,
      encoding: 'utf8',
      env: { ...process.env, CANON_PROGRESS_MIN_MS: '0' },
    });
    expect({ status: tst.status, err: tst.stderr }).toMatchObject({ status: 0 });
    const slowCount = readFileSync(join(ws, 'slow-runs.log'), 'utf8').trim().split('\n').length;
    const fastCount = readFileSync(join(ws, 'fast-runs.log'), 'utf8').trim().split('\n').length;
    expect(slowCount).toBe(3);
    expect(fastCount).toBe(12);
    expect(tst.stderr).toContain('slow_area / mem');
    expect(tst.stderr).toContain('[1/3] ok (');
    expect(tst.stderr).toContain('fast_area / mem');
    expect(tst.stderr).toContain('[1/12] ok (');
    expect(tst.stderr).toContain('W406');
    expect(tst.stderr).not.toContain('W514');
    expect(tst.stdout).not.toContain('slow_area / mem');

    // 3. --json + --runs 2 overrides both areas and emits clean JSON without progress noise
    writeFileSync(join(ws, 'slow-runs.log'), '', 'utf8');
    writeFileSync(join(ws, 'fast-runs.log'), '', 'utf8');
    const jsonTst = spawnSync(process.execPath, [CLI_DIST, 'test', '--json', '--runs', '2'], {
      cwd: ws,
      encoding: 'utf8',
      env: { ...process.env, CANON_PROGRESS_MIN_MS: '0' },
    });
    expect(jsonTst.status).toBe(0);
    expect(jsonTst.stderr).not.toContain('[1/2] ok');
    const jsonDiags = (JSON.parse(jsonTst.stdout) as { diagnostics: { code: string }[] }).diagnostics;
    expect(jsonDiags.some(d => d.code === 'W406')).toBe(true);
    expect(jsonDiags.some(d => d.code === 'W514' || d.code === 'W515')).toBe(false);
    expect(readFileSync(join(ws, 'slow-runs.log'), 'utf8').trim().split('\n').length).toBe(2);
    expect(readFileSync(join(ws, 'fast-runs.log'), 'utf8').trim().split('\n').length).toBe(2);
  });
});
