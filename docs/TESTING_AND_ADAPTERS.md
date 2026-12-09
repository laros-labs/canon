# Testing and Adapters

Use generated oracles and adapters to compare a live implementation with its Canon spec.

## What Canon tests

Depending on what a spec declares, `canon test` executes up to seven verification layers inside an OS `mkdir` lockdir slot (`[verification].max_parallel_slots`):

1. **Schema parity (`binds schema`)** — Checks structural equivalence between Canon enums, records, and unions and Zod / Standard Schema types (TypeScript) or Pydantic v2 `BaseModel` / `Enum` classes (Python), reporting `E502` / `W503`.
2. **Pure law & external function checks (`[pure]` / `binds fn`)** — Evaluates `[pure]` laws across finite quantifier domains or `fast-check` / `hypothesis` generators, and runs laws that call external `binds fn` functions (`E506`).
3. **Hyperproperty laws (`[any]`)** — Verifies multi-state properties (`s1, s2: state`) across sampled pairs of states.
4. **Reachability invariants (`[reachable]`)** — Evaluates trace properties with `once`, `historically`, and post-state reads via `next(...)` during generated stateful traces.
5. **Stateful `SpecAdapter` fuzzing** — Generates randomized sequences of valid actions (guided by `requires` preconditions and `choose` steps), drives `adapter.step` and optional `adapter.query`, compares return values (`ok` / `err`) and projected state (`project`), and shrinks failing sequences to shorter counterexamples (`E506`).
6. **Twin-adapter differential checks** — When an area binds multiple `binds adapter` targets (for example `memory` and `postgres`), runs identical generated sequences against both and verifies matching outcomes.
7. **2-way Concurrency Linearizability (`--concurrency`)** — The TypeScript target explores overlapping pairs of concurrently enabled actions against hydrated states (`fc.scheduler()` and `Promise.all`) and searches for a valid sequential linearization order (`E506`).

See [CLI options](./reference/cli-and-manifest.md#commands) to select areas and adapters, set test budgets, or replay witnesses.

## Implement an adapter

### TypeScript (`SpecAdapter`)

Import `SpecAdapter` from `@laros/canon`. Its type parameters describe the driver, oracle state, and action and query inputs and outputs. TypeScript adapter methods return promises.

| Method | Contract |
| --- | --- |
| `init(atoms, handles, imported?)` | Create the driver and bind existing atoms. |
| `step(driver, call, handles)` | Invoke an action and return its outcome. |
| `query(driver, call, handles)` | Optionally probe the driver without advancing state. |
| `project(driver, handles)` | Optionally report the current entities and singleton state. |
| `hydrate(state, handles)` | Optionally initialize a driver from an oracle snapshot. |
| `teardown(driver)` | Optionally release driver resources. |

An action outcome has an `action` name and a `result` for a successful return or an `error` for a refusal. A Unit action can omit `result`. See the [adapter interface](../src/core/adapter.ts) for the full TypeScript signatures.

### Python 3.12+ (`SpecAdapter` Protocol)

In Python, an adapter class implements matching synchronous or `async def` methods (`init`, `step`, and optional `query`, `project`, `hydrate`, `teardown`):

- `call` is a `dict`: `{"action": "<action_name>", "args": { ... }}` (after applying `CodecOptions`).
- `step` returns `{"action": "<action_name>", "result": ...}` or `{"action": "<action_name>", "error": ...}` (for refused actions; actions returning `Unit` may omit `"result"`).
- `handles` exposes snake_case or camelCase attributes: `bind(handle, real_id)`, `to_real` / `toReal`, `to_spec` / `toSpec`, `created(kind, real_id)`, and `chose(var_name, real_value)`.

## Map entity and atom handles

Specs use symbolic handles like `PullRequest#1` or `CommitSha#1` so properties never depend on real UUIDs or auto-increment primary keys:

- **Atom handles (`init`)**: Any pre-seeded `atom` handle not explicitly bound via `handles.bind(h, realId)` during `init` defaults to its literal handle string (`"CommitSha#1"`).
- **Entity handles (`created`)**: When an action executes `create Foo { ... }`, your adapter calls `handles.created('Foo', realId)` and returns the created handle as needed. Before each `step`, Canon tracks exact creation order against `step.createdQueue` (`E509` on count, kind, or order mismatch). Any action capable of allocating multiple entities of the same kind (`create` twice or `create_each`) requires `adapter.project` (`E510 MissingAdapterCapability`).
- **Hydrating states (`hydrate` for `--concurrency`)**: Before running concurrent action pairs, Canon hydrates a previously visited oracle state. Every live **local** entity in `state.entities` must be bound via `handles.bind(h, realId)` inside `hydrate` (`E509` if missed). Imported read-only entities from `reads` areas auto-bind if omitted.

## Configure wire codecs

Use [wire codecs](./reference/wire-codecs.md) to map field names, optional values, integers, and tagged unions to the implementation's representation. See [law input products](./reference/state-and-laws.md#bound-law-input-products) to control the size of generated test domains.

## Replay counterexamples

- **Counterexample witness bindings on pure/hyper laws**: When an external `[pure]` or `[any]` law fails, inspect the `E506` diagnostic for the failing law.
- **Crash isolation**: Exceptions inside one law, compile-time `example`, or schema inspection can surface as structured diagnostics (`E506`, `E401`, or `E502`) while the remaining suite continues.
- **Shrunk stateful traces & witness replay**: Save failing `CanonicalTrace` JSON traces into a directory (for example `tests/witnesses/`) and pass `--replay-witnesses tests/witnesses` to `canon test` (and CI) so fixed edge cases replay deterministically on every run before randomized fuzzing starts.
