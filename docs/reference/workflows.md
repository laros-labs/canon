# Bounded Workflows

Orchestrate multi-step sequences of queries, external `port` operations, and transactional `action` commits using contextual `workflow` declarations that forbid direct state mutation, recursion, and hidden `ghost` leaks.

Actions run atomically inside a single transaction, and pure rules cannot touch I/O. A `workflow` fills the gap between them: it coordinates explicit `step` calls across queries, ports, and actions while keeping every side effect visible, typed, and verifiable under crash-stop recovery and stale-worker interleavings.

## Declaration Syntax

`workflow` is a contextual keyword (not reserved globally). A declaration follows the grammar:

```ebnf
WorkflowDecl ::= ["pub"] "workflow" SnakeIdent "(" [ParamList] ")" "->" Type
                 {"requires" Expr}
                 {"refuse" "when" Expr "with" Expr Rationale}
                 {"ensures" [SnakeIdent "=>"] Expr}
                 Rationale
                 "{" {WorkflowStmt} "}"

WorkflowStmt ::= "let" SnakeIdent [":" TypeExpr] "=" Expr
               | "step" [SnakeIdent "="] QualifiedName "(" [ArgList] ")"
               | "step" "sleep" "(" Expr ")"
               | "for" SnakeIdent "in" Expr "limit" Expr "{" {WorkflowStmt} "}"
               | "if" Expr "{" {WorkflowStmt} "}" ["else" "{" {WorkflowStmt} "}"]
               | "match" Expr "{" { "|" Pattern "=>" ("{" {WorkflowStmt} "}" | WorkflowStmt) } "}"
               | "return" Expr
```

### Example

```canon
canon 1.0

area checkout

state {
  balance: Int = 100,
  settled: Bool = false,
}

port Payments because "External payment gateway." {
  @idempotent op charge(amount: Int) -> Result<String, String> because "Charge customer idempotently."
}

query current_balance() -> Int because "Read available balance." {
  return state.balance
}

action record_settlement(amount: Int) -> Int because "Commit debit and mark settled." {
  requires state.balance >= amount
  state.balance := state.balance - amount
  state.settled := true
  return next(state.balance)
}

pub workflow capture_order(amount: Int) -> Int
  requires amount > 0
  refuse when amount > 10000 with "limit_exceeded" because "Reject charges above the daily cap."
  ensures remaining => remaining >= 0
  because "Read balance, charge via idempotent port, then commit local debit."
{
  step bal = current_balance()
  if bal >= amount {
    step rcpt = Payments.charge(amount)
    step after = record_settlement(amount)
    return after
  } else {
    return bal
  }
}
```

## Isolation Rules (`E822`, `E832`, `E320`)

The checker (`src/core/checker/workflow-check.ts`) enforces strict transaction-gap and call-graph isolation:

| Code   | Condition                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------- |
| `E822` | Direct state or entity mutation (`:=`, `create`, `destroy`) inside a `workflow`, or calling a `workflow` from an `action`, `effect`, `query`, `rule`, or `grid`. |
| `E832` | Self-recursive or mutually recursive `workflow` call graph, missing `return` path, unbound non-`Unit` `port`/`query`/sub-`workflow` `step` result, stepping a sub-workflow with `refuse when` clauses, or invalid `for ... limit` bound (must be a compile-time `Int` constant in `1..10000`). |
| `E320` | A `pub workflow` reads, branches on, or steps a private workflow depending on `ghost` state, fields, or rules. |

Use `action` steps to mutate state transactionally and keep `port` calls outside transactions.

## `WorkflowOutcome`

Workflow execution and generated runners return a four-branch discriminated outcome:

| Outcome             | When returned                                                                    |
| ------------------- | -------------------------------------------------------------------------------- |
| `ok`                | All `requires`, `refuse`, steps, and `ensures` checks succeeded with a value.   |
| `disabled`          | A workflow `requires` clause or called action precondition evaluated to `false`. |
| `refused`           | A `refuse when` clause matched or a called action refused with a typed error.    |
| `ensures_violation` | A postcondition in `ensures` failed on the returned value or post-state.         |

The pure Core simulator (`src/core/workflow/eval.ts`) also returns `error` on contract violations or unexpected runtime errors and `paused` internally during interleaving checks.

## Pure Core Simulator and Interleaving Verifiers

`src/core/workflow/` implements three pure verification entry points over Core IR (`IrWorkflow` / `IrWorkflowStmt`):

- **`executeWorkflow`** (`src/core/workflow/eval.ts`): executes `requires`, `refuse when`, `wf_let`, `wf_step_action` (via `runRuntimeAction`), `wf_step_query` (via `stepRuntimeQuery`), `wf_step_port` (with deterministic `(port, op, args)` receipt tracking and `requires`/`ensures` checks), `wf_step_sleep` (accumulating virtual `elapsedMs`), `wf_if`, `wf_match` (statement-level pattern matching where arms can run `step` and `return`), `wf_return`, and final `ensures`.
- **`verifyWorkflowCrashStop`** (`src/core/workflow/interleave.ts`): pauses immediately after each `wf_step_port` returns (before subsequent `action` steps commit), checks all area `invariant`s at the crash boundary (`crash_invariant_violation`), and replays recovery with persisted receipts to catch unsafe re-execution of non-`@idempotent` / non-`@read_only` port operations (`non_idempotent_retry`), `recovery_ensures_violation`, and `recovery_error`.
- **`verifyWorkflowStaleWorker`** (`src/core/workflow/interleave.ts`): pauses Worker A after each step (`query`, `action`, or `port`), runs Worker B to completion on the shared `RuntimeState`, resumes Worker A with its stale local bindings against Worker B's committed state, and reports `stale_invariant_violation`, `stale_ensures_violation`, or `stale_execution_error` with the minimal `A -> B -> A` interleaved trace.

`runAreaWorkflowVerification` (`src/cli/workflow-runner.ts`) wraps all three with deterministic fake port handlers and emits `E506` diagnostics for any violation discovered.

## Wave 3 & RC4 Workflow Expressiveness

- **Bounded `for` loops (`wf_for`)**: `for item in iter_expr limit BOUND { ... }` iterates `List<T>` in sequence or `Set<T>` in canonical `<_canon` order. `BOUND` must be a compile-time `Int` constant in `1..10000` (`E832`). At runtime, `len(iter_expr) > BOUND` fails closed (`E506`, never silently truncated). Loops do not guarantee a return (`stmtsAlwaysReturn == false`) and pause after every inner `step` across every iteration during crash-stop and stale-worker verification.
- **Acyclic sub-workflow steps (`wf_step_workflow`)**: `step r = sub_wf(...)` and cross-area `step r = other::sub_wf(...)` (requiring `reads`/`use` and `pub workflow` on cross-area callees) compose acyclic workflows on a shared execution stack. Callees must not declare `refuse when` clauses (`E832` — return `Result<Ok, Err>` instead), cycles fail with `E832`, and ghost taint propagates into `pub workflow` callers (`E320`). Generated `<Caller>Deps` merges transitive `ports`, `actions`, `queries`, and `sleep` dependencies.
- **Statement-level `match` (`wf_match`)**: branch directly on `Result`, `Option`, `enum`, or `union` step results without intermediate dummy `let` bindings; arms may run `step` calls and `return`.
- **Built-in `step sleep(ms)` (`wf_step_sleep`)**: records virtual elapsed time (`elapsedMs`) in Core verification and invokes optional `deps.sleep(ms)` in generated TS/JS/Python/Rust runners (only required on `<WorkflowPascal>Deps` when a workflow uses `step sleep`).
- **Parameterized `opaque type Name<T, ...>`**: `opaque type` declarations accept optional type parameters (`E204` on arity mismatch) and pass concrete instantiations (e.g. `Handle<String>`) through `port` operations and `workflow` signatures without exposing internals.

## Multi-Target Codegen Emitters

Dedicated workflow emitters generate typed runners across four languages:

| Target             | Emitter file                                | Generated artifact & surface                                                                       |
| ------------------ | ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| TypeScript         | `src/targets/ts/codegen/workflow-emit.ts`   | `<area>.workflows.canon.ts`: async `<WorkflowPascal>Deps` interface, `WorkflowOutcome<Ok, Err>`, `run<WorkflowPascal>(deps, input)`, imported area types & `CanonResult` |
| JavaScript         | `src/targets/ts/js-emit-helper.ts`          | `<area>.workflows.canon.js`: ESM + JSDoc runner transpiled from the TS workflow output (`allowJs`/`checkJs` clean) |
| Python 3.12+       | `src/targets/python/codegen/workflow-emit.ts` | `<area>_workflows_canon.py`: `Protocol` deps (`<WorkflowPascal>Deps`), outcome dataclasses, named types, `async def run_<workflow>(deps, ...)` |
| Rust Edition 2024  | `src/targets/rust/codegen/workflow-emit.ts` | `<area>.workflows.canon.rs`: `#![forbid(unsafe_code)]` `std`-only `WorkflowOutcome<Ok, Err>` (with `Display`/`Error`), `<WorkflowPascal>Deps` trait with tx hooks, `run_<workflow>` taking direct borrowed/`Copy` parameters |

Generated runners enforce `requires` (`disabled`), `refuse when` (`refused`), step-by-step execution (wrapping `wf_step_action` in transaction hooks on Rust while keeping queries and ports outside transactions), and runtime `ensures` validation. In TS and JS targets, `[codec] field_case = "camel"` applies to workflow `input` objects, and `pub workflow` callers (`run<PascalWf>`) plus their param/return/refuse types are recognized by `E518` (`unused_pub`).

## End-to-End Wiring

- **Code generation (`canon codegen`)**: When `app` emits a local area with one or more `workflow` blocks, `ts`, `js`, `python`, and `rust` automatically emit `<area>.workflows.canon.{ts,js,rs}` or `<area>_workflows_canon.py` alongside the area's `app` output. Areas without `workflow` blocks emit zero extra files.
- **Verification (`canon test` and `canon task verify`)**: Both commands automatically invoke `runAreaWorkflowVerification` (`src/cli/workflow-runner.ts`), running single-worker execution, crash-stop recovery checks, and 2-worker stale-worker (`A -> B -> A`) interleaving checks using type-aware fake port responses synthesized from `PortOpPlan`. Failures report as `E506` diagnostics.

## Related Documentation

- [Host Glue and Ports](./host-glue.md)
- [State and Laws](./state-and-laws.md)
- [Diagnostic Codes](./diagnostics.md)
- [Grammar](./grammar.md)
