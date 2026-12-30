# Canon Architecture

Canon separates pure, target-independent parsing, verification, IR planning, and solver encoding from host-specific codegen, analysis, and test execution.

## Compiler pipeline

```mermaid
flowchart TD
  S["Canon 1.0 specs (.canon)"] --> P["Lexer and parser (decls, prose, workflow)"]
  P --> T["Name resolution, mixins, and type checking"]
  T --> PR["Literate prose checker (src/core/prose/)"]
  T --> WF["Workflow checker and Core IR (src/core/workflow/)"]
  T --> D["Decision coverage and predicate checks"]
  T --> IR["Core IR"]
  IR --> PL["Core IR plans (Execution, Wire, Transaction, Validate)"]
  D --> VB["VerificationBackend portfolio (src/core/verification/)"]
  PL --> VB
  VB --> NAT["Native engine (Maranget, evaluator, BFS)"]
  VB --> SMT["Z3 SMT and Z3-BMC encoder (src/core/smt/)"]
  PL --> EX["Example evaluator, query scheduler, and witness decoder"]
  PL --> TS["TypeScript target (src/targets/ts/)"]
  PL --> JSE["JavaScript ESM + JSDoc target (src/targets/js/)"]
  PL --> PY["Python 3.12+ target (src/targets/python/)"]
  PL --> RS["Rust Edition 2024 target (src/targets/rust/)"]
  PL --> JSC["Draft 2020-12 JSON Schema target"]
  IR --> MD["Literate Markdown renderer (src/core/markdown/)"]
  TS --> F["Tests against bound code"]
  JSE --> F
  PY --> F
  RS --> F
  T --> B["Target boundary, hygiene, and binding checks"]
```

## Target-independent core

The core (`src/core/`) parses, formats, and typechecks Canon 1.0 specs. It checks purity, resolves generics, flattens structural mixins (`...MixIn`), validates numeric enums, catchall `..rest` records, policy-gated `view` projections, literate `prose` / `pub prose` blocks, and bounded `workflow` declarations, and checks finite decision coverage with symbolic pattern matrices.

All shared compiler semantics live in pure Core modules under `src/core/`:

- **Core IR plans (`src/core/ir/`)**:
  - `ExecutionPlan` (`plan-execution.ts`): pre-evaluates closed defaults and enum ordering descriptors so every target shares identical initialization and `Ord` semantics.
  - `WirePlan` (`plan-wire.ts`): computes effective field names, option modes, union styles, `bytes_encoding`, interval compare strategies, and codec dispatch tables once for every target.
  - `TransactionPlan` (`plan-transaction.ts`): lowers atomic state transitions, entity indexes (`key`/`index`/`unique`/`acyclic`), `ghost` stripping, and pre-evaluated state initializers shared by Core and generated `StorePort` implementations.
  - `validatePlan` (`plan-validate.ts`): verifies plan consistency and cross-target invariants before code emission.
- **Pluggable verification (`src/core/verification/`)**: defines the `VerificationBackend` contract (`check_decision`, `solve_guard`, `prove_pure`, `reach_trace`), `VerificationBackendRegistry`, the native default engine, portfolio escalation, and the witness replay trust boundary (`replay-law.ts`, `replay-decision.ts`, `replay-value.ts`).
- **Pure SMT and BMC encoders (`src/core/smt/`)**: lowers Core IR decisions, pure laws, `view` 2-safety non-interference (`E352`), and bounded `reach_trace` unrollings to SMT-LIB2 (`decision.ts`, `law.ts`, `view-ni.ts`, `bmc*.ts`, `sexpr.ts`) with honest proof strength tags (`exhaustive_finite`, `smt_unsat`, `bounded`) and typed unknown reasons (`W308`, `W409`). See [Solvers and Z3](./reference/solvers-and-z3.md).
- **Bounded workflows (`src/core/workflow/`)**: houses spec-generated workflow isolation and fault-classification rules (`types.ts`), the pure workflow simulator (`eval.ts`), and crash-stop / stale-worker interleaving verifiers (`interleave.ts`), paired with `src/core/checker/workflow-check.ts`. See [Bounded Workflows](./reference/workflows.md).
- **Literate prose and Markdown (`src/core/prose/`, `src/core/markdown/`)**: validates `@[Symbol]`, `@[Owner.member]`, `@[area::Symbol]`, `@["example title"]`, and `@embed(...)` references (`E201`) plus `pub prose` leak boundaries (`E320`/`E343`), and renders deterministic English + 4-language API surface documentation (`ts`, `js`, `python`, `rust`). See [Literate Docs and Markdown](./reference/literate-and-markdown.md).
- **Runtime, query scheduling, and witnesses (`src/core/runtime/`, `src/core/query-schedule.ts`)**: runs compile-time `example` evaluation, non-starving coverage-first query scheduling (`createQueryCoverageTracker`), and witness decoding (`decodeWitness`) against declared input domains.

The core also provides semantic diffs, task contract parsing, scope and reuse checks, [semantic spec hygiene](./reference/spec-hygiene.md) (`W528`–`W533`, `W538`, and e-graph `W515`), and pre-tool hook evaluation. It maintains zero `node:*`, `bun:*`, or `typescript` imports and zero `Bun.*` globals.

## Target plugins

| Target        | Features / output                                                                    | Analysis and execution                                                                   |
| ------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `ts`          | `app`, `validator`, `store`, `port`, `oracle`, `adapter` (`.canon.ts`, `.workflows.canon.ts`) | TypeScript compiler API, Zod 4 / Standard Schema bindings, `fast-check`, query replay |
| `js`          | `app`, `validator`, `store`, `port`, `oracle`, `adapter` (ESM `.canon.js`/`.mjs` + JSDoc, `.workflows.canon.js`) | TypeScript `allowJs`/`checkJs` analyzer, `for js` bindings, Zod 4, `fast-check`, query replay |
| `python`      | `app`, `validator`, `store`, `port`, `oracle`, `adapter` (`_contract.py`, `_workflows_canon.py`) | Python standard-library AST, Pydantic v2 and enum bindings, `Hypothesis`, query replay |
| `rust`        | `app`, `validator`, `store`, `port`, `oracle`, `adapter` (`.canon.rs`, `.workflows.canon.rs`, Edition 2024) | Pure-TS Rust AST analyzer, `std`-only core/store/oracle/adapter, offline `serde`, query replay |
| `json-schema` | Direct Draft 2020-12 `.schema.json` (`best_effort` or `strict`)                 | Sequential `grid`/`match`, `list_*`, `size(...)`, `some(<lit>)`, depth-unrolled `rec`    |
| `markdown`    | Deterministic Markdown docs (`dev`, `user`, or `both`; `--doc-lang`)            | Composable English rendering, `@[...]` / `@embed(...)` resolution, workspace doc routing |

The public `@laros/canon/emitter-sdk` entry point (`src/core/emitter-sdk.ts`) defines the `CanonEmitter` 1.0 contract used by `ts`, `js`, `python`, `rust`, `json-schema`, and `markdown`, as well as custom `--emitter` plugins. Every emitter declares `kind` (`emitter_language`, `emitter_schema`, or `emitter_docs`), optional `features` metadata (`supported`, `defaults`, `autoDerive`), `isConfigured`, `resolveOptions`, `parseManifestOptions` (supporting open `[codegen.<custom>]` tables), and `emitProgram(input: EmitProgramInput<TOptions>)` consuming a pre-lowered `EmitterProgramBundle` (`program`, `targetId`, `ir`, `wirePlans`, `externPlans`, `portPlans`, `codec`). `CanonTargetPlugin` pairs each language target's canonical `emitter` with required `runtime` capabilities (`bindsQualifier`, `sourceExtensions`, `skipDirs`, and live-test/adapter/workflow/concurrency flags) and optional `cacheInputFingerprint`. The CLI (`src/cli/`) centralizes built-in registries (`builtin-registry.ts`) and host runners (`target-host.ts`), handles `[workspace]` discovery, one-way read-only `[dependencies]`, `canon.lock.json` verification, host Z3 binary / `z3-solver` WASM discovery (`src/cli/z3-driver.ts`, `src/cli/solver-setup.ts`), hygiene secret scanning, automatic workflow verification in `canon test` and `canon task verify` (`src/cli/workflow-runner.ts`), and subprocess execution. It runs as a standalone native AOT binary (~9–12ms startup) or on Node.js 24+ and Bun.

## Canon's own specs

The repository dogfoods executable specs to verify the compiler, SMT/BMC rules, workflow classification, codegen, witnesses, and CLI against live implementations.

| Spec                                                                | Coverage                                                              |
| ------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [Compiler core](../specs/canon_core/canon_core.canon)               | Parsing, resolution, checking, IR plans, verification backends, SMT   |
| [Host glue & workflows](../specs/canon_glue/canon_glue_workflows.canon) | Ownership, externs, ports, store drivers, and bounded workflows   |
| [Target plugins](../specs/canon_targets/)                           | Bindings, codecs, boundary checks, and multi-target runners           |
| [CLI](../specs/canon_cli/)                                          | Workspace discovery, diffs, governance, and test slots                |
| [Task contracts](../specs/canon_task.canon)                         | Scope, preservation, repros, and reuse                                |

See the [language reference](./reference/language-and-types.md) and [testing guide](./TESTING_AND_ADAPTERS.md) for user-facing behavior.
