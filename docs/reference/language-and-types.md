# Language and Types

Canon specifications define named types, decision rules, and state transitions inside areas.

## Files and names

Start a primary spec file with `canon 1.0` and one `area` declaration matching the filename stem (`E105` on mismatch). Canon 1.0 is the first and only accepted header version (task contracts use `canon task 1.0` and manifests use `spec_version = "1.0"`).

Files may also include top-level Markdown-style headings (`#`, `##`, `###`) and literate documentation blocks: `prose { ... }` for developer docs and `pub prose { ... }` for user-facing product docs. References `@[Symbol]`, `@[Owner.member]`, `@[area::Symbol]`, `@["example title"]`, and `@embed(...)` are resolved during `canon check` (`E201` unresolved, `E320` ghost leak in `pub prose`, `E343` non-`pub` leak in `pub prose`), are diff-neutral in `canon diff`, and compile directly via `--target markdown`. See [Literate Prose and Markdown](./literate-and-markdown.md) for reference forms, audience separation, and `[codegen.markdown]` routing.

To split one large area across multiple files without breaking its state, invariant, or adapter boundary, declare companion files with `fragment area <name>`. Fragment files may use any filename stem (for example `specs/data/claims.canon` and `specs/data/undo.canon` contributing to `area data`), share the same namespace and merged `state {}` block without `use` boilerplate, emit one unified model and adapter binding, and keep all diagnostics and source spans on the declaring fragment file. Area header clauses (`owns`, `guarded`, `imports`, `reads`, `codec`, `binds`) belong only on the primary `area` declaration (`E101` on fragments).

Use PascalCase for types and snake_case for area, callable, and variable names. Binding export names retain the spelling used by the target language. Some keywords are accepted in contextual positions, including fields after a dot and fields before a colon.

Use double-quoted strings and `--` line comments or `/* ... */` block comments. Integer literals may contain underscores between digits. A leading minus is a unary operator.

## Value types

| Form                                            | Meaning                                                                                                        |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `Unit`, `Bool`, `Int`, `String`                 | Unit, Boolean, arbitrary-precision integer, and string                                                         |
| `Decimal(P, S)`                                 | Exact fixed-point decimal with precision `P` (`1..38`) and scale `S` (`0..P`)                                  |
| `Timestamp`, `Duration`                         | Nominal logical time types, constructed with `timestamp_of` and `duration_of`                                  |
| `Interval<T>`                                   | Ordered closed-open/bounded interval over an `Ord` scalar type `T` (`Int`, `Timestamp`, `Duration`, `Decimal`) |
| `enum`, `enum Name: Int`, `subset`, `partition` | Finite named variants (string or explicit integer-backed), selected members, and partitions                    |
| `lattice`                                       | Ordered variants with a unique meet and join for every pair                                                    |
| `record`, `(A, B)`, `type T = a(A) \| b`        | Named fields, positional tuples, and tagged or named-field union variants                                      |
| `T?` / `Option<T>`, `Result<T, E>`              | Optional and fallible values                                                                                   |
| `Set<T>`, `List<T>`, `Map<K, V>`                | Sets, ordered lists, and key-value maps                                                                        |
| `opaque type Name`                              | Nominal values with identity and no exposed fields                                                             |

Tuples use `.0`, `.1`, and so on for projection and `tuple(...)` in patterns. Canon specializes generic records, aliases, and pure rules for concrete type arguments. Recursive value declarations require `rec ... depth N` and a base case inhabited at depth one.

### Named-field union variants and pattern punning

Unions may declare variants with named fields and optional default values alongside positional and unit variants:

```canon
pub type Notice =
  | posted { channel: String, priority: Int = 1 }
  | withdrawn(String)
  | heartbeat
```

Match arms can pun named fields with `{ channel, .. }` instead of repeating `channel: channel`. Functional `with` updates cannot be applied directly to a multi-variant union (`E311`); match the variant first.

### Structural record and variant mixins

Share field bundles across records and named-field union variants with `...MixIn` (supporting generic type arguments and transitive mixin chains):

```canon
record Identified { id: String } where len(self.id) > 0
record Timestamped<T> { created_at: T }

pub record Ticket {
  ...Identified
  ...Timestamped<Timestamp>
  title: String
} where len(self.title) > 0
```

Record mixins conjoin their `where` clauses onto the consuming record. Variant mixins require the target record to have no `where` clause (`E331`), mixin targets must be records (`E331`), mixin graphs must be acyclic (`E332`), and mixed-in fields cannot collide with prior mixins or local fields (`E333`).

### Open catchall records (`..rest`)

Combine fixed fields with typed extra properties using `..rest: Map<K, V>(len: ...)`:

```canon
pub record Envelope {
  id: String
  ..headers: Map<String, String>(len: 1..16)
}
```

On the wire, `..headers` flattens into the parent JSON object rather than nesting under a `"headers"` key. JSON Schema lowering emits `additionalProperties`, `propertyNames`, and `minProperties`/`maxProperties` adjusted by fixed field counts.

### Typed numeric enums

Declare integer-backed enums with `enum Name: Int = | member = <int>` (supporting subsets, numeric `Ord` comparisons using assigned integer values rather than declaration order, and `value_of(x)`):

```canon
pub enum KeyBits: Int = b_64 = 64 | b_256 = 256 | b_128 = 128
  subset StrongBits = b_256 | b_128
```

String enums cannot assign integer values (`E334`), numeric enums require an explicit integer for every member (`E335`), values must be unique (`E336`), and string codec options (`enum_variants`, `strip_prefix`) are rejected on numeric enums (`E337`).

## Refinements and narrowing

Use `where` with `self` to constrain an alias or record, for example `type Cents = Int where self >= 0`. Use generator and validation bounds such as:

- `String(len: 1..16, alphabet: digits)` or open-ended `String(len: 1..)`
- `String(pattern: "^[a-z0-9-]+$")`
- `String(format: iana_timezone | iso_date | uuid | email | slug | https_url)`
- `String(sample: ["UTC", "Europe/Madrid"])`
- `List<Int>(len: 1..)` and `Map<String, Int>(len: 1..)`

Built-in `format` constraints fuzz from curated valid domain samples and validate real inputs strictly across Core, TypeScript (`ts`), and Python (`python`), including values outside the sample pool. A `sample` pool constrains fuzzing and world solving without rejecting other valid strings at runtime. Simple integer intervals, length bounds, and regex patterns can drive generation directly; a filter-based generator can produce `W309` if it may struggle to find enough valid values.

A subset can be used where its enum is expected, and a refined alias can be used where its base is expected. Membership guards narrow variables and stable field paths in their true branches. After an action or query's `requires` clause, the narrowed type is available in the rest of the body. A pattern such as `let route in LocalRoutes` both tests membership and binds the narrowed value.

## Depth-bounded recursive rules (`rec rule ... depth N`)

Pure rules may recurse over recursive ADTs or bounded integers when declared with `rec rule ... depth N` (with literal `N` or a `const` `Int`, `1 <= N <= 64`, `E227`):

```canon
rec type Tree depth 8 = | leaf(Int) | node(Tree, Tree)

pub rec rule tree_size(t: Tree) -> Int depth 8
  because "Count nodes in a bounded tree."
  = match t {
    | leaf(_) => 1
    | node(let l, let r) => 1 + tree_size(l) + tree_size(r)
  }
```

- Every rule in a mutually recursive cycle (`A <-> B`) must declare `rec rule ... depth N`; any cycle containing a non-`rec` rule or a `grid` is rejected with `E210`.
- Every `rec rule` (and its full SCC) must be pure (`E212` if it reads `state` or `instances` or calls a `StateReader` rule).
- At runtime, each top-level entry initializes a recursion budget `_rem = N` and decrements it on recursive edges inside the SCC; exceeding the bound aborts cleanly (`E506` in Core, `RangeError` in TypeScript/JavaScript, `RecursionError` in Python, `panic!` in Rust) while keeping exported signatures unchanged.
- In SMT verification, `rec rule` calls unroll up to `N` levels and never emit an unbounded `proved` (`smt_unsat`) verdict when a recursive branch is truncated at depth `N`.

## Ghost specs and StorePort annotations

Mark verification-only entity fields, `state` fields, pure rules, or action/query blocks with `ghost` so they participate in specs and invariants without leaking into production wire or `app` codegen. Ghost rules cannot be `pub` (`E310`), and observable logic cannot read or branch on ghost values (`E320`).

Entity declarations support `StorePort` indexing and structural annotations (`key`, `index`, `unique`, and `acyclic` on single-valued entity reference fields) so generated `ts` and `python` `store` backends verify indexed queries (`E426`, `W431`) and enforce uniqueness/acyclicity atomically.

## Area boundaries

`use area_name::Symbol` imports value types and pure callables (or entities, queries, and checks when permitted by `reads`). `reads area_name` permits read-only access to that area's state and entities. The graph of `reads` relationships must be acyclic (`E229`). Only the owning area (its primary file and any `fragment area` files) can mutate its entities or singleton state — cross-area `action` and `effect` imports are always rejected (`E220`).

An atom may refer to pure values and atoms. An area's `assume` declarations constrain its own atoms. A signature-only `binds fn` declares a host function for verification contexts such as examples and pure laws. A rule that reads state cannot be bound as a pure function (`E507`).

See [Language Grammar](./grammar.md), [Built-in Functions](./built-in-functions.md), and [Wire Codecs](./wire-codecs.md).
