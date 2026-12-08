# Changelog

All notable changes to `@laros/canon` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
