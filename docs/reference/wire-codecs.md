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
| `option` | `"null"` \| `"undefined"` \| `"nullish"` | Wire policy for absent optional values. |
| `field_options` | Map of field names to `"null"`, `"undefined"`, `"omit"`, or `"nullish"` | Overrides the absence policy for individual fields. |
| `int` | `"bigint"` \| `"number"` | Encodes/decodes Canon `Int` as `bigint` (default in TS) or `number` / Python `int`. |
| `wire` | `"string"` \| `"bytes"` | Wire representation for byte-oriented custom codecs. |
| `variants` | `{ var: { tag_field, tag, fields? } }` | Maps Canon `union` constructors to custom discriminated JS/Python objects. |
| `enum_variants` | Map of Canon members to wire strings | Renames enum members on the wire. |

## Binding example

```canon
binds fn select_pool = "../src/routing.ts"::selectPool with {
  field_case: "camel",
  option: "undefined",
  int: "number",
  variants: {
    assigned: { tag_field: "kind", tag: "assigned", fields: ["pool"] },
    rejected: { tag_field: "kind", tag: "rejected", fields: ["code"] },
  },
}
```
