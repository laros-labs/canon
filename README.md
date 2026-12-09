# Canon

**by [Laros Systems](https://laros.systems)** · [GitHub](https://github.com/laros-labs/canon) · [npm (`@laros/canon`)](https://www.npmjs.com/package/@laros/canon) · [Language Spec](https://github.com/laros-labs/canon/blob/main/docs/SPECIFICATION.md) · [Architecture](https://github.com/laros-labs/canon/blob/main/docs/ARCHITECTURE.md) · [Roadmap](https://github.com/laros-labs/canon/blob/main/docs/ROADMAP.md)

[![npm version](https://img.shields.io/npm/v/@laros/canon?style=flat-square&color=18181b)](https://www.npmjs.com/package/@laros/canon)
[![License: MIT](https://img.shields.io/badge/license-MIT-18181b?style=flat-square)](https://github.com/laros-labs/canon/blob/main/LICENSE)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-18181b?style=flat-square)](https://nodejs.org)
[![Targets](https://img.shields.io/badge/targets-TypeScript%20%7C%20Python%203.12%2B-18181b?style=flat-square)](#bind-to-live-typescript-or-python)

<blockquote style="font-family: 'Times New Roman', Times, Georgia, serif;">
  <b>canon</b> <i>(/ˈkænən/, n.)</i> — From Ancient Greek <i>κανών</i> (<i>kanṓn</i>, “a builder’s straight measuring rod”), via Latin <i>canon</i> (“an authoritative rule or standard”); root of <i>canonical</i>: the single, unambiguous form against which every implementation is measured.
</blockquote>

**Typed, executable specifications for TypeScript and Python.**

Write domain rules, total decision tables, state machines, and invariants once in `.canon`. Canon proves every case is covered at compile time, enforces module and enum boundaries across your codebase, emits standalone **TypeScript** (`fast-check` + Zod) and **Python 3.12+** (`hypothesis` + Pydantic) test oracles, and validates coding-agent changes against scoped task contracts.

```sh
npm install -D @laros/canon@^0.8.4
```

> Use `@laros/canon@^0.8.4` for the unified `canon 0.8` header (`0.8.3` expects `canon 0.6`).

---

## The 10-second example

In `refund_policy.canon`, every combination of inputs must be accounted for and disjoint:

```canon
canon 0.8

area refund_policy

enum Plan = free | pro | enterprise

enum AccountHealth = good | flagged

enum RefundDecision = instant_refund | manual_review | deny

grid decide_refund(plan: Plan, health: AccountHealth) -> RefundDecision
  because "Paid accounts in good standing refund automatically; flagged paid accounts go to manual review."
{
  | plan       | health  | => decision       |
  | free       | _       | => deny           |
  | pro        | good    | => instant_refund |
  | pro        | flagged | => manual_review  |
  | enterprise | good    | => instant_refund |
  | enterprise | flagged | => manual_review  |
}
```

Run it directly with zero `canon.toml` setup:

```sh
npx @laros/canon@^0.8.4 check refund_policy.canon
```

The moment an engineer or coding agent omits a case (for example deleting the final `| enterprise | flagged |` row) or adds an enum variant without updating the grid, `canon check` fails at compile time (`E302` / `E303` / `E304`) with the exact uncovered tuple:

```canon
-- Intentionally omit `| enterprise | flagged | => manual_review |` to trigger E302:
canon 0.8

area refund_policy

enum Plan = free | pro | enterprise

enum AccountHealth = good | flagged

enum RefundDecision = instant_refund | manual_review | deny

grid decide_refund(plan: Plan, health: AccountHealth) -> RefundDecision
  because "Incomplete table missing enterprise + flagged."
{
  | plan       | health  | => decision       |
  | free       | _       | => deny           |
  | pro        | good    | => instant_refund |
  | pro        | flagged | => manual_review  |
  | enterprise | good    | => instant_refund |
}
```

```text
refund_policy.canon:11:6: error E302: Grid "decide_refund" does not cover all domain combinations; missing: (plan = enterprise, health = flagged).
  11 | grid decide_refund(plan: Plan, health: AccountHealth) -> RefundDecision
     |      ^^^^^^^^^^^^^
```

---

## Three entry points

1. **Compiler & Decision Tables** — format (`canon fmt`), prove totality/disjointness/types (`canon check`), compare AST & grid flips across git refs (`canon diff --strict`), or emit target oracles (`canon codegen`).
2. **Live Implementation Testing (TypeScript & Python)** — bind `binds schema`, `binds fn`, and `SpecAdapter` implementations to run property laws, live queries, witness replay (`--replay-witnesses`), and 2-way concurrency (`--concurrency`) via built-in TS and Python runners.
3. **Agent Task Contracts** — scope edits, prevent test/law weakening, enforce red-to-green `repro` traces (`canon task verify`), and wire optional host-invoked PreToolUse checks (`canon hook pre-tool`).

---

## Real-world proof: 4 bugs found in Python's `limits` (`limits==5.8.0`) in < 2s

Pointing `@laros/canon/targets/python` at [`alisaifee/limits`](https://github.com/alisaifee/limits) (`limits==5.8.0`, the rate-limiting engine behind `Flask-Limiter` and `slowapi`) with three ~60-line specs uncovered **4 distinct bugs** across sync & async `MemoryStorage` and shrunk multi-step fuzz traces down to minimal counterexamples:

```text
specs/fixed_window.canon:4:3: error E506: Run 1 step 9: Adapter 'memory' outcome mismatch on 'check_test':
  expected {'action': 'check_test', 'result': True}, got {'action': 'check_test', 'result': False}.
  (witness=[{'action': 'hit', 'args': {'cost': 7}}, {'action': 'check_test', 'args': {'cost': 4}}])

specs/moving_window.canon:5:3: error E506: Run 5 step 10: Adapter 'memory' outcome mismatch on 'stats':
  expected {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': True}},
  got {'action': 'stats', 'result': {'remaining': 4, 'reset_in_nonneg': False}}.
  (witness=[{'action': 'hit', 'args': {'cost': 2}}, {'action': 'advance_clock', 'args': {'dt_ms': 1723}}, {'action': 'stats', 'args': {}}])
```

- **Why unit tests missed it:** Upstream's `test_fixed_window_multiple_cost` asserted `assert not limiter.hit(limit, "k2", cost=6)` and stopped one line short — missing that rejected `cost > 1` hits unconditionally call `self.storage.incr(..., amount=cost)` and drain the caller's quota (exercised directly on sync & async `MemoryStorage`, and shared at the strategy level in `limits/strategies.py` across Redis, Memcached, and MongoDB; runnable against live backends via `CANON_LIMITS_STORAGE_URI`).
- **Why moving-window tests missed it:** After a window expires idle, `events[oldest - 1]` wraps to `events[-1]` in Python and returns a `reset_time` in the past; at the exact reset boundary, `test()` returns `True` while `hit()` returns `False`.

[Read the full `limits` case study & standalone Python reproductions →](https://github.com/laros-labs/canon/blob/main/docs/case-studies/python-limits.md) · [Run the full `limits==5.8.0` spec + adapter + witness harness →](https://github.com/laros-labs/canon/tree/main/examples/python-limits)

---

## Why Canon?

| Capability | Prose Specs / PRDs | Unit Tests | TLA+ / Alloy | Canon |
| :--- | :--- | :--- | :--- | :--- |
| **Decision completeness** | Ambiguous English gaps | Sampled paths only | Proven on abstract model | **Symbolic Maranget `E302`/`E303`/`E304` with exact witnesses** |
| **Bound to real code** | Drifts within days | Imports target code | Disconnected model | **`binds schema` (Zod/Pydantic), `binds fn`, & `SpecAdapter`** |
| **Stateful sequence fuzzing** | None | Hand-written scenarios | Bounded state exploration | **Generated `fast-check` (TS) & `hypothesis` (Python) oracles + trace shrinking** |
| **Architecture & hygiene** | Conventions only | ESLint / Ruff | None | **`owns code`, `owns enum`, import/call firewalls (`E504`–`E513`), AST clones (`W515`)** |
| **Coding-agent guardrails** | Prompting & hope | Agents can weaken tests | None | **`.canon/task.canon` scope locks + `canon hook pre-tool` (`E704`–`E709`)** |

---

## Examples

### 1. Stateful workflows, partitions, and temporal laws

Here is [`examples/merge_gate.canon`](https://github.com/laros-labs/canon/blob/main/examples/merge_gate.canon) — combining finite partitions, a total decision `grid`, stateful pull-request transitions, a reachability `law`, and a compile-time `example`:

```canon
canon 0.8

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

Format, verify, and emit both TypeScript and Python executable oracles in one command:

```sh
npx canon fmt --check examples/merge_gate.canon
npx canon check examples/merge_gate.canon
npx canon codegen --target ts --target python --out-dir ./generated examples/merge_gate.canon
```

See [`examples/payments.canon`](https://github.com/laros-labs/canon/blob/main/examples/payments.canon) and [`examples/routing.canon`](https://github.com/laros-labs/canon/blob/main/examples/routing.canon) for idempotent authorization holds, lattice priority rules, and multi-state hyperproperties.

### 2. Bind to live TypeScript or Python

Specs are not standalone documentation — attach ownership, Zod/Pydantic schemas, pure functions, and differential `SpecAdapter` harnesses directly to your implementation:

```canon
-- Bind a Canon area to Python (Pydantic + SpecAdapter) or TypeScript (Zod + SpecAdapter):
area billing
  owns code "src/billing/"
  owns enum BillingTier
  binds schema Invoice = "../src/billing/models.py"::InvoiceModel
  binds fn calc_fee(cents: Int) -> Int = "../src/billing/fees.py"::calc_fee
  binds adapter memory = "../tests/billing_adapter.py"::BillingAdapter
```

In Python (`target = "python"` in `canon.toml`), Canon inspects your Pydantic models and imports via Python's stdlib `ast` during `canon check`, then drives your live `SpecAdapter` with `hypothesis` during `canon test`:

```python
from pydantic import BaseModel

class InvoiceModel(BaseModel):
    amount_cents: int
    tier: str

class BillingAdapter:
    def init(self, _atoms, _handles):
        return create_billing_service()

    def step(self, service, call, _handles):
        if call["action"] == "charge":
            return {"action": "charge", "result": service.charge(call["args"]["amount"])}
        raise ValueError(f"Unknown action: {call['action']}")
```

```sh
npx canon check   # enforces E501/E502 schema parity, E504-E513 boundaries, W514/W515 hygiene
npx canon test    # emits TS or Python oracles, fuzzes laws + SpecAdapter, shrinks counterexamples
```

### 3. Guardrail coding agents with `.canon/task.canon` & `canon hook pre-tool`

Scaffold a contract before delegating to a coding agent (`canon task init feature "Short title" --area <name> --draft`):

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

- **`canon task context`** prints a type-directed Hoogle Reuse Brief listing existing callables and domain helpers before the agent writes duplicate code.
- **`canon hook pre-tool`** intercepts `Edit`/`Write`/`Bash` JSON payloads on stdin and exits `2` when edits fall outside `scope`, touch protected spec/task files, or invoke `git commit --no-verify`. *(Enforcement in the agent loop depends on the host harness invoking the hook and honoring its exit-`2` verdict; pair with `canon task verify` and `canon diff --strict` in CI for host-independent checks.)*
- **`canon task verify`** checks red-to-green `repro` traces across `base` vs `HEAD` (`E707`/`E708`), `must_reuse` (`E706`), IR/AST anti-reimplementation (`E709`/`W515`), `canon check`, and `canon test`.
- **`canon task finish`** validates all gates, removes `.canon/task.canon`, and emits `Canon-Task:` commit trailers.

---

## CLI reference

| Command | Purpose |
| :--- | :--- |
| `canon check [--json] [--draft] [--config <path>] [<files...>]` | Resolves imports, typechecks, runs Maranget totality/disjointness (`E301`–`E305`), executes `example` blocks, checks TS (`ts.TypeChecker`) or Python (`ast`) boundaries/schemas (`E501`–`E513`, `W514`–`W515`), and optionally pipes to `[governance].verify_cmd`. |
| `canon test [--json] [--draft] [--area <name>]... [--adapter <id>]... [--runs <n>] [--seed <n>] [--concurrency] [--replay-witnesses <dir>]` | Emits TS (`<area>.oracle.gen.ts` + `<gen_dir>/canon-binds.gen.ts`) or Python (`<area>_oracle_gen.py`) oracles and runs `[pure]`/`[any]`/`[reachable]` laws, `binds schema`/`binds fn`, twin adapters, `--replay-witnesses`, `--concurrency` linearizability, and shrunk `SpecAdapter` conformance via the built-in TS and Python runners. |
| `canon task <init\|status\|context\|verify\|finish> [--json] [--draft] [--all] [--task <path>]` | Manages `.canon/task.canon` contracts, reuse briefs, scoped `--draft` hole rules (`E305`), red-to-green `repro`, `E709` clone detection, and commit trailers. Pass `canon task --help` for the full reference. |
| `canon codegen [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [--draft] [<files...>]` | Emits target artifacts for built-in `ts` / `python` or custom `--emitter` modules. |
| `canon fmt [--check] [--config <path>] [<files...>]` | Validates all target specs in memory before writing each changed file atomically via same-directory temp file + rename (`canon fmt`); `--check` exits `1` on drift. |
| `canon diff [<base_ref>] [--json] [--strict] [--config <path>]` | Compares ASTs (using each revision's own `specs_dir`), expanded grid flips, wildcard absorptions, and TS/Python `code_surface` (rename-aware) against `<base_ref>` (default `origin/main`). `--strict` fails on invalid base specs as well as unapproved diffs. |
| `canon hook pre-tool [--config <path>] [--decision <id>]` | Reads `PreToolUse` JSON on stdin (`Edit`/`Write`/`Bash`); exits `2` on scope, spec-lock, or `--no-verify` violations when invoked by the host harness. |

Exit codes: `0` success · `1` check/test/fmt/strict-diff failure · `2` CLI usage, syntax, I/O, or blocked hook · `3` unexpected `canon test` runtime crash.

> **TypeScript & Python packaging:** `@laros/canon` bundles `fast-check` and its own `typescript@^5.8.0` compiler (compatible with TypeScript 7 / `tsgo` workspaces) and emits `<gen_dir>/canon-binds.gen.ts` so `knip` keeps bound TS exports live. For Python (`target = "python"`), `@laros/canon/targets/python` adds zero npm dependencies and uses your external Python `>= 3.12` environment (`hypothesis` and optional `pydantic`) via `[targets.python].python`, `CANON_PYTHON`, or `.venv`. Codegen emitters (`CanonEmitter`) and static analyzers (`CanonTargetPlugin`) are pluggable; live `canon test` / `canon task verify` execution currently dispatches directly to built-in TypeScript and Python targets.

---

## Configuration (`canon.toml`)

| Section | Keys |
| :--- | :--- |
| `[project]` | `spec_version` (`"0.8"`), `specs_dir` (`"specs"`), `gen_dir` (`"tests/.canon-gen"`), `target` (`"typescript"` \| `"python"` \| custom id), `locales` *(reserved)* |
| `[targets.typescript]` | `tsconfig` (`"tsconfig.json"` or array of paths), `test_runner` *(reserved metadata: `"bun"` \| `"vitest"` \| `"node"`)* |
| `[targets.python]` | `python` (path to Python `>= 3.12` executable), `test_runner` *(reserved metadata: `"pytest"` \| `"unittest"`)* |
| `[code_areas]` | Map of code-only area names to folder lists for `imports code` checks |
| `[verification]` | `default_bound`, `fc_runs`, `fc_max_steps`, `fc_seed` (`42`), `max_parallel_slots`, `[verification.adapters.<name>]`; `alloy_*` / `z3_timeout_ms` *(reserved for `v0.9+`)* |
| `[boundaries]` | `siblings_isolated` (`E511`), `only_in = [{ packages, folders }]` (`E512`), `banned_calls = [{ folders, patterns }]` (`E513`) |
| `[hygiene]` | `max_code_lines`, `max_test_lines`, `test_patterns` (`W514`), `min_clone_nodes`, `clone_allowlist` (`W515`), `scan_secrets` (`false` only; `true` rejected as reserved) |
| `[governance]` | `enabled`, `require_decisions`, `verify_cmd`, `max_hook_output_lines` (`40`) |

---

## Programmatic API

`@laros/canon` ships ES modules and TypeScript declarations for Node.js (`>= 22.0.0`) and Bun. Target plugins live under modular subpath exports (`@laros/canon/targets/ts` and `@laros/canon/targets/python`) so `@laros/canon` core stays target-agnostic.

### Parse, check, format, and emit

```ts
import { checkProgram, emitProgram, EmitterRegistry, format, parse } from '@laros/canon';
import { pythonOracleEmitter } from '@laros/canon/targets/python';
import { tsOracleEmitter } from '@laros/canon/targets/ts';

const source = `
canon 0.8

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

### Custom target emitters & CLI embedding

```ts
import { emitProgram, EmitterRegistry, type CanonEmitter } from '@laros/canon';
import { main } from '@laros/canon/cli';
import { pythonTargetPlugin } from '@laros/canon/targets/python';
import { createDefaultTargetRegistry } from '@laros/canon/targets/ts';

export const rustTypesEmitter: CanonEmitter = {
  id: 'rust-types',
  aliases: ['rs'],
  description: 'Emit Rust enum stubs from checked Canon areas',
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

const emitters = new EmitterRegistry().register(rustTypesEmitter);
const targets = createDefaultTargetRegistry().register(pythonTargetPlugin);
const exitCode = await main(['check', '--json', 'examples/merge_gate.canon']);
```

- `@laros/canon/targets/ts`: `tsTargetPlugin`, `tsOracleEmitter`, `createDefaultTargetRegistry`, `analyzeTsBoundaries`, `analyzeTsHygiene`, `analyzeTsCodeSurface`, `analyzeTsReuse`.
- `@laros/canon/targets/python`: `pythonTargetPlugin`, `pythonOracleEmitter`, `createPythonTargetRegistry`, `analyzePythonBoundaries`, `analyzePythonHygiene`, `analyzePythonCodeSurface`, `analyzePythonReuse`.

---

## Full specification & license

- [`docs/SPECIFICATION.md`](https://github.com/laros-labs/canon/blob/main/docs/SPECIFICATION.md) — complete grammar, type system, `E1xx`–`E7xx` diagnostic catalogue, operational semantics, and task contracts
- [`docs/ARCHITECTURE.md`](https://github.com/laros-labs/canon/blob/main/docs/ARCHITECTURE.md) — compiler pipeline, target-plugin separation, oracle design, and self-dogfooding
- [`docs/ROADMAP.md`](https://github.com/laros-labs/canon/blob/main/docs/ROADMAP.md) — shipped milestones, `v0.9`–`v0.11` solver/ratchet roadmap, `v1.0` freeze, and non-goals

MIT © [Laros Systems](https://laros.systems) — see [`LICENSE`](https://github.com/laros-labs/canon/blob/main/LICENSE).
