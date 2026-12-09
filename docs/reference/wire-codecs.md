# Wire Codecs

Configure how Canon values cross binding and adapter boundaries.

## Configuration precedence

Canon applies binding-level `with { ... }` options over area-level `codec with { ... }` options, then falls back to workspace `[codec]` defaults.

The workspace `[codec]` table accepts `field_case`, `option`, and `int`. The remaining keys apply in spec codec blocks.

## Supported keys

| Key | Values | Effect |
| :--- | :--- | :--- |
| `field_case` | `"preserve"` \| `"camel"` | Converts spec `snake_case` record fields and argument names to `camelCase` on the wire. |
| `fields` | `{ spec_field: "wireField" }` | Explicit field renames overriding `field_case`. |
| `option` | `"null"` \| `"undefined"` \| `"omit"` \| `"nullish"` | Wire policy for absent optional values (`"omit"` drops absent record keys). |
| `field_options` | Map of field names to `"null"`, `"undefined"`, `"omit"`, or `"nullish"` | Overrides the absence policy for individual fields. |
| `int` | `"bigint"` \| `"number"` | Encodes/decodes Canon `Int` as `bigint` (default in TS for arbitrary precision) or `number` / Python `int` (enforces `Number.isSafeInteger` in TS). Set `int = "number"` under `[codec]` in `canon.toml` for typical TS codebases. |
| `wire` | `"string"` \| `"bytes"` | Wire representation for byte-oriented custom codecs. |
| `variants` | `{ tag_field?, var: { tag_field?, tag, fields? } }` | Maps Canon `union` constructors to custom discriminated JS/Python objects (with optional union-level `tag_field` default). |
| `enum_variants` | Map of Canon members to wire strings | Renames enum members on the wire. |

## Binding example

```canon
binds fn select_pool = "../src/routing.ts"::selectPool with {
  field_case: "camel",
  option: "omit",
  int: "number",
  variants: {
    tag_field: "kind",
    assigned: { tag: "assigned", fields: ["pool"] },
    rejected: { tag: "rejected", fields: ["code"] },
  },
}
```
