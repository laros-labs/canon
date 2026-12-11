# Canon Roadmap

Track shipped 0.8 releases, active work, and planned milestones for Canon.

Canon is `0.8` and **self-hosting**—Canon specs verify Canon's own compiler, CLI, and test engine.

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
| 0.8.6 | Subprocess TypeScript `test_runner` worker, `SpecAdapter` wire codecs with `int = "number"` default, and Bun-first CLI primitives |

## Currently in progress

- **First-class `@decisions` governance workflows** — tighter provenance linking between spec `because "..." ["id"]` clauses, `canon diff --strict`, and external decision approval systems.
- **Editor tooling and Language Server Protocol (LSP)** — live diagnostics, hover types, go-to-definition, and grid coverage hints directly in editors.
- **Deterministic `.canon` → English prose documentation compiler** — zero-LLM generation of readable human documentation directly from checked specs and `because` clauses.
- **Deep AST code-duplication analysis** — richer structural clone detection and reuse guidance across TypeScript and Python workspaces.
- **Optional Z3 (SMT) and Alloy verification backends** — symbolic checking for infinite-domain guarded rules and bounded inductive state-space proofs.

## Planned milestones

### Generated application contracts

Generate importable interfaces from a `.canon` area for TypeScript and Python application code. Start with enums, records, action and query inputs and outcomes, typed handler interfaces, and runtime decoders. Use the binding's wire codecs for field names and representations. Type checkers catch stale callers and missing handlers after regeneration. Decoders reject invalid incoming values, and `canon test` verifies the declared behavior against the implementation. [Wire codecs](./reference/wire-codecs.md)

Add target-aware bindings so a TypeScript client and a Python service can use the same spec and each runner can select its own bindings. Codegen already supports multiple targets in one command. Extend verification to run both targets from one workspace configuration and replay the same counterexample against each implementation. [CLI and manifest](./reference/cli-and-manifest.md)

Follow-on tooling could generate test fixtures and replay helpers and use `canon diff` to flag changes that require consumer updates.

### Generated decisions and state transitions

Let application code call compiled pure rules and decision tables. Explore generating state transitions as functions over explicit inputs and state. A payment spec can define when an expired hold stays expired while host code handles authentication, persistence, network calls, and retries. The spec captures guarantees that survive a change of framework, database, or language.

### 0.8.x TypeScript 7.1 (`tsgo`) analysis backend

Evaluate the TypeScript 7.1 compiler API for parsing, project snapshots, module resolution, and inferred type queries used by `owns enum`, schema bindings, and typed reuse checks. Prototype `typescript/async` for Bun and measure diagnostic parity, startup, and packaged size. Evaluate Oxc resolution and transpilation separately for the adapter worker. Generated application contracts can ship on the existing backend.

### 0.9 Alloy backend

Generate Alloy models for state and transitions, check inductive properties, and export solver counterexamples as replayable witnesses. The current [state checks](./reference/state-and-laws.md#law-modes) include a static Alloy-subset lint; `W409` is reserved for Alloy integer saturation, and `[verification]` reserves Alloy settings.

### 0.10 Known failures

Record synthetic counterexamples as open or fixed entries and check that fixed failures remain fixed. The proposed ledger uses per-area `<area>.known.json` files and reserves diagnostic codes `E601`–`E604` and `W605`.

### 0.11 Solver and tooling

Use Z3 for supported infinite-domain guarded rules (reserving `W308` for solver uncertainty and Z3 manifest settings). Add text `sweep` execution, deterministic documentation generation, negative schema fuzzing, `project.locales`, and `hygiene.scan_secrets`.

### 1.0 and beyond

Stabilize the language and public interfaces. Longer-term work includes additional code generation targets, an editor language server, and future-temporal Alloy properties.

## Scope

Canon models discrete business rules, state transitions, and architecture constraints. Start with one high-risk module and leave the rest of the repository untouched.

| Great Fit | Bad Fit |
| --- | --- |
| Billing, ledgers, refunds, and pricing rules | 100-table CRUD forms and admin dashboards |
| Auth, RBAC, and complex permission matrices | Thin UI layout glue and styling |
| Rate limiters, retries, queues, and protocol state machines | Unbounded third-party I/O scripts |
| Cross-language SDK parity and service rewrites (Py ↔ TS) | Throwaway prototypes |

Keep floating-point algorithms, cryptographic primitives, calendar calculations, and infrastructure provisioning in host code, and use function bindings or adapters to specify the domain behavior that matters.
