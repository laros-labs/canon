# Wire Codecs

Configure how Canon values cross binding, adapter, Zod, Pydantic, and JSON Schema boundaries.

## Configuration precedence

Canon applies binding-level `with { ... }` options over per-type `codec with { ... }` options, over area-level `codec with { ... }` options, then falls back to workspace `[codec]` defaults. The unified targets — `ts` (`--features app,validator,store,port,oracle,adapter`), `js` (ESM + JSDoc, same 6 features), `python` (`--features app,validator,store,port,oracle,adapter`), `rust` (`--features app,validator,store,port,oracle,adapter`), and direct `json-schema` (`--target json-schema`) — all share the same resolved codec rules.

The workspace `[codec]` table accepts `field_case`, `option`, `int`, `decimal`, `temporal`, and `bytes_encoding`. The remaining keys apply in spec `codec with { ... }` or `binds ... with { ... }` blocks.

## Supported keys

| Key                     | Values                                                                  | Effect                                                                                                                                                                                  |
| :---------------------- | :---------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `field_case`            | `"preserve"` \| `"camel"`                                               | Converts spec `snake_case` record fields and argument names to `camelCase` on the wire.                                                                                                 |
| `fields`                | `{ spec_field: "wireField" }`                                           | Explicit field renames overriding `field_case`.                                                                                                                                         |
| `option`                | `"null"` \| `"undefined"` \| `"omit"` \| `"nullish"`                    | Wire policy for absent optional values (`"omit"` drops absent record keys).                                                                                                             |
| `field_options`         | Map of field names to `"null"`, `"undefined"`, `"omit"`, or `"nullish"` | Overrides the absence policy for individual fields.                                                                                                                                     |
| `int`                   | `"number"` \| `"bigint"`                                                | Encodes/decodes Canon `Int` as `number` / Python `int` (default; enforces `Number.isSafeInteger` in TS and rejects non-integer floats with `E506`) or `bigint` for arbitrary precision. |
| `decimal`               | `"string"` \| `"number"`                                                | Wire representation for `Decimal(P, S)`. Defaults to `"string"` so precision is preserved exactly.                                                                                      |
| `temporal`              | `"iso_string"` \| `"epoch_ms"` \| `"temporal_api"`                      | Wire representation for `Timestamp` and `Duration`. `"iso_string"` enforces strict RFC 3339 offsets (`Z` or `±HH:MM`) across targets.                                                   |
| `bytes_encoding`        | `"base64"` \| `"base64url"` \| `"hex"` \| `"raw"`                       | Canonical wire encoding for Canon `Bytes` across `app`, `zod`, `pydantic`, `serde`, and JSON Schema (`"base64"`/`"base64url"`/`"hex"` string encodings or `"raw"` byte buffers). |
| `union_style`           | `"tagged"` \| `"external"` \| `"untagged_exclusive"` \| `"untagged"`    | Discriminated object (`tagged`), wrapper key (`external`), disjoint unlabelled (`untagged_exclusive`, `E312`/`E313`), or non-exclusive `anyOf` (`untagged`).                            |
| `tag_field`             | String (default `"kind"` / `"tag"`)                                     | Discriminator property name for tagged unions.                                                                                                                                          |
| `content_field`         | String (default `"args"`)                                               | Payload property name for positional tagged union variants.                                                                                                                             |
| `strip_prefix`          | String                                                                  | Strips a common prefix from union variant tags on the wire.                                                                                                                             |
| `extra_keys`            | `"reject"` \| `"strip"` \| `"passthrough"`                              | Policy for unknown object keys on record decoding (ignored on `..rest` catchall records).                                                                                               |
| `wire_require_defaults` | Boolean                                                                 | When `true`, requires defaulted record/variant fields to be present on the wire.                                                                                                        |
| `variants`              | `{ tag_field?, var: { tag_field?, tag, fields?, ... } }`                | Maps Canon `union` constructors to custom JS/Python shapes with optional per-variant field maps and codec overrides.                                                                    |
| `enum_variants`         | Map of Canon members to wire strings                                    | Renames string enum members on the wire (rejected on numeric `enum Name: Int`, `E337`).                                                                                                 |

## Direct JSON Schema options (`[codegen.json-schema]`)

Configure Draft 2020-12 JSON Schema options under `[codegen.json-schema]` in `canon.toml` (or per-type/area `codec with { ... }`):

| Key                     | Values                            | Effect                                                                                                                                                                 |
| ----------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `json_schema`           | `"best_effort"` \| `"strict"`     | Under `"best_effort"` (default), unlowerable predicates attach `x-canon-residual-refinements` (`W339`). Under `"strict"`, residuals throw `E338`.                      |
| `json_schema_recursion` | `"unroll"` \| `"cyclic_ref"`      | Controls recursive `rec ... depth N` JSON Schema emission: exact depth-unrolled `$defs` (`Name_d0`..`Name_dN`) by default, or recursive `$ref` when `"cyclic_ref"` is set. |

## Catchall records, maps, and numeric enums

- **Open catchall records (`..rest`)**: Fixed fields sit alongside flat extra keys governed by `additionalProperties` and `propertyNames`. `size(self.<restField>)` lowers to parent `minProperties`/`maxProperties` adjusted by required and fixed field counts.
- **Standalone `Map<K, V>`**: Across `app`, `zod`, `pydantic`, and `json-schema`, standalone `Map<K, V>` encodes on the wire as an array of `[K, V]` 2-tuples (enforcing unique semantic map keys on decode and `minItems`/`maxItems` for `len`/`size` bounds).
- **Numeric enums (`enum Name: Int`)**: Emit exact integer literals on the wire (`type: "integer", enum: [...]` in JSON Schema; `IntEnum` in Python rejecting `bool`; literal number unions in TS with `Number.isSafeInteger` checks).

## Zod closure boundary (`*WireSchema` vs `*Codec`) and JS parity

When `features = ["app", "validator"]` is enabled, each generated `*.zod.canon.ts` (or `*.zod.canon.js` under `--target js`) separates:

- **`*WireSchema`**: Validates raw JSON wire payloads (`*Wire`). Decoded outputs feed pure `app` rules and `decode*`/`assert*` directly without re-coercing domain types.
- **`*Codec`**: Transforms validated wire values into domain values (`*Domain`, for example `Set`, `Map`, `bigint`) for `store` and domain callers.
- **Wire-only mode & codec splitting**: Set `[codegen.ts]` / `[codegen.js]` `wire_only = true` to omit `*Codec` exports, or configure `zod_codecs = "inline" | "split" | "none"` (`zod_codec_file_suffix`, default `".zod-codec.canon.ts"` or `".zod-codec.canon.js"` when `"split"`). Generated Zod exports emit `/* @__PURE__ */` IIFE wrappers for tree-shaking and deduplicated `_depth_*` recursion helpers.
- **JavaScript (`--target js`) wire codec parity**: `--target js` (aliases `javascript`, `jsdoc`) emits zero-build ESM + JSDoc modules sharing identical `*WireSchema`, `*Codec`, `bytes_encoding`, `enum_variants`, and refinement semantics with `--target ts`, verified clean under `tsc --allowJs --checkJs --strict --noEmit`.
- **Cross-area modular imports**: Configure `[codegen.ts.areas]` / `[codegen.ts.imports]` (`.zod.canon.ts`) and `[codegen.python]` `wire_only = true`, `[codegen.python.areas]` / `[codegen.python.imports]` (`_pydantic_canon.py`) to share cross-area types by module import rather than re-inlining them. Python modular emission preserves nominal class identity across package and script imports, prunes unreferenced private helper types, and caches `TypeAdapter` instances lazily.

## Direct JSON Schema Draft 2020-12 (`--target json-schema`)

Run `canon codegen --target json-schema` (alias `jsonschema`) to emit standalone `<area>.schema.json` Draft 2020-12 documents without Zod or TypeScript dependencies. The emitter lowers:

- Sequential `grid` and `match by priority` branches (negating prior arm guards before fallback arms).
- Quantified collection combinators (`list_all`, `list_any`, `list_count`, `not list_any`).
- Propositional boolean algebra (`and`, `or`, `not`, `implies`), `size(...)`/`len(...)` bounds, and `Option<T>` `== none`/`!= none`/`== some(<lit>)`/`!= some(<lit>)` respecting effective `option` mode (`dependentRequired` under `"omit"`/`"undefined"`, `not: { type: "null" }` under `"null"`/`"nullish"`).
- Depth-unrolled `rec ... depth N` types (`maxItems: 0` / `{ type: "null" }` at leaf depth `0`) or cyclic `$ref` when `[codegen.json-schema]` sets `json_schema_recursion = "cyclic_ref"`.

## Public decoder errors (`DecodeError` and `DecodeResult<T>`)

Generated TypeScript and JavaScript modules export `DecodeError` (`{ readonly path: string; readonly message: string }`) and `DecodeResult<T>` (`{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly errors: readonly DecodeError[] }`) from `_runtime.canon.{ts,js}` and re-export them from `<area>.types.canon.{ts,js}` whenever a module exposes decoders.

- **Deterministic error paths**: Root errors use `""`, record fields use `"field"` (nested `"parent.child"`), and list/set items use `"items[0]"` or `"items[0].endpoint"` consistently across TypeScript, JavaScript, Python, and Rust.
- **No secret-value echoing**: Format checks such as `String(format: https_url)` emit only the field path and rule description (for example `"invalid https_url"` / `"Invalid HTTPS URL"`), never the rejected raw value.

## Binding example

```canon
binds fn select_pool = "../src/routing.ts"::selectPool with {
  field_case: "camel",
  option: "omit",
  int: "number",
  temporal: "iso_string",
  union_style: "tagged",
  variants: {
    tag_field: "kind",
    assigned: { tag: "assigned", fields: ["pool"] },
    rejected: { tag: "rejected", fields: ["code"] },
  },
}
```
