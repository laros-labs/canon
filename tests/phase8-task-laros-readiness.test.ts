import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function runCli(cwd: string, args: string[], env?: Record<string, string | undefined>, input?: string) {
  return spawnSync('bun', [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    ...(input !== undefined ? { input } : {}),
    env: { ...process.env, NO_COLOR: '1', ...(env ?? {}) },
  });
}

function createTempGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-phase8-laros-'));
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

describe('Phase 8 — Laros task readiness (draft, cross-area adapter repros, focused context, W411)', () => {
  test('verify { draft: true }, --draft CLI, pre-tool hook, and E707 hole immunity on specs with open ? holes', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 10\nfc_max_steps = 6\n',
      'specs/gate.canon': `canon 0.8

area gate
  owns code "src/gate/"

state {
  flag: Bool = false
}

rule pending_rule(x: Bool) -> Bool
  because "Deferred drafting hole."
  = ?

action set_flag(v: Bool)
  because "Buggy on base: always sets true."
{
  state.flag := true
}

action reset_noop()
  because "No-op already preserving false."
{
  state.flag := state.flag
}
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, 'specs/gate.canon'),
        `canon 0.8

area gate
  owns code "src/gate/"

state {
  flag: Bool = false
}

rule pending_rule(x: Bool) -> Bool
  because "Deferred drafting hole."
  = ?

action set_flag(v: Bool)
  because "Uses caller flag value."
{
  state.flag := v
}

action reset_noop()
  because "No-op already preserving false."
{
  state.flag := state.flag
}

example "set_flag clears flag"
  because "Reproduces set_flag(false) bug."
{
  step set_flag(false)
  expect not state.flag
}

example "reset_noop stays false"
  because "Already passes on base even with ? hole present."
{
  step reset_noop()
  expect not state.flag
}
`,
        'utf8',
      );

      // Without draft flag or verify.draft, open ? hole fails verification with E305.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Fix set_flag in draft repo" {
  base: "main"
  scope {
    allow_spec: [gate::set_flag]
    allow_code: [owns(gate)]
  }
  repro {
    example gate::"set_flag clears flag" on spec
  }
  expect_diff {
    must_modify: [gate::set_flag]
  }
  verify {
    areas: [gate]
    concurrency: false
  }
}
`,
        'utf8',
      );
      const strictFail = runCli(dir, ['task', 'verify', '--json']);
      expect(strictFail.status).toBe(1);
      expect((JSON.parse(strictFail.stdout) as { code: string }[]).some((d) => d.code === 'E305')).toBe(true);

      // CLI --draft makes status & verify succeed without modifying the contract.
      const statusDraft = runCli(dir, ['task', 'status', '--json', '--draft']);
      expect(statusDraft.status).toBe(0);
      expect((JSON.parse(statusDraft.stdout) as { draft: boolean }).draft).toBe(true);
      const verifyCliDraft = runCli(dir, ['task', 'verify', '--draft']);
      expect(verifyCliDraft.status).toBe(0);

      // verify { draft: true } enables draft automatically for CLI and pre-tool hooks.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Fix set_flag in draft repo" {
  base: "main"
  scope {
    allow_spec: [gate::set_flag]
    allow_code: [owns(gate)]
  }
  repro {
    example gate::"set_flag clears flag" on spec
  }
  expect_diff {
    must_modify: [gate::set_flag]
  }
  verify {
    areas: [gate]
    concurrency: false
    draft: true
  }
}
`,
        'utf8',
      );
      const hookAllowed = runCli(
        dir,
        ['hook', 'pre-tool'],
        undefined,
        JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: join(dir, 'src/gate/impl.ts'), content: 'export const ok = true;\n' },
        }),
      );
      expect(hookAllowed.status).toBe(0);

      const hookSpecDenied = runCli(
        dir,
        ['hook', 'pre-tool'],
        undefined,
        JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: join(dir, 'src/other/escape.ts'), content: 'export const no = false;\n' },
        }),
      );
      expect(hookSpecDenied.status).toBe(2);

      // E707 still fires if repro already passes on base, despite ? hole in gate.canon.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Bogus repro check in draft repo" {
  base: "main"
  scope {
    allow_spec: [gate::set_flag]
    allow_code: [owns(gate)]
  }
  repro {
    example gate::"reset_noop stays false" on spec
  }
  expect_diff {
    must_modify: [gate::set_flag]
  }
  verify {
    areas: [gate]
    concurrency: false
    draft: true
  }
}
`,
        'utf8',
      );
      const e707Res = runCli(dir, ['task', 'verify', '--json']);
      expect(e707Res.status).toBe(1);
      expect((JSON.parse(e707Res.stdout) as { code: string }[]).some((d) => d.code === 'E707')).toBe(true);

      // Valid repro + finish succeeds cleanly under verify { draft: true }.
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Fix set_flag in draft repo" {
  base: "main"
  scope {
    allow_spec: [gate::set_flag]
    allow_code: [owns(gate)]
  }
  repro {
    example gate::"set_flag clears flag" on spec
  }
  expect_diff {
    must_modify: [gate::set_flag]
  }
  verify {
    areas: [gate]
    concurrency: false
    draft: true
  }
}
`,
        'utf8',
      );
      const fin = runCli(dir, ['task', 'finish']);
      expect(fin.status).toBe(0);
      expect(existsSync(join(dir, '.canon/task.canon'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('cross-area reads repro on adapter("<id>") generates transitive oracles on fresh gen/ and serializes imported state', () => {
    const buggyAdapterTs = `import type { SpecAdapter } from '${ROOT}/src/core/adapter.ts';

function bindVaultsOnly(imported: any, handles: any) {
  // Intentionally bind only Vault (Account must auto-bind via HandleTable).
  const vaults = imported?.tenancy?.entities?.Vault;
  if (vaults) {
    for (const h of vaults.keys()) handles.bind(h, 'real_' + h);
  }
}

export const liveEgressAdapter: SpecAdapter<any, any, any, any> = {
  name: 'live_egress',
  async init(_atoms, handles, imported) {
    bindVaultsOnly(imported, handles);
    return { sent: 0 };
  },
  async hydrate(initialState, handles) {
    bindVaultsOnly(initialState.imported, handles);
    return { sent: Number((initialState.state.sent as bigint) ?? 0n) };
  },
  async step(impl, action) {
    if (action.action === 'record_vault') {
      // Bug on base: fails to increment sent.
      return { action: 'record_vault', result: undefined };
    }
    throw new Error('Unknown action');
  },
  async project(impl) {
    return { entities: {}, state: { sent: BigInt(impl.sent) } };
  },
  async teardown() {},
};
`;

    const fixedAdapterTs = buggyAdapterTs.replace(
      "      // Bug on base: fails to increment sent.\n      return { action: 'record_vault', result: undefined };",
      "      impl.sent += 1;\n      return { action: 'record_vault', result: undefined };",
    );

    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n\n[verification]\nfc_runs = 15\nfc_max_steps = 4\n',
      'specs/tenancy.canon': `canon 0.8

area tenancy
  owns code "src/tenancy/"

entity Account bound 3 {
  static active: Bool
}

entity Vault bound 3 {
  static locked: Bool
}

action open_account(active: Bool) -> Account
  because "Creates an account in tenancy."
{
  let a = create Account { active: active }
  return a
}

action open_vault(locked: Bool) -> Vault
  because "Creates a vault in tenancy."
{
  let v = create Vault { locked: locked }
  return v
}
`,
      'specs/egress.canon': `canon 0.8

area egress
  owns code "src/egress/"
  reads tenancy
  binds adapter live_egress = "../src/egress/adapter.ts"::liveEgressAdapter

use tenancy::{ Account, Vault }

state {
  sent: Int = 0
}

action record_vault(v: Vault)
  because "Increments sent counter for an unlocked vault."
{
  requires not v.locked
  state.sent := state.sent + 1
}
`,
      'src/egress/adapter.ts': buggyAdapterTs,
    });

    try {
      expect(existsSync(join(dir, '.canon-gen'))).toBe(false);
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, 'specs/egress.canon'),
        readFileSync(join(dir, 'specs/egress.canon'), 'utf8') + `
example "record_vault increments with tenancy account"
  because "Seeds imported tenancy entities and exercises Vault on live_egress."
{
  given acc = create tenancy::Account { active: true }
  given v = create tenancy::Vault { locked: false }
  step record_vault(v)
  expect state.sent == 1 and acc.active
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Fix egress record_vault counter" {
  base: "main"
  scope {
    allow_code: [owns(egress)]
  }
  repro {
    example egress::"record_vault increments with tenancy account" on adapter("live_egress")
  }
  verify {
    areas: [egress]
  }
}
`,
        'utf8',
      );

      // 1. Buggy adapter on HEAD -> E708, plus transitive tenancy.oracle.gen.ts written.
      const headBugRes = runCli(dir, ['task', 'verify', '--json']);
      expect(headBugRes.status).toBe(1);
      const headBugDiags = JSON.parse(headBugRes.stdout) as { code: string; message: string }[];
      expect(headBugDiags).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'E708' })]));
      expect(headBugDiags.find((d) => d.code === 'E708')?.message).toContain('live_egress');
      expect(existsSync(join(dir, '.canon-gen/tenancy.oracle.gen.ts'))).toBe(true);

      // 2. Fix adapter on HEAD -> base fails, HEAD passes -> exit 0!
      writeFileSync(join(dir, 'src/egress/adapter.ts'), fixedAdapterTs, 'utf8');
      const passRes = runCli(dir, ['task', 'verify', '--json']);
      expect(passRes.stderr).toBe('');
      expect(passRes.stdout).toBe('[]\n');
      expect(passRes.status).toBe(0);

      // 3. Commit fixed adapter as new base -> base already passes -> E707!
      runGit(dir, ['add', 'src/egress/adapter.ts']);
      runGit(dir, ['commit', '-m', 'fix already landed']);
      writeFileSync(
        join(dir, '.canon/task.canon'),
        readFileSync(join(dir, '.canon/task.canon'), 'utf8').replace('base: "main"', 'base: "HEAD"'),
        'utf8',
      );
      const basePassRes = runCli(dir, ['task', 'verify', '--json']);
      expect(basePassRes.status).toBe(1);
      const basePassDiags = JSON.parse(basePassRes.stdout) as { code: string }[];
      expect(basePassDiags.some((d) => d.code === 'E707')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('canon task context focuses on edit scope by default and expands with --all', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/alpha.canon': `canon 0.8

area alpha
  owns code "src/alpha/"

enum AlphaMode = a_fast | a_safe

rule is_alpha_fast(m: AlphaMode) -> Bool
  because "Alpha check."
  = m == a_fast
`,
      'specs/beta.canon': `canon 0.8

area beta
  owns code "src/beta/"

enum BetaMode = b_one | b_two

rule is_beta_one(m: BetaMode) -> Bool
  because "Beta check."
  = m == b_one
`,
      'specs/gamma.canon': `canon 0.8

area gamma
  owns code "src/gamma/"

enum GammaMode = g_up | g_down

rule is_gamma_up(m: GammaMode) -> Bool
  because "Gamma check."
  = m == g_up
`,
      'specs/delta.canon': `canon 0.8

area delta
  owns code "src/delta/"

enum DeltaMode = d_left | d_right

rule is_delta_left(m: DeltaMode) -> Bool
  because "Delta check."
  = m == d_left
`,
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task feature "Update alpha mode helper" {
  base: "main"
  scope {
    allow_spec: [alpha::is_alpha_fast]
    allow_code: [owns(alpha)]
  }
  verify {
    areas: [alpha, beta, gamma, delta]
  }
}
`,
        'utf8',
      );

      const focused = runCli(dir, ['task', 'context']);
      expect(focused.status).toBe(0);
      expect(focused.stdout).toContain('Target areas: alpha');
      expect(focused.stdout).toContain('use alpha::is_alpha_fast');
      expect(focused.stdout).not.toContain('use beta::is_beta_one');
      expect(focused.stdout).not.toContain('use gamma::is_gamma_up');
      expect(focused.stdout).toContain('--all');

      const allCtx = runCli(dir, ['task', 'context', '--all']);
      expect(allCtx.status).toBe(0);
      expect(allCtx.stdout).toContain('Target areas: alpha, beta, delta, gamma');
      expect(allCtx.stdout).toContain('use alpha::is_alpha_fast');
      expect(allCtx.stdout).toContain('use beta::is_beta_one');
      expect(allCtx.stdout).toContain('use gamma::is_gamma_up');
      expect(allCtx.stdout).toContain('use delta::is_delta_left');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('canon task verify suppresses W411 for repro on binds even outside verify.areas while canon check keeps W411', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/util.canon': `canon 0.8

area util
  owns code "src/util/"
  binds fn ext_double(x: Int) -> Int = "../src/util/math.ts"::extDouble

rule is_gt_ten(v: Int) -> Bool
  because "Pure threshold rule."
  = v > 10
`,
      'src/util/math.ts': 'export function extDouble(x: bigint): bigint { return x; }\n',
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, 'src/util/math.ts'),
        'export function extDouble(x: bigint): bigint { return x * 2n; }\n',
        'utf8',
      );
      writeFileSync(
        join(dir, 'specs/util.canon'),
        readFileSync(join(dir, 'specs/util.canon'), 'utf8') + `
example "ext double repro"
  because "Verifies external TS fix."
{
  expect is_gt_ten(ext_double(6))
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task bugfix "Fix extDouble multiplier" {
  base: "main"
  scope {
    allow_code: [owns(util)]
  }
  repro {
    example util::"ext double repro" on binds
  }
  verify {
    areas: []
  }
}
`,
        'utf8',
      );

      // canon task verify suppresses W411 for the verified repro even with areas: [].
      const tv = runCli(dir, ['task', 'verify', '--json']);
      expect(tv.stdout).toBe('[]\n');
      expect(tv.status).toBe(0);

      // Pure static canon check continues emitting W411.
      const chk = runCli(dir, ['check', '--json']);
      expect(chk.status).toBe(0);
      const chkDiags = JSON.parse(chk.stdout) as { code: string }[];
      expect(chkDiags.some((d) => d.code === 'W411')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('area_header in allow_spec and must_modify permits adding binds fn across hook, verify, and finish', () => {
    const baseFilingSpec = `canon 0.8

area filing
  owns code "src/filing/"

rule is_non_empty(s: String) -> Bool
  because "Non-empty code check."
  = s != ""
`;
    const headFilingSpec = `canon 0.8

area filing
  owns code "src/filing/"
  binds fn normalize_code(s: String) -> String = "../src/filing/norm.ts"::normalizeCode

rule is_non_empty(s: String) -> Bool
  because "Non-empty code check."
  = s != ""
`;

    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/filing.canon': baseFilingSpec,
      'src/filing/norm.ts': 'export function normalizeCode(s: string): string { return s.trim(); }\n',
    });

    try {
      mkdirSync(join(dir, '.canon'), { recursive: true });
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task feature "Bind normalize_code in filing area_header" {
  base: "main"
  scope {
    allow_spec: [filing::area_header]
    allow_code: [owns(filing)]
  }
  expect_diff {
    must_modify: [filing::area_header]
  }
  verify {
    areas: [filing]
  }
}
`,
        'utf8',
      );

      // Live hook must allow editing specs/filing.canon to add binds fn when filing::area_header is in allow_spec.
      const hookOk = runCli(
        dir,
        ['hook', 'pre-tool'],
        undefined,
        JSON.stringify({
          tool_name: 'Write',
          tool_input: { file_path: join(dir, 'specs/filing.canon'), content: headFilingSpec },
        }),
      );
      expect(hookOk.status).toBe(0);

      writeFileSync(join(dir, 'specs/filing.canon'), headFilingSpec, 'utf8');

      const st = runCli(dir, ['task', 'status', '--json']);
      expect(st.status).toBe(0);
      expect((JSON.parse(st.stdout) as { diagnostics: unknown[] }).diagnostics).toEqual([]);

      const ver = runCli(dir, ['task', 'verify', '--json']);
      expect(ver.status).toBe(0);
      expect(JSON.parse(ver.stdout)).toEqual([]);

      const fin = runCli(dir, ['task', 'finish']);
      expect(fin.status).toBe(0);
      expect(existsSync(join(dir, '.canon/task.canon'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('analyzeTsReuse survives TS 5.9 parameter-property modifiers and ignores .canon/cache/worktrees', () => {
    const dir = createTempGitRepo({
      'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
      'specs/app.canon': `canon 0.8

area app
  owns code "src/app/"

rule ok_rule(x: Bool) -> Bool
  because "Simple rule."
  = x
`,
      'src/app/existing.ts': 'export function validHelper(input: string): string { return input.trim(); }\n',
    });

    try {
      mkdirSync(join(dir, '.canon/cache/worktrees/deadbeef/src/app'), { recursive: true });
      // Put a cloned function inside .canon/cache/worktrees to verify it is ignored cleanly.
      writeFileSync(
        join(dir, '.canon/cache/worktrees/deadbeef/src/app/existing.ts'),
        'export function clonedInWorktree(a: string, b: string): string {\n  const x = a.trim();\n  const y = b.trim();\n  if (x.length > y.length) return x + y;\n  return y + x;\n}\n',
        'utf8',
      );
      // Modify a workspace TS file including an illegal non-constructor `readonly` parameter modifier
      // that triggers TypeError: undefined is not an object (paramSymbol.escapedName) in TS 5.9 getSignatureFromDeclaration.
      writeFileSync(
        join(dir, 'src/app/new_code.ts'),
        `export function paramPropCrashTrigger(readonly value: string) {
  return value.trim();
}
export function safeAddedHelper(a: string, b: string): string {
  const x = a.trim();
  const y = b.trim();
  if (x.length > y.length) return x + y;
  return y + x;
}
`,
        'utf8',
      );
      writeFileSync(
        join(dir, '.canon/task.canon'),
        `canon task 0.8
task refactor "Touch TS files with unusual parameter signatures" {
  base: "main"
  scope {
    allow_code: [owns(app)]
  }
  expect_diff {
    forbid_reimplementation: true
  }
  verify {
    areas: [app]
  }
}
`,
        'utf8',
      );

      const ver = runCli(dir, ['task', 'verify', '--json']);
      expect(ver.stderr).toBe('');
      expect(ver.status).toBe(0);
      expect(JSON.parse(ver.stdout)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
