# Getting Started with Canon

Write a decision grid, check its coverage, and test a TypeScript or Python implementation against it.

## Install Canon

Use Node.js 22 or later (or Bun). Install the `canon` CLI globally once so you can run it in any TypeScript or Python repository without adding `node_modules/` to Python projects:

```bash
npm install -g @laros/canon
mkdir -p specs src
```

For TypeScript projects that pin dev tools locally, you can also run `npm install -D @laros/canon` and invoke `./node_modules/.bin/canon`.

For the Python target, create a Python 3.12 or later virtual environment and install Hypothesis:

```bash
python3 -m venv .venv
.venv/bin/python -m pip install hypothesis
```

## Check a decision grid

Save this spec as `specs/parcel_route.canon`.

```canon
canon 0.8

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

Removing a row reports the exact uncovered input combination. Adding an overlapping row reports the conflict.

## Bind a TypeScript implementation

Add `canon.toml` at the project root.

```toml
[project]
target = "typescript"
specs_dir = "specs"
gen_dir = "tests/.canon-gen"
```

Create `src/parcel-route.ts`.

```ts
export function routeParcel(
  parcelSize: 'small' | 'large',
  staffed: boolean,
): 'locker' | 'counter' {
  return parcelSize === 'small' && !staffed ? 'locker' : 'counter';
}
```

Add the binding below the area declaration. The module path is relative to the spec.

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route = "../src/parcel-route.ts"::routeParcel
```

## Bind a Python implementation

For Python, use `target = "python"` in the same manifest and create `src/parcel_route.py`. Canon looks for a local `.venv` if no interpreter is configured.

```python
from typing import Literal

def route_parcel(
    parcel_size: Literal["small", "large"], staffed: bool
) -> Literal["locker", "counter"]:
    return "locker" if parcel_size == "small" and not staffed else "counter"
```

Use the Python binding in the spec header.

```canon
area parcel_route
  binds fn live_route(parcel_size: Size, staffed: Bool) -> Route = "../src/parcel_route.py"::route_parcel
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

For stateful code, continue with [Testing and Adapters](./TESTING_AND_ADAPTERS.md). For scoped changes and agent hooks, see [Task Workflow](./TASK_WORKFLOW.md).
