# Solvers and Z3

Escalate oversized decision grids, pure laws, guard reachability queries, and view non-interference checks from Canon's native evaluator to Z3 SMT and bounded model checking (Z3-BMC) through the pluggable `VerificationBackend` contract.

Canon runs its fast deterministic native verifier by default. When you opt into `--solver z3` or `--solver auto` (or configure `[verification] solver` in `canon.toml`), Canon dispatches eligible obligations to Z3 via a pure Core SMT-LIB2 layer (`src/core/smt/`) and independently replays every solver-returned witness against Canon's runtime evaluator before reporting a violation or coverage hit.

## Verification Backends

Every verification backend implements `VerificationBackend` (`src/core/verification/types.ts`) over four capability names:

| Capability       | Purpose                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| `check_decision` | Exhaustiveness, overlap, and dead-clause verification for grids and matches |
| `solve_guard`    | Satisfying concrete input witness for a law antecedent / `where` guard      |
| `prove_pure`     | Unbounded counterexample search or `smt_unsat` proof for `[pure]` laws      |
| `reach_trace`    | Multi-step bounded model checking (`ActionTraceWitness`) for stateful laws  |

- **Native backend (`native`)**: Default synchronous verifier. Enumerates finite products up to `MAX_PRODUCT_DOMAIN` (`65,536` tuples) and emits `E306` when a decision domain exceeds finite bounds.
- **Z3 backend (`z3`)**: Pure Core SMT-LIB2 encoder (`src/core/smt/`) wired over a host `SmtSolverExecutor` (`src/cli/z3-driver.ts`). Supports `check_decision`, `solve_guard`, `prove_pure`, and `reach_trace` (via Z3-BMC in `src/core/smt/bmc*.ts`).

## Configuration and CLI Flags

Configure solver selection and timeout budgets under `[verification]` in `canon.toml`:

```toml
[verification]
solver = "auto"         # "native" (default) | "z3" | "auto"
z3_timeout_ms = 5000    # per-check wall-clock timeout in milliseconds
z3_bin = "/usr/bin/z3"  # optional explicit path to native z3 binary
```

| Key / Flag                    | Default    | Effect                                                                           |
| ----------------------------- | ---------- | -------------------------------------------------------------------------------- |
| `[verification] solver`       | `"native"` | Default solver mode (`"native"`, `"z3"`, or `"auto"`).                           |
| `[verification] z3_timeout_ms`| `5000`     | Wall-clock timeout budget (ms) passed to native `z3` or WASM Z3.                 |
| `[verification] z3_bin`       | unset      | Optional explicit path to a native `z3` executable.                              |
| `CANON_Z3_BIN` (env var)      | unset      | Environment override checked before searching `PATH`.                            |
| `--solver <native\|z3\|auto>` | config     | Overrides `[verification] solver` on `canon check` and `canon test`.             |

```bash
# Check oversized decision grids and view 2-safety using Z3 if available
canon check --solver auto

# Explicitly request Z3 during testing and law obligation escalation
canon test --solver z3 --coverage-report
```

## Native Binary and `z3-solver` WASM Discovery

`detectZ3Executor` (`src/cli/z3-driver.ts`) probes executors in deterministic order:

1. Explicit `[verification] z3_bin`.
2. `CANON_Z3_BIN` environment variable.
3. `z3` executable on `PATH` (invoked as `z3 -smt2 -in` with strict timeout kills).
4. Optional `z3-solver` WASM package loaded via cached dynamic `import('z3-solver')`.

If no Z3 runtime is installed:

- Under `--solver auto`, Canon silently stays on the `native` backend.
- Under `--solver z3`, Canon prints a stderr unavailability warning and falls back to `native` without emitting a fake `W308` timeout diagnostic.

## Trust-Boundary Witness Replay and Proof Honesty

Canon never trusts raw solver claims directly. Every verdict passes through `src/core/verification/replay-*.ts` and the generated policy rules in `specs/canon_core/canon_verification_backend.canon`:

| `ProofStrength`       | Meaning                                                                  | Clears `E306`? |
| --------------------- | ------------------------------------------------------------------------ | -------------- |
| `exhaustive_finite`   | All domain combinations checked natively with zero skips                 | Yes            |
| `smt_unsat`           | Pure SMT encoding proved unsatisfiability without bounded truncation     | Yes            |
| `bounded`             | Bounded search (`steps`, `atoms`, `int_bits`) found no counterexample    | No             |

- **Witness replay:** Every `sat` model returned by Z3 is decoded into an `IrBindingWitness` or `ActionTraceWitness` and replayed through Canon's pure runtime evaluator (and live `SpecAdapter` check for `adapter_observed` obligations). Spurious witnesses are rejected.
- **Error-before-`sat` guard:** `parseZ3Output` rejects any `(error ...)` diagnostic emitted on stdout before accepting `sat`, `unsat`, or `unknown`.
- **Timeout classification:** Solver timeouts and `reason-unknown` values mentioning `timeout` or `canceled` map to `W308`, never to a false proof.

## Diagnostic Codes

| Code   | Meaning                                                                                               |
| ------ | ----------------------------------------------------------------------------------------------------- |
| `E302` | Confirmed uncovered decision case (grid, rule, or `match`).                                           |
| `E303` | Confirmed overlapping decision clauses.                                                               |
| `E306` | Decision domain could not be decided cleanly (preserved when proof strength is only `bounded`).       |
| `E352` | Two-safety non-interference violation on a `view` (two low-equivalent worlds produce different wire). |
| `E506` | Confirmed law counterexample or adapter mismatch during `canon test`.                                 |
| `W308` | Solver backend timed out before completing proof or search.                                           |
| `W409` | Solver backend integer bitwidth saturated.                                                            |

## Supported SMT Fragment and Z3-BMC Bounds

### Pure SMT-LIB2 Encoder (`src/core/smt/`)

Supported types and expressions:

- `Bool`, `Int` (with `min`/`max` refinements), `String` (core equality/length/prefix/suffix/contains/concat), `Decimal(P, S)` (scaled fixed-point `Int` with `|m| < 10^P` bounds), `Timestamp`, `Duration`.
- `Enum`, `Subset`, `Lattice` (including partial-order `leqMatrix` disjunctions), `Option<T>` (domain assertions guarded by `(=> isSome ...)`), `Interval<T>`, `Tuple`, `Record`, and `Set<FiniteEnum>`.
- Pure boolean/arithmetic/comparison operators (truncating-toward-zero `div`/`mod`), `if`, `let`, `match`, and bounded inlining of pure `rule`/`grid` callees without `skip when` clauses.
- Conditional sub-expressions never mutate global assertions: dynamic divisors without a non-zero refinement and dynamic `interval_of` bounds return `unsupported_fragment` rather than asserting global side conditions.

### Bounded Model Checker (`src/core/smt/bmc*.ts`)

For stateful `reach_trace` obligations, Z3-BMC unrolls transitions across iterative-deepening horizons `k = minSteps..maxSteps` (default `maxSteps = 12`) so the shortest reachable trace is found first:

- Tracks local state fields, read-only cross-area `reads` state fields (framed constant across steps), and bounded finite entity pools (`entity ... bound N` or `defaultAtoms`, default `4`) supporting `create`, `create ... when` (as `Option<Entity>`), `assign_entity`, `destroy`, and bounded `for_each`.
- Respects `requires`, `refuse when`, `let`, and `choose` (witnesses keyed by binder name with domain membership enforced), and rejects duplicate `assign_state`/`assign_entity` writes.
- Reports honest `{ tag: 'bounded', steps, atoms, int_bits: 0 }` on UNSAT across all horizons `0..maxSteps` — never `smt_unsat`.
- Dynamic `List`/`Map` mutations, `create_each`, `for_each_in`, `step`-quantified laws, and unsupported string regexes return `unknown('unsupported_fragment')`.

### View Two-Safety Verification (`E352`)

When `--solver z3` or `--solver auto` has a live Z3 executor during `canon check`, Canon runs `verifyView2SafetyWithSmt` (`src/core/smt/view-ni.ts`) on declared views lacking static `E352` errors. Two worlds agree on `keep` fields and authorized `redact` fields (`(=> (and g1 g2) (= f1 f2))`) without assuming `redact` guards themselves are non-secret, catching computed leaks that static taint alone cannot rule out. See [Policy-Gated Views](./views.md).

## Related Documentation

- [State and Laws](./state-and-laws.md)
- [Policy-Gated Views](./views.md)
- [Diagnostic Codes](./diagnostics.md)
- [CLI and Manifest](./cli-and-manifest.md)
