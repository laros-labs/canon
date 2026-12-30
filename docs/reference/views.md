# Policy-Gated Views

Declare `view` projections to expose safe, wire-encoded subsets of entities and records while proving at compile time and runtime that dropped or unauthorized fields never leak.

Canon 1.0 provides `[pub] view` declarations with static taint checking (`E341`–`E343`), explicit `declassify(...)` rationales, wire-safe outbound encoders, and two-safety non-interference verification (`E352`) across TypeScript, JavaScript, Python 3.12+, Rust (Edition 2024), and Draft 2020-12 JSON Schema.

## Syntax and Field Clauses

Every non-ghost source field must be classified by exactly one clause (`E341` for omissions, `E342` for duplicates or unknown fields):

```canon
canon 1.0

area accounts

entity Account {
  key id: String
  email: String
  secret_token: Bytes(len: 32)?
  internal_flag: Bool
  role: String
}

pub view PublicAccount of Account for (viewer: String) codec with {
  option: "omit",
  bytes_encoding: "hex",
} because "Expose public profile fields while protecting email and secret tokens." {
  keep id as account_id
  redact email when viewer == "admin"
  redact secret_token when viewer == "admin"
  drop internal_flag
  keep role
  compute has_token: Bool because "Discloses presence bit only." = declassify(self.secret_token != none)
}
```

| Clause                                | Purpose                                                                                                   |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `keep f [as wire_f]`                  | Copies `f` verbatim to the output (optionally renaming its wire key with `as`).                           |
| `drop f`                              | Removes `f` from the view output; any read of `f` fails static taint checking (`E343`).                   |
| `redact f when G => a else b`         | Exposes `f` inside `then` only when guard `G` holds; shorthand `redact f when G` desugars to `Option<T>`. |
| `compute c: T [because "..."] = expr` | Derives a new output field from `keep` fields, guard-dominated branches, or explicit `declassify(...)`.   |

## Static Taint Rules and `declassify`

Canon performs an exhaustive AST taint pass over every clause expression (`E343`):

- **Dropped fields:** zero permitted disclosure anywhere in the view, including inside `compute`, `when`, `else`, or `declassify(...)`.
- **Redacted fields:** readable only inside their own `when`-guarded `then` branch, or inside an explicit `declassify(expr)` call inside a `compute` clause that carries a non-empty `because "..."` rationale.
- **Unwrapped `self`:** passing raw `self` out of a view is rejected (`E343`); pass nested entities through a child view projection such as `ChildView(self.child, role)`.
- **Ghost fields:** observable view output fields cannot read `ghost` entity fields (`E320`).

## Wire Encoding and Codecs

View wire keys follow `resolveWireFieldName`: manifest and area `[codec]` options (such as `field_case = "camel"`) apply to view output fields unless overridden by an explicit `keep f as wire_f` alias or `codec with { ... }` on the view.

- **Boxed double options (`Option<Option<T>>`):** always serialized as required `{ "tag": "none" }` or `{ "tag": "some", "value": T | null }`, even under `option: "omit"`, so outer `none` and inner `some(none)` never collapse.
- **`Bytes` fields:** honor `bytes_encoding` (`"base64"`, `"base64url"`, `"hex"`, or `"raw"`) and exact byte-length bounds across all targets. See [Wire Codecs](./wire-codecs.md).
- **Outbound safety:** generated view encoders never read, validate, or refine `drop`ped or unauthorized `redact`ed fields.

## Two-Safety Non-Interference

For any equivalence pair `(w1, w2)` and viewer parameters:

1. `w1` and `w2` share all `keep` fields, all `redact` fields whose `when` guard evaluates to `true`, and all explicit `declassify_i(w1) == declassify_i(w2)` values.
2. `drop`ped fields, `ghost` fields, and unauthorized `redact`ed fields may mutate arbitrarily between `w1` and `w2`.
3. Every target asserts `wire_T(project_T(w1, viewer)) == wire_T(project_T(w2, viewer))` and matches canonical JSON across Core, TypeScript (Zod 4), Python (Pydantic v2), Rust (Serde), and Draft 2020-12 JSON Schema.

See [Solvers and Z3](./solvers-and-z3.md#view-two-safety-verification-e352) for SMT-backed two-safety verification (`E352`), [Diagnostic Codes](./diagnostics.md) for `E341`–`E343`, and [Language and Types](./language-and-types.md) for `const`, `Bytes`, and `mixin` declarations.
