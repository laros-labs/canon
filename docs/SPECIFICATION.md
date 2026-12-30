# Canon Reference

Find the complete Canon 1.0 language, verification, codegen, and tooling reference pages.

## Language

- [Language and types](./reference/language-and-types.md)
- [Decision grids and rules](./reference/decision-grids.md)
- [Built-in functions](./reference/built-in-functions.md)
- [Literate docs and Markdown](./reference/literate-and-markdown.md)
- [Bounded workflows](./reference/workflows.md)
- [Language grammar](./reference/grammar.md)

## Verification

- [State and laws](./reference/state-and-laws.md)
- [Policy-gated views](./reference/views.md)
- [Solvers and Z3](./reference/solvers-and-z3.md)
- [Diagnostic codes](./reference/diagnostics.md)
- [Semantic spec hygiene](./reference/spec-hygiene.md)
- [Semantic code hygiene](./reference/code-hygiene.md)

## Tooling

- [Wire codecs](./reference/wire-codecs.md)
- [CLI and manifest](./reference/cli-and-manifest.md)
- [Task contracts](./reference/task-contracts.md)
- [Host glue and ports](./reference/host-glue.md)

## Canon 1.0 Capabilities

- **`canon 1.0` specification language:** requires `canon 1.0` headers (task contracts use `canon task 1.0`, manifests use `spec_version = "1.0"`), `[pub] const` (`E231`), `Bytes` (`bytes_encoding` of `"base64"`, `"base64url"`, `"hex"`, or `"raw"`), structural `mixin` / `entity ...Mixin` (`E420`, `E331`–`E333`), policy-gated `[pub] view` with `declassify` (`E341`–`E343`, `E352`), and bounded `workflow` orchestration (`E822`, `E832`, `E320`).
- **Six built-in codegen targets:** TypeScript (`ts`), JavaScript ESM + JSDoc (`js` / `for js`), Python 3.12+ (`python`), Rust Edition 2024 (`rust`), direct Draft 2020-12 JSON Schema (`json-schema`), and deterministic literate Markdown (`markdown` with `#`/`##`/`###` headings and `prose {}`/`pub prose {}`).
- **Pluggable `VerificationBackend` with Z3 SMT and Z3-BMC:** native fast path with optional `--solver z3|auto` escalation for oversized grids, unbounded `[pure]` laws, `view` 2-safety non-interference (`E352`), and bounded multi-step reachability (`W308`/`W409`), always replaying witnesses through Canon's runtime.
- **Multi-target stateful testing:** shrinking `SpecAdapter` oracles across TypeScript, JavaScript, Python 3.12+, and Rust Edition 2024 with deterministic `example` query replay and non-starving query coverage scheduling (`src/core/query-schedule.ts`), twin checks, `--concurrency` linearizability, and `CanonicalTrace` witness replay.
