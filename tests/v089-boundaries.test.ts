import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { computeTargetBoundariesCacheKey } from '../src/cli/check-cache.ts';
import { CanonConfigError, parseCanonConfig } from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface CheckDiag {
  readonly code: string;
  readonly severity: string;
  readonly file: string;
  readonly message: string;
}

function makeWs(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `canon-bnd-${prefix}-`));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function runCheckJson(ws: string): { readonly status: number | null; readonly diagnostics: readonly CheckDiag[] } {
  const res = spawnSync('bun', [BIN, 'check', '--json', '--no-cache'], { cwd: ws, encoding: 'utf8' });
  const parsed = JSON.parse(res.stdout) as CheckDiag[] | { diagnostics?: CheckDiag[] };
  const diagnostics = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
  return { status: res.status, diagnostics };
}

describe('0.8.9 extended [boundaries] rules', () => {
  test('banned_calls supports except, new Date() zero-arg ban, aliases, shadows, and imported helpers', () => {
    const ws = makeWs('banned-except', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
banned_calls = [
  { folders = ["src/core/"], patterns = ["new Date()", "Date.now", "createTokenJudge"], except = ["src/core/egress/send.ts", "src/core/policy/**"] },
]
`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/core.canon': `canon 0.8
area core
  owns code "src/core/"
pub rule check_ok() -> Bool because "Pure." = true
`,
      'src/core/policy/judge.ts': `export function createTokenJudge(): number {
  const t = new Date();
  return t.getTime();
}
`,
      'src/core/egress/send.ts': `export function stamp(): number {
  const d = new Date();
  return Date.now() + d.getTime();
}
`,
      'src/core/logic/ok.ts': `export function parseStamp(ms: number): number {
  class Date { constructor(public readonly v: number) {} }
  const d = new Date(ms);
  const real = new globalThis.Date(ms);
  return d.v + real.getTime();
}
`,
      'src/core/logic/bad.ts': `import { createTokenJudge as ctj } from '../policy/judge.ts';
export function badCalls(): number {
  const a = new Date();
  const D = Date;
  const b = new D();
  return a.getTime() + b.getTime() + ctj();
}
`,
    });

    const out = runCheckJson(ws);
    const e513 = out.diagnostics.filter((d) => d.code === 'E513');
    expect(out.status).toBe(1);
    expect(e513.every((d) => d.file === 'src/core/logic/bad.ts')).toBe(true);
    expect(e513.some((d) => d.message.includes('new Date()'))).toBe(true);
    expect(e513.some((d) => d.message.includes('createTokenJudge'))).toBe(true);
    expect(e513.length).toBe(3);
  });

  test('only_in supports except; shared_areas allows global imports while keeping shared area isolated', () => {
    const ws = makeWs('shared-onlyin', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
shared_areas = ["common"]
only_in = [
  { packages = ["node:*"], folders = ["src/infra/"], except = ["src/infra/pure/"] },
]
`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/common.canon': `canon 0.8
area common
  owns code "src/common/"
pub rule check_ok() -> Bool because "Shared leaf." = true
`,
      'specs/billing.canon': `canon 0.8
area billing
  owns code "src/billing/"
pub rule check_ok() -> Bool because "Uses shared common." = true
`,
      'specs/infra.canon': `canon 0.8
area infra
  owns code "src/infra/"
pub rule check_ok() -> Bool because "Infra." = true
`,
      'src/common/util.ts': `export const id = (x: string): string => x;\n`,
      'src/common/bad.ts': `import { charge } from '../billing/charge.ts';\nexport const b = charge();\n`,
      'src/billing/charge.ts': `import { id } from '../common/util.ts';\nexport const charge = (): string => id('ok');\n`,
      'src/infra/fs.ts': `import { join } from 'node:path';\nexport const p = join('a', 'b');\n`,
      'src/infra/pure/bad.ts': `import { join } from 'node:path';\nexport const p = join('a', 'b');\n`,
    });

    const out = runCheckJson(ws);
    const e504 = out.diagnostics.filter((d) => d.code === 'E504');
    const e512 = out.diagnostics.filter((d) => d.code === 'E512');
    expect(out.status).toBe(1);
    expect(e504.map((d) => d.file)).toEqual(['src/common/bad.ts']);
    expect(e512.map((d) => d.file)).toEqual(['src/infra/pure/bad.ts']);
  });

  test('require_owned (E519), require_extensions (E520), test_location_strict (E521), and forbid_imports (E522)', () => {
    const ws = makeWs('extended-all', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[hygiene]
test_patterns = ["tests/"]

[boundaries]
shared_areas = []
require_owned = ["src/", "shells/"]
test_location_strict = true
require_extensions = [
  { folders = ["src/", "tooling/"] },
]
forbid_imports = [
  { folders = ["tests/"], targets = ["src/"], packages = ["internal-src"] },
  { folders = ["src/core/"], targets = ["packages/packs/"], packages = ["@acme/packs"] },
  { folders = ["src/"], targets = ["packages/metior/src/"], except = ["src/bridge/"] },
]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          jsx: 'react-jsx',
        },
      }),
      'package.json': JSON.stringify({
        name: 'demo',
        private: true,
        exports: { './public': './src/core/pub.ts' },
      }),
      'specs/core.canon': `canon 0.8
area core
  owns code "src/core/", "src/bridge/"
pub rule check_ok() -> Bool because "Core." = true
`,
      'specs/shells.canon': `canon 0.8
area shells
  owns code "shells/"
pub rule check_ok() -> Bool because "Shells." = true
`,
      'specs/tooling.canon': `canon 0.8
area tooling
  owns code "tooling/"
pub rule check_ok() -> Bool because "Tooling." = true
`,
      'src/core/pub.ts': `export const x = 1;\n`,
      'src/core/helper.ts': `export const y = 2;\n`,
      'src/core/good.ts': `import { y } from './helper.ts';\nexport const z = y;\n`,
      'src/core/no_ext.ts': `import { y } from './helper';\nexport const bad = y;\n`,
      'src/core/ui.tsx': `import { y } from './helper';\nexport const view = y;\n`,
      'src/core/bad_pack.ts': `import { p } from '../../packages/packs/p1/index.ts';\nexport const k = p;\n`,
      'src/core/bad_pack_pkg.ts': `import '@acme/packs';\nexport const k = 1;\n`,
      'src/core/bad_metior.ts': `import { m } from '../../packages/metior/src/math.ts';\nexport const k = m;\n`,
      'src/bridge/ok_metior.ts': `import { m } from '../../packages/metior/src/math.ts';\nexport const k = m;\n`,
      'src/core/in_place.test.ts': `import { expect } from 'bun:test';\nexport const e = expect;\n`,
      'src/unclaimed/orphan.ts': `export const o = 1;\n`,
      'packages/packs/p1/index.ts': `export const p = 1;\n`,
      'packages/metior/src/math.ts': `export const m = 1;\n`,
      'tooling/script.ts': `import { y } from '../src/core/helper';\nexport const t = y;\n`,
      'tests/bad.test.ts': `import { expect } from 'bun:test';\nimport { x } from '../src/core/pub.ts';\nexport const v = [expect, x];\n`,
      'tests/good.test.ts': `import { expect } from 'bun:test';\nexport const v = expect;\n`,
    });

    const out = runCheckJson(ws);
    expect(out.status).toBe(1);

    const byCode = (code: string) => out.diagnostics.filter((d) => d.code === code).map((d) => d.file).sort();
    expect(byCode('E519')).toEqual(['src/unclaimed/orphan.ts']);
    expect(byCode('E520')).toEqual(['src/core/no_ext.ts', 'tooling/script.ts']);
    expect(byCode('E521')).toEqual(['src/core/in_place.test.ts', 'src/core/in_place.test.ts']);
    expect(byCode('E522')).toEqual([
      'src/core/bad_metior.ts',
      'src/core/bad_pack.ts',
      'src/core/bad_pack_pkg.ts',
      'tests/bad.test.ts',
    ]);
  });

  test('triggers extended boundary checks even when specs have zero owns code clauses', () => {
    const ws = makeWs('no-owns', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[hygiene]
test_patterns = ["tests/"]

[boundaries]
test_location_strict = true
`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/pure.canon': `canon 0.8
area pure
pub rule check_ok() -> Bool because "Stateless pure area with no owns code." = true
`,
      'src/stray.test.ts': `export const bad = true;\n`,
    });

    const out = runCheckJson(ws);
    expect(out.status).toBe(1);
    expect(out.diagnostics.filter((d) => d.code === 'E521').map((d) => d.file)).toEqual(['src/stray.test.ts']);
  });

  test('regression: banned_calls catches new globalThis/window, default imports, and namespace calls/destructuring', () => {
    const ws = makeWs('banned-imports-global', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
banned_calls = [
  { folders = ["src/core/"], patterns = ["new Date()", "createTokenJudge", "defaultBanned"] },
]
`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/core.canon': `canon 0.8
area core
  owns code "src/core/"
pub rule check_ok() -> Bool because "Core area." = true
`,
      'src/core/judge.ts': `export function createTokenJudge() { return 1; }\nexport default function defaultBanned() { return 2; }\n`,
      'src/core/hit.ts': `import defaultBanned from './judge.ts';
import * as ns from './judge.ts';
const { createTokenJudge: aliasFn } = ns;
const nsAlias = ns;
export function run() {
  const a = new globalThis.Date();
  const b = new window.Date();
  return [a, b, defaultBanned(), ns.createTokenJudge(), ns['createTokenJudge'](), aliasFn(), nsAlias.createTokenJudge()];
}
`,
      'src/core/clean.ts': `import * as ns from './judge.ts';
export function shadowed() {
  const ns = { createTokenJudge: () => 42 };
  return ns.createTokenJudge();
}
`,
    });

    const out = runCheckJson(ws);
    expect(out.status).toBe(1);
    const e513 = out.diagnostics.filter((d) => d.code === 'E513');
    expect(e513.every((d) => d.file === 'src/core/hit.ts')).toBe(true);
    expect(e513.length).toBeGreaterThanOrEqual(7);
  });

  test('regression: forbid_imports strips ?query / #hash suffixes via cleanSpec', () => {
    const ws = makeWs('forbid-query', {
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[boundaries]
forbid_imports = [
  { folders = ["src/core/"], targets = ["src/secret/"], packages = ["forbidden-pkg"] },
]
`,
      'tsconfig.json': JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true } }),
      'specs/core.canon': `canon 0.8
area core
  owns code "src/core/"
pub rule check_ok() -> Bool because "Core area." = true
`,
      'specs/secret.canon': `canon 0.8
area secret
  owns code "src/secret/"
pub rule check_ok() -> Bool because "Secret area." = true
`,
      'src/secret/data.txt': `hidden\n`,
      'src/core/use.ts': `import rawData from '../secret/data.txt?raw';
import pkgVal from 'forbidden-pkg/sub?inline';
export const out = [rawData, pkgVal];
`,
    });

    const out = runCheckJson(ws);
    expect(out.status).toBe(1);
    const e522 = out.diagnostics.filter((d) => d.code === 'E522');
    expect(e522).toHaveLength(2);
    expect(e522.every((d) => d.file === 'src/core/use.ts')).toBe(true);
  });

  test('regression: boundaries cache key includes codegen and parser rejects empty boundary entries', () => {
    const cfgA = parseCanonConfig(`[project]
spec_version = "0.8"
specs_dir = "specs"
[codegen.ts_app]
out_dir = "src/gen-a"
`);
    const cfgB = parseCanonConfig(`[project]
spec_version = "0.8"
specs_dir = "specs"
[codegen.ts_app]
out_dir = "src/gen-b"
`);
    const emptyProg = { areaOrder: [] } as never;
    const keyA = computeTargetBoundariesCacheKey('typescript', cfgA, '/tmp/ws', [], emptyProg);
    const keyB = computeTargetBoundariesCacheKey('typescript', cfgB, '/tmp/ws', [], emptyProg);
    expect(keyA).not.toBe(keyB);

    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nshared_areas = [""]\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nforbid_imports = [{ folders = ["  "], targets = ["src/a/"] }]\n`),
    ).toThrow(CanonConfigError);
    expect(() =>
      parseCanonConfig(`[project]\nspec_version = "0.8"\n[boundaries]\nrequire_extensions = [{ folders = ["src/"], extensions = [] }]\n`),
    ).toThrow(CanonConfigError);
  });
});
