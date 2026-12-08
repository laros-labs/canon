import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  checkProgram,
  evaluatePreToolHook,
  formatTaskContract,
  parse,
  parseTaskContract,
  resolveTaskContract,
  verifyTaskCodeScope,
  verifyTaskSpecDiff,
  type SourceFileInput,
} from '../src/core/index.ts';

const ROOT = resolve(import.meta.dir, '..');
const BIN = join(ROOT, 'src/cli/bin.ts');

function runCli(args: string[], opts?: { cwd?: string; stdin?: string; env?: Record<string, string | undefined> }) {
  return spawnSync('bun', [BIN, ...args], {
    cwd: opts?.cwd ?? ROOT,
    input: opts?.stdin,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...(opts?.env ?? {}) },
  });
}

function checkSources(files: readonly SourceFileInput[]) {
  const parsed = files.map((f) => {
    const r = parse(f.content, f.path);
    expect(r.diagnostics).toEqual([]);
    return { file: f.path, ast: r.ast! };
  });
  return checkProgram(parsed);
}

describe('Phase 8A — .task.canon Parser, Formatter & Resolver', () => {
  test('parses, formats idempotently, and formats via canon fmt', () => {
    const src = `canon task 0.8

task bugfix "Reset review when new commit is pushed" {
  base: "origin/main"
  decision: "ADR-042"

  scope {
    allow_spec: [merge_gate::push_commit, +example merge_gate]
    allow_code: [owns(merge_gate), "tests/merge_gate/**"]
  }

  repro {
    -- comment preserved in lexer
    example merge_gate::"pushing blocks merge" on spec
  }

  expect_diff {
    must_modify: [merge_gate::push_commit]
    must_reuse: [tenancy::has_capability]
    preserve_laws: true
    preserve_invariants: true
    preserve_examples: true
    no_wildcard_absorptions: true
    forbid_reimplementation: true
    allow_weaken: []
  }

  verify {
    areas: [merge_gate]
    concurrency: false
  }
}
`;
    const p1 = parseTaskContract(src, '.canon/task.canon');
    expect(p1.diagnostics).toEqual([]);
    expect(p1.ast).not.toBeNull();
    const formatted = formatTaskContract(p1.ast!);
    const p2 = parseTaskContract(formatted, '.canon/task.canon');
    expect(p2.diagnostics).toEqual([]);
    expect(formatTaskContract(p2.ast!)).toBe(formatted);

    // Explicit `on binds` round-trips cleanly
    const bindsSrc = src.replace('on spec', 'on binds');
    const pb1 = parseTaskContract(bindsSrc, '.canon/task.canon');
    expect(pb1.diagnostics).toEqual([]);
    const bFmt = formatTaskContract(pb1.ast!);
    expect(bFmt).toContain('on binds');
    expect(parseTaskContract(bFmt, '.canon/task.canon').diagnostics).toEqual([]);

    const tmp = mkdtempSync(join(tmpdir(), 'canon-task-fmt-'));
    try {
      const fPath = join(tmp, 'sample.task.canon');
      writeFileSync(fPath, 'canon task 0.8\ntask feature "Add gate" { scope { allow_spec: [+rule gate] allow_code: ["src/**"] } }\n', 'utf8');
      const res = runCli(['fmt', 'sample.task.canon'], { cwd: tmp });
      expect(res.status).toBe(0);
      expect(runCli(['fmt', '--check', 'sample.task.canon'], { cwd: tmp }).status).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rejects invalid contracts with E703', () => {
    const cases = [
      'canon task 0.7\ntask feature "x" {}',
      'canon task 0.8\ntask bugfix "missing repro" { scope { allow_code: ["src/**"] } }',
      'canon task 0.8\ntask refactor "bad allow_spec" { scope { allow_spec: [a::b] allow_code: [] } }',
      'canon task 0.8\ntask refactor "bad repro" { repro { example a::"x" on spec } }',
      'canon task 0.8\ntask feature "bad decision" { decision: "bad id!" }',
      'canon task 0.8\ntask feature "dup base" { base: "main" base: "dev" }',
    ];
    for (const c of cases) {
      const r = parseTaskContract(c);
      expect(r.diagnostics.some((d) => d.code === 'E703')).toBe(true);
    }

    const head = checkSources([{ path: 'specs/gate.canon', content: 'canon 0.6\narea gate\nowns code "src/gate/"\nrule id_ok(x: Bool) -> Bool because "Id." = x\n' }]);
    const badRes = parseTaskContract(`canon task 0.8
task feature "Unknown refs" {
  scope { allow_spec: [missing::fn] allow_code: [owns(unknown_area)] }
  expect_diff { must_modify: [gate::nonexistent] must_reuse: [gate::missing_fn] }
  verify { areas: [ghost] }
}`);
    expect(badRes.ast).not.toBeNull();
    const resDiags = resolveTaskContract(badRes.ast!, head.program, head.program, DEFAULT_CANON_CONFIG);
    expect(resDiags.filter((d) => d.code === 'E703').length).toBeGreaterThanOrEqual(4);
  });
});

describe('Phase 8B — Spec/Code Scope, Anti-Weakening & Live Hook Firewall', () => {
  const baseSpec = `canon 0.6

area helper
  owns code "src/helper/"

rule is_positive(x: Int) -> Bool
  because "Positive check."
  = x > 0
`;
  const baseGate = `canon 0.6

area gate
  owns code "src/gate/"

enum Mode = a | b

grid decide(m: Mode) -> Bool
  because "Decision."
{
  | m | => out |
  | a | => true |
  | _ | => false |
}

rule check_val(x: Int) -> Bool
  because "Check."
  = x > 0

law stay_true [pure]
  because "Pure law."
{
  check_val(1)
}

example "keeps true"
  because "Existing example."
{
  expect check_val(1)
}
`;

  test('enforces E704, E705 (including W307 promotion & allow_weaken), E706, and frictionless use imports', () => {
    const baseProg = checkSources([
      { path: 'specs/helper.canon', content: baseSpec },
      { path: 'specs/gate.canon', content: baseGate },
    ]).program;

    // 1. Frictionless `use helper::is_positive` in area with allowed edit + must_modify works with 0 errors
    const headOk = checkSources([
      { path: 'specs/helper.canon', content: baseSpec },
      {
        path: 'specs/gate.canon',
        content: baseGate.replace('enum Mode = a | b', 'use helper::is_positive\n\nenum Mode = a | b')
          .replace('= x > 0', '= is_positive(x) and x > 1'),
      },
    ]);
    const taskOk = parseTaskContract(`canon task 0.8
task feature "Refine check_val" {
  scope { allow_spec: [gate::check_val] allow_code: [owns(gate)] }
  expect_diff { must_modify: [gate::check_val] }
}`).ast!;
    expect(verifyTaskSpecDiff(taskOk, baseProg, headOk.program).diagnostics).toEqual([]);

    // 2. Weakening law/example -> E705; W307 wildcard absorption -> E705; allow_weaken exempts
    const headWeak = checkSources([
      { path: 'specs/helper.canon', content: baseSpec },
      {
        path: 'specs/gate.canon',
        content: baseGate
          .replace('enum Mode = a | b', 'enum Mode = a | b | c')
          .replaceAll('check_val(1)', 'true'),
      },
    ]);
    const taskStrict = parseTaskContract(`canon task 0.8
task feature "Add variant without updating grid" {
  scope { allow_spec: [gate::Mode] allow_code: [owns(gate)] }
}`).ast!;
    const strictDiags = verifyTaskSpecDiff(taskStrict, baseProg, headWeak.program).diagnostics;
    expect(strictDiags.filter((d) => d.code === 'E705').length).toBe(3);

    const taskExempt = parseTaskContract(`canon task 0.8
task feature "Explicitly allow weakening" {
  scope { allow_spec: [gate::Mode] allow_code: [owns(gate)] }
  expect_diff { allow_weaken: [gate::stay_true, gate::"keeps true", gate::decide] }
}`).ast!;
    expect(verifyTaskSpecDiff(taskExempt, baseProg, headWeak.program).diagnostics).toEqual([]);

    // 3. Disallowed symbol change (E704) & missing must_modify / must_add (E706)
    const taskMissing = parseTaskContract(`canon task 0.8
task feature "Expect add" {
  scope { allow_spec: [] allow_code: [owns(gate)] }
  expect_diff { must_modify: [gate::Mode] must_add: [gate::new_rule] }
}`).ast!;
    const missDiags = verifyTaskSpecDiff(taskMissing, baseProg, headOk.program).diagnostics;
    expect(missDiags.some((d) => d.code === 'E704')).toBe(true);
    expect(missDiags.filter((d) => d.code === 'E706').length).toBe(2);

    // 4. verifyTaskCodeScope
    const codeDiags = verifyTaskCodeScope(taskOk, ['src/gate/a.ts', 'src/other/b.ts', 'specs/gate.canon'], headOk.program);
    expect(codeDiags.map((d) => [d.code, d.file])).toEqual([['E704', 'src/other/b.ts']]);
  });

  test('canon hook pre-tool enforces self-locks, allow_code, Bash locks, and in-memory spec AST diff', () => {
    const baseFiles: SourceFileInput[] = [{ path: 'specs/gate.canon', content: baseGate }];
    const contract = parseTaskContract(`canon task 0.8
task bugfix "Fix check_val" {
  scope { allow_spec: [gate::check_val] allow_code: [owns(gate), "tests/gate/**"] }
  repro { example gate::"keeps true" on spec }
}`).ast!;

    const taskCtx = {
      taskFile: '.canon/task.canon',
      contract,
      config: DEFAULT_CANON_CONFIG,
      baseSpecFiles: baseFiles,
      headSpecFiles: baseFiles,
    };

    // Self-protection overrides even specUnlocked=true
    const selfLock = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '.canon/task.canon', old_string: 'a', new_string: 'b' } }),
      { specUnlocked: true, taskContext: taskCtx },
    );
    expect(selfLock.allow).toBe(false);
    expect(selfLock.code).toBe('TASK_LOCKED');

    const tomlLock = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'canon.toml', content: '' } }),
      { specUnlocked: true, taskContext: taskCtx },
    );
    expect(tomlLock.allow).toBe(false);
    expect(tomlLock.code).toBe('TASK_LOCKED');

    // Allowed code edit passes; out-of-scope code edit blocks
    expect(evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/gate/impl.ts' } }),
      { taskContext: taskCtx },
    ).allow).toBe(true);
    const badCode = evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/billing/impl.ts' } }),
      { taskContext: taskCtx },
    );
    expect(badCode.allow).toBe(false);
    expect(badCode.code).toBe('TASK_SCOPE_VIOLATION');

    // In-memory spec Edit: allowed symbol edit passes WITHOUT specUnlocked!
    const okSpecEdit = evaluatePreToolHook(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'specs/gate.canon', old_string: '= x > 0', new_string: '= x >= 0' },
      }),
      { specUnlocked: false, taskContext: taskCtx },
    );
    expect(okSpecEdit.allow).toBe(true);

    // In-memory spec Edit: weakening existing law blocks with exit-2 reason!
    const badLawEdit = evaluatePreToolHook(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'specs/gate.canon', old_string: '  check_val(1)', new_string: '  true' },
      }),
      { specUnlocked: false, taskContext: taskCtx },
    );
    expect(badLawEdit.allow).toBe(false);
    expect(badLawEdit.reason).toContain('E705');

    // In-memory spec Edit: Target/Replacement payload (edit_file style, replace-all) also works cleanly
    const targetEditOk = evaluatePreToolHook(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'specs/gate.canon', Target: '= x > 0', Replacement: '= x >= 0' },
      }),
      { specUnlocked: false, taskContext: taskCtx },
    );
    expect(targetEditOk.allow).toBe(true);
    const targetLawBad = evaluatePreToolHook(
      JSON.stringify({
        tool_name: 'Edit',
        tool_input: { file_path: 'specs/gate.canon', Target: 'check_val(1)', Replacement: 'true' },
      }),
      { specUnlocked: false, taskContext: taskCtx },
    );
    expect(targetLawBad.allow).toBe(false);
    expect(targetLawBad.reason).toContain('E705');

    // Bash: allows read-only/test commands; blocks mutating specs/** and out-of-scope writes
    expect(evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'bun test && canon check --json' } }),
      { taskContext: taskCtx },
    ).allow).toBe(true);
    expect(evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo x > specs/gate.canon' } }),
      { taskContext: taskCtx },
    ).allow).toBe(false);
    expect(evaluatePreToolHook(
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo x > src/outside.ts' } }),
      { taskContext: taskCtx },
    ).allow).toBe(false);
  });
});

describe('Phase 8D — Static Alloy-Subset Pre-Linter (W413 / E404)', () => {
  test('emits E404 on state rec and inductive/invariant oracle-only, W413 on non-inductive, 0 on pure/set-comp', () => {
    const res = checkSources([{
      path: 'specs/alloy_lint.canon',
      content: `canon 0.6

area alloy_lint

rec type Tree depth 3 = leaf | node(Tree, Tree)

entity Box bound 2 {
  var label: String
}

state {
  tree_state: Tree = leaf
}

rule helper_has_prefix(s: String) -> Bool
  because "Calls Oracle-only string op."
  = starts_with(s, "ok")

invariant bad_inv
  because "Uses Oracle-only string op in invariant."
  { exists(b in instances(Box): helper_has_prefix(b.label)) }

law bad_inductive [reachable, inductive]
  because "Uses Oracle-only len on String."
  { all(b in instances(Box): len(b.label) > 0) }

law sliced_law [reachable]
  because "Non-inductive law using Oracle-only op gets W413."
  { for any step: all(b in instances(Box): helper_has_prefix(b.label)) }

law pure_ok [pure]
  because "Pure laws never go to Alloy."
  { contains("abc", "b") and len([1, 2]) == 2 }

law eq_and_bag_sum_ok [reachable]
  because "String equality and set-backed sum/len comprehensions are Alloy-supported."
  {
    for any step:
      sum([1 for b in instances(Box) where b.label == "ok"]) >= 0 and len([b for b in instances(Box) where b.label != "no"]) >= 0
  }
`,
    }]);

    const codes = res.diagnostics.map((d) => [d.code, d.severity, d.message]);
    expect(codes.filter(([c]) => c === 'E404').length).toBe(3); // state rec + bad_inv + bad_inductive
    expect(codes.filter(([c]) => c === 'W413').length).toBe(1); // sliced_law only
    expect(res.diagnostics.some((d) => d.message.includes('pure_ok'))).toBe(false);
    expect(res.diagnostics.some((d) => d.message.includes('eq_and_bag_sum_ok'))).toBe(false);
  });
});
