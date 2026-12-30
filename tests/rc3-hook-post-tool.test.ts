import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseCanonConfig } from '../src/core/index.ts';
import type { Diagnostic, DiagnosticCode } from '../src/core/diagnostics.ts';
import {
  buildPostToolHostOutput,
  formatPostToolDiagnostics,
  parsePostToolPayload,
  resolvePostEditHygieneMode,
} from '../src/core/hook-post.ts';
import { parseCanonAreaHeaderName } from '../src/cli/workspace-dispatch.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const BIN = join(REPO_ROOT, 'src/cli/bin.ts');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function runCli(
  args: readonly string[],
  cwd: string,
  stdin?: string,
  envExtra?: Readonly<Record<string, string>>,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    input: stdin,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...envExtra },
  });
  return { status: res.status ?? -1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
});

describe('Track 3 — canon hook post-tool & canon hook install', () => {
  test('parseCanonAreaHeaderName skips Canon -- line comments alongside //, /* */, and # headings', () => {
    const src = `-- Leading Canon comment
-- Another comment
/* Block comment */
# Heading line
canon 1.0
-- Comment before area
area commented_area
`;
    expect(parseCanonAreaHeaderName(src)).toBe('commented_area');
  });

  test('[hook].post_edit_hygiene defaults to warn, validates values, and honors precedence', () => {
    expect(parseCanonConfig('[project]\nspec_version = "1.0"\n').hook.post_edit_hygiene).toBe('warn');
    expect(parseCanonConfig('[hook]\npost_edit_hygiene = "block"\n').hook.post_edit_hygiene).toBe('block');
    expect(parseCanonConfig('[hook]\npost_edit_hygiene = "off"\n').hook.post_edit_hygiene).toBe('off');
    expect(() => parseCanonConfig('[hook]\npost_edit_hygiene = "nope"\n')).toThrow();

    expect(resolvePostEditHygieneMode('block', 'off', 'warn')).toBe('block');
    expect(resolvePostEditHygieneMode(undefined, 'off', 'block')).toBe('off');
    expect(resolvePostEditHygieneMode(undefined, undefined, 'block')).toBe('block');
    expect(resolvePostEditHygieneMode(undefined, undefined, undefined)).toBe('warn');
  });

  test('all 3 host envelopes: Antigravity (overwriteResult, never decision), agent-plugin (additional_context), Claude (advisory vs block) + failed edits + non-.canon no-op', () => {
    const ws = makeTempDir('canon-rc3-post-envelopes-');
    writeFiles(ws, {
      'canon.toml': `[project]
spec_version = "1.0"
specs_dir = "specs"

[hygiene]
preset = "full"

[hook]
post_edit_hygiene = "warn"
`,
      'specs/clean.canon': `canon 1.0
area clean

pub rule double_n(x: Int) -> Int
  because "Doubles x."
  = x + x
`,
      'specs/broken.canon': `canon 1.0
area broken

pub rule bad_add(x: Int) -> Int
  because "Type error."
  = x + "oops"
`,
    });

    // 1. Non-.canon fast no-op
    const nonCanon = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(ws, 'src/app.ts') }, tool_response: { success: true } }),
    );
    expect(nonCanon.status).toBe(0);
    expect(nonCanon.stdout.trim()).toBe('');

    // 2. Non-edit tool fast no-op
    const nonEdit = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Read', tool_input: { file_path: join(ws, 'specs/broken.canon') } }),
    );
    expect(nonEdit.status).toBe(0);
    expect(nonEdit.stdout.trim()).toBe('');

    // 3. Antigravity clean -> {} (NEVER decision)
    const agyClean = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        hookEventName: 'PostToolUse',
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: join(ws, 'specs/clean.canon') } },
        result: 'Edited file cleanly.',
      }),
    );
    expect(agyClean.status).toBe(0);
    const agyCleanJson = JSON.parse(agyClean.stdout) as Record<string, unknown>;
    expect(agyCleanJson).toEqual({});
    expect('decision' in agyCleanJson).toBe(false);

    // 4. Antigravity with error -> overwriteResult preserving original result, NEVER decision
    const agyErr = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        hookEventName: 'PostToolUse',
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: join(ws, 'specs/broken.canon') } },
        result: 'Applied 1 edit to specs/broken.canon.',
      }),
    );
    expect(agyErr.status).toBe(0);
    const agyErrJson = JSON.parse(agyErr.stdout) as Record<string, unknown>;
    expect('decision' in agyErrJson).toBe(false);
    expect(typeof agyErrJson.overwriteResult).toBe('string');
    expect(agyErrJson.overwriteResult as string).toContain('Applied 1 edit to specs/broken.canon.\n\n[canon check]\n');
    expect(agyErrJson.overwriteResult as string).toContain('error[E205]');
    expect(agyErrJson.overwriteResult as string).toContain('canon check (broken):');

    // 5. Antigravity failed edit (non-empty error) -> skip -> {}
    const agyFailed = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        hookEventName: 'PostToolUse',
        cwd: ws,
        toolCall: { name: 'edit_file', args: { Path: join(ws, 'specs/broken.canon') } },
        error: 'Target text not found',
      }),
    );
    expect(agyFailed.status).toBe(0);
    expect(JSON.parse(agyFailed.stdout)).toEqual({});

    // 6. Portable agent-plugin clean -> {} and error -> additional_context
    const plugClean = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        cwd: ws,
        tool_name: 'write_file',
        tool_input: { path: join(ws, 'specs/clean.canon') },
        tool_result: { ok: true },
      }),
    );
    expect(plugClean.status).toBe(0);
    expect(JSON.parse(plugClean.stdout)).toEqual({});

    const plugErr = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        hook_event_name: 'PostToolUse',
        cwd: ws,
        tool_name: 'write_file',
        tool_input: { path: join(ws, 'specs/broken.canon') },
        tool_result: { ok: true },
      }),
    );
    expect(plugErr.status).toBe(0);
    const plugErrJson = JSON.parse(plugErr.stdout) as Record<string, unknown>;
    expect(typeof plugErrJson.additional_context).toBe('string');
    expect(plugErrJson.additional_context as string).toContain('error[E205]');

    // 7. Claude Code: clean -> empty stdout, warn mode -> hookSpecificOutput.additionalContext, block mode -> decision: block
    const claudeClean = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        tool_name: 'Edit',
        cwd: ws,
        tool_input: { file_path: join(ws, 'specs/clean.canon') },
        tool_response: { success: true },
      }),
    );
    expect(claudeClean.status).toBe(0);
    expect(claudeClean.stdout.trim()).toBe('');

    const claudeWarn = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        tool_name: 'Edit',
        cwd: ws,
        tool_input: { file_path: join(ws, 'specs/broken.canon') },
        tool_response: { success: true },
      }),
    );
    expect(claudeWarn.status).toBe(0);
    const claudeWarnJson = JSON.parse(claudeWarn.stdout) as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
    };
    expect(claudeWarnJson.hookSpecificOutput?.hookEventName).toBe('PostToolUse');
    expect(claudeWarnJson.hookSpecificOutput?.additionalContext).toContain('error[E205]');

    const claudeBlock = runCli(
      ['hook', 'post-tool', '--mode', 'block'],
      ws,
      JSON.stringify({
        tool_name: 'Edit',
        cwd: ws,
        tool_input: { file_path: join(ws, 'specs/broken.canon') },
        tool_response: { success: true },
      }),
    );
    expect(claudeBlock.status).toBe(0);
    const claudeBlockJson = JSON.parse(claudeBlock.stdout) as { decision?: string; reason?: string };
    expect(claudeBlockJson.decision).toBe('block');
    expect(claudeBlockJson.reason).toContain('error[E205]');

    // 8. Claude failed edit (is_error: true / success: false) -> skipped
    const claudeFailed = runCli(
      ['hook', 'post-tool', '--mode', 'block'],
      ws,
      JSON.stringify({
        tool_name: 'Edit',
        cwd: ws,
        tool_input: { file_path: join(ws, 'specs/broken.canon') },
        tool_response: { is_error: true },
      }),
    );
    expect(claudeFailed.status).toBe(0);
    expect(claudeFailed.stdout.trim()).toBe('');

    // 9. Malformed stdin JSON fails open with exit 0
    const badJson = runCli(['hook', 'post-tool'], ws, '{not valid json');
    expect(badJson.status).toBe(0);
  });

  test('.canon/task.canon validation: silent when valid, reports parse errors when invalid', () => {
    const ws = makeTempDir('canon-rc3-post-task-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\n`,
      '.canon/task.canon': `canon task 1.0
task feature "valid task" {
  base: "HEAD"
  scope {
    allow_spec: [+rule core]
    allow_code: ["src/"]
  }
}
`,
      '.canon/bad.task.canon': `canon task 1.0
task feature "broken task" {
  scope { ??? }
}
`,
    });

    const validRes = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Write', cwd: ws, tool_input: { file_path: join(ws, '.canon/task.canon') } }),
    );
    expect(validRes.status).toBe(0);
    expect(validRes.stdout.trim()).toBe('');

    const invalidRes = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Write', cwd: ws, tool_input: { file_path: join(ws, '.canon/bad.task.canon') } }),
    );
    expect(invalidRes.status).toBe(0);
    expect(invalidRes.stdout).toContain('canon check (task):');
  });

  test('multi-fragment area loading + parse-error cascade suppression', () => {
    const ws = makeTempDir('canon-rc3-post-frag-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'specs/shared.canon': `canon 1.0
area shared
pub enum Flag = flag_on | flag_off
`,
      'specs/orders/orders.canon': `canon 1.0
area orders
use shared::Flag
pub rule is_on(f: Flag) -> Bool
  because "Checks flag."
  = f == flag_on
`,
      'specs/orders/orders_extra.canon': `canon 1.0
fragment area orders
pub rule is_off(f: Flag) -> Bool
  because "Uses main fragment rule."
  = not is_on(f)
`,
    });

    // Editing fragment loads sibling orders.canon + transitive dep shared.canon cleanly
    const cleanFrag = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Edit', cwd: ws, tool_input: { file_path: join(ws, 'specs/orders/orders_extra.canon') } }),
    );
    expect(cleanFrag.status).toBe(0);
    expect(cleanFrag.stdout.trim()).toBe('');

    // Breaking syntax in orders_extra.canon suppresses cascading E201/hygiene and reports only E1xx
    writeFiles(ws, {
      'specs/orders/orders_extra.canon': `canon 1.0
fragment area orders
pub rule broken_syntax( -> Bool
`,
    });
    const brokenFrag = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({ tool_name: 'Edit', cwd: ws, tool_input: { file_path: join(ws, 'specs/orders/orders_extra.canon') } }),
    );
    expect(brokenFrag.status).toBe(0);
    const parsed = JSON.parse(brokenFrag.stdout) as { hookSpecificOutput?: { additionalContext?: string } };
    const ctx = parsed.hookSpecificOutput?.additionalContext ?? '';
    expect(ctx).toContain('error[E101]');
    expect(ctx).not.toContain('E201');
    expect(ctx).not.toContain('W5');
  });

  test('monorepo extends = "//" routing and W538 / W532 / W533 firing with [hygiene].deny block promotion', () => {
    const ws = makeTempDir('canon-rc3-post-mono-');
    writeFiles(ws, {
      'canon.toml': `[project]
spec_version = "1.0"

[workspace]
members = ["packages/billing"]

[hygiene]
preset = "full"
deny = ["W538"]

[hook]
post_edit_hygiene = "block"
`,
      'packages/billing/canon.toml': `extends = "//"

[project]
spec_version = "1.0"
specs_dir = "specs"
`,
      'packages/billing/specs/billing.canon': `canon 1.0
area billing

pub enum Mode = fast | safe
pub enum Tier = free | pro

pub rule soup_rule(has_a: Bool, a_ok: Bool, a_match: Bool) -> Bool
  because "Gated booleans for W538."
  = if has_a then (a_ok and a_match) else false

pub grid pick_price(m: Mode, t: Tier) -> Int
  because "Price grid."
{
  | m    | t    | => price |
  | fast | free | => 10    |
  | fast | pro  | => 20    |
  | safe | free | => 5     |
  | safe | pro  | => 15    |
}

example "grid recitation"
  because "Recites all 4 rows with >=6 expects for W533."
{
  expect pick_price(fast, free) == 10
  expect pick_price(fast, pro) == 20
  expect pick_price(safe, free) == 5
  expect pick_price(safe, pro) == 15
  expect pick_price(fast, free) == 10
  expect pick_price(safe, pro) == 15
}

state {
  var total: Int = 0
}

pub action inc() -> Int
  because "Increments total."
{
  state.total := state.total + 1
  return next(state.total)
}

example "mixed pure dump"
  because "Triggers W532 mixed stateful/pure dump."
{
  step a = inc()
  expect a == 1
  expect pick_price(fast, free) == 10
  expect pick_price(fast, pro) == 20
  expect pick_price(safe, free) == 5
  expect pick_price(safe, pro) == 15
  expect pick_price(fast, free) == 10
  expect pick_price(safe, pro) == 15
}
`,
    });

    // Run from workspace root — hook must resolve member canon.toml (with extends = "//") from dirname(editedFile)
    const res = runCli(
      ['hook', 'post-tool'],
      ws,
      JSON.stringify({
        tool_name: 'Edit',
        cwd: ws,
        tool_input: { file_path: join(ws, 'packages/billing/specs/billing.canon') },
        tool_response: { success: true },
      }),
    );
    expect(res.status).toBe(0);
    // Because root [hygiene].deny = ["W538"] and [hook].post_edit_hygiene = "block" are inherited via extends = "//":
    const out = JSON.parse(res.stdout) as { decision?: string; reason?: string };
    expect(out.decision).toBe('block');
    expect(out.reason).toContain('error[W538]');
    expect(out.reason).toContain('warning[W532]');
    expect(out.reason).toContain('warning[W533]');
    expect(out.reason).toContain('canon check (billing):');
  });

  test('canon hook install idempotently merges PreToolUse + PostToolUse, preserves user hooks, and silences task init hint', () => {
    const ws = makeTempDir('canon-rc3-hook-install-');
    writeFiles(ws, {
      'canon.toml': `[project]\nspec_version = "1.0"\nspecs_dir = "specs"\n`,
      'specs/core.canon': `canon 1.0\narea core\npub rule id(x: Int) -> Int because "Id." = x\n`,
      '.claude/settings.json': JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          hooks: {
            PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo custom-pre' }] }],
          },
        },
        null,
        2,
      ),
      '.agents/hooks.json': JSON.stringify(
        {
          'user-lint': {
            PostToolUse: [{ matcher: 'edit_file', hooks: [{ type: 'command', command: 'echo custom-agy' }] }],
          },
        },
        null,
        2,
      ),
    });

    // Before install, canon task init prints one-line hint
    const initBefore = runCli(['task', 'init', 'feature', 'Test hint', '--area', 'core', '--base', 'HEAD'], ws);
    expect(initBefore.status, `${initBefore.stdout}\n${initBefore.stderr}`).toBe(0);
    expect(initBefore.stdout).toContain('canon hook install');

    // First install merges both files while preserving user entries
    const inst1 = runCli(['hook', 'install'], ws);
    expect(inst1.status, `${inst1.stdout}\n${inst1.stderr}`).toBe(0);
    expect(inst1.stdout).toContain('Installed Canon hooks in .claude/settings.json');
    expect(inst1.stdout).toContain('Installed Canon hooks in .agents/hooks.json');

    const claude1 = readFileSync(join(ws, '.claude/settings.json'), 'utf8');
    const agy1 = readFileSync(join(ws, '.agents/hooks.json'), 'utf8');
    expect(claude1).toContain('echo custom-pre');
    expect(claude1).toContain('"permissions"');
    expect(claude1).toContain('canon hook pre-tool');
    expect(claude1).toContain('canon hook post-tool');
    expect(agy1).toContain('echo custom-agy');
    expect(agy1).toContain('canon hook pre-tool --format antigravity');
    expect(agy1).toContain('canon hook post-tool --format antigravity');

    // Second install is 100% idempotent
    const inst2 = runCli(['hook', 'install'], ws);
    expect(inst2.status).toBe(0);
    expect(inst2.stdout).toContain('already installed');
    expect(readFileSync(join(ws, '.claude/settings.json'), 'utf8')).toBe(claude1);
    expect(readFileSync(join(ws, '.agents/hooks.json'), 'utf8')).toBe(agy1);

    // After install, canon task init --force no longer prints the hint
    const initAfter = runCli(['task', 'init', 'feature', 'Test no hint', '--area', 'core', '--base', 'HEAD', '--force'], ws);
    expect(initAfter.status, `${initAfter.stdout}\n${initAfter.stderr}`).toBe(0);
    expect(initAfter.stdout).not.toContain('canon hook install');
    expect(existsSync(join(ws, '.canon/task.canon'))).toBe(true);
  });

  test('formatPostToolDiagnostics preserves summary line under truncation and emits W5xx hint only on first occurrence', () => {
    const mk = (code: DiagnosticCode, line: number, severity: 'error' | 'warning', hint: string): Diagnostic => ({
      code,
      severity,
      file: 'specs/demo.canon',
      span: { start: { line, col: 1, offset: 0 }, end: { line, col: 5, offset: 4 } },
      message: `msg ${line}`,
      hint,
    });
    const diags = [
      mk('W538', 10, 'warning', 'first w538 hint'),
      mk('W538', 20, 'warning', 'second w538 hint'),
      mk('E205', 30, 'error', 'type error hint'),
      ...Array.from({ length: 12 }, (_, i) => mk('W532', 40 + i, 'warning', 'w532 hint')),
    ];
    const fmt = formatPostToolDiagnostics(diags, 'demo', 8);
    expect(fmt).not.toBeNull();
    // Errors first, truncated middle, summary line preserved
    expect(fmt!.text.startsWith('specs/demo.canon:30:1: error[E205] msg 30\n  hint: type error hint\n')).toBe(true);
    expect(fmt!.text.endsWith('canon check (demo): 1 error(s), 14 hygiene warning(s)')).toBe(true);
    expect(fmt!.text).toContain('truncated by canon hook');

    const full = formatPostToolDiagnostics(diags.slice(0, 3), 'demo', 40)!;
    expect(full.text).toContain('  hint: first w538 hint');
    expect(full.text).not.toContain('  hint: second w538 hint');

    // Pure payload & output helper sanity
    const parsed = parsePostToolPayload('{"hookEventName":"PostToolUse","toolCall":{"name":"write_file","args":{"Path":"a.canon"}},"result":"ok"}');
    expect(parsed.ok && parsed.hostFormat === 'antigravity' && !parsed.skip).toBe(true);
    const agyOut = buildPostToolHostOutput({ hostFormat: 'antigravity', mode: 'block', formattedText: 'err', hasErrors: true, originalResult: 'ok' });
    expect(JSON.parse(agyOut.stdout!)).toEqual({ overwriteResult: 'ok\n\n[canon check]\nerr' });
  });
});
