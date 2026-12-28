# Canon Reference

Find the language, command, and verification references for Canon.

## Language

- [Language and types](./reference/language-and-types.md)
- [Decision grids and rules](./reference/decision-grids.md)
- [Built-in functions](./reference/built-in-functions.md)
- [Language grammar](./reference/grammar.md)

## Verification

- [State and laws](./reference/state-and-laws.md)
- [Policy-gated views](./reference/views.md)
- [Diagnostic codes](./reference/diagnostics.md)
- [Semantic spec hygiene](./reference/spec-hygiene.md)
- [Semantic code hygiene](./reference/code-hygiene.md)

## Tooling

- [Wire codecs](./reference/wire-codecs.md)
- [CLI and manifest](./reference/cli-and-manifest.md)
- [Task contracts](./reference/task-contracts.md)
- [Host glue and ports (1.0 draft)](./reference/host-glue.md)

## Canon 0.10 Highlights

- **`canon 1.0` header:** strictly requires `canon 1.0` (task contracts require `canon task 1.0`, manifests require `spec_version = "1.0"`).
- **`[pub] const`:** compile-time constants usable across areas, type/length/recursion bounds, and emitted as `as const` (TS), `Final[...]` (Python), and `pub const` / `std::sync::LazyLock` (Rust) (`E231`).
- **`Bytes` scalar:** immutable binary type with unsigned lexicographic ordering, `bytes_*` builtins, and `codec.bytes_encoding` (`"base64"`, `"base64url"`, `"hex"`, or `"raw"`).
- **Canonical `mixin`:** reusable `static`/`var`/`ghost` entity field groups mixed via `entity E { ...Mixin }` (`E420`, `E331`–`E333`).
- **Policy-gated `[pub] view`:** static taint checking (`E341`–`E343`), explicit `declassify(...)` with `because`, wire-safe encoders, and two-safety non-interference across all targets.
- **Rust Edition 2024 `canon test` parity:** deterministic `CanonRng`/`ValueTree` shrinking, `version: 1` witness stamps and replay, live `SpecAdapter` checks (`E506` before `E509`), and `std::thread::scope` concurrency testing.
