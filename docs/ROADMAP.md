# Canon Roadmap

Track shipped verification features and planned backends for Canon.

## Shipped releases

| Release | Scope |
| --- | --- |
| 0.1–0.3 | Lexer, parser, formatter, type resolution, and finite decision checking |
| 0.4–0.5 | TypeScript oracles, examples, project manifests, semantic diff, and spec lock hooks |
| 0.6 | Symbolic matrix checking, query and effect declarations, cross-area reads, logical time, generics, and codecs |
| 0.7 | Adapter testing, paired concurrency checks, witness replay, and duplicate implementation checks |
| 0.8–0.8.1 | Task contracts, scoped hooks, baseline repros, reuse checks, and static Alloy-subset lint |
| 0.8.3–0.8.4 | Python target, stricter wire decoding, law counterexample bindings, and finite law sampling limits |
| 0.8.5 | Standalone Bun AOT executables, cross-target conformance suite, and Bun-first CLI polish |

## Planned milestones

### 0.8.6 Native AOT decoupling and TypeScript runtime symmetry

Align the TypeScript target with Python's compiler-versus-runtime boundary and strip the standalone AOT executable down to pure compiler primitives:

- **Subprocess TypeScript test worker (`[targets.typescript].test_runner`)**: Execute `canon test` and live `repro` bindings inside a spawned `bun` or `node` worker in the managed repository—matching Python's `python3` runner—so user adapters, native N-API addons, and project `node_modules` run in full ABI isolation without `--aot-allow-code-from-disk` or `/$bunfs/` collisions.
- **TypeScript 7 (`tsgo`) and pure-AST decoupling**: Replace the bundled `typescript@5.x` monolith with a lightweight pure-JS AST parser (`typescript/ast`) for boundary, hygiene, clone, and Zod checks (unlocking full Bun `--trim` binary size reductions), while delegating inferred `TypeChecker` queries (`owns enum`, Hoogle `reuse-types`) to the workspace's `tsgo` (`typescript/sync`) when present.
- **Native Bun compiler internals**: Use native Bun primitives (`Bun.Glob`, `Bun.hash`, `Bun.spawn`) inside the CLI and AOT compiler binary while keeping `src/core/` 100% runtime-agnostic and isolating Node compatibility strictly to the thin `canon test` target worker.
- **TypeScript `SpecAdapter` wire codecs and `number` ergonomics**: Plumb `codec-marshal` (`int = "number"`, `field_case`, `option`, union `variants`) across TypeScript `SpecAdapter` (`step`, `query`, `project`, `hydrate`) to match `binds fn` and Python `SpecAdapter`, and evaluate `int = "number"` (guarded by `Number.isSafeInteger`) as the default TypeScript wire integer mode.

### 0.9 Alloy backend

Generate Alloy models for state and transitions, check inductive properties, and export solver counterexamples as replayable witnesses. The current [state checks](./reference/state-and-laws.md#law-modes) include a static Alloy-subset lint; `W409` is reserved for Alloy integer saturation, and `[verification]` reserves Alloy settings.

### 0.10 Known failures

Record synthetic counterexamples as open or fixed entries and check that fixed failures remain fixed. The proposed ledger uses per-area `<area>.known.json` files and reserves diagnostic codes `E601`–`E604` and `W605`.

### 0.11 Solver and tooling

Use Z3 for supported infinite-domain guarded rules (reserving `W308` for solver uncertainty and Z3 manifest settings). Add text `sweep` execution, generated documentation, negative schema fuzzing, `project.locales`, and `hygiene.scan_secrets`.

### 1.0 and beyond

Stabilize the language and public interfaces. Longer-term work includes additional code generation targets, an editor language server, and future-temporal Alloy properties.

## Scope

Canon models discrete rules, state transitions, and architecture constraints. Keep decimal and floating-point algorithms, cryptographic primitives, calendar calculations, and infrastructure provisioning in host code. Use function bindings or adapters to specify the behavior that matters to the domain.
