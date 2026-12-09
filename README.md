# @laros/canon

[GitHub](https://github.com/laros-labs/canon) · [npm](https://www.npmjs.com/package/@laros/canon) · [Language Specification](https://github.com/laros-labs/canon/blob/main/DESIGN.md)

`@laros-labs/canon` (`@laros/canon` on npm) is a typed, executable specification language and verification toolchain for human-and-agent software engineering.

Prose specifications drift from code and hide missing cases behind ambiguous English. Hand-written tests check individual paths without proving that a decision table covers every combination or that state transitions preserve domain invariants. In `@laros-labs/canon`, `.canon` files are the single authored source of truth: the compiler verifies exhaustiveness, disjointness, area boundaries, and concrete examples at check time, then emits executable **TypeScript** ([`fast-check`](https://fast-check.dev/), Zod/Standard Schema, `ts.TypeChecker` boundaries) or **Python 3.12+** ([`hypothesis`](https://hypothesis.readthedocs.io/), Pydantic v2, stdlib `ast` boundaries) oracles — or feeds custom target-language emitters.

```sh
npm install -D @laros/canon
```

## Quick example: pull-request merge gate

Here is a runnable GitHub-style branch-protection specification in [`examples/merge_gate.canon`](https://github.com/laros-labs/canon/blob/main/examples/merge_gate.canon) — combining a total decision `grid` with stateful pull-request transitions, a reachability `law`, and a compile-time `example` (`canon 0.6` is the specification dialect version header):

```canon
canon 0.6

area merge_gate

enum PullState = open | merged | closed
  partition Lifecycle {
    ActivePull = open,
    TerminalPull = merged | closed,
  }

enum ChecksState = pending | passing | failing

enum ReviewState = unreviewed | approved | changes_requested
  subset SubmittedVerdict = approved | changes_requested

enum MergeRefusal = checks_not_passing | approval_required

atom CommitSha bound 3

entity PullRequest bound 3 {
  var head: CommitSha
  var status: PullState
  var checks: ChecksState
  var review: ReviewState
}

grid merge_decision(checks: ChecksState, review: ReviewState) -> Result<Unit, MergeRefusal>
  because "Merging requires both a passing CI run on the current commit and an active approval."
{
  | checks  | review            | => decision                |
  | passing | approved          | => ok(unit)                |
  | passing | unreviewed        | => err(approval_required)  |
  | passing | changes_requested | => err(approval_required)  |
  | pending | _                 | => err(checks_not_passing) |
  | failing | _                 | => err(checks_not_passing) |
}

action open_pr(commit: CommitSha) -> PullRequest
  because "Opening a pull request starts in open state awaiting checks and review."
{
  let pr = create PullRequest {
    head: commit,
    status: open,
    checks: pending,
    review: unreviewed,
  }
  return pr
}

action record_checks(pr: PullRequest, outcome: ChecksState)
  because "CI updates the check status for an open pull request."
{
  requires pr.status == open
  pr.checks := outcome
}

action submit_review(pr: PullRequest, verdict: SubmittedVerdict)
  because "A reviewer approves or requests changes on an open pull request."
{
  requires pr.status == open
  pr.review := verdict
}

action push_commit(pr: PullRequest, next_commit: CommitSha)
  because "Pushing a new commit invalidates prior check runs and stale approvals."
{
  requires pr.status == open and pr.head != next_commit
  pr.head := next_commit
  pr.checks := pending
  pr.review := unreviewed
}

action merge_pr(pr: PullRequest) -> CommitSha ! MergeRefusal
  because "Merges an open pull request only when merge_decision permits it."
{
  requires pr.status == open
  let gate = merge_decision(pr.checks, pr.review)
  refuse when gate == err(checks_not_passing) => checks_not_passing
  refuse when gate == err(approval_required) => approval_required
  pr.status := merged
  return pr.head
}

action close_pr(pr: PullRequest)
  because "Closing an open pull request abandons it without merging."
{
  requires pr.status == open
  pr.status := closed
}

law merged_commit_is_immutable [reachable]
  because "Once a pull request merges, its status and merged commit never change."
{
  for any step, pr: PullRequest:
    pr.status == merged implies (@stays_live: next(live(pr)) and @stays_merged: next(pr.status) == merged and @head_locked: next(pr.head) == pr.head)
}

example "new commit after approval blocks merge until re-approved"
  because "Pushing a commit resets review and CI status so stale approvals cannot merge untested code."
{
  given c1: CommitSha
  given c2: CommitSha
  step pr = open_pr(c1)
  step record_checks(pr, passing)
  step submit_review(pr, approved)
  step push_commit(pr, c2)
  step record_checks(pr, passing)
  step err(reason) = merge_pr(pr)
  expect reason == approval_required
}
```

Check formatting, types, decision coverage, reachability, and inline examples, then emit executable TypeScript and Python oracles:

```sh
npx canon fmt --check examples/merge_gate.canon
npx canon check examples/merge_gate.canon
npx canon codegen --target ts --target python --out-dir ./generated examples/merge_gate.canon
```

If someone removes a row from `merge_decision` or adds an overlapping pattern, `canon check` fails immediately (`E302` / `E303`) and prints the exact `(ChecksState, ReviewState)` combination left uncovered or ambiguous:

```text
examples/merge_gate.canon:27:6: error E302: Grid "merge_decision" does not cover all domain combinations; missing: (checks = failing, review = _).
  27 | grid merge_decision(checks: ChecksState, review: ReviewState) -> Result<Unit, MergeRefusal>
     |      ^^^^^^^^^^^^^^
```

## What `@laros-labs/canon` checks and generates

| Capability | What the compiler enforces |
| --- | --- |
| **Algebraic & refined types** | Finite `lattice` orderings, `enum` declarations with `subset` and exhaustive/disjoint `partition` checks (`E206`, `E207`), `record`s, tagged unions, tuples, generic/recursive types, `Timestamp`/`Duration`/`opaque`, inline subsets (`Method in {get, head}`), bounded `Int`/`String`/`List` constraints, and `where` predicate refinements over `self`. |
| **Decision grids & rules** | Symbolic Maranget + finite decision verification across `grid`, `rule`, and `match`: flags missing domain cases (`E302`), overlapping unordered `when` clauses (`E303`), and dead clauses or grid rows (`E304`) with concrete witness inputs. Supports `?("...")` open-question holes in `--draft` mode (`E305` otherwise). |
| **Area boundaries, purity & repo hygiene** | Enforces `PascalCase` types and `snake_case` callables/fields (`E108`), `because "..." ["decision_id"]` rationale/provenance strings (`E217`), `imports only` & read-only `reads` cross-area visibility (`E504`), `owns enum` foreign branching (`E505`), `[boundaries]` (`siblings_isolated`, `only_in`, `banned_calls`), `[hygiene]` line caps (`W514`) & AST skeleton clones (`W515`), immutable `static` entity fields (`E211`), cross-area mutation bans (`E216`), non-recursive rule graphs (`E210`), and pure vs state-reading contexts (`E212`). |
| **Stateful semantics & examples** | Bounded `atom` (`assume` solver) and `entity` pools (`create`, `create_each`, `destroy`, `choose`, `instances(T)`, `live(x)`), `state` singletons, `query`/`check`/`effect` helpers, `requires` preconditions, transactional `refuse when` rollbacks, dangling-handle and refinement checks (`E407`), compile-time `example` execution (`E401`, `E402`), and bounded BFS dead-action detection (`E405`). |
| **TS & Python oracles + live `canon test`** | Emits strict TypeScript (`<area>.oracle.gen.ts` with `fast-check`, `<gen_dir>/canon-binds.gen.ts`) or Python 3.12+ (`<area>_oracle_gen.py` with `hypothesis`) executables containing rule/grid/query functions, `create_initial_state`/`createInitialState`, `step_action`/`stepAction`, and `[reachable]`/`[pure]`/`[any]` laws; `canon test` verifies bound schemas (Zod/Standard Schema or Pydantic/`Enum`), functions, `SpecAdapter`s with shrunk witnesses, twin adapters, concurrency linearizability, and JSON witnesses. |
| **Task contracts & live firewall (`v0.8`)** | Enforces `.canon/task.canon` contracts (`bugfix` \| `feature` \| `refactor`) across `canon task` and `canon hook pre-tool`: symbol-level `scope.allow_spec` & `scope.allow_code` (`E704`), anti-weakening & promoted `W307` (`E705`), Hoogle reuse briefs & `must_reuse` (`E706`), red-to-green `repro` (`on spec` / `on binds` / `on adapter`, `E707`/`E708`), anti-reimplementation (`E709`/`W515`), and scoped `E305` enforcement inside modified/added symbols even in `--draft` mode. |
| **Pluggable target emitters** | Built-in targets `@laros/canon/targets/ts` (`ts`) and `@laros/canon/targets/python` (`python`), plus custom `CanonEmitter` modules loaded via API or `--emitter <module>` for any language (Rust, Go, SQL) from the checked `ProgramEnv`. |

See [`examples/payments.canon`](https://github.com/laros-labs/canon/blob/main/examples/payments.canon) and [`examples/routing.canon`](https://github.com/laros-labs/canon/blob/main/examples/routing.canon) for additional complete specifications covering idempotent authorization holds, pool scheduling priority rules, `[any]` multi-state laws, and text-perturbation sweeps.

### Catching real bugs with `canon test`

Running differential `SpecAdapter` tests in `target = "python"` against a real production rate-limiting library (`alisaifee/limits`, backing `Flask-Limiter` and `slowapi`) immediately flagged four unreported bugs — automatically shrinking multi-step fuzz runs to minimal 2-to-3-call counterexamples such as a rejected `FixedWindowRateLimiter.hit(cost > 1)` draining quota:

```text
specs/fixed_window.canon:4:3: error E506: Run 2 step 2: Adapter 'memory' outcome mismatch on 'check_test': expected {'action': 'check_test', 'result': True}, got {'action': 'check_test', 'result': False}. (witness=[{'action': 'hit', 'args': {'cost': 6}}, {'action': 'check_test', 'args': {'cost': 2}}])
specs/moving_window.canon:4:3: error E506: Run 5 step 10: Adapter 'memory' outcome mismatch on 'stats': expected {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': True}}, got {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': False}}. (witness=[{'action': 'hit', 'args': {'cost': 2}}, {'action': 'advance_clock', 'args': {'dt_ms': 1723}}, {'action': 'stats', 'args': {}}])
```

## CLI usage

```text
canon check [--json] [--draft] [--config <path>] [<files...>]
canon test [--json] [--draft] [--area <name>]... [--adapter <id>]... [--all] [--runs <n>] [--seed <n>] [--concurrency] [--replay-witnesses <dir>] [--config <path>] [<files...>]
canon task <init|status|context|verify|finish> [--json] [--draft] [--all] [--task <path>] [--config <path>]
canon fmt [--check] [--config <path>] [<files...>]
canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [--draft] [<files...>]
canon diff [<base_ref>] [--json] [--strict] [--config <path>]
canon hook pre-tool [--config <path>] [--decision <id>]
canon --version
```

- **`canon check`** parses, resolves cross-area imports, typechecks, verifies decision completeness and disjointness, runs bounded dead-action checks, executes every `example` block, runs target-plugin boundary and hygiene rules (`[boundaries]`, `[hygiene]`, `owns code`, `owns enum`), checks `binds` TypeScript or Python signatures, and optionally pipes to `[governance].verify_cmd`. When `<files...>` is omitted, it discovers `.canon` files under `project.specs_dir` (default `specs`); single-file runs under `canon.toml` automatically load transitive `use`/`reads` dependencies. Pass `--config <path>` to select an explicit `canon.toml`, `--draft` to allow `?("open question")` outcomes, or `--json` for machine-readable diagnostics (`{ code, severity, area, file, span, message, because?, hint? }`).
- **`canon test`** runs `canon check`, emits TypeScript (`<area>.oracle.gen.ts`, `<gen_dir>/canon-binds.gen.ts`) or Python (`<area>_oracle_gen.py`) oracles into `project.gen_dir`, and executes runtime conformance against bound `binds schema`, `binds fn`, and `SpecAdapter` implementations (scoping to matching areas when `--adapter <id>` is passed unless `--all` is given, deterministic `--seed` defaulting to `verification.fc_seed` or `42`, plus `--area`, `--concurrency`, and `--replay-witnesses <dir>`).
- **`canon task`** manages `.canon/task.canon` contracts (`init` scaffolds `.canon/task.canon`; `status` inspects diffs/gates; `context` prints a focused type-directed Hoogle Reuse Brief or `--all` for every verified area; `verify` runs scope, anti-weakening, `must_reuse`, `E709` anti-reimplementation, red-to-green `repro`, `canon check`, and `canon test` across `verify.areas`; `finish` verifies, removes `.canon/task.canon`, and prints `Canon-Task:` commit trailers). Pass `canon task --help` to print the full `.canon/task.canon` reference template. Under `--draft` or `verify { draft: true }`, `?` holes in untouched declarations are ignored while holes inside modified/scoped symbols still fail with `E305` (unless `verify { allow_holes: true }` is set), and non-error warnings outside task-relevant areas (such as unrelated `W411`s) are filtered.
- **`canon fmt`** formats `.canon` files canonically (2-space indentation, aligned `grid` pipe columns, sorted imports, normalized `because` decision tags, preserved comments) and validates every input file in memory before writing to disk. When `<files...>` is omitted, it auto-discovers `.canon` files under `project.specs_dir` (respecting `--config <path>`). Pass `--check` in CI to exit `1` on unformatted files.
- **`canon codegen`** runs verification and emits target files into `--out-dir` (default `.`, or auto-discovers `project.specs_dir` when `<files...>` is omitted; pass `--draft` when emitting from specs with `?` holes). Built-in targets `ts` (aliases `typescript`, `ts-oracle`) and `python` (aliases `py`, `py-oracle`) emit `<area>.oracle.gen.ts` + `<gen_dir>/canon-binds.gen.ts` and `<area>_oracle_gen.py` respectively. Load external emitters with `--emitter ./my-emitter.mjs`, inspect registered targets with `--list-targets`, and pass `--config <path>` to use a custom `canon.toml`.
- **`canon diff`** compares `<base_ref>` (default `origin/main`) against the working tree at the checked AST and expanded finite-grid level (`changed_symbols`, `grid_flips`, `old_decisions`/`new_decisions`, `wildcard_absorptions`, and target `code_surface`). Changes to area header clauses and `use` imports appear as `area_header` entries in `changed_symbols`. Pass `--json` for structured output, `--config <path>` for a custom manifest, and `--strict` to fail with exit `1` on parse/type errors, missing decision citations (when `governance.require_decisions` is enabled), or `[governance].verify_cmd` rejections (`E701`).
- **`canon hook pre-tool`** reads agent `PreToolUse` JSON on stdin (`Edit`/`Write`/`Bash`) and exits `2` with a stderr explanation (truncated at `governance.max_hook_output_lines`, default `40`) enforcing read-only spec locks (or live in-memory `scope` / `expect_diff` diffing when `.canon/task.canon` is active) and blocking `git commit --no-verify` / `-n`.

Exit codes: `0` on success, `1` on specification/verification/test/strict-diff failures or unformatted files (`fmt --check`), `2` on CLI usage, I/O, syntax errors in `fmt`, or blocked `hook pre-tool` calls, and `3` on unexpected `canon test` runtime crashes.

> **Dependencies, Python & `knip` integration:** `@laros/canon` bundles `fast-check` and its own `typescript@^5.8.0` compiler dependency, so TypeScript 7 (`tsgo`) workspaces can run `@laros/canon` without downgrading their project compiler. Both `canon codegen --target ts` and `canon test` emit `<gen_dir>/canon-binds.gen.ts` re-exporting bound TS endpoints — include that file in your `knip` `entry` array so exports used solely by `.canon` specs stay live. For `target = "python"`, `@laros/canon/targets/python` adds zero npm dependencies and drives your Python `>= 3.12` environment (`hypothesis` and optional `pydantic` for `binds schema`) discovered via `[targets.python].python`, `CANON_PYTHON`, or `.venv`.

### Task contracts (`.canon/task.canon`)

Scaffold one with `canon task init feature "Short title" --area <name> --draft`, or inspect `canon task --help`:

```canon
canon task 0.8

task bugfix "Close filing edge cases" {
  base: "origin/main"
  decision: "ADR-042"

  scope {
    allow_spec: [+rule filing, filing::area_header, filing::normalize_claim]
    allow_code: [owns(filing), "tests/"]
  }

  repro {
    example filing::"reproduces edge case" on spec
    example filing::"schema rejects empty quotes" on binds
  }

  expect_diff {
    must_modify: [filing::normalize_claim]
    must_reuse: [shared::format_claim_id]
    preserve_laws: true
    preserve_invariants: true
    preserve_examples: true
    no_wildcard_absorptions: true
    forbid_reimplementation: true
    allow_weaken: []
  }

  verify {
    areas: [filing]
    concurrency: false
    draft: true
  }
}
```

### Project manifest (`canon.toml`)

`canon.toml` at the workspace root (or passed via `--config <path>`) configures workspace paths, verification limits, target boundaries, hygiene, and optional governance:

- **`[project]`**: `spec_version`, `specs_dir` (`"specs"`), `gen_dir` (`"tests/.canon-gen"`), `target` (`"typescript"` \| `"python"` \| custom id), `locales`.
- **`[targets.typescript]`**: `tsconfig` (`"tsconfig.json"` or list of paths), `test_runner` (`"bun"` \| `"vitest"` \| `"node"`).
- **`[targets.python]`**: `python` (path to Python `>= 3.12` executable), `test_runner` (`"pytest"` \| `"unittest"`).
- **`[code_areas]`**: Maps code-only area names to source folder lists for `imports code` boundary checking.
- **`[verification]`**: `default_bound`, `alloy_steps`, `alloy_int_bitwidth`, `alloy_jar`, `alloy_solver`, `z3_timeout_ms`, `fc_runs`, `fc_max_steps`, `fc_seed` (default `42`), `max_parallel_slots`, and `[verification.adapters.<name>]`.
- **`[boundaries]`**: Target-checked import and call rules — `siblings_isolated` (`E511`), `only_in = [{ packages, folders }]` (`E512`), and `banned_calls = [{ folders, patterns }]` (`E513`).
- **`[hygiene]`**: `max_code_lines`, `max_test_lines`, `test_patterns` (`W514`), `min_clone_nodes`, `clone_allowlist` (`W515`), and `scan_secrets`.
- **`[governance]`**: Optional plugin seam (`enabled` defaults to `false` when `[governance]` is omitted, or `true` when `[governance]` is present unless `enabled = false`), `require_decisions`, `verify_cmd`, and `max_hook_output_lines` (CLI default `40`).

## Programmatic API

`@laros/canon` ships ES modules and TypeScript declarations for Node.js (`>= 22.0.0`) and Bun. Target compilers live under modular subpath exports (`@laros/canon/targets/ts` and `@laros/canon/targets/python`) so `@laros/canon` core stays target-agnostic.

### Parse, check, format, and emit

```ts
import { checkProgram, emitProgram, EmitterRegistry, format, parse } from '@laros/canon';
import { pythonOracleEmitter } from '@laros/canon/targets/python';
import { tsOracleEmitter } from '@laros/canon/targets/ts';

const source = `
canon 0.6

area rbac

lattice Role = viewer < editor < admin

enum Permission = read | write | manage_members

grid granted_permissions(role: Role) -> Set<Permission>
  because "Roles inherit permissions monotonically along the Role lattice."
{
  | role   | => permissions                   |
  | viewer | => {read}                        |
  | editor | => {read, write}                 |
  | admin  | => {read, write, manage_members} |
}
`;

const parsed = parse(source, 'rbac.canon');
if (parsed.ast === null || parsed.diagnostics.length > 0) {
  throw new Error('Syntax error');
}

const canonicalSource = format(parsed.ast);
const checked = checkProgram([{ file: 'rbac.canon', ast: parsed.ast }], { draft: false });

if (checked.diagnostics.some((d) => d.severity === 'error')) {
  console.error(checked.diagnostics);
} else {
  const registry = new EmitterRegistry()
    .register(tsOracleEmitter)
    .register(pythonOracleEmitter);
  const outputs = emitProgram(checked.program, { registry, targets: ['ts', 'python'] });
  for (const target of outputs) {
    for (const file of target.files) {
      console.log(target.targetId, file.path, file.content.length);
    }
  }
}
```

### Write a custom target emitter

Any module exporting `default`, `emitter`, `emitters`, or `registerEmitters(registry)` can be passed to `canon codegen --emitter ./rust-emitter.mjs` or registered programmatically:

```ts
import {
  emitProgram,
  EmitterRegistry,
  type CanonEmitter,
} from '@laros/canon';

export const rustTypesEmitter: CanonEmitter = {
  id: 'rust-types',
  aliases: ['rs'],
  description: 'Emit Rust enum stubs from checked canon areas',
  emitArea({ area }) {
    const lines: string[] = [`// Generated from area ${area.areaName}`];
    for (const [name, entry] of area.types) {
      if (entry.area === area.areaName && entry.decl.kind === 'EnumDecl') {
        const variants = entry.decl.variants.map((v) => `    ${v.name},`).join('\n');
        lines.push(`#[derive(Debug, Clone, Copy, PartialEq, Eq)]\npub enum ${name} {\n${variants}\n}`);
      }
    }
    return [{ path: `${area.areaName}.rs`, content: `${lines.join('\n\n')}\n` }];
  },
};

// Programmatic registration:
const registry = new EmitterRegistry().register(rustTypesEmitter);
// emitProgram(checked.program, { registry, targets: ['rust-types'] });
```

### Invoke the CLI runner or target plugins programmatically

```ts
import { main } from '@laros/canon/cli';
import { pythonTargetPlugin } from '@laros/canon/targets/python';
import { createDefaultTargetRegistry } from '@laros/canon/targets/ts';

const targets = createDefaultTargetRegistry().register(pythonTargetPlugin);
const exitCode = await main(['check', '--json', 'examples/merge_gate.canon']);
```

`@laros/canon/targets/ts` exports `tsTargetPlugin`, `tsOracleEmitter`, `createDefaultTargetRegistry`, `analyzeTsBoundaries`, `analyzeTsHygiene`, `analyzeTsCodeSurface`, and `analyzeTsReuse`. `@laros/canon/targets/python` exports `pythonTargetPlugin`, `pythonOracleEmitter`, `createPythonTargetRegistry`, `analyzePythonBoundaries`, `analyzePythonHygiene`, `analyzePythonCodeSurface`, and `analyzePythonReuse`.

## Full language & compiler specification

See [`DESIGN.md`](https://github.com/laros-labs/canon/blob/main/DESIGN.md) for the complete `@laros-labs/canon` (`canon 0.6`) specification, including the project manifest and `E1xx`–`E7xx` diagnostic catalogue (§1), formal EBNF grammar (§3), built-in types, refinements, canonical ordering, and `div`/`mod` arithmetic (§4), name resolution, typechecking, and flow narrowing (§5), operational and action execution semantics (§6), the flagship `payments.canon` specification (§7), and target plugins, `canon diff`, `canon hook`, TS oracle codegen, `SpecAdapter`, and Alloy 6.2.0 backend specifications (§8).

## License

MIT. See [`LICENSE`](https://github.com/laros-labs/canon/blob/main/LICENSE).
