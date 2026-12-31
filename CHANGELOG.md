# Changelog

All notable changes to `@laros/canon` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0-rc4] - 2026-12-31

### Added

- **Track 1 — Deterministic Unicode Code-Point `String` Built-ins**: Added `int_to_str(n)`, `slice_str(s, start, end)`, `join_str(parts, sep)`, and `index_of_str(s, sub[, from_cp])` with strict Unicode scalar-value semantics across Core, Z3 SMT (guarded negative `int_to_str`, clamped `slice_str`/`index_of_str`, literal-unrolled `join_str`, open symbolic lists stay non-`proved`), TS, JS (`checkJs`), Python 3.12+, Rust Edition 2024 (`-D warnings`), and Markdown verbalization.
- **Track 2 — Workflow Expressiveness**: Added bounded workflow loops (`for item in iter limit BOUND { ... }`, `1..=10_000`, canonical `Set` order, fail-closed bound check, loop-aware crash-stop/stale-worker frame continuation), acyclic sub-workflow composition (`step r = sub_wf(...)` / `area::sub_wf(...)`, transitive `<Caller>Deps` merging, `refuse`-free enforcement, ghost taint propagation, shared call-frame stack for interleaving verifiers), and parameterized `opaque type Name<T, ...>` (`E204` arity check, concrete instantiations across `port` + `workflow`).
- **Track 3 — Depth-Bounded Structural Recursion (`rec rule ... depth N`)**: Added `["pub"] ["ghost"] rec rule ... depth N` (`1 <= N <= 64`, `E101`/`E227`/`E212`/`E210`, Tarjan SCC mutual recursion when every member is `rec rule`, `_rem` depth budget in Core & all 4 targets with unchanged public wrapper signatures, capped e-graph inlining, and conservative Z3 SMT truncation sentinel preventing unbounded `proved` verdicts).
- **Track 4 — `String(format: https_url)` & Public `DecodeError`/`DecodeResult<T>` Contract**: Added pure `https_url` format validation across Core, TS/JS/Zod, Python/Pydantic, Rust, and Draft 2020-12 JSON Schema (conservative SMT handling), verified public `DecodeError`/`DecodeResult<T>` exports and no-secret-value-leak behavior, and documented the contract in `docs/reference/wire-codecs.md`.

### Fixed

- Fixed Rust `DecodeError` path formatting to omit the leading dot on root-level fields (`"endpoint"`, `"items[0].endpoint"`), matching TS, JS, and Python deterministically.
- Fixed `interpretLawSmtResult` in `src/core/smt/law.ts` to treat a zero-quantifier `sat` verdict with omitted `modelText` as a valid empty-binding witness instead of `unknown` (`budget_exhausted`).
- Fixed all Neon High review findings on `rc4`: inlined private `rec rule` `_rem` guards across TS/JS/Python/Rust workflows, `__canon_rec_rem` param collision fix in Rust, unbound refusing action rejection on stepped sub-workflows (`E832`), strict `https_url` IPv6 hextets / non-leading-zero ports / `U+FEFF` BOM parity across all targets + JSON Schema, code-point `_wfCmp` and `_wf_sort_set` canonical `Set` ordering in `wf_for`, `validateTruncatedWitness` for depth-truncated Z3 `sat` models + explicit BMC `rec rule` handling, `_SubDepsN::state()` snapshot structs and caller unused `state` cleanup in Rust, cross-area nominal type qualification in Rust workflow traits, remaining leading-dot `DecodeError` paths in Rust, cross-area `appSuffix`/`importsCfg` in TS `resolveCrossAreaWorkflowsFrom`, cross-area `wf_step_port` owner state in Core, generic `opaque type<T>` Markdown target surfaces, and 5 stale Canon 1.0 dogfood adapter fixtures.

## [1.0.0-rc3] - 2026-12-30

### Added

- **Post-Edit `.canon` Hygiene Hook (`canon hook post-tool` & `canon hook install`)**: Added fast scoped `PostToolUse` checking across native Antigravity (`protojson` `overwriteResult`, never `decision`), portable `agent-plugin`, and Claude Code (advisory or `block` on errors/`[hygiene].deny`), new `[hook].post_edit_hygiene = "off" | "warn" | "block"` (default `"warn"`), `.canon/task.canon` validation, multi-fragment loading with parse-error cascade suppression, monorepo `extends = "//"` routing, idempotent `canon hook install`, and a `canon task init` setup hint.
- **Expanded Spec Hygiene (`W538`, `W532`, `W533`)**:
  - `W538` (on by default): added `parallel_let_pipeline`, `gated_boolean_soup` on `GridDecl`, and `constant_zero_entity_fields` in `canon_spec_modeling.canon` and `src/core/hygiene/spec-modeling*.ts`.
  - `W532`: added `mixed_stateful_pure_dump`, `unbacked_pure_sweep_or_grab_bag`, and `redundant_given_defaults` (assigned `create` only).
  - `W533`: added `grid_recitation` (fires even in single-example areas, exempting `@["..."]` prose walkthroughs and `binds fn`/`extern fn` grids).
- **Construct Selection & Modeling Rubric**: Added the decision table, hard `grid` vs `law` vs `example` rules, and anti-pattern rewrites to `docs/SPEC_REVIEW.md` (`canon docs --review`), `skills/canon/SKILL.md`, and `LLMS.md`.

### Changed

- **`canon fmt` Multi-Line `let` Spines**: Unwinds contiguous `let` chains onto indented lines (`k >= 2`, multiline RHS/tail, comments, or >100 cols) while keeping short single `let`s inline and preserving trailing comment ownership.

### Fixed

- Fixed `parseCanonAreaHeaderName` to skip Canon `--` line comments.
- Fixed Neon review findings on `rc3`: recovered-AST parse-error cascade suppression, `set_comp`/`map_of.comp` traversal and stateful/entity builtins (`instances`, `live`, `scan_all`, `at`, `next`, `once`, `historically`, `unchanged`, `unchanged_all`) in `examples-witness-extra.ts`, `let` trailing/leading-value comment handling in `formatter/expr.ts`, `map_empty()` in `isZeroInitExpr`, explicit `ratchet_file` opt-in and out-of-`specs_dir` isolation in `hook-post-run.ts`, `hook install --config` error reporting, strict `maxLines` truncation off-by-1, and object/string failed-edit detection in `hook-post.ts`.

## [1.0.0-rc2] - 2026-12-30

### Added

- **Wave 3 Workflow Ergonomics & LCOV**: Added statement-level `match` (`wf_match`), built-in `step sleep(ms)` (`wf_step_sleep`, with virtual `elapsedMs` in Core, crash-stop boundary checks, `Duration` conversion, and optional `deps.sleep` fallback) across Core, TypeScript, JavaScript, Python, and Rust, `opaque type` passthrough in `port` and `workflow`, `[codec] field_case = "camel"` on TS/JS workflow `input` objects, and automatic pure re-export barrel exclusion (`isPureBarrelSource`) in Canon LCOV coverage summaries.

### Changed

- **Idiomatic Rust Edition 2024 Overhaul**: Replaced `if/else` grids with exhaustive `match` and explicit `skip when` panic arms, fixed `BTreeSet` subset ops, derived `Copy`/`Default`, dropped the `fn_` prefix (seeding reserved generated helper names), borrowed non-`Copy` read-only params, fused lazy iterators, emitted borrowing `Serde<T>Ref<'a>`, trimmed the preamble to `#![allow(dead_code)]`, added `Display`/`Error` (`Err: fmt::Debug`) on `StepOutcome` and `WorkflowOutcome`, dropped `*Input` workflow wrappers for direct borrowed/`Copy` params, and collapsed Rust workflow emitters onto the shared Wave 1 emitters.
- **Docs & Embedded `canon docs`**: Refreshed `docs/reference/{workflows,grammar,cli-and-manifest}.md`, `docs/TESTING_AND_ADAPTERS.md`, `LLMS.md`, and `skills/canon/SKILL.md` for Wave 3 workflows, `exports = "auto" | "pub_only"`, workspace `--area` fan-out, and barrel LCOV exclusion.

### Fixed

- **TS/JS Validator & View Codegen**: Aligned `zod-emitter.ts` and `zod-modular.ts` with `resolveTsAppExportFilter` under `exports = "auto"`, fixed stack overflow on internal recursive types referenced by `pub` records (inline and split), skipped empty view-only split codec files, aligned view Zod vs TS optionality across `undefined`/`omit`/`null`/`nullish`, and widened `redact ... else <expr>` view Zod schemas with `z.union(...)`.
- **TS/JS/Python Workflows & `E518`**: Matched modular TS/JS union shapes (`kind` + `args[i]` for positional unions, `tag` + wire field names for named-field unions) in `wf_match` and variant construction, honored `enum_strip_prefix`/`enum_prefixes`/`enum_variants`/`field_case`/`x in Subset`/`option = "undefined"` in TS/JS workflows, added `enum_strip_prefix`/`enum_prefixes` resolution in Python `wf_match`, omitted unused TS workflow param locals, preserved transitive `exports = "auto"` types under `--area`, credited `pub workflow` callers and `wfDeps` in `E518`, and scoped workspace `--area` fan-out to owning members.
- **Core, Checker, Prose & Markdown**: Fixed `defaultPlaceholderValue` to handle `refined_alias` before `unwrapType`, tightened `wf_match` exhaustiveness (`in_subset` expansion, union payload catch-alls, primitive/tuple `E302`, `stmtsAlwaysReturn`), enabled `view` calls in `example` blocks and cross-area entity views, tracked `WorkflowDecl` call sites and `wf_step_port` in `W529`, resolved named invariants in `prose {}` (`E343` in `pub prose {}`), fixed `isPureBarrelSource` statement splitting, skipped literate `#` headings in `parseCanonAreaHeaderName`, and fixed Markdown `enum_strip_prefix` (`??` precedence and auto-stripping).
- **Rust Edition 2024 `-D warnings` & Review Fixes**: Fixed `skip when` precedence, AST-driven unused binders (`x: _` instead of `_x`), `r#` keyword binder lookup, zero-alloc `List` `in` checks, `bytes` ordering, `__`/`_` hygiene attributes, bracket/brace/string-aware `stripOuterParens`, `wf_match` exit reachability, recursive `Box<Tree>` unboxing, read-only `let state`, unused inlined rule/query params, real standalone `WireValue` enum emission, empty-area serde import omission, union decode precedence, string-stripped `use super::<area>::*;` detection, and synced `tests/rust-self-dogfood.test.ts` to Canon 1.0 `TargetFeature` variants.

## [1.0.0-rc1] - 2026-12-30

### Added

- **Pluggable `VerificationBackend`, Z3 SMT & Z3-BMC**: Added `--solver native|z3|auto` backed by `z3-solver` WASM and native `z3` discovery, escalating unbounded laws, oversized decision grids, `view` 2-safety non-interference (`E352`), and bounded reachability BMC through a strict replay trust boundary.
- **Bounded `workflow` Declarations**: Added end-to-end `workflow` support (`step`, `compensate`, `refuse`, `ensures`, `E832` cycle and workflow-to-workflow checks), crash-stop and stale-worker interleaving verification, auto-wired `canon test` and `canon task verify` execution, and TypeScript, JavaScript, Python, and Rust codegen.
- **Literate Prose & Deterministic Markdown Compiler (`--target markdown` / `md`)**: Added top-level `#`/`##`/`###` headings, `prose { ... }` and `pub prose { ... }` blocks, compiler-checked `@[Symbol]`/`@[Owner.member]`/`@[area::Symbol]`/`@["example title"]`/`@embed(...)` references (`E201` unresolved, `E320`/`E343` leak guards), Composable English contracts paired with 4-language API surfaces, `--audience dev|user|both`, `--doc-lang`, and `[codegen.markdown]` workspace doc routing.
- **First-Class JavaScript (`ESM + JSDoc`) Target (`--target js` / `javascript` / `jsdoc`)**: Added `[codegen.js]` with all 6 universal features, `for js` bindings, AST-sound TS-to-JSDoc lowering verified under strict `tsc --allowJs --checkJs --strict --noEmit`, and Release Gates 3, 4, 5, 7, and 8 parity.
- **Canon 1.0 Emitter Contract & `@laros/canon/emitter-sdk`**: Finalized `CanonEmitter<TOptions>`, `EmitProgramInput`, `EmitterProgramBundle`, `CanonTargetPlugin`, universal 6-feature vocabulary (`app | validator | store | port | oracle | adapter`), open `[codegen.<custom>]`, and package exports for `./emitter-sdk`, `./targets/js`, `./targets/markdown`, and `./targets/json-schema`.
- **Stateful Query Replay & Coverage-First Scheduling**: Added `src/core/query-schedule.ts` driving deterministic example query replays and coverage-first query selection across TypeScript, JavaScript, Python, and Rust.

### Changed

- **`canon.toml` & CLI Consolidation (Tiers 1–2)**: Added inherited top-level `[codegen]` defaults with a table-driven family parser, universal `validator_file_suffix` and `exports` (default `["app"]` everywhere), TS default `.canon.ts` (replacing `.gen.ts`), optional Python `file_suffix` (default `_contract.py`), `[codegen.json-schema]`, structured `[hygiene.{clones,specs,code,secrets}]` subsections, `allow_packages` in `[boundaries]`, `option-schemas.ts` workspace dispatch, repeatable `--area` on `check`/`codegen`, `-p`/`--member` on `fmt`/`diff`/`exports`, repeatable `--target` on `diff`, `--replay-mode` on `test`, `canon skill install --out-dir`, markdown-only `--audience`/`--doc-lang` validation, and a frozen `canon test --json` shape (`{ ok, diagnostics, ... }`).
- **Diagnostic Re-homing, Version Bump & Documentation**: Re-homed `W539`→`W538`, `W415`→`W413`, and `W414`→`W404` for zero diagnostic gaps, bumped `@laros/canon` to `1.0.0`, and refreshed reference docs (`docs/reference/{literate-and-markdown,solvers-and-z3,workflows}.md`, `README.md`, `LLMS.md`, and `skills/canon/SKILL.md`).

### Removed

- Removed all pre-1.0 legacy shims, compatibility flags, and dead options: `pub_only`, legacy suffix keys, `--coverage-guided`, `--write`, `semantic_compat`, `ts-oracle`, dead Python wire/schema keys, flat `[hygiene]` keys, and reserved Alloy diagnostic codes.

### Fixed

- **Rust Edition 2024 Target**: Added `concat_str` and `Map` `put`/`remove`/`entries` lowering, fixed empty-collection `E0282` inference and binary-op parenthesization, aligned `div`/`mod` parity with Core, made query replay fail closed with `requires`-guarded sweeps, and aligned `port: 'feat_port'`, `routedToWorkspace`, and `lockKey` scoping.
- **Final Bug Pass (F1–F5) & Lint Cleanup**: Serialized `z3-wasm` calls and guarded `malloc`/`del_context`, preserved `collectedMatches` under async solvers, updated `ProofStrength` `int_bits: Int(min: 0)`, tightened `replay-value` validation for `timestamp`/`duration`/`interval`/enum `intValue`, branch-guarded conditional `declassify` in `view` 2-safety SMT, fixed Core `view` `redact` bare-field lowering via `selfFieldAliases`, fixed strict `checkJs` double-cast/recursive-arrow/type-namespace lowering, isolated `for js` vs `for ts` codecs/adapters/repros, stabilized TS/JS `fast-check` shrinking, fixed Python `_sample_fallback` coverage and decimal wire regex escaping (`\\.`), fixed double `gen_dir` nesting in `json-schema` and `markdown` emitters, removed duplicate `docs/reference/prose-and-markdown.md`, and cleared all 34 lint warnings to zero.

## [0.10.1] - 2026-12-29

### Added

- **Host Glue Waves 1–4 & Unified `[codec]`**: Unified `*.types.canon.ts`, `*.ports.canon.ts`, and `*.externs.canon.ts` codegen with `[codec]` casing/encoding settings, centralized naming and codec helpers, `deny = ["W*"]`, role-aware `W829`, auto codegen maps, `@canon-allow` pragmas, custom elements, and positive boundary DAGs (`from_areas`/`to_areas`, same-area `owns glue` carve-outs).
- **`async extern fn` (Spec-First, Core + 3 Targets)**: Added contextual `[pub] async extern fn` with strict effect coloring (`E231` in `const`, `E824` direct/transitive/cross-area in `rule`/`grid`/`view`/`invariant`/extern contracts; allowed in `action`/`query`/`check`/`effect`/`example`), async live probes in TypeScript (with sync-returning-thenable `E506`) and Python (`_ext_maybe_await` with coroutine close and active-loop safety), TypeScript `Promise<T>` + `async`/`await` wrappers, Python `async def` + `await` wrappers, and Rust Edition 2024 RPITIT (`impl core::future::Future + Send`) with zero-unsafe `std`-only `canon_block_on`.
- **Coverage, Coverage-Guided Trace Fuzzing & Mutation Testing**: Added native `--coverage` with LCOV export (resolving `[code_areas]`/`[codegen.ts.areas]`, excluding pure re-export barrels, and listing 0%-hit functions), `--fuzz` V8 coverage-guided trace fuzzing (with example-prefix seeding and capped mid-trace probing), and `--mutation` isolated AST mutation testing (auto-scaled timeout from baseline runtime, file-first mutant stratification).
- **Adapter & Spec-Modeling Hygiene**: Added `W420`–`W422` thin-adapter lints (incl. adapter-imported helper line caps under `W514`), `W539`/`W540` spec-modeling hygiene checks, recursive `Option`/`Result` destructuring in `example` (`step`/`let`), pairwise + guard-driven novelty exploration for forward reachability (`W412`), and expanded `E824` `ensures` lowering (`starts_with`, `ends_with`, `contains`, `is_some`, `is_none`, `unwrap_or`, `in`/`not in`, `ok`/`err`/`some` constructors) across TypeScript, Python, and Rust.

### Fixed

- Fixed parameter shadowing in generated glue wrappers: renamed outer wrapper locals in TypeScript `createGuarded*`, `guard*`, and `createFake*` (`_canonRaw`, `_canonWrapped`, `_canonOpts`, `_canonTxCheck`, `_canonOptions`, `_canonRunStep`) and Rust `Fake*Port` (`_canon_step`, `_prev_frame`, `_cached`), and conditionally imported `BTreeMap` in Rust ports only when `@idempotent` ops are present.
- Fixed `W515` near-clone false positives in `extern-probes.ts`, `W536` false positives on `implements` classes, `W421` dynamic property comparisons, `IDEM_CONFLICT` when `idempotency_key` is field 0, duplicate `_O_<View>` emissions in modular TS codegen, missing `pub const` / non-`pub` enum imports and unused helpers in `*.externs.canon.ts` / `*.ports.canon.ts` / `*.zod.canon.ts`, `Bytes` wire-type mismatches in `*.ports.canon.ts`, AOT port runner subprocess spawning, and `Option<Enum>` codec handling in `binds fn`.

## [0.9.1] - 2026-12-27

### Added

- **Semantic Code Hygiene Engine (`W534`–`W537` + Semantic `W515` + 3-Target Pillar 5 Parity)**: Added `[hygiene].code_strictness` (`standard` | `warn` | `strict`), per-check overrides (`policy_shadow`, `adapter_honesty`, `code_islands`, `test_hygiene`), and `code_hygiene_allowlist` across **TypeScript**, **Python 3.12+**, and **Rust Edition 2024**.
  - `W534` (`policy_shadow`): Shared pure-Core `CodeExprAst` → `CanonNormNode` e-graph matcher with structural role-signature parameter alpha-renumbering, `refined_alias` domain tracking, canonical `if` orientation, multiset `+`/`*` sorting, `byExactKey`∪`byWireKey` union, and `>= 75%` shingle drifted policy-shadow detection.
  - `W535` (`adapter_honesty`): Oracle-echo and rule-import ban on non-`owns code` `binds_fn` files, 1-call generated-rule passthrough detection in `owns code` `binds_fn` exports, hollow adapter hook detection, bidirectional domain double-casts, and unchecked `JSON.parse`/`json.loads`/`serde_json::from_str` bypasses (single-emit, excluding built-in utility/std types).
  - `W536` (`code_islands`): Transitive BFS liveness from package/workspace/crate entrypoints and `binds` targets (handling default/`export * as ns`/local re-exports, `__init__.py`, and Rust `pub use`), word-bounded revision-affix twins, and unfactored record field shadow twins (`>= 4` shared fields, Jaccard `>= 0.80` or containment `>= 0.85`).
  - `W537` (`test_hygiene`): Vacuous/trivial assertion detection (incl. `.not`/`.resolves`/`.rejects`, `with raises`, `#[should_panic]`, `assert_matches!`), test-scoped `spyOn` / `mocker.spy` precision, assertion-level constant recitations on `0`-`where` equality/match/if pure laws, and per-group distinct-callee unrolled clone groups (`>= 3`).
  - Semantic `W515` normalization and full Python & Rust Pillar 5 parity (`W518`/`E518` `unused_pub`, `W525`/`W526` honoring `contract_allowlist`, error severities, `#[cfg(test)]`, and `MatchOr` / exact `match` arm boundaries).
- **Ratchet & Check-Cache Soundness**: Added deterministic `#2`/`#3` ordinal multiplicity keys and `deny`-error `seen*` preservation in `src/core/hygiene-ratchet.ts`, persisted `specHygieneRatchetKey` across `CachedDiagEntry` serialize/deserialize (fixing cached `canon check --ratchet` invariance), and hashed `binds_fn`/`binds_adapter`/`binds_schema`, non-`pub` decls, and workspace sub-package `package.json` files in `computeTargetHygieneCacheKey`.
- **Self-Dogfood & Documentation**: Eliminated circular `*.rules.canon.ts` imports in `tests/dogfood-adapters/{rust-binds,rust-store-binds,rust-serde-binds,consolidation-t1-binds}.ts`, removed circular `resolve_runner_seed` from `specs/canon_targets/canon_typescript.canon`, removed redundant `task_repro_kind_exclusive`, deduped internal `W515` clones (`canon check --codegen --json` → `[]`), added `docs/reference/code-hygiene.md`, updated `docs/docs.manifest.json`, reference guides, `LLMS.md`, `README.md`, and `SKILL.md`, and synced the embedded offline docs corpus.

### Fixed

- Preserved raw IR node counts (`rawIrExprSize`) in `law-recitation-fold.ts` and `skeleton.ts` so algebraic folding cannot deflate node counts below non-interference slice or `min_canon_clone_nodes` thresholds.
- Extracted zero-`typescript` `src/targets/ts/workspace-pkg-files.ts` so `dist/cli/bin.js` runs cleanly without `node_modules/typescript`.
- Scoped TS `ast-skeleton.ts` early-return `if`→`COND` folding to `if/else` and 2-statement guard functions so multi-guard near-clone similarity stays accurate.

## [0.9.1-next4] - 2026-12-27

### Added

- **0.9.1 Documentation & Embedded Offline Corpus Refresh**: Added `docs/reference/spec-hygiene.md` (`W528`–`W533`, `unfactored_laws`, `[hygiene]` and `[boundaries]` manifest options, `--ratchet` / `deny` precedence, and e-graph `W515` normalization), updated `docs/docs.manifest.json`, `docs/reference/diagnostics.md` (incl. `W526` external dependency `emissions`), `docs/SPECIFICATION.md`, `docs/SPEC_REVIEW.md`, `docs/reference/cli-and-manifest.md`, `docs/INDEX.md`, `docs/GETTING_STARTED.md`, `docs/ARCHITECTURE.md`, `docs/TESTING_AND_ADAPTERS.md`, `README.md`, `LLMS.md`, `skills/canon/SKILL.md`, and `package.json` description for full 3-target parity (TypeScript, Python 3.12+, Rust Edition 2024) and `[dependencies]`, and synced the embedded offline docs corpus (`bun run sync:docs`).

## [0.9.1-next3] - 2026-12-27

### Added

- **Semantic Spec Hygiene Engine (`W528`–`W533` + E-Graph `W515`)**: Added `spec_strictness` (`standard` | `warn` | `strict`), per-check overrides, `deny`, downward-only `--ratchet` / `--ratchet-update` (monotonic `W515`/`W531`/`W530` shrinkage), `[boundaries].shared_areas` and `enum_branch_allow.areas`, e-graph/beta-inlining normalization (binder/traversal canonicalization, full 14-kind pattern keys, capture-avoiding alpha-renaming, `unrollBudget = 64`, cross-scale decimal normalization, `subsetTypeKey`, cross-area `>= 6`-node domain-rule `W515`), `W528` (pure recitation, isolated non-interference slice exemption vs. multi-slice recitation, ground tautologies, conjoined recitations, forwarder aliases, CKV vacuity), `W529` (Mainland + Law Verification-Bridge islands, `test_patterns` scoping, shared-mixin subtraction, Jaccard `>= 0.7` and containment `>= 0.85` twins), `W530` (foreign constructor and wrapper branching, footprint gravity), `W531` (LGG anti-unification with `where` guards, nested-match binder offsets, `> 256` subset cap), `W532` (line/step/`> 15`-expect pure-dump caps), `W533` (`onTraceHit` dynamic branch/arm/loop witness redundancy), and cleanup of Canon's 57 self-specs (`0` strict findings).
- **Full Rust Edition 2024 stateful app machine**: Implemented §6.1 `step_<area>_action` / `run_<area>_query` / `fn_query_<q>` with pre-state `_state` reads, `next(...)`, frozen `_created_snap_*` snapshots, entity `bound N`, post-state `key`/multi-field `unique`/dangling-handle and duplicate-write checks, `can_run` parameter refinements, `next_seq`, and `decode_action_input` / `decode_query_input` envelope and `option`-mode validation (including flat params named `args`/`input`).

### Fixed

- **Rust Edition 2024 parity & codegen fixes**: Completed Gate 7 `renderRustCanonValue`, `subset` parent-enum aliases and `@` binder-subset patterns, `Set<Enum>` and `Box<T>` unbox patterns, enum/subset/lattice oracle generators and law-name obligation attribution, tag-aware union depth guard, `option: "omit"` round-trip, `MAX_JSON_DEPTH = 256`, threaded refinement paths, `features = ["app", "store"]` runtime shake, `ItemRow`/variant-name disambiguation, `#[allow(unused_mut)]` for zero-law oracles, `iter().cloned()` loop reuse, and cross-area `pub` visibility.
- **Upstream TS / Python / Core fixes**: Added cycle-safe and hoisted top-level `_chk_rf_<Type>` runtime refinement predicates (fixing `RangeError` and single-line DAG bloat), fixed Maranget `opaqueLeaf` exhaustiveness for imported unions (`E306`), and populated external `[dependencies]` `c.emissions` in `buildTsGeneratedContractIndex` to eliminate false `W526` hits on imported dependency types (e.g. `@laros/protocol/ui`).

## [0.9.1-next1] - 2026-12-26

### Added

- **First-class Rust Edition 2024 target (`--target rust` / `rs`)**: Added unified Option A `fam_rust` target with composable `app`, `serde`, `store`, `oracle`, and `adapter` features (`#![forbid(unsafe_code)]`, Edition 2024 only, `std`-only isolation for `app`/`store`/`oracle`/`adapter`, offline-friendly `serde` + `serde_json` companion), pure-TS Edition 2024 AST analyzer/boundaries/hygiene/surface checks, `examples/rust-ledger` showcase crate, CLI/task/lockfile/exports integration, and 3-way `TS ≡ Python ≡ Rust` self-dogfooding across all 54 Canon specs.
- **One-way read-only `[dependencies]` in `canon.toml`**: Added external `.canon` dependency imports via `node_modules` package resolution (including scoped packages such as `@laros/protocol`) and relative `path` entries with optional `specs_dir` overrides, `extends` inheritance/merge preserving `declaredInDir`, transitive DAG resolution with `realpathSync` cycle detection and diamond deduplication, `pub`-only pure value/callable enforcement (rejecting `reads`, private, stateful, and direct transitive imports), consumer obligation skipping on external areas, mapped external-import vs. unmapped standalone-inline codegen across TS/Zod, Python/Pydantic, Rust/Serde, and JSON Schema, plus selective check-cache and `canon.lock.json` (`E523`) invalidation.

### Fixed

- **TS Zod 0.9.0 `_depth_*` unused variable (`TS6133`)**: Omitted `const o = v as Record<string, unknown>;` when recursive union depth helpers only inspect `v`.
- **3-way `Zod 4 ≡ Pydantic v2 ≡ Rust Serde` wire validation parity**: Tightened Python Pydantic v2 to emit `StrictInt` and reject leading-zero decimals in `_CANON_DEC_RE`; aligned Rust wire decoders/codecs with `Interval` `start`/`end`, `Result` `ok`/`value`, boxed `Option`, `Set` uniqueness, collection `lenBounds`, non-empty `Atom`/`Entity`, `where` refinements, all 5 `StringFormat`s, closed defaults, `rec ... depth N` guards, `opts.temporal` modes, and `CanonDecimal` rule operators/builtins (`sum`, `fit_decimal`, `decimal_from_int`, `abs_decimal`, `round_decimal`, `div_decimal`, `list_take`).

## [0.9.0] - 2026-12-25

### Added

- **Option A unified target families (`ts`, `python`) & direct `--target json-schema`**: Consolidated built-in codegen emitters under `--target ts` and `--target python` with composable `--features` (`app`, `store`, `oracle`, `adapter`, plus `zod` for `ts` and `pydantic` for `python`), `[codegen.ts]` / `[codegen.python]` manifest tables, and optional per-area `[codegen.<family>.area_features]` overrides validated against Core's target capability matrix (`pub_only` excluded from `adapter`). Pure `app` output remains isolated and byte-identical regardless of companion features. Added first-class `--target json-schema` (alias `jsonschema`) emitting Draft 2020-12 schemas with `grid`/`match` sequential lowering (`oneOf` / negation), `list_all`/`list_any`/`list_count`/`not list_any`, `size(...)`, `some(<lit>)`, `..rest` `propertyNames`/`additionalProperties`/`minProperties`, `rec ... depth N` unrolling vs `cyclic_ref`, per-type `codec with { ... }` overrides, and `json_schema: "strict"` (`E338`) vs `"best_effort"` (`x-canon-residual-refinements`).
- **T8 — Structural record mixins (`...MixIn`) & typed numeric enums (`enum Name: Int`)**: Added `...MixIn` spread syntax on records and named union variants (local, transitive, generic, and qualified; conjoined `where` clauses; `..rest` propagation; `E331`–`E333` validation) and `enum Name: Int` with explicit safe-integer member values, subset `intValues` propagation, numeric `Ord`, `value_of(e) -> Int`, `WirePlan` finite-set disjointness, and `E334`–`E337` validation (zero-`enum`-keyword const maps + `*_MEMBERS` in TS; `enum.IntEnum` rejecting `bool` + standalone Pydantic v2 `__get_pydantic_core_schema__` in Python; numeric `WireShape` & integer marshaling across Core witnesses, TS `oracle`/`binds`/wire, and Python runners).
- **T7 — Schema fidelity & protocol follow-ups**: Added `String(pattern: "...")` (ECMA-262 validated + regex-driven witness generation), open-ended `len: 1..` bounds on `String`/`List`/`Map`, mixed fixed-keys + `..rest: Map<K, V>(len: ...)` catchall records, `Map<K, V>(len: ...)` bounds, `union_style: "untagged"` (`anyOf`), and `[codegen.<family>]` `json_schema_ids` & `one_of` flags.
- **T6 — Seeded differential generator & shrinker**: Added `tests/consolidation/program-generator.ts` exercising 0.9 feature intersections and invalid neighbors with delta-debugging shrinking and artifact capture.
- **Core semantic consolidation plans**: Added pure `ExecutionPlan`, `WirePlan`, and `TransactionPlan` IR layers in `src/core/ir/` driving consistent validation, wire codecs, and transactional semantics across Core, TypeScript, and Python targets.
- **Language & StorePort capabilities**: Named union variants, `union_style: "untagged_exclusive"` disjointness (`E311`–`E313`), compile-time `ghost` taint analysis & `stripGhostIr` (`E310`, `E320`), `Decimal(P, S)` (`E328`–`E330`, plus opt-in `decimal_runtime = "metior"`), `Interval<T>`, `|>` pipe operator and 15 total `list_*` combinators (`E109`, `E322`–`E327`), keyed/indexed/unique/acyclic entities, `for each`, `next_seq`, `scan_all`, and declaration-derived `StorePort` + `InMemory` + `AdapterHooks` across TS and Python.
- **Monorepo workspaces (`[workspace]`, `extends = "//"`, `-p`/`--member`)**: Orchestrate multi-member repositories (virtual roots and root-and-members) across `canon check`, `canon codegen`, and `canon test`, with inherited sections (`codec`, `hygiene`, `governance`, `boundaries`, `verification`, `hook`, `targets`), member-local `specs_dir`/`gen_dir`/`codegen`/`code_areas`, standalone member execution, nested `[workspace]`/traversal/cycle rejection, and single valid `--json` output.
- **Secret scanning (`hygiene.scan_secrets`)**: Opt-in workspace secret scanning via `@laros/celo/ci` (`E527` with masked previews and 64-hex SHA-256 fingerprints, plus `canon check --changed` diff-only mode).
- **Modular Zod 4 & Pydantic v2 wire-only schemas, tree-shaking & cross-area imports**:
  - `[codegen.ts]`: Added `wire_only = true`, `zod_codecs = "inline" | "split" | "none"`, `zod_codec_file_suffix` (default `".zod-codec.canon.ts"`), compact `z.infer<typeof *WireSchema>` / `*Wire` / `*Domain` type references, `/* @__PURE__ */` IIFE wrappers (`-98.8%` single-schema minified bundle size), cross-area modular `.zod.canon.ts` imports (`[codegen.ts.areas]` & `[codegen.ts.imports]`), and deduplicated `_depth_*` recursion helpers.
  - `[codegen.python]`: Added `wire_only = true`, cross-area modular `_pydantic_canon.py` imports (`[codegen.python.areas]` & `[codegen.python.imports]`) preserving Python nominal class identity across package and script imports, BFS pruning of unreferenced private helper types, and lazy `_ADAPTERS_*` `TypeAdapter` initialization.
  - Added `canon hook pre-tool --spec-lock-mode <deny|ask>` and modernized dogfood specs, examples, and `canon task init` scaffolding to `canon 0.9` / `canon task 0.9` syntax.

### Changed

- **Breaking — removed legacy split target aliases**: Rejected `ts-app`, `ts-zod`, `ts-store`, `ts-oracle`, `ts-adapter`, `python-app`, `py-app`, `py-pydantic`, `py-store`, `py-oracle`, and `py-adapter` (along with legacy `[codegen.ts_app]`-style manifest tables) with actionable `--target <family> --features <feature>` migration hints.

### Fixed

- **Laros Wave 4 + 15-area polish & `@laros/protocol` `tsc --strict` fixes**:
  - Updated `create<Area>SpecAdapter` (`hooks.init(worldSeed, atoms, handles, imported)`, `hooks.hydrate(driver, state, handles)`, `GhostWitnesses<Driver, RawAudit>`, generic `toSpec<K>`).
  - Preserved full example traces in `example-seeds.ts` (`isFull` priority + raised 64-entry caps), added `customSetupExamples` to Core `ExampleSeedInfo` (split `example-given.ts`, cross-area `evalIrCreateExpr` `entityArea` lookup) for `hydrate()`-aware constructed search while keeping `'reached'` strictly `s0`-reachable, and triggered `hydrate()` on `given`-seeded cross-area states (`hasImportedEntities`).
  - Eliminated all 10 `TS2590` conditional object spread sites (`2^N` unions on 17+ `option: "omit"` fields), fixed `tsc --strict --declaration` narrowing/cast cases across `app-codec-shapes.ts` (including numeric enums in untagged unions) and `app-codec-rest.ts`, split `zod-depth.ts` to enforce mutual recursion depth on `..rest` records, standalone `Map`s, unions, and `>=2`-arg untagged tuple variants, and deduplicated `unwrapSomeExpr` in Core `refinement-atoms.ts`.
- **Verification soundness (`F01`–`F19` & `B01`)**: Closed semantic consolidation findings across cache invalidation, coverage honesty, transactional parity, authorization equivalence, decoder closure, witness validity, closed defaults, and `B01` strict `tsc` narrowing (`wf_ImpossibleCode` compiles with zero `TS2367`).
- **Laros dogfood fixes**: Documented `*WireSchema` vs `*Codec`, hardened TS `_canonIsValidIsoTimestamp` (explicit `Z`/`±HH:MM` + calendar/leap-year/offset bounds), skipped mid-example `exRoots` and hydrate-dependent cached `[reachable]` witnesses when an adapter lacks `hydrate()`, exported `_DMapKeyMode`/`_dMapKey`/`_dMap<K, V>` in shared `_runtime.canon.ts`, prevented TS CFA narrowing on union/option/result checks, and parenthesized top-level `|`/`&` unions in `wrapReadonlyArray`.
- **Audit fixes (BUG 01–12)**: Cycle-guarded recursive `resolveWirePlan`; aligned Python `Timestamp` map keys, `dict` duplicate-key checks, ambient-independent `Decimal` `as_tuple()` map keys, strict `Z`/`±HH:MM` ISO regex, and `OverflowError` -> `ValueError` guards; required positive guard hits for Python coverage honesty; preserved workspace flag parsing, nested member discovery & `[workspace]` rejection, single-document `--json` aggregation, `.`/`./` member selector handling, and clean exit-2 errors for malformed member `canon.toml`.
- **Wave 2 `pub_only` & orphan codegen fixes**: Recognized `*.zod.canon.ts` / custom `zod_file_suffix` imports (`*WireSchema`, `*Schema`, `*Codec`, `*Wire`, `*Domain`, and `*.zod.*` wildcards) for `E518` without masking unused `pub` rules/actions; detected orphaned locked generated files in `canon codegen --check` and `canon check --codegen` (`E523`) and safely removed them on write.
- **Waves 1–6 stabilization fixes**:
  - **Core soundness, performance & quantifiers**: Heuristic column selection in Maranget grid checking (`>20s -> 33ms` on wide grids) with deterministic strided witness sampling; strict `Decimal(P, S)` precision/scale subtyping (`P - S` integer digits and scale preservation); linear `where`-clause bounds extraction for `record ... where ...` law quantifiers across Core, TypeScript (`fast-check`), and Python (`Hypothesis`); `tuple(...)` pattern lowering and ghost/`ExecutionPlan` purity cleanups.
  - **CLI, cache, StorePort & target parity**: `canon check` warm-cache invalidation across transitive imports/boundaries and nearest-ancestor `canon.toml` discovery; TypeScript/Python analyzer & boundary parity; `StorePort` staged-create mutation & unique-rollback parity across TS and Python; topological ordering of generated Python Pydantic aliases (`NameError` forward-ref fix), `temporal_api` ISO duration parity, query-less `run<Area>Query` guard, gated `ghost_witnesses` emission, and async Python concurrency runner / 1-indexed handle formatting.

## [0.9.0-next2] - 2026-12-24

### Fixed (release audit stabilization — 22 findings)

- **Verification & subprocess integrity (#1, #4, #5, #6, #7, #8, #13)**:
  - Transitively hash local and imported rule/grid/query/action/effect IR bodies and type refinements in `computeLawGuardFingerprint`, and always run fresh directed + random falsification search after warm-cache replay (never concealing regressions; overwriting stale `kind: "failure"` witnesses once passing).
  - Throw explicit errors when a subprocess adapter `project()` returns an unmapped entity row, and key created handles by `(kind, realId)` with `{ $handle: { kind, id } }` references so ordinary strings and cross-kind IDs are never conflated.
  - Gate `at`/temporal/state-quantified laws cleanly as `unsupported` in directed search while keeping `next`/`unchanged`/`unchanged_all`/`hasStepQuantifier` enabled for `[reachable]` laws (fixing `canon test --area canon_registry --seed 41 --runs 5` crash).
  - Canonicalize equality-alias classes via union-find with type-intersection validation for mixed refined types (`for any z, a: Int: z == a implies z == a`), validate all directed-search candidates with `checkValueMatchesType` (no `""` for `String(format: email)`), and serialize `CoverageReport` JSON with a shared BigInt-safe `{ $int }` replacer.
- **Ghost erasure, decimals & collection semantics (#3, #14, #15, #16, #17, #22)**:
  - Reject `next_seq(...)` in every erased ghost RHS/initializer (`E320`), erase ghost-only and cascading `let` bindings in `stripGhostIr` (rebuilding `queriesByName` and keeping stripped IR in `name-tables.ts`), preserve `some(none)` for nested `Option<Option<T>>` in `list_find`/`list_min_by`/`list_max_by`, enforce exact `|mantissa| < 10^38` overflow checks across Core/TS/Metior/Python, match omitted `temporal` default (`number`, or `string` for `Timestamp` with `wire: "string"`) in untagged disjointness, and switch TS `list_sort_by` to a Schwartzian transform (evaluating keys strictly once per element).
- **StorePort & adapter factories (#2, #9, #10, #11, #12)**:
  - Reject duplicate staged creates and unique collisions (`SpecUniqueConstraintError`) with rollback in both TS and Python `StorePort`, implement missing standard builtins and throw explicitly on unsupported builtins (zero silent `undefined`/`None`), hoist async reads out of sync `.some()`/`.every()`/`.filter()` callbacks, emit transitive private helper queries/rules/grids under `pub_only = true` (including `choose` and grid `skips`), and skip already-bound custom DB atom IDs in `_bindAtoms` / `_bind_atoms`.
- **Wire schemas & cross-target parity (#18, #19, #20, #21)**:
  - Parse/order ISO-8601 `Duration` strings numerically (`PT2H < PT10H`) via `_canonParseIsoDurationMs` in TS Zod 4 (zero missing `_canonCmpCodePoint` helper) and align Python `python-app` / `py-pydantic` ISO `Duration` codecs with TS.
  - Export and apply `resolveVariantCodecOptions` across untagged disjointness, `ts-app`, `ts-zod`, `python-app`, and `py-pydantic` for `variants.<name>.fields` overrides, and narrow untagged union payloads in `ts-zod` codecs so `Decimal` variants pass `tsc --strict --declaration`.

## [0.9.0-next1] - 2026-12-23

### Added

- **Track 1 — Named-field & untagged exclusive unions (`ts-zod`, `py-pydantic`)**: Named union variants with defaults and `let` binders, `union_style: "untagged_exclusive"` static disjointness (`E311`–`E313`), transform-free Zod 4 `*WireSchema` + `*Codec` (`--target ts-zod`), and Pydantic v2 models (`--target py-pydantic`).
- **Track 2 — `ghost` erasure, combinators, `Decimal(P, S)` & `Interval<T>`**: Compile-time `ghost` taint analysis (`E310`, `E320`) and `stripGhostIr`, 15 total `list_*` combinators + `|>` pipe operator (`E109`, `E322`–`E327`), exact `bigint` / `decimal.Decimal` `Decimal(P, S)` (`E328`–`E330`, plus opt-in `decimal_runtime = "metior"`), `Interval<T>` Allen helpers, and record-level `where` (`E314`).
- **Track 3 — Keyed entities, access indexes & `StorePort` (`ts-store`, `py-store`)**: Contextual `key`/`index`/`unique`/`acyclic` entity clauses, `for each x in <list_or_set>`, `next_seq`, `scan_all`, CNF index-prefix matching (`E420`–`E427`, `W431`), declaration-derived `StorePort`, simultaneous command runners, `InMemory<Area>StorePort`, and Track 4B `AdapterHooks` with conditional `ghostWitnesses`.
- **Track 4 — Automated conditional-law verification, adapter factories & reuse checks**: Obligation discovery (`model_only` vs `adapter_observed`), directed boundary/threshold & BFS law search, witness cache & delta-debugging shrinker with guard-step minimality, `repro { law ... witness ... }` in `canon task verify`, general `ts-adapter` / `py-adapter` factories, JSON-lines subprocess adapter pilot, `--coverage-report` / `--witness-cache` / `--no-witness-cache`, and 4 contract-reuse follow-up detectors (records/unions, enum maps, lattice ranks, Zod schemas).

## [0.8.10] - 2026-12-21

### Added

- **Constrained `String` generators & validators (`format:` and `sample:`)**: Added built-in `String(format: ...)` constraints (`iana_timezone`, `iso_date`, `uuid`, `email`, `slug`) and custom `String(sample: [...])` generator pools across Core, TypeScript (`ts`, `ts-app`), and Python (`python`, `python-app`), including imported states and `refined_alias` (`where` clauses over formatted strings). Eliminates manual time-zone sanitization in live adapters and validates real values (including values outside default sample pools) strictly at compile time, oracle runtime, and generated decoders.
- **`canon test --quiet-warnings`**: Added `--quiet-warnings` to suppress remaining non-error warnings in both human and `--json` output while keeping errors, failures, and exit codes intact (`W514`/`W515` remain silenced by default in `canon test`).
- **Scoped `[boundaries].no_cycles` & `[boundaries].barrel` (TS & Python)**: Extended `no_cycles` to accept `{ folders?, except? }` and `barrel` to accept `{ file, folders?, except? }` or arrays of rules alongside existing boolean/string shorthand, plus per-rule barrel awareness in `W525`/`W526`.
- **`canon exports` CLI subcommand**: Added `canon exports [--file <path>]... [--area <name>]... [--json]` to follow barrel re-exports (including named aliases, `.js`/`.mjs`/`.cjs` ESM specifiers, `export *`, `export * as ns`, local `export { ... }`, and `export default`) and emit compact signatures with leading JSDoc summaries.
- **`[boundaries].enum_branch_allow` & `[boundaries].allow_imports` (TS & Python)**: Added multi-folder/except allowlists for branching on `owns enum` types (`E505`) and allowlist-based import isolation (`local_only`, `allow_packages`, `allow_dynamic = false`, `except`, emitting `E522`) with `tsconfig` `paths` alias support.

### Fixed

- **Outcome mismatch (`E506`) reported before created-handle mismatch (`E509`)**: Both TypeScript and Python adapter runners now diff `ActionOutcome` (`E506`) before verifying `handles.created(...)` (`E509`), surfacing actual adapter error codes (such as `err_forbidden`) directly instead of masking them behind missing-handle errors.

## [0.8.9] - 2026-12-18

### Added

- **Public enum, subset, and lattice companions (`ts-app`)**: `canon codegen --target ts-app` now emits frozen, literal-tuple `<SCREAMING_SNAKE>_MEMBERS` constants for emitted enums, subsets, and lattices (usable directly with `z.enum(...)` with zero Zod runtime dependency, and reused by generated `_dec_*` decoders), plus `<SCREAMING_SNAKE>_ORDINAL`, `<SCREAMING_SNAKE>_BOTTOM`, `<SCREAMING_SNAKE>_TOP`, `join<Type>`, `meet<Type>`, and `leq<Type>` for lattices using Canon's declared partial/linear lattice semantics and wire mappings. Companions follow `pub_only`/transitive visibility, hide `_O_*` internals, and never trigger `W518`/`E518`. Note: under `function_case = "camel"`, a `pub` rule named `join_<lattice>`, `meet_<lattice>`, or `leq_<lattice>` now collides with the generated lattice companion and receives the `_rule` suffix.
- **Duplicate generated contract detection (`W525` / `W526`, TypeScript)**: `canon check` now detects handwritten TypeScript string-literal union types / string enums (`W525`) and constant string member arrays (`W526`) duplicating generated `ts-app` contracts using a shared compiler-derived index (`buildTsGeneratedContractIndex`) and single-parse `createTsSourceCache()`. Distinguishes exact declaration-order matches (suggesting `<S>_MEMBERS` or `export type { ... }` / `import type { ... }`) from reordered arrays (advisory only), skips contract consumers (`import type`, `export type ... from`, aliases, `Extract<...>`) and `readonly <GeneratedType>[]` / `satisfies` annotations, ignores small unrelated unions and policy-shaped names, honors symbol-scoped `[hygiene].contract_allowlist`, enforces boundary-safe suggestions (`siblings_isolated`, `forbid_imports`, `barrel`), integrates with `canon check --ratchet` / `--ratchet-update` via line-independent `contract_clones`, and invalidates warm `.canon/cache` across TS, `.canon`, codec, `pub` visibility, `out_dir`, and `[boundaries]` edits.
- **`pub` declaration visibility & complete `unused_pub` checking (`W518` / `E518`)**: Added `pub` modifiers with `[codegen.ts_app] exports = "auto" | "pub_only"`, `caller_roots`, `unused_pub`, and `unused_pub_ignore_areas`. `unused_pub` verifies `pub` rules, grids, actions, queries, and types (including `import type`, companions, and cross-area transitive reachability) while keeping mechanically generated companions exempt.
- **TypeScript `ts-app` ergonomics & codegen quality**: Added `[codegen.ts_app] enum_strip_prefix` / `enum_prefixes`, `bigint_types` / `bigint_areas`, modular split files, pure row-level transitions, decision-tree grid lowering, AST quality gates, and narrowed switch `TS2678` codegen fixes.
- **Extended `[boundaries]` rules (`E519`–`E522`) & entity field defaults**: Added `require_owned` (`E519`), `require_extensions` (`E520`), `test_location_strict` (`E521`), `forbid_imports` (`E522`), `except` clauses, `shared_areas`, constructor call bans (`new Ctor`), declarative closed entity field defaults filled in `create`/`create_each`, `canon check --codegen` (`E523`/`W524`), and clean separation of hygiene checks out of `canon test`.
- **Internal `.canon.ts` dogfooding**: Exported `HookSpecLockMode`, `HookHostFormat`, `HookWireVerdict` (`canon_guardrails`), and `TaskMode` (`canon_task`) as `pub` and reused them directly in `src/core/`.

## [0.8.7] - 2026-12-15

### Added

- **Generated Application Contracts, Pure Decisions & State Transitions (`ts-app` & `python-app`)**: Added `canon codegen --target ts-app` (`<area>.contract.gen.ts`) and `--target python-app` / `py-app` (`<area>_contract.py`) emitters producing zero-test-dependency (no `fast-check` or `hypothesis` imports) wire-codec types, strict runtime `DecodeResult` validators (`decode*`/`assert*`), discriminated `ActionInput`/`ActionOutcome`/`QueryInput`/`QueryOutcome` envelopes, `<Area>Handlers` + dispatchers, wire-ergonomic pure decision functions, and immutable state-transition + `check*Invariants` engines.
- **Deep AST Code-Duplication Analysis (`.canon` + Adapters)**: Expanded `W515` and task reuse (`E709`) analysis to alpha-normalize `.canon` IR callables (`rule`/`grid`/`check`/`action`/`query`, controlled via `min_canon_clone_nodes`), optionally detect workspace near-clones across `.canon`/TypeScript/Python via `[hygiene] near_clone_pct`, and include bound `SpecAdapter` implementations.
- **Boundary Cycle & Barrel Enforcement (`E516` / `E517`)**: Added `[boundaries] no_cycles = true` (detecting circular runtime imports across TypeScript—excluding `import type`—and Python via `topoSortDag`) and `[boundaries] barrel = "index.ts" | "__init__.py"` (requiring cross-area imports to enter via area barrels while skipping test files).
- **Hygiene Line Budgets & Downward-Only `--ratchet`**: Added `[hygiene] max_spec_lines` and `max_adapter_lines`, plus `canon check --ratchet` / `--ratchet-update` / `--ratchet-file` (protecting ratchet baselines under `canon hook pre-tool`) so existing `W514`/`W515` counts only shrink and new regressions fail with exit code `1`.
- **`terminal(...)` and `join_over(...)` Built-ins**: Added `terminal(x in start: step_expr)` (cycle-safe option-chain traversal returning `none` on cycle) and `join_over(x in iter: expr)` (lattice join defaulting to bottom on empty sets) across parser, formatter, checker, core evaluator, and TypeScript/Python codegen.
- **Target-Aware Multi-Target Bindings**: Added optional `for <target>` suffixes on `binds fn`, `binds schema`, and `binds adapter`, `[project].targets` workspace lists, and `--target <id>` selection across `canon check` and `canon test`.
- **Interactive In-Chat Hook Prompts (`[hook] spec_lock_mode = "ask"`)**: Added `[hook]` manifest config and `canon hook pre-tool --spec-lock-mode <deny|ask>` so spec, manifest, and task-scope locks can trigger native in-chat confirmation prompts (`force_ask` in Antigravity, `permissionDecision: "ask"` in Claude Code) while `--no-verify` bypasses and malformed payloads remain hard-denied.

### Fixed

- **TypeScript Subprocess Worker Exit**: Forced clean `process.exit(0)` in `src/targets/ts/ts-worker.ts` immediately after flushing `result.json` so open DB/server pool handles held by tested adapters never hang `canon test`.
- **TypeScript Adapter Wire Codec Isolation**: Isolated `[codec]` wire conversions on `binds adapter` and omitted `"result"` cleanly for `Unit` action outcomes.

## [0.8.6] - 2026-12-10

### Added

- **Subprocess TypeScript test worker (`[targets.typescript].test_runner = "bun" | "node"`)**: `canon test` now executes TypeScript tests and adapters inside an isolated `bun` or `node` worker subprocess (`src/targets/ts/ts-worker.ts`, `src/targets/ts/ts-exec.ts`), matching Python's `python3` runner boundary for full ABI isolation with project `node_modules` and native addons, while preserving standalone zero-`PATH` fallback, `canon task verify`, and custom `--emitter` plugins in the AOT binary (`scripts/build-aot.mjs`). Un-reserved `targets.typescript.test_runner`.
- **TypeScript `SpecAdapter` wire codecs & `binds adapter ... with { ... }`**: Added `with { ... }` codec options on `binds adapter` in the AST, parser, and formatter, and wired `wrapAdapterWithCodec` (`src/targets/ts/adapter-codec.ts`, `src/targets/ts/adapter-codec-values.ts`) across TypeScript `SpecAdapter` `init`, `hydrate`, `step` (including `choose` witnesses), `query`, and `project` (including `atomFields` and nested boxed `Option<Option<T>>`), with strict safe-integer wire decoding across both adapters and `binds fn`.
- **TypeScript AST facade & Bun-first CLI primitives**: Isolated `typescript` compiler access behind `src/targets/ts/ts-lazy.ts` and `src/targets/ts/ts-ast.ts` (keeping non-TS commands decoupled while bundling Canon's pinned `typescript@5.x` inside the AOT worker for Node transpilation and `tsconfig` `paths`), and added Bun-first `Bun.CryptoHasher` (matching Node SHA-256) / `Bun.Glob` primitives with Node 22+ fallbacks (`src/cli/runtime-primitives.ts`).

### Changed

- **Breaking — default TypeScript wire integer mode (`[codec] int = "number"`)**: Flipped `DEFAULT_CODEC_CONFIG.int` from `"bigint"` to `"number"` (guarded by `Number.isSafeInteger`), so TypeScript `binds fn`, `binds schema`, and `SpecAdapter` use idiomatic JS `number` by default. Existing `bigint` adapters or functions can opt back in via `[codec] int = "bigint"` in `canon.toml` or `with { int: "bigint" }` on the binding clause.
- **Release CI macOS runner**: Switched the darwin-arm64 release builder in `.github/workflows/release.yml` from `macos-latest` (`macos-26`) to `macos-15` to avoid runner queue timeouts.

## [0.8.5] - 2026-12-10

### Added

- **Standalone native Bun AOT executables & CDN installers**: Added `bun run build:aot` (`src/cli/bin.ts` compiled with Bun 1.4.6+ `--compile --aot --aot-allow-code-from-disk --trim`), a 5-platform GitHub Release binary pipeline (`canon-darwin-arm64`, `canon-darwin-x64`, `canon-linux-x64`, `canon-linux-arm64`, `canon-windows-x64`, `SHA256SUMS.txt`) with SHA-256-verified `install.sh` / `install.ps1` CDN installers, embedded offline agent docs & skills (`canon docs [--skill]`, `canon skill [print|install]`), and an in-process `globalThis` `/$bunfs/` bridge (`src/targets/ts/bundled-globals.ts`, `tests/bun-aot.test.ts`), cutting `canon hook pre-tool` latency to ~12 ms and enabling zero-JS-runtime Python usage.
- **Cross-target verification conformance & `limits` reproduction harness**: Added shared conformance suites (`tests/conformance-p1.test.ts`, `tests/conformance-p2.test.ts`, `tests/python-adversarial.test.ts`) exercising core, TypeScript, and Python targets side by side, plus the runnable `examples/python-limits/` harness pinned to `limits==5.8.0`.

### Changed

- **Bun-first documentation & CLI hints**: Updated `README.md`, `LLMS.md`, `skills/canon/SKILL.md`, `docs/*`, and missing-`typescript` diagnostics to feature Bun (`bun install -g`, `bun add -d`, `bunx canon`) and standalone AOT binaries alongside Node 22+ compatibility.
- **Automated release pipeline (`.github/workflows/release.yml`)**: Pushing a version bump to `main` now verifies the release commit cleanly, tags `v<version>` after verification, builds native AOT GitHub Release binaries, and publishes to npm via OIDC Trusted Publishing with provenance.
- **Bounded diagnostic output & config strictness**: Grouped quadratic Maranget overlap (`E303`) and TypeScript/Python AST-skeleton clone (`W515`) diagnostics with omitted counts, rejected reserved `canon.toml` configuration keys cleanly, and added an explicit target-agnostic `EmitterRegistry` migration diagnostic when `emitProgram()` is called without `{ registry }`.

### Fixed

- **P1 verification soundness across Python, TypeScript & task contracts**: Fixed Python `[reachable]` runs to explore legal transitions from valid initial worlds instead of arbitrary sampled states; replaced LCG-coupled tuple draws with independent finite-product / joint sampling; enabled live hydrated adapter execution for Python `[any]` step laws (`E506`/`E510`); isolated named `on binds` baseline repro checks (`E707`/`E703`) from unrelated base failures; scheduled read-only adapter `query()` checks in TypeScript alongside explicit witness `E510` enforcement; included single-feasible-order pairs in `--concurrency` linearizability trials; and enforced rename-aware (`git diff --name-status -z -M`) task scopes and `code_surface` tracking.
- **P2 CLI, loader & witness hardening**: Resolved revision-specific `canon.toml` settings and propagated baseline read/parse errors in `canon diff --strict`; unified `--area` dependency-closure selection across syntax and type diagnostics; made `canon fmt` writes atomic per file with clean path-level I/O diagnostics; shared persistent `asyncio` loops across Python async hooks/concurrency batches; preserved `import.meta.url` and lazy dynamic `import()` temp staging under Node 22+; validated witness area names; and wired `refined_alias` constraints into Python schema fuzzing.

## [0.8.4] - 2026-12-09

### Added

- **Python `on adapter` & `on binds` repro parity**: Extended `canon task verify` to execute Python `repro { example ... on adapter("<id>") }` and `on binds` (`binds fn` + `binds schema`) checks across `HEAD` and cached detached `base` worktrees, and documented `--format` and `--allow-spec`/`--allow-code`/`--concurrency` in `--help`.
- **Python `--concurrency` linearizability parity**: Explores 2-way concurrent execution across `asyncio.gather` / `ThreadPoolExecutor` with reserved initial-state slots, shared event loop per trial batch, type-directed entity handle remapping, and proper async/coroutine vs synchronous method handling.
- **Antigravity & heredoc-aware `PreToolUse` hooks**: Added `--format <claude|antigravity>` with automatic Antigravity envelope detection (`{"decision":"allow"|"deny"}`) and heredoc-aware shell command parsing (`src/core/hook-heredoc.ts`) that allows read-only heredocs while blocking writes to protected paths.
- **Cartesian law protection (`W415`) & budgeted joint sampling**: Warns at check time when disjoint quantifier groups exceed `256` combinations or finite law domains exceed `1024`, and switches runtime finite law evaluation above `1024` tuples to budgeted joint sampling.
- **`canon task init` scope & concurrency flags**: Added `--allow-spec`, `--allow-code`, and `--concurrency` options for one-shot contract scaffolding.
- **Docs site & offline AI agent docs**: Added `docs.laros.systems` multi-page documentation (`docs/docs.manifest.json`, `docs/reference/*`, user guides, `.github/workflows/docs-dispatch.yml`) plus version-pinned [`LLMS.md`](LLMS.md) and [`skills/canon/SKILL.md`](skills/canon/SKILL.md) bundled in `@laros/canon`.

### Changed

- **Unified `canon 0.8` specification header**: Bumped `.canon` source headers and default `project.spec_version` from `0.6` to `0.8` across the parser, config defaults, self-dogfooded specs, and examples so pre-`1.0` `.canon` and `.task.canon` contracts align on `0.8`.
- **Full self-dogfooding across `specs/*.canon`**: Expanded `specs/canon_{core,task,targets,cli}.canon` with bound compiler adapters under `tests/dogfood-adapters/`, replacing redundant handmade unit tests (`31 -> 20` test files).
- **Node 22+ TypeScript staging loader performance**: Added in-process transpilation and per-run module caches (`TRANSPILE_CACHE`, `boundModuleCache`), AST rewrites preserving `import.meta.dirname` / `import.meta.filename`, and real workspace source paths on `E501` load failures.
- **Documentation & Marketing Pass**: Split monolithic `DESIGN.md` into `docs/SPECIFICATION.md`, `docs/reference/*`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`, `docs/GETTING_STARTED.md`, `docs/TESTING_AND_ADAPTERS.md`, `docs/TASK_WORKFLOW.md`, and `docs/case-studies/python-limits.md`; focused `README.md` on core value propositions and quick navigation.

### Fixed

- **Python strict wire & union decoding**: Rejected `float`, `str`, and `bool` payloads for `Int`, validated union variant payload arity strictly, and quoted mismatched values with `!r` in diagnostics.
- **Refined negative literals**: Accepted signed negative integer literals (`-1`, `(-1)`, `-(1)`) directly against compatible `refined_alias` bounds (`E205` fix).
- **Law failure diagnostics & crash isolation**: Included exact failing input bindings (`inputs: ...`) anchored at `law.span` on external `[pure]`/`[any]` `E506` diagnostics, and isolated per-law, per-example, and per-schema exceptions so one failure does not abort remaining checks.
- **Git diff performance, target triggers & clones**: Batched `canon diff` git reads to avoid subprocess buffer truncation on large specs, propagated baseline read errors for both specs and source blobs, triggered target analysis on standalone `binds fn`/`binds adapter`, deferred workspace file discovery until needed, grouped exact `W515` clones cleanly with allowlist awareness, and routed stale Python interpreter startup errors through standard `--json` CLI diagnostics.

## [0.8.3] - 2026-12-09

### Added

- **First-class Python target (`@laros/canon/targets/python`, `target = "python"`)**: emits Python 3.12+ dataclass/TypedDict/Literal oracles (`<area>_oracle_gen.py`) with truncating `div_int`/`mod_int`, strict `bool` vs `int` equality (`canon_eq`), transactional `refuse`, temporal memory, and `hypothesis` strategies.
- **Python static analyzer & live `canon test` runner**: uses Python stdlib `ast` for boundary (`E504`, `E505`, `E511`, `E512`, `E513`), hygiene (`W514`, `W515`), `binds fn` / Pydantic `binds schema` inspection (`E501`, `E502`), `must_reuse`, and `code_surface` diff checks; runs `canon test` across `[pure]`/`[any]`/`[reachable]` laws, Pydantic models, `binds fn` (`W411` resolution), twin adapters, JSON witnesses, and `SpecAdapter` fuzzing with oracle-refined parameter sampling and automatic greedy witness shrinking (`E506`).
- **Standalone example (`examples/merge_gate.canon`)**: runnable pull-request merge-gate specification matching `README.md`.

### Changed

- **Target-agnostic core decoupling**: moved `tsOracleEmitter` and TypeScript codegen from `src/core/` into `src/targets/ts/`, moved target-specific `[project].tsconfig` / `[project].test_runner` settings into validated `[targets.<id>]` tables (`[targets.typescript]`, `[targets.python]`), and generalized `TargetReuseSuggestion` in task reuse briefs.

## [0.8.1] - 2026-12-08

### Added

- **`canon task init` & `--help`**: scaffolds `.canon/task.canon` contracts cleanly and prints full contract reference templates.
- **Scoped `--draft` `E305` & task verification ergonomics**: checks `?` holes only inside modified/added symbols under `verify { draft: true }` or `--draft`, filters unrelated non-error warnings outside `verify.areas`, permits `area_header` additions for `binds fn` workflows, generates `<gen_dir>/canon-binds.gen.ts` for `knip`, and bundles `typescript@^5.8.0`.

## [0.8.0] - 2026-12-08

### Added

- **Task Contracts (`.task.canon`, `canon task 0.8`) (`v0.8` / DESIGN §8.4)**: added `parseTaskContract`, `formatTaskContract` (`canon fmt` support), `resolveTaskContract` (`E703`), `bugfix` / `feature` / `refactor` mode semantics, `scope { allow_spec, allow_code }` (`owns(area)` + globs), `repro`, `expect_diff` (`must_modify`, `must_add`, `must_reuse`, `preserve_laws`, `preserve_invariants`, `preserve_examples`, `no_wildcard_absorptions`, `forbid_reimplementation`, `allow_weaken`), and `verify { areas, concurrency }`.
- **Scope, Anti-Weakening & Live Symbol-Scoped Hook Firewall (`E704`–`E706`)**: `verifyTaskSpecDiff` and `verifyTaskCodeScope` enforce spec/code blast radius, auto-allow legal `use` header imports in areas with allowed changes, promote `W307` wildcard absorptions to `E705`, and check `must_modify` / `must_add` completeness (`E706`). `canon hook pre-tool` adds `CANON_TASK_UNLOCK=1` self-protection on `*.task.canon`, `canon.toml`, and `*.known.json`, `scope.allow_code` checks, mutating `Bash` spec/code blocks, and in-memory `.canon` AST diff verification on `Edit`/`Write`/`MultiEdit` without needing `CANON_SPEC_UNLOCK=1`.
- **Red-to-Green `repro` Runner & `canon task` CLI (`E707`–`E708`)**: added `canon task <status|context|verify|finish>` with in-memory `on spec` base AST oracle replay, cached detached-worktree (`.canon/cache/worktrees/<sha>`) `on adapter("<id>")` replay, and `finish` cleanup with `Canon-Task` / `Canon-Base` / `Canon-Decision` / `Canon-Verified-Areas` commit trailers.
- **Static Alloy-Subset Pre-Linter (`W413` / `E404`)**: checks Core IR invariants, `[inductive]` laws, and `state`/`entity`/`atom` `rec` fields (`E404`) plus non-`[inductive]` stateful laws using `Oracle-only` constructs (`W413`), skipping `[pure]` laws and preserving equality-only `String`/`opaque` and set-backed `sum`/`len` comprehensions.
- **Type-Directed Hoogle Reuse Brief & Dual IR/TS Anti-Duplication (`E709` / `W515`)**: `canon task context` surfaces import-legal `use` and TypeScript `import` candidates from domain `SemType`s; `must_reuse` verifies real IR / `ts.TypeChecker` call-graph usage (`E706`); and `checkIrReimplementation` + `analyzeTsReuse` flag IR α-equivalent / finite truth-table clones and TS AST-skeleton / domain-signature duplicates (`E709` / `W515`).
- **Self-dogfooding (`specs/canon_task.canon`)**: formal Canon specification and live `task_lifecycle` `SpecAdapter` for Phase 8 task-contract rules, verdicts, and lifecycle transitions.

## [0.7.0] - 2026-12-08

### Added

- **`SpecAdapter` contract & handle virtualization (`v0.7` / DESIGN §8.3)**: `InitHandles`, `StepHandles`, `QueryHandles`, `SpecAdapter`, and bidirectional `HandleTable` verifying optimistic `created()`/`chose()` bindings (`E509`), adapter capabilities (`E510`), and step/outcome/projected-state parity (`E506`).
- **Codec ergonomics & monorepo binding (`laros` pilot fixes)**: wire-name remapping (`with { variants: { canon_member: "wireLiteral" } }`) for `enum`/`lattice`/`subset` bindings and `E505` analysis, `z.literal(...)` static schema support for 1-variant enums, per-field `option` overrides (`"null"` / `"undefined"` / `"omit"` / `"nullish"`), multi-`tsconfig` `project.tsconfig` arrays + nearest enclosing `tsconfig.json` and `#subpath` import resolution across workspace shells, `String?` support in `sweep`, `--draft` `?("...")` holes in expressions (`if ... then ... else`, `match`, rules), exact/bounded `String` refinement arbitrary synthesis (`$canonFilter`), recursive pre-state liveness enforcement for `Option<Entity>` / container entity parameters, and accurate `fast-check` run counts in `canon test`.
- **Execution scaling, ergonomics & diagnostics (`laros` final pre-`v0.8` batch)**: joint `fc.tuple(...)` sampling for multi-variable `[pure]` and external laws (`O(numRuns)` instead of `O(numRuns^k)`), graceful `E501`/`E502` exit `1` handling without crashing `canon test`, live execution of `binds fn` `example` blocks during `canon test` (suppressing `W411`), `W412` dead-action seeding from passing `example` traces, `W230` warning when `action` `return` reads mutated fields without `next(...)`, contextual keyword relaxation (`record`, `rec`, `diff`, `check`, `err`, `code`, `reads`, ...) in field/variant/parameter positions, and $O(N)$ `exactKey`-bucketed AST clone detection (`W515`) + `[hygiene] min_clone_nodes` / `clone_allowlist` & diff-scoped near-clone warnings.
- **`canon test` CLI command & OS lockdir semaphore**: runs bound `binds schema`, `[pure]` / `[any]` property & hyperproperty laws (including external `binds fn` with `CodecOptions`), stateful `fc.asyncModelRun` testing with shrinking and `W406` vacuity detection, twin-adapter differential testing, `--concurrency` 2-way `fc.scheduler()` linearizability, and zero-JVM JSON witness replay (`--replay-witnesses`), gated by an OS atomic `mkdir` lockdir semaphore (`max_parallel_slots`).
- **Node 22+ TypeScript loader & CLI modernization**: transparent `ts.transpileModule` staging loader for `.oracle.gen.ts` and `.ts` adapter bindings under Node.js, `node:util` `parseArgs` CLI consolidation, and `node:util` `styleText` stderr formatting.
- **Self-dogfooding suite**: updated `specs/canon_{core,targets,cli}.canon` with `v0.6`/`v0.7` contracts, twin `EmitterRegistry`/`TargetRegistry` adapters, live lockdir/formatter adapter bindings, AST clone profiling checks, and JSON witness replay.

## [0.6.0] - 2026-12-08

### Added

- **Expressive types & modeling primitives (`v0.6` / DESIGN §4–6)**: `Timestamp`, `Duration`, `opaque` handles, tuples, parameterized generics, recursive types, multi-column Maranget symbolic decision engine (`>1,000,000`-cell grids), relational `closure`, nondeterministic `choose`, `create_each`, `query`, `check`, `effect`, cross-area `reads`, `[pure]` / `[any]` multi-state laws, and `assume` constraint solving (`arbValidWorld`).
- **Deep TypeScript binding & AST hygiene checks**: `binds fn`, `binds schema` (Zod/Standard Schema deep AST inspection), `binds adapter`, `CodecOptions` (`field_case`, `option`, `rename`), and TypeScript AST skeleton clone profiler.

## [0.1.0] - 2026-12-07

### Added

- **Canon v0.5 language frontend & Core IR** (`@laros/canon`): lexer with UTF-8 BOM/CR/astral Unicode handling, recursive-descent parser, deterministic formatter (`canon fmt`), cross-area name/type resolver (`imports only`, `enum`/`subset`/`partition`, `lattice`, `record`, tagged unions, refined `Int`/`String`/`List` types), and desugared Core IR (`src/core/ir/`).
- **Finite decision verification & flow narrowing**: exhaustive, disjoint, and dead-clause verification across `grid`, `rule`, and `match` with generalized uncovered witnesses (`E302`–`E304`) and `--draft` hole support (`E305`).
- **Stateful execution & examples**: bounded `atom` and `entity` pools (`create`, `destroy`, `live`, `instances`), `state` singletons, transactional `refuse when`, compile-time `example` checks (`E401`, `E402`), and bounded BFS dead-action detection (`E405`).
- **Executable TypeScript oracle & pluggable emitters** (`canon codegen`): strict TypeScript oracle emitter (`target: "ts"`) passing consumer `--strict`, `--noUnusedLocals`, and `--noPropertyAccessFromIndexSignature`, branded `CanonResult`/`CanonOption`, past-temporal (`once`, `historically`) law evaluators, `fast-check` arbitraries, and external `CanonEmitter` loading via `--emitter`.
- **Target analysis, structural diff & pre-tool hook** (`@laros/canon/targets/ts`, `@laros/canon/cli`): TypeScript compiler boundary rules (`owns code`, `owns enum`, `binds schema`, `siblings_isolated`, `only_in`, `banned_calls`), line-limit `[hygiene]`, AST-level `canon diff [--json] [--strict]`, optional `[governance]` external verification seam, and `canon hook pre-tool` read-only spec lock.
- **Portable packaging**: zero-dependency ESM exports for Node.js `>= 22.0.0` (`require(esm)`-safe `@laros/canon/cli`) and Bun, with `typescript >= 5.0.0` as an optional peer dependency.
