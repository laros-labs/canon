# Canon 0.9 Consolidation Baseline Record

**Base Commit:** `e9886a3402eed717f535b42c4612f09fddbb2e53` (`origin/main`)  
**Implementation Brief:** [docs/SEMANTIC_CONSOLIDATION.md](SEMANTIC_CONSOLIDATION.md)

## Runtime Versions

Measured on the T0 baseline host (`Linux 6.18.58.1-microsoft-standard-WSL2`):

- Node: `v24.21.0`
- Bun: `1.5.0`
- Python: `3.12.3` (repo-local `.venv/bin/python`, locked via `pyproject.toml` + `uv.lock`)
- `uv`: `0.13.17 (x86_64-unknown-linux-gnu)`
- `zod`: `4.6.7` (`^4.0.0` in `devDependencies` only; runtime `dependencies` remain `fast-check` `4.11.0`, `typescript` `5.9.3`)
- `pydantic` / `hypothesis` / `limits`: `pydantic 2.14.4`, `hypothesis 6.177.3`, `limits 5.8.0`

## Measured Command Matrix

| Command                                                | Status                        | Duration   | Notes                                                                                                                                                                                                                                                        |
| ------------------------------------------------------ | ----------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `bun run check:file-size --base HEAD`                  | pass (`rc=0`)                 | `31 ms`    | `0 changed src/**/*.ts file(s) <= 400 lines`                                                                                                                                                                                                                 |
| `bun run typecheck`                                    | pass (`rc=0`)                 | `173 ms`   | After fixing `stateOrigin` in `safety-f01-f05.ts` and removing stray `encoding` arg in `v09-audit2-wire.test.ts`                                                                                                                                             |
| `bun run lint`                                         | pass (`rc=0`)                 | `36 ms`    | Zero errors (349 lines of existing warnings/output logged)                                                                                                                                                                                                   |
| `bun run fmt:check`                                    | pre-existing fail (`rc=1`)    | `24 ms`    | 136 pre-existing unformatted legacy files; all 11 newly created T0 files pass `bun fmt --check`                                                                                                                                                              |
| `bun run build`                                        | pass (`rc=0`)                 | `5,505 ms` | Clean TypeScript build                                                                                                                                                                                                                                       |
| `bun run canon check`                                  | pass (`rc=0`)                 | `2,276 ms` | After moving baseline CLI from `scripts/run-consolidation-baseline.ts` to `tests/consolidation/run-baseline.ts` to satisfy `E512`                                                                                                                            |
| `bun run canon check --codegen`                        | pass (`rc=0`)                 | `445 ms`   | Clean                                                                                                                                                                                                                                                        |
| `node dist/cli/bin.js codegen --target ts-app --check` | pass (`rc=0`)                 | `446 ms`   | Up to date                                                                                                                                                                                                                                                   |
| `bun run consolidation:baseline`                       | pass (`rc=0`)                 | `7,406 ms` | `5/5` mutations caught; `20/20` findings reproduce red with passing controls; artifact `/tmp/canon-consolidation-artifacts/baseline-bundle.json`                                                                                                             |
| `npm pack --dry-run`                                   | pass (`rc=0`)                 | `6,864 ms` | `871 files`, `1.1 MB` packed / `5.2 MB` unpacked; no `zod`, `.venv`, `pyproject.toml`, `uv.lock`, or `tests/`                                                                                                                                                |
| `bun test --parallel --timeout 60000`                  | `557 pass, 2 skip, 1 timeout` | `103.68 s` | `560` tests across `73` files (`6,919` expect calls); both skips are opt-in `CANON_TEST_LIMITS=1` (`examples/python-limits`); 1 timeout `[P1-3]` in `tests/python-adversarial.test.ts` (`15s` per-test timeout under parallel load, passes solo in `3.88 s`) |

### `canon test --seed 41` Cold / Warm / Flag Matrix

| Command                                                                           | Status        | Duration    | Notes                                                                                                                        |
| --------------------------------------------------------------------------------- | ------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Cold (`rm -rf .canon/witnesses && bun run canon test --seed 41 --quiet-warnings`) | fail (`rc=1`) | `45,123 ms` | `E506`: `canon_typescript::live_ts_runner_cases_ok` falsified at `c = constrained_string_refinements_and_tsc` (B01 `TS2367`) |
| Warm (`bun run canon test --seed 41 --quiet-warnings`)                            | fail (`rc=1`) | `44,487 ms` | Identical `E506` failure                                                                                                     |
| Warm + `--coverage-report`                                                        | fail (`rc=1`) | `44,380 ms` | Identical `E506`; `11/16 covered` (`model_only: 7`, `adapter_observed: 4`), `5 unsupported`, `0 failed`                      |
| `--no-witness-cache`                                                              | fail (`rc=1`) | `44,814 ms` | Identical `E506` failure                                                                                                     |
| `--no-witness-cache --coverage-report`                                            | fail (`rc=1`) | `44,257 ms` | Identical `E506`; `5 unsupported`                                                                                            |

## Live F01–F19 + B01 Baseline Results

Executed via `bun run consolidation:baseline` (`tests/consolidation/run-baseline.ts`, artifact at `/tmp/canon-consolidation-artifacts/baseline-bundle.json`).
All 5/5 mutation checks (`reversed_enum_order`, `omitted_staged_write`, `suppressed_guard_hit`, `conflated_none_and_some_none`, `skipped_decimal_bounds_check`) were caught.

| ID  | Sev | Owner | Gates    | Control | BugObs | Accept | Observed Baseline Output (`e9886a3`)                                                                                                                              |
| --- | --- | ----- | -------- | ------- | ------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F01 | P0  | T3    | G3       | pass    | true   | false  | `core=1, ts-store=0, strippedBugEffects=0, ctrl(core/ts)=1/1`                                                                                                     |
| F02 | P0  | T2    | G2,G6    | pass    | true   | false  | `order1.ok=true(v=2), order2.ok=true(v=1), unknownRejected=true, ctrlOk=true`                                                                                     |
| F03 | P0  | T2    | G6       | pass    | true   | false  | `guardLost=ready, ctrl=ready`                                                                                                                                     |
| F04 | P0  | T3    | G5       | pass    | true   | false  | `fromInt1=ok(inDom=false), fromIntNeg1=ok(inDom=false), div1=ok(inDom=false), ctrl=true`                                                                          |
| F05 | P0  | T3    | G5       | pass    | true   | false  | `twelveNines=ok(inDom=false, val={"$decimal":{"mantissa":"108","scale":0}}), empty=true, single=true`                                                             |
| F06 | P1  | T5    | G3,G4    | pass    | true   | false  | `tscOk=false, named=null, namedErr="TypeError: undefined is not an object (evaluating '_m1.args[0]')", pos="bar"`                                                 |
| F07 | P1  | T5    | G3,G4    | pass    | true   | false  | `bugCompileOk=false, syntaxErr=true, ctrlCompileOk=true`                                                                                                          |
| F08 | P1  | T5    | G3       | pass    | true   | false  | `ts(tscOk=false, err=true), py(compileOk=true, err="NameError: name 'v_picked' is not defined"), ctrl(ts=7, py=7)`                                                |
| F09 | P1  | T5    | G3,G4    | pass    | true   | false  | `direct=["z_first","a_second"], converted=["a_second","z_first"], ctrl=["a_first","z_second"]`                                                                    |
| F10 | P1  | T2    | G2,G5,G6 | pass    | true   | false  | `echoDb="Rec#1", ctrl="hello"`                                                                                                                                    |
| F11 | P1  | T4    | G5       | pass    | true   | false  | `control=ok; ts_iso=[accepted]; dec_num=[accepted]`                                                                                                               |
| F12 | P1  | T4    | G5       | pass    | true   | false  | `control=ok; renamedCodecBug=true (tsc=true ok=false readsArgs=true err=undefined is not an object (evaluating '_a[0]')); e315=[missing]`                         |
| F13 | P1  | T4    | G5       | pass    | true   | false  | `control=ok; bug=tscOk=false rtOk=true f13_bug.zod.canon.ts(37,163): error TS1354: 'readonly' type modifier is only permitted on array and tuple literal types.`  |
| F14 | P1  | T4    | G5       | pass    | true   | false  | `ctrlSize=2 dupAccepted=true dupSize=1 dupVal=2`                                                                                                                  |
| F15 | P1  | T4    | G7       | pass    | true   | false  | `control=ok(3); failures=ts-zod/ts-app/py-pydantic all throw Unsupported default call expression "len"`                                                           |
| F16 | P1  | T4    | G5       | pass    | true   | false  | `control=ok; bug=tsc=true PT2H..PT10H=false PT10H..PT2H=true hasLexCmp=true`                                                                                      |
| F17 | P1  | T4    | G5       | pass    | true   | false  | `ctrl=ok mixed=TypeError: can't compare offset-naive and offset-aware datetimes`                                                                                  |
| F18 | P1  | T2    | G1,G6    | pass    | true   | false  | `ctrlStatus=covered mutatedStatus=failed staleInvalidated=0 diags=[E506]`                                                                                         |
| F19 | P1  | T3    | G5       | pass    | true   | false  | `control=ok; bugChecker=[accepted] tscOk=false f19_bug.oracle.ts(298,113): error TS2345: Argument of type 'Role' is not assignable to parameter of type 'Admin'.` |
| B01 | P1  | T1a   | G5       | pass    | true   | false  | `control=ok; bug=tscOk=false hasTS2367=true b01_bug.oracle.ts(245,95): error TS2367: types '"a"' and '"b"' have no overlap.`                                      |

---

## TS2367 Isolation (B01)

- **Owner Track:** `T1a` (fix widening in `expr-binary.ts` as part of shared TS backend; aligns with `T3` execution semantics)
- **Reproducer Location:** `tests/dogfood-adapters/targets-runner-p1-binds.ts:30-60` (`constrained_string_refinements_and_tsc`)
- **Minimal Spec:**
  ```canon
  type ImpossibleCode = String where self == "a" and self == "b"
  ```
- **Emitter Site (`src/targets/ts/codegen/types-state.ts:53`):**
  ```ts
  export function wf_ImpossibleCode(v_self: ImpossibleCode): boolean { return ${pred}; }
  ```
- **Emitted Code:**
  ```ts
  export function wf_ImpossibleCode(v_self: ImpossibleCode): boolean {
    return v_self === 'a' && v_self === 'b';
  }
  ```
- **Root Cause (`src/targets/ts/codegen/expr-binary.ts:102-104`):**
  ```ts
  const needsStringWiden =
    lu.kind === 'subset' || ru.kind === 'subset' || (expr.left.kind === 'ctor_ref' && expr.right.kind === 'ctor_ref');
  const lhs = needsStringWiden ? `(${l} as string)` : l;
  ```
  When TypeScript evaluates `v_self === "a" && v_self === "b"`, control-flow analysis narrows `v_self` to the literal type `"a"` on the right-hand side of `&&` and rejects the second comparison with `TS2367` (no overlap between `"a"` and `"b"`). `needsStringWiden` only widens `subset` and `ctor_ref == ctor_ref`, not string literal equality chaining.
- **Why Random Runs Miss It:** `fc_runs = 30` does not deterministically hit member 0 of `TsRunnerCase` (`constrained_string_refinements_and_tsc`), whereas `--seed 41` selects member 0 and triggers `runStrictTscCheck` failure.

---

## Duplicate Semantic Decision Inventory

Read-only scan across `src/core/`, `src/targets/ts/`, and `src/targets/python/`:

| #   | Semantic Decision                                                        | Current Locations                                                                                                                                                                                                                                                                                                                                           | Target Shared Owner                                        | Track   |
| --- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ------- |
| 1   | Equality & ordering (`compareCodePoints`, enum ordinals, `to_list(Set)`) | `src/core/tokens.ts`, `src/core/eval/builtins-v06.ts`, `src/core/ir/canonical.ts`, `src/targets/ts/codegen/preamble-compare.ts`, `src/targets/ts/codegen/expr-binary.ts`, `src/targets/ts/codegen/types-state.ts`, `src/targets/python/codegen/preamble.ts`, `src/targets/python/codegen/types-state.ts`                                                    | Core canonical compare (`lowerExecution`)                  | T3      |
| 2   | Closed default evaluation                                                | `src/core/eval/ir-exec.ts`, `src/targets/ts/codegen/types-state.ts`, `src/targets/ts/codegen/app-contracts.ts`, `src/targets/python/codegen/types-state.ts`, `src/targets/python/codegen/app-contracts.ts`                                                                                                                                                  | Core default evaluator (`lowerExecution`)                  | T3      |
| 3   | Tagged/untagged union discriminator & payload field resolution           | `src/core/config-codec.ts`, `src/core/checker/untagged-disjoint.ts`, `src/targets/ts/codegen/app-codec-wire.ts`, `src/targets/ts/codegen/app-codec-decls.ts`, `src/targets/ts/codec-marshal.ts`, `src/targets/python/codegen/app-codec-unions.ts`, `src/targets/python/codegen/app-codec-decls.ts`                                                          | `resolveWirePlan`                                          | T3      |
| 4   | Wire codec precedence & collision/disjointness checks                    | `src/core/canon_core.rules.canon.ts`, `src/core/checker/untagged-disjoint.ts`, `src/core/config-codec.ts`, `src/targets/ts/codegen/app-codec-wire.ts`, `src/targets/ts/codegen/zod-types.ts`, `src/targets/python/codegen/app-codec.ts`, `src/targets/python/codegen/pydantic-types.ts`                                                                     | `resolveWirePlan`                                          | T3      |
| 5   | Decimal arithmetic, rounding, and overflow                               | `src/core/checker/decimal-check.ts`, `src/core/eval/eval-v09.ts`, `src/targets/ts/codegen/runtime-v09.ts`, `src/targets/ts/codegen/expr-v09.ts`, `src/targets/python/codegen/runtime-v09.ts`, `src/targets/python/codegen/expr-v09.ts`                                                                                                                      | Core decimal semantics (`validatePlan` / `lowerExecution`) | T2 / T3 |
| 6   | Temporal ISO parsing & offset validation                                 | `src/targets/ts/codegen/runtime-v09.ts`, `src/targets/ts/codegen/zod-v09.ts`, `src/targets/ts/codec-marshal.ts`, `src/targets/python/codegen/runtime-v09.ts`, `src/targets/python/codegen/pydantic-v09.ts`, `src/targets/python/codegen/app-codec.ts`                                                                                                       | `validatePlan`                                             | T3      |
| 7   | Pattern projection & set matching                                        | `src/core/eval/patterns.ts`, `src/targets/ts/codegen/patterns.ts`, `src/targets/ts/codegen/expr-match.ts`, `src/targets/python/codegen/patterns-rules.ts`                                                                                                                                                                                                   | `lowerExecution`                                           | T3      |
| 8   | StorePort write staging / RYOW / uniqueness / `choose`                   | `src/core/eval/ir-query.ts`, `src/core/checker/store-plan.ts`, `src/targets/ts/codegen/store-commands.ts`, `src/targets/ts/codegen/store-inmemory.ts`, `src/targets/ts/codegen/store-batch-emit.ts`, `src/targets/python/codegen/store-commands.ts`, `src/targets/python/codegen/store-commands-runtime.ts`, `src/targets/python/codegen/store-inmemory.ts` | `planTransaction`                                          | T3 / T4 |
| 9   | Witness decoding & coverage accounting                                   | `src/core/runtime/coverage-witness.ts`, `src/core/adapter-step.ts`, `src/targets/ts/law-obligations-runner.ts`, `src/targets/ts/runner-utils.ts`, `src/targets/ts/adapter-codec.ts`, `src/targets/python/py-witness-out.ts`, `src/targets/python/py-runner-witness.ts`                                                                                      | `decodeWitness`                                            | T2 / T4 |

---

## 67-File >400-Line Backlog Inventory (`e9886a3`)

Measured with:
`find src -name '*.ts' -exec wc -l {} + | awk '$2!="total" && $1>400 { printf "%4d %s\n", $1, $2 }' | sort -rn`

|   # | Lines | File                                                   | Classification                                                              |
| --: | ----: | ------------------------------------------------------ | --------------------------------------------------------------------------- |
|   1 |   595 | `src/targets/ts/codegen/app-codec-wire.ts`             | Refactored/replaced during T3/T5 (`resolveWirePlan`, `compileTsFamily`)     |
|   2 |   593 | `src/core/ir/types.ts`                                 | Refactored/replaced during T2/T3 (shared IR lowering)                       |
|   3 |   592 | `src/targets/ts/codegen/app-codec-decls.ts`            | Refactored/replaced during T3/T5 (`resolveWirePlan`, `compileTsFamily`)     |
|   4 |   592 | `src/targets/ts/codec-marshal.ts`                      | Refactored/replaced during T3/T5 (`resolveWirePlan`, `validatePlan`)        |
|   5 |   591 | `src/cli/task-repro-python.ts`                         | Untouched legacy cleanup backlog                                            |
|   6 |   590 | `src/targets/python/codegen/pydantic-types.ts`         | Refactored/replaced during T3/T5 (`compilePythonFamily`)                    |
|   7 |   586 | `src/targets/ts/codegen/store-types.ts`                | Refactored/replaced during T4/T5 (`planTransaction`, `compileTsFamily`)     |
|   8 |   586 | `src/core/task/repro.ts`                               | Untouched legacy cleanup backlog                                            |
|   9 |   574 | `src/targets/python/codegen/store-commands.ts`         | Refactored/replaced during T4/T5 (`planTransaction`, `compilePythonFamily`) |
|  10 |   572 | `src/targets/ts/law-search.ts`                         | Untouched legacy cleanup backlog                                            |
|  11 |   572 | `src/core/config-codec.ts`                             | Refactored/replaced during T3 (`resolveWirePlan`)                           |
|  12 |   571 | `src/targets/python/codegen/pydantic-refinements.ts`   | Refactored/replaced during T3/T5 (`validatePlan`, `compilePythonFamily`)    |
|  13 |   567 | `src/targets/python/codegen/app-codec.ts`              | Refactored/replaced during T3/T5 (`resolveWirePlan`, `compilePythonFamily`) |
|  14 |   565 | `src/targets/ts/zod-emitter.ts`                        | Refactored/replaced during T5 (`compileTsFamily`)                           |
|  15 |   550 | `src/core/ir/lower-expr.ts`                            | Refactored/replaced during T2/T3 (`lowerExecution`)                         |
|  16 |   539 | `src/targets/ts/contract-dupes-v09.ts`                 | Untouched legacy cleanup backlog                                            |
|  17 |   535 | `src/targets/python/codegen/actions.ts`                | Refactored/replaced during T3/T5 (`lowerExecution`, `compilePythonFamily`)  |
|  18 |   535 | `src/core/runtime/example-laws.ts`                     | Untouched legacy cleanup backlog                                            |
|  19 |   534 | `src/targets/ts/codegen/runtime-v09.ts`                | Refactored/replaced during T3/T5 (`validatePlan`, `compileTsFamily`)        |
|  20 |   528 | `src/targets/ts/codegen/zod-types.ts`                  | Refactored/replaced during T3/T5 (`compileTsFamily`)                        |
|  21 |   526 | `src/targets/python/codegen/types-state.ts`            | Refactored/replaced during T3/T5 (`lowerExecution`, `compilePythonFamily`)  |
|  22 |   511 | `src/core/runtime/coverage-witness.ts`                 | Refactored/replaced during T2/T4 (`decodeWitness`, G2)                      |
|  23 |   504 | `src/targets/python/codegen/pydantic-v09.ts`           | Refactored/replaced during T3/T5 (`validatePlan`, `compilePythonFamily`)    |
|  24 |   504 | `src/targets/python/codegen/laws-strategies.ts`        | Refactored/replaced during T4/T5 (`decodeWitness`, `compilePythonFamily`)   |
|  25 |   503 | `src/targets/python/codegen/adapter-factory.ts`        | Refactored/replaced during T5 (`compilePythonFamily`)                       |
|  26 |   499 | `src/targets/python/codegen/patterns-rules.ts`         | Refactored/replaced during T3/T5 (`lowerExecution`, `compilePythonFamily`)  |
|  27 |   496 | `src/targets/ts/law-runners-hyper.ts`                  | Untouched legacy cleanup backlog                                            |
|  28 |   491 | `src/core/runtime/examples.ts`                         | Untouched legacy cleanup backlog                                            |
|  29 |   486 | `src/core/ir/lower-actions.ts`                         | Refactored/replaced during T2/T3 (`lowerExecution`)                         |
|  30 |   480 | `src/core/runtime/dead-actions.ts`                     | Untouched legacy cleanup backlog                                            |
|  31 |   478 | `src/core/checker/actions.ts`                          | Refactored/replaced during T2/T3 (ghost/decimal/action checks)              |
|  32 |   476 | `src/core/ir/skeleton.ts`                              | Untouched legacy cleanup backlog                                            |
|  33 |   475 | `src/targets/ts/law-obligations-runner.ts`             | Refactored/replaced during T2/T4 (`decodeWitness`, G2)                      |
|  34 |   474 | `src/targets/ts/codegen/types-state.ts`                | Refactored/replaced during T1a/T3/T5 (`lowerExecution`, `compileTsFamily`)  |
|  35 |   472 | `src/core/parser/decls-types.ts`                       | Untouched legacy cleanup backlog                                            |
|  36 |   464 | `src/core/eval/ir-exec.ts`                             | Refactored/replaced during T2/T3 (`lowerExecution`)                         |
|  37 |   460 | `src/targets/python/codegen/store-commands-runtime.ts` | Refactored/replaced during T4/T5 (`planTransaction`, `compilePythonFamily`) |
|  38 |   459 | `src/targets/ts/zod-deep.ts`                           | Refactored/replaced during T5 (`compileTsFamily`)                           |
|  39 |   456 | `src/targets/ts/codegen/adapter-factory.ts`            | Refactored/replaced during T5 (`compileTsFamily`)                           |
|  40 |   454 | `src/targets/ts/codegen/store-commands.ts`             | Refactored/replaced during T4/T5 (`planTransaction`, `compileTsFamily`)     |
|  41 |   453 | `src/targets/python/codegen/runtime-v09.ts`            | Refactored/replaced during T3/T5 (`validatePlan`, `compilePythonFamily`)    |
|  42 |   448 | `src/core/checker/ghost-taint.ts`                      | Refactored/replaced during T2 (F01 ghost effects)                           |
|  43 |   447 | `src/targets/ts/test-runner.ts`                        | Refactored/replaced during T1/T4 (shared observation runner)                |
|  44 |   445 | `src/targets/ts/law-runners.ts`                        | Untouched legacy cleanup backlog                                            |
|  45 |   445 | `src/core/ir/strip-ghost.ts`                           | Refactored/replaced during T2 (F01 ghost effects)                           |
|  46 |   444 | `src/core/checker/decimal-check.ts`                    | Refactored/replaced during T2 (F05 decimal fold `E329`)                     |
|  47 |   443 | `src/targets/ts/codegen/store-batch-emit.ts`           | Refactored/replaced during T4/T5 (`planTransaction`, `compileTsFamily`)     |
|  48 |   439 | `src/core/config-codegen-schemas.ts`                   | Refactored/replaced during T5 (Option A target surface)                     |
|  49 |   436 | `src/targets/ts/codegen/app-contracts.ts`              | Refactored/replaced during T3/T5 (`lowerExecution`, `compileTsFamily`)      |
|  50 |   435 | `src/core/task/parser-blocks.ts`                       | Untouched legacy cleanup backlog                                            |
|  51 |   431 | `src/cli/task-verify.ts`                               | Untouched legacy cleanup backlog                                            |
|  52 |   430 | `src/targets/ts/codegen/store-combinators-emit.ts`     | Refactored/replaced during T4/T5 (`planTransaction`, `compileTsFamily`)     |
|  53 |   430 | `src/core/expr/records.ts`                             | Untouched legacy cleanup backlog                                            |
|  54 |   430 | `src/core/checker/untagged-disjoint.ts`                | Refactored/replaced during T3 (`resolveWirePlan`)                           |
|  55 |   427 | `src/targets/ts/codegen/store-inmemory.ts`             | Refactored/replaced during T4/T5 (`planTransaction`, `compileTsFamily`)     |
|  56 |   427 | `src/targets/python/codegen/store-inmemory.ts`         | Refactored/replaced during T4/T5 (`planTransaction`, `compilePythonFamily`) |
|  57 |   424 | `src/cli/cmd-codegen.ts`                               | Refactored/replaced during T5 (Option A target surface)                     |
|  58 |   421 | `src/targets/python/codegen/context.ts`                | Refactored/replaced during T5 (`compilePythonFamily`)                       |
|  59 |   419 | `src/core/types-core.ts`                               | Untouched legacy cleanup backlog                                            |
|  60 |   413 | `src/targets/python/codegen/store-types.ts`            | Refactored/replaced during T4/T5 (`planTransaction`, `compilePythonFamily`) |
|  61 |   411 | `src/targets/ts/protocol-adapter.ts`                   | Untouched legacy cleanup backlog                                            |
|  62 |   411 | `src/targets/ts/codegen/preamble.ts`                   | Refactored/replaced during T3/T5 (`lowerExecution`, `compileTsFamily`)      |
|  63 |   410 | `src/targets/ts/codegen/app-modular-prune.ts`          | Refactored/replaced during T5 (`compileTsFamily`)                           |
|  64 |   406 | `src/core/config.ts`                                   | Refactored/replaced during T5 (Option A target surface)                     |
|  65 |   404 | `src/core/hook-blind.ts`                               | Untouched legacy cleanup backlog                                            |
|  66 |   403 | `src/cli/test-selection.ts`                            | Untouched legacy cleanup backlog                                            |
|  67 |   403 | `src/cli/check-cache.ts`                               | Refactored/replaced during T2 (F03 cache invariance, G1)                    |

**Summary:** 49 files naturally refactored/replaced during T1–T5; 18 untouched legacy cleanup backlog files to split in a separate cleanup track before tightening `canon.toml` to `max_code_lines = 400`.
