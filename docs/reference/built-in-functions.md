# Built-in Functions

Look up built-in operations for values, collections, decimals, intervals, and state.

## Order and lattices

| Form                                        | Signature                                                                        | Meaning                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `bottom(L)` / `top(L)`                      | `(type L: lattice) -> L`                                                         | Least / greatest element of `lattice L`                                        |
| `join(a, b)` / `meet(a, b)`                 | `(L, L) -> L` (`L: lattice`)                                                     | Least upper bound / greatest lower bound in `lattice L`                        |
| `join_of(c, d)` / `meet_of(c, d)`           | `(Set<L> \| List<L>, L) -> L`                                                    | Order-independent lattice fold with `d` as the empty case                      |
| `join_over(x in iter: expr)`                | `(Set<T> \| List<T>, expr: L) -> L`                                              | Maps `expr` over finite `iter` and joins in lattice `L` (`bottom(L)` if empty) |
| `value_of(e)`                               | `(E: numeric enum) -> Int`                                                       | Returns the declared integer backing value of a typed `enum Name: Int` member  |
| `min(a, b)` / `max(a, b)`                   | `(T, T) -> T` (`T`: `Int \| Decimal \| Timestamp \| Duration \| linear lattice`) | Lesser / greater of two totally ordered values (`E226` on partial lattice)     |
| `min_of(c, default)` / `max_of(c, default)` | `(Set<T> \| List<T>, T) -> T`                                                    | Fold `min`/`max` over collection (`default` if empty)                          |

## Collections and pipe operator

| Form                                    | Signature                                                       | Meaning                                                                     |
| --------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `closure(x in roots: step)`             | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>`            | Strict non-reflexive transitive closure (one or more steps) from `roots`    |
| `closure_inclusive(x in roots: step)`   | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>`            | Reflexive-transitive closure (zero or more steps) including `roots`         |
| `terminal(x in start: step_expr)`       | `(start: T, step_expr: T?) -> T?`                               | Follows option-returning steps until termination, returning `none` on cycle |
| `size(s)` / `count(s)` / `is_empty(s)`  | `(Set<T> \| Map<K, V>) -> Int` / `Bool`                         | Cardinality / emptiness test                                                |
| `union_all(sets)`                       | `(Set<Set<T>> \| List<Set<T>>) -> Set<T>`                       | Distributed union over a collection of sets                                 |
| `disjoint(a, b)` / `subset_of(a, b)`    | `(Set<T>, Set<T>) -> Bool`                                      | `is_empty(a inter b)` / `size(a diff b) == 0`                               |
| `to_set(xs)` / `to_list(s)`             | `(List<T>) -> Set<T>` / `(Set<T>) -> List<T>`                   | Set conversion / canonical `<_canon`-sorted list (`E327` if non-`Ord`)      |
| `sum(c)`                                | `(Set<T> \| List<T>) -> T` (`T: Int \| Duration \| Decimal`)    | Sums values. Sets deduplicate equal values before summing.                  |
| `len(x)`                                | `(String \| List<T>) -> Int`                                    | Unicode code-point count of `String` or element count of `List<T>`          |
| `first(xs)` / `last(xs)` / `nth(xs, i)` | `(List<T>[, Int]) -> T?`                                        | Safe `none` on out-of-bounds                                                |
| `slice(xs, a, b)` / `flatten(xss)`      | `(List<T>, Int, Int) -> List<T>` / `(List<List<T>>) -> List<T>` | Clamped code/element slice / 1-level list flatten                           |
| `concat(a, b)`                          | `(List<T>, List<T>) -> List<T>`                                 | List concatenation                                                          |

### Total list combinators and lambdas

Use the left-to-right pipe operator `|>` with built-in total list combinators and inline lambdas `fn(x) => expr` (lambdas are only accepted inside combinator lambda slots, `E322`):

| Combinator                                    | Signature                                                | Meaning                                                                               |
| --------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `list_map(xs, fn(x) => e)`                    | `(List<T>, T -> U) -> List<U>`                           | Transforms each element in order                                                      |
| `list_filter(xs, fn(x) => p)`                 | `(List<T>, T -> Bool) -> List<T>`                        | Keeps elements satisfying `p`                                                         |
| `list_flat_map(xs, fn(x) => e)`               | `(List<T>, T -> List<U>) -> List<U>`                     | Maps and flattens one level                                                           |
| `list_any(xs, fn(x) => p)`                    | `(List<T>, T -> Bool) -> Bool`                           | True if any element satisfies `p`                                                     |
| `list_all(xs, fn(x) => p)`                    | `(List<T>, T -> Bool) -> Bool`                           | True if every element satisfies `p`                                                   |
| `list_count(xs, fn(x) => p)`                  | `(List<T>, T -> Bool) -> Int`                            | Counts elements satisfying `p`                                                        |
| `list_find(xs, fn(x) => p)`                   | `(List<T>, T -> Bool) -> T?`                             | Returns the first matching element, or `none`                                         |
| `list_dedup_by(xs, fn(x) => k)`               | `(List<T>, T -> K: Eq) -> List<T>`                       | Keeps first occurrence per key (`E324` if non-`Eq`)                                   |
| `list_take(xs, n)`                            | `(List<T>, Int) -> List<T>`                              | Clamped prefix of at most `max(0, n)` elements                                        |
| `list_partition(xs, fn(x) => p)`              | `(List<T>, T -> Bool) -> (List<T>, List<T>)`             | Splits into `(matching, non_matching)` preserving order                               |
| `list_sort_by(xs, fn(x) => k)`                | `(List<T>, T -> K: Ord \| asc(k) \| desc(k)) -> List<T>` | Stable sort; `asc`/`desc` are valid only inside `list_sort_by` (`E325`/`E326`)        |
| `list_fold(xs, init, fn(acc, x) => e)`        | `(List<T>, A, (A, T) -> A) -> A`                         | Left fold; accumulator type must stay closed under `e` (`E329` on widening `Decimal`) |
| `list_group_by(xs, fn(x) => k)`               | `(List<T>, T -> K: Eq & Keyable) -> Map<K, List<T>>`     | Groups elements by key preserving element order (`E324`)                              |
| `list_min_by(xs, fn(x) => k)` / `list_max_by` | `(List<T>, T -> K: Ord) -> T?`                           | First element with least/greatest key, or `none` if empty (`E325`)                    |
| `list_sum(xs)`                                | `(List<T>) -> T` (`T: Int \| Duration \| Decimal`)       | Sums list elements (alias for `sum` on lists)                                         |

Non-lambda arguments passed to combinator lambda slots fail with `E323`.

## Decimals and intervals

| Form                                 | Signature                                             | Meaning                                                                               |
| ------------------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `decimal_from_int(n, scale)`         | `(Int, IntLit) -> Decimal(P, S)`                      | Constructs an exact decimal from an integer with literal scale `0..38` (`E328`)       |
| `round_decimal(d, scale, mode)`      | `(Decimal, IntLit, RoundingMode) -> Decimal`          | Rounds a decimal to literal scale `scale`                                             |
| `fit_decimal(d, p, s)`               | `(Decimal, IntLit, IntLit) -> Decimal(p, s)`          | Bounds a decimal to literal precision `1 <= p <= 38` and scale `0 <= s <= p` (`E328`) |
| `div_decimal(num, den, scale, mode)` | `(Decimal, Decimal, IntLit, RoundingMode) -> Decimal` | Explicit exact division (`/` is rejected on `Decimal`, `E330`)                        |
| `interval_of(start, end)`            | `(T, T) -> Interval<T>` (`T: Ord`)                    | Constructs an interval over compatible `Ord` bounds (`E325` if non-`Ord`)             |
| `interval_is_empty(iv)`              | `(Interval<T>) -> Bool`                               | True when the interval contains no elements                                           |
| `interval_overlaps(a, b)`            | `(Interval<T>, Interval<T>) -> Bool`                  | True when two intervals share at least one point                                      |
| `interval_contains(a, b)`            | `(Interval<T>, Interval<T>) -> Bool`                  | True when interval `a` encloses interval `b`                                          |
| `interval_contains_elem(iv, x)`      | `(Interval<T>, T) -> Bool`                            | True when scalar `x` lies inside `iv`                                                 |
| `interval_adjacent(a, b)`            | `(Interval<T>, Interval<T>) -> Bool`                  | True when `a` and `b` meet without overlapping                                        |
| `interval_intersect(a, b)`           | `(Interval<T>, Interval<T>) -> Interval<T>?`          | Returns the overlapping sub-interval, or `none`                                       |
| `interval_span(iv)`                  | `(Interval<T>) -> Int \| Duration \| Decimal`         | Width between interval endpoints (`Int`, `Timestamp -> Duration`, or `Decimal`)       |

## Strings and time

All `String` indexing and slicing operations use Unicode scalar values (code points), never UTF-16 code units or UTF-8 bytes.

| Form                                                                 | Signature                       | Meaning                                                                                                                                      |
| -------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `contains(s, sub)` / `starts_with` / `ends_with`                     | `(String, String) -> Bool`      | Substring / prefix / suffix predicates                                                                                                       |
| `concat_str(a, b)` / `trim(s)` / `lower_ascii(s)` / `upper_ascii(s)` | `(String[, String]) -> String`  | Pure string transforms                                                                                                                       |
| `int_to_str(n)`                                                      | `(Int) -> String`               | Canonical base-10 decimal string with no leading zeros (`0 -> "0"`, `-42 -> "-42"`)                                                          |
| `slice_str(s, start, end)`                                           | `(String, Int, Int) -> String`  | Clamped Unicode code-point slice `[lo, hi)` where `lo = clamp(start, 0, len(s))` and `hi = clamp(end, lo, len(s))`; never throws or panics   |
| `join_str(parts, sep)`                                               | `(List<String>, String) -> String` | Joins `parts` with separator `sep` (`join_str([], sep) == ""`, `join_str(["a"], sep) == "a"`)                                              |
| `index_of_str(s, sub[, from_cp])`                                    | `(String, String[, Int]) -> Int?` | First code-point index `>= max(0, from_cp)` of `sub` in `s` (`from_cp` defaults to `0`); `none` if `start > len(s)` or absent, `some(start)` when `sub == ""` |
| `timestamp_of(i)` / `duration_of(i)` / `ticks_of(t)`                 | `Int <-> Timestamp \| Duration` | Nominal logical time constructors & accessor                                                                                                 |

## Maps and results

| Form                                   | Signature                                       | Meaning                                           |
| -------------------------------------- | ----------------------------------------------- | ------------------------------------------------- |
| `get(m, k)`                            | `(Map<K, V>, K) -> V?`                          | Returns `some(v)` if `k` present, else `none`     |
| `put(m, k, v)` / `remove(m, k)`        | `(Map<K, V>, K, V) -> Map<K, V>`                | Functional map update / key removal               |
| `keys(m)` / `values(m)` / `entries(m)` | `Map<K, V> -> Set<K> \| Set<V> \| List<(K, V)>` | Key set / value set / `<_canon`-sorted entry list |
| `unwrap_or(opt, fallback)`             | `(T?, T) -> T`                                  | Unwraps `some(v)` or returns `fallback`           |
| `is_ok(r)` / `is_err(r)`               | `(Result<T, E> \| AnyResult) -> Bool`           | Result tag predicates                             |

## State, StorePort, and time operators

| Form                          | Signature                                      | Meaning                                                                                     |
| ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `instances(X)`                | `(type X: atom \| entity) -> Set<X>`           | Fixed atom universe or current live entity set (requires index in `StorePort`, `E426`)      |
| `scan_all(X)`                 | `(type X: entity) -> Set<X>`                   | Explicit unindexed full entity scan in `StorePort` specs (emits advisory `W431`)            |
| `next_seq(state.field)`       | `(state Int field) -> Int`                     | Allocates the next monotonic sequence number in actions/effects (no duplicate `:=`, `E215`) |
| `live(e)`                     | `(E: entity) -> Bool`                          | Equivalent to `e in instances(E)`                                                           |
| `at(s_var, expr)`             | `(state, T) -> T` _(multi-state `[any]` laws)_ | Evaluates `StateReader` operations inside `expr` against state snapshot `s_var`             |
| `next(expr)`                  | `(T) -> T` in step laws and action returns     | Evaluates `StateReader` operations inside `expr` against post-state                         |
| `once(p)` / `historically(p)` | `(Bool) -> Bool` _(reachable laws)_            | Past temporal operators that include the current state                                      |
| `unchanged(target, ...)`      | `(entity \| state.field, ...) -> Bool`         | Asserts live set & all `var` fields of named targets equal before and after the step        |
| `unchanged_all`               | `Bool` _(reachable `step` laws)_               | Expands to `unchanged(...)` across all declared `entity` types and `state` fields           |

## Deterministic evaluation

Set iteration and serialization use canonical order. Numbers compare numerically, decimals compare at matching scale, strings compare by Unicode code point, numeric enums compare by their declared integer backing values, and string enums and lattices use declaration order. Composite values compare by their tag and contents. Entity handles sort by numeric suffix within their kind.

Integer division truncates toward zero. The remainder has the sign of the dividend. For example, `-7 div 3 == -2` and `-7 mod 3 == -1`. Both operators reject a zero divisor.
