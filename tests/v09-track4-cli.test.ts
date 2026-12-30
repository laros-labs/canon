import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  BUDGET_EXHAUSTED_NOTE,
  collectCodegenOutputDirs,
  GENERATED_LOCK_REL_PATH,
  parseCanonConfig,
  parseGeneratedLock,
  serializeCoverageWitnessJson,
} from '../src/core/index.ts';
import { buildCodegenTargetOptions, isRoutedCodegenTarget, splitCheckAndCodegenTargets } from '../src/cli/codegen-check.ts';
import { resolveCliCodegenTarget } from '../src/cli/target-resolve.ts';
import { subcommandUsage } from '../src/cli/usage.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempWorkspace(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v09-track4-cli-'));
  TEMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(args: readonly string[], cwd: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const proc = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8' });
  return { status: proc.status ?? -1, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
}

function runGit(args: readonly string[], cwd: string): void {
  const proc = spawnSync('git', [...args], { cwd, encoding: 'utf8' });
  if (proc.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${proc.status}): ${proc.stderr}`);
  }
}

function initGitRepo(dir: string): void {
  runGit(['init'], dir);
  runGit(['config', 'user.name', 'Test User'], dir);
  runGit(['config', 'user.email', 'test@example.com'], dir);
  runGit(['add', '.'], dir);
  runGit(['commit', '-m', 'base'], dir);
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('Canon 0.9 Track 4 — Option A [codegen.ts] / [codegen.python] adapter manifest & routing', () => {
  test('parses empty ts/python adapter feature configs and rejects legacy tables', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.ts]
features = ["adapter"]
[codegen.python]
features = ["adapter"]
`);
    expect(cfg.codegen.ts?.features).toEqual(['adapter']);
    expect(cfg.codegen.python?.features).toEqual(['adapter']);
    expect(parseCanonConfig(`[codegen.ts_adapter]\nout_dir = "adapters/ts"`).codegen.custom?.ts_adapter).toEqual({ out_dir: 'adapters/ts' });
    expect(parseCanonConfig(`[codegen.py_adapter]\nout_dir = "adapters/py"`).codegen.custom?.py_adapter).toEqual({ out_dir: 'adapters/py' });
  });

  test('parses full adapter codegen configs and collects output directories', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
gen_dir = "generated"

[codegen.ts]
features = ["adapter"]
out_dir = "tests/adapters/ts"
exports = "pub_only"
adapter_file_suffix = ".harness.canon.ts"
int = "bigint"
bigint_types = ["Cents"]
bigint_areas = ["ledger"]
[codegen.ts.areas]
billing = "tests/adapters/billing"
[codegen.ts.imports]
billing = "./billing"

[codegen.python]
features = ["adapter"]
out_dir = "tests/adapters/py"
exports = "pub_only"
adapter_file_suffix = "_harness_canon.py"
[codegen.python.areas]
billing = "tests/adapters/py_billing"
`);
    expect(cfg.codegen.ts?.out_dir).toBe('tests/adapters/ts');
    expect(cfg.codegen.ts?.exports).toBe('pub_only');
    expect(cfg.codegen.ts?.adapter_file_suffix).toBe('.harness.canon.ts');
    expect(cfg.codegen.ts?.int).toBe('bigint');
    expect(cfg.codegen.python?.out_dir).toBe('tests/adapters/py');
    expect(cfg.codegen.python?.exports).toBe('pub_only');
    expect(cfg.codegen.python?.adapter_file_suffix).toBe('_harness_canon.py');

    expect(collectCodegenOutputDirs(cfg)).toEqual([
      'generated',
      'tests/adapters/billing',
      'tests/adapters/py',
      'tests/adapters/py_billing',
      'tests/adapters/ts',
    ]);

    const opts = buildCodegenTargetOptions(cfg, false);
    expect(isRoutedCodegenTarget('ts', opts, false)).toBe(true);
    expect(isRoutedCodegenTarget('python', opts, false)).toBe(true);
    expect(isRoutedCodegenTarget('ts', buildCodegenTargetOptions(cfg, true), true)).toBe(false);
  });

  test('rejects unknown keys and invalid adapter_file_suffix values', () => {
    expect(() =>
      parseCanonConfig(`
[codegen.ts]
bogus = true
`),
    ).toThrow(/unknown canon\.toml key/i);
    expect(() =>
      parseCanonConfig(`
[codegen.ts]
adapter_file_suffix = "bad.js"
`),
    ).toThrow(/file_suffix/i);
    expect(() =>
      parseCanonConfig(`
[codegen.python]
adapter_file_suffix = ".adapter.py"
`),
    ).toThrow(/file_suffix/i);
  });

  test('rejects legacy ts-adapter/py-adapter aliases and documents Option A flags', () => {
    for (const legacy of ['ts-adapter', 'adapter', 'ts-adapter-factory', 'py-adapter', 'python-adapter', 'py-adapter-factory']) {
      const res = resolveCliCodegenTarget(legacy);
      expect(res.ok).toBe(false);
      expect(res.resolution).toBe('res_unknown');
    }

    const split = splitCheckAndCodegenTargets(['ts', 'python'], true);
    expect(split.ok).toBe(true);
    if (split.ok) {
      expect(split.skipTargetAnalysis).toBe(false);
      expect(split.analyzerTargets).toEqual(['ts', 'python']);
    }
    expect(splitCheckAndCodegenTargets(['ts-adapter'], false).ok).toBe(false);

    expect(subcommandUsage('codegen')).toContain('--features');
    expect(subcommandUsage('test')).toContain('--coverage-report');
    expect(subcommandUsage('test')).toContain('--witness-cache');
    expect(subcommandUsage('test')).toContain('--no-witness-cache');
  });
});

describe('Canon 0.9 Track 4 — E2E codegen for ts/python adapter feature', () => {
  test('generates .adapter.canon.ts and _adapter_canon.py, updates lockfile, and validates freshness', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"

[codegen.ts]
features = ["adapter"]
out_dir = "adapters/ts"

[codegen.python]
features = ["adapter"]
out_dir = "adapters/py"
`,
      'specs/counter.canon': `canon 1.0

area counter

state {
  var count: Int = 0
}

pub action inc(delta: Int) -> Int
  because "Increment counter."
{
  requires delta > 0
  state.count := state.count + delta
  return state.count
}

query current() -> Int
  because "Read current count."
{
  return state.count
}
`,
    });

    const gen = runCli(['codegen', '--target', 'ts,python', '--features', 'adapter'], ws);
    expect(gen.status, gen.stderr).toBe(0);

    const tsOut = join(ws, 'adapters/ts/counter.adapter.canon.ts');
    const pyOut = join(ws, 'adapters/py/counter_adapter_canon.py');
    expect(existsSync(tsOut)).toBe(true);
    expect(existsSync(pyOut)).toBe(true);

    const lock = parseGeneratedLock(readFileSync(join(ws, GENERATED_LOCK_REL_PATH), 'utf8'));
    expect(lock).not.toBeNull();
    expect(lock?.targets['ts']?.['adapters/ts/counter.adapter.canon.ts']).toBeDefined();
    expect(lock?.targets['python']?.['adapters/py/counter_adapter_canon.py']).toBeDefined();

    const checkCodegenFlag = runCli(['codegen', '--target', 'ts,python', '--features', 'adapter', '--check'], ws);
    expect(checkCodegenFlag.status, checkCodegenFlag.stderr).toBe(0);

    const checkFresh = runCli(['check', '--codegen'], ws);
    expect(checkFresh.status, checkFresh.stderr).toBe(0);

    writeFileSync(tsOut, '// tampered\n', 'utf8');
    const checkStale = runCli(['check', '--codegen', '--json'], ws);
    expect(checkStale.status).toBe(1);
    expect(checkStale.stdout).toContain('E523');
  });
});

describe('Canon 0.9 Track 4 — E2E canon test coverage report & witness cache flags', () => {
  test('rejects combining --witness-cache and --no-witness-cache with exit 2', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/math.canon': `canon 1.0
area math
pub rule add_one(x: Int) -> Int
  because "Add one."
  = x + 1
`,
    });
    const res = runCli(['test', '--witness-cache', 'cache', '--no-witness-cache'], ws);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--witness-cache');
    expect(res.stderr).toContain('--no-witness-cache');
  });

  test('emits coverageReport in --json, prints human report, and honors --witness-cache vs --no-witness-cache', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/thresholds.canon': `canon 1.0

area thresholds

rule clamp_ok(x: Int) -> Bool
  because "Values at or above 100 pass clamp_ok."
  = x >= 100

law bounded_threshold [pure]
  because "Values between 100 and 102 satisfy clamp_ok."
{
  for any x: Int:
    (x >= 100 and x <= 102) implies clamp_ok(x)
}
`,
    });

    // Plain --json emits the frozen { ok, diagnostics } envelope.
    const plainJsonRes = runCli(['test', '--json', '--no-witness-cache'], ws);
    expect(plainJsonRes.status, `${plainJsonRes.stdout}\n${plainJsonRes.stderr}`).toBe(0);
    const plainPayload = JSON.parse(plainJsonRes.stdout) as { readonly ok: boolean; readonly diagnostics: unknown[] };
    expect(plainPayload.ok).toBe(true);
    expect(Array.isArray(plainPayload.diagnostics)).toBe(true);

    const cacheDir = join(ws, 'custom-witness-cache');
    const jsonRes = runCli(['test', '--json', '--coverage-report', '--witness-cache', cacheDir], ws);
    expect(jsonRes.status, `${jsonRes.stdout}\n${jsonRes.stderr}`).toBe(0);
    const payload = JSON.parse(jsonRes.stdout) as {
      readonly diagnostics: unknown[];
      readonly coverageReport: {
        readonly version: number;
        readonly summary: { readonly total: number; readonly covered: number; readonly modelOnlyCovered: number };
        readonly obligations: readonly { readonly law: string; readonly context: string; readonly status: string }[];
        readonly note: string;
      };
    };
    expect(Array.isArray(payload.diagnostics)).toBe(true);
    expect(payload.coverageReport.version).toBe(1);
    expect(payload.coverageReport.note).toBe(BUDGET_EXHAUSTED_NOTE);
    expect(payload.coverageReport.summary.total).toBeGreaterThanOrEqual(1);
    expect(payload.coverageReport.summary.covered).toBeGreaterThanOrEqual(1);
    expect(payload.coverageReport.summary.modelOnlyCovered).toBeGreaterThanOrEqual(1);
    expect(payload.coverageReport.obligations.some(o => o.law === 'bounded_threshold' && o.context === 'model_only')).toBe(true);

    // Custom witness cache directory received at least one persisted witness file.
    const cacheFiles = spawnSync('ls', [cacheDir], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
    expect(cacheFiles.length).toBeGreaterThanOrEqual(1);

    // Re-running with --witness-cache reuses the cached witness cleanly.
    const rerunRes = runCli(['test', '--json', '--coverage-report', '--witness-cache', cacheDir], ws);
    expect(rerunRes.status, rerunRes.stderr).toBe(0);

    // Human output includes Law coverage summary line.
    const humanRes = runCli(['test', '--coverage-report', '--no-witness-cache'], ws);
    expect(humanRes.status, humanRes.stderr).toBe(0);
    expect(humanRes.stdout).toContain('Law coverage:');
    expect(humanRes.stdout).toContain(BUDGET_EXHAUSTED_NOTE);

    // --no-witness-cache does not create default .canon/witnesses.
    expect(existsSync(join(ws, '.canon', 'witnesses'))).toBe(false);
  });
});

describe('Canon 0.9 Track 4 — E2E canon task verify law-witness repro', () => {
  const BASE_SPEC = `canon 1.0

area pricing

rule discount_pct(tier: Int) -> Int
  because "Tier >= 10 receives at least 20 percent discount."
  = if tier >= 10 then 5 else 0

law high_tier_discount [pure]
  because "Tier 10 or higher gets at least 20 percent discount."
{
  for any tier: Int:
    tier >= 10 implies discount_pct(tier) >= 20
}
`;

  const FIXED_SPEC = BASE_SPEC.replace('then 5 else 0', 'then 20 else 0');

  const VALID_WITNESS = serializeCoverageWitnessJson({
    version: 1,
    kind: 'failure',
    obligationId: 'pricing::high_tier_discount::model_only::model',
    area: 'pricing',
    law: 'high_tier_discount',
    mode: 'pure',
    stateOrigin: 'constructed',
    guardFingerprint: 'v1:0000000000000000',
    seed: 42,
    pureArgs: [{ $int: '10' }],
  });

  const TASK_CONTRACT = `canon task 1.0

task bugfix "Fix high tier discount" {
  base: "HEAD"

  scope {
    allow_spec: [pricing::discount_pct]
    allow_code: []
  }

  expect_diff {
    allow_weaken: [pricing::discount_pct]
  }

  repro {
    law pricing::high_tier_discount witness ".canon/witnesses/pricing-high-tier.json" on spec
  }

  verify {
    areas: [pricing]
  }
}
`;

  test('passes red-to-green on law witness repro without any authored example', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/pricing.canon': BASE_SPEC,
      '.canon/witnesses/pricing-high-tier.json': VALID_WITNESS,
    });
    initGitRepo(ws);

    writeFileSync(join(ws, 'specs/pricing.canon'), FIXED_SPEC, 'utf8');
    writeFileSync(join(ws, '.canon/task.canon'), TASK_CONTRACT, 'utf8');

    const res = runCli(['task', 'verify', '--json'], ws);
    expect(res.status, `${res.stdout}\n${res.stderr}`).toBe(0);
  });

  test('emits E707 when witness already passes on base, E708 when failing on HEAD, E703 when invalid', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/pricing.canon': FIXED_SPEC,
      '.canon/witnesses/pricing-high-tier.json': VALID_WITNESS,
    });
    initGitRepo(ws);
    writeFileSync(join(ws, '.canon/task.canon'), TASK_CONTRACT, 'utf8');

    // Already passes on base -> E707
    const e707 = runCli(['task', 'verify', '--json'], ws);
    expect(e707.status).toBe(1);
    expect(e707.stdout).toContain('E707');

    // Fails on HEAD (when base also genuinely fails) -> E708
    const wsE708 = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/pricing.canon': BASE_SPEC,
      '.canon/witnesses/pricing-high-tier.json': VALID_WITNESS,
    });
    initGitRepo(wsE708);
    writeFileSync(join(wsE708, '.canon/task.canon'), TASK_CONTRACT, 'utf8');
    const e708 = runCli(['task', 'verify', '--json'], wsE708);
    expect(e708.status).toBe(1);
    expect(e708.stdout).toContain('E708');

    // Invalid witness JSON -> E703
    writeFileSync(join(ws, 'specs/pricing.canon'), FIXED_SPEC, 'utf8');
    writeFileSync(join(ws, '.canon/witnesses/pricing-high-tier.json'), '{"version": 99}', 'utf8');
    const e703 = runCli(['task', 'verify', '--json'], ws);
    expect(e703.status).toBe(1);
    expect(e703.stdout).toContain('E703');
  });

  test('rejects repro law witness targeting adapter(...) with E703 instead of running spec-only', () => {
    const adapterSpec = `${FIXED_SPEC}
binds adapter dummy_adapter for typescript = "./dummy.ts"::dummyAdapter
`;
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "generated"
target = "typescript"
`,
      'specs/pricing.canon': `${BASE_SPEC}
binds adapter dummy_adapter for typescript = "./dummy.ts"::dummyAdapter
`,
      'specs/dummy.ts': `export const dummyAdapter = {};\n`,
      '.canon/witnesses/pricing-high-tier.json': VALID_WITNESS,
    });
    initGitRepo(ws);
    writeFileSync(join(ws, 'specs/pricing.canon'), adapterSpec, 'utf8');
    writeFileSync(join(ws, '.canon/task.canon'), TASK_CONTRACT.replace('on spec', 'on adapter("dummy_adapter")'), 'utf8');

    const res = runCli(['task', 'verify', '--json'], ws);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain('E703');
    expect(res.stdout).toContain('on spec');
  });
});
