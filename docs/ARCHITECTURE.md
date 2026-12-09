# Canon Architecture

**Canon**, by [Laros Systems](https://laros.systems) — compiler pipeline, target-plugin separation, runtime oracle design, and self-dogfooding.

See also: [`SPECIFICATION.md`](./SPECIFICATION.md) · [`ROADMAP.md`](./ROADMAP.md)

---

## 1. Compiler & Verification Pipeline

```mermaid
flowchart TD
  S["specs/<area>.canon"] --> P["Lexer, Case Checker, Parser & Formatter"]
  P --> T["4-Namespace Resolver, Type & Purity Checker"]
  T -->|"grid & finite rule"| Z["Symbolic Maranget + Finite Decision Engine"]
  T -->|"Monomorphize & lower"| IR["Desugared Core IR (src/core/ir/)"]
  IR -->|"Compile-time checks"| EX["Example Evaluator & Bounded Dead-Action BFS"]
  IR -->|"CanonEmitter"| O["TS Oracle (.oracle.gen.ts) / Python Oracle (_oracle_gen.py)"]
  O -->|"SpecAdapter + property laws"| F["fast-check (TS) / Hypothesis (Python)"]
  T -->|"CanonTargetPlugin"| B["ts.TypeChecker (TS) / Python ast Boundaries & Clones"]
  P -->|"Base vs HEAD diff"| D["canon diff / canon hook / canon task"]
```

---

## 2. Target-Agnostic Core vs. Modular Target Plugins

Just as code generation isolates behind `CanonEmitter` + `EmitterRegistry` (`src/core/emitter.ts`), language-specific boundary checking, schema inspection, hygiene, reuse analysis, and code-surface diffs isolate behind `CanonTargetPlugin` + `TargetRegistry` (`src/core/target.ts`). Both codegen and static target analysis are pluggable, while live test execution (`canon test` and `canon task verify` repros) currently dispatches directly to the built-in TypeScript and Python runners (`isPythonTargetId`).

### Core (`src/core/`, `@laros/canon`)

Zero `node:*`, `Bun.*`, `typescript`, or target-runtime dependencies:
- **Frontend & Formatter**: UTF-8 lexer, `E108` case checker, recursive-descent parser, deterministic formatter (`canon fmt`), `.canon/task.canon` contract parser/formatter.
- **Static Verification**: 4-namespace cross-area resolver, `lub` + path flow narrowing, partial-order Hasse lattice validator (`E226`), `reads` DAG checker (`E229`), Symbolic Maranget pattern-matrix decision engine (`src/core/decision/maranget.ts`, handling $>1{,}000{,}000$-cell `Set<Enum>` domains via $m$-column Bool specialization, with grouped/bounded `E303` overlap witnesses), monomorphizer, and static Alloy-subset linter (`E404` / `W413`).
- **Core IR & Abstract Runtime**: Desugared IR (`src/core/ir/`), AST normalization (`alpha`), pure & action evaluator, compile-time `example` runner, dead-action BFS, structural diff (`diffPrograms` + `grid_flips`), task diff/reuse verification, and TOML config parser (`src/core/toml.ts`).

### TypeScript Target (`src/targets/ts/`, `@laros/canon/targets/ts`)

- **`tsOracleEmitter`**: Emits `<area>.oracle.gen.ts` (strict TypeScript passing `--noUnusedLocals` and `--noPropertyAccessFromIndexSignature`, `BigInt` arbitrary-precision `Int`, `<_canon` UTF-32 code-point ordering, past-temporal `once`/`historically` register banks, two-pass `@label` diagnoser, and `fast-check` arbitraries) plus `<gen_dir>/canon-binds.gen.ts` (`knip` dead-export integration).
- **Static Analyzer**: `ts.TypeChecker`-backed `owns code`, `owns enum`, `binds fn`, Zod/Standard Schema inspection (`E501`–`E513`), file-size caps (`W514`), rename-aware `code_surface` diff extraction, and $O(N)$ hash-bucketed exact-clone grouping emitting bounded representative `W515` diagnostics ($O(N + P)$ when enumerating $P$ raw similarity pairs).
- **Runner**: `fc.asyncModelRun` `SpecAdapter` runner, read-only & interleaved `query` probes, twin adapters, hydrated `[any]` step/non-step laws, witness replay (`E510` if missing `query()`/`hydrate()`), and `--concurrency` one-or-two-order linearizability checker.

### Python 3.12+ Target (`src/targets/python/`, `@laros/canon/targets/python`)

- **`pythonOracleEmitter`**: Emits standalone Python 3.12+ `<area>_oracle_gen.py` modules (frozen dataclasses, `Literal` enums/lattices, truncating `div_int`/`mod_int` matching Canon semantics, strict `canon_eq` distinguishing `bool` from `int`, transactional `refuse`, past-temporal registers, and `hypothesis` strategies + seeded LCG oracle samplers). Adds zero npm dependencies and drives an external Python `>= 3.12` executable (`[targets.python].python`, `CANON_PYTHON`, or `.venv`).
- **Static Analyzer**: Subprocess Python stdlib `ast` analyzer checking imports (`E504`, `E511`, `E512`), foreign enum `match` branching (`E505`), banned calls (`E513`), `binds fn` & Pydantic v2 / `Enum` schemas (`E501`, `E502`), file caps (`W514`), `must_reuse`, `code_surface`, and AST skeleton clones (`W515`).
- **Runner**: `SpecAdapter` (sync/async), `[pure]`/`[any]`/`[reachable]` Hypothesis runners, `binds schema`/`binds fn` verification, witness replay, and automatic greedy trace shrinking on `E506` mismatches.

### CLI (`src/cli/`, `@laros/canon/cli`)

- Node 22+ & Bun native CLI built on `node:util` `parseArgs` and `styleText` (`#!/usr/bin/env node`), zero `Bun.*` globals inside `src/`.
- OS atomic `mkdir` lockdir semaphore (`max_parallel_slots` with stale-PID cleanup), cached detached git-worktree `repro` runner (`.canon/cache/worktrees/<sha>`), and `PreToolUse` AST firewall (`canon hook pre-tool`).

---

## 3. Self-Dogfooding (`specs/*.canon`)

Canon specifies and tests its own compiler invariants inside [`specs/`](../specs):
- [`specs/canon_core.canon`](../specs/canon_core.canon): header token contract, identifier casing, finite decision diagnostics, emitter registry, `reads` / `imports only` policies.
- [`specs/canon_targets.canon`](../specs/canon_targets.canon): `owns` specificity, schema binding, boundary/hygiene grids.
- [`specs/canon_cli.canon`](../specs/canon_cli.canon): `fmt`, `diff`, lockdir concurrency, CLI workspace state machine.
- [`specs/canon_task.canon`](../specs/canon_task.canon): `.canon/task.canon` contracts, reuse gates, task lifecycle.

Self-dogfooding enforces `[hygiene] max_code_lines = 400` and `min_clone_nodes = 50` across all compiler modules in `src/`.

---

## 4. Dependency & Packaging Design

- **Lean Runtime Surface**: `package.json` depends solely on `fast-check` and `typescript@^5.8.0` (bundling TypeScript isolates Canon's static analyzer from projects on TypeScript 7 / `tsgo`). `@laros/canon/targets/python` requires zero npm packages.
- **Custom TOML & Workspace Walkers**: Keeping `src/core/toml.ts` preserves strict float-on-int rejection (`10.0` vs `10`) and zero TOML dependencies; `readdirSync` walkers in `src/cli/workspace.ts` prune `node_modules`/`.git`/`dist` in $O(1)$ consistently across Node 22+ and Bun.
- **No Parser-Generator or WASM Solver Bloat**: Hand-written recursive-descent parser and Maranget engine start instantaneously without `tree-sitter` or `z3-solver` WASM worker hangs.
