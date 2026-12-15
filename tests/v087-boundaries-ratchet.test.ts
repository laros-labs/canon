import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  applyHygieneRatchet,
  cloneRatchetKey,
  evaluatePreToolHook,
  makeDiagnostic,
} from '../src/core/index.ts';
import { DEFAULT_CANON_CONFIG, parseCanonConfig } from '../src/core/config.ts';
import { parseTaskContract } from '../src/core/task/parser.ts';

const ROOT = join(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCanon(cwd: string, args: readonly string[]) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

describe('0.8.7 Boundaries (no_cycles E516, barrel E517), Hygiene Ratchet, & Deep Clones', () => {
  test('TS no_cycles (E516 ignoring type-only) and barrel (E517 skipping tests)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-bound-ts-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src/coremod'), { recursive: true });
      mkdirSync(join(dir, 'tests'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[boundaries]
no_cycles = true
barrel = "index.ts"
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/coremod.canon'),
        `canon 0.8
area coremod
  owns code "src/coremod/"
`,
        'utf8',
      );
      // Cycle via runtime import between a.ts and b.ts -> E516
      // Deep import from src/caller.ts -> E517
      // Deep import from tests/coremod.test.ts -> skipped!
      writeFileSync(join(dir, 'src/coremod/index.ts'), 'export { aFn } from "./a.ts";\n', 'utf8');
      writeFileSync(join(dir, 'src/coremod/a.ts'), 'import { bFn } from "./b.ts"; export function aFn() { return bFn(); }\n', 'utf8');
      writeFileSync(join(dir, 'src/coremod/b.ts'), 'import { aFn } from "./a.ts"; export const bFn = () => 1; void aFn;\n', 'utf8');
      writeFileSync(join(dir, 'src/caller.ts'), 'import { aFn } from "./coremod/a.ts"; export const v = aFn();\n', 'utf8');
      writeFileSync(join(dir, 'tests/coremod.test.ts'), 'import { aFn } from "../src/coremod/a.ts"; void aFn;\n', 'utf8');

      const res1 = runCanon(dir, ['check', '--json']);
      expect(res1.status).toBe(1);
      const diags1 = JSON.parse(res1.stdout) as { code: string; file: string }[];
      expect(diags1.some((d) => d.code === 'E516')).toBe(true);
      expect(diags1.some((d) => d.code === 'E517' && d.file.endsWith('src/caller.ts'))).toBe(true);
      expect(diags1.some((d) => d.code === 'E517' && d.file.includes('tests/'))).toBe(false);

      // Change cycle edge to `import type` and import via barrel -> both E516 and E517 disappear!
      writeFileSync(join(dir, 'src/coremod/b.ts'), 'import type { aFn } from "./a.ts"; export type F = typeof aFn; export const bFn = () => 1;\n', 'utf8');
      writeFileSync(join(dir, 'src/caller.ts'), 'import { aFn } from "./coremod/index.ts"; export const v = aFn();\n', 'utf8');

      const res2 = runCanon(dir, ['check', '--json']);
      expect(res2.status).toBe(0);
      const diags2 = JSON.parse(res2.stdout) as { code: string }[];
      expect(diags2.some((d) => d.code === 'E516' || d.code === 'E517')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Python no_cycles (E516) and barrel __init__.py (E517)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-bound-py-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'pkg/mod'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "python"

[boundaries]
no_cycles = true
barrel = "__init__.py"
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/mod.canon'),
        `canon 0.8
area mod
  owns code "pkg/mod/"
`,
        'utf8',
      );
      writeFileSync(join(dir, 'pkg/mod/__init__.py'), 'from .a import x\n', 'utf8');
      writeFileSync(join(dir, 'pkg/mod/a.py'), 'from .b import y\nx = y + 1\n', 'utf8');
      writeFileSync(join(dir, 'pkg/mod/b.py'), 'from .a import x\ny = 2\n', 'utf8');
      writeFileSync(join(dir, 'pkg/caller.py'), 'from pkg.mod.a import x\n', 'utf8');

      const res = runCanon(dir, ['check', '--json']);
      expect(res.status).toBe(1);
      const diags = JSON.parse(res.stdout) as { code: string; file: string }[];
      expect(diags.some((d) => d.code === 'E516')).toBe(true);
      expect(diags.some((d) => d.code === 'E517' && d.file.endsWith('pkg/caller.py'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('max_spec_lines, max_adapter_lines, deep .canon + adapter clones, --ratchet, and hook lock', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-ratchet-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'adapters'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[hygiene]
max_spec_lines = 10
max_adapter_lines = 8
min_clone_nodes = 12
min_canon_clone_nodes = 10
`,
        'utf8',
      );
      // Tall spec > 10 lines + duplicate .canon grids -> W514 + W515 in specs
      writeFileSync(
        join(dir, 'specs/billing.canon'),
        `canon 0.8
area billing
  binds adapter ad = "../adapters/ad.ts"::myAdapter
enum Kind = alpha | beta | gamma | delta
rule calc_a(x: Int, y: Int) -> Int by priority because "First." {
  when x > 0 and y > 0 => (x + y) * 2
  when x > 0 => x + 1
  otherwise => y + 1
}
rule calc_b(a: Int, b: Int) -> Int by priority because "Second." {
  when a > 0 and b > 0 => (a + b) * 2
  when a > 0 => a + 1
  otherwise => b + 1
}
`,
        'utf8',
      );
      // Adapter > 8 lines and sharing clone with src/util.ts
      writeFileSync(
        join(dir, 'adapters/ad.ts'),
        `export function computeOne(n: number): number {
  const scaled = n * 2;
  if (scaled > 10) return scaled - 1;
  return scaled + 1;
}
export const myAdapter = {
  init() {},
  step() { return { action: 'noop', result: undefined }; },
  computeOne,
  tag: 'v1',
  ready: true,
};
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/util.ts'),
        `export function computeTwo(m: number): number {
  const mult = m * 2;
  if (mult > 10) return mult - 1;
  return mult + 1;
}
`,
        'utf8',
      );

      // Step 1: check without ratchet succeeds with warnings (W514 on spec + adapter, W515 on spec + adapter/src)
      const plain = runCanon(dir, ['check', '--json']);
      if (plain.status !== 0) {
        throw new Error(`plain check failed (${plain.status}): stdout=${plain.stdout} stderr=${plain.stderr}`);
      }
      expect(plain.status).toBe(0);
      const plainDiags = JSON.parse(plain.stdout) as { code: string; file: string; message: string }[];
      expect(plainDiags.some((d) => d.code === 'W514' && d.file.endsWith('specs/billing.canon'))).toBe(true);
      expect(plainDiags.some((d) => d.code === 'W514' && d.file.endsWith('adapters/ad.ts'))).toBe(true);
      expect(plainDiags.some((d) => d.code === 'W515' && d.file.endsWith('specs/billing.canon'))).toBe(true);
      expect(plainDiags.some((d) => d.code === 'W515' && (d.file.includes('ad.ts') || d.file.includes('util.ts')))).toBe(true);

      // Step 2: create ratchet baseline via --ratchet-update
      const upd = runCanon(dir, ['check', '--ratchet-update', '--ratchet-file', '.canon/hygiene-ratchet.json']);
      expect(upd.status).toBe(0);
      const ratchetPath = join(dir, '.canon/hygiene-ratchet.json');
      expect(existsSync(ratchetPath)).toBe(true);
      const ratchetJson = JSON.parse(readFileSync(ratchetPath, 'utf8')) as {
        version: number;
        line_budgets: Record<string, number>;
        clones: string[];
      };
      expect(ratchetJson.version).toBe(1);
      expect(Object.keys(ratchetJson.line_budgets).length).toBeGreaterThanOrEqual(2);
      expect(ratchetJson.clones.length).toBeGreaterThanOrEqual(2);

      // Step 3: --ratchet passes at baseline
      const checkPass = runCanon(dir, ['check', '--ratchet', '--ratchet-file', '.canon/hygiene-ratchet.json']);
      expect(checkPass.status).toBe(0);

      // Step 4: add a new long source file -> max_code_lines / W514 triggers fail exit 1 under --ratchet!
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[hygiene]
max_spec_lines = 10
max_adapter_lines = 8
max_code_lines = 3
min_clone_nodes = 12
min_canon_clone_nodes = 10
`,
        'utf8',
      );
      const checkFail = runCanon(dir, ['check', '--ratchet', '--ratchet-file', '.canon/hygiene-ratchet.json']);
      expect(checkFail.status).toBe(1);

      // Step 5: near_clone_pct = 80 enables fuzzy near-clone W515 in canon check
      writeFileSync(
        join(dir, 'src/near_a.ts'),
        `export function computeNearA(a: number, b: number, c: number): number {
  const s1 = a + b;
  const s2 = s1 * c;
  if (s2 > 50) return s2 - 10;
  if (s1 < 0) return 0;
  return s2 + s1;
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/near_b.ts'),
        `export function computeNearB(x: number, y: number, z: number): number {
  const t1 = x + y;
  const t2 = t1 * z;
  if (t2 > 50) return t2 - 10;
  if (t1 < 0) return 0;
  if (z === 0) return 1;
  return t2 + t1;
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
target = "typescript"

[hygiene]
min_clone_nodes = 12
near_clone_pct = 80
`,
        'utf8',
      );
      const nearRes = runCanon(dir, ['check', '--json']);
      expect(nearRes.status).toBe(0);
      const nearDiags = JSON.parse(nearRes.stdout) as { code: string; message: string }[];
      expect(nearDiags.some((d) => d.code === 'W515' && d.message.includes('Near-duplicate AST skeleton'))).toBe(true);

      // Step 6: pre-tool hook refuses agent edits to ratchet baseline files
      const hookDeny = evaluatePreToolHook(
        JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: '.canon/hygiene-ratchet.json', content: '{}' },
        }),
        { taskUnlocked: false },
      );
      expect(hookDeny.allow).toBe(false);
      expect(hookDeny.code).toBe('SPEC_LOCKED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('review regressions: custom ratchet hook locks, --ratchet-update guards, clone ratchet keys, TYPE_CHECKING, dotted adapter paths, and >32 near-clones', () => {
    // 1. Hook blocks --ratchet-update invocations and protects custom ratchet_file paths & find -delete
    for (const cmd of [
      'canon check --ratchet-update',
      'bun src/cli/bin.ts check --ratchet-update',
    ]) {
      const res = evaluatePreToolHook(
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd } }),
        { taskUnlocked: false },
      );
      expect(res.allow).toBe(false);
      expect(res.code).toBe('SPEC_LOCKED');
    }

    const customHookOpts = {
      workspaceRoot: '/repo',
      ratchetFile: 'ci/baseline.json',
      canonicalizePath: (p: string, baseDir?: string) => (p.startsWith('/') ? p : resolve(baseDir ?? '/repo', p)),
      taskUnlocked: false,
    };
    const absDeny = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/repo/ci/baseline.json', content: '{}' } }),
      customHookOpts,
    );
    expect(absDeny.allow).toBe(false);
    expect(absDeny.code).toBe('SPEC_LOCKED');

    const findDeny = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'find ci -delete' } }),
      customHookOpts,
    );
    expect(findDeny.allow).toBe(false);
    expect(findDeny.code).toBe('SPEC_LOCKED');

    const dummySpec = { path: 'specs/a.canon', content: 'canon 0.8\narea a\n' };
    const parsedTask = parseTaskContract(
      'canon task 0.8\ntask feature "t" {\n  base: "HEAD"\n  scope {\n    allow_code: ["src/"]\n  }\n}\n',
      '.canon/task.canon',
    );
    expect(parsedTask.ast).not.toBeNull();
    const bashUnlockAllow = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo "{}" > ci/baseline.json' } }),
      {
        ...customHookOpts,
        taskUnlocked: true,
        taskContext: {
          taskFile: '.canon/task.canon',
          contract: parsedTask.ast,
          config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, ratchet_file: 'ci/baseline.json' } },
          baseSpecFiles: [dummySpec],
          headSpecFiles: [dummySpec],
        },
      },
    );
    expect(bashUnlockAllow.allow).toBe(true);

    // 2. cloneRatchetKey preserves occurrence count & duplicate <anonymous> clones
    const dummySpan = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
    const k4 = cloneRatchetKey(
      makeDiagnostic('W515', 'src/a.ts', dummySpan, 'Duplicate AST skeleton (20 nodes, 4 occurrences): "f" in "src/a.ts:1" also in "src/a.ts:10".'),
    );
    const k5 = cloneRatchetKey(
      makeDiagnostic('W515', 'src/a.ts', dummySpan, 'Duplicate AST skeleton (20 nodes, 5 occurrences): "f" in "src/a.ts:1" also in "src/a.ts:10".'),
    );
    expect(k4.startsWith('n=4|')).toBe(true);
    expect(k5.startsWith('n=5|')).toBe(true);
    expect(k4).not.toBe(k5);

    const kAnon2 = cloneRatchetKey(
      makeDiagnostic('W515', 'src/a.ts', dummySpan, 'Duplicate AST skeleton (20 nodes): "<anonymous>" in "src/a.ts:1" matches "<anonymous>" in "src/a.ts:20".'),
    );
    expect(kAnon2).toBe('src/a.ts::<anonymous>|src/a.ts::<anonymous>');

    // 3. --ratchet-update refuses explicit files, --target filters, or errors; Python TYPE_CHECKING skipped; dotted adapter paths checked; >32 near-clones reported
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-reg-b-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'pkg'), { recursive: true });
      mkdirSync(join(dir, 'adapters'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });

      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
targets = ["typescript", "python"]

[boundaries]
no_cycles = true

[hygiene]
max_adapter_lines = 4
min_clone_nodes = 12
near_clone_pct = 80
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/poly.canon'),
        `canon 0.8
area poly
  binds adapter py_ad for python = "adapters.limits"::Adapter
  binds adapter ts_ad for typescript = "../adapters/payments.memory"::memAdapter
`,
        'utf8',
      );
      // Both adapters exceed 4 lines!
      writeFileSync(join(dir, 'adapters/__init__.py'), '', 'utf8');
      writeFileSync(
        join(dir, 'adapters/limits.py'),
        'class Adapter:\n    a = 1\n    b = 2\n    c = 3\n    def init(self, atoms, handles): return {}\n    def step(self, d, call, handles): return None\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'adapters/payments.memory.ts'),
        'export const memAdapter = {\n  name: "mem",\n  init() { return {}; },\n  step() { return { action: "noop", result: undefined }; },\n  extra: 1,\n};\n',
        'utf8',
      );
      // Python TYPE_CHECKING guard should NOT create an E516 cycle
      writeFileSync(
        join(dir, 'pkg/__init__.py'),
        '',
        'utf8',
      );
      writeFileSync(
        join(dir, 'pkg/a.py'),
        'from typing import TYPE_CHECKING\nimport typing\nfrom pkg.b import b_fn\nif TYPE_CHECKING:\n    from pkg.c import c_fn\nif typing.TYPE_CHECKING:\n    from pkg.c import c_fn2\n',
        'utf8',
      );
      writeFileSync(join(dir, 'pkg/b.py'), 'def b_fn():\n    return 1\n', 'utf8');
      writeFileSync(join(dir, 'pkg/c.py'), 'from pkg.a import b_fn\n', 'utf8');

      // Generate 35 near-similar functions -> posting list sliced at 64, still detects W515!
      const manyFns: string[] = [];
      for (let i = 0; i < 35; i++) {
        manyFns.push(
          `export function sim_${i}(x: number): number {\n  const a = x + 1;\n  const b = a * 2;\n  if (b > 10) return b - 1;\n  ${i % 2 === 0 ? 'if (a < 0) return 0;\n  ' : ''}return b + a;\n}`,
        );
      }
      writeFileSync(join(dir, 'src/many.ts'), manyFns.join('\n'), 'utf8');

      // Refuse --ratchet-update on explicit file or --target
      expect(runCanon(dir, ['check', '--ratchet-update', 'specs/poly.canon']).status).toBe(2);
      expect(runCanon(dir, ['check', '--ratchet-update', '--target', 'typescript']).status).toBe(2);

      // Missing export causes E501 -> --ratchet-update refuses (exit 2)
      writeFileSync(join(dir, 'specs/broken.canon'), 'canon 0.8\narea broken\n  binds fn nope() -> Int for typescript = "../src/missing.ts"::nope\n', 'utf8');
      expect(runCanon(dir, ['check', '--ratchet-update']).status).toBe(2);
      rmSync(join(dir, 'specs/broken.canon'));

      const checkRes = runCanon(dir, ['check', '--json']);
      expect(checkRes.status).toBe(0);
      const diags = JSON.parse(checkRes.stdout) as { code: string; file: string; message: string }[];
      expect(diags.some((d) => d.code === 'E516')).toBe(false);
      expect(diags.some((d) => d.code === 'W514' && d.file.endsWith('adapters/limits.py'))).toBe(true);
      expect(diags.some((d) => d.code === 'W514' && d.file.endsWith('adapters/payments.memory.ts'))).toBe(true);
      expect(diags.some((d) => d.code === 'W515' && d.file.endsWith('src/many.ts'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('final audit regressions: unlocked --ratchet-update, ./ratchet_file lock, and shrinking 3-copy clone group under --ratchet', () => {
    // 1. Unlocked --ratchet-update succeeds with specUnlocked (no active task) and taskUnlocked (active task)
    const specUnlockAllow = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'canon check --ratchet-update' } }),
      { specUnlocked: true },
    );
    expect(specUnlockAllow.allow).toBe(true);

    const parsedTask = parseTaskContract(
      'canon task 0.8\ntask feature "t" {\n  base: "HEAD"\n  scope {\n    allow_code: ["meta/"]\n  }\n}\n',
      '.canon/task.canon',
    );
    const dummySpec = { path: 'specs/a.canon', content: 'canon 0.8\narea a\n' };
    const dotRatchetOpts = {
      workspaceRoot: '/repo',
      ratchetFile: './meta/budget.json',
      canonicalizePath: (p: string, baseDir?: string) => (p.startsWith('/') ? p : resolve(baseDir ?? '/repo', p)),
      taskContext: {
        taskFile: '.canon/task.canon',
        contract: parsedTask.ast,
        config: { ...DEFAULT_CANON_CONFIG, hygiene: { ...DEFAULT_CANON_CONFIG.hygiene, ratchet_file: './meta/budget.json' } },
        baseSpecFiles: [dummySpec],
        headSpecFiles: [dummySpec],
      },
    };
    const dotLockDeny = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'meta/budget.json', content: '{}' } }),
      { ...dotRatchetOpts, taskUnlocked: false },
    );
    expect(dotLockDeny.allow).toBe(false);
    expect(dotLockDeny.code).toBe('TASK_LOCKED');

    const taskUnlockRatchetAllow = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'bun run canon check --ratchet-update --ratchet-file ./meta/budget.json' } }),
      { ...dotRatchetOpts, taskUnlocked: true, specUnlocked: true },
    );
    expect(taskUnlockRatchetAllow.allow).toBe(true);

    // 2. Shrinking a grandfathered 3-copy clone group down to 2 copies improves instead of failing ratchet
    const span = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
    const shrunkDiag = makeDiagnostic(
      'W515',
      'src/a.ts',
      span,
      'Duplicate AST skeleton (20 nodes): "f1" in "src/a.ts:1" matches "f2" in "src/b.ts:1".',
    );
    const res = applyHygieneRatchet([shrunkDiag], {
      version: 1,
      line_budgets: {},
      clones: ['n=3|src/a.ts::f1|src/b.ts::f2|src/c.ts::f3'],
    });
    expect(res.regressions).toBe(0);
    expect(res.improvements).toBe(1);
    expect(res.diagnostics[0]?.severity).toBe('warning');
  });

  test('Bug 7 regression: 5-copy exact clone groups (TS, Python, .canon rules) shrinking to 4 via --ratchet stay green', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-v087-bug7-shrink-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'pkg'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]
specs_dir = "specs"
targets = ["typescript", "python"]

[hygiene]
min_clone_nodes = 8
min_canon_clone_nodes = 8
`,
        'utf8',
      );
      const ruleDecl = (name: string): string =>
        `rule ${name}(x: Int, y: Int) -> Int by priority because "Calc." {
  when x > 0 and y > 0 => (x + y) * 2
  when x > 0 => x + 1
  otherwise => y + 1
}`;
      writeFileSync(
        join(dir, 'specs/clones.canon'),
        `canon 0.8
area clones
${['a', 'b', 'c', 'd', 'e'].map((n) => ruleDecl(`calc_${n}`)).join('\n')}
`,
        'utf8',
      );
      const tsFn = `export function sharedSum(x: number, y: number): number {
  const sum = x + y;
  const scaled = sum * 2;
  if (sum > 10) return scaled - 1;
  if (x > 0) return x + 1;
  return y + 1;
}
`;
      const pyFn = `def shared_sum(x, y):
    total = x + y
    scaled = total * 2
    if total > 10:
        return scaled - 1
    if x > 0:
        return x + 1
    return y + 1
`;
      for (let i = 1; i <= 5; i++) {
        writeFileSync(join(dir, `src/clone_${i}.ts`), tsFn, 'utf8');
        writeFileSync(join(dir, `pkg/clone_${i}.py`), pyFn, 'utf8');
      }

      // Baseline: all three W515 groups have 5 copies and full member lists in the ratchet keys.
      const upd = runCanon(dir, ['check', '--ratchet-update', '--ratchet-file', '.canon/hygiene-ratchet.json']);
      expect(upd.status).toBe(0);
      const baseline = JSON.parse(readFileSync(join(dir, '.canon/hygiene-ratchet.json'), 'utf8')) as { clones: string[] };
      const fiveCopyKeys = baseline.clones.filter((c) => c.startsWith('n=5|'));
      expect(fiveCopyKeys.length).toBe(3);
      expect(fiveCopyKeys.every((c) => c.split('|').length === 6)).toBe(true);

      // Delete the first copy of each group -> 4 copies per surface; --ratchet must not falsely regress.
      rmSync(join(dir, 'src/clone_1.ts'));
      rmSync(join(dir, 'pkg/clone_1.py'));
      writeFileSync(
        join(dir, 'specs/clones.canon'),
        `canon 0.8
area clones
${['b', 'c', 'd', 'e'].map((n) => ruleDecl(`calc_${n}`)).join('\n')}
`,
        'utf8',
      );
      const shrunk = runCanon(dir, ['check', '--ratchet', '--json', '--ratchet-file', '.canon/hygiene-ratchet.json']);
      expect(shrunk.status).toBe(0);
      const shrunkDiags = JSON.parse(shrunk.stdout) as { code: string; severity: string; file: string }[];
      const w515 = shrunkDiags.filter((d) => d.code === 'W515');
      expect(w515.length).toBe(3);
      expect(w515.every((d) => d.severity === 'warning')).toBe(true);
      expect(w515.some((d) => d.file.endsWith('.ts'))).toBe(true);
      expect(w515.some((d) => d.file.endsWith('.py'))).toBe(true);
      expect(w515.some((d) => d.file.endsWith('.canon'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[hook] spec_lock_mode = "ask" prompts in-chat for spec/task locks while always hard-denying --no-verify & invalid payloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'canon-hook-ask-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(
        join(dir, 'canon.toml'),
        '[project]\nspecs_dir = "specs"\n\n[hook]\nspec_lock_mode = "ask"\n',
        'utf8',
      );
      writeFileSync(join(dir, 'specs/a.canon'), 'canon 0.8\narea a\n', 'utf8');

      // 1. Antigravity payload editing protected spec/manifest -> force_ask (exit 0)
      const agyAsk = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'antigravity'],
        {
          cwd: dir,
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            cwd: dir,
            toolCall: { name: 'write_file', args: { Path: join(dir, 'specs/a.canon'), Content: 'x' } },
          }),
          encoding: 'utf8',
        },
      );
      expect(agyAsk.status).toBe(0);
      expect(JSON.parse(agyAsk.stdout).decision).toBe('force_ask');

      // 2. Claude Code payload editing canon.toml -> hookSpecificOutput.permissionDecision = "ask" (exit 0)
      const claudeAsk = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'claude'],
        {
          cwd: dir,
          input: JSON.stringify({
            tool_name: 'Edit',
            tool_input: { file_path: join(dir, 'canon.toml'), old_string: 'a', new_string: 'b' },
          }),
          encoding: 'utf8',
        },
      );
      expect(claudeAsk.status).toBe(0);
      expect(JSON.parse(claudeAsk.stdout).hookSpecificOutput?.permissionDecision).toBe('ask');

      // 3. git --no-verify & malformed JSON still hard-deny even when spec_lock_mode = "ask"
      const agyNoVerify = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'antigravity'],
        {
          cwd: dir,
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            cwd: dir,
            toolCall: { name: 'run_command', args: { CommandLine: 'git commit --no-verify -m x' } },
          }),
          encoding: 'utf8',
        },
      );
      expect(agyNoVerify.status).toBe(0);
      expect(JSON.parse(agyNoVerify.stdout).decision).toBe('deny');

      const claudeNoVerify = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'claude'],
        {
          cwd: dir,
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m x' } }),
          encoding: 'utf8',
        },
      );
      expect(claudeNoVerify.status).toBe(2);

      const agyBadJson = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'antigravity'],
        { cwd: dir, input: '{not json', encoding: 'utf8' },
      );
      expect(agyBadJson.status).toBe(0);
      expect(JSON.parse(agyBadJson.stdout).decision).toBe('deny');

      // 4. --spec-lock-mode deny overrides [hook] spec_lock_mode = "ask"
      const agyDenyOverride = spawnSync(
        process.execPath,
        [BIN, 'hook', 'pre-tool', '--format', 'antigravity', '--spec-lock-mode', 'deny'],
        {
          cwd: dir,
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            cwd: dir,
            toolCall: { name: 'write_file', args: { Path: join(dir, 'specs/a.canon'), Content: 'x' } },
          }),
          encoding: 'utf8',
        },
      );
      expect(agyDenyOverride.status).toBe(0);
      expect(JSON.parse(agyDenyOverride.stdout).decision).toBe('deny');

      // 5. Invalid hook.spec_lock_mode rejects cleanly at config parse
      expect(() => parseCanonConfig('[hook]\nspec_lock_mode = "yolo"\n')).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('v0.8.7 audit regressions: near-clone ratchet keys, .mjs/.cjs/.jsx adapter aliases, Windows path normalization, and fail-closed cmd-hook I/O', async () => {
    const {
      checkProgram,
      parse,
      DEFAULT_CANON_CONFIG,
      analyzeCanonSpecHygiene,
      collectBoundAdapterCandidatePaths,
      cloneRatchetKey,
    } = await import('../src/core/index.ts');
    const { analyzeTsHygiene } = await import('../src/targets/ts/index.ts');
    const { analyzePythonHygiene } = await import('../src/targets/python/analyzer.ts');

    const specSrc = `canon 0.8
area near_mod
  binds adapter mem_ts = "./adapters/mem.mjs"::memAdapter
  binds adapter mem_cts = "./adapters/sub.cjs"::subAdapter
  binds adapter mem_jsx = "./adapters/view.jsx"::viewAdapter

rule near_a(x: Int, y: Int) -> Int by priority because "Branch A." {
  when x > 0 and y > 0 => (x + y) * 2
  when x > 0 => x + 1
  when y > 0 => y + 1
  otherwise => x - y + 3
}

rule near_b(x: Int, y: Int) -> Int by priority because "Branch B." {
  when x > 0 and y > 0 => (x + y) * 2
  when x > 0 => x + 1
  when y > 0 => y + 1
  otherwise => x - y + 4
}
`;
    const ast = parse(specSrc, 'specs/near_mod.canon').ast!;
    const { program } = checkProgram([{ file: 'specs/near_mod.canon', ast }]);

    // .mjs / .cjs / .jsx adapter aliases
    const tsAdCands = collectBoundAdapterCandidatePaths(program, false);
    expect(tsAdCands.has('specs/adapters/mem.mts')).toBe(true);
    expect(tsAdCands.has('specs/adapters/sub.cts')).toBe(true);
    expect(tsAdCands.has('specs/adapters/view.tsx')).toBe(true);

    // Near-clone W515 carries attachCloneMembers across .canon, TS (even with backslash file.path), and Python
    const cfg = {
      ...DEFAULT_CANON_CONFIG,
      hygiene: {
        ...DEFAULT_CANON_CONFIG.hygiene,
        min_clone_nodes: 8,
        min_canon_clone_nodes: 8,
        near_clone_pct: 75,
        test_patterns: [],
      },
    };
    const specDiags = analyzeCanonSpecHygiene(program, cfg, new Map([['specs/near_mod.canon', specSrc]]));
    const canonNear = specDiags.filter((d) => d.code === 'W515');
    expect(canonNear.length).toBeGreaterThanOrEqual(1);
    expect(cloneRatchetKey(canonNear[0]!)).toBe('n=2|specs/near_mod.canon::near_mod::near_a|specs/near_mod.canon::near_mod::near_b');

    const tsNearA = `export function nearOne(x: number, y: number): number {\n  const s = x + y;\n  const k = s * 2;\n  if (s > 10) return k - 1;\n  if (x > 0) return x + 1;\n  return y + 1;\n}\n`;
    const tsNearB = `export function nearTwo(x: number, y: number): number {\n  const s = x + y;\n  const k = s * 2;\n  if (s > 10) return k - 1;\n  if (x > 0) return x + 1;\n  return y + 2;\n}\n`;
    const tsExactA = `export function dupOne(x: number): number { if (x > 1) return x * 2; return x + 3; }\n`;
    const tsExactB = `export function dupTwo(x: number): number { if (x > 1) return x * 2; return x + 3; }\n`;
    const tsNearDiags = analyzeTsHygiene({
      program,
      config: cfg,
      workspaceRoot: '.',
      files: [
        { path: 'src\\a.ts', content: tsNearA },
        { path: 'src\\b.ts', content: tsNearB },
      ],
    }).filter((d) => d.code === 'W515');
    expect(tsNearDiags.length).toBe(1);
    expect(cloneRatchetKey(tsNearDiags[0]!)).toBe('n=2|src/a.ts::nearOne|src/b.ts::nearTwo');

    // allowlist with POSIX slash matches backslash file.path after normalization
    const cfgAllow = {
      ...cfg,
      hygiene: { ...cfg.hygiene, clone_allowlist: ['src/ea.ts::dupOne|src/eb.ts::dupTwo'] },
    };
    const tsAllowDiags = analyzeTsHygiene({
      program,
      config: cfgAllow,
      workspaceRoot: '.',
      files: [
        { path: 'src\\ea.ts', content: tsExactA },
        { path: 'src\\eb.ts', content: tsExactB },
      ],
    }).filter((d) => d.code === 'W515');
    expect(tsAllowDiags.length).toBe(0);

    const pyNearA = `def near_py_a(x, y):\n    total = x + y\n    scaled = total * 2\n    if total > 10:\n        return scaled - 1\n    if x > 0:\n        return x + 1\n    return y + 1\n`;
    const pyNearB = `def near_py_b(x, y):\n    total = x + y\n    scaled = total * 2\n    if total > 10:\n        return scaled - 1\n    if x > 0:\n        return x + 1\n    return y + 2\n`;
    const pyNearDiags = analyzePythonHygiene({
      program,
      config: cfg,
      workspaceRoot: '.',
      files: [
        { path: 'pkg/pa.py', content: pyNearA },
        { path: 'pkg/pb.py', content: pyNearB },
      ],
    }).filter((d) => d.code === 'W515');
    expect(pyNearDiags.length).toBe(1);
    expect(cloneRatchetKey(pyNearDiags[0]!)).toBe('n=2|pkg/pa.py::near_py_a|pkg/pb.py::near_py_b');

    // CLI help lists --spec-lock-mode and cmd-hook fails closed on .canon/task.canon EISDIR error
    const helpRes = runCanon(ROOT, ['hook', 'pre-tool', '--help']);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('--spec-lock-mode');

    const hookDir = mkdtempSync(join(tmpdir(), 'canon-hook-eisdir-'));
    try {
      mkdirSync(join(hookDir, 'specs'), { recursive: true });
      mkdirSync(join(hookDir, '.canon', 'task.canon'), { recursive: true });
      const agyRes = spawnSync(process.execPath, [BIN, 'hook', 'pre-tool', '--format', 'antigravity'], {
        cwd: hookDir,
        input: JSON.stringify({ hookEventName: 'PreToolUse', cwd: hookDir, toolCall: { name: 'Edit', args: { file_path: 'src/app.ts' } } }),
        encoding: 'utf8',
      });
      expect(agyRes.status).toBe(0);
      expect(JSON.parse(agyRes.stdout).decision).toBe('deny');

      const claudeRes = spawnSync(process.execPath, [BIN, 'hook', 'pre-tool', '--format', 'claude'], {
        cwd: hookDir,
        input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/app.ts' } }),
        encoding: 'utf8',
      });
      expect(claudeRes.status).toBe(2);
    } finally {
      rmSync(hookDir, { recursive: true, force: true });
    }
  });
});
