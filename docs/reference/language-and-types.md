# Language and Types

Canon specifications define named types, decision rules, and state transitions inside areas.

## Files and names

Start a primary spec file with `canon 0.8` and one `area` declaration matching the filename stem (`E105` on mismatch). The parser also accepts legacy headers from `canon 0.5` through `canon 0.7`.

To split one large area across multiple files without breaking its state, invariant, or adapter boundary, declare companion files with `fragment area <name>`. Fragment files may use any filename stem (for example `specs/data/claims.canon` and `specs/data/undo.canon` contributing to `area data`), share the same namespace and merged `state {}` block without `use` boilerplate, emit one unified model and adapter binding, and keep all diagnostics and source spans on the declaring fragment file. Area header clauses (`owns`, `guarded`, `imports`, `reads`, `codec`, `binds`) belong only on the primary `area` declaration (`E101` on fragments).

Use PascalCase for types and snake_case for area, callable, and variable names. Binding export names retain the spelling used by the target language. Some keywords are accepted in contextual positions, including fields after a dot and fields before a colon.

Use double-quoted strings and `--` line comments or `/* ... */` block comments. Integer literals may contain underscores between digits. A leading minus is a unary operator.

## Value types

| Form                                     | Meaning                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `Unit`, `Bool`, `Int`, `String`          | Unit, Boolean, arbitrary-precision integer, and string                        |
| `Timestamp`, `Duration`                  | Nominal logical time types, constructed with `timestamp_of` and `duration_of` |
| `enum`, `subset`, `partition`            | Finite named variants, selected members, and exhaustive disjoint groups       |
| `lattice`                                | Ordered variants with a unique meet and join for every pair                   |
| `record`, `(A, B)`, `type T = a(A) \| b` | Named fields, positional fields, and tagged variants                          |
| `T?`, `Result<T, E>`                     | Optional and fallible values                                                  |
| `Set<T>`, `List<T>`, `Map<K, V>`         | Sets, ordered lists, and key-value maps                                       |
| `opaque type Name`                       | Nominal values with identity and no exposed fields                            |

Tuples use `.0`, `.1`, and so on for projection and `tuple(...)` in patterns. Canon specializes generic records, aliases, and pure rules for concrete type arguments. Recursive value declarations require `rec ... depth N` and a base case inhabited at depth one.

## Refinements and narrowing

Use `where` with `self` to constrain an alias, for example `type Cents = Int where self >= 0`. Use generator bounds such as `String(len: 1..16, alphabet: digits)`, `String(format: iana_timezone | iso_date | uuid | email | slug)`, `String(sample: ["UTC", "Europe/Madrid"])`, and `List<Int>(len: 0..8)` to bound generated values. Built-in `format` constraints fuzz from curated valid domain samples and validate real inputs strictly across Core, TypeScript (`ts`, `ts-app`), and Python (`python`, `python-app`), including values outside the sample pool (for example any valid IANA time zone). A `sample` pool constrains fuzzing and world solving without rejecting other valid strings at runtime. Simple integer intervals and length bounds can drive generation directly; a filter-based generator can produce `W309` if it may struggle to find enough valid values.

A subset can be used where its enum is expected, and a refined alias can be used where its base is expected. Membership guards narrow variables and stable field paths in their true branches. After an action or query's `requires` clause, the narrowed type is available in the rest of the body. A pattern such as `let route in LocalRoutes` both tests membership and binds the narrowed value.

## Area boundaries

`use area_name::Symbol` imports value types and pure callables (or entities, queries, and checks when permitted by `reads`). `reads area_name` permits read-only access to that area's state and entities. The graph of `reads` relationships must be acyclic. Only the owning area (its primary file and any `fragment area` files) can mutate its entities or singleton state — cross-area `action` and `effect` imports are always rejected (`E220`).

An atom may refer to pure values and atoms. An area's `assume` declarations constrain its own atoms. A signature-only `binds fn` declares a host function for verification contexts such as examples and pure laws. A rule that reads state cannot be bound as a pure function.

See [Language Grammar](./grammar.md) and [Built-in Functions](./built-in-functions.md).
