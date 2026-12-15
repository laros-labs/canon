# CLI and Manifest

Use the Canon CLI to check specifications, generate oracles, and run tests configured by canon.toml.

## Commands

| Command | Options and behavior |
| --- | --- |
| `canon check [files...]` | Checks types, coverage, examples, configured target boundaries, clones, and bindings. Options are `--json`, `--draft`, `--target <id>`, `--ratchet`, `--ratchet-update`, and `--ratchet-file <path>`. |
| `canon fmt [files...]` | Formats specs or, with `--check`, reports files that need formatting. Pass a task contract explicitly to format it. |
| `canon codegen [files...]` | Writes generated artifacts. Options are `--out-dir <dir>`, `--target <id>`, `--emitter <module>`, `--list-targets`, and `--draft`. Repeat `--target` or pass comma-separated IDs. Built-in IDs are `ts`, `python`, `ts-app`, and `python-app`. |
| `canon test [files...]` | Runs generated oracles and bound implementations. Options are `--json`, `--draft`, `--target <id>`, `--area <name>`, `--adapter <id>`, `--all`, `--runs <n>`, `--seed <n>`, `--concurrency`, and `--replay-witnesses <dir>`. |
| `canon diff [base_ref]` | Compares the checked working tree against a Git ref, defaulting to `origin/main`. Use `--json` for structured output and `--strict` to enforce configured governance. |
| `canon task <command>` | Creates or verifies a [task contract](./task-contracts.md). |
| `canon hook pre-tool` | Evaluates tool-call JSON from standard input. Options are `--decision <id>` and `--format <claude\|antigravity>`. See the [hook setup guide](../TASK_WORKFLOW.md#install-the-hook). |
| `canon docs [--skill]` | Prints the offline `LLMS.md` reference (or `SKILL.md` with `--skill`) embedded directly inside the `canon` binary. |
| `canon skill [print \| install]` | Prints or installs the coding-agent skill (`--global` for `~/.agents/skills/` & `~/.claude/skills/`, `--dir <path>` for a custom directory). |

All listed commands accept `--config <path>`. At the top level, `--help` or `-h` prints usage and `--version` or `-V` prints the package version.

With a manifest, file-based commands discover specs under `project.specs_dir` when you omit file arguments. Pass explicit paths when checking a standalone spec without a manifest.

Repeat `--area` or `--adapter`, or pass comma-separated names, to narrow test runs. With `--all`, other eligible areas can run regardless of the adapter selection. Use `--runs` and `--seed` to override configured run settings. Use `--draft` to allow unresolved holes during drafting.

## Exit status

| Code | Meaning |
| --- | --- |
| `0` | Command succeeded. In Antigravity hook format, also read the JSON `decision` to determine whether the tool call was allowed. |
| `1` | Checks, generation, tests, or task gates failed, formatting differs under `fmt --check`, or a strict diff failed. |
| `2` | Usage, setup, or input error. Also used for syntax errors in `fmt`, malformed task contracts, and denied Claude Code hook calls. |
| `3` | A `canon test` runner crashed. |

## Workspace configuration

Canon resolves workspace-relative settings from the manifest directory. Relative binding endpoints such as `"../src/route.ts"::routeParcel` resolve from the spec's directory.

```toml
[project]
spec_version = "0.8"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"

[targets.typescript]
tsconfig = "tsconfig.json"

[verification]
default_bound = 3
fc_runs = 200
fc_seed = 42
fc_max_steps = 30
max_parallel_slots = 2

[verification.adapters.slow_store]
fc_runs = 50
fc_max_steps = 25
concurrency_trials = 5
```

Set `project.target = "python"` for Python and optionally configure `[targets.python]` with `python = ".venv/bin/python"` if you want to override automatic `.venv` discovery. `max_parallel_slots` caps concurrent `canon test` workers for the workspace.

## Optional settings

| Table | Keys and behavior |
| --- | --- |
| `[codec]` | Workspace defaults for [wire conversion](./wire-codecs.md). |
| `[code_areas]` | Maps names used by `imports code` to lists of owned paths. |
| `[boundaries]` | `siblings_isolated`, `only_in`, `banned_calls`, `no_cycles` (`E516` circular import check), and `barrel` (`E517` area entrypoint check). |
| `[hygiene]` | `max_code_lines`, `max_test_lines`, `max_spec_lines`, `max_adapter_lines`, `test_patterns`, `min_clone_nodes`, `min_canon_clone_nodes`, `near_clone_pct`, `clone_allowlist`, and `ratchet_file` (pair with `canon check --ratchet` / `--ratchet-update`; `canon check --ratchet` fails closed with exit code `2` if the ratchet baseline file does not yet exist — initialize it with `--ratchet-update`). |
| `[hook]` | `spec_lock_mode` (`"deny"` \| `"ask"`, default `"deny"`). Set `"ask"` (or pass `--spec-lock-mode ask`) so protected spec, manifest, and task-scope locks trigger an in-chat confirmation prompt (`force_ask` in Antigravity, `permissionDecision: "ask"` in Claude Code) while `--no-verify` and malformed payloads always hard-deny. |
| `[governance]` | `enabled`, `require_decisions`, `verify_cmd`, and `max_hook_output_lines` configure [decision checks and hook output](./task-contracts.md#decision-governance). |
