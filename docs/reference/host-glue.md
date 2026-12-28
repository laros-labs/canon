# Host Glue and Ports

Host glue declarations connect pure Canon specifications to deterministic host computations, external effect capabilities, and role-checked adapter paths without leaking runtime dependencies into pure Core modules.

## Shared architecture (Slices A–C)

Canon 1.0 Host Glue ships as three composable layers that share existing compiler and runner primitives rather than introducing parallel pipelines:

- **One normalized ownership index:** Resolves `owns code` and `owns glue` paths, aliases, and roles once across boundary checks, hygiene budgets, task selectors, pre-tool hooks, and semantic diffs.
- **One `ContractSpecPlan`:** Shared between `extern fn` and `port` `op` declarations so input refinements, `requires` preconditions, output shapes, and `ensures` postconditions reuse the exact same lowering and runtime guard checks.
- **One `"version": 1` witness provenance extension:** Records replay-safe contract revisions, provider identities, dataset digests, and validated fixture references inside the existing version-1 witness envelope without copying secrets or private payloads.

> **Scope note:** Demand-driven Rust FFI store bridging (§6) and diagnostic `E828` are explicitly deferred from Slices A–C. Projects can adopt `owns glue`, `extern fn`, and `port` independently of Rust or a database.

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
  ensures res => is_ok(res) or is_err(res)
  because "Host supplies the versioned unit conversion catalog." ["HG-01"]
```

Offline checking matches deterministic stubs without invoking host code:

```canon
given fn convert_mass(1000.000000, "mg", "g") = ok(1.000000)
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
    ensures res => is_ok(res) or is_err(res)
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
max_glue_lines = 250
max_glue_branch_depth = 5
```

Valid presets are `"none" | "progressive" | "full" | "strict"`. Explicit hygiene settings override preset defaults.

Role grants never override an explicit ban. Role-restricted packages imported outside an `owns glue` path carrying the matching role fail with `E827`. Oversized or deeply nested glue files emit `W829` (defaults: `250` lines, branch depth `5`).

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

| Target     | `extern fn` contract                                      | `port` contract (`--features port`)                                         |
| ---------- | --------------------------------------------------------- | --------------------------------------------------------------------------- |
| TypeScript | Typed `<Area>Externs` dictionary injected at construction | `<area>.ports.canon.ts`: promise interface, guards, codecs, and seeded fake |
| Python     | Typed `<Area>Externs` protocol injected at construction   | `<area>_ports_canon.py`: async `Protocol`, guards, codecs, and seeded fake  |
| Rust       | Runtime-independent `<Area>Externs` trait                 | `<area>.ports.canon.rs`: runtime-independent trait, guards, and seeded fake |

Generated fakes provide deterministic scripted schedules covering six step kinds: `ok`, `domain_err`, `transient_transport_err`, `lost_ack_after_commit`, `duplicate_delivery`, and `reordered_completion`. Where a signature cannot synthesize a valid business result automatically, an explicit fake handler or fixture is required (`W830`).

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
| `W829` | Glue file exceeds `max_glue_lines` or `max_glue_branch_depth`                                              |
| `W830` | Ambiguous retry metadata or unsynthesizable fake output without an explicit handler                        |
| `W831` | Public `extern fn` or `port` has no consumer in configured spec, package, and glue roots                   |

> **Deferred:** `E828` (FFI read limit exceeded or non-progressing turn) is reserved for the deferred Rust FFI store bridge.

**Release Gate #10 (Host conformance):** Compare live bindings against laws and independent conformance vectors, and verify real test providers and scripted fakes against the same applicable contracts. Include negative failure controls for wrong return values, invalid payloads, ignored idempotency keys, and any fake falsely reported as a live pass.

See also [Language Grammar](./grammar.md), [Diagnostic Codes](./diagnostics.md), [CLI and Manifest](./cli-and-manifest.md), and [Task Contracts](./task-contracts.md).
