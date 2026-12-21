import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  evaluatePreToolHook,
  parse,
  parseCanonConfig,
  parseTaskContract,
  verifyTaskSpecDiff,
} from '../src/core/index.ts';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');
const tempDirs: string[] = [];

afterAll(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, args: string[]): void {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
}

function runCli(cwd: string, args: string[], input?: string): SpawnSyncReturns<string> {
  return spawnSync('bun', [BIN, ...args], { cwd, input, encoding: 'utf8', timeout: 15000 });
}

function createGitWorkspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-v088-phases-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@laros.systems']);
  git(dir, ['config', 'user.name', 'Canon Test']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'baseline']);
  return dir;
}

describe('Canon 0.8.8 two-phase feature tasks, blind_spec_reads, and multi-file/task DX', () => {
  test('two-phase feature task (--phase spec -> lock-spec -> phase: code) + blind_spec_reads hook + scratch path exemption', () => {
    const ws = createGitWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"
target = "typescript"

[hook]
spec_lock_mode = "ask"
`,
      'specs/billing.canon': `canon 0.8

area billing
  owns code "src/billing/"

rule fee(cents: Int) -> Int because "Flat zero baseline before feature addition."
  = 0

example "fee baseline" because "Flat zero holds."
{
  expect fee(100) == 0
}
`,
      'src/billing/fee.ts': 'export function fee(): number { return 0; }\n',
    });

    const init = runCli(ws, [
      'task',
      'init',
      'feature',
      'Add tiered fee',
      '--base',
      'main',
      '--area',
      'billing',
      '--phase',
      'spec',
      '--blind-spec-reads',
      '--allow-spec',
      '+rule billing, +example billing',
      '--allow-code',
      'owns(billing)',
    ]);
    expect({ status: init.status, err: init.stderr }).toEqual({ status: 0, err: '' });
    const rawTask = readFileSync(join(ws, '.canon/task.canon'), 'utf8');
    expect(rawTask).toContain('phase: spec');
    expect(rawTask).toContain('blind_spec_reads: true');

    // Blind reads block Read / Grep / shell access targeting src/billing/ in phase: spec (even under spec_lock_mode = "ask").
    const hookReadCode = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: join(ws, 'src/billing/fee.ts') } }),
    );
    expect(hookReadCode.status).toBe(2);
    expect(hookReadCode.stderr).toContain('Blind-to-code spec phase');

    const hookGrepUnpathed = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'fee' } }),
    );
    expect(hookGrepUnpathed.status).toBe(2);

    const hookCatCode = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'cat src/billing/fee.ts' } }),
    );
    expect(hookCatCode.status).toBe(2);

    // Reading specs is allowed in phase: spec.
    const hookReadSpec = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: join(ws, 'specs/billing.canon') } }),
    );
    expect(hookReadSpec.status).toBe(0);

    // Editing owned code in phase: spec is blocked (prompts in ask mode, exits 2 under deny mode), while outside-workspace /tmp scratch paths are allowed.
    const hookEditCodeInSpecAsk = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'src/billing/fee.ts', content: 'export const x = 1;' } }),
    );
    expect(hookEditCodeInSpecAsk.status).toBe(0);
    expect(hookEditCodeInSpecAsk.stdout).toContain('"permissionDecision":"ask"');
    expect(hookEditCodeInSpecAsk.stdout).toContain('phase: spec');
    const hookEditCodeInSpec = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude', '--spec-lock-mode', 'deny'],
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'src/billing/fee.ts', content: 'export const x = 1;' } }),
    );
    expect(hookEditCodeInSpec.status).toBe(2);
    expect(hookEditCodeInSpec.stderr).toContain('phase: spec');

    const parsedTask = parseTaskContract(rawTask, '.canon/task.canon').ast!;
    const scratchRes = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: '/tmp/canon-scratch-notes.txt', content: 'hi' } }),
      {
        specsDir: 'specs',
        workspaceRoot: ws,
        taskContext: {
          taskFile: '.canon/task.canon',
          contract: parsedTask,
          config: DEFAULT_CANON_CONFIG,
          baseSpecFiles: [],
          headSpecFiles: [{ path: 'specs/billing.canon', content: readFileSync(join(ws, 'specs/billing.canon'), 'utf8') }],
        },
      },
    );
    expect(scratchRes.allow).toBe(true);

    // Editing specs with an allowed addition passes in phase: spec.
    const nextSpec = `canon 0.8

area billing
  owns code "src/billing/"

rule fee(cents: Int) -> Int because "Flat zero baseline before feature addition."
  = 0

rule tiered_fee(cents: Int) -> Int because "Apply flat 10 percent fee on positive amounts."
  = cents div 10

example "fee baseline" because "Flat zero holds."
{
  expect fee(100) == 0
}

example "tiered fee positive" because "Verify 10 percent tiered fee rule."
{
  expect tiered_fee(100) == 10
}
`;
    const hookEditSpec = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'specs/billing.canon', content: nextSpec } }),
    );
    expect(hookEditSpec.status).toBe(0);
    writeFileSync(join(ws, 'specs/billing.canon'), nextSpec, 'utf8');

    // `canon task finish` refuses while still in phase: spec.
    const finishEarly = runCli(ws, ['task', 'finish']);
    expect(finishEarly.status).toBe(1);
    expect(finishEarly.stderr).toContain('lock-spec');

    // `canon task lock-spec` verifies specs and transitions to phase: code.
    const locked = runCli(ws, ['task', 'lock-spec']);
    expect({ status: locked.status, err: locked.stderr }).toEqual({ status: 0, err: '' });
    expect(readFileSync(join(ws, '.canon/task.canon'), 'utf8')).toContain('phase: code');

    // In phase: code, specs are frozen and owned code reads & edits are unlocked.
    const hookEditSpecAfterLock = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude', '--spec-lock-mode', 'deny'],
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'specs/billing.canon', content: nextSpec } }),
    );
    expect(hookEditSpecAfterLock.status).toBe(2);
    expect(hookEditSpecAfterLock.stderr).toContain('phase: code');

    const hookReadCodeAfterLock = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'src/billing/fee.ts' } }),
    );
    expect(hookReadCodeAfterLock.status).toBe(0);

    const hookEditCodeAfterLock = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({
        tool_name: 'Write',
        tool_input: { file_path: 'src/billing/fee.ts', content: 'export function fee(): number { return 0; }\n' },
      }),
    );
    expect(hookEditCodeAfterLock.status).toBe(0);

    const finishOk = runCli(ws, ['task', 'finish']);
    expect({ status: finishOk.status, err: finishOk.stderr }).toEqual({ status: 0, err: '' });
    expect(existsSync(join(ws, '.canon/task.canon'))).toBe(false);
  });

  test('canon task abort removes .canon/task.canon; init --allow-weaken populates expect_diff; canon.toml [hook].blind_spec_reads activates blind reads', () => {
    const ws = createGitWorkspace({
      'canon.toml': `[project]
spec_version = "0.8"
specs_dir = "specs"

[hook]
blind_spec_reads = true
`,
      'specs/core.canon': `canon 0.8
area core
  owns code "src/core/"
rule id(x: Int) -> Int because "Identity helper." = x
`,
      'src/core/lib.ts': 'export const id = (x: number) => x;\n',
    });

    const init = runCli(ws, [
      'task',
      'init',
      'feature',
      'Relax id rule',
      '--area',
      'core',
      '--phase',
      'spec',
      '--allow-spec',
      'core::id',
      '--allow-weaken',
      'core::id',
    ]);
    expect({ status: init.status, err: init.stderr }).toEqual({ status: 0, err: '' });
    const taskBody = readFileSync(join(ws, '.canon/task.canon'), 'utf8');
    expect(taskBody).toContain('allow_weaken: [core::id]');

    // [hook].blind_spec_reads = true in canon.toml blocks reads even without blind_spec_reads: true in task.canon.
    const cfg = parseCanonConfig(readFileSync(join(ws, 'canon.toml'), 'utf8'));
    expect(cfg.hook.blind_spec_reads).toBe(true);
    const blindRead = runCli(
      ws,
      ['hook', 'pre-tool', '--format', 'claude'],
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'src/core/lib.ts' } }),
    );
    expect(blindRead.status).toBe(2);
    expect(blindRead.stderr).toContain('Blind-to-code');

    const abort = runCli(ws, ['task', 'abort']);
    expect({ status: abort.status, out: abort.stdout }).toEqual({ status: 0, out: 'canon task abort: removed .canon/task.canon\n' });
    expect(existsSync(join(ws, '.canon/task.canon'))).toBe(false);
  });

  test('verifyTaskSpecDiff permits AST-identical cross-area moves in refactor and feature modes, rejecting modified moves with E705', () => {
    const baseA = `canon 0.8
area alpha
rule doubled(x: Int) -> Int because "Double input." = x * 2
law doubled_even [pure] because "Doubled integer is always even."
{
  for any x: Int: doubled(x) mod 2 == 0
}
`;
    const baseB = `canon 0.8
area beta
rule id(x: Int) -> Int because "Identity." = x
`;
    const headA = `canon 0.8
area alpha
rule doubled(x: Int) -> Int because "Double input." = x * 2
`;
    const headB = `canon 0.8
area beta
use alpha::doubled
rule id(x: Int) -> Int because "Identity." = x
law doubled_even [pure] because "Doubled integer is always even."
{
  for any x: Int: doubled(x) mod 2 == 0
}
`;
    const baseProg = checkProgram([
      { file: 'specs/alpha.canon', ast: parse(baseA, 'specs/alpha.canon').ast! },
      { file: 'specs/beta.canon', ast: parse(baseB, 'specs/beta.canon').ast! },
    ]).program;
    const headProg = checkProgram([
      { file: 'specs/alpha.canon', ast: parse(headA, 'specs/alpha.canon').ast! },
      { file: 'specs/beta.canon', ast: parse(headB, 'specs/beta.canon').ast! },
    ]).program;

    const refactorContract = parseTaskContract(
      'canon task 0.8\ntask refactor "Split law to beta" {\n  base: "main"\n  scope {\n    allow_code: [owns(alpha), owns(beta)]\n  }\n}\n',
    ).ast!;
    expect(verifyTaskSpecDiff(refactorContract, baseProg, headProg).diagnostics).toEqual([]);

    const featureContract = parseTaskContract(
      'canon task 0.8\ntask feature "Feature touching beta" {\n  base: "main"\n  scope {\n    allow_spec: [beta::id]\n    allow_code: [owns(beta)]\n  }\n}\n',
    ).ast!;
    expect(verifyTaskSpecDiff(featureContract, baseProg, headProg).diagnostics).toEqual([]);

    // Modifying the moved law in beta must still fail E705!
    const modifiedHeadB = headB.replace('doubled(x) mod 2 == 0', 'doubled(x) == doubled(x)');
    const modifiedProg = checkProgram([
      { file: 'specs/alpha.canon', ast: parse(headA, 'specs/alpha.canon').ast! },
      { file: 'specs/beta.canon', ast: parse(modifiedHeadB, 'specs/beta.canon').ast! },
    ]).program;
    const modDiags = verifyTaskSpecDiff(featureContract, baseProg, modifiedProg).diagnostics;
    expect(modDiags.some(d => d.code === 'E705')).toBe(true);
  });
});
