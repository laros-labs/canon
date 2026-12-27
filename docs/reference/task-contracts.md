# Task Contracts

Task contracts define which workspace changes Canon accepts and how a task proves its expected result.

## Commands

| Subcommand            | Behavior                                                                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init [mode] [title]` | Writes a contract scaffold. Accepts `--mode`, `--title`, `--base`, `--phase <spec\|code>`, `--blind-spec-reads`, `--area`, `--allow-spec`, `--allow-code`, `--allow-weaken`, `--concurrency`, `--draft`, and `--force`. |
| `status`              | Shows changed paths, changed symbols, and scope diagnostics.                                                                                                                                                            |
| `context`             | Lists existing callables and target exports matched to the scoped types. Use `--all` for the full catalog.                                                                                                              |
| `lock-spec`           | Verifies specs and transitions a feature task from `phase: spec` to `phase: code`.                                                                                                                                      |
| `verify`              | Checks scope, spec preservation, expected changes, repros, reuse, static checks, and tests for selected areas.                                                                                                          |
| `finish`              | Runs verification, removes the contract on success, and prints commit trailers.                                                                                                                                         |
| `abort`               | Removes the active `.canon/task.canon` contract without verifying.                                                                                                                                                      |

Omit `--base` on `init` to use the first resolvable ref among `origin/main`, `main`, and `HEAD`. Use repeatable or comma-separated `--area`, `--allow-spec`, `--allow-code`, and `--allow-weaken` values. `--force` replaces an existing scaffold.

Every subcommand accepts `--task <path>` and `--config <path>`. The default contract is `.canon/task.canon` in the workspace root. `status`, `context`, `lock-spec`, `verify`, and `finish` also accept `--json` and `--draft`; `abort` accepts `--json`.

## Modes and scope

| Mode       | Spec changes                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bugfix`   | Requires a red-to-green `repro`. Canon permits new examples in areas referenced by the contract. List any additional permitted changes explicitly. |
| `feature`  | List permitted spec changes in `allow_spec`.                                                                                                       |
| `refactor` | Requires an empty semantic spec diff. Leave `allow_spec` empty or omit it.                                                                         |

`base` is a Git ref. Verification compares that ref with current working-tree content, including local changes. Use `allow_code` for path patterns and `owns(area)` for `owns code` paths owned by an area. For Canon 1.0 host glue, `owns_glue(area)`, `owns_glue(area, role)`, and `owns_all(area)` extend selection against the locked baseline (see [Host Glue and Ports](./host-glue.md#task-selectors)). In `allow_spec`, use `area::symbol` to permit an edit, `+area::symbol` to permit a named addition, or `+rule area` or `+example area` to allow new declarations of that kind.

## Reproduction targets

A bugfix repro names an existing working-tree example. Verification requires it to fail against the baseline (`E707` if it already passes) and pass with the working-tree implementation (`E708` otherwise).

- `example area::"name" on spec` evaluates the example against baseline and current specifications.
- `example area::"name" on binds` exercises TypeScript and Python function and schema bindings (`binds fn` and `binds schema`).
- `example area::"name" on adapter("memory")` exercises the named TypeScript or Python adapter against HEAD and a cached detached `base` worktree.

## Expected changes and verification

In `expect_diff`, use `must_add` and `must_modify` to require specific changes. Use `must_reuse` to require calls to existing symbols. The preservation defaults protect laws, invariants, examples, and coverage against wildcard absorption. Use `allow_weaken` to name an approved exception. `forbid_reimplementation` enables reuse checks on new implementations.

The `verify` block sets `areas`, `concurrency`, and `draft`. If areas are omitted, Canon includes task-referenced areas and their transitive dependents. Draft verification tolerates holes outside the scoped changes.

See the [workflow example](../TASK_WORKFLOW.md#scope-a-bugfix) and [task diagnostics](./diagnostics.md#governance-and-tasks).

## Decision governance

Attach decision IDs to rationale with `because "Reject parcels above the locker limit." ["ADR-042"]`. A task can also carry a `decision` ID. The optional `[governance]` table enables governance by default when present.

With an enabled `verify_cmd`, `canon check` sends JSON containing `cited_decisions` to the verifier on standard input. `canon diff --strict` sends both `diff` and `cited_decisions`. If enabled, `require_decisions` requires changed symbols to have decision provenance in strict diffs. The verifier can report rejections (`E701`) and superseded IDs (`W702`).
