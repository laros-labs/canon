# Changelog

All notable changes to `@laros/canon` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.8.4] - 2026-12-09

### Fixed
- **Verification & CLI soundness hardening (P1/P2 audit)**:
  - Restricted Python unbound `[reachable]` runs to admissible initial worlds (`sample_initial_state`), replaced Python's LCG with SplitMix64 + exact small-product enumeration (`sample_joint_tuples`), and implemented hydrated `[any]` step/query execution (`_step_exec`, `_query_exec`, `E510`) with proper quantified `state` context binding.
  - Isolated named `repro` baseline checks from unrelated base example failures and reported broken/unimportable baselines with `E703`.
  - Enabled read-only/interleaved live `query` scheduling, `E510` on explicit query witness replay without `query()`, one-order concurrency linearizability (`tryOne(a,b) || tryOne(b,a)`) with visible `--concurrency` trial summaries, and rename-aware git diffing for `scope.allow_code` & `code_surface`.
  - Fixed `canon diff --strict` to resolve each revision's `specs_dir` & propagate baseline errors, unified `--area` syntax/type dependency-closure scoping, made `canon fmt` atomic per file with clean I/O reporting, rejected unsupported `scan_secrets = true` / `spec_version != "0.8"`, added explicit `emitProgram()` registry error messaging, and grouped/bounded `E303` overlaps & `W515` clone warnings.
- **Python verification soundness & parity (`@laros/canon/targets/python`, `src/cli/`)**:
  - Enforced unbound `[reachable]` state exploration (with trace shrinking on `E506`) and genuine non-initial `[any]` world synthesis (`sample_valid_world`, `arb_valid_world`, plus adapter `hydrate`/`project` `[any]` checks).
  - Enforced strict wire type validation in `_from_wire`, `_outcomes_equal`, `_query_outcomes_equal`, and `_proj_equal` so coerced types (`10.9` for `Int`, `bool` for `Int`, wrong record/union/tuple shapes) fail loudly (`E506`/`E502`).
  - Wired fail-closed `canon task verify` target plugin checks (`E703`) and full Python red-to-green `repro` verification for both `on adapter` and `on binds` (`binds fn` + Pydantic `binds schema`).
  - Bypassed stale `.pyc` bytecode caches via `SourceFileLoader.get_code` (`-B`, `PYTHONDONTWRITEBYTECODE=1`) across same-second/same-size Python edits, shared a single persistent asyncio event loop across async adapter lifecycles, enabled joint multi-variable quantifier sampling (`O(num_runs)`), added live `query` probes + Python 2-way `--concurrency` linearizability (`E506`/`E510`), hardened `--replay-witnesses` custom `initialState` hydration & unknown-area errors (`E506`), and kept staged TypeScript adapter modules alive until process exit so lazy dynamic imports work under Node 22+.

### Added
- **Runnable `limits` case-study harness ([`examples/python-limits/`](examples/python-limits)) & CI Python provisioning**: added complete `fixed_window`, `moving_window`, and `sliding_window` specs + virtual-clock adapters alongside Python 3.12 + `hypothesis`/`pydantic`/`limits` setup in CI and release workflows.

### Changed
- **Unified `canon 0.8` specification header**: Bumped `.canon` source headers and default `project.spec_version` from `0.6` to `0.8` across the parser, config defaults, self-dogfooded specs, and examples so pre-`1.0` `.canon` and `.task.canon` contracts align on `0.8`.
- **Documentation & Marketing Pass**: Split monolithic `DESIGN.md` into [`docs/SPECIFICATION.md`](docs/SPECIFICATION.md), [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), [`docs/ROADMAP.md`](docs/ROADMAP.md), and [`docs/case-studies/python-limits.md`](docs/case-studies/python-limits.md); refreshed `README.md` with **Canon, by Laros Systems** branding, etymology epigraph, comparison matrix, `alisaifee/limits` differential bug-hunt proof, progressive TypeScript and Python binding examples, and scannable CLI/`canon.toml` tables.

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
