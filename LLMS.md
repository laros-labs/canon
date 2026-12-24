# Canon (`@laros/canon`) — LLM Offline Reference

Executable specifications, decision grids, and differential verification for **TypeScript** (Bun-first / Node 22+, `fast-check`, Zod) and **Python 3.12+** (`hypothesis`, Pydantic).
Install globally via `curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh` (standalone native Bun AOT binary) or `bun install -g @laros/canon` / `npm i -g @laros/canon` for bare `canon` commands, or install locally (`bun add -d @laros/canon` → `bunx canon` / `./node_modules/.bin/canon`).
Docs: https://docs.laros.systems/canon · Full online corpus: https://docs.laros.systems/llms-full.txt · Agent skill: `skills/canon/SKILL.md`.

---

## CLI Quick Reference

| Command                                                                                                                                                                                 | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `canon check [--json] [--draft] [--codegen] [--config <path>] [--target <id>] [--jobs <n>] [--no-cache] [--profile] [--ratchet] [--ratchet-update] [--ratchet-file <path>] [files...]`  | Parse, typecheck, decision-grid completeness/disjointness, `example` execution, cached/parallel runtime checks, TS/Python boundary, clone & ratchet checks, optional `--codegen` freshness check (`E523`), `[governance]` pipe.                                                                                                                                                                                                                                                                            |
| `canon test [--json] [--draft] [--target <id>] [--area <name>]... [--adapter <id>]... [--all] [--runs <n>] [--seed <n>] [--concurrency] [--replay-witnesses <path>] [--coverage-report] [--witness-cache <dir> \| --no-witness-cache] [--quiet-warnings]` | Emit oracles and test `[pure]`/`[any]`/`[reachable]` laws with directed search, witness caching + fresh falsification replay, guard-step minimality, `binds schema`/`binds fn`, twin adapters, `SpecAdapter` fuzzing + shrinking (`E506` before `E509`), single-file/directory witness replay, 2-way concurrency, and BigInt-safe JSON `coverageReport`. `W514`/`W515` stay silenced by default; `--quiet-warnings` hides remaining non-error warnings. |
| `canon fmt [--check                                                                                                                                                                     | --write] [files...]`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Deterministic 2-space canonical formatter (`--check` exits `1` on drift; `--write` formats in place as a no-op alias). |
| `canon codegen [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [--draft] [--check] [files...]`                                                            | Emit TS/Python oracles (`ts`, `python`), zero-dep app contracts (`ts-app`, `python-app`), wire schemas (`ts-zod`, `py-pydantic`), declaration-derived `StorePort` + `InMemory` + `AdapterHooks` (`ts-store`, `py-store`), general adapter factories (`ts-adapter`, `py-adapter`), or custom `CanonEmitter` files (`--check` exits `1` if missing or stale; `[codegen.ts_app]` / `[codegen.ts_zod]` / `[codegen.ts_store]` support opt-in `decimal_runtime = "metior"`). |
| `canon diff [<base_ref>] [--json] [--strict]`                                                                                                                                           | Semantic AST, `grid_flips`, `wildcard_absorptions`, and TS/Python `code_surface` diff vs `<base_ref>` (default `origin/main`).                                                                                                                                                                                                                                                                                                                                                                             |
| `canon task <init\|status\|context\|lock-spec\|verify\|finish\|abort> [--json] [--draft] [--all] [--task <path>]`                                                                       | Manage `.canon/task.canon` contracts (`--mode`, `--area`, `--allow-spec`, `--allow-code`, `--allow-weaken`, `--phase <spec\|code>`, `--blind-spec-reads`, `--concurrency`).                                                                                                                                                                                                                                                                                                                                |
| `canon hook pre-tool [--decision <id>] [--format <claude\|antigravity>] [--spec-lock-mode <deny\|ask>]`                                                                                 | `PreToolUse` guardrail for protected specs, active task scopes, heredoc-aware shell commands, and `--no-verify` blocks.                                                                                                                                                                                                                                                                                                                                                                                    |
| `canon exports [--file <path>]... [--area <name>]... [--json]`                                                                                                                          | Catalog exported TypeScript declarations (following barrel re-exports, aliases, `.js` ESM specifiers, `export * as ns`, and `export default`) with compact signatures and leading JSDoc summaries.                                                                                                                                                                                                                                                                                                         |
| `canon docs [--skill \| --review]`                                                                                                                                                      | Print this offline `LLMS.md` reference (or `SKILL.md` / spec-reviewer checklist) directly from the `canon` binary.                                                                                                                                                                                                                                                                                                                                                                                         |
| `canon skill [print\|install [--global] [--dir <path>]]`                                                                                                                                | Print or install `SKILL.md` into `.agents/skills/canon/` and `.claude/skills/canon/` (or `--global` in `$HOME`).                                                                                                                                                                                                                                                                                                                                                                                           |

Exit codes: `0` ok (or Antigravity `{ decision: "allow" | "force_ask" | "deny" }` JSON) · `1` spec/test/fmt/strict-diff failure · `2` usage/syntax/blocked Claude hook · `3` runner crash.

---

## Minimal `canon.toml`

```toml
[project]
spec_version = "0.9"                 # also accepts "0.8"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
target = "typescript"                 # or "python"

[codec]
int = "number"                        # default (safe-integer guarded); or "bigint"

[targets.typescript]
tsconfig = "tsconfig.json"

# [targets.python]
# python = ".venv/bin/python"         # Python >= 3.12 with hypothesis

[verification]
default_bound = 3
fc_runs = 200                         # override per area via [verification.areas.<name>].fc_runs or per adapter
fc_seed = 42
max_parallel_slots = 2

[boundaries]
siblings_isolated = ["src/packs/"]
no_cycles = true # or { folders = ["src/core/"], except = ["src/core/legacy/"] }
barrel = "index.ts" # or { file = "index.ts", folders = ["src/features/"], except = [] } / array
# enum_branch_allow = [{ enum = "ClaimOp", area = "values", folders = ["src/ranking/"], except = [] }]
# allow_imports = [{ folders = ["shells/site/src/"], local_only = true, allow_packages = [], allow_dynamic = false }]
banned_calls = [{ folders = ["src/domain/"], patterns = ["Date.now", "Math.random"] }]

[hygiene]
max_code_lines = 400
max_spec_lines = 400
max_adapter_lines = 400
min_clone_nodes = 50
min_canon_clone_nodes = 50
near_clone_pct = 85
generated_type_clones = "warn"
generated_member_clones = "warn"
# contract_allowlist = ["src/path.ts::Symbol|area::Type"]
```

---

## `canon 0.8` Language Cheat Sheet

- **Header**: `canon 0.8` then `area <snake_case_name>` matching filename stem (`foo.canon` -> `area foo`). Split large areas across files using `fragment area <name>` (any filename stem; shares namespace, merged `state {}`, and single-writer `E220` boundary with its primary `area`; forbids header clauses `E101`; reports diagnostics on the declaring fragment file; preserves canonical seed ordering across file moves).
- **Area clauses**: `owns code "dir/"`, `owns enum TypeName`, `imports only a, b`, `imports code c`, `reads other_area`, `codec with { ... }`, `binds schema T [for <target>] = "./path"::Export with?`, `binds fn f(x: T) -> R [for <target>] = "./path"::export with?`, `binds adapter id [for <target>] = "./path"::adapter`.
- **Graph & lattice built-ins**: `terminal(x in start: step_expr)` traverses linked option steps with cycle detection (`Option<T>`, `none` on cycle); `join_over(x in iter: lattice_expr)` joins across finite collections (defaulting empty to lattice bottom).
- **Types**: `Unit`, `Bool`, `Int`, `String` (bounds: `len`, `alphabet`, `format: iana_timezone | iso_date | uuid | email | slug`, `sample: [...]`), `Timestamp`, `Duration`, `T?`, `Result<T, E>`, `Set<T>`, `List<T>`, `Map<K, V>`, `(A, B)`, `enum Name = a | b`, `subset Sub = a`, `partition P { A = a, B = b }`, `lattice L = low < mid < high`, `record R { f: T }`, `type U = v1(Int) | v2`, `type Pos = Int where self >= 0`, `opaque type Id`, `atom Key bound 3`, `entity E bound 3 { static k: Key, var st: Status = pending }`, `state { count: Int = 0 }`.
- **Entity defaults**: `create` and `create_each` fill omitted fields with their declared closed, deterministic defaults; explicit values win. Fields without defaults remain required, including options. Defaults cannot depend on state, caller variables, or external bindings, and are checked even if unused.
- **Callables & assertions**:
  - `grid name(a: EnumA, b: Bool) -> Ret because "..." { | a | b | => out | ... }` (exhaustive & disjoint).
  - `rule name(x: T) -> R because "..." = match x { | pat => expr }` or `{ when cond => expr }` (optional `by priority` + `otherwise => expr`).
  - `check c(...) ! Err`, `effect e(...)`, `query q(...) -> Ret`, `action a(...) -> Ret ! Err because "..." { requires ... let ... refuse when c => e f := v return next(state.x) }` (newlines between statements, no `;`).
  - `invariant inv because "..." { ... }`, `assume asm because "..." { ... }`.
  - `law l [pure|any|reachable] because "..." { for any x: T: ... }`. Avoid >256 disjoint products (`W415`); domains >1024 switch to joint sampling.
  - `example "desc" because "..." { given x: Key step r = act(x) expect r == ok(...) }` (`step` only calls `action` or `query`; call `rule`/`grid` directly in `expect`/`let`).
- **Provenance tags**: Every `because "..."` accepts optional `["ADR-012", "d_123"]`.

---

## `SpecAdapter` Contract & Wire `CodecOptions`

```ts
// TypeScript (@laros/canon):
interface SpecAdapter<Driver, OracleState, ActionCall, ActionOutcome, QueryCall = never, QueryOutcome = never> {
  readonly name: string;
  readonly supportsEnvActions?: boolean;
  init(atoms: OracleState['atoms'], handles: InitHandles, imported?: OracleState['imported']): Promise<Driver>;
  step(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>; // { action, result? | error? }
  query?(driver: Driver, call: QueryCall, handles: QueryHandles): Promise<QueryOutcome>;
  project?(driver: Driver, handles: QueryHandles): Promise<Pick<OracleState, 'entities' | 'state'>>;
  hydrate?(state: OracleState, handles: InitHandles): Promise<Driver>;
  teardown?(driver: Driver): Promise<void>;
}
```

- **Python 3.12+**: Implement the same methods (sync or `async def`) receiving/returning `dict` payloads (`{"action": "...", "args": {...}}` -> `{"action": "...", "result": ...}` or `{"action": "...", "error": ...}`). Strict wire decoding rejects `float`/`str`/`bool` for `Int` and validates union variant arity.
- **Handles (`E509` / `E510`)**: Outcome mismatches (`E506`) are reported before created-handle mismatches (`E509`) so adapter errors surface directly. Call `handles.created(kind, realId)` on allocations (matching creation order; `project` required for `2+` allocations of one kind in one step). In `hydrate`, bind every local entity in `state.entities` via `handles.bind(h, realId)`.
- **Automatic Failure Witnesses**: On TS or Python `SpecAdapter` `E506`/`E509` failures, Canon shrinks the counterexample and writes `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json`, printing the `--replay-witnesses <path>` command in the diagnostic hint (`--replay-witnesses` accepts either a single `.json` file or a directory).
- **`CodecOptions`** (`binds ... with` > `codec with` > `[codec]` — works on `binds fn`, `binds schema`, and `binds adapter`): `field_case` (`"preserve" | "camel"`), `fields`, `option` (`"null" | "undefined" | "omit" | "nullish"`), `field_options`, `int` (`"number" | "bigint"` — default `"number"` enforces `Number.isSafeInteger`), `wire` (`"string" | "bytes"`), `variants` (supports union-level `tag_field` default), `enum_variants`.

---

## Diagnostics Summary

- **`1xx` Syntax**: `E101`–`E108` (`E104` reserved keyword, `E105` area/file mismatch, `E108` PascalCase/snake_case).
- **`2xx` Types & Purity**: `E201`–`E229`, `W230` (`return` reads mutated field without `next`).
- **`3xx` Decisions**: `E301`–`E306`, `W307` wildcard absorption, `W309` filter starvation.
- **`4xx` State & Laws**: `E401`–`E405`, `W406` vacuity, `E407`–`E408`, `E410`, `W411`–`W416` (`W413` Alloy subset slice, `W414` draft hole hit, `W415` Cartesian law product, `W416` opaque pass-through `Bool` law).
- **`5xx` Bindings & Hygiene**: `E501` missing export, `E502` schema mismatch, `W503` unverified refinement, `E504`–`E505` boundary violations (`E505` honors `enum_branch_allow`), `E506` oracle mismatch (checked before `E509`), `E507`–`E510` adapter/handle errors, `E511`–`E513` sibling/package/banned-call rules, `W514` line limit (code/test/spec/adapter), `W515` duplicate AST skeleton (code, `.canon`, and adapters), `E516` circular import (boolean or scoped `no_cycles`), `E517` non-barrel internal import (string, table, or multi-rule `barrel`), `W518`/`E518` unused `pub` rules/grids/actions/queries/types (`unused_pub` across `caller_roots`, opt-out via `unused_pub_ignore_areas`; generated companions never trigger `W518`/`E518`), `E519`–`E522` extended boundaries (`require_owned`, `require_extensions`, `test_location_strict`, `forbid_imports`, `allow_imports`), `E523`/`W524` codegen freshness (`--codegen`), `W525` duplicate generated contract type, `W526` duplicate generated member array.
- **`7xx` Governance & Tasks**: `E701`/`W702` (`[governance]`), `E703`–`E709` (task contract, scope, weakening, incomplete diff, `repro` base/head, IR/AST clone reimplementation).

---

## Task Contracts & `PreToolUse` Hooks

- Antigravity `.agents/hooks.json`: `canon hook pre-tool --format antigravity` (stdout JSON `{"decision":"allow"|"deny"}`).
- Claude Code `.claude/settings.json`: `canon hook pre-tool` (exit `2` + stderr).
- Lifecycle: `canon task init [--phase spec --blind-spec-reads]` -> `canon task context` -> edit scoped specs -> `canon task lock-spec` -> implement scoped code -> `canon task verify` -> `canon task finish` (or `canon task abort` to remove a task contract). Enable `[hook] blind_spec_reads = true` in `canon.toml` to block reading `owns code` paths during `--phase spec`.
- `allow_spec` entries: `area::symbol`, `+area::symbol`, `+rule area`, `+example area`, `area::area_header`.
- `repro` targets: `example area::"name" on spec | binds | adapter("<id>")` (supported on both TypeScript and Python targets).
- **Blind-to-code adapter pattern**: Keep `.canon` spec and stateful `SpecAdapter` authoring separate from implementation (`allow_code: [owns(<area>)]` excluding adapters) so an implementation agent cannot fudge `project()`.
