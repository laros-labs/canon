# Canon Polish Wave 2 — Deep Hardening, Ergonomics & Test Hygiene

> Follow-up checklist to execute after `polish.md` (Wave 1: Core IR wiring, god-file splits, and repo-root `canon.toml` dogfooding) lands.

## 1. Architecture & Deduplication
- [x] **Delete Core IR duplicate helpers**: Remove duplicated `extractLinearIntBounds`, `hasRefinement`, `isDirectLinearIntBoundsPredicate`, `needsBoxedOption`, and `optionDepth` once `codegen`, `evaluator`, and `runtime` read from `src/core/ir/`.
- [x] **Dogfood `canon.toml` on `src/`**: Enforce `[hygiene]` (`max_code_lines = 400`) and `[boundaries]` (forbid `node:*`, `bun:*`, and `typescript` imports inside `src/core/`) via `canon check` in CI/tests.
- [x] **Shared AST/IR visitor helper**: Consolidate repeated `switch (*.kind)` traversals (66 sites currently) behind a small exhaustive `visitExpr` / `mapExpr` helper so future passes (Alloy, Z3, cross-area checks) cannot silently skip node kinds.
- [x] **Prune dead/unused helpers**: Remove any remaining unused internal helpers after the module splits (e.g., unused imports/functions in `diff/` and `hook*`).

## 2. Generated TypeScript Oracle Quality
- [x] **Pass consumer `--noUnusedLocals` (`TS6133`) & `--noPropertyAccessFromIndexSignature` (`TS4111`)**: Tree-shake or emit preamble runtime helpers (`setUnion`, `mapGet`, etc.) and `stateWriteKeys`/`entityWriteKeys` on demand, and use bracket access (`oa['ok']`, `oa['value']`, `oa['tag']`) in `canonCompare`.
- [x] **Brand `CanonResult` in `canonCompare`**: Apply a Symbol brand (analogous to `CANON_OPTION_BRAND`) so records containing `{ ok, value, ... }` cannot collide with `Result<T, E>` in untyped `canonCompare`.
- [x] **Eliminate `as unknown as` casts in generated code**: Replace the 9 `as unknown as` casts in `codegen` (pool map indexing and `checkOnly` returns) with clean types.

## 3. Front End, Lexer & Diagnostics Ergonomics
- [x] **Lexer Unicode & line-ending edge cases (`src/core/lexer.ts`)**:
  - Skip a single leading UTF-8 BOM (`\uFEFF`) at offset 0.
  - Increment `line` and reset `col = 1` on bare `\r` (CR-only line endings).
  - Decode full Unicode code points (`codePointAt`) on unexpected characters so astral characters (e.g. emoji) emit a single `E101` instead of two lone-surrogate errors.
- [x] **Tab-aware diagnostic carets & CJK grid alignment**: Mirror source tabs in `formatDiagnosticsHuman` (`src/core/diagnostics.ts`) so `^` aligns under tabbed lines; measure display width for CJK/wide characters in grid column padding (`src/core/formatter/`).
- [x] **`formatBecauseHeader` closing-`]` comments**: Record the closing `]` position on `Because` in the AST so comments between the last decision ID and `]` stay outside `{ ... }`.
- [x] **Better `E302` uncovered witnesses**: Generalize fully-uncovered trailing columns to `_` (or diversify sampled tuples) instead of printing 5 lexicographically adjacent witnesses.

## 4. Semantics & Evaluator Cleanliness
- [x] **Lazy defaults in `min_of` / `max_of`**: Evaluate the default expression only when the collection is empty so an aborting default does not fail on non-empty inputs.
- [x] **Remove fabricated ordinals in `enumerateFiniteValues`**: Fail loudly (internal error or `null`) if a subset's parent enum members cannot be resolved instead of fabricating 0-based ordinals.
- [x] **Preserve `skip when` narrowing on full-coverage `any_of` (`src/core/checker/grids.ts`)**: In `intersectSubsetWithBase`, keep the `base` subset when `lub` of a row pattern widens back to the full parent enum.
- [x] **Decide `imports only` nonexistent-area policy**: Emit a diagnostic in multi-file/manifest mode while staying permissive for standalone single-file checks (e.g. `examples/payments.canon`).

## 5. CLI & Packaging Polish
- [x] **Split `src/cli/bin.ts` from `@laros/canon/cli`**: Move the top-level `await` CLI execution shim out of `src/cli/index.ts` into `src/cli/bin.ts` (pointed to by `package.json` `bin`) so `"sideEffects": false` holds and Node 22+ `require(esm)` works on `@laros/canon/cli`.
- [x] **CLI UX & dispatch cleanup**:
  - Deduplicate `main` and `mainAsync`.
  - Print usage to `stderr` when exiting `2` on invalid args.
  - Support `--help` on subcommands (`canon check --help`, etc.) and document `--version` in `usage()`.
  - Deduplicate repeated file arguments in `canon fmt`.
  - Detect non-git directories before `git rev-parse` in `canon diff` for a clear error message.
  - Normalize explicit relative file arguments when combined with `--config <nested>/canon.toml`.
- [x] **Validate `--decision` IDs & `CANON_DECISION_UNLOCK`**: Reject malformed IDs (e.g. `--decision !!`) against a strict ID pattern, and either document or remove `CANON_DECISION_UNLOCK`.
- [x] **Portable npm scripts & pinned devDeps (`package.json`)**: Replace POSIX `rm -rf dist` in `clean`/`build` with `node -e "fs.rmSync('dist',{recursive:true,force:true})"`, pin `"@types/bun"` instead of `"latest"`, and add a test asserting `VERSION === packageJson.version`.

## 6. Test Suite Speed & Rigor
- [x] **Speed up `tests/oracle.test.ts` (~38s → ~8s)**: Batch all generated oracle fixtures into a single `tsc --noEmit` invocation (or use `ts.createProgram` in-process) instead of 6 separate cold `tsc` spawns.
- [x] **Tighten `toContain` diagnostic assertions**: Upgrade the 47 `toContain` assertions in `tests/checker.test.ts` and `tests/decision.test.ts` to assert exact diagnostic code arrays so unexpected cascading errors cannot slip through.
- [x] **Numeric semver sort in `resolveNodeBin` (`tests/phase5.test.ts`)**: Compare major/minor/patch numerically instead of lexical `.sort().reverse()` and enforce major `>= 22`.
- [x] **CI test for documentation `.canon` snippets**: Assert that the `.canon` code blocks in `README.md` and `DESIGN.md` pass both `canon check` and `canon fmt --check` so docs stay permanently in sync.
