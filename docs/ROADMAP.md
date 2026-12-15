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
| 0.8.7 | Zero-dependency `ts-app` / `python-app` application contracts, pure decisions, immutable state transitions, deep `.canon`/adapter clone analysis, `no_cycles`/`barrel` boundaries, `--ratchet` hygiene budgets, `terminal`/`join_over` built-ins, and `for <target>` multi-target bindings |

## Currently in progress

- **First-class `@decisions` governance workflows** — tighter provenance linking between spec `because "..." ["id"]` clauses, `canon diff --strict`, and external decision approval systems.
- **Editor tooling and Language Server Protocol (LSP)** — live diagnostics, hover types, go-to-definition, and grid coverage hints directly in editors.
- **Deterministic `.canon` → English prose documentation compiler** — zero-LLM generation of readable human documentation directly from checked specs and `because` clauses.
- **Optional Z3 (SMT) and Alloy verification backends** — symbolic checking for infinite-domain guarded rules and bounded inductive state-space proofs.

## Planned milestones

### 0.8.8 Spec-first anti-bluff enforcement

Close the remaining shortcuts coding agents use to bypass declarative specs:

- **Opaque pass-through `Bool` law lint (`W416`)**: Warn (and optionally error via `[hygiene] forbid_opaque_bool_laws = true` or ratchet) when a pure `law` body only calls an external `binds fn(...) -> Bool` over quantified variable(s) instead of comparing implementation outputs against a spec-defined `grid`, `rule`, or algebraic property.
- **Two-phase feature tasks (`--phase spec` → `canon task lock-spec`)**: Split feature contracts into a spec-authoring phase (where `allow_code` is locked so agents cannot edit `src/` first and retrofit `.canon` afterward) and a locked-spec implementation phase (where `specs/*.canon` is frozen while `allow_code` and adapter wiring unlock).
- **Hook-enforced blind-to-code reads (`blind_spec_reads`)**: Optional `canon hook pre-tool` guard during `--phase spec` that blocks `Read`/`Grep` calls targeting paths under `owns code`, enforcing true blind-to-code spec authoring at the tool boundary.
- **Task refactor & multi-file spec DX**: Recognize AST-identical cross-area moves in `verifyTaskSpecDiff` (so splitting large `.canon` files into <= 400-line areas never triggers false `E705`), ignore outside-workspace scratch paths in `allow_code`, and add `canon task abort` plus `canon task init --allow-weaken`.
- **Differential emitter fuzzing & spec-quality audits**: Continuous property-based differential testing (`evalCanon` vs. `ts-app` under `tsc --strict --declaration` vs. `python-app`) plus explicit declarative-spec coverage checks during pre-release audits.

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
