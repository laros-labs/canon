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
| 0.8.8 | Multi-file `fragment area` declarations, canonical seed stability, auto-emitted replayable failure witnesses, modular `ts-app` codegen (`[codegen.ts_app]`, split files, `file_suffix`, `runtime_roots`, pure row-level DB transitions, `--check`, `function_case`, tamper-resistant `canon.lock.json`), `W416` opaque Bool law lint, two-phase `--phase spec` / `lock-spec` & `blind_spec_reads` hooks, parallel & cached `canon check` (`--jobs`, `--no-cache`, `--profile`), type-directed `Option` narrowing, refined `Int` range subtyping, and `map_empty()` inference |

## Currently in progress

- **First-class `@decisions` governance workflows** — tighter provenance linking between spec `because "..." ["id"]` clauses, `canon diff --strict`, and external decision approval systems.
- **Editor tooling and Language Server Protocol (LSP)** — live diagnostics, hover types, go-to-definition, and grid coverage hints directly in editors.
- **Deterministic `.canon` → English prose documentation compiler** — zero-LLM generation of readable human documentation directly from checked specs and `because` clauses.
- **Optional Z3 (SMT) and Alloy verification backends** — symbolic checking for infinite-domain guarded rules and bounded inductive state-space proofs.

## Planned milestones

### 0.8.9 Ergonomics, contract wiring & `SpecAdapter` factories

1. **Wire aliases on enum members**: Keep unambiguous identifiers inside `.canon` (e.g. `vault_owner`) while allowing optional wire aliases (`vault_owner as "owner"`, or codec strip-prefix) so `ts-app` and `python-app` emit exact app/wire string unions with zero manual lookup tables.
2. **Explicit `ts-app` export visibility**: Mark spec-only helpers with `internal rule` / `internal action` (opt-out) so generated `*.rules` and `*.transitions` modules only export the real application contract surface.
3. **Entity field defaults (`field: T = default`)**: Support default values on entity fields (e.g. `merged_into: Actor? = none`) so evolving shared entities does not cascade across downstream `create` literals.
4. **Generated `SpecAdapter` factories & adapter types (`<area>.adapter<file_suffix>`)**: Emit oracle-aligned adapter types (`ActionCall`, `ActionOutcome`, `ProjectedState`) plus typed `create<Area>SpecAdapter(hooks)` factories that own all `SpecAdapter` dispatch/handle plumbing, alongside optional `bun test` / Vitest app-glue contract testgen.
5. **`canon test` UX for slow real-DB adapters**: Stream progress (`[3/25] ok (18s)`) to `stderr`, support per-area default `runs` in `canon.toml`, and keep `W514`/`W515` hygiene warnings in `canon check` rather than noisy `canon test` output.
6. **Actionable `W406` diagnostics & `canon check` codegen freshness**: Report which antecedent conjunct(s) had 0 hits on vacuous laws, and add `canon check --codegen` (or fold `canon codegen --check` into `canon check`) to catch stale/missing generated files automatically in CI.

### 0.8.x TypeScript 7.1 (`tsgo`) analysis backend

Evaluate the TypeScript 7.1 compiler API for parsing, project snapshots, module resolution, and inferred type queries used by `owns enum`, schema bindings, and typed reuse checks. Prototype `typescript/async` for Bun and measure diagnostic parity, startup, and packaged size. Evaluate Oxc resolution and transpilation separately for the adapter worker. Generated application contracts can ship on the existing backend.

### 0.9 Alloy backend

Generate Alloy models for state and transitions, check inductive properties, and export solver counterexamples as replayable witnesses. The current [state checks](./reference/state-and-laws.md#law-modes) include a static Alloy-subset lint; `W409` is reserved for Alloy integer saturation, and `[verification]` reserves Alloy settings.

### 0.10 Known failures

Record synthetic counterexamples as open or fixed entries and check that fixed failures remain fixed. The proposed ledger uses per-area `<area>.known.json` files and reserves diagnostic codes `E601`–`E604` and `W605`.

### 0.11 Solver and tooling

Use Z3 for supported infinite-domain guarded rules (reserving `W308` for solver uncertainty and Z3 manifest settings). Add text `sweep` execution, deterministic documentation generation, negative schema fuzzing, `project.locales`, and `hygiene.scan_secrets`.

### 1.0 and beyond

Stabilize the language and public interfaces. Longer-term work includes additional code generation targets, an editor language server, and future-temporal Alloy properties:

- **Storage schema emitters and conformance checks**: Emit baseline storage schemas (such as PostgreSQL DDL / ORM table fragments and MongoDB `$jsonSchema` validators) from entities, nullability, entity references, refinements, and translatable `CHECK` / `UNIQUE` invariants, paired with static schema-vs-spec conformance checking so physical databases do not drift from domain rules.
- **Verified migrations as `canon task` workflows**: Use semantic spec diffs to classify baseline → target schema transitions (additive, tightening/backfill, or destructive), capture explicit rename/backfill intent in the task contract, and property-test migrations by hydrating valid baseline states, executing the migration, and asserting target invariants and data-preservation laws (including chained expand-and-contract tasks).

## Scope

Canon models discrete business rules, state transitions, and architecture constraints. Start with one high-risk module and leave the rest of the repository untouched.

| Great Fit | Bad Fit |
| --- | --- |
| Billing, ledgers, refunds, and pricing rules | 100-table CRUD forms and admin dashboards |
| Auth, RBAC, and complex permission matrices | Thin UI layout glue and styling |
| Rate limiters, retries, queues, and protocol state machines | Unbounded third-party I/O scripts |
| Cross-language SDK parity and service rewrites (Py ↔ TS) | Throwaway prototypes |

Keep floating-point algorithms, cryptographic primitives, calendar calculations, and infrastructure provisioning in host code, and use function bindings or adapters to specify the domain behavior that matters.
