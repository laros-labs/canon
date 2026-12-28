import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkProgram, deriveAutoCodegenAreas, deriveAutoCodegenImportsFromPackages, parse } from '../src/core/index.ts';

const CLI_BIN = resolve(import.meta.dir, '..', 'dist', 'cli', 'bin.js');

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

function runCli(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: 'utf8', timeout: 60_000 });
}

function collectGenerated(root: string, rels: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of [...rels].sort()) out[r] = readFileSync(join(root, r), 'utf8');
  return out;
}

describe('Wave 3: auto-derive [codegen.ts] areas, area_features, and package.json imports', () => {
  test('deleting redundant areas, area_features, and imports with auto_* produces byte-identical output and canon.lock.json', () => {
    const specs: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'demo-root', private: true, workspaces: ['packages/*'] }),
      'packages/shared/package.json': JSON.stringify({ name: '@demo/shared', exports: { './canon/*': './src/*' } }),
      'packages/app/package.json': JSON.stringify({ name: '@demo/app', exports: { './canon/*': './src/*' } }),
      'specs/shared_types.canon': `
canon 1.0
area shared_types
  owns code "packages/shared/src/shared_types/"

pub enum Tier = tier_free | tier_pro
`,
      'specs/pure_math.canon': `
canon 1.0
area pure_math
  owns code "packages/app/src/math/"

pub rule double_it(n: Int) -> Int
  because "Doubles an integer."
= n * 2
`,
      'specs/io_port.canon': `
canon 1.0
area io_port
  owns code "packages/app/src/io/"
  use shared_types::Tier

pub port Notifier
  because "Sends notifications." ["NP-01"]
{
  op send(tier: Tier) -> Result<Bool, String>
    because "Dispatches notification." ["NP-02"]
}
`,
      'specs/counter.canon': `
canon 1.0
area counter
  owns code "packages/app/src/counter/"
  binds adapter counter_adapter for typescript = "../src/counter.adapter.ts"::counterAdapter

state {
  count: Int = 0
}

pub action bump() -> Int
  because "Increments counter."
{
  state.count := state.count + 1
  return next(state.count)
}
`,
      'src/counter.adapter.ts': `export const counterAdapter = { init() {}, step() {} };\n`,
    };

    const explicitToml = `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
runtime = "shared"
runtime_roots = ["packages/shared/src", "packages/app/src"]
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
adapter_out_dir = "tests/adapters/gen"

[codegen.ts.areas]
shared_types = "packages/shared/src/shared_types"
pure_math = "packages/app/src/math"
io_port = "packages/app/src/io"
counter = "packages/app/src/counter"

[codegen.ts.area_features]
io_port = ["app", "port"]
counter = ["app", "adapter"]

[codegen.ts.imports]
shared_types = "@demo/shared/canon/shared_types"
pure_math = "@demo/app/canon/math"
io_port = "@demo/app/canon/io"
counter = "@demo/app/canon/counter"
`;

    const autoToml = `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[codegen.ts]
features = ["app"]
runtime = "shared"
runtime_roots = ["packages/shared/src", "packages/app/src"]
file_suffix = ".canon.ts"
split = ["types", "rules"]
function_case = "camel"
exports = "pub_only"
adapter_out_dir = "tests/adapters/gen"
auto_areas = true
auto_features = true
auto_imports = true
`;

    const dirExplicit = mkdtempSync(join(tmpdir(), 'canon-w3-explicit-'));
    const dirAuto = mkdtempSync(join(tmpdir(), 'canon-w3-auto-'));
    try {
      writeFiles(dirExplicit, { ...specs, 'canon.toml': explicitToml });
      writeFiles(dirAuto, { ...specs, 'canon.toml': autoToml });

      const r1 = runCli(dirExplicit, ['codegen', '--target', 'ts']);
      expect(r1.status, r1.stdout + r1.stderr).toBe(0);
      const r2 = runCli(dirAuto, ['codegen', '--target', 'ts']);
      expect(r2.status, r2.stdout + r2.stderr).toBe(0);

      const lock1 = JSON.parse(readFileSync(join(dirExplicit, 'canon.lock.json'), 'utf8')) as { targets: { ts: Record<string, string> } };
      const lock2Raw = readFileSync(join(dirAuto, 'canon.lock.json'), 'utf8');
      const lock1Raw = readFileSync(join(dirExplicit, 'canon.lock.json'), 'utf8');
      expect(lock2Raw).toBe(lock1Raw);

      const files = Object.keys(lock1.targets.ts);
      expect(files).toContain('packages/app/src/io/io_port.ports.canon.ts');
      expect(files).toContain('tests/adapters/gen/counter.adapter.canon.ts');
      expect(files.some(f => f.endsWith('pure_math.ports.canon.ts'))).toBe(false);
      expect(files.some(f => f.endsWith('pure_math.adapter.canon.ts'))).toBe(false);
      expect(collectGenerated(dirAuto, files)).toEqual(collectGenerated(dirExplicit, files));

      const ioPortCode = readFileSync(join(dirAuto, 'packages/app/src/io/io_port.ports.canon.ts'), 'utf8');
      expect(ioPortCode).toContain('@demo/shared/canon/shared_types/shared_types.types.canon.ts');

      const chk = runCli(dirAuto, ['check', '--codegen', '--no-cache', '--json']);
      expect(chk.status, chk.stdout + chk.stderr).toBe(0);
    } finally {
      rmSync(dirExplicit, { recursive: true, force: true });
      rmSync(dirAuto, { recursive: true, force: true });
    }
  });

  test('explicit entries override auto-derivation and ambiguous/glob owns code entries are skipped', () => {
    const p1 = parse(
      `canon 1.0
area multi
  owns code "src/a/", "src/b/"
`,
      'multi.canon',
    );
    const p2 = parse(
      `canon 1.0
area glob_area
  owns code "src/g/*.ts"
`,
      'glob.canon',
    );
    const p3 = parse(
      `canon 1.0
area single
  owns code "src/single/"
`,
      'single.canon',
    );
    const p4 = parse(
      `canon 1.0
area overridden
  owns code "src/default_dir/"
`,
      'over.canon',
    );
    const checked = checkProgram([
      { file: 'multi.canon', ast: p1.ast! },
      { file: 'glob.canon', ast: p2.ast! },
      { file: 'single.canon', ast: p3.ast! },
      { file: 'over.canon', ast: p4.ast! },
    ]);
    const areas = deriveAutoCodegenAreas(checked.program, { overridden: 'src/custom_dir' });
    expect(areas).toEqual({ overridden: 'src/custom_dir', single: 'src/single' });

    const pkgFiles = new Map<string, string>([
      ['package.json', JSON.stringify({ name: '@org/root', exports: { './canon/*': './src/*' } })],
    ]);
    const imports = deriveAutoCodegenImportsFromPackages(
      { single: 'src/single', overridden: 'src/custom_dir' },
      { overridden: '@org/manual' },
      pkgFiles,
    );
    expect(imports).toEqual({ single: '@org/root/canon/single', overridden: '@org/manual' });
  });

  test('auto_areas is honored by canon check and stripped under canon codegen --out-dir', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-w3-routing-'));
    try {
      writeFiles(tmp, {
        'package.json': JSON.stringify({ name: '@demo/ws', exports: { './canon/*': './src/*' } }),
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[boundaries]
require_owned = ["src/"]

[codegen.ts]
features = ["app"]
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
auto_areas = true
auto_imports = true
`,
        'specs/calc.canon': `
canon 1.0
area calc
  owns code "src/calc/"

pub rule inc(n: Int) -> Int
  because "Increments integer."
= n + 1
`,
        'src/calc/app.ts': `import { inc } from './calc.rules.canon.ts';\nexport const run = (n: number) => inc(BigInt(n));\n`,
      });
      const outDir = join(tmp, 'custom_out');
      const cg = runCli(tmp, ['codegen', '--target', 'ts', '--out-dir', outDir]);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);
      expect(readFileSync(join(outDir, 'calc.rules.canon.ts'), 'utf8')).toContain('export function inc');

      const cgAuto = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cgAuto.status, cgAuto.stdout + cgAuto.stderr).toBe(0);
      expect(readFileSync(join(tmp, 'src/calc/calc.rules.canon.ts'), 'utf8')).toContain('export function inc');

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      expect(chk.status, chk.stdout + chk.stderr).toBe(0);
      const diags = JSON.parse(chk.stdout) as Array<{ code: string; message: string }>;
      expect(diags.filter(d => d.code === 'E519' && d.message.includes('src/calc/'))).toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('preset = "none" with explicit max_glue_lines still emits W829, and private pure rule compiles into types.canon.ts', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'canon-w3-budget-priv-'));
    try {
      const longGlue = ['export const createHelper = () => 1;', ...Array.from({ length: 12 }, (_, i) => `export const v${i} = ${i};`)].join(
        '\n',
      );
      writeFiles(tmp, {
        'canon.toml': `
[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[hygiene]
preset = "none"
max_glue_lines = 5

[codegen.ts]
features = ["app"]
runtime = "shared"
file_suffix = ".canon.ts"
split = ["types", "rules"]
out_dir = "src/gen"
`,
        'specs/priv_rule.canon': `
canon 1.0
area priv_rule
  owns glue "src/glue/big.ts" implements externs
  binds fn ext_fn = "../src/glue/big.ts"::createHelper

rule helper_even(n: Int) -> Bool
  because "Private helper used by refined alias."
= (n mod 2) == 0

pub type EvenInt = Int where helper_even(self)

pub extern fn ext_fn(x: EvenInt) -> Bool
  because "Consumes refined even int." ["PR-01"]
`,
        'src/glue/big.ts': `${longGlue}\n`,
        'src/use.ts': `import { type EvenInt } from './gen/priv_rule.types.canon.ts';\nexport const id = (x: EvenInt) => x;\n`,
      });
      const cg = runCli(tmp, ['codegen', '--target', 'ts']);
      expect(cg.status, cg.stdout + cg.stderr).toBe(0);
      const typesText = readFileSync(join(tmp, 'src/gen/priv_rule.types.canon.ts'), 'utf8');
      expect(typesText).not.toContain('.rules.canon.ts');
      expect(typesText).toContain('helper_even');

      const chk = runCli(tmp, ['check', '--no-cache', '--json']);
      const diags = JSON.parse(chk.stdout) as Array<{ code: string; message: string }>;
      expect(diags.some(d => d.code === 'W829' && d.message.includes('src/glue/big.ts'))).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
