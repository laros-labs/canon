# Canon Architecture

Canon separates parsing and verification from target-specific code analysis and test execution.

## Compiler pipeline

```mermaid
flowchart TD
  S["Canon 0.9 specs"] --> P["Lexer and parser"]
  P --> T["Name resolution, mixins, and type checking"]
  T --> D["Decision coverage and predicate checks"]
  T --> IR["Core IR"]
  IR --> PL["Core IR plans (Execution, Wire, Transaction, Validate)"]
  PL --> EX["Example evaluator and witness decoder"]
  PL --> TS["Unified ts target (app, zod, store, adapter, oracle)"]
  PL --> PY["Unified python target (app, pydantic, store, adapter, oracle)"]
  PL --> RS["Unified rust target (Edition 2024: app, serde, store, adapter, oracle)"]
  PL --> JS["Direct json-schema target (Draft 2020-12)"]
  TS --> F["Tests against bound code"]
  PY --> F
  RS --> F
  T --> B["Target boundary, hygiene, and binding checks"]
```

## Target-independent core

The core parses, formats, and typechecks specs. It checks purity, resolves generics, flattens structural mixins (`...MixIn`), validates numeric enums and catchall `..rest` records, and uses symbolic pattern matrices for finite decision coverage.

Canon 0.9 centralizes backend semantics in pure Core IR plans under `src/core/ir/`:

- **`ExecutionPlan` (`plan-execution.ts`)**: pre-evaluates closed defaults and enum ordering descriptors so targets share identical initialization and `Ord` semantics.
- **`WirePlan` (`plan-wire.ts`)**: computes effective field names, option modes, union styles, interval compare strategies, and codec dispatch tables once for every target.
- **`TransactionPlan` (`plan-transaction.ts`)**: lowers atomic state transitions, entity indexes (`key`/`index`/`unique`/`acyclic`), `ghost` stripping, and pre-evaluated state initializers shared by Core, TypeScript `StorePort`, and Python `StorePort`.
- **`validatePlan` (`plan-validate.ts`)**: checks plan consistency and cross-target invariants before code emission.
- **Witness decoding (`decodeWitness`)**: validates replayed coverage and failure witnesses against declared input domains in `src/core/runtime/witness-decode.ts`.

The core also provides semantic diffs, contract parsing, scope and reuse checks, [semantic spec hygiene](./reference/spec-hygiene.md) (`W528`–`W533` and e-graph `W515`), and hook rule evaluation. It has zero Node, Bun, or TypeScript compiler imports and zero `Bun.*` globals.

## Target plugins

| Target        | Option A features / output                                                      | Analysis and execution                                                                |
| ------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `ts`          | `app`, `zod`, `store`, `adapter`, `oracle` (modular `.canon.ts` / `.gen.ts`)    | TypeScript compiler API, Zod 4 / Standard Schema bindings, and `fast-check`           |
| `python`      | `app`, `pydantic`, `store`, `adapter`, `oracle` (`_contract.py` / `_oracle.py`) | Python standard-library AST, Pydantic v2 and enum bindings, and `Hypothesis`          |
| `rust`        | `app`, `serde`, `store`, `adapter`, `oracle` (`.canon.rs`, Edition 2024 only)   | Pure-TS Rust AST analyzer, zero-dep `std`-only core/store/oracle/adapter, offline `serde` |
| `json-schema` | Direct Draft 2020-12 `.schema.json` (`best_effort` or `strict`)                 | Sequential `grid`/`match`, `list_*`, `size(...)`, `some(<lit>)`, depth-unrolled `rec` |

`CanonEmitter` defines the public pluggable code generation interface—Canon uses the same emitter API internally for its `ts`, `python`, `rust`, and `json-schema` targets, so additional languages can plug into the same pipeline. `CanonTargetPlugin` defines target-specific analysis (`skipImportBoundaries` lets narrowed `canon test --area <name>` skip workspace-wide ownership checks while preserving `binds` verification). The CLI handles `[workspace]` discovery, one-way read-only `[dependencies]`, lockfile verification (`canon.lock.json`), hygiene secret scanning, module loading, test scheduling, and subprocesses. It runs as a standalone native AOT binary (~9–12ms startup) or on Node.js 24+ and Bun.

## Canon's own specs

The repository dogfoods executable specs to verify the compiler, codegen, witnesses, and CLI against live implementations.

| Spec                                           | Coverage                                                  |
| ---------------------------------------------- | --------------------------------------------------------- |
| [Compiler core](../specs/canon_core.canon)     | Parsing, resolution, checking, IR plans, and core runtime |
| [Target plugins](../specs/canon_targets.canon) | Bindings, codecs, boundary checks, and runners            |
| [CLI](../specs/canon_cli.canon)                | Workspace discovery, diffs, governance, and test slots    |
| [Task contracts](../specs/canon_task.canon)    | Scope, preservation, repros, and reuse                    |

See the [language reference](./reference/language-and-types.md) and [testing guide](./TESTING_AND_ADAPTERS.md) for user-facing behavior.
