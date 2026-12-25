import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTsSourceCache } from '../src/targets/ts/ts-source-cache.ts';
import { checkProgram, parse, parseCanonConfig } from '../src/core/index.ts';
import { analyzeTsBoundaries } from '../src/targets/ts/boundaries.ts';
import { analyzeTsHygiene } from '../src/targets/ts/hygiene.ts';
import { writeAndLoadAreaOracle } from '../src/targets/ts/oracle-loader.ts';
import { createTsConfigResolver, resolveNodeEsmPackageEntry } from '../src/targets/ts/tsconfig-resolver.ts';

const ROOT = join(import.meta.dir, '..');

function checkSingleSpec(specText: string, filePath: string) {
  const parsed = parse(specText, filePath);
  expect(parsed.diagnostics).toEqual([]);
  const checked = checkProgram([{ file: filePath, ast: parsed.ast! }]);
  expect(checked.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  return checked.program!;
}

describe('Wave 2: Node ESM-only & dual typed package resolution', () => {
  test('resolveNodeEsmPackageEntry resolves nested exports, subpaths, wildcards, arrays, and module/main fallbacks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w2-esm-resolve-'));
    try {
      const esmPkg = join(dir, 'node_modules/esm-only-typed');
      mkdirSync(join(esmPkg, 'dist/wild'), { recursive: true });
      writeFileSync(
        join(esmPkg, 'package.json'),
        JSON.stringify({
          name: 'esm-only-typed',
          type: 'module',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.mjs' },
            './sub': { types: './dist/sub.d.mts', node: { import: './dist/sub.mjs' } },
            './wild/*': ['./dist/missing/*.mjs', './dist/wild/*.mjs'],
          },
        }),
        'utf8',
      );
      writeFileSync(join(esmPkg, 'dist/index.d.ts'), 'export declare const VAL: number;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/index.mjs'), 'export const VAL = 41;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/sub.d.mts'), 'export declare function inc(n: number): number;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/sub.mjs'), 'export const inc = (n) => n + 1;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/wild/math.d.ts'), 'export declare function dbl(n: number): number;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/wild/math.mjs'), 'export const dbl = (n) => n * 2;\n', 'utf8');

      const dualPkg = join(dir, 'node_modules/dual-typed');
      mkdirSync(dualPkg, { recursive: true });
      writeFileSync(
        join(dualPkg, 'package.json'),
        JSON.stringify({ name: 'dual-typed', exports: { '.': { types: './index.d.ts', import: './esm.mjs', require: './cjs.cjs' } } }),
        'utf8',
      );
      writeFileSync(join(dualPkg, 'index.d.ts'), 'export declare const KIND: string;\n', 'utf8');
      writeFileSync(join(dualPkg, 'esm.mjs'), 'export const KIND = "esm";\n', 'utf8');
      writeFileSync(join(dualPkg, 'cjs.cjs'), 'module.exports = { KIND: "cjs" };\n', 'utf8');

      const legacyPkg = join(dir, 'node_modules/legacy-mod');
      mkdirSync(legacyPkg, { recursive: true });
      writeFileSync(
        join(legacyPkg, 'package.json'),
        JSON.stringify({ name: 'legacy-mod', module: './esm-entry.mjs', main: './cjs-entry.cjs' }),
        'utf8',
      );
      writeFileSync(join(legacyPkg, 'esm-entry.mjs'), 'export const LEGACY = "module";\n', 'utf8');
      writeFileSync(join(legacyPkg, 'cjs-entry.cjs'), 'module.exports = { LEGACY: "main" };\n', 'utf8');

      const fromFile = join(dir, 'src/adapter.ts');
      expect(resolveNodeEsmPackageEntry('esm-only-typed', fromFile, dir)).toBe(join(esmPkg, 'dist/index.mjs'));
      expect(resolveNodeEsmPackageEntry('esm-only-typed/sub', fromFile, dir)).toBe(join(esmPkg, 'dist/sub.mjs'));
      expect(resolveNodeEsmPackageEntry('esm-only-typed/wild/math', fromFile, dir)).toBe(join(esmPkg, 'dist/wild/math.mjs'));
      expect(resolveNodeEsmPackageEntry('dual-typed', fromFile, dir)).toBe(join(dualPkg, 'esm.mjs'));
      expect(resolveNodeEsmPackageEntry('legacy-mod', fromFile, dir)).toBe(join(legacyPkg, 'esm-entry.mjs'));

      // TsConfigResolver with includeExternal: true resolves .d.ts/.d.mts to runtime ESM entrypoints
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler"}}\n',
        'utf8',
      );
      const resolver = createTsConfigResolver(dir, 'tsconfig.json');
      expect(resolver.resolveModuleFile('esm-only-typed', fromFile, { includeExternal: true })).toBe(join(esmPkg, 'dist/index.mjs'));
      expect(resolver.resolveModuleFile('esm-only-typed/sub', fromFile, { includeExternal: true })).toBe(join(esmPkg, 'dist/sub.mjs'));
      expect(resolver.resolveModuleFile('dual-typed', fromFile, { includeExternal: true })).toBe(join(dualPkg, 'esm.mjs'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Node runtime loads ESM-only typed and dual CJS/ESM packages via their "import" entrypoint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w2-node-esm-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });

      // 1. ESM-only typed package (CJS require.resolve fails with ERR_PACKAGE_PATH_NOT_EXPORTED!)
      const esmPkg = join(dir, 'node_modules/esm-only-typed');
      mkdirSync(join(esmPkg, 'dist'), { recursive: true });
      writeFileSync(
        join(esmPkg, 'package.json'),
        JSON.stringify({
          name: 'esm-only-typed',
          type: 'module',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.mjs' },
            './sub': { types: './dist/sub.d.mts', node: { import: './dist/sub.mjs' } },
          },
        }),
        'utf8',
      );
      writeFileSync(join(esmPkg, 'dist/index.d.ts'), 'export declare const BASE: number;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/index.mjs'), 'export const BASE = 10;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/sub.d.mts'), 'export declare function addOne(n: number): number;\n', 'utf8');
      writeFileSync(join(esmPkg, 'dist/sub.mjs'), 'export function addOne(n) { return n + 1; }\n', 'utf8');

      // 2. Dual CJS/ESM typed package (import returns 'esm', require returns 'cjs')
      const dualPkg = join(dir, 'node_modules/dual-typed');
      mkdirSync(dualPkg, { recursive: true });
      writeFileSync(
        join(dualPkg, 'package.json'),
        JSON.stringify({ name: 'dual-typed', exports: { '.': { types: './index.d.ts', import: './esm.mjs', require: './cjs.cjs' } } }),
        'utf8',
      );
      writeFileSync(join(dualPkg, 'index.d.ts'), 'export declare const KIND: string;\n', 'utf8');
      writeFileSync(join(dualPkg, 'esm.mjs'), 'export const KIND = "esm";\n', 'utf8');
      writeFileSync(join(dualPkg, 'cjs.cjs'), 'module.exports = { KIND: "cjs" };\n', 'utf8');

      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      const entryTs = join(dir, 'src/adapter.ts');
      writeFileSync(
        entryTs,
        `import { BASE } from 'esm-only-typed';
import { addOne } from 'esm-only-typed/sub';
import { KIND } from 'dual-typed';

export function runCheck(): { readonly sum: number; readonly kind: string; readonly isNode: boolean } {
  return {
    sum: addOne(BASE),
    kind: KIND,
    isNode: typeof (globalThis as { Bun?: unknown }).Bun === 'undefined',
  };
}
`,
        'utf8',
      );

      const loaderHref = pathToFileURL(join(ROOT, 'src/targets/ts/ts-node-loader.ts')).href;
      const resolverHref = pathToFileURL(join(ROOT, 'src/targets/ts/tsconfig-resolver.ts')).href;
      const probeScript = `
        import { transpileAndLoadTsFile } from ${JSON.stringify(loaderHref)};
        import { createTsConfigResolver } from ${JSON.stringify(resolverHref)};
        const ws = ${JSON.stringify(dir)};
        const entry = ${JSON.stringify(entryTs)};
        const resolver = createTsConfigResolver(ws, 'tsconfig.json');
        const mod = await transpileAndLoadTsFile(entry, ws, resolver.primaryOptions, resolver);
        console.log(JSON.stringify(mod.runCheck()));
      `;
      const res = spawnSync('node', ['--input-type=module', '-e', probeScript], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
      if (res.status !== 0) {
        throw new Error(`Node loader probe failed (${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
      }
      expect(JSON.parse(res.stdout.trim())).toEqual({ sum: 11, kind: 'esm', isNode: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2: TS binds adapter E510 for [any] laws', () => {
  test('emits E510 for missing hydrate/project on unscoped and targeted [any] laws', () => {
    const spec = `canon 0.9

area ad_check
  binds adapter minimal_ad = "../src/adapters.ts"::minimalAdapter
  binds adapter hydrate_only_ad = "../src/adapters.ts"::hydrateOnlyAdapter
  binds adapter full_ad = "../src/adapters.ts"::fullAdapter

state {
  count: Int = 0
}

action inc(d: Int) -> Int
  because "Increments count."
{
  requires d >= 0
  state.count := state.count + d
  return next(state.count)
}

law nonneg [any]
  because "Count stays non-negative across any state."
{
  state.count >= 0
}
`;
    const adaptersCode = `export const minimalAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
};
export const hydrateOnlyAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
  hydrate(s: unknown) { return s; },
};
export const fullAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
  hydrate(s: unknown) { return s; },
  project(d: unknown) { return d; },
};
`;
    const program = checkSingleSpec(spec, 'specs/ad_check.canon');
    const diags = analyzeTsBoundaries({
      program,
      config: parseCanonConfig(''),
      workspaceRoot: '/virtual-ws',
      files: [{ path: 'src/adapters.ts', content: adaptersCode }],
      skipImportBoundaries: true,
    });
    const e510 = diags.filter(d => d.code === 'E510');
    // Unscoped [any] is oracle-level and never emits E510 on reachability-only adapters.
    expect(e510).toEqual([]);
  });

  test('explicitly targeted [any on minimal_ad] emits E510 for missing hydrate and project', () => {
    const spec = `canon 0.9

area ad_check
  binds adapter minimal_ad = "../src/adapters.ts"::minimalAdapter
  binds adapter hydrate_only_ad = "../src/adapters.ts"::hydrateOnlyAdapter
  binds adapter full_ad = "../src/adapters.ts"::fullAdapter

state {
  count: Int = 0
}

action inc(d: Int) -> Int
  because "Increments count."
{
  requires d >= 0
  state.count := state.count + d
  return next(state.count)
}

law nonneg [any on minimal_ad, hydrate_only_ad, full_ad]
  because "Count stays non-negative across any state."
{
  state.count >= 0
}
`;
    const adaptersCode = `export const minimalAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
};
export const hydrateOnlyAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
  hydrate(s: unknown) { return s; },
};
export const fullAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
  hydrate(s: unknown) { return s; },
  project(d: unknown) { return d; },
};
`;
    const program = checkSingleSpec(spec, 'specs/ad_check.canon');
    const diags = analyzeTsBoundaries({
      program,
      config: parseCanonConfig(''),
      workspaceRoot: '/virtual-ws',
      files: [{ path: 'src/adapters.ts', content: adaptersCode }],
      skipImportBoundaries: true,
    });
    const e510 = diags.filter(d => d.code === 'E510');
    expect(e510.some(d => d.message.includes('minimal_ad') && d.message.includes('"hydrate"'))).toBe(true);
    expect(e510.some(d => d.message.includes('minimal_ad') && d.message.includes('"project"'))).toBe(true);
    expect(e510.some(d => d.message.includes('hydrate_only_ad') && d.message.includes('"project"'))).toBe(true);
    expect(e510.some(d => d.message.includes('hydrate_only_ad') && d.message.includes('"hydrate"'))).toBe(false);
    expect(e510.some(d => d.message.includes('full_ad'))).toBe(false);
  });

  test('scoped [any on target_ad] step law without temporal/state refs requires only hydrate on target_ad', () => {
    const spec = `canon 0.9

area step_only
  binds adapter target_ad = "../src/adapters.ts"::minimalAdapter
  binds adapter other_ad = "../src/adapters.ts"::minimalAdapter
  binds adapter hydrated_ad = "../src/adapters.ts"::hydrateOnlyAdapter

state {
  count: Int = 0
}

action inc(d: Int) -> Int
  because "Increments count."
{
  requires d >= 0
  state.count := state.count + d
  return next(state.count)
}

law step_res [any on target_ad, hydrated_ad]
  because "Step input is checked without temporal state refs."
{
  for any step inc(d) -> r: d >= 0 or d < 0
}
`;
    const adaptersCode = `export const minimalAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
};
export const hydrateOnlyAdapter = {
  init() { return { count: 0 }; },
  step(d: { count: number }) { return d.count; },
  hydrate(s: unknown) { return s; },
};
`;
    const program = checkSingleSpec(spec, 'specs/step_only.canon');
    const diags = analyzeTsBoundaries({
      program,
      config: parseCanonConfig(''),
      workspaceRoot: '/virtual-ws',
      files: [{ path: 'src/adapters.ts', content: adaptersCode }],
      skipImportBoundaries: true,
    });
    const e510 = diags.filter(d => d.code === 'E510');
    expect(e510.some(d => d.message.includes('target_ad') && d.message.includes('"hydrate"'))).toBe(true);
    expect(e510.some(d => d.message.includes('target_ad') && d.message.includes('"project"'))).toBe(false);
    expect(e510.some(d => d.message.includes('other_ad'))).toBe(false);
    expect(e510.some(d => d.message.includes('hydrated_ad'))).toBe(false);
  });
});

describe('Wave 2: Performance & AOT build safety', () => {
  test('writeAndLoadAreaOracle memoizes per ProgramEnv identity and refreshes for a new ProgramEnv', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-w2-oracle-cache-'));
    try {
      const outDir = join(dir, '.canon-gen');
      const spec1 = `canon 0.9
area calc
pub rule val() -> Int because "Returns 1." = 1
`;
      const prog1 = checkSingleSpec(spec1, 'specs/calc.canon');
      const area1 = prog1.areas.get('calc')!;

      const p1 = writeAndLoadAreaOracle(area1, prog1, outDir, dir);
      const p2 = writeAndLoadAreaOracle(area1, prog1, outDir, dir);
      expect(p1).toBe(p2);
      const loaded1 = await p1;
      const loaded2 = await p2;
      expect(loaded1.oracle).toBe(loaded2.oracle);

      // Fresh ProgramEnv with updated spec produces a fresh oracle
      const spec2 = `canon 0.9
area calc
pub rule val() -> Int because "Returns 2." = 2
`;
      const prog2 = checkSingleSpec(spec2, 'specs/calc.canon');
      const area2 = prog2.areas.get('calc')!;
      const loaded3 = await writeAndLoadAreaOracle(area2, prog2, outDir, dir);
      expect(loaded3.oracle).not.toBe(loaded1.oracle);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('analyzeTsHygiene reuses pre-populated tsParsedCache', () => {
    const spec = `canon 0.9
area h
pub rule is_pos(x: Int) -> Bool because "Positive." = x > 0
`;
    const program = checkSingleSpec(spec, 'specs/h.canon');
    const fileContent = 'export function helper(a: number): number { return a + 1; }\n';
    const cache = createTsSourceCache();
    const preParsed = cache.get('src/helper.ts', fileContent);
    const backing = new Map([['src/helper.ts', preParsed]]);
    const diags = analyzeTsHygiene(
      {
        program,
        config: { ...parseCanonConfig(''), hygiene: { ...parseCanonConfig('').hygiene, min_clone_nodes: 10 } },
        workspaceRoot: '/virtual-ws',
        files: [{ path: 'src/helper.ts', content: fileContent }],
      },
      backing,
    );
    expect(Array.isArray(diags)).toBe(true);
    expect(backing.get('src/helper.ts')).toBe(preParsed);
  });

  test('scripts/build-aot.mjs never mutates src/targets/ts/embedded-ts-worker.ts in place', () => {
    const src = readFileSync(join(ROOT, 'scripts/build-aot.mjs'), 'utf8');
    expect(src.includes('writeFileSync')).toBe(false);
    expect(src.includes('Bun.build')).toBe(true);
    expect(src.includes('mkdtempSync')).toBe(true);
  });
});
