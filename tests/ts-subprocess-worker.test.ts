import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCanon(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

describe('0.8.6 Subprocess TypeScript test worker ([targets.typescript].test_runner)', () => {
  test('test_runner = "bun" runs adapter in Bun and test_runner = "node" runs adapter in Node', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-worker-rt-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/rt.js'),
        `export const bunOnlyAdapter = { name: 'rt_check', async init() { throw new Error('Should prefer rt.ts over rt.js'); }, async step() { return { action: 'tick', result: 0 }; } };
export const nodeOnlyAdapter = bunOnlyAdapter;
`,
        'utf8',
      );
      mkdirSync(join(dir, 'src/impl'), { recursive: true });
      writeFileSync(
        join(dir, 'src/impl/index.ts'),
        `export const dirIndexAdapter = {
  name: 'rt_check',
  async init() {
    if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      throw new Error('Expected Node runtime for directory index binding');
    }
    return { n: 0 };
  },
  async step(d: { n: number }) {
    d.n += 1;
    return { action: 'tick', result: d.n };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/rt.ts'),
        `export const bunOnlyAdapter = {
  name: 'rt_check',
  async init() {
    if (typeof (globalThis as { Bun?: unknown }).Bun === 'undefined') {
      throw new Error('Expected Bun runtime inside bun worker');
    }
    return { n: 0 };
  },
  async step(d: { n: number }) {
    d.n += 1;
    return { action: 'tick', result: d.n };
  },
};

export const nodeOnlyAdapter = {
  name: 'rt_check',
  async init() {
    if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      throw new Error('Expected Node runtime (not Bun) inside node worker');
    }
    return { n: 0 };
  },
  async step(d: { n: number }) {
    d.n += 1;
    return { action: 'tick', result: d.n };
  },
};
`,
        'utf8',
      );

      const makeSpec = (exportName: string, modPath = '../src/rt.ts') => `canon 0.8

area rt
  binds adapter rt_check = ${JSON.stringify(modPath)}::${exportName}

state {
  n: Int = 0
}

action tick() -> Int
  because "Increments n."
{
  state.n := state.n + 1
  return next(state.n)
}
`;

      // 1. test_runner = "bun" runs inside Bun (and resolves ESM .js specifier backed by .ts!)
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[targets.typescript]\ntest_runner = "bun"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n`,
        'utf8',
      );
      writeFileSync(join(dir, 'specs/rt.canon'), makeSpec('bunOnlyAdapter', '../src/rt.js'), 'utf8');
      const bunRes = runCanon(dir, ['test', '--json']);
      if (bunRes.status !== 0) {
        throw new Error(`bun worker failed (${bunRes.status}):\nstdout: ${bunRes.stdout}\nstderr: ${bunRes.stderr}`);
      }
      expect(bunRes.status).toBe(0);

      // 2. test_runner = "node" runs inside Node (not Bun!) and resolves .js -> .ts
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[targets.typescript]\ntest_runner = "node"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n`,
        'utf8',
      );
      writeFileSync(join(dir, 'specs/rt.canon'), makeSpec('nodeOnlyAdapter', '../src/rt.js'), 'utf8');
      const nodeRes = runCanon(dir, ['test', '--json']);
      if (nodeRes.status !== 0) {
        throw new Error(`node worker failed (${nodeRes.status}):\nstdout: ${nodeRes.stdout}\nstderr: ${nodeRes.stderr}`);
      }
      expect(nodeRes.status).toBe(0);

      // 2b. Directory index binding (../src/impl -> src/impl/index.ts) under Node worker
      writeFileSync(join(dir, 'specs/rt.canon'), makeSpec('dirIndexAdapter', '../src/impl'), 'utf8');
      const dirIdxRes = runCanon(dir, ['test', '--json']);
      if (dirIdxRes.status !== 0) {
        throw new Error(`dirIndex node worker failed (${dirIdxRes.status}):\nstdout: ${dirIdxRes.stdout}\nstderr: ${dirIdxRes.stderr}`);
      }
      expect(dirIdxRes.status).toBe(0);

      // 3. test_runner = "vitest" fails closed with clear message
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[targets.typescript]\ntest_runner = "vitest"\n`,
        'utf8',
      );
      const vitestRes = runCanon(dir, ['test', '--json']);
      expect(vitestRes.status).toBe(3);
      expect(vitestRes.stderr).toContain('vitest');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ts-worker exits promptly after writing result.json even when an adapter leaves open handles (bun and node)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-ts-worker-hang-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(
        join(dir, 'tsconfig.json'),
        '{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/open-handle.ts'),
        `export const openHandleAdapter = {
  name: 'open_handle',
  async init() {
    setInterval(() => {}, 60_000);
    return { count: 0 };
  },
  async step(d: { count: number }) {
    d.count += 1;
    return { action: 'tick', result: d.count };
  },
  async project(d: { count: number }) {
    return { entities: {}, state: { count: d.count } };
  },
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/hang.canon'),
        `canon 0.8

area hang
  binds adapter open_handle = "../src/open-handle.ts"::openHandleAdapter

state {
  count: Int = 0
}

action tick() -> Int
  because "Increments count."
{
  state.count := state.count + 1
  return next(state.count)
}
`,
        'utf8',
      );

      for (const runner of ['bun', 'node'] as const) {
        writeFileSync(
          join(dir, 'canon.toml'),
          `[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[targets.typescript]\ntest_runner = "${runner}"\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n`,
          'utf8',
        );
        const res = spawnSync(process.execPath, [BIN, 'test', '--json'], {
          cwd: dir,
          encoding: 'utf8',
          timeout: 20_000,
        });
        expect(res.signal).toBeNull();
        expect(res.status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
