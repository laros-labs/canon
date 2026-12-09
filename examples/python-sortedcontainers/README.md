# Sorted Containers under Canon

This example checks eight operations on the unmodified `sortedcontainers.SortedList` 2.4.0. The Canon model uses a regular list, counts elements to compute ranks, and uses slices for insertions and deletions. The Python adapter calls the package directly. Canon compares the return value and the entire list after every step. The small generated value range makes duplicates frequent.

The spec covers insertion, removing one occurrence, the difference between `discard` and `remove` on absent values, negative and out-of-range indices, left and right ranks, multiplicity, and inclusive range bounds. The two examples also seed the Python runner, so it checks their boundary cases before generating additional calls. [SortedList API](https://grantjenks.com/docs/sortedcontainers/sortedlist.html)

## Run from this directory

Use Python 3.12+ and Bun with Canon's repository dependencies installed. These commands exercise the checkout's compiler and runner.

```sh
python3 -m venv .canon-gen/venv
.canon-gen/venv/bin/python -m pip install sortedcontainers==2.4.0 hypothesis
export CANON_PYTHON="$PWD/.canon-gen/venv/bin/python"
export PYTHONDONTWRITEBYTECODE=1

bun ../../src/cli/bin.ts fmt --check
bun ../../src/cli/bin.ts check
bun ../../src/cli/bin.ts test
bun ../../src/cli/bin.ts test --concurrency --runs 200 --seed 42
```

The adapter locks each call for concurrency testing. The run exercises that locked adapter through pairs of overlapping calls. Its scope is the bounded integer model in this example.

## Make the range adapter fail

```sh
CANON_SORTEDLIST_MUTATE_RANGE=1 bun ../../src/cli/bin.ts test --json
```

The flag changes the adapter's `irange` call to exclude the upper endpoint. The package stays untouched. Canon exits 1 with `E506` and shrinks the failing sequence to `add_value(2)` followed by `between(2, 2)`. On that sequence the oracle expects `[2]` and the faulty call returns `[]`.

## Run the mutation campaign

```sh
"$CANON_PYTHON" mutation_tests.py
```

The campaign applies one fault at a time in temporary Python adapters. It runs each mutant with the example traces and again with generated traces alone. A separate lost-update mutant runs in both sequential and concurrency modes. The script prints which faults Canon catches and exits 1 if any survive.
