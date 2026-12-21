import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  evaluatePreToolHook,
  formatTaskContract,
  parseTaskContract,
  resolveTaskContract,
  verifyTaskCodeScope,
  verifyTaskSpecDiff,
  type SourceFileInput,
} from '../../src/core/index.ts';
import { checkSpecSources, createMemoProbe, initGitRepo, runCanonCli, withTempWorkspace } from './probe-helpers.ts';

const BASE_HELPER = `canon 0.8

area helper
  owns code "src/helper/"

rule is_positive(x: Int) -> Bool
  because "Positive check."
  = x > 0
`;

const BASE_GATE = `canon 0.8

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

function evalTaskParseCase(c: string): string {
  const fullSrc = `canon task 0.8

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
  switch (c) {
    case 'full_roundtrip': {
      const p1 = parseTaskContract(fullSrc, '.canon/task.canon');
      if (p1.ast === null || p1.diagnostics.length > 0) return 'task_parse_e703';
      const fmt = formatTaskContract(p1.ast);
      const p2 = parseTaskContract(fmt, '.canon/task.canon');
      return p2.ast !== null && p2.diagnostics.length === 0 && formatTaskContract(p2.ast) === fmt ? 'task_parse_ok' : 'task_parse_e703';
    }
    case 'on_binds_roundtrip': {
      const bindsSrc = fullSrc.replace('on spec', 'on binds');
      const p1 = parseTaskContract(bindsSrc, '.canon/task.canon');
      if (p1.ast === null || p1.diagnostics.length > 0) return 'task_parse_e703';
      const fmt = formatTaskContract(p1.ast);
      return fmt.includes('on binds') && parseTaskContract(fmt, '.canon/task.canon').diagnostics.length === 0
        ? 'task_parse_ok'
        : 'task_parse_e703';
    }
    case 'fmt_cli_ok':
      return withTempWorkspace(
        'task-fmt',
        { 'sample.task.canon': 'canon task 0.8\ntask feature "Add gate" { scope { allow_spec: [+rule gate] allow_code: ["src/**"] } }\n' },
        dir =>
          runCanonCli(['fmt', 'sample.task.canon'], { cwd: dir }).status === 0 &&
          runCanonCli(['fmt', '--check', 'sample.task.canon'], { cwd: dir }).status === 0
            ? 'task_parse_ok'
            : 'task_parse_e703',
      );
    case 'bad_version_07':
    case 'bugfix_no_repro':
    case 'refactor_allow_spec':
    case 'refactor_repro':
    case 'bad_decision_id':
    case 'dup_base': {
      const invalidMap: Record<string, string> = {
        bad_version_07: 'canon task 0.7\ntask feature "x" {}',
        bugfix_no_repro: 'canon task 0.8\ntask bugfix "missing repro" { scope { allow_code: ["src/**"] } }',
        refactor_allow_spec: 'canon task 0.8\ntask refactor "bad allow_spec" { scope { allow_spec: [a::b] allow_code: [] } }',
        refactor_repro: 'canon task 0.8\ntask refactor "bad repro" { repro { example a::"x" on spec } }',
        bad_decision_id: 'canon task 0.8\ntask feature "bad decision" { decision: "bad id!" }',
        dup_base: 'canon task 0.8\ntask feature "dup base" { base: "main" base: "dev" }',
      };
      return parseTaskContract(invalidMap[c]!).diagnostics.some(d => d.code === 'E703') ? 'task_parse_e703' : 'task_parse_ok';
    }
    case 'unknown_refs_resolve': {
      const head = checkSpecSources([
        {
          path: 'specs/gate.canon',
          content: 'canon 0.8\narea gate\nowns code "src/gate/"\nrule id_ok(x: Bool) -> Bool because "Id." = x\n',
        },
      ]);
      const bad = parseTaskContract(`canon task 0.8
task feature "Unknown refs" {
  scope { allow_spec: [missing::fn] allow_code: [owns(unknown_area)] }
  expect_diff { must_modify: [gate::nonexistent] must_reuse: [gate::missing_fn] }
  verify { areas: [ghost] }
}`);
      if (bad.ast === null) return 'task_parse_ok';
      const diags = resolveTaskContract(bad.ast, head.program, head.program, DEFAULT_CANON_CONFIG);
      return diags.filter(d => d.code === 'E703').length >= 4 ? 'task_parse_e703' : 'task_parse_ok';
    }
    default:
      throw new Error(`Unknown TaskParseCase "${c}"`);
  }
}

function evalTaskDiffCase(c: string): string {
  const baseProg = checkSpecSources([
    { path: 'specs/helper.canon', content: BASE_HELPER },
    { path: 'specs/gate.canon', content: BASE_GATE },
  ]).program;
  const headOk = checkSpecSources([
    { path: 'specs/helper.canon', content: BASE_HELPER },
    {
      path: 'specs/gate.canon',
      content: BASE_GATE.replace('enum Mode = a | b', 'use helper::is_positive\n\nenum Mode = a | b').replace(
        '= x > 0',
        '= is_positive(x) and x > 1',
      ),
    },
  ]).program;
  const headWeak = checkSpecSources([
    { path: 'specs/helper.canon', content: BASE_HELPER },
    {
      path: 'specs/gate.canon',
      content: BASE_GATE.replace('enum Mode = a | b', 'enum Mode = a | b | c').replaceAll('check_val(1)', 'true'),
    },
  ]).program;

  switch (c) {
    case 'frictionless_use_ok': {
      const t = parseTaskContract(
        'canon task 0.8\ntask feature "Refine" { scope { allow_spec: [gate::check_val] allow_code: [owns(gate)] } expect_diff { must_modify: [gate::check_val] } }',
      ).ast!;
      return verifyTaskSpecDiff(t, baseProg, headOk).diagnostics.length === 0 ? 'task_diff_ok' : 'task_diff_e704_e706';
    }
    case 'weakened_law_example_w307_e705': {
      const t = parseTaskContract(
        'canon task 0.8\ntask feature "Weak" { scope { allow_spec: [gate::Mode] allow_code: [owns(gate)] } }',
      ).ast!;
      return verifyTaskSpecDiff(t, baseProg, headWeak).diagnostics.filter(d => d.code === 'E705').length === 3
        ? 'task_diff_e705'
        : 'task_diff_ok';
    }
    case 'allow_weaken_exempts': {
      const t = parseTaskContract(
        'canon task 0.8\ntask feature "Exempt" { scope { allow_spec: [gate::Mode] allow_code: [owns(gate)] } expect_diff { allow_weaken: [gate::stay_true, gate::"keeps true", gate::decide] } }',
      ).ast!;
      return verifyTaskSpecDiff(t, baseProg, headWeak).diagnostics.length === 0 ? 'task_diff_ok' : 'task_diff_e705';
    }
    case 'disallowed_sym_and_missing_must_e704_e706': {
      const t = parseTaskContract(
        'canon task 0.8\ntask feature "Miss" { scope { allow_spec: [] allow_code: [owns(gate)] } expect_diff { must_modify: [gate::Mode] must_add: [gate::new_rule] } }',
      ).ast!;
      const ds = verifyTaskSpecDiff(t, baseProg, headOk).diagnostics;
      return ds.some(d => d.code === 'E704') && ds.filter(d => d.code === 'E706').length === 2 ? 'task_diff_e704_e706' : 'task_diff_ok';
    }
    case 'code_scope_violation_e704': {
      const t = parseTaskContract(
        'canon task 0.8\ntask feature "Scope" { scope { allow_spec: [gate::check_val] allow_code: [owns(gate)] } }',
      ).ast!;
      const ds = verifyTaskCodeScope(t, ['src/gate/a.ts', 'src/other/b.ts', 'specs/gate.canon'], headOk);
      return ds.length === 1 && ds[0]?.code === 'E704' && ds[0]?.file === 'src/other/b.ts' ? 'task_code_e704' : 'task_diff_ok';
    }
    default:
      throw new Error(`Unknown TaskDiffCase "${c}"`);
  }
}

function evalTaskHookCase(c: string): string {
  const baseFiles: SourceFileInput[] = [{ path: 'specs/gate.canon', content: BASE_GATE }];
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
  const mapTaskHook = (res: ReturnType<typeof evaluatePreToolHook>): string => {
    if (res.allow) return 'hook_allow';
    if (res.code === 'TASK_LOCKED') return 'hook_self_locked';
    if (res.reason?.includes('E705')) return 'hook_weaken_blocked';
    return 'hook_scope_violation';
  };
  switch (c) {
    case 'self_lock_task_file':
      return mapTaskHook(
        evaluatePreToolHook(
          JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '.canon/task.canon', old_string: 'a', new_string: 'b' } }),
          { specUnlocked: true, taskContext: taskCtx },
        ),
      );
    case 'self_lock_canon_toml':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'canon.toml', content: '' } }), {
          specUnlocked: true,
          taskContext: taskCtx,
        }),
      );
    case 'allowed_code_edit':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/gate/impl.ts' } }), { taskContext: taskCtx }),
      );
    case 'disallowed_code_edit':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'src/billing/impl.ts' } }), {
          taskContext: taskCtx,
        }),
      );
    case 'in_memory_allowed_spec_edit':
      return mapTaskHook(
        evaluatePreToolHook(
          JSON.stringify({
            tool_name: 'Edit',
            tool_input: { file_path: 'specs/gate.canon', old_string: '= x > 0', new_string: '= x >= 0' },
          }),
          { specUnlocked: false, taskContext: taskCtx },
        ),
      );
    case 'in_memory_weaken_law_edit':
      return mapTaskHook(
        evaluatePreToolHook(
          JSON.stringify({
            tool_name: 'Edit',
            tool_input: { file_path: 'specs/gate.canon', old_string: '  check_val(1)', new_string: '  true' },
          }),
          { specUnlocked: false, taskContext: taskCtx },
        ),
      );
    case 'target_replacement_allowed':
      return mapTaskHook(
        evaluatePreToolHook(
          JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/gate.canon', Target: '= x > 0', Replacement: '= x >= 0' } }),
          { specUnlocked: false, taskContext: taskCtx },
        ),
      );
    case 'target_replacement_weaken_law':
      return mapTaskHook(
        evaluatePreToolHook(
          JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'specs/gate.canon', Target: 'check_val(1)', Replacement: 'true' } }),
          { specUnlocked: false, taskContext: taskCtx },
        ),
      );
    case 'bash_readonly_ok':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'bun test && canon check --json' } }), {
          taskContext: taskCtx,
        }),
      );
    case 'bash_spec_redir_block':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo x > specs/gate.canon' } }), {
          taskContext: taskCtx,
        }),
      );
    case 'bash_out_of_scope_block':
      return mapTaskHook(
        evaluatePreToolHook(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo x > src/outside.ts' } }), {
          taskContext: taskCtx,
        }),
      );
    default:
      throw new Error(`Unknown TaskHookCase "${c}"`);
  }
}

function evalAlloyLintCase(c: string): string {
  const snippetByCase: Record<string, string> = {
    state_rec_e404: 'rec type Tree depth 3 = leaf | node(Tree, Tree)\nstate { t: Tree = leaf }\n',
    invariant_oracle_only_e404:
      'entity Box bound 2 { var label: String }\nrule hp(s: String) -> Bool because "Prefix." = starts_with(s, "ok")\ninvariant bad_inv because "Oracle op." { exists(b in instances(Box): hp(b.label)) }\n',
    inductive_oracle_only_e404:
      'entity Box bound 2 { var label: String }\nlaw bad_ind [reachable, inductive] because "Oracle op." { all(b in instances(Box): len(b.label) > 0) }\n',
    non_inductive_w413:
      'entity Box bound 2 { var label: String }\nrule hp(s: String) -> Bool because "Prefix." = starts_with(s, "ok")\nlaw sliced [reachable] because "Oracle op." { for any step: all(b in instances(Box): hp(b.label)) }\n',
    pure_law_ok: 'law pure_ok [pure] because "Pure skips Alloy." { contains("abc", "b") and len([1, 2]) == 2 }\n',
    set_comp_bag_sum_ok:
      'entity Box bound 2 { var label: String }\nlaw bag_ok [reachable] because "Alloy ok." { for any step: sum([1 for b in instances(Box) where b.label == "ok"]) >= 0 and len([b for b in instances(Box) where b.label != "no"]) >= 0 }\n',
    set_backed_map_of_ok:
      'enum K = k1 | k2\nrule mk_map(ks: Set<K>) -> Map<K, Bool> because "Set-backed map." = map_of([k -> true for k in ks])\nlaw map_ok [pure] because "Map ok." { size(keys(mk_map({k1}))) == 1 }\n',
  };
  const body = snippetByCase[c];
  if (body === undefined) throw new Error(`Unknown AlloyLintCase "${c}"`);
  const ds = checkSpecSources([{ path: 'specs/alloy_lint.canon', content: `canon 0.8\narea alloy_lint\n${body}` }]).diagnostics;
  if (ds.some(d => d.code === 'E404')) return 'alloy_lint_e404';
  if (ds.some(d => d.code === 'W413')) return 'alloy_lint_w413';
  return 'alloy_lint_clean';
}

function evalTaskV081Case(c: string): boolean {
  switch (c) {
    case 'help_and_init_scaffold': {
      const help = runCanonCli(['task', '--help']);
      if (help.status !== 0 || !help.stdout.includes('canon task 0.8') || !help.stdout.includes('scope {')) return false;
      return withTempWorkspace(
        'v081-init',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
          'specs/filing.canon': 'canon 0.8\narea filing\n  owns code "src/filing/"\nrule is_ready(x: Bool) -> Bool because "Simple." = x\n',
        },
        dir => {
          initGitRepo(dir);
          const initFeat = runCanonCli(['task', 'init', 'feature', 'Close filing holes', '--area', 'filing', '--draft'], { cwd: dir });
          const st = runCanonCli(['task', 'status', '--json'], { cwd: dir });
          const noForce = runCanonCli(['task', 'init', 'refactor', 'Overwrite check'], { cwd: dir });
          const forceRef = runCanonCli(['task', 'init', 'refactor', 'Clean internal', '--area', 'filing', '--force'], { cwd: dir });
          const parsedSt = JSON.parse(st.stdout) as { diagnostics: unknown[]; draft: boolean };
          return (
            initFeat.status === 0 &&
            existsSync(join(dir, '.canon/task.canon')) &&
            st.status === 0 &&
            parsedSt.draft === true &&
            parsedSt.diagnostics.length === 0 &&
            noForce.status === 2 &&
            forceRef.status === 0 &&
            readFileSync(join(dir, '.canon/task.canon'), 'utf8').includes('task refactor "Clean internal"')
          );
        },
      );
    }
    case 'draft_scoped_e305_and_allow_holes': {
      const filingBase = `canon 0.8\narea filing\n  owns code "src/filing/"\nrule untouched_hole(x: Bool) -> Bool because "Untouched." = ?\nrule target_rule(x: Bool) -> Bool because "Target." = ?\n`;
      const taskBase = `canon task 0.8\ntask feature "Close target" {\n  base: "main"\n  scope { allow_spec: [filing::target_rule] allow_code: [owns(filing)] }\n  expect_diff { must_modify: [filing::target_rule] }\n  verify { areas: [filing] draft: true }\n}\n`;
      return withTempWorkspace(
        'v081-draft',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
          'specs/filing.canon': filingBase,
        },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, '.canon/task.canon'), taskBase, 'utf8');
          writeFileSync(join(dir, 'specs/filing.canon'), filingBase.replace('because "Target."', 'because "Still ? hole."'), 'utf8');
          const holeFail = runCanonCli(['task', 'verify', '--json'], { cwd: dir });
          const ds = JSON.parse(holeFail.stdout) as { code: string; hint?: string }[];
          if (holeFail.status !== 1 || !ds.some(d => d.code === 'E305' && d.hint?.includes('filing::target_rule'))) return false;

          writeFileSync(join(dir, '.canon/task.canon'), taskBase.replace('draft: true', 'draft: true\n    allow_holes: true'), 'utf8');
          if (runCanonCli(['task', 'verify', '--json'], { cwd: dir }).status !== 0) return false;

          writeFileSync(join(dir, '.canon/task.canon'), taskBase, 'utf8');
          writeFileSync(
            join(dir, 'specs/filing.canon'),
            filingBase
              .replace('because "Target."', 'because "Concrete."')
              .replace('= ?\n', '= ?\n')
              .replace(/rule target_rule[\s\S]*$/, 'rule target_rule(x: Bool) -> Bool because "Concrete." = x\n'),
            'utf8',
          );
          return runCanonCli(['task', 'verify', '--json'], { cwd: dir }).status === 0;
        },
        true,
      );
    }
    case 'verify_filters_unrelated_w411':
      return withTempWorkspace(
        'v081-w411',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
          'specs/filing.canon': 'canon 0.8\narea filing\n  owns code "src/filing/"\nrule ok_filing(x: Bool) -> Bool because "Ok." = x\n',
          'specs/metior.canon':
            'canon 0.8\narea metior\n  owns code "src/metior/"\n  binds fn ext_id(n: Int) -> Int = "../src/metior/id.ts"::extId\nexample "ex" because "W411." { expect ext_id(1) == 1 }\n',
          'src/metior/id.ts': 'export function extId(n: bigint): bigint { return n; }\n',
        },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(
            join(dir, '.canon/task.canon'),
            'canon task 0.8\ntask refactor "Filing" {\n  base: "main"\n  scope { allow_code: [owns(filing)] }\n  verify { areas: [filing] }\n}\n',
            'utf8',
          );
          const chk = runCanonCli(['check', '--json'], { cwd: dir });
          const ver = runCanonCli(['task', 'verify', '--json'], { cwd: dir });
          const hasW411 = (JSON.parse(chk.stdout) as { code: string; area?: string }[]).some(d => d.code === 'W411' && d.area === 'metior');
          return hasW411 && ver.status === 0 && ver.stdout.trim() === '[]';
        },
        true,
      );
    case 'binds_schema_repro_and_codegen_draft': {
      const buggy =
        'export const StatementSchema = { safeParse(raw: unknown) { return raw !== null && typeof raw === "object" && Array.isArray((raw as { quotes?: unknown }).quotes) ? { success: true as const, data: raw } : { success: false as const, error: { message: "bad" } }; } };\n';
      const fixed =
        'export const StatementSchema = { safeParse(raw: unknown) { const q = raw !== null && typeof raw === "object" ? (raw as { quotes?: unknown }).quotes : undefined; return Array.isArray(q) && q.length > 0 ? { success: true as const, data: raw } : { success: false as const, error: { message: "empty" } }; } };\n';
      const baseSpec =
        'canon 0.8\narea filing\n  owns code "src/filing/"\n  binds schema Statement = "../src/filing/schema.ts"::StatementSchema\n  binds fn statement_schema_ok(s: Statement) -> Bool = "../src/filing/schema.ts"::StatementSchema\nrecord Statement { quotes: List<String> }\nrule draft_stub(x: Bool) -> Bool because "Hole." = ?\n';
      return withTempWorkspace(
        'v081-repro',
        {
          'canon.toml': '[project]\nspecs_dir = "specs"\ngen_dir = ".canon-gen"\ntarget = "typescript"\n',
          'specs/filing.canon': baseSpec,
          'src/filing/schema.ts': buggy,
        },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          const cg = runCanonCli(['codegen', '--draft'], { cwd: dir });
          const barrel = join(dir, '.canon-gen/canon-binds.gen.ts');
          if (cg.status !== 0 || !existsSync(barrel) || !readFileSync(barrel, 'utf8').includes('StatementSchema')) return false;
          writeFileSync(
            join(dir, 'specs/filing.canon'),
            `${baseSpec}\nexample "rejects empty" because "Reg." {\n  let e = Statement { quotes: [] }\n  let v = Statement { quotes: ["ok"] }\n  expect not statement_schema_ok(e) and statement_schema_ok(v)\n}\n`,
            'utf8',
          );
          writeFileSync(
            join(dir, '.canon/task.canon'),
            'canon task 0.8\ntask bugfix "Reject empty" {\n  base: "main"\n  scope { allow_code: [owns(filing)] }\n  repro { example filing::"rejects empty" on binds }\n  verify { areas: [] draft: true }\n}\n',
            'utf8',
          );
          const failHead = runCanonCli(['task', 'verify', '--json'], { cwd: dir });
          if (failHead.status !== 1 || !(JSON.parse(failHead.stdout) as { code: string }[]).some(d => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/filing/schema.ts'), fixed, 'utf8');
          return runCanonCli(['task', 'verify', '--json'], { cwd: dir }).status === 0;
        },
        true,
      );
    }
    default:
      throw new Error(`Unknown TaskV081Case "${c}"`);
  }
}

export const liveTaskParseCase = createMemoProbe(evalTaskParseCase);
export const liveTaskDiffCase = createMemoProbe(evalTaskDiffCase);
export const liveTaskHookCase = createMemoProbe(evalTaskHookCase);
export const liveAlloyLintCase = createMemoProbe(evalAlloyLintCase);
export const liveTaskV081Case = createMemoProbe(evalTaskV081Case);
