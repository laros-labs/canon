---
name: canon
description: |
  Write, check, format, bind, generate, and verify `.canon` specifications and `.canon/task.canon` contracts with `@laros/canon`.
  Use when authoring `.canon` files, implementing TypeScript, JavaScript, Python, or Rust (Edition 2024) `SpecAdapter` bindings, running `canon check`/`test`/`codegen`, or working under `canon hook pre-tool`.
license: MIT
metadata:
  version: '1.0.0-rc4'
---

# Working with Canon (`@laros/canon`)

Canon specifies domain types, total decision grids, state transitions, wire codecs, JSON Schema Draft 2020-12 schemas, deterministic Markdown docs, bounded workflows, and invariants in `.canon` files and checks live TypeScript, JavaScript (ESM + JSDoc), Python 3.12+, and Rust (Edition 2024) implementations against them.

Offline single-file reference built directly into the CLI binary (`canon docs`) or in any installed repo (`node_modules/@laros/canon/LLMS.md`).
Hosted docs & LLM index: `https://docs.laros.systems/canon` · `https://docs.laros.systems/llms.txt`.

## 1. Essential CLI Commands

Install via `curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh`, `bun install -g @laros/canon` (or `npm i -g @laros/canon`), or invoke `bunx canon` / `./node_modules/.bin/canon`:

```bash
canon check [--json] [--draft] [--codegen] [--changed] [--solver native|z3|auto] [--target <id>] [--area <name>]... [-p <member>] [--jobs <n>] [--no-cache] [--profile] [--ratchet] [--ratchet-update] [files...]
canon test [--json] [--draft] [--solver native|z3|auto] [--target <id>] [--area <name>]... [-p <member>] [--concurrency] [--runs <n>] [--seed <n>] [--replay-witnesses <path>] [--replay-mode exact_live|cross_target|recorded_response] [--coverage-report] [--witness-cache <dir> | --no-witness-cache] [--quiet-warnings]
canon codegen [--out-dir <dir>] [--target ts|js|python|rust|json-schema|markdown] [--area <name>]... [--features app,validator,store,port,oracle,adapter] [--audience dev|user|both] [--doc-lang auto|ts|js|python|rust] [--emitter <module>] [-p <member>] [--check] [files...]
canon exports [--file <path>]... [--area <name>]... [-p <member>] [--json] # Barrel/area export catalog (TS, JS, Python, Rust)
canon fmt [--check] [-p <member>] [files...]    # Canonical 2-space formatting & aligned grid columns
canon diff [<base_ref>] [--target <id>]... [-p <member>] [--json] [--strict] # AST, grid_flips, and target code_surface diff
canon task <init|status|context|lock-spec|verify|finish|abort> # Scoped task contract workflow
canon hook pre-tool [--decision <id>] [--format claude|antigravity] [--spec-lock-mode deny|ask]
canon hook post-tool [--config <path>] [--format claude|antigravity|agent-plugin] [--mode off|warn|block]
canon hook install [--host claude|antigravity|all]
canon docs [--full | --list | --skill | --review | <page>] # Print offline LLMS.md, full docs/, single page, SKILL.md, or review checklist
canon skill [print|install [--global] [--out-dir <path>]]
```

Use unified targets (`--target ts`, `--target js` with aliases `javascript`/`jsdoc`, `--target python`, `--target rust` with alias `rs`) with the universal 6-feature vocabulary (`app` by default, `validator` for Zod 4 / Pydantic v2 / `serde`, `store`, `port` kept separate, `oracle`, `adapter`), `--target json-schema` (alias `jsonschema`) for direct Draft 2020-12 JSON Schema output, or `--target markdown` (alias `md`) for deterministic documentation. Rust targets Edition 2024 only (`[targets.rust] edition = "2024"`); `app`/`store`/`oracle`/`adapter`/workflow modules are 100% `std`-only, and only `validator` (`serde`) requires external crates (`serde` + `serde_json`). Custom `--emitter` plugins import `@laros/canon/emitter-sdk`, implement `CanonEmitter` 1.0 (`EmitProgramInput` / `EmitterProgramBundle`), and configure open `[codegen.<custom>]` tables. In `[workspace]` monorepos, target individual members with `-p <member>` / `--member <member>`. For cross-repo read-only spec reuse, declare `[dependencies]` in `canon.toml` (`package` or `path`, optional `specs_dir`); external areas are never formatted, tested, or emitted standalone, and either link via `[codegen.<target>.imports]` or inline transitively referenced pure definitions.

## 2. `.canon` Syntax Rules & Common Traps

Follow these rules closely — they eliminate almost every agent parse/check error:

- **File header & casing (`E108`)**: Start files with `canon 1.0` (strictly `1.0`; task contracts use `canon task 1.0` and manifests use `spec_version = "1.0"`) and `area <file_stem>`, or split an area across files with `fragment area <name>` (any filename stem; shares namespace, merged `state {}`, and adapter without `use` boilerplate; forbids header clauses `E101`). Types are `PascalCase`; areas, rules, grids, actions, fields, variants, and variables are `snake_case`.
- **Canon 1.0 highlights**:
  - **Literate specs & Markdown (`--target markdown`, alias `md`)**: top-level `#`/`##`/`###` headings plus `prose {}` (dev) and `pub prose {}` (user) blocks with checked `@[Symbol]` / `@embed(...)` references (`E201`, `E320`, `E343`); `--audience <dev|user|both>`, `--doc-lang <auto|ts|js|python|rust>`, `[codegen.markdown]` workspace routing (`docs/reference/literate-and-markdown.md`).
  - **JavaScript target (`--target js`, aliases `javascript`, `jsdoc`)**: zero-build ESM + JSDoc with full 6-feature TS parity, `for js` bindings, and `tsc --allowJs --checkJs --strict` verification.
  - **Z3 SMT & Z3-BMC (`--solver native|z3|auto`)**: pluggable `VerificationBackend` with native `z3` or optional `z3-solver` WASM; proves pure laws, oversized grids, and `view` 2-safety (`E352`), runs bounded multi-step reachability, and replays every SAT witness (`W308` timeout, `W409` int bitwidth saturation; `docs/reference/solvers-and-z3.md`).
  - **Bounded `workflow` declarations**: contextual `[pub] workflow` orchestrating `action`/`query`/`Port.op`/sub-workflows with statement-level `match` (`wf_match`), bounded `for ... limit BOUND` loops (`1..=10_000`), acyclic sub-workflow steps (`step r = sub_wf(...)`), built-in `step sleep(ms)` (`wf_step_sleep`, virtual `elapsedMs` in Core and optional `deps.sleep` when used), parameterized `opaque type Name<T>` passthrough, `field_case = "camel"` on TS/JS workflow inputs, `E822` tx-gap isolation, `E832` acyclicity, `E320` ghost taint, automatic crash-stop and stale-worker verification in `canon test` and `canon task verify`, and automatic `.workflows.canon.{ts,js,rs}` / `_workflows_canon.py` emission under `app` only for areas declaring workflows (`docs/reference/workflows.md`).
  - **Depth-bounded `rec rule ... depth N` & `String` built-ins**: `rec rule` (`1 <= N <= 64`, `Pure` only, mutual SCCs allowed, conservative SMT truncation), code-point `int_to_str`/`slice_str`/`join_str`/`index_of_str`, and `String(format: https_url)`.
  - **`[pub] const` (`E231`)**, **`Bytes` scalar**, **canonical `mixin`**, and **policy-gated `[pub] view` + `declassify(...)`** (`E341`–`E343`, `E352`).
- **Core language features**:
  - **Mixins & catchall records**: `...MixIn` spreads on records and named union variants (conjoined `where`, `..rest` propagation, `E331`–`E333`); mixed fixed-keys + `..extra: Map<K, V>(len: 1..)` catchall records.
  - **Typed numeric enums**: `enum BucketSize: Int = | b_64 = 64 | b_256 = 256` with subsets inheriting `intValues`, numeric `Ord` (`<`/`<=`/`>`/`>=`), `value_of(e) -> Int`, and `E334`–`E337` (forbidding `enum_variants`/`strip_prefix` on `: Int` enums). Zero-`enum`-keyword const maps in TS; `enum.IntEnum` rejecting `bool` in Python.
  - **Strings, collections & numerics**: `String(len: 1.., pattern: "...", format: ..., alphabet: ..., sample: [...])`, `List<T>(len: 1..)`, `Map<K, V>(len: 1..)`, `Decimal(P, S)` (`E328`–`E330`), `Interval<T>`, named union variants (`| by_id { id: String = "" }`), `union_style: "tagged" | "external" | "untagged_exclusive" | "untagged"` (`E311`–`E313`, `E315`).
  - **Direct JSON Schema options (`[codegen.json-schema]`)**: configure `json_schema = "best_effort" | "strict"` and `json_schema_recursion = "unroll" | "cyclic_ref"` under `[codegen.json-schema]` (or per-type/area `codec with { ... }`). `strict` emits `E338` on unlowerable residuals; `best_effort` emits `x-canon-residual-refinements`. `rec ... depth N` unrolls up to depth 8 or switches to cyclic `$ref`.
  - **State, `ghost`, combinators & StorePort**: `ghost` fields/state/rules/blocks (`E310`, `E320`), `|>` pipe + 15 total `list_*` combinators (`E109`, `E322`–`E327`), contextual entity `key`/`index`/`unique`/`acyclic` + `for each` + `next_seq` + `scan_all` (`E420`–`E427`, `W431`).
- **No semicolons between statements (`E101`)**: `action` and `example` bodies separate statements with newlines only. Semicolons appear only inside expression-level `let x = e1; e2`.
- **Reserved words (`E104`)**: Never name enum variants or bindings `ok` or `refuse` (or any of the 114 reserved keywords); they are legal as record field names after `.` or before `:`.
- **Rule bodies**: Expression rules use `= match [by priority] x { | a => ... }` (2-space indent on `|` arms). Block rules `{ ... }` require `when cond => outcome` clauses.
- **`example` statements (`E205`)**: `step` only invokes an `action` or `query`. Evaluate pure `rule` or `grid` functions directly inside `expect` or `let`.
- **Action return state (`W230`)**: Field reads in `action` return expressions read pre-state unless wrapped in `next(...)` (`return next(state.total)`).
- **Avoid Cartesian `W413` blowups**: Split unrelated quantified variables into separate laws or dispatch over one scenario enum. Disjoint products `> 256` and finite domains `> 1024` emit `W413`.
- **Boundaries ergonomics (`[boundaries]`)**: Supports ordered `layers` (flat list, array of stacks, or `{ folders, except? }` tables; `E522` on upward imports — cannot import higher layer, bottom-to-top), positive DAG `[boundaries.graphs."<root>/"]` (`subfolder = ["allowed_sibling", ...]`; `E522` on unlisted edges across TS/Python/Rust), `from_areas`/`to_areas` on `forbid_imports` and `from_areas` on `allow_imports` (resolving `owns code`, `[code_areas]`, and `[codegen.<target>.areas]`), `workspace_packages` (`true` or `{ roots?, except? }`; `E522` on undeclared bare or relative cross-workspace imports, allowing `devDependencies` in test files), `barrel` glob patterns and folder shorthand (`barrel = ["packages/ui/src/*/"]`, defaulting to `index.ts`) plus `auto_barrel` (`"index.ts"` or `{ file, roots?, except? }`; `E517`), optional array defaults to `[]`, and `enum_branch_allow` deriving `folders` from `areas`. Strict longest-prefix `owns code` carve-outs and same-area strict-child `owns glue` carve-outs are allowed without `E825` (`owns(area)` never admits carved-out glue).
- **Secret scanning (`E527`)**: Enable `[hygiene.secrets]` (`enabled` defaults to `true` when the table is present; `@laros/celo/ci`) and run `canon check --changed` in CI; allowlist intentional fixtures only by 64-hex SHA-256 fingerprint in `allowlist_fingerprints`.
- **Semantic spec & code hygiene (`W528`–`W538` + progressive `W514`/`W515`)**: Configure `[hygiene] preset = "none" | "progressive" | "full" | "strict"` and structured subtables `[hygiene.clones]` (`mode = "progressive"`, `steps = [80, 70, 60, 50]`, `min_nodes = 50`, `min_canon_nodes = 25`, `near_pct = 80`), `[hygiene.specs]` (`strictness`, `law_recitation`, `spec_islands`, `domain_opacity`, `unfactored_laws`, `example_bloat`, `witness_redundancy`, `spec_modeling`, `allowlist`), and `[hygiene.code]` (`strictness`, `policy_shadow`, `adapter_honesty`, `code_islands`, `test_hygiene`, `allowlist`), plus top-level `deny` and downward-only `--ratchet` / `--ratchet-update`. `W538` flags finite priority rules, gated boolean soup, stringly `pub` code outputs, unrolled indexed fields, and unmarked ghost counters. See `docs/reference/spec-hygiene.md` and `docs/reference/code-hygiene.md`.

### Modeling Rubric (When to Use What)

Run `canon docs --review` for the full rubric and checklist. Quick rules:

| Need | Use | Avoid |
| --- | --- | --- |
| Closed categories / subsets / monotonic tiers | `enum`, `subset`, `partition`, `lattice` | Raw `String` codes / `Int` magic numbers |
| Finite multi-factor lookup / policy table | `grid` (exhaustive & disjoint) | 5–7 positional `Bool`s, `if/else` chains, or row-by-row `example`s |
| Repeated pure pipeline (`a` vs `b`) | Private `record` + helper `rule(items, kind)` | Copy-pasted `let a_x = ...; let b_x = ...;` semicolon walls |
| Universal ordering, tie-breaker, round-trip, exemption | `law [pure]` (`fast-check` + Z3) | Grab-bag `example`s with magic numbers |
| Single-state / multi-step live property | `law [any]` / `law [reachable]` (top-level `implies` or `where`) | `implies` buried inside `let` |
| Doc walkthrough, stateful trace, query replay, bug `repro` | `example` (1–4 lines, named `let`s) | Grid recitations or 10+ unrelated `expect`s |
| Multi-step I/O + transactions | `port` + `workflow` (stmt `match`, `step sleep(ms)`) | Dummy sentinel `let` matches |

Classify 5–7 `Bool` inputs into small per-subject `enum`s (`grid route_fit(...) -> RouteFit`), then combine them in a 2D `grid`. Keep `example`s short; move every universal rule to `law [pure]`.

## 3. Binding Live Code (TypeScript & Python 3.12+)

Header clauses inside `area <name>` (endpoints resolve relative to the `.canon` file):

```text
area billing
  owns code "src/billing/"
  owns enum BillingTier
  binds schema BillingTier = "../src/billing/models.ts"::BillingTierSchema
  binds fn calc_fee(cents: Int) -> Int for typescript = "../src/billing/fees.ts"::calcFee
  binds fn calc_fee(cents: Int) -> Int for python = "../billing/fees.py"::calc_fee
  binds adapter memory = "../tests/billing.adapter.ts"::billingAdapter
```

- **Codec precedence**: `binds ... with` > `type codec with` > `area codec with` > `[codec]` in `canon.toml`.
- **`*WireSchema` vs `*Codec` & `[codegen.ts]` options**: Use `*WireSchema` to validate raw wire JSON into `app` rules (`z.toJSONSchema()`-safe); use `*Codec` at `store`/domain boundaries. Configure `wire_only = true`, `zod_codecs = "inline" | "split" | "none"`, and `zod_codec_file_suffix` (default `".zod-codec.canon.ts"`). Cross-area modular Zod imports use `[codegen.ts.areas]` & `[codegen.ts.imports]`; generated Zod schemas emit `/* @__PURE__ */` tree-shaking wrappers and deduplicated `_depth_*` recursion helpers.
- **Python strict wire decoding & `[codegen.python]` options**: Set `[codec] int = "number"` for JSON/Python `int`. Both Python runners and Pydantic `IntEnum` validators reject `bool`, `float`, and `str` for `Int` and numeric enums. Configure `wire_only = true`, `[codegen.python.areas]`, and `[codegen.python.imports]` for cross-area modular Pydantic imports (preserving nominal class identity across areas via same-dir package/script dual imports and cross-dir relative/fallback imports), unreferenced private type pruning, and lazy `TypeAdapter` initialization.
- **Adapters & handles (`E506` / `E509` / `E510`)**:
  - Prefer the generated `create<Area>SpecAdapter` (`--features adapter` in `<area>.adapter.canon.ts`) over hand-written raw `SpecAdapter` boilerplate:
    ```ts
    export const liveAdapter = createOrdersSpecAdapter<OrderDriver>({
      name: 'live_orders',
      supportsEnvActions: true,
      async init(_worldSeed, _atoms, handles, imported) {
        const driver = await buildIsolatedDriver(); // unique DB schema/tenant/tx per run
        await hydrateImportedWorld(driver, handles, imported);
        return driver;
      },
      hydrate: (driver, state, handles) => hydratePhysicalRows(driver, state, handles), // bind real IDs via handles.bind(h, id)
      actions: { place_order: async (driver, args, handles) => (await runPlaceOrder(driver, args, handles)).result },
      project: (driver, handles, audit) => projectPhysicalRows(driver, handles, audit), // read real rows back; never mirror spec state
      teardown: driver => disposeIsolatedDriver(driver),
    });
    ```
  - **Two distinct generated adapter files**:
    - `<area>.adapter.canon.ts` (`--features adapter`): exports `create<Area>SpecAdapter({ name?, init, hydrate?, actions, queries?, project, teardown?, capabilities?, supportsEnvActions?, ghostWitnesses? })` returning a `canon test` `SpecAdapter`.
    - `<area>.adapter-hooks.canon.ts` (`--features store`): exports a separate StorePort bijection helper taking `{ store, inspectPhysicalRows(), hydrateRows(rows), ghostWitnesses? }` and returning `{ store, hydrate(oracle), project(audit?) }` (NOT a `canon test` `SpecAdapter`).
  - **Automatic wire-enum translation**: When `enum_strip_prefix = true` or `enum_variants` renames members, `create<Area>SpecAdapter` translates enums `toWire` on action/query args & `hydrate` and `toDomain` on results & `project` (including nested `Option`, `Result`, collections, and records). For `binds fn`, `canon test` auto-normalizes disjoint **return values** (`wireToCanon`), leaves arguments untouched for host compatibility, and skips translation on overlapping swaps (`hasOverlap === true`).
  - **Top-level `implies` in `[reachable]` laws**: `unwrapTopImplies` only peels parentheses and `@label:` nodes. Never hide `implies` inside a `let` block (`let x = ...; (x.ok implies x.valid)`) — put `implies` at the top level of `{ ... }`, or factor the helper into a `rule` and use `where` inside `{ for any <quantifiers> where <guard>: <body> }` so antecedent guard-hit coverage is tracked accurately.
  - **Handles & witnesses**: `E506` (outcome mismatch) reports before `E509` (created handles). Call `handles.created(kind, realId)` in creation order; bind local entities with `handles.bind(h, realId)` in `hydrate`. Cross-area `given` examples seed `constructed` `hydrate()` runs without contaminating `s0` `[reachable]` coverage. Failures shrink to `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json`; replay via `canon test --replay-witnesses <path>`.
  - **Test-retirement checklist**: Retire handmade tests that duplicate `.canon` decision grids, pure transition laws, or Zod/Pydantic/Serde wire schemas once `canon test --coverage-report` confirms coverage. Keep real DB/RLS isolation, migration, crypto, transport/streaming, and UI/integration tests.

## 4. Working Inside a Locked Repo (`canon task`)

When `.agents/hooks.json` or `.claude/settings.json` runs `canon hook pre-tool`:

1. **Do not touch `specs/*.canon` or `canon.toml` unprompted** — edits without an active `.canon/task.canon` contract (or explicit user unlock) are blocked. Never pass `git commit --no-verify` / `-n` / `HUSKY=0`.
2. **Start a scoped contract**:
   ```bash
   canon task init bugfix "Short description" --area <area> --draft
   canon task init feature "Short description" --area <area> --allow-spec "+rule <area>" --allow-code "owns(<area>), tests/"
   canon task init feature "Spec first" --area <area> --phase spec --blind-spec-reads
   ```
   Syntax reminder: `init` accepts `--mode`, `--title`, `--base`, `--phase <spec|code>`, `--blind-spec-reads`, `--area`, `--allow-spec`, `--allow-code`, `--allow-weaken`, `--concurrency`, `--draft`, and `--force`. `--allow-spec` uses `+rule area`, `+example area`, `area::symbol`, `+area::symbol`, or `area::area_header`. Use `--allow-weaken` for intentional contract weakening, `canon task lock-spec` to freeze specs (`phase: code`), and `canon task abort` to drop an active contract.
3. **Separate adapter authoring from implementation**: Keep stateful `SpecAdapter` files outside the implementation agent's `allow_code` scope (blind-to-code adapter pattern).
4. **Reuse before writing new helpers**: Run `canon task context` first (`E709` / `W515` catch duplicate reimplementations).
5. **Verify & finish**: Replace the scaffold `repro` placeholder with a failing `base` example, implement the fix, run `canon task verify`, then `canon task finish`.

## 5. Host Glue, Ports & Workflows

- **`owns glue "<dir>" implements <roles>`**: Declares adapter ownership (`store`, `externs`, `ffi`, `surface`, `port(P)`, `component(C)`). Multiple roles on one path must be explicit; `owns(area)` admits only `owns code`, while `owns_glue(area[, role])` and `owns_all(area)` admit glue paths against locked baseline ownership.
- **`extern fn` & `given fn`**: Deterministic host computations (including generic `extern fn<T, ...>` emitted natively for TS, Python 3.12+ PEP 695, and Rust) with `requires`/`ensures [res =>]` contracts, offline stubs (`E820`), live target bindings (`E821`), main injection (`create<Area>Rules`, `bind_<area>_app`, `InMemory<Area>StorePort` with `externs`), live determinism/`Bytes`-aliasing/always-`err` probes, and strict `extern_provenance` rejecting `simulated: true` on live replay/conformance.
- **`port` & `op`**: External effect capabilities returning `Result<T, E>` (`E823`), isolated from pure/contract/transactional contexts (`E822`), emitted via `--features port` with async reordering fakes, `(port, op, key)` receipt scoping, and telemetry. `canon test` automatically runs TS/Python 6-schedule fakes + `E822` tx traps (labeled `port_fake_schedule (simulated)`) and accepts repeatable `--port-provider <Port>=<path>::<export>` for `live_port_provider` checks.
- **Demand-driven SQL Store Driver (`E828`)**: `SnapshotEnvelope`, `ReadTicket`, `LoadedSlice`, `MutationBatch`, `TurnResult`, `createSqliteAdapter` (accepts both `bun:sqlite` `Database` and `node:sqlite` `DatabaseSync`, normalizing `null` misses to `undefined`), `executeSqlDecisionTurnLoop`, and `createSqlStorePort` exported from `@laros/canon/targets/ts` with atomic batch validation, request-fingerprinted receipts, and shared `Symbol.for("canon.activeTxContext")` `E822` traps (native Rust C-ABI binary & UI machines deferred).
- **Bounded `workflow`**: Orchestrates `action`, `query`, and `Port.op` steps (with statement-level `match`, `step sleep(ms)`, `opaque type` passthrough, and `field_case = "camel"` on TS/JS inputs) with `E822` isolation, `E832` cycle/return/binding checks, `E320` ghost taint, crash-stop + `A -> B -> A` stale-worker verification, and TS/JS/Python/Rust codegen (`docs/reference/workflows.md`).
- **Diagnostics**: `E820`–`E828`, `W829`–`W831`, `E832`. See `docs/reference/host-glue.md`.
