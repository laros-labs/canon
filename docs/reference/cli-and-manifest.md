# CLI and Manifest

Use the Canon CLI to check specifications, generate oracles, and run tests configured by canon.toml.

## Commands

| Command | Options and behavior |
| --- | --- |
| `canon check [files...]` | Checks types, coverage, examples, configured target boundaries, clones, and bindings. Options are `--json`, `--draft`, `--codegen` (verify generated files & `canon.lock.json`, `E523` if stale), `--target <id>`, `--jobs <n>`, `--no-cache`, `--profile`, `--ratchet`, `--ratchet-update`, and `--ratchet-file <path>`. |
| `canon fmt [files...]` | Formats specs in place (`--write` accepted as a no-op alias) or, with `--check`, reports files that need formatting. Pass a task contract explicitly to format it. |
| `canon codegen [files...]` | Writes generated artifacts. Options are `--out-dir <dir>`, `--target <id>`, `--emitter <module>`, `--list-targets`, `--draft`, and `--check` (exits `1` when any generated file is missing or stale). Repeat `--target` or pass comma-separated IDs. Built-in IDs are `ts`, `python`, `ts-app`, and `python-app`. With `[codegen.ts_app]`, `ts-app` routes split modules (`_runtime.gen.ts`, `*.types.gen.ts`, `*.rules.gen.ts`, `*.transitions.gen.ts`, `*.machine.gen.ts`) directly into configured package folders while leaving `project.gen_dir` for test oracles. |
| `canon test [files...]` | Runs generated oracles and bound implementations. Options are `--json`, `--draft`, `--target <id>`, `--area <name>`, `--adapter <id>`, `--all`, `--runs <n>`, `--seed <n>`, `--concurrency`, and `--replay-witnesses <path>`. |
| `canon diff [base_ref]` | Compares the checked working tree against a Git ref, defaulting to `origin/main`. Use `--json` for structured output and `--strict` to enforce configured governance. |
| `canon task <command>` | Manages a [task contract](./task-contracts.md): `init` (`--phase <spec\|code>`, `--blind-spec-reads`, `--allow-weaken`), `status`, `context`, `lock-spec`, `verify`, `finish`, or `abort`. |
| `canon hook pre-tool` | Evaluates tool-call JSON from standard input. Options are `--decision <id>` and `--format <claude\|antigravity>`. See the [hook setup guide](../TASK_WORKFLOW.md#install-the-hook). |
| `canon docs [--skill \| --review]` | Prints the offline `LLMS.md` reference (or `SKILL.md` with `--skill`, or the [Spec Review Checklist](../SPEC_REVIEW.md) with `--review`) embedded directly inside the `canon` binary. |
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

[verification.areas.recall]
fc_runs = 25

[verification.adapters.slow_store]
fc_runs = 50
fc_max_steps = 25
concurrency_trials = 5
```

Set `project.target = "python"` for Python and optionally configure `[targets.python]` with `python = ".venv/bin/python"` if you want to override automatic `.venv` discovery. `max_parallel_slots` caps concurrent `canon test` workers for the workspace. `fc_runs` resolves in strict precedence order: CLI `--runs` > `[verification.adapters.<id>].fc_runs` > `[verification.areas.<area>].fc_runs` > `[verification].fc_runs` > built-in default.

## Optional settings

| Table | Keys and behavior |
| --- | --- |
| `[codec]` | Workspace defaults for [wire conversion](./wire-codecs.md). |
| `[codegen.ts_app]` | Modular `ts-app` routing and layout: `out_dir`, `runtime` (`"shared"` \| `"inline"`), `split` (`["types", "rules", "transitions", "machine"]`), `function_case` (`"snake"` \| `"camel"`), `file_suffix` (default `".gen.ts"`, e.g. `".canon.ts"`), `exports` (`"auto"` filters areas declaring any `pub` rule/grid/type/action/query while emitting transitively referenced types for `tsc --strict`; `"pub_only"` suppresses areas with zero `pub` exports), `caller_roots` (source roots scanned for `pub` callers, defaulting to `["src"]`), `unused_pub` (`"off"` \| `"warn"` `W518` \| `"error"` `E518`, checking `pub` rules, grids, actions, queries, and types), `unused_pub_ignore_areas`, `runtime_roots` (shared `_runtime<file_suffix>` parent folders), `int` (`"number"` \| `"bigint"`), `bigint_types` (e.g. `["Timestamp", "NanoInstant"]`), `bigint_areas`, `enum_strip_prefix` (strip unambiguous common `prefix_` from enum wire literals), `[codegen.ts_app.enum_prefixes]` (per-enum prefix override or `""` opt-out), `[codegen.ts_app.areas]` (per-area package folders), and `[codegen.ts_app.imports]` (custom import specifier aliases applied only across different runtime/output roots; imports sharing a root stay relative). `canon codegen` writes SHA-256 digests to `canon.lock.json` at repo root (protected by `canon hook pre-tool` and verified by `canon check` and `canon codegen --check`) so only hash-matched generated files bypass `W514`/`W515`. |
| `[code_areas]` | Maps names used by `imports code` to lists of owned paths. |
| `[boundaries]` | `siblings_isolated` (`E511`), `only_in` (packages/folders with optional `except`, `E512`), `banned_calls` (folders/patterns with optional `except`, supporting zero-arg constructor bans like `"new Date()"` alongside `"new Ctor"` and imported symbol aliases, `E513`), `shared_areas` (areas importable by any non-shared area without repeating `imports code`), `require_owned` (non-test/non-generated files under governed roots must be claimed by an area, `E519`), `require_extensions` (`folders`, `extensions`, `except`, defaulting to JS/TS/JSON extensions and exempting `*.tsx`/`*.jsx`, `E520`), `test_location_strict` (`*.test.*`/`*.spec.*` files and test-framework imports like `bun:test` must sit inside `[hygiene].test_patterns`, `E521`), `forbid_imports` (`folders`, `targets`, `packages`, `except` for test/pack/deep-import fences, `E522`), `no_cycles` (`E516` circular import check), and `barrel` (`E517` area entrypoint check). |
| `[hygiene]` | `max_code_lines`, `max_test_lines`, `max_spec_lines`, `max_adapter_lines`, `test_patterns`, `min_clone_nodes`, `min_canon_clone_nodes`, `near_clone_pct`, `clone_allowlist`, `generated_type_clones` (`"off" \| "warn" \| "error"`, default `"warn"` for `W525`), `generated_member_clones` (`"off" \| "warn" \| "error"`, default `"warn"` for `W526`; advisory hits remain warnings even under `"error"`), `contract_allowlist` (symbol-scoped exceptions in `"<file>::<Symbol>|<area>::<Type>"` form without wildcards, consumed by `W525`/`W526`; to mark an intentional policy subset without `W526`, type the array as `readonly <GeneratedType>[]` or `satisfies readonly <GeneratedType>[]`, or add a `contract_allowlist` entry), and `ratchet_file` (pair with `canon check --ratchet` / `--ratchet-update`; `canon check --ratchet` fails closed with exit code `2` if the ratchet baseline file does not yet exist — initialize it with `--ratchet-update`). |
| `[hook]` | `spec_lock_mode` (`"deny"` \| `"ask"`, default `"deny"`) and `blind_spec_reads` (boolean, default `false`). Set `spec_lock_mode = "ask"` (or pass `--spec-lock-mode ask`) for interactive confirmation on protected spec, manifest, and task-scope locks (`--no-verify` and malformed payloads always hard-deny); enable `blind_spec_reads` to enforce blind-to-code reads during `phase: spec`. |
| `[governance]` | `enabled`, `require_decisions`, `verify_cmd`, and `max_hook_output_lines` configure [decision checks and hook output](./task-contracts.md#decision-governance). |

### Public enum, subset and lattice companions

For every emitted non-alias `enum`, `subset`, and `lattice` wire type `W` (after disambiguation), `ts-app` generates public, frozen runtime companions using `S`, the `SCREAMING_SNAKE` form of `W` (`W.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2').toUpperCase()`, e.g. `PrivacyTier` -> `PRIVACY_TIER`, `HTTPMode` -> `HTTP_MODE`):

| Kind | Generated companions | Semantics & types |
| --- | --- | --- |
| `enum`, `subset` | `<S>_MEMBERS` | `readonly [w1, ...]` tuple wrapped in `/* @__PURE__ */ Object.freeze([... ] as const)`, in declaration order with resolved wire literals (`enum_variants`, `enum_strip_prefix`, `[codegen.ts_app.enum_prefixes]`, subsets inheriting parent wire maps). Also reused by `_dec_<W>` without duplicating wire literals. |
| `lattice` | `<S>_MEMBERS`, `<S>_ORDINAL`, `<S>_BOTTOM`, `<S>_TOP`, `join<W>(a, b)`, `meet<W>(a, b)`, `leq<W>(a, b)` | `<S>_ORDINAL` is a frozen `{ readonly w1: 0; ... }` map of declaration indices (`<S>_MEMBERS[<S>_ORDINAL[x]] === x`); `<S>_BOTTOM` / `<S>_TOP` hold the lattice bounds; `join<W>` / `meet<W>` / `leq<W>` follow `decode<W>`/`assert<W>` camel concatenation regardless of `function_case`. Partial lattices use Canon's generated join/meet/leq matrices (never assuming numeric max equals join); linear lattices without explicit chains compare ordinals directly. |

- **Collision resolution**: Constants prefer `<S>_<SUFFIX>`, fall back to `<W>_<SUFFIX>` on collision, and append `_` until free. Functions (`join<W>`, `meet<W>`, `leq<W>`) append `_` on collision. Companion names are reserved in the public namespace; a camel-case rule whose name collides (for example `join_privacy_tier`) receives the `_rule` suffix.
- **Visibility & `W518`/`E518`**: Companions follow the exact same `exports = "pub_only"` / transitive visibility rules as their owning type, never leak internal `_O_*` or `LATTICE_*__O_*` oracle symbols, and are never independent subjects of `unused_pub` (`W518`/`E518`). Unused `pub` types themselves *are* checked by `unused_pub` (satisfied by value/type imports, companion imports, or transitive reachability from used `pub` rules/actions/queries).
- **Zod compatibility**: Because `<S>_MEMBERS` preserves a non-empty `readonly` literal tuple type without adding a Zod runtime dependency, consumers can pass it directly to `z.enum(...)`:

```ts
import { PROTOCOL_MEMBERS, type Protocol } from './models.types.canon.ts';

const ProtocolSchema = z.enum(PROTOCOL_MEMBERS);
```
