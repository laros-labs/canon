import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { CanonConfigError, parseCanonConfig } from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface DiagOut {
  readonly code: string;
  readonly severity: string;
  readonly file: string;
  readonly message: string;
}

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-v0810-tool-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCli(ws: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync('bun', [BIN, ...args], { cwd: ws, encoding: 'utf8' });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function parseDiags(stdout: string): DiagOut[] {
  const parsed = JSON.parse(stdout) as DiagOut[] | { diagnostics?: DiagOut[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

describe('0.8.10 generic tooling absorption', () => {
  test('canon exports catalogs barrel re-exports (named and star) with signatures and JSDoc', () => {
    const ws = makeWs('exports', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n`,
      'specs/common.canon': `canon 0.8\narea common\n  owns code "src/common/"\nrule ok() -> Bool because "Shared common area." = true\n`,
      'src/common/index.ts': `export { add, hiddenAlias } from './math.ts';\nexport * from './types.ts';\n`,
      'src/common/math.ts': `/** Adds two numbers cleanly. */\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n/** Re-exported arrow helper. */\nexport const hiddenAlias = (x: string): string => x.trim();\nexport const notExportedByBarrel = (): number => 1;\n`,
      'src/common/types.ts': `/** Shared identifier alias. */\nexport type ItemId = string;\n/** Boxed value shape. */\nexport interface Box<T> {\n  readonly value: T;\n}\n`,
    });

    const jsonRes = runCli(ws, ['exports', '--file', 'src/common/index.ts', '--json']);
    expect(jsonRes.status).toBe(0);
    const data = JSON.parse(jsonRes.stdout) as { entries: { file: string; name: string; signature: string; doc: string }[] };
    expect(data.entries.map(e => e.name)).toEqual(['add', 'hiddenAlias', 'ItemId', 'Box']);
    expect(data.entries.find(e => e.name === 'add')?.doc).toBe('Adds two numbers cleanly.');
    expect(data.entries.find(e => e.name === 'add')?.file).toBe('src/common/math.ts');

    const areaRes = runCli(ws, ['exports', '--area', 'common']);
    expect(areaRes.status).toBe(0);
    expect(areaRes.stdout).toContain('src/common/math.ts');
    expect(areaRes.stdout).toContain('export function add(a: number, b: number): number - Adds two numbers cleanly.');
    expect(areaRes.stdout).not.toContain('notExportedByBarrel');
  });

  test('[boundaries].enum_branch_allow permits listed folders while keeping E505 outside and in except', () => {
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nenum_branch_allow = [{ enum = "", folders = ["src/"] }]\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nenum_branch_allow = [{ enum = "ClaimOp", folders = [] }]\n`),
    ).toThrow(CanonConfigError);

    const ws = makeWs('enum-allow', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
enum_branch_allow = [
  { enum = "ClaimOp", area = "values", folders = ["src/core/ranking/", "src/core/resolve/"], except = ["src/core/resolve/legacy/"] },
]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/values.canon': `canon 0.8
area values
  owns code "src/core/values/"
  owns enum ClaimOp
enum ClaimOp = assert | retract | challenge
`,
      'src/core/values/owner.ts': `export function f(op: string): number { return op === 'assert' ? 1 : 0; }\n`,
      'src/core/ranking/allowed.ts': `export function rank(claimOp: 'assert' | 'retract' | 'challenge'): number {\n  switch (claimOp) {\n    case 'assert': return 1;\n    case 'retract': return 2;\n    case 'challenge': return 3;\n  }\n}\n`,
      'src/core/resolve/legacy/blocked.ts': `export function legacy(claimOp: 'assert' | 'retract' | 'challenge'): number {\n  switch (claimOp) {\n    case 'assert': return 1;\n    case 'retract': return 2;\n    case 'challenge': return 3;\n  }\n}\n`,
      'src/ui/blocked.ts': `export function ui(claimOp: 'assert' | 'retract' | 'challenge'): number {\n  switch (claimOp) {\n    case 'assert': return 1;\n    case 'retract': return 2;\n    case 'challenge': return 3;\n  }\n}\n`,
    });

    const out = runCli(ws, ['check', '--json', '--no-cache']);
    const e505 = parseDiags(out.stdout).filter(d => d.code === 'E505');
    expect(out.status).toBe(1);
    expect(e505.some(d => d.file === 'src/core/ranking/allowed.ts')).toBe(false);
    expect(e505.some(d => d.file === 'src/core/resolve/legacy/blocked.ts')).toBe(true);
    expect(e505.some(d => d.file === 'src/ui/blocked.ts')).toBe(true);
  });

  test('[boundaries].allow_imports enforces local_only, allow_packages, allow_dynamic = false, and except', () => {
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nallow_imports = [{ folders = [], local_only = true }]\n`),
    ).toThrow(CanonConfigError);

    const ws = makeWs('allow-imp', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
allow_imports = [
  { folders = ["shells/site/src/"], local_only = true, allow_packages = ["preact"], allow_dynamic = false, except = ["shells/site/src/dev/**"] },
]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'specs/site.canon': `canon 0.8\narea site\n  owns code "shells/site/src/"\nrule ok() -> Bool because "Site isolation." = true\n`,
      'shells/site/src/util.ts': `export const x = 1;\n`,
      'shells/site/src/good.ts': `import { h } from 'preact';\nimport { x } from './util.ts';\nexport const ok = () => [h, x];\n`,
      'shells/site/src/dev/ok.ts': `import { readFileSync } from 'node:fs';\nexport const d = (m: string) => [readFileSync, import(m)];\n`,
      'src/core/secret.ts': `export const secret = 42;\n`,
      'shells/site/src/bad_escape.ts': `import { secret } from '../../../src/core/secret.ts';\nexport const b = () => secret;\n`,
      'shells/site/src/bad_pkg.ts': `import { readFileSync } from 'node:fs';\nexport const b = () => readFileSync;\n`,
      'shells/site/src/bad_dyn.ts': `export const load = (p: string) => import(p);\n`,
      'shells/site/src/bad_req.ts': `export const req = (p: string) => require(p);\n`,
    });

    const out = runCli(ws, ['check', '--json', '--no-cache']);
    const e522 = parseDiags(out.stdout).filter(d => d.code === 'E522');
    expect(out.status).toBe(1);
    expect(e522.some(d => d.file === 'shells/site/src/good.ts')).toBe(false);
    expect(e522.some(d => d.file === 'shells/site/src/dev/ok.ts')).toBe(false);
    expect(e522.some(d => d.file === 'shells/site/src/bad_escape.ts')).toBe(true);
    expect(e522.some(d => d.file === 'shells/site/src/bad_pkg.ts')).toBe(true);
    expect(e522.some(d => d.file === 'shells/site/src/bad_dyn.ts')).toBe(true);
    expect(e522.some(d => d.file === 'shells/site/src/bad_req.ts')).toBe(true);
  });

  test('review fixes: allow_imports tsconfig aliases, Python enum_branch_allow/allow_imports parity, and canon exports edge cases', () => {
    // 1. TS allow_imports with tsconfig path alias resolving inside governed folder
    const aliasWs = makeWs('allow-alias', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n[boundaries]\nallow_imports = [{ folders = ["shells/site/src/"], local_only = true, allow_packages = [] }]\n`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          baseUrl: '.',
          paths: { '@site/*': ['shells/site/src/*'], '@core/*': ['src/core/*'] },
        },
      }),
      'specs/site.canon': `canon 0.8\narea site\n  owns code "shells/site/src/"\nrule ok() -> Bool because "Site isolation with aliases." = true\n`,
      'shells/site/src/lib.ts': `export const v = 1;\n`,
      'src/core/priv.ts': `export const p = 2;\n`,
      'shells/site/src/ok_alias.ts': `import { v } from '@site/lib.ts';\nexport const x = v;\n`,
      'shells/site/src/bad_alias.ts': `import { p } from '@core/priv.ts';\nexport const y = p;\n`,
    });
    const aliasDiags = parseDiags(runCli(aliasWs, ['check', '--json', '--no-cache']).stdout).filter(d => d.code === 'E522');
    expect(aliasDiags.some(d => d.file === 'shells/site/src/ok_alias.ts')).toBe(false);
    expect(aliasDiags.some(d => d.file === 'shells/site/src/bad_alias.ts')).toBe(true);

    // 2. Python parity for enum_branch_allow and allow_imports
    const pyWs = makeWs('py-parity', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "python"

[boundaries]
enum_branch_allow = [{ enum = "ClaimOp", area = "values", folders = ["pkg/ranking/"], except = ["pkg/ranking/legacy/"] }]
allow_imports = [{ folders = ["site/"], local_only = true, allow_packages = ["preact"] }]
`,
      'specs/values.canon': `canon 0.8\narea values\n  owns code "pkg/values/"\n  owns enum ClaimOp\nenum ClaimOp = assert | retract | challenge\n`,
      'pkg/values/__init__.py': '',
      'pkg/ranking/ok.py': `def rank(op):\n    match op:\n        case "assert": return 1\n        case "retract": return 2\n        case "challenge": return 3\n`,
      'pkg/ranking/legacy/bad.py': `def legacy(op):\n    match op:\n        case "assert": return 1\n        case "retract": return 2\n        case "challenge": return 3\n`,
      'site/good.py': `from .util import helper\nimport preact\n`,
      'site/util.py': `def helper(): return 1\n`,
      'site/bad.py': `import json\n`,
    });
    const pyRes = runCli(pyWs, ['check', '--json', '--no-cache']);
    const pyDiags = parseDiags(pyRes.stdout);
    expect(pyDiags.some(d => d.code === 'E505' && d.file === 'pkg/ranking/ok.py')).toBe(false);
    expect(pyDiags.some(d => d.code === 'E505' && d.file === 'pkg/ranking/legacy/bad.py')).toBe(true);
    expect(pyDiags.some(d => d.code === 'E522' && d.file === 'site/good.py')).toBe(false);
    expect(pyDiags.some(d => d.code === 'E522' && d.file === 'site/bad.py')).toBe(true);

    // 3. canon exports edge cases (.js ESM specifier, export * as ns, alias, local export, export default, dir --file)
    const expWs = makeWs('exp-edges', {
      'src/barrel/index.ts': `export { internalFn as publicFn } from './impl.js';\nexport * as ns from './ns.js';\nexport { localVal };\nconst localVal = 42;\nexport default function () { return localVal; }\n`,
      'src/barrel/impl.ts': `/** Internal helper. */\nexport function internalFn(x: number): number { return x; }\n`,
      'src/barrel/ns.ts': `export const k = 1;\n`,
      'src/empty_dir/a.ts': `export const a = 1;\n`,
    });
    const expRes = runCli(expWs, ['exports', '--file', 'src/barrel', '--json']);
    expect(expRes.status).toBe(0);
    const expEntries = (JSON.parse(expRes.stdout) as { entries: { name: string; signature: string }[] }).entries;
    expect(expEntries.map(e => e.name)).toContain('publicFn');
    expect(expEntries.map(e => e.name)).toContain('ns');
    expect(expEntries.map(e => e.name)).toContain('localVal');
    expect(expEntries.map(e => e.name)).toContain('default');
    const badDir = runCli(expWs, ['exports', '--file', 'src/empty_dir']);
    expect(badDir.status).toBe(2);
    expect(badDir.stderr).toContain('is a directory');

    // 4. refined_alias over String(format: email) preserves format check in TS and Python codegen
    const fmtAliasWs = makeWs('fmt-alias', {
      'canon.toml': `[project]\nspec_version = "0.8"\nspecs_dir = "specs"\ntarget = "typescript"\n`,
      'specs/mail.canon': `canon 0.8\narea mail\ntype WorkEmail = String(format: email) where self != ""\ntype BadEmail = String(format: email) where self == "not-an-email"\nrule check_mail(e: WorkEmail, b: BadEmail) -> Bool because "Accepts valid work emails." = true\n`,
    });
    const cgTs = runCli(fmtAliasWs, ['codegen', '--target', 'ts', '--out-dir', 'out/ts']);
    expect(cgTs.status).toBe(0);
    const cgPy = runCli(fmtAliasWs, ['codegen', '--target', 'python', '--out-dir', 'out/py']);
    expect(cgPy.status).toBe(0);
    const tsOracle = require('node:fs').readFileSync(join(fmtAliasWs, 'out/ts/mail.oracle.gen.ts'), 'utf8') as string;
    const pyOracle = require('node:fs').readFileSync(join(fmtAliasWs, 'out/py/mail_oracle_gen.py'), 'utf8') as string;
    expect(tsOracle).toContain('checkStringFormat(v, "email")');
    expect(tsOracle).toContain('["not-an-email"].filter((v: string) => checkStringFormat(v, "email") && wf_BadEmail(v))');
    expect(pyOracle).toContain('_check_string_format(_v, "email")');
    expect(pyOracle).toContain('max_size=min(d[2], 64)');
  });
});
