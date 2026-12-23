import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  collectCodegenOutputDirs,
  DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
  DEFAULT_PY_PYDANTIC_PUB_ONLY,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_ZOD_PUB_ONLY,
  GENERATED_LOCK_REL_PATH,
  parseCanonConfig,
  parseGeneratedLock,
} from '../src/core/index.ts';
import {
  buildCodegenTargetOptions,
  isRoutedCodegenTarget,
  mapCodegenTargetAlias,
  splitCheckAndCodegenTargets,
} from '../src/cli/codegen-check.ts';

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

describe('Canon 0.9 Track 1 — [codegen.ts_zod] and [codegen.py_pydantic] manifest parsing', () => {
  test('applies defaults for empty [codegen.ts_zod] and [codegen.py_pydantic] tables', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "0.8"
[codegen.ts_zod]
[codegen.py_pydantic]
`);
    expect(cfg.codegen.ts_zod).toEqual({
      pub_only: DEFAULT_TS_ZOD_PUB_ONLY,
      file_suffix: DEFAULT_TS_ZOD_FILE_SUFFIX,
      areas: {},
      imports: {},
      bigint_types: [],
      bigint_areas: [],
      enum_prefixes: {},
    });
    expect(cfg.codegen.py_pydantic).toEqual({
      pub_only: DEFAULT_PY_PYDANTIC_PUB_ONLY,
      file_suffix: DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
      areas: {},
      enum_prefixes: {},
    });
  });

  test('parses full [codegen.ts_zod] and [codegen.py_pydantic] configs and collects output dirs', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "0.8"
gen_dir = "generated"

[codegen.ts_zod]
out_dir = "src/schemas"
pub_only = false
file_suffix = ".v4.zod.ts"
int = "bigint"
bigint_types = ["Amount", "Amount", "Counter"]
bigint_areas = ["billing"]
enum_strip_prefix = true
types_import_suffix = ".types.canon.js"
wire_only = true

[codegen.ts_zod.areas]
billing = "packages/billing/src/zod"

[codegen.ts_zod.imports]
common = "@acme/common/zod/"

[codegen.ts_zod.enum_prefixes]
"billing::Status" = "status_"

[codegen.py_pydantic]
out_dir = "py/models"
pub_only = false
file_suffix = "_models.py"
int = "number"
enum_strip_prefix = true
wire_uuid = "native"

[codegen.py_pydantic.areas]
billing = "services/billing/models"

[codegen.py_pydantic.enum_prefixes]
"billing::Status" = "st_"
`);
    expect(cfg.codegen.ts_zod).toEqual({
      out_dir: 'src/schemas',
      pub_only: false,
      file_suffix: '.v4.zod.ts',
      areas: { billing: 'packages/billing/src/zod' },
      imports: { common: '@acme/common/zod' },
      int: 'bigint',
      bigint_types: ['Amount', 'Counter'],
      bigint_areas: ['billing'],
      enum_strip_prefix: true,
      enum_prefixes: { 'billing::Status': 'status_' },
      types_import_suffix: '.types.canon.js',
      wire_only: true,
    });
    expect(cfg.codegen.py_pydantic).toEqual({
      out_dir: 'py/models',
      pub_only: false,
      file_suffix: '_models.py',
      areas: { billing: 'services/billing/models' },
      int: 'number',
      enum_strip_prefix: true,
      enum_prefixes: { 'billing::Status': 'st_' },
      wire_uuid: 'native',
    });
    expect(collectCodegenOutputDirs(cfg)).toEqual([
      'generated',
      'packages/billing/src/zod',
      'py/models',
      'services/billing/models',
      'src/schemas',
    ]);
  });

  test('rejects invalid keys and values in [codegen.ts_zod] and [codegen.py_pydantic]', () => {
    const badConfigs = [
      `[codegen.ts_zod]\nunknown_flag = true`,
      `[codegen.ts_zod]\nout_dir = "../escape"`,
      `[codegen.ts_zod]\nout_dir = "/abs/path"`,
      `[codegen.ts_zod]\nfile_suffix = ".ts"`,
      `[codegen.ts_zod]\ntypes_import_suffix = "bad"`,
      `[codegen.ts_zod]\nint = "float"`,
      `[codegen.ts_zod]\npub_only = "yes"`,
      `[codegen.ts_zod]\nwire_only = 1`,
      `[codegen.ts_zod]\nbigint_types = ["  "]`,
      `[codegen.ts_zod.areas]\nbilling = "../outside"`,
      `[codegen.ts_zod.imports]\ncommon = ""`,
      `[codegen.py_pydantic]\nunknown_flag = true`,
      `[codegen.py_pydantic]\nfile_suffix = ".py"`,
      `[codegen.py_pydantic]\nfile_suffix = ".models.py"`,
      `[codegen.py_pydantic]\nfile_suffix = "-pydantic.py"`,
      `[codegen.py_pydantic]\nfile_suffix = "../bad.py"`,
      `[codegen.py_pydantic]\nfile_suffix = "_bad.ts"`,
      `[codegen.py_pydantic]\nwire_uuid = "bytes"`,
      `[codegen.py_pydantic]\nint = "decimal"`,
      `[codegen.py_pydantic.areas]\nbilling = "/abs"`,
    ];
    for (const raw of badConfigs) {
      expect(() => parseCanonConfig(raw)).toThrow();
    }
  });
});

describe('Canon 0.9 Track 1 — CLI aliases and routing options', () => {
  test('maps ts-zod and py-pydantic aliases and gates them behind --codegen in canon check', () => {
    expect(mapCodegenTargetAlias('ts-zod')).toBe('ts-zod');
    expect(mapCodegenTargetAlias('zod')).toBe('ts-zod');
    expect(mapCodegenTargetAlias('ts-zod4')).toBe('ts-zod');
    expect(mapCodegenTargetAlias('py-pydantic')).toBe('py-pydantic');
    expect(mapCodegenTargetAlias('python-pydantic')).toBe('py-pydantic');
    expect(mapCodegenTargetAlias('pydantic')).toBe('py-pydantic');

    const withCodegen = splitCheckAndCodegenTargets(['zod', 'pydantic'], true);
    expect(withCodegen).toEqual({ ok: true, analyzerTargets: [], skipTargetAnalysis: true });

    const withoutCodegen = splitCheckAndCodegenTargets(['ts-zod'], false);
    expect(withoutCodegen.ok).toBe(false);
    if (!withoutCodegen.ok) {
      expect(withoutCodegen.error).toContain('Unknown target plugin "ts-zod"');
    }
  });

  test('routes ts-zod and py-pydantic with ts-app out_dir/areas semantics', () => {
    const cfg = parseCanonConfig(`
[project]
gen_dir = "gen"
[codegen.ts_zod]
areas = { billing = "pkg/billing/zod" }
[codegen.py_pydantic]
out_dir = "py/out"
`);
    const routed = buildCodegenTargetOptions(cfg, false);
    expect(routed['ts-zod']?.defaultOutDir).toBe('gen');
    expect(isRoutedCodegenTarget('ts-zod', routed, false)).toBe(true);
    expect(routed['py-pydantic']?.defaultOutDir).toBeUndefined();
    expect(isRoutedCodegenTarget('py-pydantic', routed, false)).toBe(true);

    const explicitOut = buildCodegenTargetOptions(cfg, true);
    expect(isRoutedCodegenTarget('ts-zod', explicitOut, true)).toBe(false);
    expect(isRoutedCodegenTarget('py-pydantic', explicitOut, true)).toBe(false);
    expect((explicitOut['ts-zod']?.codegen as { readonly areas: Record<string, string> }).areas).toEqual({});
    expect((explicitOut['py-pydantic']?.codegen as { readonly out_dir?: string }).out_dir).toBeUndefined();
  });
});

describe('Canon 0.9 Track 1 — CLI codegen & canon check --codegen integration', () => {
  const sampleSpec = `canon 0.9

area billing

pub type PositiveInt = Int where self > 0

pub type Invoice = {
  id: String,
  amount: PositiveInt,
}
`;

  test('canon codegen --target ts-zod,py-pydantic writes routed files, lockfile, and passes --check & check --codegen', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts_zod]
out_dir = "src/zod"

[codegen.py_pydantic]
out_dir = "py/pydantic"
`,
      'specs/billing.canon': sampleSpec,
    });

    const listRes = spawnSync('bun', [BIN, 'codegen', '--list-targets'], { cwd: ws, encoding: 'utf8' });
    expect(listRes.status).toBe(0);
    expect(listRes.stdout).toContain('ts-zod');
    expect(listRes.stdout).toContain('py-pydantic');

    const cgRes = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-zod,py-pydantic'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRes.status, err: cgRes.stderr }).toEqual({ status: 0, err: '' });

    const lockPath = join(ws, GENERATED_LOCK_REL_PATH);
    expect(existsSync(lockPath)).toBe(true);
    const lock = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    expect(lock).not.toBeNull();
    expect(Object.keys(lock!.targets['ts-zod'] ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(lock!.targets['py-pydantic'] ?? {}).length).toBeGreaterThan(0);

    const checkFlag = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-zod,py-pydantic', '--check'], { cwd: ws, encoding: 'utf8' });
    expect({ status: checkFlag.status, err: checkFlag.stderr }).toEqual({ status: 0, err: '' });

    const canonCheckOk = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect({ status: canonCheckOk.status, err: canonCheckOk.stderr }).toEqual({ status: 0, err: '' });

    const firstZodRel = Object.keys(lock!.targets['ts-zod']!)[0]!;
    writeFileSync(join(ws, firstZodRel), '// drifted\n', 'utf8');

    const staleCg = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-zod,py-pydantic', '--check'], { cwd: ws, encoding: 'utf8' });
    expect(staleCg.status).toBe(1);
    expect(staleCg.stderr).toContain('stale:');

    const staleCheck = spawnSync('bun', [BIN, 'check', '--codegen', '--json'], { cwd: ws, encoding: 'utf8' });
    expect(staleCheck.status).toBe(1);
    expect(staleCheck.stdout).toContain('E523');
  });

  test('routes areas-only fallback to gen_dir and bypasses lockfile on explicit --out-dir', () => {
    const ws = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts_zod.areas]
billing = "pkg/billing/zod"

[codegen.py_pydantic.areas]
billing = "pkg/billing/py"
`,
      'specs/billing.canon': sampleSpec,
      'specs/shared.canon': `canon 0.9\n\narea shared\n\npub type Tag = String\n`,
    });

    const cgRouted = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-zod,py-pydantic'], { cwd: ws, encoding: 'utf8' });
    expect({ status: cgRouted.status, err: cgRouted.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, 'pkg/billing/zod/billing.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'gen/shared.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'pkg/billing/py/billing_pydantic_canon.py'))).toBe(true);
    expect(existsSync(join(ws, 'gen/shared_pydantic_canon.py'))).toBe(true);

    const explicitWs = makeTempWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
gen_dir = "gen"
target = "typescript"

[codegen.ts_zod]
out_dir = "src/zod"

[codegen.py_pydantic]
out_dir = "py/pydantic"
`,
      'specs/billing.canon': sampleSpec,
    });
    const cgExplicit = spawnSync('bun', [BIN, 'codegen', '--target', 'ts-zod,py-pydantic', '--out-dir', 'tmp-out'], {
      cwd: explicitWs,
      encoding: 'utf8',
    });
    expect({ status: cgExplicit.status, err: cgExplicit.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(explicitWs, 'tmp-out/billing.zod.canon.ts'))).toBe(true);
    expect(existsSync(join(explicitWs, 'tmp-out/billing_pydantic_canon.py'))).toBe(true);
    expect(existsSync(join(explicitWs, GENERATED_LOCK_REL_PATH))).toBe(false);
  });
});
