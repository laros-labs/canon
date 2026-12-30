import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runGit(cwd: string, args: string[]) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function runCli(cwd: string, args: string[], env?: Record<string, string | undefined>) {
  return spawnSync('bun', [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1', ...(env ?? {}) } });
}

function createTempGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-phase8-e2e-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  if (existsSync(join(ROOT, 'node_modules'))) {
    symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  }
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'canon@example.com']);
  runGit(dir, ['config', 'user.name', 'Canon Test']);
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'base commit']);
  return dir;
}

describe('Phase 8C — repro (on spec & on adapter) and canon task CLI', () => {
  test('bugfix on spec: E707 when base passes, E708 when HEAD fails, and finish cleans up with trailers', () => {
    const dir = createTempGitRepo({
      'canon.toml':
        '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 6\n',
      'specs/gate.canon': `canon 1.0

area gate
  owns code "src/gate/"

state {
  approved: Bool = false
}

action approve()
  because "Approves gate."
{
  state.approved := true
}

action push_commit()
  because "Buggy: forgets to reset approved on base."
{
  state.approved := state.approved
}

example "approve persists"
  because "Existing regression."
{
  step approve()
  expect state.approved
}
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      // Add new repro example on HEAD without fixing push_commit -> E708
      const brokenHead =
        readFileSync(join(dir, 'specs/gate.canon'), 'utf8') +
        `
example "pushing commit resets approval"
  because "Regression repro."
{
  step approve()
  step push_commit()
  expect not state.approved
}
`;
      writeFileSync(join(dir, 'specs/gate.canon'), brokenHead, 'utf8');
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0

task bugfix "Reset approval on push" {
  base: "main"
  decision: "ADR-042"
  scope {
    allow_spec: [gate::push_commit, +example gate]
    allow_code: [owns(gate)]
  }
  repro {
    example gate::"pushing commit resets approval" on spec
  }
  expect_diff {
    must_modify: [gate::push_commit]
  }
  verify {
    areas: [gate]
  }
}
`,
        'utf8',
      );

      // 1. E708 when repro fails on HEAD
      const failHead = runCli(dir, ['task', 'verify', '--json']);
      expect(failHead.status).toBe(1);
      const dHead = JSON.parse(failHead.stdout) as { code: string }[];
      expect(dHead.some(d => d.code === 'E708')).toBe(true);

      // 2. Fix push_commit on HEAD -> green verify!
      writeFileSync(
        join(dir, 'specs/gate.canon'),
        brokenHead.replace('state.approved := state.approved', 'state.approved := false'),
        'utf8',
      );
      expect(runCli(dir, ['task', 'status']).status).toBe(0);
      const okVerify = runCli(dir, ['task', 'verify']);
      expect(okVerify.status).toBe(0);

      // 3. E707 when repro already passes on base ("approve persists")
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task bugfix "Already passes on base" {
  base: "main"
  scope { allow_spec: [gate::push_commit] allow_code: [owns(gate)] }
  repro { example gate::"approve persists" on spec }
}`,
        'utf8',
      );
      const e707Res = runCli(dir, ['task', 'verify', '--json']);
      expect(e707Res.status).toBe(1);
      expect((JSON.parse(e707Res.stdout) as { code: string }[]).some(d => d.code === 'E707')).toBe(true);

      // 4. Restore valid bugfix contract and run canon task finish -> removes .canon/task.canon & prints trailers
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task bugfix "Reset approval on push" {
  base: "main"
  decision: "ADR-042"
  scope { allow_spec: [gate::push_commit] allow_code: [owns(gate)] }
  repro { example gate::"pushing commit resets approval" on spec }
  expect_diff { must_modify: [gate::push_commit] }
  verify { areas: [gate] }
}`,
        'utf8',
      );
      const fin = runCli(dir, ['task', 'finish']);
      expect(fin.status).toBe(0);
      expect(existsSync(join(dir, '.canon/task.canon'))).toBe(false);
      expect(fin.stdout).toContain('Canon-Task: Reset approval on push (bugfix)');
      expect(fin.stdout).toContain('Canon-Decision: ADR-042');
      expect(fin.stdout).toContain('Canon-Verified-Areas: gate');
      expect(readFileSync(join(dir, 'specs/gate.canon'), 'utf8')).toContain('pushing commit resets approval');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bugfix on adapter("...") uses cached detached worktree to verify red-to-green & E707', () => {
    const adapterSpec = `canon 1.0

area counter
  owns code "src/counter/"
  binds adapter counter_live = "../src/counter/adapter.ts"::counterAdapter

state {
  count: Int = 0
}

action inc() -> Int
  because "Increments count."
{
  let next_val = state.count + 1
  state.count := next_val
  return next_val
}

example "inc increments from 0 to 1"
  because "Bugfix regression."
{
  step r = inc()
  expect r == 1
}
`;
    const baseAdapter = `export const counterAdapter = {
  name: 'counter_live',
  async init() { return { count: 0n }; },
  async step(drv: { count: bigint }) {
    // Bug on base: fails to increment!
    return { action: 'inc', result: drv.count };
  },
  async project(drv: { count: bigint }) { return { entities: {}, state: { count: drv.count } }; },
  async teardown() {},
};
`;
    const dir = createTempGitRepo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'canon.toml':
        '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[targets.typescript]\ntsconfig = "tsconfig.json"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 5\n',
      'specs/counter.canon': adapterSpec,
      'src/counter/adapter.ts': baseAdapter,
    });

    try {
      const baseSha = runGit(dir, ['rev-parse', 'main']);
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task bugfix "Fix adapter inc" {
  base: "main"
  scope { allow_code: [owns(counter)] }
  repro { example counter::"inc increments from 0 to 1" on adapter("counter_live") }
  verify { areas: [counter] }
}`,
        'utf8',
      );

      // 1. Before fixing HEAD adapter -> E708
      const redHead = runCli(dir, ['task', 'verify', '--json']);
      expect(redHead.status).toBe(1);
      expect((JSON.parse(redHead.stdout) as { code: string }[]).some(d => d.code === 'E708')).toBe(true);

      // 2. Fix HEAD adapter -> passes using cached worktree .canon/cache/worktrees/<sha>
      writeFileSync(
        join(dir, 'src/counter/adapter.ts'),
        baseAdapter.replace(
          "return { action: 'inc', result: drv.count };",
          "drv.count += 1n;\n    return { action: 'inc', result: drv.count };",
        ),
        'utf8',
      );
      const green = runCli(dir, ['task', 'verify']);
      expect(green.status).toBe(0);
      expect(existsSync(join(dir, '.canon/cache/worktrees', baseSha))).toBe(true);

      // 3. If base is updated to HEAD so base already passes -> E707!
      runGit(dir, ['add', 'src/counter/adapter.ts']);
      runGit(dir, ['commit', '-m', 'fixed on base']);
      const e707 = runCli(dir, ['task', 'verify', '--json']);
      expect(e707.status).toBe(1);
      expect((JSON.parse(e707.stdout) as { code: string }[]).some(d => d.code === 'E707')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refactor mode enforces zero semantic spec diff (E704)', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\n',
      'specs/calc.canon': 'canon 1.0\narea calc\nowns code "src/calc/"\nrule dbl(x: Int) -> Int because "Dbl." = x + x\n',
      'src/calc/index.ts': 'export function dbl(x: number): number { return x + x; }\n',
    });
    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        'canon task 1.0\ntask refactor "Cleanup calc" {\n  base: "main"\n  scope { allow_code: [owns(calc)] }\n}\n',
        'utf8',
      );
      writeFileSync(join(dir, 'src/calc/index.ts'), 'export function dbl(x: number): number { return x * 2; }\n', 'utf8');
      expect(runCli(dir, ['task', 'verify']).status).toBe(0);

      writeFileSync(
        join(dir, 'specs/calc.canon'),
        'canon 1.0\narea calc\nowns code "src/calc/"\nrule dbl(x: Int) -> Int because "Dbl." = x * 3\n',
        'utf8',
      );
      const badRef = runCli(dir, ['task', 'verify', '--json']);
      expect(badRef.status).toBe(1);
      expect((JSON.parse(badRef.stdout) as { code: string }[]).some(d => d.code === 'E704')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Phase 8E — Hoogle Reuse Brief, must_reuse Call-Graph & IR/TS Anti-Duplication', () => {
  test('surfaces Reuse Brief, enforces must_reuse (E706), and detects IR & TS duplicates (E709 / W515)', () => {
    const dir = createTempGitRepo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      }),
      'canon.toml':
        '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[targets.typescript]\ntsconfig = "tsconfig.json"\n',
      'specs/shared.canon': `canon 1.0

area shared
  owns code "src/shared/"
  binds fn check_domain_policy(item: DomainItem) -> Bool = "../src/shared/policy.ts"::checkDomainPolicy

enum ItemKind = alpha | beta

record DomainItem {
  id: String
  kind: ItemKind
}

rule is_alpha(it: DomainItem) -> Bool
  because "Alpha check."
  = it.kind == alpha

grid allow_kind(k: ItemKind) -> Bool
  because "Kind gate."
{
  | k | => allowed |
  | alpha | => true |
  | beta | => false |
}
`,
      'src/shared/policy.ts': `export interface DomainItem { readonly id: string; readonly kind: 'alpha' | 'beta'; }

export function checkDomainPolicy(item: DomainItem): boolean {
  let score = 0;
  for (let i = 0; i < item.id.length; i++) {
    if (item.id[i] === 'a') score += 1;
    else if (item.id[i] === 'b') score += 2;
    else score += 3;
  }
  return item.kind === 'alpha' && score > 0;
}
`,
      'specs/app.canon': `canon 1.0

area app
  owns code "src/app/"
  imports only shared

use shared::DomainItem

rule existing_app(it: DomainItem) -> Bool
  because "App check."
  = it.id == "x"
`,
      'src/app/handler.ts': `import type { DomainItem } from '../shared/policy.ts';
export function handle(it: DomainItem): boolean { return it.id.length > 0; }
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task feature "Add app rule and handler" {
  base: "main"
  scope {
    allow_spec: [+rule app, +grid app]
    allow_code: [owns(app)]
  }
  expect_diff {
    must_reuse: [shared::check_domain_policy]
    forbid_reimplementation: true
  }
  verify { areas: [app] }
}`,
        'utf8',
      );

      // 1. canon task context surfaces Hoogle Reuse Brief with use & import hints
      const ctxRes = runCli(dir, ['task', 'context']);
      expect(ctxRes.status).toBe(0);
      expect(ctxRes.stdout).toContain('use shared::is_alpha');
      expect(ctxRes.stdout).toContain('import { checkDomainPolicy } from "../src/shared/policy.ts"');

      // 2. Dead import + comment does NOT satisfy must_reuse -> E706; IR duplicate -> E709; TS duplicate -> E709
      writeFileSync(
        join(dir, 'specs/app.canon'),
        `canon 1.0

area app
  owns code "src/app/"
  imports only shared

use shared::{ DomainItem, ItemKind, alpha, beta }

rule existing_app(it: DomainItem) -> Bool
  because "App check."
  = it.id == "x"

rule copy_is_alpha(other: DomainItem) -> Bool
  because "Alpha-equivalent IR clone."
  = other.kind == alpha

grid copy_allow(kind_val: ItemKind) -> Bool
  because "Truth-table identical grid."
{
  | kind_val | => res |
  | alpha | => true |
  | beta | => false |
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/app/handler.ts'),
        `import { checkDomainPolicy, type DomainItem } from '../shared/policy.ts';
// checkDomainPolicy(it) - comment only!
export function handle(it: DomainItem): boolean { return it.id.length > 0; }
export function duplicatePolicy(item: DomainItem): boolean {
  let pts = 0;
  for (let j = 0; j < item.id.length; j++) {
    if (item.id[j] === 'a') pts += 1;
    else if (item.id[j] === 'b') pts += 2;
    else pts += 3;
  }
  return item.kind === 'alpha' && pts > 0;
}
export function sameDomainSig(entry: DomainItem): boolean {
  return entry.kind === 'beta';
}
`,
        'utf8',
      );

      const dupRes = runCli(dir, ['task', 'verify', '--json']);
      expect(dupRes.status).toBe(1);
      const dupDiags = JSON.parse(dupRes.stdout) as { code: string; severity: string; message: string }[];
      expect(dupDiags.some(d => d.code === 'E706')).toBe(true);
      expect(dupDiags.filter(d => d.code === 'E709').length).toBeGreaterThanOrEqual(4); // 2 IR + 2 TS

      // 3. forbid_reimplementation: false emits W515 warning on TS duplicates; real call satisfies must_reuse!
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task feature "Add app rule and handler" {
  base: "main"
  scope { allow_spec: [+rule app] allow_code: [owns(app)] }
  expect_diff {
    must_reuse: [shared::check_domain_policy]
    forbid_reimplementation: false
  }
  verify { areas: [app] }
}`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/app.canon'),
        `canon 1.0

area app
  owns code "src/app/"
  imports only shared

use shared::DomainItem

rule existing_app(it: DomainItem) -> Bool
  because "App check."
  = it.id == "x"
`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'src/app/handler.ts'),
        `import { checkDomainPolicy, type DomainItem } from '../shared/policy.ts';
export function handle(it: DomainItem): boolean { return checkDomainPolicy(it); }
export function sameDomainSig(entry: DomainItem): boolean {
  return entry.kind === 'beta';
}
`,
        'utf8',
      );
      const warnRes = runCli(dir, ['task', 'verify', '--json']);
      expect(warnRes.status).toBe(0);
      const warnDiags = JSON.parse(warnRes.stdout) as { code: string; severity: string }[];
      expect(warnDiags.some(d => d.code === 'E706')).toBe(false);
      expect(warnDiags.some(d => d.code === 'W515' && d.severity === 'warning')).toBe(true);

      // 4. clone_allowlist exempts intentional structural twin in reuse-check
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 1.0
task feature "Add app rule and handler with allowlist" {
  base: "main"
  scope { allow_spec: [+rule app] allow_code: [owns(app), "canon.toml"] }
  expect_diff {
    must_reuse: [shared::check_domain_policy]
    forbid_reimplementation: false
  }
  verify { areas: [app] }
}`,
        'utf8',
      );
      writeFileSync(
        join(dir, 'canon.toml'),
        '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n[hygiene.clones]\nallowlist = ["checkDomainPolicy|sameDomainSig", "handle|sameDomainSig"]\n',
        'utf8',
      );
      const allowRes = runCli(dir, ['task', 'verify', '--json']);
      const allowDiags = JSON.parse(allowRes.stdout) as { code: string; message?: string }[];
      expect(allowDiags.filter(d => d.code === 'W515' || d.code === 'E709')).toEqual([]);
      expect(allowRes.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('bugfix binds fn + cross-area use repro runs live TS against HEAD and cached base worktree', () => {
    const dir = createTempGitRepo({
      'canon.toml':
        '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 5\nfc_max_steps = 4\n',
      'specs/shared.canon': `canon 1.0

area shared
  owns code "src/shared/"

enum RetryKind = ms | none_kind
`,
      'specs/models.canon': `canon 1.0

area models
  owns code "src/models/"
  binds fn parse_retry(header: String?) -> Int? = "../src/models/retry.ts"::parseRetry with { option: "undefined", int: "number" }

example "valid null header"
  because "Already passes on base."
{
  expect parse_retry(none) == none
}
`,
      'src/models/retry.ts': `export function parseRetry(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  return undefined; // Bug on base: ignores numeric header!
}
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      // Wire cross-area `use shared::RetryKind` + add repro example on HEAD while bug still exists in TS -> E708
      const wiredSpec = `canon 1.0

area models
  owns code "src/models/"
  binds fn parse_retry(header: String?) -> Int? = "../src/models/retry.ts"::parseRetry with { option: "undefined", int: "number" }

use shared::RetryKind

example "valid null header"
  because "Already passes on base."
{
  expect parse_retry(none) == none
}

example "parses numeric retry header"
  because "Regression repro with cross-area type."
{
  let k: RetryKind = RetryKind::ms
  expect k == RetryKind::ms and parse_retry(some("5")) == some(5)
}
`;
      writeFileSync(join(dir, 'specs/models.canon'), wiredSpec, 'utf8');
      const taskWith = (target: 'spec' | 'binds', exName: string) => `canon task 1.0

task bugfix "Parse Retry-After numeric header" {
  base: "main"
  scope {
    allow_spec: [+example models]
    allow_code: [owns(models)]
  }
  repro {
    example models::"${exName}" on ${target}
  }
  verify {
    areas: [models]
  }
}
`;
      // 1. Broken on HEAD -> E708 for both `on spec` and `on binds`
      writeFileSync(join(dir, '.canon/task.canon'), taskWith('spec', 'parses numeric retry header'), 'utf8');
      const redHead = runCli(dir, ['task', 'verify', '--json']);
      expect(redHead.status).toBe(1);
      expect((JSON.parse(redHead.stdout) as { code: string }[]).some(d => d.code === 'E708')).toBe(true);

      writeFileSync(join(dir, '.canon/task.canon'), taskWith('binds', 'parses numeric retry header'), 'utf8');
      const redBinds = runCli(dir, ['task', 'verify', '--json']);
      expect(redBinds.status).toBe(1);
      expect((JSON.parse(redBinds.stdout) as { code: string }[]).some(d => d.code === 'E708')).toBe(true);

      // 2. Fix src/models/retry.ts on HEAD -> green & 0 W411 warnings for BOTH `on spec` and `on binds`!
      writeFileSync(
        join(dir, 'src/models/retry.ts'),
        `export function parseRetry(header: string | undefined): number | undefined {
  if (header === undefined) return undefined;
  const n = Number(header);
  return Number.isFinite(n) ? n : undefined;
}
`,
        'utf8',
      );
      const greenBinds = runCli(dir, ['task', 'verify', '--json']);
      const greenDiags = JSON.parse(greenBinds.stdout) as { code: string; message?: string }[];
      expect(greenDiags).toEqual([]);
      expect(greenBinds.status).toBe(0);

      writeFileSync(join(dir, '.canon/task.canon'), taskWith('spec', 'parses numeric retry header'), 'utf8');
      const greenSpec = runCli(dir, ['task', 'verify', '--json']);
      expect(greenSpec.status).toBe(0);
      expect((JSON.parse(greenSpec.stdout) as { code: string }[]).some(d => d.code === 'W411')).toBe(false);

      // 3. Example that already passed on base -> E707!
      writeFileSync(join(dir, '.canon/task.canon'), taskWith('binds', 'valid null header'), 'utf8');
      const e707 = runCli(dir, ['task', 'verify', '--json']);
      expect(e707.status).toBe(1);
      expect((JSON.parse(e707.stdout) as { code: string }[]).some(d => d.code === 'E707')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
