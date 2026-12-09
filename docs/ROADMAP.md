# Canon Roadmap & Scope

**Canon**, by [Laros Systems](https://laros.systems) — shipped releases, upcoming `v0.9`–`v1.0` milestones, and explicit non-goals.

See also: [`SPECIFICATION.md`](./SPECIFICATION.md) · [`ARCHITECTURE.md`](./ARCHITECTURE.md)

---

## 1. Shipped Releases (`v0.1` – `v0.8.4`)

| Version | Highlights |
| :--- | :--- |
| **`v0.1`** | Lexer, `E108` identifier case checker, recursive-descent parser, AST, `canon fmt`. |
| **`v0.2`–`v0.3`** | 4-namespace resolver, `lub` + flow narrowing, `partition` checks (`E206`/`E207`), finite decision engine (`E301`–`E305`). |
| **`v0.4`–`v0.5`** | TS oracle emitter, past-temporal (`once`/`historically`) registers, `@label` diagnoser, `example` verifier, `CanonEmitter` / `canon codegen`, `canon.toml`, `CanonTargetPlugin`, `canon diff`, `canon hook pre-tool`. |
| **`v0.6`** | `assume` solver, `[pure]`/`[any]` laws, symbolic Maranget engine (`|U| <= 12`, $>10^6$-cell grids), `closure`/`closure_inclusive`, cross-area `reads`, `query`/`check`/`effect`/`create_each`/`choose`, tuples, partial-order `lattice`, `opaque`, `Timestamp`/`Duration`, generics `<T>`, bounded `rec depth N`, `CodecOptions`. |
| **`v0.7`** | `canon test`, `SpecAdapter` (`InitHandles`/`StepHandles`), twin adapters, `--concurrency` linearizability, OS lockdir semaphore, `--replay-witnesses`, AST skeleton clone profiler (`W515`), `W230` action-return check, Node 22+ TS loader. |
| **`v0.8`–`v0.8.1`** | `.canon/task.canon` task contracts (`bugfix`/`feature`/`refactor`), live AST symbol hook firewall, red-to-green `repro` (`on spec` / cached worktree `on adapter`), type-directed Hoogle Reuse Brief, dual IR/TS anti-reimplementation (`E709`/`W515`), static Alloy-subset linter (`W413`/`E404`), `canon task init`. |
| **`v0.8.3`–`v0.8.4`** | First-class Python 3.12+ target (`@laros/canon/targets/python`: dataclass/Hypothesis oracle emitter, stdlib `ast` analyzer, Pydantic + `SpecAdapter` runner with greedy trace shrinking), core target decoupling, `[targets.<id>]` manifest tables, unified `canon 0.8` header, and restructured `docs/`. |

---

## 2. Upcoming Pre-`1.0` Milestones (`v0.9` – `v0.11`)

### `v0.9` — Alloy 6.2.0 Unbounded-Trace Backend & Witness Export

- **Alloy `.als` Backend**: Compiles `atom`, dynamic `entity` (`World` + per-field frames), cross-area `reads` snapshots, `closure`, bag `sum`, `create_each`, `choose`, and `Trace` stutter models directly to Alloy 6.2.0 (`java -jar "$ALLOY_JAR" exec -f -o "$OUT_DIR" -t none -s "$SOLVER" --nooverflow -q`), caching `.als` hashes to avoid repeated JVM startup.
- **Abstraction & Per-Law Slicing (`W413`)**: Abstracts `opaque` and equality-only `String` values to finite Alloy atoms; slices non-`[inductive]` laws using `List`/`String` transforms out to `fast-check`/`hypothesis` (`W413`), reserving `E404` strictly for `[inductive]` laws and core state.
- **Probes & Witness Export**: Automatic integer saturation probes (`W409`), vacuity detection (`W406`), and `--export-witnesses <dir>` exporting `CanonicalTrace` JSON files for JVM-free CI replay (`canon test --replay-witnesses <dir>`).

### `v0.10` — Known-Failures Ratchet (`<area>.known.json`)

- **Commands (`canon known add`, `canon bless`)**: Records verified synthetic counterexamples as `open` pins (`E601 MissingFindingLink`, `E602 NonSyntheticTestData`) and promotes resolved bugs to `fixed` (`E603`/`E604` regression protection).
- **Search Saturation & Starvation Reporting (`W605`)**: Drops `open`-bug-saturated actions from randomized runs after threshold hits and reports downstream starved actions explicitly.

### `v0.11` — Native Z3 Solver, Text Sweeps, `canon doc`, Schema Fuzzing & Secrets

- **Z3 `QF_DT + QF_LIA + QF_UF` Decision Solver**: Verifies infinite-domain `when` rules over `Int`, `Timestamp`, `Duration`, `opaque`, `Set<U>`, and algebraic records/unions by spawning native `z3 -in -smt2` (`E302`/`E303`/`E304`/`W308`).
- **`sweep` Perturbation Engine (`std::text_axes`)**: Tests normalization/parsing invariants across casing, separators, Unicode forms, and `[project].locales`.
- **Deterministic `canon doc` Weaver**: Zero-LLM Markdown/HTML documentation rendered straight from `.canon` ASTs, grids, `because` decision badges, and `.known.json` status badges.
- **Negative Schema Fuzzer & `@laros/canon/secrets`**: Automated malformed-input generation for Zod/Pydantic schemas and linear-time prefix-anchored secret scanning (`[hygiene] scan_secrets = true`).

---

## 3. `v1.0` & Post-`1.0` Horizons

- **`canon 1.0` Syntax Freeze**: Lock stable `.canon` grammar, diagnostic codes, and programmatic emitter/target APIs.
- **Additional Built-In Targets & Emitters**: Rust (`proptest` / `serde`), Go, SQL RLS policies, and OpenAPI/wire schema emitters built cleanly on `@laros/canon`'s target-plugin seam.
- **`canon lsp`**: Language Server Protocol server offering go-to-definition, hover types, live Maranget grid-gap squiggles, and cross-area rename.
- **Alloy Liveness (`[liveness]`)**: Future-temporal LTL properties (`eventually`, `always`, fairness preconditions) verified solely in Alloy 6.2.

---

## 4. Explicit Non-Goals (Scope Boundary)

Canon is deliberately scoped to discrete business rules, permissions, state transitions, and architecture contracts. Keep the following behind `binds fn` / `SpecAdapter`:

- **Heavy Floating-Point, Decimal, or ML Math**: Arbitrary-precision decimal algebra, float embeddings, cosine similarity, and scoring algorithms stay in host code (`canon` models integer minor units or abstract bounds).
- **Byte-Level Cryptography & Side-Channels**: AES-GCM, scrypt, TOTP, WebAuthn, and constant-time primitives (model abstract guarantees such as AAD binding via `opaque` types, not bit rounds).
- **Locale, Calendar & Complex Parser Engines**: ICU/CLDR formatting, IANA tzdata DST transitions, RFC 5545 RRULEs, and arbitrary tokenizers (test with `binds fn`, `sweep`, and conformance fixtures).
- **Visual UI, CSS & Infrastructure Provisioning**: React components, layout geometry, Dockerfiles, and live LLM eval harnesses.
