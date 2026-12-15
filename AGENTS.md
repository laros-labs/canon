# Canon Repository Agent Workflow

This repository develops **Canon** (`@laros/canon`) and dogfoods its own `.canon` specs, adapters, and `canon task` workflow.

## Mandatory Task Workflow (`canon task`)

Every non-trivial change (bugfix, feature, refactor) must run under a `.canon/task.canon` contract rather than bypassing the spec workflow:

1. **Start a task contract**:
   - Bugfix: create `.canon/task.canon` via `canon task start --mode bugfix ...` with a `repro { ... }` block (reproducing on an `example` or live `adapter`) and `allow_spec` / `allow_code` scopes.
   - Feature: create `.canon/task.canon` via `canon task start --mode feature ...` with scoped `allow_spec` and `allow_code`.
   - Refactor: create `.canon/task.canon` via `canon task start --mode refactor ...` (zero semantic spec diff enforced).
2. **Respect the Pre-Tool Hook (`canon hook pre-tool`)**:
   - `.agents/hooks.json` (Antigravity) and `.claude/settings.json` (Claude Code) run `canon hook pre-tool` before file edits and shell commands.
   - `specs/*.canon` and `canon.toml` are locked during implementation unless an active `.canon/task.canon` explicitly authorizes the changed spec symbols in `allow_spec` (and `allow_weaken` when modifying existing contracts) or `CANON_SPEC_UNLOCK=1` / `--decision <id>` is intentionally set for spec authoring.
   - `.canon/task.canon`, `canon.toml`, and `*.known.json` cannot be self-weakened once active without `CANON_TASK_UNLOCK=1`.
   - `git commit --no-verify` / `-n` / `HUSKY=0` / `core.hooksPath` bypasses are always blocked.
3. **Verify before finishing**:
   - Run `canon task verify` (checks scope, reuse/clones, red-to-green `repro` against baseline, `canon check`, and `canon test` across affected areas).
   - Finalize cleanly with `canon task finish` so `.canon/task.canon` is cleaned up while permanent `specs/*.canon` updates remain.

## Spec-First Dogfooding Policy

- The behavioral ground truth for Canon lives in `specs/*.canon` (`canon_core`, `canon_task`, `canon_targets`, `canon_cli`) wired to real implementations via `binds fn` and `binds adapter` in `tests/dogfood-adapters/`.
- **Write specs before code — never retrofit**: For every new feature or policy change (compiler rules, decision grids, hook/ratchet semantics, codec inheritance, target filtering, state transitions), author and `canon check` the `.canon` contract in `specs/*.canon` *before* implementing under `src/`. Code must be built against a defined, locked spec — not the other way around.
- **Avoid same-agent happy-path bluffing**: Do not rely on handmade tests written by the same implementation pass as primary verification for new features. Wire new invariants, edge-case rules, and stateful behaviors into `specs/*.canon` + `tests/dogfood-adapters/*` so `canon test` property-tests them directly, and lock the implementation contract to `allow_code` once the spec is set.
- **Verify feature intersections (A × B) for compiler/codegen work**: Never stop at isolated single-feature showcase tests for emitters or codecs (`ts-app`, `python-app`, wire codecs, AST transforms). Always test cross-feature combinations (e.g., stateless vs. stateful areas, alias chains + refinements, per-type/inline wire codecs, keyword and helper name collisions, strict compiler flags like `tsc --strict --declaration`) using differential or property-based checks where possible.
- **Keep separate TypeScript test files focused** on parser/lexer syntax, end-to-end CLI process behavior, and multi-target/compiler-boundary integration that cannot be expressed cleanly inside a bound adapter.
- **Independent pre-release audit**: Before releasing a non-trivial feature batch, run an independent read-only review targeting host/compiler boundary glue and cross-feature interactions that bound domain specs do not cover.

## Codebase Invariants

- Every TypeScript source file under `src/**/*.ts` must stay **at or below 400 lines** (split cohesive helpers rather than exceeding 400 lines).
- Keep `src/core/` 100% pure: **zero** `node:*`, `bun:*`, or `typescript` imports.
- Keep `src/` portable across Node 22+ and Bun: **zero** `Bun.*` globals anywhere under `src/`.
- Do not commit, push, tag, or publish unless explicitly requested.
