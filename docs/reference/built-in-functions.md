# Built-in Functions

Look up built-in operations for values, collections, and state.

## Order and lattices

| Form                                        | Signature                                                             | Meaning                                                                        |
| ------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `bottom(L)` / `top(L)`                      | `(type L: lattice) -> L`                                              | Least / greatest element of `lattice L`                                        |
| `join(a, b)` / `meet(a, b)`                 | `(L, L) -> L` (`L: lattice`)                                          | Least upper bound / greatest lower bound in `lattice L`                        |
| `join_of(c, d)` / `meet_of(c, d)`           | `(Set<L> \| List<L>, L) -> L`                                         | Order-independent lattice fold with `d` as the empty case                      |
| `join_over(x in iter: expr)`                | `(Set<T> \| List<T>, expr: L) -> L`                                   | Maps `expr` over finite `iter` and joins in lattice `L` (`bottom(L)` if empty) |
| `min(a, b)` / `max(a, b)`                   | `(T, T) -> T` (`T`: `Int \| Timestamp \| Duration \| linear lattice`) | Lesser / greater of two totally ordered values (`E226` on partial lattice)     |
| `min_of(c, default)` / `max_of(c, default)` | `(Set<T> \| List<T>, T) -> T`                                         | Fold `min`/`max` over collection (`default` if empty)                          |

## Collections

| Form                                    | Signature                                                       | Meaning                                                                     |
| --------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `closure(x in roots: step)`             | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>`            | Strict non-reflexive transitive closure (one or more steps) from `roots`    |
| `closure_inclusive(x in roots: step)`   | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>`            | Reflexive-transitive closure (zero or more steps) including `roots`         |
| `terminal(x in start: step_expr)`       | `(start: T, step_expr: T?) -> T?`                               | Follows option-returning steps until termination, returning `none` on cycle |
| `size(s)` / `count(s)` / `is_empty(s)`  | `(Set<T> \| Map<K, V>) -> Int` / `Bool`                         | Cardinality / emptiness test                                                |
| `union_all(sets)`                       | `(Set<Set<T>> \| List<Set<T>>) -> Set<T>`                       | Distributed union over a collection of sets                                 |
| `disjoint(a, b)` / `subset_of(a, b)`    | `(Set<T>, Set<T>) -> Bool`                                      | `is_empty(a inter b)` / `size(a diff b) == 0`                               |
| `to_set(xs)` / `to_list(s)`             | `(List<T>) -> Set<T>` / `(Set<T>) -> List<T>`                   | Set conversion / canonical `<_canon`-sorted list                            |
| `sum(c)`                                | `(Set<T> \| List<T>) -> T` (`T: Int \| Duration`)               | Sums values. Sets deduplicate equal values before summing.                  |
| `len(x)`                                | `(String \| List<T>) -> Int`                                    | Unicode code-point count of `String` or element count of `List<T>`          |
| `first(xs)` / `last(xs)` / `nth(xs, i)` | `(List<T>[, Int]) -> T?`                                        | Safe `none` on out-of-bounds                                                |
| `slice(xs, a, b)` / `flatten(xss)`      | `(List<T>, Int, Int) -> List<T>` / `(List<List<T>>) -> List<T>` | Clamped code/element slice / 1-level list flatten                           |
| `concat(a, b)`                          | `(List<T>, List<T>) -> List<T>`                                 | List concatenation                                                          |

## Strings and time

| Form                                                                 | Signature                       | Meaning                                      |
| -------------------------------------------------------------------- | ------------------------------- | -------------------------------------------- |
| `contains(s, sub)` / `starts_with` / `ends_with`                     | `(String, String) -> Bool`      | Substring / prefix / suffix predicates       |
| `concat_str(a, b)` / `trim(s)` / `lower_ascii(s)` / `upper_ascii(s)` | `(String[, String]) -> String`  | Pure string transforms                       |
| `timestamp_of(i)` / `duration_of(i)` / `ticks_of(t)`                 | `Int <-> Timestamp \| Duration` | Nominal logical time constructors & accessor |

## Maps and results

| Form                                   | Signature                                       | Meaning                                           |
| -------------------------------------- | ----------------------------------------------- | ------------------------------------------------- |
| `get(m, k)`                            | `(Map<K, V>, K) -> V?`                          | Returns `some(v)` if `k` present, else `none`     |
| `put(m, k, v)` / `remove(m, k)`        | `(Map<K, V>, K, V) -> Map<K, V>`                | Functional map update / key removal               |
| `keys(m)` / `values(m)` / `entries(m)` | `Map<K, V> -> Set<K> \| Set<V> \| List<(K, V)>` | Key set / value set / `<_canon`-sorted entry list |
| `unwrap_or(opt, fallback)`             | `(T?, T) -> T`                                  | Unwraps `some(v)` or returns `fallback`           |
| `is_ok(r)` / `is_err(r)`               | `(Result<T, E> \| AnyResult) -> Bool`           | Result tag predicates                             |

## State and time operators

| Form                          | Signature                                      | Meaning                                                                              |
| ----------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `instances(X)`                | `(type X: atom \| entity) -> Set<X>`           | Fixed atom universe or current live entity set                                       |
| `live(e)`                     | `(E: entity) -> Bool`                          | Equivalent to `e in instances(E)`                                                    |
| `at(s_var, expr)`             | `(state, T) -> T` _(multi-state `[any]` laws)_ | Evaluates `StateReader` operations inside `expr` against state snapshot `s_var`      |
| `next(expr)`                  | `(T) -> T` in step laws and action returns     | Evaluates `StateReader` operations inside `expr` against post-state                  |
| `once(p)` / `historically(p)` | `(Bool) -> Bool` _(reachable laws)_            | Past temporal operators that include the current state                               |
| `unchanged(target, ...)`      | `(entity \| state.field, ...) -> Bool`         | Asserts live set & all `var` fields of named targets equal before and after the step |
| `unchanged_all`               | `Bool` _(reachable `step` laws)_               | Expands to `unchanged(...)` across all declared `entity` types and `state` fields    |

## Deterministic evaluation

Set iteration and serialization use canonical order. Numbers compare numerically, strings compare by Unicode code point, and enums and lattices use declaration order. Composite values compare by their tag and contents. Entity handles sort by numeric suffix within their kind.

Integer division truncates toward zero. The remainder has the sign of the dividend. For example, `-7 div 3 == -2` and `-7 mod 3 == -1`. Both operators reject a zero divisor.
