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
- Add new invariants, decision grids, edge-case rules, and stateful behaviors to `specs/*.canon` + `tests/dogfood-adapters/*` so `canon test` verifies them directly, rather than adding redundant handmade unit tests.
- Keep separate TypeScript test files focused on parser/lexer syntax, end-to-end CLI process behavior, and multi-target integration that cannot be expressed cleanly inside a bound adapter.

## Codebase Invariants

- Every TypeScript source file under `src/**/*.ts` must stay **at or below 400 lines** (split cohesive helpers rather than exceeding 400 lines).
- Keep `src/core/` 100% pure: **zero** `node:*`, `bun:*`, or `typescript` imports.
- Keep `src/` portable across Node 22+ and Bun: **zero** `Bun.*` globals anywhere under `src/`.
- Do not commit, push, tag, or publish unless explicitly requested.
