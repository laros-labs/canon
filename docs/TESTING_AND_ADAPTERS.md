# Testing and Adapters

Use generated oracles, deterministic example query replay, Z3 solver escalation, and adapters to compare live implementations against Canon 1.0 specs.

## Your first stateful adapter

Save a minimal stateful spec as `specs/counter.canon`.

```canon
canon 1.0

area counter
  binds adapter memory = "../tests/counter.adapter.ts"::counterAdapter with {
    int: "number",
  }

type Step = Int where self >= 1 and self <= 5

state {
  count: Int = 0
}

action increment(delta: Step) -> Int
  because "Advances the counter by the requested step."
{
  state.count := state.count + delta
  return next(state.count)
}
```

Implement the adapter in `tests/counter.adapter.ts` (by default, TypeScript and JavaScript wire codecs marshal `Int` as safe-integer-guarded `number`; opt into `bigint` via `[codec] int = "bigint"` or `binds adapter ... with { int: "bigint" }`):

```ts
import type { SpecAdapter } from '@laros/canon';

type Driver = { count: number };
type CounterState = { atoms: unknown; entities: unknown; state: { count: number } };
type Call = { action: 'increment'; args: { delta: number } };
type Outcome = { action: 'increment'; result: number };

export const counterAdapter: SpecAdapter<Driver, CounterState, Call, Outcome> = {
  name: 'memory',
  async init() {
    return { count: 0 };
  },
  async step(driver, call) {
    driver.count += call.args.delta;
    return { action: 'increment', result: driver.count };
  },
  async project(driver) {
    return { entities: {}, state: { count: driver.count } };
  },
};
```

Configure `canon.toml` at the project root:

```toml
[project]
spec_version = "1.0"
target = "typescript"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"

[targets.typescript]
test_runner = "bun" # or "node" to isolate adapters in a Node subprocess
```

_(Need arbitrary-precision `bigint` wire values on `binds fn`, `binds schema`, or `binds adapter`? Set `int = "bigint"` under `[codec]` in `canon.toml` or per binding `with { int: "bigint" }`.)_

Run `canon test --area counter`. Canon generates an oracle for `counter`, drives `init`, `step`, and `project` with randomized `Step` inputs, and verifies that every returned count and projected state matches the spec. If `step` forgets to add `call.args.delta`, Canon shrinks the failing sequence to a single call:

```text
specs/counter.canon:4:26: error: Adapter "memory" outcome mismatch on "increment": expected {"action":"increment","result":{"$int":"1"}}, got {"action":"increment","result":{"$int":"0"}}.
  hint: Trace: increment({"delta":{"$int":"1"}})
```

Beyond stateful adapter fuzzing, `canon test` verifies `binds schema` types against Zod 4, Standard Schema, Pydantic v2, or Rust `serde` definitions, runs `[pure]` laws and `binds fn` exports, checks `[any]` state laws and `[reachable]` temporal properties (`once`, `historically`, `next(...)`), runs identical sequences against multiple `binds adapter` targets as twin checks, and tests overlapping action pairs for linearizability under `--concurrency`. Pass `--solver z3` or `--solver auto` to escalate unbounded pure laws, oversized decision grids, and `budget_exhausted` reachability obligations to Z3 SMT and Z3-BMC (see [Solvers and Z3](./reference/solvers-and-z3.md)). See [Spec Hygiene](./reference/spec-hygiene.md) for `W528`–`W533`, `W538`, and `--ratchet` workflows.

Use `--area`, `--adapter`, `--all`, `--runs`, `--seed`, `--solver`, `--draft`, `--replay-witnesses`, `--coverage-report`, `--witness-cache <dir>`, `--no-witness-cache`, and `--quiet-warnings` (repo-wide `W514`/`W515` warnings stay silenced by default in `canon test`) to focus or reproduce runs. Narrowing `canon test --area <name>` skips workspace-wide cross-area ownership/import checks while keeping `binds schema`, `binds fn`, and `binds adapter` checks (`E501`/`E502`/`W503`/`E510`) active for the selected area. Declaration and oracle ordering is canonicalized by symbol name so moving declarations between `fragment area` files preserves seed exploration deterministically.

## Deterministic example query replay and coverage scheduling

Stateful areas with many read-only queries can suffer from query starvation under purely random probing. Canon addresses this in two layers:

- **Deterministic example query replay:** When an `example` block executes `step` actions followed by query calls, `canon test` replays those exact action-and-query sequences against stateful `live_*` adapters before randomized fuzzing, asserting that every live query result matches the spec oracle (`E506`).
- **Non-starving coverage-first query scheduling (`src/core/query-schedule.ts`):** `createQueryCoverageTracker` tracks probed vs. uncovered runnable queries in deterministic code-point order, ensuring every runnable uncovered query is probed round-robin at least once before falling back to random draws.

When a bound adapter lacks `hydrate()`, `[reachable]` search replays only `init()`-rooted `example` prefixes (keeping full example traces ahead of sub-prefixes so long traces never evict shorter complete examples). When `hydrate()` is implemented or the area has `reads` dependencies, `given`-seeded examples (including `given state.<field> = <expr>` and `given <area>::state.<field> = <expr>`) and sampled imported worlds feed constructed fallback search with `stateOrigin: "constructed"`, calling `hydrate()` whenever local state/entities or imported entities differ from initial state.

## Implement an adapter

### TypeScript and JavaScript (`SpecAdapter`)

Import `SpecAdapter` from `@laros/canon` (or annotate with JSDoc `@type {import('@laros/canon').SpecAdapter<...>}` in JavaScript `for js` modules). Its type parameters describe the driver, oracle state, and action and query inputs and outputs. TypeScript and JavaScript adapter methods return promises.

| Method                                        | Contract                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| `init(atoms, handles, imported?, worldSeed?)` | Create the driver, receive optional `imported` state and `worldSeed`, bind atoms.     |
| `step(driver, call, handles)`                 | Invoke an action and return its outcome.                                              |
| `query(driver, call, handles)`                | Optionally probe the driver without advancing state.                                  |
| `project(driver, handles)`                    | Optionally report the current entities and singleton state.                           |
| `hydrate(state, handles)`                     | Optionally initialize a driver from a full `OracleState` snapshot (incl. `imported`). |
| `teardown(driver)`                            | Optionally release driver resources.                                                  |

An action outcome has an `action` name and either a `result` on success or an `error` on refusal. A `Unit` action can omit `result`.

`InitHandles` exposes `bind(handle, realId)`, `toReal(handle)`, and generic `toSpec<K extends string>(kind: K, realId: string): EntityHandle<K> | undefined` so `init` and `hydrate` can register existing atoms and entities with full handle-kind narrowing. `StepHandles` adds `created<K extends string>(kind: K, realId: string): EntityHandle<K>` and `chose<T>(varName: string, realValue: T)` so optimistic allocations and `choose` witness choices match the oracle. Read-only `query` and `project` calls receive `QueryHandles` (`toReal` and generic `toSpec<K>`), and adapters that handle `env action` transitions set `supportsEnvActions: true`.

When using `[codegen.ts]` or `[codegen.js]` with `features = ["adapter"]`, Canon generates `create<Area>SpecAdapter<Driver, RawAudit>(hooks)` (note: `exports = "pub_only"` applies to `app` and `zod` surfaces and is excluded from `adapter` generation):

- `hooks.init(worldSeed, atoms, handles, imported)` creates your driver with optional `worldSeed` and `imported` upstream states.
- `hooks.hydrate(driver, state, handles)` forwards the full `OracleState` (including `state.imported`) after re-binding atoms and calling `hooks.init`.
- `hooks.ghostWitnesses` (`GhostWitnesses<Driver = unknown, RawAudit = unknown>`) passes trailing `(driver, handles)` into `read<Entity>Ghost(row, handle, audit, driver, handles)` and `readStateGhost(..., audit, driver, handles)` so ghost observation hooks can query live driver state and translate handles without global singletons.

For fast stateful twin testing without writing a custom harness first, `[codegen.ts]` / `[codegen.js]` / `[codegen.python]` / `[codegen.rust]` with `features = ["store"]` emit `InMemory<Area>StorePort` (with `key`, `index`, `unique`, `acyclic`, and transaction semantics matching Core) so you can cross-check your production `StorePort` or `SpecAdapter` directly against an in-memory twin.

In TypeScript and JavaScript workspaces that run unused-export checks such as `knip`, `canon test` writes `<gen_dir>/canon-binds.gen.ts` (or `<gen_dir>/canon-binds.gen.js` for JS) referencing every bound export. Under Bun, bound TypeScript and JavaScript modules load natively; under Node.js 24+, TypeScript modules are transpiled in-process while preserving `import.meta.url`, `import.meta.dirname`, and `import.meta.filename`.

### Python 3.12+ (`SpecAdapter` Protocol)

In Python, an adapter class implements synchronous or `async def` methods (`init`, `step`, and optional `query`, `project`, `hydrate`, `teardown`). `call` is a `dict` of the form `{"action": "<action_name>", "args": { ... }}` after `CodecOptions` conversion. `step` returns `{"action": "<action_name>", "result": ...}` or `{"action": "<action_name>", "error": ...}` for refused actions, omitting `"result"` for `Unit` actions.

`handles` provides both snake_case and camelCase methods: `bind(handle, real_id)`, `to_real` / `toReal`, `to_spec` / `toSpec`, `created(kind, real_id)`, and `chose(var_name, real_value)`. The Python runner rejects `float`, `str`, and `bool` values where Canon expects `Int`, validates tagged-union payload arity strictly, and formats mismatches with `!r` quoting so `"1"` stays distinct from `1`. Under `--concurrency`, synchronous methods run in a `ThreadPoolExecutor`, while `async def` methods share an event loop per trial batch so `asyncio.Lock` instances on `self` exercise real contention.

### Rust Edition 2024 (`SpecAdapter` Trait)

In Rust, `[codegen.rust]` emits a `std`-only `SpecAdapter` trait and `CanonRng`/`ValueTree` shrinking oracle that compiles with `rustc --edition 2024`. The Rust test runner verifies `binds fn`, `binds schema` (with `serde`), and stateful `binds adapter` implementations with `E506` checked before `E509`, `version: 1` `CanonicalTrace` witness replay, and `std::thread::scope` concurrency testing.

### Bounded workflow verification

For multi-step `workflow` declarations that combine transactional actions, queries, and external `port` calls, both `canon test` and `canon task verify` automatically run `runAreaWorkflowVerification` (`src/cli/workflow-runner.ts`), executing pure Core single-worker simulation, crash-stop invariant and idempotency checks, and 2-worker stale-worker (`A -> B -> A`) interleaving verification using type-aware fake port responses synthesized from `PortOpPlan`. See [Bounded Workflows](./reference/workflows.md).

## Map entity and atom handles

Specs use symbolic handles like `PullRequest#1` or `CommitSha#1` so properties never depend on database primary keys or random UUIDs.

Pre-seeded `atom` handles not explicitly bound via `handles.bind(h, realId)` in `init` default to their literal handle string (for example `"CommitSha#1"`). When an action executes `create Foo { ... }`, the adapter calls `handles.created('Foo', realId)` and returns the handle where required. Canon compares the action outcome (`E506`) before checking creation count, kind, and order against `step.createdQueue` (`E509`) so adapter errors surface directly instead of being masked by missing handles; any action that can allocate multiple entities of the same kind (`create` twice or `create_each`) requires `adapter.project` (`E510`).

Before `--concurrency` runs overlapping action pairs, Canon calls `hydrate` on a previously visited oracle state. `hydrate` must bind every live local entity in `state.entities` via `handles.bind(h, realId)` (`E509` if missed), while imported read-only entities from `reads` areas auto-bind if omitted.

## Configure wire codecs

Use [wire codecs](./reference/wire-codecs.md) to map field names, optional values, integers, `Bytes` encodings (`bytes_encoding`), and tagged unions to the implementation's representation. In mixed TypeScript/JavaScript/Python/Rust repositories, suffix `binds fn`, `binds schema`, or `binds adapter` with `for typescript`, `for js`, `for python`, or `for rust` (alias `rs`) and select targets via `[project].targets` or `--target <id>`. See [bound law input products](./reference/state-and-laws.md#bound-law-input-products) to keep generated test domains compact.

## Generate application contracts (`ts`, `js`, `python`, `rust`, `json-schema`, and `markdown`)

To consume strict boundary validators, Zod 4 / Pydantic v2 / `serde` schemas, pure decision functions, immutable state transitions, Draft 2020-12 JSON Schema, and literate Markdown docs directly in application code without `fast-check` or `hypothesis` dependencies, run `canon codegen`:

```bash
canon codegen --target ts,js,python,rust --features app,validator --out-dir gen specs/
canon codegen --target json-schema --out-dir gen/schemas specs/
canon codegen --target markdown --audience both --out-dir docs/generated specs/
```

Each generated `app` module exports:

- **Wire types & `DecodeResult` validators**: `decode<Type>` / `assert<Type>` in TypeScript and JavaScript (`decode_<type>` / `assert_<type>` in Python, `decode_<type>` in Rust) honoring `[codec]`, area `codec with { ... }`, and per-type `binds schema` rules.
- **Discriminated action & query envelopes**: `ActionInput`, `ActionOutcome`, `QueryInput`, `QueryOutcome`, `decodeActionInput` / `decode_action_input`, `decodeQueryInput` / `decode_query_input`, `<Area>Handlers`, and `dispatch<Area>Action` / `dispatch_<area>_action`.
- **Pure decisions & immutable state engine**: wire-ergonomic wrappers for pure `rule`/`grid` callables plus `createInitial*State`, `canRun*Action`, `step*Action`, `run*Query`, and `check*Invariants`.

For TypeScript and JavaScript monorepos, configuring `[codegen.ts]` or `[codegen.js]` in `canon.toml` with `features = ["app", "validator"]` (or per-area `area_features`) emits modular split files (`_runtime<file_suffix>`, `<area>.types<file_suffix>`, `<area>.rules<file_suffix>`, `<area>.transitions<file_suffix>` for pure row-level DB transitions, `<area>.zod<file_suffix>`, `<area>.machine<file_suffix>`, and `<area>.workflows<file_suffix>` only for areas declaring `workflow` blocks) directly into per-area package directories (`areas` / `runtime_roots` / `imports`), with:

- **Visibility filtering**: `pub` modifiers + `exports = "auto" | "pub_only"`. Under `"auto"` (default), any area declaring at least one `pub` symbol filters both `app` and `validator` strictly to `pub` exports (skipping `validator` output when `pub` types are empty), while areas with zero `pub` declarations export all symbols. `"pub_only"` enforces filtering even without `pub` declarations (and neither filters `adapter` generation).
- **JSON Schema 2020-12**: `json_schema_ids = true`, `one_of = true`, `union_style = "untagged" | "untagged_exclusive"`, and direct `--target json-schema` with `json_schema = "strict"`.
- **Runtime & naming controls**: `decimal_runtime = "builtin" | "metior"`, `function_case = "camel"`, `enum_strip_prefix` / `enum_prefixes`, `bigint_types` / `bigint_areas`, and root `canon.lock.json` SHA-256 verification via `canon codegen --target ts --check` and `canon check --codegen`.

For boundary and hygiene CI enforcement in the same `canon check` run, configure `[boundaries]` (boolean or scoped `no_cycles` for `E516`, string/table/array `barrel` for `E517`, `enum_branch_allow` for `E505`, and `allow_imports` for `E522`), unused-`pub` detection (`unused_pub` / `caller_roots` / `unused_pub_ignore_areas` for `W518`/`E518`), inline `z.enum` / `*Wire` / `*Domain` duplicate checks (`W525`/`W526`), `[hygiene.secrets]` secret scanning (auto-enabled when present), and downward-only `canon check --ratchet` / `--ratchet-update` against line budgets (`max_spec_lines`, `max_adapter_lines`), spec-modeling warnings (`W538`), and AST clone detection (`W514`/`W515`). Pure re-export barrel files (`export { ... } from ...`) are automatically excluded from Canon LCOV coverage summaries so required `barrel` files do not dilute coverage gates.

## Replay counterexamples

When an external `[pure]` or `[any]` law fails, the `E506` diagnostic includes the failing quantifier bindings. Exceptions inside a single law, compile-time `example`, or schema check surface as `E506`, `E401`, or `E502` diagnostics while the rest of the suite keeps running.

To turn a failing adapter trace into a regression test—or automatically capture one when an adapter fails—save a `CanonicalTrace` JSON file such as `tests/witnesses/counter.witness.json`:

```json
{
  "area": "counter",
  "steps": [
    { "action": "increment", "args": { "delta": { "$int": "2" } }, "expectedOutcome": { "action": "increment", "result": { "$int": "2" } } }
  ]
}
```

When an adapter fails with `E506` or `E509` during `canon test` (on TypeScript, JavaScript, Python, or Rust targets), Canon automatically shrinks the failing trace and writes a replayable `CanonicalTrace` JSON witness to `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json`, printing the exact `--replay-witnesses` command in the diagnostic hint.

Pass a single witness `.json` file or a witness directory to `canon test` so fixed edge cases replay deterministically before randomized fuzzing starts:

```bash
canon test --replay-witnesses tests/witnesses
canon test --area counter --adapter memory --replay-witnesses tests/.canon-gen/witnesses/counter.memory.failure.witness.json
```

If the counter adapter still omits `call.args.delta`, witness replay stops on step 0 with `E506` (`Adapter "memory" outcome mismatch on "increment": expected {"action":"increment","result":{"$int":"2"}}, got {"action":"increment","result":{"$int":"0"}}.`).
