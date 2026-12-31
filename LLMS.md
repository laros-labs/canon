# Canon (`@laros/canon`) — LLM Offline Reference

Executable specifications, decision grids, wire codecs, JSON Schema Draft 2020-12 schemas, deterministic Markdown documentation, and differential verification for **TypeScript** (Bun-first / Node 24+, `fast-check`, Zod 4), **JavaScript** (zero-build ESM + JSDoc, `for js`), **Python 3.12+** (`hypothesis`, Pydantic v2), and **Rust Edition 2024** (zero-dep `std`-only core/store/oracle/adapter, offline `serde`).
Install globally via `curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh` (standalone native Bun AOT binary) or `bun install -g @laros/canon` / `npm i -g @laros/canon`, or locally (`bun add -d @laros/canon` -> `bunx canon` / `./node_modules/.bin/canon`).
Docs: https://docs.laros.systems/canon · Full online corpus: https://docs.laros.systems/llms-full.txt · Agent skill: `skills/canon/SKILL.md`.

---

## CLI Quick Reference

| Command                                                                                                                                                                                                                                                                                                              | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canon check [--json] [--draft] [--codegen] [--changed] [--solver <native\|z3\|auto>] [--config <path>] [--area <name>]... [--target <id>]... [-p <member>]... [--jobs <n>] [--no-cache] [--profile] [--ratchet] [--ratchet-update] [--ratchet-file <path>] [files...]` | Parse, typecheck, prose reference/leak checks (`E201`/`E320`/`E343`), decision-grid completeness/disjointness (optionally escalated to Z3 via `--solver z3`/`auto`, plus `view` 2-safety `E352`), `example` execution, target boundaries, secret scanning (`E527`), clone & ratchet checks, `--codegen` freshness (`E523`). |
| `canon test [--json] [--draft] [--target <id>]... [--area <name>]... [--adapter <id>]... [-p <member>]... [--all] [--runs <n>] [--seed <n>] [--solver <native\|z3\|auto>] [--concurrency] [--replay-witnesses <path>] [--replay-mode <exact_live\|cross_target\|recorded_response>] [--port-provider <Port>=<path>::<export>]... [--coverage-report] [--witness-cache <dir> \| --no-witness-cache] [--quiet-warnings]` | Emit oracles and test laws (`--solver z3`/`auto` adds SMT + Z3-BMC escalation), deterministic example `query` replay and round-robin query probing on live adapters, automatic bounded `workflow` checks, `SpecAdapter` fuzzing + shrinking (`E506` before `E509`), 2-way concurrency, `port` schedules + `E822` tx-trap runs. `--json` always emits `{ ok, diagnostics, coverageReport?, portResults?, codeCoverage?, fuzzResults?, mutationReport? }`. |
| `canon fmt [--check] [-p <member>]... [files...]` | Deterministic 2-space canonical formatter (`--check` exits `1` on drift). |
| `canon codegen [--out-dir <dir>] [--area <name>]... [--target ts\|js\|python\|rust\|json-schema\|markdown]... [--features <list>]... [--audience <dev\|user\|both>] [--doc-lang <auto\|ts\|js\|python\|rust>] [--emitter <module>]... [-p <member>]... [--list-targets] [--draft] [--check] [files...]` | Emit unified TypeScript (`ts`), ESM + JSDoc JavaScript (`js`, aliases `javascript`/`jsdoc`), Python (`python`), Rust Edition 2024 (`rust`, alias `rs`), direct Draft 2020-12 JSON Schema (`json-schema`, alias `jsonschema`), or deterministic Markdown (`markdown`, alias `md`). Universal features: `app` (default), `validator` (Zod 4 / Pydantic v2 / `serde`), `store`, `port`, `oracle`, `adapter`. `--audience`/`--doc-lang` require `markdown` target. `app` automatically emits `<area>.workflows.canon.{ts,js,rs}` / `<area>_workflows_canon.py` only for areas declaring `workflow` blocks. Custom `--emitter` plugins import `@laros/canon/emitter-sdk` and accept `[codegen.<custom>]` tables. |
| `canon diff [<base_ref>] [--json] [--strict] [--target <id>]... [-p <member>]...` | Semantic AST, `grid_flips`, `wildcard_absorptions`, and TS/JS/Python/Rust `code_surface` diff vs `<base_ref>` (default `origin/main`). |
| `canon task <init\|status\|context\|lock-spec\|verify\|finish\|abort> [--json] [--draft] [--all] [--task <path>]` | Manage `.canon/task.canon` contracts (`--mode`, `--area`, `--allow-spec`, `--allow-code`, `--allow-weaken`, `--phase <spec\|code>`, `--blind-spec-reads`, `--concurrency`). |
| `canon hook pre-tool [--decision <id>] [--format <claude\|antigravity>] [--spec-lock-mode <deny\|ask>]` | `PreToolUse` guardrail for protected specs, active task scopes, heredoc-aware shell commands, and `--no-verify` blocks. |
| `canon exports [--file <path>]... [--area <name>]... [-p <member>]... [--json]` | Catalog exported TypeScript, JavaScript, Python, or Rust declarations (following barrel re-exports, aliases, `.js` ESM specifiers, `export * as ns`, and `export default`) with compact signatures and leading doc summaries. |
| `canon docs [--full \| --list \| --skill \| --review \| <page>]` | Print offline docs from the `canon` binary: compact `LLMS.md` (default), entire `docs/` corpus (`--full`/`--all`), page slugs (`--list`), a single page (`<page>`), `SKILL.md` (`--skill`), or spec-reviewer checklist (`--review`). |
| `canon skill [print\|install [--global] [--out-dir <path>]]` | Print or install `SKILL.md` into `.agents/skills/canon/` and `.claude/skills/canon/` (or `--global` in `$HOME`, or custom `--out-dir`). |

Exit codes: `0` ok (or Antigravity `{ decision: "allow" | "force_ask" | "deny" }` JSON) · `1` spec/test/fmt/strict-diff failure · `2` usage/syntax/blocked Claude hook · `3` runner crash.

---

## Minimal `canon.toml` (Targets + Workspace)

```toml
[project]
spec_version = "1.0"                # strictly "1.0"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"                # or "python" or "rust"

[codec]
int = "number"                       # default (safe-integer guarded); or "bigint"
# option = "null"                    # "null" | "undefined" | "omit" | "nullish"
# decimal = "string"                 # "string" | "number"
# temporal = "iso_string"            # "iso_string" | "epoch_ms" | "temporal_api"

[codegen.ts]
out_dir = "src/generated"
features = ["app", "validator", "store"] # composable: app (default), validator, store, port, oracle, adapter
exports = "pub_only"                 # "auto" (default) | "pub_only"; "auto" filters app + validator on areas with any pub decl (pub_only excluded from adapter)
decimal_runtime = "builtin"          # or "metior"
json_schema_ids = true               # attach $id / schema metadata
one_of = true                        # emit JSON Schema oneOf for exclusive unions
# area_features = { ledger = ["app", "validator", "store", "adapter"] }
# adapter_out_dir = "tests/dogfood-adapters/gen" # route *.adapter.canon.ts outside src/

# [codegen.js]                       # zero-build ESM + JSDoc (--target js, aliases javascript/jsdoc)
# out_dir = "src/gen_js"
# features = ["app", "validator"]    # defaults to ["app"]; .canon.js suffixes

# [codegen.markdown]                 # deterministic Markdown (--target markdown, alias md)
# layout = "repo"                    # or "package"
# audience = "both"                  # "dev" | "user" | "both"
# out_dir = "docs/generated"
# lang = "auto"                      # "auto" | "ts" | "js" | "python" | "rust"

# [codegen.python]
# out_dir = "src/generated_py"
# features = ["app", "validator", "store"]
# [targets.rust]
# edition = "2024"                   # Edition 2024 only
# [codegen.rust]
# out_dir = "src/gen"
# features = ["app", "validator", "store", "oracle", "adapter"]

# [workspace]                        # optional monorepo root (members inherit sections via extends = "//")
# members = ["packages/*"]
# exclude = ["packages/deprecated"]

# [dependencies]                     # one-way read-only external spec packages (pub pure types/rules only)
# protocol = { package = "@laros/protocol" }
# shared = { path = "../shared-specs", specs_dir = "specs" }

[verification]
default_bound = 3
solver = "native"                    # "native" | "z3" | "auto" (native z3 binary or optional z3-solver WASM)
# z3_bin = "z3"
z3_timeout_ms = 5000
fc_runs = 200
fc_seed = 42
max_parallel_slots = 2

[boundaries]
siblings_isolated = ["src/packs/"]
no_cycles = true
barrel = "index.ts"                  # or glob shorthand: ["packages/ui/src/*/"]
# auto_barrel = "index.ts"           # or { file = "index.ts", roots = ["packages/"], except = [] }
# layers = ["src/core/", "src/app/"] # or [["a/", "b/"], ["x/", "y/"]] or [{ folders = [...], except = [...] }]
# graphs = { "packages/metior/src/" = { decimal = [], units = ["decimal"], time = ["decimal"] } } # positive DAG (E522)
# forbid_imports = [{ from_areas = ["core_kernel"], to_areas = ["packs"] }] # area-level refs
# workspace_packages = true          # or { roots = ["packages/"], except = [] }
banned_calls = [{ folders = ["src/domain/"], patterns = ["Date.now", "Math.random"] }]

[hygiene]
max_code_lines = 400
max_spec_lines = 400
max_adapter_lines = 400
# preset = "progressive"             # "none" | "progressive" | "full" | "strict"
# deny = ["W528", "W530"]            # promote listed codes to error consistently with --ratchet / ratchet_file

[hygiene.secrets]                    # enabled defaults to true when section is present (@laros/celo/ci, E527)
# allowlist_fingerprints = ["<64-hex-sha256>"]

# [hygiene.clones]
# mode = "progressive"               # "progressive" | "all" | "off" (default floor 50 code / 25 spec, near_pct 80)
# steps = [80, 70, 60, 50]
# [hygiene.specs]
# strictness = "warn"                # "standard" | "warn" | "strict" (W528–W533, W538)
# law_recitation = "warn"            # W528; spec_islands (W529), domain_opacity (W530), unfactored_laws (W531)
# example_bloat = "warn"             # W532; witness_redundancy (W533), max_example_lines, max_example_steps
# [hygiene.code]
# strictness = "warn"                # "standard" | "warn" | "strict" (W534–W537)
# policy_shadow = "warn"             # W534; adapter_honesty (W535), code_islands (W536), test_hygiene (W537)
```

---

## `canon 1.0` Language Cheat Sheet

- **Header**: `canon 1.0` (strictly `1.0`), then `area <snake_case_name>` matching filename stem (`foo.canon` -> `area foo`). Split large areas using `fragment area <name>` (any filename stem; shares namespace, merged `state {}`, and single-writer `E220` boundary; forbids header clauses `E101`).
- **`1.0` highlights**: Literate `#`/`##`/`###` headings + `prose {}` / `pub prose {}` (`@[Symbol]` / `@embed(...)`, `E201`/`E320`/`E343`), deterministic `--target markdown` (`[codegen.markdown]`, `--audience`, `--doc-lang`), first-class ESM + JSDoc `--target js` (`[codegen.js]`, `for js`), pluggable `VerificationBackend` + Z3 SMT / Z3-BMC (`--solver native|z3|auto`, native binary or optional `z3-solver` WASM, `W308`/`W409`/`E352`), bounded `workflow` declarations (`E822`/`E832`/`E320`, statement-level `match`, `for ... limit`, acyclic sub-workflow `step`, `step sleep(ms)`, parameterized `opaque type<T>` passthrough, `field_case = "camel"` on TS/JS workflow inputs, crash-stop & stale-worker verifier, TS/JS/Python/Rust codegen), depth-bounded `rec rule ... depth N` (`E210`/`E212`/`E227`), Unicode code-point `int_to_str`/`slice_str`/`join_str`/`index_of_str`, `String(format: https_url)`, `[pub] const` (`E231`), `Bytes`, canonical `mixin`, and policy-gated `[pub] view` + `declassify(...)`.
- **Area clauses**: `owns code "dir/"`, `owns enum TypeName`, `imports only a, b`, `imports code c`, `reads other_area`, `codec with { ... }`, `binds schema T [for <target>] = "./path"::Export with?`, `binds fn f(x: T) -> R [for <target>] = "./path"::export with?`, `binds adapter id [for <target>] = "./path"::adapter` (`<target>`: `ts`/`typescript`, `js`/`javascript`/`jsdoc`, `python`/`py`, `rust`/`rs`).
- **Types**:
  - Primitives & numeric: `Unit`, `Bool`, `Int`, `Decimal(P, S)` (`decimal_from_int`, `round_decimal`, `fit_decimal`, `div_decimal`, `abs_decimal`; `E328`–`E330`), `Timestamp`, `Duration` (`Z`/`±HH:MM` strict ISO parsing), `Interval<T>` (`interval_of`, `interval_is_empty`, `interval_overlaps`, `interval_contains`, `interval_adjacent`, `interval_intersect`, `interval_span`).
  - Refined strings & collections: `String(len: 1.., pattern: "^[a-z]+$", format: iana_timezone | iso_date | uuid | email | slug, alphabet: ascii_printable | utf8 | digits | hex, sample: [...])`, `List<T>(len: 1..)`, `Map<K, V>(len: 1..)`, `Set<T>`, `T?`, `Result<T, E>`, `(A, B)`. Open-ended `len: 1..` bounds omit upper limits.
  - Enums & numeric enums: `enum Name = a | b`, `enum BucketSize: Int = | b_64 = 64 | b_256 = 256` (subsets inherit `intValues`; `<`/`<=`/`>`/`>=` order by `intValue`; `value_of(e) -> Int`; `E334` value on string enum, `E335` missing value, `E336` duplicate value, `E337` string codec on `: Int`). In TS, emitted zero-`enum`-keyword (`BUCKET_SIZE` + `BUCKET_SIZE_MEMBERS`); in Python, `enum.IntEnum` with strict `bool` rejection.
  - Records, mixins & catchall `..rest`: `record R { ...Base, id: Int, ..extra: Map<String, String>(len: 1..) } where self.id > 0` (local/transitive/generic/qualified `...MixIn` expansion, conjoined `where` clauses, `..rest` propagation, `E331` non-record / >1 `..rest` / variant `where` or `..rest`, `E332` cycle, `E333` duplicate field).
  - Unions: Positional or named-field variants (`| ping { ...IdMix, ts: Int, ok: Bool = true }`, `..` pattern punning). `union_style: "tagged" | "external" | "untagged_exclusive" | "untagged"` (`E311`–`E313`, `E315`).
  - Entities, StorePort & `ghost`: `atom Key bound 3`, `entity E bound 3 { key id: Int, unique idx_name(id), index by_k(k), acyclic parent (max_hops: 8), ghost var audit: Int = 0, var st: Status = pending }`, `state { count: Int = 0 }`, `for each`, `next_seq`, `scan_all`, `terminal(x in start: step)`, `join_over(x in iter: expr)`.
- **Callables & combinators**: `grid` (exhaustive & disjoint), `rule` (`match [by priority]` / `{ when ... }`), `|>` pipe operator, 15 total `list_*` combinators (`list_map`, `list_filter`, `list_flat_map`, `list_any`, `list_all`, `list_count`, `list_find`, `list_partition`, `list_dedup_by`, `list_group_by`, `list_take`, `list_sort_by` + `asc`/`desc`, `list_min_by`, `list_max_by`, `list_fold` with `E329`), `check`, `effect`, `query`, `action` (newline-separated statements, no `;`), `invariant`, `assume`, `law [pure|any|reachable]`, `example`.
- **Provenance tags**: Every `because "..."` accepts optional `["ADR-012", "d_123"]`.

---

## Wire Codecs, Direct JSON Schema & Adapters

- **`*WireSchema` vs `*Codec` & modular codegen**: In `--target ts --features app,validator`, `*WireSchema` validates raw wire JSON shape into `app` rules (transform-free, `z.toJSONSchema()`-safe); `*Codec` converts between wire JSON and domain representation (used by `store`/domain boundaries). Configure `[codegen.ts]` with `wire_only = true`, `zod_codecs = "inline" | "split" | "none"`, `zod_codec_file_suffix` (default `".zod-codec.canon.ts"`), `[codegen.ts.areas]`, and `[codegen.ts.imports]` for `/* @__PURE__ */` tree-shaking wrappers, deduplicated `_depth_*` helpers, and cross-area modular imports. Configure `[codegen.python]` with `wire_only = true`, `[codegen.python.areas]`, and `[codegen.python.imports]` for cross-area modular Pydantic imports, unused private type pruning, and lazy `TypeAdapter` caching.
- **Direct `--target json-schema`** (Draft 2020-12, alias `jsonschema`): Lowers records (`..rest` -> `propertyNames` + `additionalProperties` + `minProperties`), numeric enums (`{ type: "integer", enum: [...] }`), unions (`oneOf` / `anyOf` for `untagged`), `Set` (`uniqueItems`), sequential `grid`/`match` (first-match-wins negation), `list_all`/`list_any`/`list_count`/`not list_any`, `size(...)`, `some(<lit>)`, and `rec ... depth N` (`unroll` up to depth 8, else `cyclic_ref`). Configure under `[codegen.json-schema]`: `json_schema: "best_effort" | "strict"` (`strict` emits `E338` on residuals; `best_effort` emits `x-canon-residual-refinements`) and `json_schema_recursion: "unroll" | "cyclic_ref"`.
- **`CodecOptions`** (`binds ... with` > `type codec with` > `area codec with` > `[codec]`): `field_case`, `fields`, `option`, `field_options`, `int` (`"number" | "bigint"`), `bytes_encoding` (`"base64" | "base64url" | "hex" | "raw"`), `variants` (supports `tag_field`, `content_field`, `fields`), `enum_variants`, `strip_prefix`, `union_style` (`"tagged" | "external" | "untagged_exclusive" | "untagged"`), `extra_keys`, `wire_require_defaults`, `decimal` (`"string" | "number"`), `temporal` (`"iso_string" | "epoch_ms" | "temporal_api"`).
- **`<area>.adapter.canon.ts` vs `<area>.adapter-hooks.canon.ts`**: `--features adapter` emits `<area>.adapter.canon.ts` exporting `create<Area>SpecAdapter` (`init(worldSeed, atoms, handles, imported)`, `hydrate(driver, state, handles)`, `actions`/`queries`, `project(driver, handles, audit?)`, `teardown(driver)`), returning a `canon test` `SpecAdapter`. `--features store` emits a separate `<area>.adapter-hooks.canon.ts` bijection helper taking `{ store, inspectPhysicalRows(), hydrateRows(rows), ghostWitnesses? }` and returning `{ store, hydrate(oracle), project(audit?) }`. Automatic wire-enum translation handles `enum_strip_prefix` / `enum_variants` across adapter args/returns/hydrate/project (`binds fn` auto-normalizes disjoint return values and skips overlapping swaps).
- **Top-level `implies` in `[reachable]` laws**: `unwrapTopImplies` only peels parentheses and `@label:` nodes — do not wrap `implies` inside a `let` block; put `implies` at the top level of `{ ... }`, or factor helpers into a `rule` and use `where` inside `{ for any <quantifiers> where <guard>: <body> }` so guard-hit coverage is tracked accurately.
- **Handles & witnesses**: `E506` (outcome mismatch) reports before `E509` (created handles). In `hydrate`, bind local entities via `handles.bind(h, realId)`. Cross-area `given` examples seed constructed `hydrate()` runs without inflating `s0` `[reachable]` coverage. Failures shrink to `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json` (`--replay-witnesses <path>`).

---

## Diagnostics Summary

- **`1xx` Syntax**: `E101`–`E109` (`E104` keyword, `E105` area/file mismatch, `E108` casing, `E109` pipe/lambda).
- **`2xx` Types & Purity**: `E201`–`E229`, `W230` (`return` reads mutated field without `next`), `E231` (invalid `const`).
- **`3xx` Decisions, Wire, Ghost, Decimal, Mixins, Views & Enums**: `E301`–`E306`, `W307`, `W308` (solver timeout), `W309`, `E310`–`E315`, `E320` (ghost erasure), `E322`–`E327` (combinators), `E328`–`E330` (decimals/folds), `E331`–`E333` (record/variant mixins), `E334`–`E337` (numeric enums), `E338`/`W339` (JSON Schema strict residual / warning), `E341`–`E343` (`view` / `pub prose` leak), `E352` (`view` 2-safety non-interference).
- **`4xx` State, StorePort & Laws**: `E401`–`E403`, `W404` (draft statement hole hit), `E405`, `W406` vacuity, `E407`–`E408`, `W409` (solver int bitwidth saturation), `E410`, `W411`–`W412`, `W413` (Cartesian law quantifier product), `E420`–`E427` / `W431` (keyed entities & index prefix).
- **`5xx` Bindings, Hygiene & Secrets**: `E501`–`E513`, `W514` line limit, `W515` duplicate AST skeleton, `E516` cycles, `E517` barrel, `W518`/`E518` Zod-aware `unused_pub`, `E519`–`E522` extended boundaries, `E523`/`W524` stale/orphan codegen lockfile, `W525`/`W526` duplicate contract type / member array, `E527` secret leak (`@laros/celo/ci`), `W528`–`W537` spec/code hygiene, `W538` spec-modeling anti-pattern.
- **`7xx` Governance & Tasks**: `E701`/`W702`, `E703`–`E709` (task contract, scope, weakening, `repro` base/head, clone reimplementation).
- **`8xx` Host Glue, Ports & Workflows**: `E820`–`E828`, `W829`–`W831`, `E832` (workflow cycle / missing return / unbound step). See `reference/host-glue`.

---

## Task Contracts & `PreToolUse` Hooks

- Antigravity `.agents/hooks.json`: `canon hook pre-tool --format antigravity` (`{"decision":"allow"|"force_ask"|"deny"}`).
- Claude Code `.claude/settings.json`: `canon hook pre-tool` (exit `2` + stderr).
- Lifecycle: `canon task init [--phase spec --blind-spec-reads]` -> `canon task context` -> edit scoped specs -> `canon task lock-spec` -> implement scoped code -> `canon task verify` -> `canon task finish` (or `canon task abort`).
- `allow_spec`: `area::symbol`, `+area::symbol`, `+rule area`, `+example area`, `area::area_header`.
- `repro`: `example area::"name"` or `law area::name witness "<path>"` on `spec | binds | adapter("<id>")`.

---

## Modeling Rubric (When to Use What)

Run `canon docs --review` for the full construct-selection rubric and rewrite table:

- **`grid`**: finite multi-factor lookup tables (never recite rows in an `example`; classify 5–7 `Bool` inputs into small `enum`s first, then combine in a 2D `grid`).
- **`rule`**: pure computations and reusable helpers (factor repeated `a` vs `b` pipelines into a private `record` + helper `rule(items, kind)` instead of copy-pasted semicolon-chained `let`s).
- **`law [pure]`**: universal ordering, tie-breaker, symmetry, round-trip, or exemption rules across all inputs (fuzzed by `fast-check`, proved by Z3 SMT).
- **`law [any]` / `law [reachable]`**: single-state invariants / multi-step live adapter properties (keep `implies` at top level or `where <guard>:`, never buried inside `let`).
- **`example`**: ONLY 1–4 line concrete walkthroughs (named `let`s, embeddable via `@["..."]`), stateful traces, deterministic query replay, or bug `repro`s. Never grab-bags of unrelated `expect`s or magic spans.
- **`port` + `workflow`**: multi-step I/O + transactions using statement-level `match` and `step sleep(ms)` (never dummy sentinel `let` matches).

---

## Offline Reference Pages

The full `docs/` corpus is embedded in the `canon` binary:

- `canon docs --full` (alias `--all`): print `LLMS.md` followed by every page listed in `docs/docs.manifest.json`.
- `canon docs --list`: list all embedded page slugs and labels.
- `canon docs <page>`: print one page by full slug or basename (e.g. `reference/language-and-types`, `reference/decision-grids`, `reference/built-in-functions`, `reference/state-and-laws`, `reference/grammar`, `reference/diagnostics`, `reference/wire-codecs`, `reference/cli-and-manifest`, `reference/task-contracts`, `reference/host-glue`, `reference/literate-and-markdown`, `reference/solvers-and-z3`, `reference/workflows`, `testing-and-adapters`, `task-workflow`, `spec-review`, `architecture`, `getting-started`, `case-studies/python-limits`).
