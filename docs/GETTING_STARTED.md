# Getting Started with Canon

Write a Canon 1.0 decision grid, check its coverage, and test a TypeScript, JavaScript, Python 3.12+, or Rust (Edition 2024) implementation against it.

> Want to try totality and disjointness checks before installing? Open the [Browser Playground](https://laros.systems/canon/#playground) and remove a row from a decision grid.

## Adopt one module at a time

You do not need to spec your whole codebase. Pick **one** high-risk area—billing rules, RBAC permissions, rate limiters, a sync state machine, or a bounded `workflow`—and leave CRUD glue untouched.

A fast workflow for existing repos:

1. Point a fast, inexpensive model at your existing `.md` docs or source code for that module and have it draft a `.canon` file.
2. Run `canon check` to surface missing input combinations (`E302`), overlapping clauses (`E303`), and missing `because` justifications (`E217`).
3. Audit the `because` clauses yourself (or with a frontier model)—contradictions and guessed business rules jump out immediately.
4. Bind the live code (`binds fn`, `binds schema`, or `binds adapter`) and run `canon test`.

## Install Canon

Install the standalone native Bun AOT binary directly with zero JavaScript runtime required (~12 ms startup, ideal for hooks and pure Python or Rust repositories):

```bash
# macOS & Linux:
curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh
mkdir -p specs src
```

On Windows PowerShell:

```powershell
irm https://github.com/laros-labs/canon/releases/latest/download/install.ps1 | iex
```

Or install via Bun / npm (`bun install -g @laros/canon` or `npm install -g @laros/canon`), or pin dev tools locally (`bun add -d @laros/canon` → `bunx canon`, or `npm install -D @laros/canon` → `./node_modules/.bin/canon`).

If you use coding agents in the repository, run `canon docs` for the complete version-pinned offline language reference, or `canon skill install` to write the skill into `.agents/skills/canon/SKILL.md` and `.claude/skills/canon/SKILL.md`.

For the Python target, create a Python 3.12 or later virtual environment and install Hypothesis:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install hypothesis
```

## Check a decision grid

Save this spec as `specs/parcel_route.canon`.

```canon
canon 1.0

area parcel_route

enum Size = small | large

enum Route = locker | counter

grid route_parcel(parcel_size: Size, staffed: Bool) -> Route
  because "Small parcels can use a locker when the counter is closed."
{
  | parcel_size | staffed | => route   |
  | small       | false   | => locker  |
  | small       | true    | => counter |
  | large       | _       | => counter |
}

example "large parcels go to the counter"
  because "Lockers accept small parcels only."
{
  expect route_parcel(large, false) == counter
}
```

Check the example and all four input combinations, then apply Canon's formatter.

```bash
canon check specs/parcel_route.canon
canon fmt specs/parcel_route.canon
```

Removing a row reports the exact uncovered input combination. Adding an overlapping row reports the conflict. For oversized grids, unbounded `[pure]` laws, `view` 2-safety checks (`E352`), or bounded reachability, pass `--solver z3` or `--solver auto` (see [Solvers and Z3](./reference/solvers-and-z3.md)).

## Bind a TypeScript implementation

Add `canon.toml` at the project root using unified target tables (`[codegen.ts]`, `[codegen.js]`, `[codegen.python]`, `[codegen.rust]`, `[codegen.markdown]`, and direct `--target json-schema` emission):

```toml
[project]
spec_version = "1.0"
target = "typescript"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"

[codegen.ts]
features = ["app", "validator"]
exports = "pub_only" # emit only pub symbols and their transitive type dependencies
```

For multi-package monorepos, declare a root `[workspace]` section with `members`, `exclude`, and `extends = "//"` in member manifests, then target packages with `canon check -p <member>` or `canon codegen -p <member>`. Enable semantic spec hygiene (`W528`–`W533`, `W538`, and e-graph `W515`) under `[hygiene.specs]` with `strictness = "warn"` or `"strict"` — see [Spec Hygiene](./reference/spec-hygiene.md).

To consume `pub` pure types and rules from another package without copying specs, declare `[dependencies]` in `canon.toml`:

```toml
[dependencies]
protocol = { package = "@laros/protocol" }
shared = { path = "../shared-specs" }
```

External dependency areas are one-way and read-only (no `reads`, no private/stateful leaks, no tests or `binds` run on deps). Map an area under `[codegen.<target>.imports]` to emit external package imports, or leave it unmapped to inline referenced definitions standalone.

To emit standalone Draft 2020-12 JSON Schema or deterministic literate Markdown documentation directly from your specs:

```bash
canon codegen --target json-schema --out-dir gen/schemas specs/
canon codegen --target markdown --audience both --doc-lang auto --out-dir docs/generated specs/
```

See [Literate Docs and Markdown](./reference/literate-and-markdown.md) for `#`/`##`/`###` headings, `prose {}` / `pub prose {}`, and `[codegen.markdown]` routing.

Add `src/parcel-route.ts`:

```ts
export function routeParcel(parcelSize: 'small' | 'large', staffed: boolean): 'locker' | 'counter' {
  return parcelSize === 'small' && !staffed ? 'locker' : 'counter';
}
```

Add the binding below the area declaration. The module path is relative to the spec.

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route = "../src/parcel-route.ts"::routeParcel
```

## Bind a JavaScript implementation (ESM + JSDoc)

For plain JavaScript projects without a TypeScript build step, set `target = "js"` (aliases `javascript`, `jsdoc`) and configure `[codegen.js]` to emit ESM `.canon.js` modules with JSDoc types (`allowJs`/`checkJs` clean). In multi-target specs, qualify JS bindings with `for js`:

```js
/**
 * @param {'small' | 'large'} parcelSize
 * @param {boolean} staffed
 * @returns {'locker' | 'counter'}
 */
export function routeParcel(parcelSize, staffed) {
  return parcelSize === 'small' && !staffed ? 'locker' : 'counter';
}
```

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route for js = "../src/parcel-route.js"::routeParcel
```

## Bind a Python implementation

For Python, set `target = "python"` (and configure `[codegen.python]` with `features = ["app", "validator"]` when generating modules) in the same manifest, then create `src/parcel_route.py`. Canon looks for a local `.venv` if no interpreter is configured.

```python
from typing import Literal

def route_parcel(
    parcel_size: Literal["small", "large"], staffed: bool
) -> Literal["locker", "counter"]:
    return "locker" if parcel_size == "small" and not staffed else "counter"
```

Use the Python binding in the spec header:

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route = "../src/parcel_route.py"::route_parcel
```

## Bind a Rust implementation (Edition 2024)

For Rust, set `target = "rust"` and `[targets.rust] edition = "2024"` (Edition 2024 only). Configure `[codegen.rust]` with composable features (`app`, `serde`, `store`, `oracle`, `adapter`, `port`): `app`, `store`, `oracle`, `adapter`, and `port` are `std`-only and compile with bare `rustc --edition 2024` (zero external crates). Only `serde` requires `serde` and `serde_json`. See [examples/rust-ledger](../examples/rust-ledger) for a complete workspace.

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route for rust = "../src/parcel_route.rs"::route_parcel
```

## Verify the binding

Add a law that compares the bound function with the grid for each input pair.

```canon
law routes_agree [pure]
  because "The implementation must route parcels according to the grid."
{
  for any parcel_size: Size, staffed: Bool:
    live_route(parcel_size, staffed) == route_parcel(parcel_size, staffed)
}
```

With the manifest in place, Canon discovers specs in `specs/`. The test command checks the law against the live implementation.

```bash
canon check
canon test --area parcel_route --seed 42
```

Try returning `'counter'` for every input. `canon test` reports the exact mismatch on `(small, false)`.

For stateful code, continue with [Testing and Adapters](./TESTING_AND_ADAPTERS.md). For multi-step orchestration over actions, queries, and ports, see [Bounded Workflows](./reference/workflows.md). For scoped changes and agent hooks, see [Task Workflow](./TASK_WORKFLOW.md).
