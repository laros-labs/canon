import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  DEFAULT_PY_APP_FILE_SUFFIX,
  DEFAULT_TS_APP_FILE_SUFFIX,
  parseCanonConfig,
} from '../src/core/index.ts';
import { compilePythonFamily } from '../src/targets/python/family.ts';
import { checkProgram, parse } from '../src/core/index.ts';
import { subcommandUsage, usage } from '../src/cli/usage.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src/cli/bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function runCli(args: readonly string[], cwd: string): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

describe('Tier 2 — Inherited [codegen] defaults, Python file_suffix & TS .canon.ts default', () => {
  test('inherits top-level [codegen] defaults into ts, js, python, and rust with target override and map merging', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"

[codegen]
out_dir = "gen/shared"
adapter_out_dir = "tests/adapters"
features = ["app", "validator"]
exports = "pub_only"
runtime = "shared"
runtime_roots = ["src/core"]
split = ["types", "rules"]
caller_roots = ["src"]
unused_pub = "warn"
unused_pub_ignore_areas = ["legacy"]
auto_areas = true
auto_features = false
auto_imports = true
wire_only = false
enum_strip_prefix = true

[codegen.areas]
billing = "packages/billing/gen"
auth = "packages/auth/gen"

[codegen.imports]
shared = "@acme/shared"

[codegen.enum_prefixes]
Status = "st_"

[codegen.area_features]
billing = ["app"]

[codegen.ts]
unused_pub = "error"
[codegen.ts.areas]
auth = "packages/auth/ts-gen"
[codegen.ts.imports]
extra = "@acme/extra"
[codegen.ts.enum_prefixes]
Role = "role_"
[codegen.ts.area_features]
auth = ["app", "store"]

[codegen.js]
exports = "auto"

[codegen.python]
file_suffix = "_models.py"

[codegen.rust]
out_dir = "crates/gen"
`);

    // TS inherits shared defaults, overrides unused_pub, and merges map tables
    expect(cfg.codegen.ts?.out_dir).toBe('gen/shared');
    expect(cfg.codegen.ts?.adapter_out_dir).toBe('tests/adapters');
    expect(cfg.codegen.ts?.features).toEqual(['app', 'validator']);
    expect(cfg.codegen.ts?.exports).toBe('pub_only');
    expect(cfg.codegen.ts?.runtime).toBe('shared');
    expect(cfg.codegen.ts?.runtime_roots).toEqual(['src/core']);
    expect(cfg.codegen.ts?.split).toEqual(['types', 'rules']);
    expect(cfg.codegen.ts?.caller_roots).toEqual(['src']);
    expect(cfg.codegen.ts?.unused_pub).toBe('error');
    expect(cfg.codegen.ts?.unused_pub_ignore_areas).toEqual(['legacy']);
    expect(cfg.codegen.ts?.auto_areas).toBe(true);
    expect(cfg.codegen.ts?.auto_imports).toBe(true);
    expect(cfg.codegen.ts?.enum_strip_prefix).toBe(true);
    expect(cfg.codegen.ts?.areas).toEqual({ billing: 'packages/billing/gen', auth: 'packages/auth/ts-gen' });
    expect(cfg.codegen.ts?.imports).toEqual({ shared: '@acme/shared', extra: '@acme/extra' });
    expect(cfg.codegen.ts?.enum_prefixes).toEqual({ Status: 'st_', Role: 'role_' });
    expect(cfg.codegen.ts?.area_features).toEqual({ billing: ['app'], auth: ['app', 'store'] });

    // JS inherits shared defaults and overrides exports
    expect(cfg.codegen.js?.out_dir).toBe('gen/shared');
    expect(cfg.codegen.js?.exports).toBe('auto');
    expect(cfg.codegen.js?.auto_imports).toBe(true);
    expect(cfg.codegen.js?.file_suffix).toBe('.canon.js');

    // Python inherits supported keys, skips unsupported (auto_imports/runtime/split), honors file_suffix
    expect(cfg.codegen.python?.out_dir).toBe('gen/shared');
    expect(cfg.codegen.python?.exports).toBe('pub_only');
    expect(cfg.codegen.python?.file_suffix).toBe('_models.py');
    expect(cfg.codegen.python?.areas).toEqual({ billing: 'packages/billing/gen', auth: 'packages/auth/gen' });
    expect('auto_imports' in (cfg.codegen.python ?? {})).toBe(false);
    expect('runtime' in (cfg.codegen.python ?? {})).toBe(false);

    // Rust overrides out_dir, inherits split/runtime/exports, skips unsupported auto_imports
    expect(cfg.codegen.rust?.out_dir).toBe('crates/gen');
    expect(cfg.codegen.rust?.exports).toBe('pub_only');
    expect(cfg.codegen.rust?.split).toEqual(['types', 'rules']);
    expect(cfg.codegen.rust?.runtime).toBe('shared');
    expect('auto_imports' in (cfg.codegen.rust ?? {})).toBe(false);
  });

  test('Python file_suffix customizes emitted app filename (default _contract.py) and TS default is .canon.ts', () => {
    expect(DEFAULT_TS_APP_FILE_SUFFIX).toBe('.canon.ts');
    expect(DEFAULT_PY_APP_FILE_SUFFIX).toBe('_contract.py');

    const src = `canon 1.0\narea billing\npub rule inc(x: Int) -> Int because "Inc." = x + 1\n`;
    const parsed = parse(src, 'billing.canon');
    const checked = checkProgram([{ file: 'billing.canon', ast: parsed.ast! }]);
    const defaultFiles = compilePythonFamily(checked.program, { features: ['app'] });
    expect(defaultFiles.map(f => f.path)).toEqual(['billing_contract.py']);

    const customFiles = compilePythonFamily(checked.program, { features: ['app'], file_suffix: '_domain.py' });
    expect(customFiles.map(f => f.path)).toEqual(['billing_domain.py']);

    const ws = makeTempDir('canon-tier2-ts-default-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n[codegen.ts]\nout_dir = "gen"\nsplit = ["types", "rules"]\n`,
      'specs/billing.canon': src,
    });
    const cg = runCli(['codegen', '--target', 'ts'], ws);
    expect(cg.status, `${cg.stdout}\n${cg.stderr}`).toBe(0);
    expect(existsSync(join(ws, 'gen/billing.rules.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'gen/billing.rules.gen.ts'))).toBe(false);
  });
});

describe('Tier 2 — Structured [hygiene.{clones,specs,code,secrets}] subsections', () => {
  test('parses structured subsections, auto-enables [hygiene.secrets], and rejects legacy flat keys', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"

[hygiene]
preset = "full"
max_code_lines = 500
deny = ["W514"]

[hygiene.clones]
mode = "all"
steps = [40, 20]
min_nodes = 30
min_canon_nodes = 18
near_pct = 85
pipeline = "error"
allowlist = ["a|b"]
contract_allowlist = ["src/x.ts::A|area::A"]
generated_type_clones = "error"
generated_member_clones = "off"

[hygiene.specs]
strictness = "strict"
law_recitation = "error"
spec_islands = "warn"
domain_opacity = "warn"
unfactored_laws = "error"
example_bloat = "warn"
witness_redundancy = "warn"
spec_modeling = "error"
max_example_lines = 40
max_example_steps = 8
allowlist = ["a::law1"]

[hygiene.code]
strictness = "warn"
policy_shadow = "error"
adapter_honesty = "warn"
max_adapter_action_complexity = 12
max_adapter_action_branch_depth = 4
code_islands = "warn"
test_hygiene = "error"
allowlist = ["src/ok.ts"]

[hygiene.secrets]
ignore_paths = ["fixtures/**"]
`);

    expect(cfg.hygiene.scan_secrets).toBe(true);
    expect(cfg.hygiene.secrets?.enabled).toBe(true);
    expect(cfg.hygiene.secrets?.ignore_paths).toEqual(['fixtures/**']);
    expect(cfg.hygiene.clone_mode).toBe('all');
    expect(cfg.hygiene.clone_steps).toEqual([40, 20]);
    expect(cfg.hygiene.min_clone_nodes).toBe(30);
    expect(cfg.hygiene.min_canon_clone_nodes).toBe(18);
    expect(cfg.hygiene.near_clone_pct).toBe(85);
    expect(cfg.hygiene.pipeline_clones).toBe('error');
    expect(cfg.hygiene.clone_allowlist).toEqual(['a|b']);
    expect(cfg.hygiene.contract_allowlist).toEqual(['src/x.ts::A|area::A']);
    expect(cfg.hygiene.generated_type_clones).toBe('error');
    expect(cfg.hygiene.generated_member_clones).toBe('off');
    expect(cfg.hygiene.spec_strictness).toBe('strict');
    expect(cfg.hygiene.law_recitation).toBe('error');
    expect(cfg.hygiene.max_example_lines).toBe(40);
    expect(cfg.hygiene.spec_hygiene_allowlist).toEqual(['a::law1']);
    expect(cfg.hygiene.code_strictness).toBe('warn');
    expect(cfg.hygiene.policy_shadow).toBe('error');
    expect(cfg.hygiene.max_adapter_action_complexity).toBe(12);
    expect(cfg.hygiene.code_hygiene_allowlist).toEqual(['src/ok.ts']);

    const disabledSecrets = parseCanonConfig(`[hygiene.secrets]\nenabled = false\n`);
    expect(disabledSecrets.hygiene.scan_secrets).toBe(false);

    for (const flat of [
      `[hygiene]\nscan_secrets = true`,
      `[hygiene]\nclone_mode = "all"`,
      `[hygiene]\nclone_allowlist = ["a|b"]`,
      `[hygiene]\nmin_clone_nodes = 20`,
      `[hygiene]\nspec_strictness = "strict"`,
      `[hygiene]\ncode_strictness = "strict"`,
      `[hygiene]\nlaw_recitation = "error"`,
      `[hygiene]\npolicy_shadow = "error"`,
    ]) {
      expect(() => parseCanonConfig(flat), `expected throw for:\n${flat}`).toThrow();
    }
  });
});

describe('Tier 2 — CLI scoping, workspace dispatch & parser hygiene', () => {
  test('--area scopes canon check and canon codegen (and rejects unknown areas)', () => {
    const ws = makeTempDir('canon-tier2-area-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n[codegen.ts]\nout_dir = "gen"\nsplit = ["types", "rules"]\n`,
      'specs/good.canon': `canon 1.0\narea good\npub rule double(x: Int) -> Int because "Doubles x." = x * 2\n`,
      'specs/other.canon': `canon 1.0\narea other\npub rule triple(x: Int) -> Int because "Triples x." = x * 3\n`,
    });

    const chkGood = runCli(['check', '--area', 'good', '--json'], ws);
    expect(chkGood.status, chkGood.stderr).toBe(0);
    const chkBadArea = runCli(['check', '--area', 'missing_area'], ws);
    expect(chkBadArea.status).toBe(2);

    const cgGood = runCli(['codegen', '--target', 'ts', '--area', 'good'], ws);
    expect(cgGood.status, `${cgGood.stdout}\n${cgGood.stderr}`).toBe(0);
    expect(existsSync(join(ws, 'gen/good.rules.canon.ts'))).toBe(true);
    expect(existsSync(join(ws, 'gen/other.rules.canon.ts'))).toBe(false);

    const cgBadArea = runCli(['codegen', '--target', 'ts', '--area', 'missing_area'], ws);
    expect(cgBadArea.status).toBe(2);
  });

  test('rejects --audience and --doc-lang on non-markdown codegen targets', () => {
    const ws = makeTempDir('canon-tier2-md-flags-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'specs/a.canon': `canon 1.0\narea a\npub rule f(x: Int) -> Int because "Id." = x\n`,
    });
    const badAudience = runCli(['codegen', '--target', 'ts', '--audience', 'user'], ws);
    expect(badAudience.status).toBe(2);
    expect(badAudience.stderr).toContain('markdown');

    const badDocLang = runCli(['codegen', '--target', 'python', '--doc-lang', 'python'], ws);
    expect(badDocLang.status).toBe(2);
    expect(badDocLang.stderr).toContain('markdown');

    const okMd = runCli(['codegen', '--target', 'markdown', '--audience', 'dev', '--doc-lang', 'ts', '--out-dir', 'docs_out'], ws);
    expect(okMd.status, `${okMd.stdout}\n${okMd.stderr}`).toBe(0);
  });

  test('-p/--member workspace dispatch works for fmt, diff, and exports; --target works on diff', () => {
    const ws = makeTempDir('canon-tier2-ws-dispatch-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\n[workspace]\nmembers = ["packages/*"]\n`,
      'packages/alpha/canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'packages/alpha/specs/alpha.canon': `canon 1.0\n\narea alpha\n  owns code "src/"\n\npub rule f(x: Int) -> Int\n  because "Id."\n  = x\n`,
      'packages/alpha/src/index.ts': `export function hello(n: number): number { return n; }\n`,
      'packages/beta/canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'packages/beta/specs/beta.canon': `canon 1.0\n\narea beta\n\npub rule g(x: Int) -> Int\n  because "Id."\n  = x\n`,
    });
    execFileSync('git', ['init', '-b', 'main'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@laros.systems'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: ws, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: ws, stdio: 'ignore' });

    const fmtRes = runCli(['fmt', '--check', '-p', 'alpha'], ws);
    expect(fmtRes.status, `${fmtRes.stdout}\n${fmtRes.stderr}`).toBe(0);
    expect(fmtRes.stdout).toContain('==> packages/alpha');
    expect(fmtRes.stdout).not.toContain('==> packages/beta');

    const diffRes = runCli(['diff', 'HEAD', '--target', 'typescript', '-p', 'alpha', '--json'], ws);
    expect(diffRes.status, `${diffRes.stdout}\n${diffRes.stderr}`).toBe(0);
    const diffJson = JSON.parse(diffRes.stdout) as { members: { member: string; exitCode: number }[] };
    expect(diffJson.members).toHaveLength(1);
    expect(diffJson.members[0]!.member).toBe('packages/alpha');

    const expRes = runCli(['exports', '--area', 'alpha', '-p', 'alpha', '--json'], ws);
    expect(expRes.status, `${expRes.stdout}\n${expRes.stderr}`).toBe(0);
    const expJson = JSON.parse(expRes.stdout) as { members: { member: string; result: { entries: { name: string }[] } }[] };
    expect(expJson.members).toHaveLength(1);
    expect(expJson.members[0]!.result.entries.some(e => e.name === 'hello')).toBe(true);
  });

  test('canon skill install standardizes --out-dir and rejects --dir; usage documents Tier 2 flags', () => {
    const out = makeTempDir('canon-tier2-skill-');
    const okRes = runCli(['skill', 'install', '--out-dir', out], REPO_ROOT);
    expect(okRes.status, okRes.stderr).toBe(0);
    expect(existsSync(join(out, 'canon/SKILL.md'))).toBe(true);

    const oldFlag = runCli(['skill', 'install', '--dir', out], REPO_ROOT);
    expect(oldFlag.status).toBe(2);

    expect(usage()).toContain('--out-dir <path>');
    expect(subcommandUsage('check')).toContain('--area <name>');
    expect(subcommandUsage('codegen')).toContain('--area <name>');
    expect(subcommandUsage('diff')).toContain('--target <id>');
    expect(subcommandUsage('fmt')).toContain('--member <name>');
    expect(subcommandUsage('exports')).toContain('--member <name>');
  });
});
