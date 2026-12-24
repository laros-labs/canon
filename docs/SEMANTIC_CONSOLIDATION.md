# Canon 0.9 Semantic Consolidation Brief

**Status:** Approved — Baseline `e9886a3402eed717f535b42c4612f09fddbb2e53`  
**Companion Baseline Record:** [docs/CONSOLIDATION_BASELINE.md](CONSOLIDATION_BASELINE.md)

## Architecture Principle

Canon enforces a strict four-layer ownership boundary so semantic decisions are never re-implemented independently across targets:

1. **Core (`src/core/`)** owns all semantic decisions, lowering, planning, validation, and witness decoding. It remains 100% pure (zero `node:*`, `bun:*`, or `typescript` imports).
2. **Language Families (`src/targets/ts/`, `src/targets/python/`)** each own one shared native compilation backend (`compileTsFamily`, `compilePythonFamily`) consuming Core plans and lowering outputs.
3. **Output Features** (`app`, `zod`, `pydantic`, `store`, `oracle`, `adapter`) own only integration, framework bindings, and packaging on top of the shared family backend.
4. **Independent Differential Tests** establish behavioral equivalence across Core, TypeScript, and Python rather than relying on hand-written same-agent unit tests.

---

## Locked Policy Decisions (1–7)

### 1. Public Target Surface (Option A)

Unify public codegen targets into two family targets with composable features:

- **`ts`**: `features = ["app", "zod", "store"]`, plus `oracle` and `adapter`.
- **`python`**: `features = ["app", "pydantic", "store"]`, plus `oracle` and `adapter`.

Clean cutover with no legacy aliases required. Update manifests, CLI, docs, examples, tests, locks, and embedded docs together.

- Each family runs one shared compilation backend.
- Standalone pure apps (`features = ["app"]`) remain dependency-free.
- Enabling extra features (`zod`, `pydantic`, `store`, etc.) must not change emitted pure app bytes.

### 2. F01 — Ghost Effects

Reject observable effectful expressions in ghost-only branches, conditions, initializers, iterators, and any erased context. Check transitive effects before erasure. Ghost state updates remain valid. Never synthesize side-effect-only branches during lowering or codegen.

### 3. F05 — Decimal Fold Precision Growth

Statically reject unbounded precision widening in fold bodies with **`E329`**. Require the accumulator type to be closed under repeated application; recheck the fold lambda against the widened accumulator (including helper calls and refinements). Allow `round_decimal` / `fit_decimal` only when provably closed. Keep `sum` as a `Decimal(38, S)` checked-overflow aggregate.

### 4. F08 — `choose` Semantics

Deterministic canonical-order selection shared across Core and both StorePorts:

1. Filter by `where` guard (when present).
2. Deduplicate by Canon semantic equality.
3. Select the first element in canonical key / `Ord` order.
4. An empty domain disables the action without writes.
5. Preserve valid replay witnesses and reject invalid ones.

Canonical ordering is defined centrally in Core and consumed uniformly by both targets.

### 5. F14 — Duplicate Semantic Map Keys

Reject duplicate semantic keys after key conversion and before native map construction, even when values agree, including collisions introduced by decoding or normalization. Return an actionable validation diagnostic identifying the conflicting entries.

### 6. F17 — Timestamp Timezone Policy

Require explicit UTC or offset (`Z` or `±HH:MM`) for ISO timestamp strings across TS and Python. Reject naive datetimes through normal validation (never `TypeError`), including nested fields and interval endpoints. Normalize to instants for comparison. Epoch/bytes representations are unaffected.

### 7. File Size Cap

Enforce a **400-line** cap on all new and touched `src/**/*.ts` files in CI (`bun run check:file-size` / `node scripts/check-changed-file-size.mjs`). Leave `canon.toml` at `max_code_lines = 600` temporarily for untouched legacy files until the 67-file backlog recorded in [docs/CONSOLIDATION_BASELINE.md](CONSOLIDATION_BASELINE.md) clears. Split files by semantic responsibility.

---

## Locked Practical Adjustments

### 1. Dependency Pinning

- Pin `zod` (`^4.0.0`) in `devDependencies` (locked in `bun.lock`).
- Keep optional test dependencies out of published runtime `dependencies`.
- Zero hardcoded developer filesystem paths anywhere in source, tests, or scripts.
- Resolve `uv` via `PATH` or repo-local `.venv`.
- Fix `canon task start` → `canon task init` in `AGENTS.md`.
- Required release gates fail loudly when dependencies are missing (no silent skips).

### 2. Staged Differential Testing Rollout

- **T0 / T1** establish: shared observation runner, all 19 F-row fixtures plus baseline repros, family dependency isolation matrix, deterministic differential tests, permanent regression corpus, mutation checks, and reproducible failure artifacts.
- Do **not** block P0 fixes in T2 / T3 behind a random program generator.
- Layer seeded typed-program generator, invalid-neighbor generation, and shrinking once T1–T3 interfaces settle. These are **mandatory before T6 sign-off**.

---

## Execution Strategy

Start T0 cleanly (using Helium builders for disjoint T0 tasks) to establish the baseline, ownership boundaries, fixtures, dependency hygiene, and task contracts. Once T0 completes, parallelize genuinely independent tracks with:

- Separate git worktrees per track.
- Scoped `.canon/task.canon` contracts naming every affected area.
- Explicit non-overlapping file ownership.
- A single integration owner responsible for merging and running the combined verification suite.

---

## Finding Register (F01–F19)

| ID  | Sev | Area                  | Summary / Required Observation                                                                                                                                                                                                                                                   | First Seam                                                                                   | Gates      | Track |
| --- | --- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------- | ----- |
| F01 | P0  | Safety & Soundness    | Initialize real `total` and ghost `secret` to 0; `if next_seq(state.total) > 0 { state.secret := v }` returning `next(state.total)` — Core returns 1 vs app returning 0. Reject effectful erased context consistently (locked decision #2); pure ghost branches still disappear. | `src/core/checker/ghost-taint.ts`, `src/core/ir/strip-ghost.ts`                              | G3         | T3    |
| F02 | P0  | Safety & Soundness    | Bind DB ID `"db"` to `Rec#1`; project rows keyed by both `"db"` and `"Rec#1"` in both orders — reject before canonical map insertion. Also reject unknown IDs; equal DB IDs in distinct entity kinds remain valid.                                                               | `src/targets/ts/protocol-adapter.ts`                                                         | G2, G6     | T2    |
| F03 | P0  | Safety & Soundness    | Valid failure witness for `eligible(x) implies good(x)`; HEAD changes only `eligible(x)` to exclude it — report guard lost, never red-to-green. Repair keeping guard true and fixing consequent must pass.                                                                       | `src/core/task/repro.ts`                                                                     | G6         | T2    |
| F04 | P0  | Safety & Soundness    | Evaluate `decimal_from_int(1, 38)` and `div_decimal(1, 1, 38, half_even)` with decimal operands — neither may escape `Decimal(38, 38)`. Exercise 0, `-1`, rounding carry, and max fitting mantissa.                                                                              | `src/core/checker/decimal-check.ts`, `src/core/eval/decimal.ts`, both `runtime-v09` emitters | G5         | T3    |
| F05 | P0  | Safety & Soundness    | Fold twelve `Decimal(1, 0)` values of `9` from `0` with addition (result `108` cannot inhabit `Decimal(2, 0)`). Statically reject unbounded precision widening with `E329` (locked decision #3); verify empty/singleton folds and cancellation.                                  | `src/core/checker/combinators.ts`, `src/core/ir/lower-v09.ts`                                | G5         | T3    |
| F06 | P1  | StorePort & Protocol  | Initialize named union `cmd_fetch { target_id: "foo" }` and match in a public store query; both targets return `"foo"` without reading positional `args`. Test other variant, nested pattern, and positional controls.                                                           | `src/targets/ts/codegen/store-batch-emit.ts`, `store-commands.ts`                            | G3, G4     | T5    |
| F07 | P1  | StorePort & Protocol  | Intersect and subtract two enum sets in Python StorePort; compile and compare empty, equal, overlapping, and disjoint operands in declaration order (audited call emits unparenthesized generator before second arg).                                                            | `src/targets/python/codegen/store-commands.ts`                                               | G3, G4     | T5    |
| F08 | P1  | StorePort & Protocol  | Bind `let picked = choose x in cands where x > 0` and return it (`{1}` -> `1`). Deterministic canonical-order selection (locked decision #4); empty candidate disables action without writes; dominating bindings for every read.                                                | Both `codegen/store-commands.ts` files                                                       | G3         | T5    |
| F09 | P1  | StorePort & Protocol  | Declare `Priority` with `z_first` before `a_second`; direct set literals and `to_list(to_set([z_first, a_second]))` must produce declaration order across duplicates, aliases, and reversed input.                                                                               | Python `store-commands.ts`, `store-commands-runtime.ts`                                      | G3, G4     | T5    |
| F10 | P1  | StorePort & Protocol  | Where `Rec#1` maps to `"db"`, send `"db"` as a `String` and as an entity reference; preserve `String` and translate only the reference across init, hydrate, apply, query, and projection (incl. nested results/errors).                                                         | `src/targets/ts/protocol-adapter.ts`                                                         | G2, G5, G6 | T2    |
| F11 | P1  | Wire & Codecs         | Untagged named alternatives with shared `value` field (ISO `Timestamp` vs `String`, or numeric `Decimal` vs `Int`) overlap — reject with `E312` at declaring span. Verify disjoint control and nested overrides.                                                                 | `src/core/checker/untagged-disjoint.ts`, `src/core/config-codec.ts`                          | G5         | T4    |
| F12 | P1  | Wire & Codecs         | Positional decimal variant with tag `"price"`, discriminator `"kind"`, payload field `"amount"` — decode/encode `{"kind":"price","amount":"1.00"}` without reading `args`. Renaming payload to `"kind"` triggers `E315`.                                                         | `src/targets/ts/zod-emitter.ts`, Core collision analysis                                     | G5         | T4    |
| F13 | P1  | Wire & Codecs         | Record containing `List<(Decimal(10, 2), Int)>` — verify strict TS declaration emission (no repeated `readonly` `TS1354`), bidirectional runtime conversion, and nested sets.                                                                                                    | `src/targets/ts/zod-emitter.ts`                                                              | G5         | T4    |
| F14 | P1  | Wire & Codecs         | Decode `[["a", 1], ["a", 2]]` as `Map<String, Int>` — reject duplicate semantic keys after conversion and before native map construction (locked decision #5), including equal values and converted-key collisions.                                                              | TS `zod-types.ts`, `zod-emitter.ts`, all map decoders                                        | G5         | T4    |
| F15 | P1  | Wire & Codecs         | Omit named union field defaulted to `len("abc")` — materialize `3` across app and schema targets, including arithmetic, short-circuiting, negative decimals, explicit null vs absent; nonclosed defaults emit source diagnostic.                                                 | TS `app-codec-wire.ts`, Python `pydantic-refinements.ts`                                     | G7         | T4    |
| F16 | P1  | Wire & Codecs         | ISO duration interval `PT2H..PT10H` succeeds and reverse fails; check negative/equal bounds. Timestamp byte intervals compile strictly and compare decoded instants.                                                                                                             | `src/targets/ts/codegen/app-codec-wire.ts`                                                   | G5         | T4    |
| F17 | P1  | Wire & Codecs         | Mix offset-free and UTC timestamp bounds in Pydantic interval — require explicit `Z` or `±HH:MM` (locked decision #6) and reject via validation error without leaking `TypeError`. Equivalent instants with different offsets compare equally.                                   | `src/targets/python/codegen/pydantic-v09.ts`                                                 | G5         | T4    |
| F18 | P1  | Verification & Typing | Mutate a valid cached email witness argument to `""` while retaining fingerprint, then replay — count invalid and run fresh search (no `E506` or coverage credit). Task repro rejects same value with `E703`.                                                                    | `src/targets/ts/law-obligations-runner.ts`, `src/core/task/repro.ts`                         | G1, G6     | T2    |
| F19 | P1  | Verification & Typing | Fold `List<Role>` from `Admin` subset calling an `Admin`-only helper returning `Role` — reject unsafe lambda at call span; accept helper over all `Role` values and compile declarations.                                                                                        | `src/core/checker/combinators.ts`, `src/core/ir/lower-v09.ts`                                | G5         | T3    |
| B01 | P1  | Baseline Self-Test    | `wf_ImpossibleCode` (`type ImpossibleCode = String where self == "a" and self == "b"`) fails `tsc --strict` with `TS2367` (types `"a"` and `"b"` have no overlap).                                                                                                               | `src/targets/ts/codegen/expr-binary.ts`, `src/targets/ts/codegen/types-state.ts`             | G5         | T1a   |

---

## Shared Lowering Design

Core exposes five pure planning/lowering entry points consumed by both language families:

| Entry Point       | Responsibility                                                                                                                                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lowerExecution`  | Typed bindings, evaluation order, pattern decisions, projection paths, collection and arithmetic ops, control flow, observable effects, and `choose` canonical selection (ghost effects rejected pre-erasure).  |
| `resolveWirePlan` | Effective configuration for every edge, layouts, presence, defaults, validation, transformations, dispatch, collision/disjointness checks, and canonical equality.                                              |
| `planTransaction` | Snapshot reads, conditional bindings, effect dependencies, conflict rules, allocation, final-state constraints, and commit/abort outcomes.                                                                      |
| `validatePlan`    | Definite assignment, result domains, total dispatch, absence of ghost reads, duplicate map keys (F14), timestamp timezone policy (F17), decimal bounds (F04/F05), resolved references, and capability coverage. |
| `decodeWitness`   | Version, identity, exact arity, typed values, bounds, handle liveness, trace legality, and guard evidence with explicit rejection reasons.                                                                      |

---

## Single Shared Backend per Family

- **`compileTsFamily(program, area, features, options)`**: Single TS compilation backend. Features (`app`, `zod`, `store`, `oracle`, `adapter`) attach additive modules without mutating the pure `app` module output.
- **`compilePythonFamily(program, area, features, options)`**: Single Python compilation backend. Features (`app`, `pydantic`, `store`, `oracle`, `adapter`) attach additive modules without mutating the pure `app` module output.

### Dependency & Packaging Isolation Matrix

| Feature Set                      | Runtime Dependencies Allowed | Pure App Byte Invariance |
| -------------------------------- | ---------------------------- | ------------------------ |
| `ts` + `["app"]`                 | None (zero external imports) | Baseline byte hash       |
| `ts` + `["app", "zod"]`          | `zod` (separate module)      | Identical pure app bytes |
| `ts` + `["app", "store"]`        | Store adapter interface only | Identical pure app bytes |
| `python` + `["app"]`             | Python stdlib only           | Baseline byte hash       |
| `python` + `["app", "pydantic"]` | `pydantic` (separate module) | Identical pure app bytes |
| `python` + `["app", "store"]`    | Store adapter protocol only  | Identical pure app bytes |

---

## Differential Testing & Mutation Checks

- **Shared observation runner**: Executes identical programs/fixtures through Core evaluator, TS backend, and Python backend, emitting normalized observation traces and reproducible failure artifacts.
- **Deterministic differential suite**: Runs all 19 F-row fixtures plus baseline repros (including B01 / TS2367) across every applicable target.
- **Permanent regression corpus**: Every fixed bug adds a minimal reproducible fixture to the permanent differential corpus.
- **Mutation checks**: Verify that seeded semantic mutations (reversed enum order, omitted staged write, suppressed guard hit, conflated `none` vs `some(none)`, skipped decimal bounds check) are caught loudly by the harness and gates.
- **Seeded generator (mandatory before T6 sign-off)**: Typed-program generator, invalid-neighbor generator, and delta shrinking layered once T1–T3 interfaces settle.

---

## Permanent Release Gates (G1–G7)

1. **G1 — Verification invariance**: Cache and reporting flags preserve failure detection identically.
2. **G2 — Coverage honesty**: Positive guard-hit evidence is required before marking any obligation `covered`.
3. **G3 — Transactional equivalence**: Core, TS StorePort, and Python StorePort agree on staging, RYOW, uniqueness, `choose`, and abort/commit.
4. **G4 — Authorization equivalence**: Exhaustive enum subset and exact set patterns match across Core, TS, and Python.
5. **G5 — Decoder closure**: Decoded values pass generated app validators and satisfy domain, wire, decimal, map-key, and timestamp rules.
6. **G6 — Witness validity**: Repro and replay witnesses belong strictly to declared input domains.
7. **G7 — Default equivalence**: Closed default expressions evaluate identically across Core, TS, and Python.

---

## Track Sequence

1. **T0 — Release Engineering & Baseline**: Pin baseline, remove developer paths, lock test dependency discovery (`zod`, `.venv`), isolate B01 (`TS2367`), build observation runner + F01–F19/B01 baseline corpus + mutation checks, inventory duplicate decisions and 67 >400-line files.
2. **T1 — Core Compiler Contracts**: Add internal plan interfaces (`lowerExecution`, `resolveWirePlan`, `planTransaction`, `validatePlan`, `decodeWitness`), typed operation inventory, source mapping, and capability checks. Pilot enum ordering and closed defaults end-to-end.
3. **T1a — Shared Family Backends**: Establish `compileTsFamily` and `compilePythonFamily` with Option A unified targets (`ts` / `python` + feature flags, zero legacy aliases); route every profile through them; pilot shared temporal helper provenance across app and schema; fix B01 (`wf_ImpossibleCode` `TS2367`).
4. **T2 — Verification (F02, F03, F10, F18)**: Unify witness decoding, protocol projection identity, tagged references, and guard evidence; version cache and protocol changes (`G1`, `G2`, `G6`).
5. **T3 — Core Execution (F01, F04, F05, F19)**: Lower effects and ghost-effect rejection, decimal bounds and fold precision `E329`, pattern projections, binding lifetimes, and fold accumulator widening invariants.
6. **T4 — Wire Contracts (F11–F17)**: Resolve recursive wire plans, consume in checking/apps/schemas, eliminate independent default interpreters, reject duplicate semantic map keys, enforce explicit UTC/offset ISO timestamps (`G5`, `G7`).
7. **T5 — StorePort (F06–F09)**: Consume common execution decisions, validate final-state constraints, implement deterministic canonical `choose`, native transaction primitives, and declaration-ordered enum sets (`G3`, `G4`).
8. **T6 — Release Engineering & Sign-Off**: Remove replaced legacy paths, run seeded typed-program generator + invalid neighbors + shrinking, verify full G1–G7 matrix and clean install matrix, document compatibility, complete independent boundary review.

---

## Drift-Prevention & Sign-Off Rules

- Never weaken a permanent gate (`G1`–`G7`) or skip a required dependency check.
- Never duplicate a semantic rule inside `src/targets/ts/` or `src/targets/python/` when it belongs in Core.
- Close each track with `canon task verify` and `canon task finish` before opening the next track's contract.
- Every new or touched `src/**/*.ts` file must pass `node scripts/check-changed-file-size.mjs --max 400`.
- Sign-off requires green G1–G7 differential results, seeded generator run, mutation checks, and an independent read-only audit of host/compiler boundary glue.
