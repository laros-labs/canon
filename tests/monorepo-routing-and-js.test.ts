import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_DOC_ROUTING_POLICY, collectWorkspaceToolchainFiles } from '../src/cli/doc-routing-fs.ts';
import { checkProgram } from '../src/core/checker.ts';
import { CanonConfigError, parseCanonConfig } from '../src/core/config.ts';
import { buildWorkspaceToolchainSnapshot, resolveAreaDocPlan } from '../src/core/doc-routing.ts';
import { parse } from '../src/core/parser.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src', 'cli', 'bin.ts');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `canon-${prefix}-`));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function checkSingleArea(specText: string, fileName = 'area.canon') {
  const parsed = parse(specText, fileName);
  expect(parsed.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  const checked = checkProgram([{ file: fileName, ast: parsed.ast! }], {});
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program;
}

describe('[codegen.markdown] and [codegen.js] manifest parsing', () => {
  test('parses valid markdown and js sections with defaults', () => {
    const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"

[codegen.markdown]
audience = "both"
layout = "package"
out_dir = "docs/dev"
user_out_dir = "docs/user"
auto_areas = true
lang = "auto"
include_empty = true
areas = { billing = "packages/billing/spec-docs" }
user_areas = { billing = "packages/billing/guides" }
area_langs = { billing = "python" }

[codegen.js]
out_dir = "src/gen"
auto_areas = true
areas = { billing = "packages/billing/src" }
exports = "pub_only"
function_case = "snake"
runtime = "shared"
runtime_roots = ["packages/billing/src"]
`);
    expect(cfg.codegen.markdown).toEqual({
      audience: 'both',
      layout: 'package',
      out_dir: 'docs/dev',
      user_out_dir: 'docs/user',
      package_docs_dir: 'docs',
      auto_areas: true,
      areas: { billing: 'packages/billing/spec-docs' },
      user_areas: { billing: 'packages/billing/guides' },
      lang: 'auto',
      area_langs: { billing: 'python' },
      include_empty: true,
    });
    expect(cfg.codegen.js).toEqual({
      out_dir: 'src/gen',
      auto_areas: true,
      areas: { billing: 'packages/billing/src' },
      file_suffix: '.canon.js',
      exports: 'pub_only',
      function_case: 'snake',
      runtime: 'shared',
      runtime_roots: ['packages/billing/src'],
    });
  });

  test('rejects invalid enum values and unsafe paths', () => {
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "1.0"\n[codegen.markdown]\naudience = "everyone"\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "1.0"\n[codegen.markdown]\narea_langs = { a = "go" }\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "1.0"\n[codegen.js]\nfile_suffix = ".canon.ts"\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "1.0"\n[codegen.js]\nout_dir = "../escape"\n`),
    ).toThrow(CanonConfigError);
  });
});

describe('monorepo toolchain scanning and doc routing planner', () => {
  test('infers rust, python, ts, and js subpackages while skipping ignored dirs', () => {
    const dir = makeTempDir('polyglot-scan');
    try {
      writeFiles(dir, {
        'packages/rs_svc/Cargo.toml': '[package]\nname = "rs_svc"\nversion = "0.1.0"\n',
        'packages/py_svc/pyproject.toml': '[project]\nname = "py_svc"\nversion = "0.1.0"\n',
        'packages/ts_svc/package.json': '{"name":"@ws/ts_svc"}',
        'packages/ts_svc/tsconfig.json': '{}',
        'packages/js_svc/package.json': '{"name":"@ws/js_svc"}',
        'packages/js_svc/jsconfig.json': '{}',
        'node_modules/fake/package.json': '{"name":"fake"}',
        'dist/out/package.json': '{"name":"dist"}',
        'target/debug/Cargo.toml': '[package]\nname = "ignored"\n',
        '.venv/lib/pyproject.toml': '[project]\nname = "ignored"\n',
      });
      const files = collectWorkspaceToolchainFiles(dir);
      expect(files).toEqual([
        'packages/js_svc/jsconfig.json',
        'packages/js_svc/package.json',
        'packages/py_svc/pyproject.toml',
        'packages/rs_svc/Cargo.toml',
        'packages/ts_svc/package.json',
        'packages/ts_svc/tsconfig.json',
      ]);
      const snapshot = buildWorkspaceToolchainSnapshot(files);
      const spec = `
canon 1.0
area rs_area
  owns code "packages/rs_svc/src/"
pub rule rs_ok(x: Int) -> Bool because "Ok." = x > 0
`;
      const pySpec = `
canon 1.0
area py_area
  owns code "packages/py_svc/src/"
pub rule py_ok(x: Int) -> Bool because "Ok." = x > 0
`;
      const tsSpec = `
canon 1.0
area ts_area
  owns code "packages/ts_svc/src/"
pub rule ts_ok(x: Int) -> Bool because "Ok." = x > 0
`;
      const jsSpec = `
canon 1.0
area js_area
  owns code "packages/js_svc/src/"
pub rule js_ok(x: Int) -> Bool because "Ok." = x > 0
`;
      const parsed = [
        { file: 'rs_area.canon', ast: parse(spec, 'rs_area.canon').ast! },
        { file: 'py_area.canon', ast: parse(pySpec, 'py_area.canon').ast! },
        { file: 'ts_area.canon', ast: parse(tsSpec, 'ts_area.canon').ast! },
        { file: 'js_area.canon', ast: parse(jsSpec, 'js_area.canon').ast! },
      ];
      const program = checkProgram(parsed, {}).program;
      const cfg = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.markdown]
layout = "package"
audience = "both"
package_docs_dir = "docs"
`);
      const rsPlan = resolveAreaDocPlan(program.areas.get('rs_area')!, program, {
        codegen: cfg.codegen,
        toolchain: snapshot,
        policy: CLI_DOC_ROUTING_POLICY,
        genDir: 'gen',
      });
      const pyPlan = resolveAreaDocPlan(program.areas.get('py_area')!, program, {
        codegen: cfg.codegen,
        toolchain: snapshot,
        policy: CLI_DOC_ROUTING_POLICY,
        genDir: 'gen',
      });
      const tsPlan = resolveAreaDocPlan(program.areas.get('ts_area')!, program, {
        codegen: cfg.codegen,
        toolchain: snapshot,
        policy: CLI_DOC_ROUTING_POLICY,
        genDir: 'gen',
      });
      const jsPlan = resolveAreaDocPlan(program.areas.get('js_area')!, program, {
        codegen: cfg.codegen,
        toolchain: snapshot,
        policy: CLI_DOC_ROUTING_POLICY,
        genDir: 'gen',
      });
      expect(rsPlan).toMatchObject({
        targetLang: 'rust',
        owningPackageDir: 'packages/rs_svc',
        devPath: 'packages/rs_svc/docs/rs_area.md',
        userPath: 'packages/rs_svc/docs/rs_area.user.md',
        devSource: 'out_src_owning_package',
      });
      expect(pyPlan.targetLang).toBe('python');
      expect(tsPlan.targetLang).toBe('ts');
      expect(jsPlan.targetLang).toBe('js');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces language and output-root precedence rules', () => {
    const program = checkSingleArea(`
canon 1.0
area billing
  owns code "packages/billing/src/"
pub rule total(x: Int) -> Int because "Total." = x
`, 'billing.canon');
    const area = program.areas.get('billing')!;
    const snapshot = buildWorkspaceToolchainSnapshot(['packages/billing/Cargo.toml']);

    // explicit area_langs beats codegen owner and Cargo.toml toolchain
    const cfgExplicit = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.ts.areas]
billing = "packages/billing/src"
[codegen.markdown]
layout = "repo"
auto_areas = true
areas = { billing = "custom/dev" }
user_areas = { billing = "custom/user" }
area_langs = { billing = "python" }
audience = "both"
`);
    const p1 = resolveAreaDocPlan(area, program, {
      codegen: cfgExplicit.codegen,
      toolchain: snapshot,
      genDir: 'gen',
      policy: CLI_DOC_ROUTING_POLICY,
    });
    expect(p1).toEqual({
      targetLang: 'python',
      owningPackageDir: 'packages/billing',
      devPath: 'custom/dev/billing.md',
      userPath: 'custom/user/billing.md',
      devSource: 'out_src_explicit_area_map',
      userSource: 'out_src_explicit_area_map',
    });

    // codegen owner target beats Cargo.toml toolchain when area_langs is absent
    const cfgOwner = parseCanonConfig(`
[project]
spec_version = "1.0"
[codegen.js.areas]
billing = "packages/billing/src"
[codegen.markdown]
layout = "repo"
auto_areas = true
`);
    const p2 = resolveAreaDocPlan(area, program, {
      codegen: cfgOwner.codegen,
      toolchain: snapshot,
      genDir: 'gen',
      policy: CLI_DOC_ROUTING_POLICY,
    });
    expect(p2.targetLang).toBe('js');
    expect(p2.devSource).toBe('out_src_single_owns_code');
    expect(p2.devPath).toBe('packages/billing/src/billing.md');

    // CLI --out-dir overrides explicit area map and owning package
    const p3 = resolveAreaDocPlan(area, program, {
      codegen: cfgExplicit.codegen,
      toolchain: snapshot,
      genDir: 'gen',
      usedCliOutDir: true,
      cliOutDir: 'tmp/out',
      policy: CLI_DOC_ROUTING_POLICY,
    });
    expect(p3.devSource).toBe('out_src_cli_flag');
    expect(p3.devPath).toBe('tmp/out/billing.md');
  });
});

describe('--target js (alias jsdoc) ESM + JSDoc codegen', () => {
  test('emits executable ESM .canon.js with JSDoc for --target js and --target jsdoc', async () => {
    const dir = makeTempDir('js-emit');
    try {
      const specPath = join(dir, 'pricing.canon');
      writeFileSync(
        specPath,
        `canon 1.0
area pricing
pub enum Tier = free | pro
pub rule discount_bps(tier: Tier, cents: Int) -> Int
  because "Calculates discount in basis points."
  = match tier {
    | free => 0
    | pro => if cents >= 10000 then 2000 else 1000
  }
`,
        'utf8',
      );

      for (const flag of ['js', 'jsdoc']) {
        const outDir = join(dir, `out-${flag}`);
        const res = spawnSync('bun', [BIN, 'codegen', '--target', flag, '--out-dir', outDir, specPath], {
          cwd: dir,
          encoding: 'utf8',
        });
        expect(res.status, res.stderr).toBe(0);
        const rulesPath = join(outDir, 'pricing.rules.canon.js');
        const typesPath = join(outDir, 'pricing.types.canon.js');
        expect(existsSync(rulesPath)).toBe(true);
        expect(existsSync(typesPath)).toBe(true);
        expect(existsSync(join(outDir, '_runtime.canon.js'))).toBe(true);

        const typesText = readFileSync(typesPath, 'utf8');
        expect(typesText).toContain('@typedef');
        expect(typesText).toContain('Tier');

        const rulesText = readFileSync(rulesPath, 'utf8');
        expect(rulesText).toContain('@param');
        expect(rulesText).toContain('@returns');
        expect(rulesText).toContain('./_runtime.canon.js');
        expect(rulesText).not.toMatch(/from\s+['"][^'"]+\.ts['"]/);

        const mod = (await import(pathToFileURL(rulesPath).href)) as {
          discountBps: (tier: string, cents: number) => number;
        };
        expect(mod.discountBps('free', 50000)).toBe(0);
        expect(mod.discountBps('pro', 5000)).toBe(1000);
        expect(mod.discountBps('pro', 15000)).toBe(2000);
      }

      const emitterSrc = readFileSync(join(REPO_ROOT, 'src/targets/js/emitter.ts'), 'utf8');
      expect(emitterSrc).not.toMatch(/from\s+['"]typescript['"]/);
      const coreRoutingSrc = readFileSync(join(REPO_ROOT, 'src/core/doc-routing.ts'), 'utf8');
      expect(coreRoutingSrc).not.toMatch(/from\s+['"](?:node:|bun:|typescript)['"]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);
});
