import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { collectCodegenOutputDirs, GENERATED_LOCK_REL_PATH, parseCanonConfig, parseGeneratedLock } from '../src/core/index.ts';
import { buildCodegenTargetOptions, isRoutedCodegenTarget, splitCheckAndCodegenTargets } from '../src/cli/codegen-check.ts';
import { resolveCliCodegenTarget } from '../src/cli/target-resolve.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src', 'cli', 'bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempWorkspace(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v09-cli-codegen-'));
  TEMP_DIRS.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(resolve(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

describe('Canon 0.9 Track 1 — Option A [codegen.ts] / [codegen.python] zod & pydantic manifest parsing', () => {
  test('parses Option A ts/python configs with zod/pydantic features and collects output dirs', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
gen_dir = "generated"

[codegen.ts]
features = ["validator"]
out_dir = "src/schemas"
exports = "auto"
validator_file_suffix = ".v4.zod.ts"
int = "bigint"
bigint_types = ["Amount", "Amount", "Counter"]
bigint_areas = ["billing"]
enum_strip_prefix = true

[codegen.ts.areas]
billing = "packages/billing/src/zod"

[codegen.ts.imports]
common = "@acme/common/zod/"

[codegen.ts.enum_prefixes]
"billing::Status" = "status_"

[codegen.python]
features = ["validator"]
out_dir = "py/models"
exports = "auto"
validator_file_suffix = "_models.py"

[codegen.python.areas]
billing = "services/billing/models"
`);
    expect(cfg.codegen.ts?.features).toEqual(['validator']);
    expect(cfg.codegen.ts?.out_dir).toBe('src/schemas');
    expect(cfg.codegen.ts?.exports).toBe('auto');
    expect(cfg.codegen.ts?.validator_file_suffix).toBe('.v4.zod.ts');
    expect(cfg.codegen.ts?.areas).toEqual({ billing: 'packages/billing/src/zod' });
    expect(cfg.codegen.ts?.imports).toEqual({ common: '@acme/common/zod' });
    expect(cfg.codegen.ts?.bigint_types).toEqual(['Amount', 'Counter']);
    expect(cfg.codegen.ts?.bigint_areas).toEqual(['billing']);
    expect(cfg.codegen.ts?.enum_strip_prefix).toBe(true);
    expect(cfg.codegen.ts?.enum_prefixes).toEqual({ 'billing::Status': 'status_' });

    expect(cfg.codegen.python?.features).toEqual(['validator']);
    expect(cfg.codegen.python?.out_dir).toBe('py/models');
    expect(cfg.codegen.python?.exports).toBe('auto');
    expect(cfg.codegen.python?.validator_file_suffix).toBe('_models.py');
    expect(cfg.codegen.python?.areas).toEqual({ billing: 'services/billing/models' });

    expect(collectCodegenOutputDirs(cfg)).toEqual([
      'generated',
      'packages/billing/src/zod',
      'py/models',
      'services/billing/models',
      'src/schemas',
    ]);
  });

  test('preserves open [codegen.<custom>] tables and rejects legacy zod/pydantic/serde feature names', () => {
    const customCfg = parseCanonConfig(`[codegen.custom_go]\nout_dir = "gen/go"\n`);
    expect(customCfg.codegen.custom?.custom_go).toEqual({ out_dir: 'gen/go' });

    const badConfigs = [
      `[codegen.ts]\nfeatures = ["zod"]`,
      `[codegen.ts]\nfeatures = ["pydantic"]`,
      `[codegen.python]\nfeatures = ["pydantic"]`,
      `[codegen.python]\nfeatures = ["zod"]`,
      `[codegen.rust]\nfeatures = ["serde"]`,
      `[codegen.ts]\nunknown_flag = true`,
      `[codegen.ts]\nout_dir = "../escape"`,
      `[codegen.ts]\nout_dir = "/abs/path"`,
      `[codegen.ts]\nvalidator_file_suffix = ".ts"`,
      `[codegen.ts]\nzod_file_suffix = ".v4.zod.ts"`,
      `[codegen.ts]\nint = "float"`,
      `[codegen.ts]\npub_only = true`,
      `[codegen.ts]\nbigint_types = ["  "]`,
      `[codegen.ts.areas]\nbilling = "../outside"`,
      `[codegen.ts.imports]\ncommon = ""`,
      `[codegen.python]\nunknown_flag = true`,
      `[codegen.python]\nvalidator_file_suffix = ".py"`,
      `[codegen.python]\nvalidator_file_suffix = "../bad.py"`,
      `[codegen.python]\npydantic_file_suffix = "_models.py"`,
      `[codegen.python]\npub_only = true`,
      `[codegen.python.areas]\nbilling = "/abs"`,
    ];
    for (const raw of badConfigs) {
      expect(() => parseCanonConfig(raw)).toThrow();
    }
  });
});

describe('Canon 0.9 Track 1 — Option A CLI target resolution and routing options', () => {
  test('accepts ts/python and rejects legacy ts-zod/py-pydantic target names', () => {
    expect(resolveCliCodegenTarget('ts')).toMatchObject({ ok: true, id: 'ts' });
    expect(resolveCliCodegenTarget('python')).toMatchObject({ ok: true, id: 'python' });
    for (const legacy of ['ts-zod', 'zod', 'ts-zod4', 'py-pydantic', 'python-pydantic', 'pydantic']) {
      const res = resolveCliCodegenTarget(legacy);
      expect(res.ok).toBe(false);
      expect(res.resolution).toBe('res_unknown');
    }

    const withCodegen = splitCheckAndCodegenTargets(['ts', 'python'], true);
    expect(withCodegen).toEqual({ ok: true, analyzerTargets: ['ts', 'python'], skipTargetAnalysis: false });

    const withoutCodegen = splitCheckAndCodegenTargets(['ts-zod'], false);
    expect(withoutCodegen.ok).toBe(false);
  });

  test('routes ts and python with gen_dir/out_dir/areas semantics', () => {
    const cfg = parseCanonConfig(`
[project]
gen_dir = "gen"
[codegen.ts]
features = ["validator"]
areas = { billing = "pkg/billing/zod" }
[codegen.python]
features = ["validator"]
out_dir = "py/out"
`);
    const routed = buildCodegenTargetOptions(cfg, false);
    expect(routed['ts']?.defaultOutDir).toBe('gen');
    expect(isRoutedCodegenTarget('ts', routed, false)).toBe(true);
    expect(routed['python']?.defaultOutDir).toBeUndefined();
    expect(isRoutedCodegenTarget('python', routed, false)).toBe(true);

    const explicitOut = buildCodegenTargetOptions(cfg, true);
    expect(isRoutedCodegenTarget('ts', explicitOut, true)).toBe(false);
    expect(isRoutedCodegenTarget('python', explicitOut, true)).toBe(false);
    expect((explicitOut['ts']?.codegen as { readonly areas: Record<string, string> }).areas).toEqual({});
    expect((explicitOut['python']?.codegen as { readonly out_dir?: string }).out_dir).toBeUndefined();
  });
});

describe('Canon 0.9 Track 1 — CLI codegen & canon check --codegen integration', () => {
  const sampleSpec = `canon 1.0

area billing

pub type PositiveInt = Int where self > 0

pub type Invoice = {
  id: String,
  amount: PositiveInt,
}
`;

  test('canon codegen --target ts/python with zod/pydantic features writes routed files, lockfile, and passes --check & check --codegen', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts]
features = ["validator"]
out_dir = "src/zod"

[codegen.python]
features = ["validator"]
out_dir = "py/pydantic"
`,
      'specs/billing.canon': sampleSpec,
    });

    const listRes = spawnSync('bun', [BIN, 'codegen', '--list-targets'], { cwd: ws, encoding: 'utf8' });
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('ts');
    expect(listRes.stdout).toContain('python');

    const cgRes = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRes.status, err: cgRes.stderr }).toEqual({ status: 0, err: '' });

    const lockPath = join(ws, GENERATED_LOCK_REL_PATH);
    expect(existsSync(lockPath)).toBe(true);
    const lock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    expect(lock).not.toBeNull();
    expect(Object.keys(lock!.targets['ts'] ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(lock!.targets['python'] ?? {}).length).toBeGreaterThan(0);

    const checkFlag = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--check'], { cwd: ws, encoding: 'utf8' });
    expect({ status: checkFlag.status, err: checkFlag.stderr }).toEqual({ status: 0, err: '' });

    const canonCheckOk = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect({ status: canonCheckOk.status, err: canonCheckOk.stderr }).toEqual({ status: 0, err: '' });

    const firstZodRel = Object.keys(lock!.targets['ts']!)[0]!;
    writeFileSync(join(ws, firstZodRel), '// drifted\n', 'utf8');

    const staleCg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--check'], { cwd: ws, encoding: 'utf8' });
    expect(staleCg.status).toBe(1);
    expect(staleCg.stderr).toContain('stale:');

    const staleCheck = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleCheck.status).toBe(1);
    expect(staleCheck.stdout).toContain('E523');
  });

  test('routes areas-only fallback to gen_dir and scopes lockfile keys on explicit --out-dir', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts]
features = ["validator"]

[codegen.ts.areas]
billing = "pkg/billing/zod"

[codegen.python]
features = ["validator"]

[codegen.python.areas]
billing = "pkg/billing/py"
`,
      'specs/billing.canon': sampleSpec,
      'specs/shared.canon': `canon 1.0\n\narea shared\n\npub type Tag = String\n`,
    });

    const cgRouted = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRouted.status, err: cgRouted.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, 'pkg/billing/zod/billing.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'gen/shared.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'pkg/billing/py/billing_pydantic_canon.py'))).toBe(true);
    expect(existsSync(join(ws, 'gen/shared_pydantic_canon.py'))).toBe(true);

    const explicitWs = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts]
features = ["validator"]
out_dir = "src/zod"

[codegen.python]
features = ["validator"]
out_dir = "py/pydantic"
`,
      'specs/billing.canon': sampleSpec,
    });
    const cgExplicit = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--out-dir', 'tmp-out'], {
      cwd: explicitWs,
      encoding: 'utf8',
    });
    expect({ status: cgExplicit.status, err: cgExplicit.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(explicitWs, 'tmp-out/billing.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(explicitWs, 'tmp-out/billing_pydantic_canon.py'))).toBe(true);
    const explicitLockPath = join(explicitWs, GENERATED_LOCK_REL_PATH);
    expect(existsSync(explicitLockPath)).toBe(true);
    const explicitLock = parseGeneratedLock(readFileSync(explicitLockPath, 'utf8'));
    expect(Object.keys(explicitLock?.targets ?? {}).sort()).toEqual(['python:validator', 'ts:validator']);
    expect(explicitLock?.targets.ts).toBeUndefined();
    expect(explicitLock?.targets.python).toBeUndefined();
    const checkExplicit = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--out-dir', 'tmp-out', '--check'], {
      cwd: explicitWs,
      encoding: 'utf8',
    });
    expect({ status: checkExplicit.status, err: checkExplicit.stderr }).toEqual({ status: 0, err: '' });

    const outsideWs = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts]
features = ["validator"]
out_dir = "src/zod"

[codegen.python]
features = ["validator"]
out_dir = "py/pydantic"
`,
      'specs/billing.canon': sampleSpec,
    });
    const extOutDir = mkdtempSync(join(tmpdir(), 'canon-v09-ext-out-'));
    try {
      const cgOutside = spawnSync('bun', [BIN, 'codegen', '--target', 'ts,python', '--out-dir', extOutDir], {
        cwd: outsideWs,
        encoding: 'utf8',
      });
      expect({ status: cgOutside.status, err: cgOutside.stderr }).toEqual({ status: 0, err: '' });
      expect(existsSync(join(extOutDir, 'billing.zod.canon.ts'))).toBe(true);
      expect(existsSync(join(extOutDir, 'billing_pydantic_canon.py'))).toBe(true);
      expect(existsSync(join(outsideWs, GENERATED_LOCK_REL_PATH))).toBe(false);
    } finally {
      rmSync(extOutDir, { recursive: true, force: true });
    }
  });

  test('CLI 1.0: rejects unclaimed [codegen.<custom>], scopes js lock keys, and strips legacy CLI shims', async () => {
    const { resolveCodegenLockTargetKey, isFeatureScopedLockKey } = await import('../src/cli/generated-lock.ts');
    const { isSupportedTestTargetId } = await import('../src/cli/target-select.ts');
    const { subcommandUsage } = await import('../src/cli/args.ts');

    // JS feature-scoped lock key & default ['app'] fallback (no ['oracle'] fallback!)
    const jsKey = resolveCodegenLockTargetKey('js', ['validator'], undefined, false);
    expect(jsKey).toBe('js:validator');
    expect(isFeatureScopedLockKey(jsKey)).toBe(true);
    expect(resolveCodegenLockTargetKey('ts', undefined, undefined, true)).toBe('ts:app');

    // Stripped legacy shims
    expect(isSupportedTestTargetId('ts-oracle')).toBe(false);
    expect(subcommandUsage('fmt')).not.toContain('--write');
    expect(subcommandUsage('test')).not.toContain('--coverage-guided');

    const badTestFlags = [
      ['test', '--coverage-guided'],
      ['test', '--replay-mode', 'semantic_compat'],
      ['test', '--target', 'ts-oracle'],
    ];
    for (const flags of badTestFlags) {
      const r = spawnSync('bun', [BIN, ...flags], { cwd: ROOT, encoding: 'utf8' });
      expect(r.status).toBe(2);
    }

    // Unclaimed [codegen.<custom>] rejected by canon codegen
    const ws = makeTempWorkspace({
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n[codegen.unclaimed_go]\npackage = "demo"\n`,
      'specs/billing.canon': sampleSpec,
    });
    const res = spawnSync('bun', [BIN, 'codegen', '--target', 'ts', '--out-dir', 'gen'], { cwd: ws, encoding: 'utf8' });
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('codegen.unclaimed_go');
  });
});
