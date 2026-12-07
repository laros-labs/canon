# Changelog

All notable changes to `@laros/canon` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

### Added
- **Canon v0.5 language frontend & Core IR** (`@laros/canon`): lexer with UTF-8 BOM/CR/astral Unicode handling, recursive-descent parser, deterministic formatter (`canon fmt`), cross-area name/type resolver (`imports only`, `enum`/`subset`/`partition`, `lattice`, `record`, tagged unions, refined `Int`/`String`/`List` types), and desugared Core IR (`src/core/ir/`).
- **Finite decision verification & flow narrowing**: exhaustive, disjoint, and dead-clause verification across `grid`, `rule`, and `match` with generalized uncovered witnesses (`E302`–`E304`) and `--draft` hole support (`E305`).
- **Stateful execution & examples**: bounded `atom` and `entity` pools (`create`, `destroy`, `live`, `instances`), `state` singletons, transactional `refuse when`, compile-time `example` checks (`E401`, `E402`), and bounded BFS dead-action detection (`E405`).
- **Executable TypeScript oracle & pluggable emitters** (`canon codegen`): strict TypeScript oracle emitter (`target: "ts"`) passing consumer `--strict`, `--noUnusedLocals`, and `--noPropertyAccessFromIndexSignature`, branded `CanonResult`/`CanonOption`, past-temporal (`once`, `historically`) law evaluators, `fast-check` arbitraries, and external `CanonEmitter` loading via `--emitter`.
- **Target analysis, structural diff & pre-tool hook** (`@laros/canon/targets/ts`, `@laros/canon/cli`): TypeScript compiler boundary rules (`owns code`, `owns enum`, `binds schema`, `siblings_isolated`, `only_in`, `banned_calls`), line-limit `[hygiene]`, AST-level `canon diff [--json] [--strict]`, optional `[governance]` external verification seam, and `canon hook pre-tool` read-only spec lock.
- **Portable packaging**: zero-dependency ESM exports for Node.js `>= 22.0.0` (`require(esm)`-safe `@laros/canon/cli`) and Bun, with `typescript >= 5.0.0` as an optional peer dependency.
