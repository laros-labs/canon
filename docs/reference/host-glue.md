# Host Glue and Ports

Host glue declarations connect pure Canon specifications to deterministic host computations, external effect capabilities, and role-checked adapter paths without leaking runtime dependencies into pure Core modules.

## Shared architecture (Slices A–C)

Canon 1.0 Host Glue ships as three composable layers that share existing compiler and runner primitives rather than introducing parallel pipelines:

- **One normalized ownership index:** Resolves `owns code` and `owns glue` paths, aliases, and roles once across boundary checks, hygiene budgets, task selectors, pre-tool hooks, and semantic diffs.
- **One `ContractSpecPlan`:** Shared between `extern fn` and `port` `op` declarations so input refinements, `requires` preconditions, output shapes, and `ensures` postconditions reuse the exact same lowering and runtime guard checks.
- **One `"version": 1` witness provenance extension:** Records replay-safe contract revisions, provider identities, dataset digests, and validated fixture references inside the existing version-1 witness envelope without copying secrets or private payloads.

> **Scope note:** Projects can adopt `owns glue`, `extern fn`, `port`, and the portable TypeScript `node:sqlite` SQL Store Driver independently of a native Rust C-ABI binary or UI component machines.

## Capability Status Matrix

| Capability                                                                                         | Status            | Details                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owns glue`, role evidence (`E826`), package boundaries (`E827`), hygiene (`W829`), task selectors | **Live-verified** | Enforced across TS, pre-tool hook, `canon task context`, `canon task verify`, and `canon diff`                                                                                                                                                                                                           |
| `extern fn` + main TS/Python injection                                                             | **Live-verified** | TS `create<Area>Rules(externs)`, Python `bind_<area>_app(externs)`, `InMemory<Area>StorePort` with `externs`                                                                                                                                                                                             |
| Live `canon test` extern probes & provenance                                                       | **Live-verified** | Determinism, repeated/reordered calls, `Bytes`-aliasing mutation, always-`err` vacuity, `extern_provenance` (`simulated: true` rejected for live replay/conformance)                                                                                                                                     |
| `port` contracts & async scheduler fakes                                                           | **Live-verified** | TS/Python generated guards, `(port, op, key)` receipt scoping, defensive `Bytes` copy, real async reordering & telemetry                                                                                                                                                                                 |
| Demand-driven partial-snapshot protocol (`E828`)                                                   | **Live-verified** | `SnapshotEnvelope`, `ReadTicket`, `LoadedSlice`, `MutationBatch`, `TurnResult`, non-progress & round-limit aborts                                                                                                                                                                                        |
| Portable TS SQL Store Driver (`bun:sqlite` / `node:sqlite`)                                        | **Live-verified** | Exported from `@laros/canon/targets/ts`: `createSqliteAdapter` (accepts `bun:sqlite` `Database` and `node:sqlite` `DatabaseSync`), `executeSqlDecisionTurnLoop`, `createSqlStorePort`, atomic batch validation, request-fingerprinted receipts, shared `Symbol.for("canon.activeTxContext")` `E822` trap |
| Release Gates #8 (extended), #10, #11, and G01–G12                                                 | **Live-verified** | Core ≡ TS ≡ Python ≡ `node:sqlite` differential harnesses plus external package pilot (`G12`)                                                                                                                                                                                                            |
| Native Rust C-ABI FFI bridge binary (§6 native linking)                                            | **Deferred**      | Pure snapshot wire protocol and TS driver are live; compiled native C-ABI bridge linking is deferred                                                                                                                                                                                                     |
| Headless UI component machines (§5)                                                                | **Deferred**      | Deferred beyond Host Glue 1.0                                                                                                                                                                                                                                                                            |

## Grammar (`canon 1.0`)

Canon 1.0 requires the exact header `canon 1.0` (and `spec_version = "1.0"` in `canon.toml`) and treats `glue`, `implements`, `store`, `externs`, `ffi`, `surface`, `port`, `component`, `extern`, and `op` as contextual words. They remain legal identifiers elsewhere without new `E104` errors.

In `ensures [SnakeIdent "=>"] Expr`, consume a result binder only when lookahead finds a snake-case identifier immediately followed by `=>`. Otherwise parse the entire expression, including a leading identifier or parenthesis, as the predicate.

```ebnf
GlueHeader ::= "owns" "glue" StringLit {"," StringLit} "implements" Role {"," Role}
Role       ::= "store" | "externs" | "ffi" | "surface"
             | "port" "(" QualifiedName ")" | "component" "(" QualifiedName ")"

ExternDecl ::= ["pub"] "extern" "fn" SnakeIdent [TypeParams]
               "(" [ParamList] ")" "->" Type Contract Rationale
Contract   ::= {"requires" Expr} {"ensures" [SnakeIdent "=>"] Expr}
GivenFn    ::= "given" "fn" QualifiedName "(" [ClosedArgs] ")" "=" ClosedExpr

PortDecl   ::= ["pub"] "port" PascalIdent Rationale "{" OpDecl {OpDecl} "}"
OpDecl     ::= {"@read_only" | "@idempotent"} "op" SnakeIdent
               "(" [ParamList] ")" "->" "Result" "<" Type "," Type ">"
               Contract Rationale
```

### Synthetic `extern fn` example

```canon
canon 1.0

area unit_conversion
  owns glue "packages/units/src/adapter/" implements externs

pub type UnitCode = String(len: 1..64)

pub enum UnitError = unknown_unit | incompatible_dimension

pub extern fn convert_mass(value: Decimal(18, 6), from_unit: UnitCode, to_unit: UnitCode) -> Result<Decimal(18, 6), UnitError>
  requires len(trim(from_unit)) > 0 and len(trim(to_unit)) > 0
  ensures res => match res {
    | ok(let out) => (from_unit == to_unit) implies (out == value)
    | err(_) => true
  }
  because "Host supplies the versioned unit conversion catalog." ["HG-01"]
```

Offline checking matches deterministic stubs without invoking host code:

```canon
example "convert_mass stub"
  because "Offline checking matches deterministic stubs without invoking host code."
{
  given fn convert_mass(1000.000000, "mg", "g") = ok(1.000000)
  expect convert_mass(1000.000000, "mg", "g") == ok(1.000000)
}
```

### Synthetic `port` example

```canon
canon 1.0

area object_store
  owns glue "src/infra/object_store/" implements port(ObjectStorage)

pub const MAX_OBJECT_BYTES: Int = 10485760

pub enum StorageError = not_found | conflict | unavailable

pub record ObjectMeta {
  key: String(len: 1..512)
  byte_length: Int(range: 0..10485760)
}

pub port ObjectStorage because "The host owns external storage calls and retries outside transactions." ["HG-02"] {
  @idempotent
  op put_object(operation_id: String(len: 1..128), key: String(len: 1..512), payload: Bytes(len: 0..10485760)) -> Result<ObjectMeta, StorageError>
    ensures res => match res {
      | ok(let meta) => meta.key == key and meta.byte_length == byte_len(payload)
      | err(_) => true
    }
    because "Repeating the same logical write must not create a second effect." ["HG-03"]
  @read_only
  op get_object(key: String(len: 1..512)) -> Result<Bytes(len: 0..10485760), StorageError>
    because "Read the current stored payload." ["HG-04"]
}
```

## Ownership roles and configuration

Every `owns glue` entry must declare at least one role. Multiple roles on the same path must be listed explicitly on one `owns glue` entry, and every role requires its own structural and behavioral evidence.

| Role           | Minimum structural evidence                                    | Separate behavioral evidence                                  |
| -------------- | -------------------------------------------------------------- | ------------------------------------------------------------- |
| `store`        | Generated store types and exported implementation or factory   | Read and commit against a real test transaction               |
| `externs`      | Resolved exports named in live bindings                        | Known answers, laws, and provenance checks                    |
| `port(P)`      | Generated port contract and compatible exported provider       | Success, domain error, and declared retry behavior            |
| `component(C)` | Resolved reference to generated machine or typed driver        | Drive events through publication and verify delivered intents |
| `surface`      | Consumed generated request/response contract at route boundary | Invalid input rejected and authorized outputs only            |
| `ffi`          | Generated envelope codec and bridge entry points               | Native invocation, malformed-response handling, and cleanup   |

Configure role-specific package grants and glue hygiene budgets in `canon.toml`:

```toml
[boundaries]
require_owned = ["src/", "packages/", "shells/"]

[boundaries.glue_roles]
store = { allow_packages = ["pg", "drizzle-orm"] }
component = { allow_packages = ["react", "react-dom", "vue"] }
surface = { allow_packages = ["hono"] }
ffi = { allow_packages = ["bun:ffi"] }

[hygiene]
preset = "progressive"
max_glue_lines = 400
max_glue_branch_depth = 5
```

Valid presets are `"none" | "progressive" | "full" | "strict"`. Explicit hygiene settings override preset defaults.

Role grants never override an explicit ban. Role-restricted packages imported outside an `owns glue` path carrying the matching role fail with `E827`. Oversized or deeply nested glue files emit `W829` (defaults: `400` lines, branch depth `5`).

## Task selectors

Task contracts reuse the same normalized ownership index in the pre-tool hook, `canon task context`, and `canon task verify`:

| Selector                | Admitted paths (evaluated against locked baseline)                                                       |
| ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `owns(area)`            | Only `owns code` paths for `area` (never `owns glue`)                                                    |
| `owns_glue(area)`       | Any `owns glue` path for `area` when all roles on that path are authorized                               |
| `owns_glue(area, role)` | Glue paths for `area` carrying `role`, provided all roles on a shared path are authorized                |
| `owns_all(area)`        | Both `owns code` and `owns glue` paths for `area` (shared glue paths still require all roles authorized) |

Editing an ownership declaration in the working tree cannot grant new write access during the same task because selectors always evaluate against the locked baseline.

## Multi-target codegen contracts

Pure generated app modules remain free of provider and host-package imports. Request port artifacts explicitly with `--features port` (or `features = [..., "port"]` in `canon.toml`).

| Target     | `extern fn` contract & main injection                                                                                                                   | `port` contract (`--features port`)                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| TypeScript | `<Area>Externs` dictionary (with `<T, ...>` on generic externs) injected via `create<Area>Rules(externs)` or `new InMemory<Area>StorePort({ externs })` | `<area>.ports.canon.ts`: promise interface, guards, codecs, async fake, and telemetry |
| JavaScript | `<Area>Externs` JSDoc typedef (with `@template T` on generic externs) injected via `create<Area>Rules(externs)` or `new InMemory<Area>StorePort({ externs })` | `<area>.ports.canon.js`: ESM + JSDoc promise interface, guards, codecs, async fake, and telemetry |
| Python     | `<Area>Externs` protocol (PEP 695 `def f[T](...)` on generic externs) injected via `bind_<area>_app(externs)` or `InMemory<Area>StorePort(externs=...)` | `<area>_ports_canon.py`: async `Protocol`, guards, codecs, async fake, and telemetry  |
| Rust       | Runtime-independent `<Area>Externs` trait (with `<T: Clone, ...>` on generic externs)                                                                   | `<area>.ports.canon.rs`: runtime-independent trait, guards, and seeded fake           |

Generated fakes provide deterministic scripted schedules covering six step kinds: `ok`, `domain_err`, `transient_transport_err`, `lost_ack_after_commit`, `duplicate_delivery`, and `reordered_completion`. Receipts are scoped per `(port, op, key)` with defensive `Bytes` copying (domain errors never increment `commits` and are never cached). Telemetry exposes `attempts`, `providerInvocations`, `deliveries`, `commits`, `finalReceipts`, and `completions` alongside real async completion reordering. Where a signature cannot synthesize a valid business result automatically, an explicit fake handler or fixture is required (`W830`).

Generic `extern fn<T, ...>` declarations emit native generic signatures in TS (`<T>`), Python 3.12+ (PEP 695 `[T]`), and Rust (`<T: Clone>` / `<T: Clone + PartialEq>`), apply conservative recursive `Bytes` defensive copying to `type_param` values, and cycle concrete `string`, `bigint`/`int`, and `bytes` values during live `canon test` repeated/reordered/`Bytes`-aliasing probes.

For areas declaring `port`s, `canon test` automatically executes generated TS and Python port guards, all six deterministic fake schedules (including `IDEM_CONFLICT` on mutated `@idempotent` payloads and real async completion reordering), and active-transaction `E822` traps (`AsyncLocalStorage` / `ContextVar`). Output explicitly distinguishes simulated `port_fake_schedule` runs from live `--port-provider <Port>=<path>::<export>` runs (`live_port_provider`). Areas without `port` declarations incur zero overhead and keep existing output formats unchanged.

Live `canon test` extern probes execute repeated identical calls, reordered distinct calls, defensive `Bytes` buffer-aliasing mutation checks (preserving immutable `bytes` in Python hashable positions such as `dict` keys and `set` elements), known-answer vectors, and vacuous always-`err` detection. Cross-target conformance (`evaluateCrossTargetConformance`) rejects `simulated: true` provenance and incomplete observation arrays (`incomplete_observation`).

## Demand-driven partial-snapshot protocol & SQL Store Driver

The pure Core protocol (`src/core/glue/snapshot-protocol.ts`) decouples bounded demand-driven decisions from storage hosts using versioned wire messages (`SnapshotEnvelope`, `ReadTicket`, `LoadedSlice`, `MutationBatch`, and `TurnResult`):

- Distinguishes `slice_unloaded`, `slice_loaded_empty`, and populated rows (`slice_loaded_rows`); unloaded slices suspend evaluation and truncated pages never prove absence.
- Aborts with `E828` on invalid/empty/already-satisfied ticket requests or when `max_ffi_rounds` (default `16`) is exceeded, while allowing the terminal decision invocation at the exact limit.
- Atomically validates every `MutationBatch` against `schemaDigest`, `attemptId`, `area`, entity/state descriptors, and canonical `keyId` before applying any SQL statement.

The portable TypeScript SQL Store Driver (exported from `@laros/canon/targets/ts`, implemented in `src/targets/ts/sql-store-driver.ts`, `sql-store-schema.ts`, and `sql-sqlite-adapter.ts`) runs the turn loop directly over `bun:sqlite` (`Database`), `node:sqlite` (`DatabaseSync`), or any `SqlAdapter`:

- `createSqliteAdapter(db)`: wraps a `bun:sqlite` `Database` or `node:sqlite` `DatabaseSync` (normalizing `.get()` `null` misses to `undefined`) with parameterized prepared statements (never accepts raw SQL text from tickets or envelopes).
- `executeSqlDecisionTurnLoop(adapter, plan, request, stepRunner, options)`: executes the bounded snapshot loop inside the shared `Symbol.for("canon.activeTxContext")` `AsyncLocalStorage` transaction scope (trapping any generated TS port guard with `E822`), verifies loaded-slice freshness before commit, retries confirmed serialization conflicts on a fresh snapshot without reusing slices, and recovers uncertain commits via `canon_operation_receipts` validated by a collision-free request fingerprint (`area`, `operation`, `args`, `schemaDigest`, `profile`).
- `createSqlStorePort(adapter, plan)`: exposes `initializeSchema`, `getState`, `setState`, `getByKey`, `findByIndex`, `listAll`, `upsertRow`, `deleteRow`, `getReceipt`, `runDecision`, and `runInTx`.

`canon diff` / `diffPrograms` also tracks `provider_profile_changes` and `affected_witnesses` (scanning `<gen_dir>/witnesses/*.witness.json` when present) and flags `exact_live_replay` incompatibilities when `datasetRevision`, `datasetDigest`, or any live provenance dimension drifts (`G12`).

## Replay modes and provenance

Provenance records separate the shared semantic profile from target-specific binary identity so compatible implementations can share conformance checks while exact replay stays strict.

| Replay mode              | Required behavior                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Exact live replay        | Verify the recorded target, provider identity and revision, semantic profile and dataset digest before running. Report mismatch explicitly; never silently substitute a newer dataset. |
| Cross-target conformance | Require a compatible semantic profile. Re-execute each native provider and report the first divergent observation alongside provider identity.                                         |
| Recorded-response replay | Use only approved, validated fixture values. Label the run simulated, fail closed on missing responses, and never emit a live pass.                                                    |

## Diagnostics and Gate #10

| Code   | Trigger                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| `E231` | A constant initializer depends on an extern, including through a helper                                    |
| `E320` | A public port payload exposes ghost or storage-only fields, including fields inherited through composition |
| `E506` | A stub or live result violates a contract, or input validation fails before dispatch                       |
| `E820` | Offline `canon check` example reaches an unstubbed `extern fn` call                                        |
| `E821` | Active non-draft target is missing a required live `extern fn` binding                                     |
| `E822` | A `port` enters a forbidden pure, contract, or transactional context (static or instrumented runtime trap) |
| `E823` | A `port` `op` does not return a typed `Result<T, E>`                                                       |
| `E824` | Contract predicate has invalid scope, binder, cycle, or contradictory stub                                 |
| `E825` | Conflicting physical ownership (cross-area overlap, code-vs-glue overlap, or overlapping glue entries)     |
| `E826` | Missing or insufficient structural evidence for a declared glue role                                       |
| `E827` | Role-specific package boundary violation                                                                   |
| `E828` | Demand-driven snapshot store driver read limit exceeded or non-progressing turn                            |
| `W829` | Glue file exceeds `max_glue_lines` or `max_glue_branch_depth`                                              |
| `W830` | Ambiguous retry metadata or unsynthesizable fake output without an explicit handler                        |
| `W831` | Public `extern fn` or `port` has no consumer in configured spec, package, and glue roots                   |
| `E832` | Recursive/cyclic `workflow` call graph, missing return, or invalid unbound step                            |

## Bounded workflows (`workflow`)

Contextual `workflow` declarations orchestrate transactional `action`s, `query` reads, and external `port` `op` calls without breaking `E822` transaction-gap isolation (`E822` direct mutations/forbidden callers, `E832` cycles/missing returns/unbound steps, `E320` ghost taint). `canon codegen` (`app`) automatically emits `<area>.workflows.canon.{ts,js,rs}` / `<area>_workflows_canon.py` only for areas declaring workflows, and both `canon test` and `canon task verify` automatically run crash-stop and `A -> B -> A` stale-worker verification via `runAreaWorkflowVerification` (`src/cli/workflow-runner.ts`). See [Bounded Workflows](./workflows.md) for syntax and verification semantics.

**Release Gate #10 (Host conformance):** Compare live bindings against laws and independent conformance vectors, and verify real test providers and scripted fakes against the same applicable contracts. Include negative failure controls for wrong return values, invalid payloads, ignored idempotency keys, `simulated: true` evidence promoted to live conformance, and incomplete observation arrays.

**Release Gate #11 (SQL transactional equivalence):** Compare Core materialized reference, generated TS `InMemory<Area>Store`, and `SqlStoreDriver` over real `node:sqlite` through the same differential transaction harness, with failure controls for unloaded-as-empty, dropped writes, leaked provisional batches, stale/cross-area batches, conflicting `operationId` reuse, and active-tx generated port calls (`E822`).

See also [Language Grammar](./grammar.md), [Diagnostic Codes](./diagnostics.md), [CLI and Manifest](./cli-and-manifest.md), and [Task Contracts](./task-contracts.md).
