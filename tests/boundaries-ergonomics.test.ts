import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { computeTargetBoundariesCacheKey } from '../src/cli/check-cache.ts';
import { parse, parseCanonConfig, resolveProgram } from '../src/core/index.ts';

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
  const dir = mkdtempSync(join(tmpdir(), `canon-bnd-erg-${prefix}-`));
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

function dummyProgram(
  areaSrc = 'canon 1.0\n\narea core\n  owns code "src/core/"\n',
): NonNullable<ReturnType<typeof resolveProgram>['program']> {
  const parsed = parse(areaSrc, 'specs/core.canon');
  expect(parsed.diagnostics).toEqual([]);
  const resolved = resolveProgram([parsed.ast!]);
  expect(resolved.diagnostics).toEqual([]);
  return resolved.program!;
}

describe('[boundaries] ergonomics (canon 1.0)', () => {
  test('ordered layers: 7-layer stack, except, and multi-stack array-of-arrays', () => {
    const ws = makeWs('layers', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
layers = [
  ["src/l0/", "src/l1/", "src/l2/", "src/l3/", "src/l4/", "src/l5/", "src/l6/"],
  { folders = ["packages/ui/src/tokens/", "packages/ui/src/primitives/", "packages/ui/src/widgets/"], except = ["packages/ui/src/tokens/legacy.ts"] },
]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['src/**/*', 'packages/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'src/l0/base.ts': `export const base = 1;\n`,
      'src/l0/bad.ts': `import { top } from '../l6/top.ts';\nexport const bad = top;\n`,
      'src/l1/mid.ts': `import { base } from '../l0/base.ts';\nexport const mid = base;\n`,
      'src/l2/c.ts': `export const c = 2;\n`,
      'src/l3/d.ts': `export const d = 3;\n`,
      'src/l4/e.ts': `export const e = 4;\n`,
      'src/l5/f.ts': `import { e } from '../l4/e.ts';\nexport const f = e;\n`,
      'src/l6/top.ts': `import { f } from '../l5/f.ts';\nexport const top = f;\n`,
      'packages/ui/src/tokens/color.ts': `export const color = 'blue';\n`,
      'packages/ui/src/tokens/bad.ts': `import { widget } from '../widgets/card.ts';\nexport const bad = widget;\n`,
      'packages/ui/src/tokens/legacy.ts': `import { widget } from '../widgets/card.ts';\nexport const legacy = widget;\n`,
      'packages/ui/src/primitives/box.ts': `import { color } from '../tokens/color.ts';\nexport const box = color;\n`,
      'packages/ui/src/widgets/card.ts': `import { box } from '../primitives/box.ts';\nexport const widget = box;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e522 = diagnostics.filter(d => d.code === 'E522');
    expect(e522.map(d => d.file).sort()).toEqual(['packages/ui/src/tokens/bad.ts', 'src/l0/bad.ts']);
  });

  test('workspace_packages = true rejects undeclared bare and relative cross-package imports and enforces devDependencies only in tests', () => {
    const ws = makeWs('workspace-pkgs', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
workspace_packages = true
`,
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['packages/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'packages/core/package.json': JSON.stringify({ name: '@ws/core', dependencies: {} }),
      'packages/core/src/index.ts': `export const core = 1;\n`,
      'packages/secret/package.json': JSON.stringify({ name: '@ws/secret', dependencies: {} }),
      'packages/secret/src/internal.ts': `export const secret = 2;\n`,
      'packages/testing/package.json': JSON.stringify({ name: '@ws/testing', dependencies: {} }),
      'packages/testing/src/index.ts': `export const mock = 3;\n`,
      'packages/app/package.json': JSON.stringify({
        name: '@ws/app',
        dependencies: { '@ws/core': 'workspace:*' },
        devDependencies: { '@ws/testing': 'workspace:*' },
      }),
      'packages/app/src/ok.ts': `import { core } from '@ws/core';\nimport { core as coreRel } from '../../core/src/index.ts';\nexport const ok = core + coreRel;\n`,
      'packages/app/src/bad-bare.ts': `import { secret } from '@ws/secret';\nexport const bad = secret;\n`,
      'packages/app/src/bad-rel.ts': `import { secret } from '../../secret/src/internal.ts';\nexport const bad = secret;\n`,
      'packages/app/src/bad-dev-in-prod.ts': `import { mock } from '@ws/testing';\nexport const bad = mock;\n`,
      'packages/app/src/ok.test.ts': `import { mock } from '@ws/testing';\nexport const ok = mock;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e522 = diagnostics.filter(d => d.code === 'E522');
    expect(e522.map(d => d.file).sort()).toEqual([
      'packages/app/src/bad-bare.ts',
      'packages/app/src/bad-dev-in-prod.ts',
      'packages/app/src/bad-rel.ts',
    ]);
  });

  test('barrel glob shorthand and auto_barrel enforce E517 for outsiders while allowing intra-folder, barrel, and except', () => {
    const ws = makeWs('barrels', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
barrel = ["packages/ui/src/*/"]
auto_barrel = { file = "index.ts", roots = ["src/features/"], except = ["src/consumer/exempt.ts"] }
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['packages/**/*', 'src/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'packages/ui/src/button/internal.ts': `export const btnImpl = 'btn';\n`,
      'packages/ui/src/button/index.ts': `export { btnImpl } from './internal.ts';\n`,
      'packages/ui/src/button/sibling.ts': `import { btnImpl } from './internal.ts';\nexport const s = btnImpl;\n`,
      'src/features/auth/secret.ts': `export const authSecret = 'x';\n`,
      'src/features/auth/index.ts': `export { authSecret } from './secret.ts';\n`,
      'src/features/auth/helper.ts': `import { authSecret } from './secret.ts';\nexport const h = authSecret;\n`,
      'src/consumer/ok.ts': `import { btnImpl } from '../../packages/ui/src/button/index.ts';\nimport { authSecret } from '../features/auth/index.ts';\nexport const ok = btnImpl + authSecret;\n`,
      'src/consumer/exempt.ts': `import { authSecret } from '../features/auth/secret.ts';\nexport const ex = authSecret;\n`,
      'src/consumer/bad-glob.ts': `import { btnImpl } from '../../packages/ui/src/button/internal.ts';\nexport const bad = btnImpl;\n`,
      'src/consumer/bad-auto.ts': `import { authSecret } from '../features/auth/secret.ts';\nexport const bad = authSecret;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e517 = diagnostics.filter(d => d.code === 'E517');
    expect(e517.map(d => d.file).sort()).toEqual(['src/consumer/bad-auto.ts', 'src/consumer/bad-glob.ts']);
  });

  test('optional arrays default to [] and enum_branch_allow derives folders from owns code and [codegen.ts.areas]', () => {
    const cfg = parseCanonConfig(`[project]
spec_version = "1.0"

[boundaries]
forbid_imports = [{ folders = ["src/a/"], packages = ["lodash"] }]
enum_branch_allow = [{ enum = "Stage", area = "core", areas = ["recall", "filing"] }]
layers = ["src/l0/", "src/l1/"]
barrel = ["packages/ui/src/*/"]
auto_barrel = "index.ts"
`);
    expect(cfg.boundaries.forbid_imports?.[0]).toEqual({ folders: ['src/a/'], targets: [], packages: ['lodash'], except: [] });
    expect(cfg.boundaries.enum_branch_allow?.[0]).toEqual({
      enum: 'Stage',
      area: 'core',
      folders: [],
      areas: ['recall', 'filing'],
      except: [],
    });
    expect(cfg.boundaries.layers).toEqual([{ folders: ['src/l0/', 'src/l1/'], except: [] }]);
    expect(cfg.boundaries.barrel_rules).toEqual([{ file: 'index.ts', folders: ['packages/ui/src/*/'], except: [] }]);
    expect(cfg.boundaries.auto_barrel).toEqual({ file: 'index.ts', roots: [], except: [] });

    const ws = makeWs('enum-derive', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[codegen.ts]
out_dir = "src/gen"

[codegen.ts.areas]
filing = "src/filing"

[boundaries]
enum_branch_allow = [{ enum = "Stage", area = "core", areas = ["recall", "filing"] }]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'specs/core.canon': `canon 1.0

area core
  owns code "src/core/"
  owns enum Stage

pub enum Stage = open | closed
`,
      'specs/recall.canon': `canon 1.0

area recall
  owns code "src/recall/"
`,
      'specs/filing.canon': `canon 1.0

area filing
`,
      'src/core/stage.ts': `export type Stage = 'open' | 'closed';\nexport const Stage = { open: 'open', closed: 'closed' } as const;\n`,
      'src/recall/use.ts': `import { Stage } from '../core/stage.ts';\nexport const isOpen = (s: Stage) => s === Stage.open;\n`,
      'src/filing/use.ts': `import { Stage } from '../core/stage.ts';\nexport const isClosed = (s: Stage) => s === Stage.closed;\n`,
      'src/other/bad.ts': `import { Stage } from '../core/stage.ts';\nexport const isOpen = (s: Stage) => s === Stage.open;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e505 = diagnostics.filter(d => d.code === 'E505');
    expect(e505.map(d => d.file)).toEqual(['src/other/bad.ts']);
  });

  test('boundary cache key invalidates when layers or workspace package.json changes', () => {
    const ws = makeWs('cache-inv', {
      'package.json': JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }),
      'packages/a/package.json': JSON.stringify({ name: '@ws/a', dependencies: {} }),
      'packages/b/package.json': JSON.stringify({ name: '@ws/b', dependencies: {} }),
    });
    const program = dummyProgram();
    const files = [{ path: 'packages/a/src/index.ts', content: 'export const a = 1;\n' }];

    const cfg1 = parseCanonConfig(
      `[project]\nspec_version = "1.0"\n[boundaries]\nlayers = ["src/a/", "src/b/"]\nworkspace_packages = true\n`,
    );
    const cfg2 = parseCanonConfig(
      `[project]\nspec_version = "1.0"\n[boundaries]\nlayers = ["src/b/", "src/a/"]\nworkspace_packages = true\n`,
    );

    const k1 = computeTargetBoundariesCacheKey('typescript', cfg1, ws, files, program);
    const k2 = computeTargetBoundariesCacheKey('typescript', cfg2, ws, files, program);
    expect(k2).not.toBe(k1);

    writeFileSync(join(ws, 'packages/a/package.json'), JSON.stringify({ name: '@ws/a', dependencies: { '@ws/b': 'workspace:*' } }), 'utf8');
    const k3 = computeTargetBoundariesCacheKey('typescript', cfg1, ws, files, program);
    expect(k3).not.toBe(k1);
  });

  test('root package.json owns root src/, recursive workspaces/** >2 levels deep, and nested barrel E517 deduplication', () => {
    const wsRootAndDeep = makeWs('root-and-deep', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
workspace_packages = true
`,
      'package.json': JSON.stringify({
        name: 'mono',
        private: true,
        workspaces: ['modules/**'],
        devDependencies: { '@ws/deep': 'workspace:*' },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['src/**/*', 'modules/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'modules/group/sub/deep/package.json': JSON.stringify({ name: '@ws/deep', dependencies: {} }),
      'modules/group/sub/deep/src/internal.ts': `export const deepVal = 1;\n`,
      'modules/group/sub/other/package.json': JSON.stringify({ name: '@ws/other', dependencies: {} }),
      'modules/group/sub/other/src/index.ts': `export const otherVal = 2;\n`,
      'modules/group/sub/other/src/bad.ts': `import { deepVal } from '@ws/deep/src/internal';\nexport const bad = deepVal;\n`,
      'src/bad-root-undeclared.ts': `import { otherVal } from '@ws/other/src/index';\nexport const bad = otherVal;\n`,
      'src/bad-root-dev.ts': `import { deepVal } from '@ws/deep';\nexport const bad = deepVal;\n`,
      'src/ok-root-dev.test.ts': `import { deepVal } from '@ws/deep';\nexport const ok = deepVal;\n`,
    });

    const res1 = runCheckJson(wsRootAndDeep);
    expect(
      res1.diagnostics
        .filter(d => d.code === 'E522')
        .map(d => d.file)
        .sort(),
    ).toEqual(['modules/group/sub/other/src/bad.ts', 'src/bad-root-dev.ts', 'src/bad-root-undeclared.ts']);

    const wsNested = makeWs('nested-barrel', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
barrel = ["src/outer/"]
auto_barrel = { file = "index.ts", roots = ["src/outer/"] }
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['src/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'src/outer/index.ts': `export { secret } from './inner/index.ts';\n`,
      'src/outer/inner/index.ts': `export { secret } from './secret.ts';\n`,
      'src/outer/inner/secret.ts': `export const secret = 42;\n`,
      'src/caller/bad.ts': `import { secret } from '../outer/inner/secret.ts';\nexport const bad = secret;\n`,
    });

    const res2 = runCheckJson(wsNested);
    expect(res2.diagnostics.filter(d => d.code === 'E517').map(d => d.file)).toEqual(['src/caller/bad.ts']);
  });

  test('enforces positive DAG [boundaries.graphs] and from_areas / to_areas without duplicate folders', () => {
    const ws = makeWs('graphs-and-areas', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[code_areas]
core_kernel = ["src/core/"]
store = ["src/store/"]
packs = ["src/packs/"]

[boundaries]
forbid_imports = [
  { from_areas = ["core_kernel", "store"], to_areas = ["packs"] },
]
allow_imports = [
  { from_areas = ["leaf"], local_only = true, allow_packages = ["zod"], allow_dynamic = false },
]

[boundaries.graphs."packages/metior/src/"]
protocol = []
decimal = []
units = ["decimal"]
amounts = ["decimal", "units"]
time = ["decimal"]
bridge = ["decimal", "units", "amounts", "time"]
grounding = ["decimal", "units", "time"]

[boundaries.graphs."packages/ui/src/"]
theme = []
a11y = ["theme"]
chrome = ["theme", "a11y"]
primitives = ["theme", "a11y", "chrome"]
epistemic = ["theme", "a11y", "chrome"]
embed = ["theme", "a11y", "chrome", "epistemic"]
ssr = ["theme"]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['packages/**/*', 'src/**/*'],
      }),
      'specs/leaf.canon': `canon 1.0\n\narea leaf\n  owns code "src/leaf/"\n`,
      'packages/metior/src/decimal/d.ts': `export const d = 1;\n`,
      'packages/metior/src/decimal/d2.ts': `import { d } from './d.ts';\nexport const d2 = d;\n`,
      'packages/metior/src/units/u.ts': `import { d } from '../decimal/d.ts';\nexport const u = d;\n`,
      'packages/metior/src/amounts/a.ts': `export const a = 2;\n`,
      'packages/metior/src/time/ok.ts': `import { d } from '../decimal/d.ts';\nexport const t = d;\n`,
      'packages/metior/src/time/bad.ts': `import { u } from '../units/u.ts';\nexport const tb = u;\n`,
      'packages/metior/src/grounding/ok.ts': `import { t } from '../time/ok.ts';\nexport const g = t;\n`,
      'packages/metior/src/grounding/bad.ts': `import { a } from '../amounts/a.ts';\nexport const gb = a;\n`,
      'packages/ui/src/theme/th.ts': `export const th = 1;\n`,
      'packages/ui/src/a11y/a11y.ts': `export const al = 1;\n`,
      'packages/ui/src/ssr/ok.ts': `import { th } from '../theme/th.ts';\nexport const s = th;\n`,
      'packages/ui/src/ssr/bad.ts': `import { al } from '../a11y/a11y.ts';\nexport const sb = al;\n`,
      'src/packs/p.ts': `export const p = 1;\n`,
      'src/core/bad.ts': `import { p } from '../packs/p.ts';\nexport const cb = p;\n`,
      'src/store/bad.ts': `import { p } from '../packs/p.ts';\nexport const sb = p;\n`,
      'src/leaf/ok.ts': `export const ok = 1;\n`,
      'src/leaf/bad.ts': `import { p } from '../packs/p.ts';\nexport const lb = p;\n`,
    });

    const res = runCheckJson(ws);
    const e522Files = res.diagnostics
      .filter(d => d.code === 'E522')
      .map(d => d.file)
      .sort();
    expect(e522Files).toEqual([
      'packages/metior/src/grounding/bad.ts',
      'packages/metior/src/time/bad.ts',
      'packages/ui/src/ssr/bad.ts',
      'src/core/bad.ts',
      'src/leaf/bad.ts',
      'src/store/bad.ts',
    ]);
  });

  test('workspace_packages ignores Node #imports subpath aliases and exempts test files while still flagging undeclared prod imports', () => {
    const ws = makeWs('ws-hash-and-tests', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[hygiene]
test_patterns = ["**/*.test.ts", "**/tests/**"]

[boundaries]
workspace_packages = true
`,
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'] }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['packages/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'packages/secret/package.json': JSON.stringify({ name: '@ws/secret', dependencies: {} }),
      'packages/secret/src/index.ts': `export const secret = 1;\n`,
      'packages/app/package.json': JSON.stringify({ name: '@ws/app', imports: { '#services/*': './src/services/*.ts' }, dependencies: {} }),
      'packages/app/src/services/foo.ts': `export const foo = 2;\n`,
      'packages/app/src/ok-hash.ts': `import { foo } from '#services/foo';\nexport const ok = foo;\n`,
      'packages/app/src/bad-prod.ts': `import { secret } from '@ws/secret';\nexport const bad = secret;\n`,
      'packages/app/src/ok.test.ts': `import { secret } from '@ws/secret';\nexport const ok = secret;\n`,
      'packages/app/tests/helper.ts': `import { secret } from '@ws/secret';\nexport const ok = secret;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e522 = diagnostics.filter(d => d.code === 'E522');
    expect(e522.map(d => d.file)).toEqual(['packages/app/src/bad-prod.ts']);
  });

  test('barrel supports mixed string and inline table entries and never matches the parent dir of a glob wildcard', () => {
    const cfg = parseCanonConfig(`[project]
spec_version = "1.0"

[boundaries]
barrel = ["packages/ui/src/*/", { file = "public.ts", folders = ["src/api/"], except = ["src/api/internal/"] }]
`);
    expect(cfg.boundaries.barrel_rules).toEqual([
      { file: 'index.ts', folders: ['packages/ui/src/*/'], except: [] },
      { file: 'public.ts', folders: ['src/api/'], except: ['src/api/internal/'] },
    ]);

    const ws = makeWs('barrel-mixed-parent', {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[boundaries]
barrel = ["packages/ui/src/*/", { file = "public.ts", folders = ["src/api/"] }]
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, noEmit: true },
        include: ['packages/**/*', 'src/**/*'],
      }),
      'specs/app.canon': `canon 1.0\n\narea app\n`,
      'packages/ui/src/index.ts': `export const parentRoot = 'root';\n`,
      'packages/ui/src/root-helper.ts': `export const rootHelper = 'h';\n`,
      'packages/ui/src/theme/tokens.ts': `export const token = 't';\n`,
      'packages/ui/src/theme/index.ts': `export { token } from './tokens.ts';\n`,
      'src/api/secret.ts': `export const apiSecret = 's';\n`,
      'src/api/public.ts': `export { apiSecret } from './secret.ts';\n`,
      'src/consumer/ok-parent.ts': `import { rootHelper } from '../../packages/ui/src/root-helper.ts';\nimport { token } from '../../packages/ui/src/theme/index.ts';\nimport { apiSecret } from '../api/public.ts';\nexport const ok = rootHelper + token + apiSecret;\n`,
      'src/consumer/bad-child.ts': `import { token } from '../../packages/ui/src/theme/tokens.ts';\nexport const bad = token;\n`,
      'src/consumer/bad-api.ts': `import { apiSecret } from '../api/secret.ts';\nexport const bad = apiSecret;\n`,
    });

    const { diagnostics } = runCheckJson(ws);
    const e517 = diagnostics.filter(d => d.code === 'E517');
    expect(e517.map(d => d.file).sort()).toEqual(['src/consumer/bad-api.ts', 'src/consumer/bad-child.ts']);
  });
});
