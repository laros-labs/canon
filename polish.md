# Canon Architectural Polish & Simplification Notes

> Written after the Phases 1–5 review (~24.4k LOC in `src/` before Phases 6–9).
> Goal: fix the current review findings first, then simplify the architecture before building Phases 6–9 so the codebase doesn't balloon into 50–60k LOC of duplicated logic.

## Current Size Snapshot (`src/`)

| File | Lines | Notes |
| --- | ---: | --- |
| `src/core/codegen.ts` | 3,317 | Duplicates expression/action/ordering semantics from `evaluator.ts` + `runtime.ts` |
| `src/core/expr.ts` | 2,696 | Typechecking, narrowing, pattern checking, and expression helpers in one file |
| `src/core/parser.ts` | 2,684 | Full recursive-descent parser in one file |
| `src/core/runtime.ts` | 1,976 | Example runner + action interpreter + dead-action BFS |
| `src/core/evaluator.ts` | 1,686 | Pure expression evaluator + finite value enumerator |
| `src/core/resolver.ts` | 1,647 | Multi-pass name resolution, imports, purity/DAG ordering |
| `src/core/formatter.ts` | 1,242 | Canonical formatter + comment cursor |
| `src/core/checker.ts` | 1,114 | Declaration & action checking |
| `src/cli/index.ts` | 841 | Subcommand parsing + dispatch + duplicated `main`/`mainAsync` |
| `src/targets/ts/boundaries.ts` | 807 | Ad-hoc syntactic TS heuristics instead of `ts.resolveModuleName`/`ts.TypeChecker` |
| `src/core/config.ts` | 703 | Hand-rolled TOML parser + schema validation |
| `src/core/hook.ts` | 471 | Regex/string-based Bash & tool-call parsing |

Canon's own `[hygiene]` default is `max_code_lines = 400`, while most of `src/` is 2–8× over that limit.

---

## Structural Causes of Bloat (Fix Before Phases 6–9)

### 1. Dual-Semantics Tax (~7,000 LOC)
`evaluator.ts` (1,686) + `runtime.ts` (1,976) + `codegen.ts` (3,317) all walk the raw surface AST and re-implement the same language semantics twice (ordering, atom init, refinements, `grid`/`match` dispatch, action step order). That duplication already caused drift between the runtime and generated TS oracles.

If Alloy (Phase 7) and Z3 (Phase 9) also consume the raw surface AST directly, the compiler will maintain **four** copies of the language semantics.

**Action:** Introduce a small, desugared **Core IR** between `checker` and the backends before starting Phase 7 (Alloy):
- Desugar `grid`, `with`, `where` refinements, `let` chains, and compound patterns once.
- Share one canonical ordering / type-comparator definition instead of ad-hoc runtime `canonCompare` heuristics.
- Keep `evaluator`/`runtime`, `codegen`, Alloy, and Z3 as thin translators over the Core IR.

### 2. Hand-Rolled Wheels Where Real Primitives Exist
- **`src/targets/ts/boundaries.ts` (807 LOC):** Since the TS target plugin already depends on `typescript`, replace ad-hoc relative-path string resolution and naming heuristics (`*_state`, string-literal `switch`) with `ts.resolveModuleName` (using `project.tsconfig`) and `ts.TypeChecker`. This will be both shorter and sounder.
- **`src/core/config.ts` (703 LOC):** Either harden and shrink the minimal TOML subset (strict `Object.create(null)` maps, clean tokenizer) or use a tiny well-tested TOML parser rather than patching edge cases one by one.
- **`src/core/hook.ts` (471 LOC):** Replace ad-hoc string stripping with a single quote-aware shell tokenizer and a clear table of tool schemas / mutating commands, tested against adversarial bypasses.

### 3. God-Files & Missing Internal Hygiene
- **Dogfood Canon on Canon:** Add a `canon.toml` at the repo root and run `[hygiene]` (`max_code_lines = 400`) and `[boundaries]` against `src/`.
- Split monolithic files along clear boundaries:
  - `src/core/codegen.ts` → preamble/runtime helpers, expression/type emitter, action/law emitter, `fast-check` arbitrary emitter.
  - `src/core/expr.ts` → type synthesis, flow narrowing, pattern checking.
  - `src/core/runtime.ts` → step executor, example verifier, dead-action BFS.
  - `src/cli/index.ts` → one file per subcommand (`check`, `fmt`, `codegen`, `diff`, `hook`), single async entrypoint, separate thin `bin.ts` shim.
- Deduplicate shared helpers (`toPosixPath` in 3 files, 3 different glob matchers, duplicated `main`/`mainAsync`).

### 4. Vertical Proof Before More Horizontal Scope
Phase 5 added ~3.5k LOC of governance, diffing, hooks, boundaries, and hygiene before Phase 6 (`SpecAdapter`) exists to test a single `.canon` spec against a real TypeScript implementation.

**Order of operations:**
1. Land the current Phases 1–5 review fixes and verify all tests + isolated Node packaging.
2. Run a focused simplification/refactor pass (Core IR + splitting god-files + real `ts.resolveModuleName` + dogfooding `canon.toml`).
3. Build Phase 6 (`SpecAdapter`) and prove the full spec → oracle → real code loop end-to-end before touching Phases 7–9 (Alloy, `.known.json`, Z3/secrets/doc).
