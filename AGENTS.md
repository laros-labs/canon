# Canon Repository Agent Workflow

This repository develops **Canon** (`@laros/canon`) and dogfoods its own `.canon` specs, adapters, and `canon task` workflow.

## Mandatory Task Workflow (`canon task`)

Every non-trivial change (bugfix, feature, refactor) must run under a `.canon/task.canon` contract rather than bypassing the spec workflow:

1. **Start a task contract**:
   - Bugfix: create `.canon/task.canon` via `canon task init --mode bugfix ...` with a `repro { ... }` block (reproducing on an `example` or live `adapter`) and `allow_spec` / `allow_code` scopes.
   - Feature: create `.canon/task.canon` via `canon task init --mode feature ...` with scoped `allow_spec` and `allow_code`.
   - Refactor: create `.canon/task.canon` via `canon task init --mode refactor ...` (zero semantic spec diff enforced).
2. **Respect the Pre-Tool Hook (`canon hook pre-tool`)**:
   - `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code) run `canon hook pre-tool` before file edits and shell commands.
   - `specs/*.canon` and `canon.toml` are locked during implementation unless an active `.canon/task.canon` explicitly authorizes the changed spec symbols in `allow_spec` (and `allow_weaken` when modifying existing contracts) or `CANON_SPEC_UNLOCK=1` / `--decision <id>` is intentionally set for spec authoring.
   - `.canon/task.canon`, `canon.toml`, and `*.known.json` cannot be self-weakened once active without `CANON_TASK_UNLOCK=1`.
   - `git commit --no-verify` / `-n` / `HUSKY=0` / `core.hooksPath` bypasses are always blocked.
3. **Verify before finishing**:
   - Run `canon task verify` (checks scope, reuse/clones, red-to-green `repro` against baseline, `canon check`, and `canon test` across affected areas).
   - Finalize cleanly with `canon task finish` so `.canon/task.canon` is cleaned up while permanent `specs/*.canon` updates remain.

- **Respect per-track task contracts**: Close each finished track with `canon task verify` and `canon task finish`, then open a fresh `.canon/task.canon` naming every affected area (`canon_core`, `canon_task`, `canon_witnesses`, `canon_typescript`, `canon_python`, `canon_cli`). Never skip an area's specs because a stale contract omits it.

## Spec-First Dogfooding Policy

- See [docs/SEMANTIC_CONSOLIDATION.md](docs/SEMANTIC_CONSOLIDATION.md) for the approved Canon 0.9 semantic consolidation architecture, locked policy decisions, finding register (F01–F19), and track sequence.
- The behavioral ground truth for Canon lives in `specs/*.canon` (`canon_core`, `canon_task`, `canon_witnesses`, `canon_targets`, `canon_cli`) wired to real implementations via `binds fn` and `binds adapter` in `tests/dogfood-adapters/`.
- **Author specs directly from the approved brief (blind to `src/`)**: Write `.canon` contracts in a dedicated spec phase directly from the approved brief/roadmap before reading or editing `src/`, and verify a brief-to-spec traceability checklist with an independent reviewer before coding. Never retrofit specs by reading `src/`.
- **No non-`pub` shadow specs with hand-written `src/` duplicates**: Shared brief decision grids, enums, and pure rules MUST be declared `pub` in `specs/*.canon` and consumed in `src/` via `canon codegen --target ts` (`*.canon.ts`, with `features = ["app"]`). Never drop `pub` or add dummy prefixes (`ob_*`, `idx_*`, `ts_*`) to evade `E518` (`unused_pub`); wire the `src/` consumer during implementation.
- **No `enum *ParityCase` substring-grep laws as primary coverage**: Model arithmetic, wire-codec, transactional, authorization, cache-soundness, and protocol invariants as domain-quantified `law`s and stateful specs bound to live execution, never as 3–9 label enums doing `code.includes(...)`.
- **Avoid same-agent happy-path bluffing**: Do not rely on handmade tests written by the same implementation pass as primary verification for new features. Wire new invariants, edge-case rules, and stateful behaviors into `specs/*.canon` + `tests/dogfood-adapters/*` so `canon test` property-tests them directly, and lock the implementation contract to `allow_code` once the spec is set.
- **Verify feature intersections (A × B) for compiler/codegen work**: Never stop at isolated single-feature showcase tests for emitters or codecs (`ts` with `features = ["app"]`, `python` with `features = ["app"]`, wire codecs, AST transforms). Always test cross-feature combinations (e.g., stateless vs. stateful areas, alias chains + refinements, per-type/inline wire codecs, keyword and helper name collisions, strict compiler flags like `tsc --strict --declaration`) using differential or property-based checks where possible.
- **Maintain the 8 permanent differential release gates**: Before releasing compiler or verifier changes, verify spec-backed coverage for (1) verification invariance (cache/reporting flags preserve failure detection), (2) coverage honesty (positive guard-hit evidence required for `covered`), (3) transactional equivalence (Core, TS StorePort, Python StorePort), (4) authorization equivalence (exhaustive enum subset and exact set patterns), (5) decoder closure (decoded values pass generated app functions), (6) witness validity (repro witnesses belong to declared input domains), (7) default equivalence (closed default expressions across all targets), and (8) **information-flow equivalence** (`view` two-safety non-interference across Core ≡ TS ≡ Python ≡ Rust ≡ Draft 2020-12 JSON Schema, covering nested views, collections, optionals, `declassify` with `because`, authorization changes, mixins, `Bytes`, serialization, and cross-area helper rules).
- **Keep separate TypeScript test files focused** on parser/lexer syntax, end-to-end CLI process behavior, and multi-target/compiler-boundary integration that cannot be expressed cleanly inside a bound adapter.
- **Independent pre-release audit**: Before releasing a non-trivial feature batch, run an independent read-only review targeting host/compiler boundary glue and cross-feature interactions that bound domain specs do not cover.

## Core vs. Target Boundary

- **Classify before coding or testing**: Before writing any compiler feature, hygiene pass, IR lowering, wire codec rule, or runner check, decide whether the behavior is target-agnostic (`src/core/`) or genuinely host-specific (`src/targets/{ts,python,rust,json-schema}/`).
- **Core-first sequential rule**: Shared semantics — IR/wire planning, type/alias identity, reachability, hygiene pipelines, progressive thresholds, and runner orchestration — MUST be built and frozen in `src/core/` first, never duplicated across `src/targets/*`.
- **Thin target adapters**: Target modules (`src/targets/*`) must only adapt language-specific AST extraction, syntax emission, and host toolchain invocation (`tsc`, `python3`, `rustc`) onto shared `src/core/` plans.
- **Root-cause fixes over local target patches**: When a bug or test failure surfaces in one target, check whether the invariant is shared across targets and fix/test it once in `src/core/` (with multi-target parity) rather than patching a single target in isolation.
- **Review & test enforcement**: Builders, testers, and reviewers must treat parallel target implementations of shared compiler or hygiene logic as architecture bugs, even when per-target tests pass.

## Codebase Invariants

- Every new or touched TypeScript source file under `src/**/*.ts` must stay **at or below 600 lines** (enforced in CI via `bun run check:file-size` / `node scripts/check-changed-file-size.mjs`). Split cohesive helpers by semantic responsibility rather than exceeding 600 lines.
- `canon.toml` remains temporarily at `max_code_lines = 600` for untouched legacy files until the 67-file backlog recorded in [docs/CONSOLIDATION_BASELINE.md](docs/CONSOLIDATION_BASELINE.md) clears.
- Keep `src/core/` 100% pure: **zero** `node:*`, `bun:*`, or `typescript` imports.
- Keep `src/` portable across Node 24+ and Bun: **zero** `Bun.*` globals anywhere under `src/`.
- Do not commit, push, tag, or publish unless explicitly requested.
