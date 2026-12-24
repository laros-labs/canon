# Testing and Adapters

Use generated oracles and adapters to compare a live implementation with its Canon spec.

## Your first stateful adapter

Save a minimal stateful spec as `specs/counter.canon`.

```canon
canon 0.8

area counter
  binds adapter memory = "../tests/counter.adapter.ts"::counterAdapter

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

Implement the adapter in `tests/counter.adapter.ts` (by default, TypeScript wire codecs marshal `Int` as safe-integer-guarded `number`; opt into `bigint` via `[codec] int = "bigint"` or `binds adapter ... with { int: "bigint" }`):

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

Beyond stateful adapter fuzzing, `canon test` verifies `binds schema` types against Zod, Standard Schema, or Pydantic v2 definitions, runs `[pure]` laws and `binds fn` exports, checks `[any]` state laws and `[reachable]` temporal properties (`once`, `historically`, `next(...)`), runs identical sequences against multiple `binds adapter` targets as twin checks, and tests overlapping action pairs for linearizability under `--concurrency`. Use `--area`, `--adapter`, `--all`, `--runs`, `--seed`, `--draft`, `--replay-witnesses`, and `--quiet-warnings` (repo-wide `W514`/`W515` warnings stay silenced by default in `canon test`) to focus or reproduce runs. Declaration and oracle ordering is canonicalized by symbol name so moving declarations between `fragment area` files preserves seed exploration deterministically.

## Implement an adapter

### TypeScript (`SpecAdapter`)

Import `SpecAdapter` from `@laros/canon`. Its type parameters describe the driver, oracle state, and action and query inputs and outputs. TypeScript adapter methods return promises.

| Method                            | Contract                                                    |
| --------------------------------- | ----------------------------------------------------------- |
| `init(atoms, handles, imported?)` | Create the driver and bind existing atoms.                  |
| `step(driver, call, handles)`     | Invoke an action and return its outcome.                    |
| `query(driver, call, handles)`    | Optionally probe the driver without advancing state.        |
| `project(driver, handles)`        | Optionally report the current entities and singleton state. |
| `hydrate(state, handles)`         | Optionally initialize a driver from an oracle snapshot.     |
| `teardown(driver)`                | Optionally release driver resources.                        |

An action outcome has an `action` name and either a `result` on success or an `error` on refusal. A `Unit` action can omit `result`.

`InitHandles` exposes `bind(handle, realId)`, `toReal(handle)`, and `toSpec(kind, realId)` so `init` and `hydrate` can register existing atoms and entities. `StepHandles` adds `created(kind, realId)` and `chose(varName, realValue)` so optimistic allocations and `choose` witness choices match the oracle. Read-only `query` and `project` calls receive `QueryHandles` (`toReal` and `toSpec`), and adapters that handle `env action` transitions set `supportsEnvActions: true`.

In TypeScript workspaces that run unused-export checks such as `knip`, `canon test` writes `<gen_dir>/canon-binds.gen.ts` referencing every bound export. Under Bun, bound TypeScript modules load natively; under Node.js 22+, they are transpiled in-process while preserving `import.meta.url`, `import.meta.dirname`, and `import.meta.filename`.

### Python 3.12+ (`SpecAdapter` Protocol)

In Python, an adapter class implements synchronous or `async def` methods (`init`, `step`, and optional `query`, `project`, `hydrate`, `teardown`). `call` is a `dict` of the form `{"action": "<action_name>", "args": { ... }}` after `CodecOptions` conversion. `step` returns `{"action": "<action_name>", "result": ...}` or `{"action": "<action_name>", "error": ...}` for refused actions, omitting `"result"` for `Unit` actions.

`handles` provides both snake_case and camelCase methods: `bind(handle, real_id)`, `to_real` / `toReal`, `to_spec` / `toSpec`, `created(kind, real_id)`, and `chose(var_name, real_value)`. The Python runner rejects `float`, `str`, and `bool` values where Canon expects `Int`, validates tagged-union payload arity strictly, and formats mismatches with `!r` quoting so `"1"` stays distinct from `1`. Under `--concurrency`, synchronous methods run in a `ThreadPoolExecutor`, while `async def` methods share an event loop per trial batch so `asyncio.Lock` instances on `self` exercise real contention.

## Map entity and atom handles

Specs use symbolic handles like `PullRequest#1` or `CommitSha#1` so properties never depend on database primary keys or random UUIDs.

Pre-seeded `atom` handles not explicitly bound via `handles.bind(h, realId)` in `init` default to their literal handle string (for example `"CommitSha#1"`). When an action executes `create Foo { ... }`, the adapter calls `handles.created('Foo', realId)` and returns the handle where required. Canon compares the action outcome (`E506`) before checking creation count, kind, and order against `step.createdQueue` (`E509`) so adapter errors surface directly instead of being masked by missing handles; any action that can allocate multiple entities of the same kind (`create` twice or `create_each`) requires `adapter.project` (`E510`).

Before `--concurrency` runs overlapping action pairs, Canon calls `hydrate` on a previously visited oracle state. `hydrate` must bind every live local entity in `state.entities` via `handles.bind(h, realId)` (`E509` if missed), while imported read-only entities from `reads` areas auto-bind if omitted.

## Configure wire codecs

Use [wire codecs](./reference/wire-codecs.md) to map field names, optional values, integers, and tagged unions to the implementation's representation. In mixed TypeScript/Python repositories, suffix `binds fn`, `binds schema`, or `binds adapter` with `for typescript` or `for python` and select targets via `[project].targets` or `--target <id>`. See [bound law input products](./reference/state-and-laws.md#bound-law-input-products) to keep generated test domains compact.

## Generate application contracts (`ts` & `python` with `features = ["app"]`)

To consume strict boundary validators, pure decision functions, and immutable state transitions directly in application code without `fast-check` or `hypothesis` dependencies, run `canon codegen` with `--target ts --features app` (`<area>.contract.gen.ts`) or `--target python --features app` (`<area>_contract.py`):

```bash
canon codegen --target ts,python --features app --out-dir gen specs/
```

Each generated module exports:

- **Wire types & `DecodeResult` validators**: `decode<Type>` / `assert<Type>` in TypeScript (`decode_<type>` / `assert_<type>` in Python) honoring `[codec]`, area `codec with { ... }`, and per-type `binds schema` rules.
- **Discriminated action & query envelopes**: `ActionInput`, `ActionOutcome`, `QueryInput`, `QueryOutcome`, `decodeActionInput` / `decode_action_input`, `decodeQueryInput` / `decode_query_input`, `<Area>Handlers`, and `dispatch<Area>Action` / `dispatch_<area>_action`.
- **Pure decisions & immutable state engine**: wire-ergonomic wrappers for pure `rule`/`grid` callables plus `createInitial*State`, `canRun*Action`, `step*Action`, `run*Query`, and `check*Invariants`.

For TypeScript monorepos, configuring `[codegen.ts]` with `features = ["app"]` in `canon.toml` emits modular split files (`_runtime<file_suffix>`, `<area>.types<file_suffix>`, `<area>.rules<file_suffix>`, `<area>.transitions<file_suffix>` for pure row-level DB transitions, and `<area>.machine<file_suffix>`, defaulting to `.gen.ts` or e.g. `.canon.ts`) directly into per-area package directories (`[codegen.ts.areas]` / `runtime_roots` / `[codegen.ts.imports]`), with optional `pub` visibility filtering (`pub rule` / `pub grid` / `pub type` / `pub enum` / `pub record` / `pub action` / `pub query` + `exports = "auto" | "pub_only"`, keeping unmarked transitively referenced types so `tsc --strict` stays green), `caller_roots` / `unused_pub` (`W518`/`E518`) / `unused_pub_ignore_areas`, `function_case = "camel"`, `enum_strip_prefix` / `[codegen.ts.enum_prefixes]`, `bigint_types` / `bigint_areas`, and root `canon.lock.json` SHA-256 verification via `canon codegen --target ts --check` and `canon check`.

For boundary and hygiene CI enforcement in the same `canon check` run, configure `[boundaries]` (boolean or scoped `no_cycles` for `E516`, string/table/array `barrel` for `E517`, `enum_branch_allow` for `E505`, and `allow_imports` for `E522`), `[codegen.ts]` unused-`pub` detection (`unused_pub` / `caller_roots` / `unused_pub_ignore_areas` for `W518`/`E518`), and downward-only `canon check --ratchet` / `--ratchet-update` against `[hygiene]` line budgets (`max_spec_lines`, `max_adapter_lines`) and AST clone detection (`W514`/`W515`).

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

When an adapter fails with `E506` or `E509` during `canon test` (on either TypeScript or Python targets), Canon automatically shrinks the failing trace and writes a replayable `CanonicalTrace` JSON witness to `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json`, printing the exact `--replay-witnesses` command in the diagnostic hint.

Pass a single witness `.json` file or a witness directory to `canon test` so fixed edge cases replay deterministically before randomized fuzzing starts:

```bash
canon test --replay-witnesses tests/witnesses
canon test --area counter --adapter memory --replay-witnesses tests/.canon-gen/witnesses/counter.memory.failure.witness.json
```

If the counter adapter still omits `call.args.delta`, witness replay stops on step 0 with `E506` (`Adapter "memory" outcome mismatch on "increment": expected {"action":"increment","result":{"$int":"2"}}, got {"action":"increment","result":{"$int":"0"}}.`).
