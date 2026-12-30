# Spec Review Checklist

Review Canon 1.0 specifications for architectural hygiene, honest contract semantics, state-machine soundness, literate prose boundaries, bounded workflow isolation, solver proof honesty, and live binding fidelity.

Use this checklist for human spec PR reviews, automated review passes, or `canon docs --review` offline lookups.

## 0. Construct Selection & Modeling Rubric (When to Write What)

Choose the simplest construct that states the contract once, without duplicating lookup tables or hiding universal rules inside magic-number examples:

| What you are modeling | Use this | Do NOT use this |
| --- | --- | --- |
| Closed set of categories, subsets, or monotonic tiers | `enum`, `subset`, `partition`, or `lattice` | `String` codes or `Int` magic numbers |
| Finite multi-factor lookup / policy table (2–4 small columns) | `grid` (exhaustive & disjoint, `E301`–`E306`) | `if/else` chain, 5–7 `Bool` parameters, or row-by-row `example` |
| Pure computation, pipeline, or reusable per-item/per-route helper | `rule` (factor repeated pipelines into private helpers) | Copy-pasted `let a_x = ...; let b_x = ...;` semicolon walls |
| Audience-scoped projection / redaction / information flow | `[pub] view` + `declassify(...) because "..."` | Manual copy records or `if viewer == ...` inside `query` |
| Persistent mutable state, commands, reads, and always-true state rules | `state` + `action` + `query` + `invariant` | Pure `rule` with pre-computed `Bool` flags (`W538`) |
| Multi-step orchestration across queries, external I/O, and transactions | `port` + `[pub] workflow` (statement-level `match`, `step sleep(ms)`) | Dummy sentinel `let` matches or I/O inside `action` (`E822`) |
| Universal algebraic, ordering, tie-breaker, or boundary rule across all inputs | `law [pure]` (fuzzed by `fast-check`, proved by Z3 SMT) | Hardcoded `example` pairs with magic spans/numbers |
| Single-state invariant or cross-function rule over any valid hydrated state | `law [any]` | Enumerating states by hand |
| Multi-step history / reachable transition / live adapter fuzzing | `law [reachable]` (top-level `implies` or `where <guard>:`) | `implies` buried inside `let` (hides antecedent coverage) |
| Doc walkthrough (`@["..."]`), stateful trace, query replay, or bug `repro` | `example` (1–4 lines, named `let` bindings) | Grid row recitations or grab-bags of 10+ unrelated `expect`s |
| Internal rationale vs user-facing docs | `prose { ... }` (dev) vs `pub prose { ... }` (user, no private/ghost leaks) | Raw comments duplicating spec signatures |

### Hard Rules: `grid` vs `law` vs `example`

1. **`grid` states every finite row once.** Never copy every row of a `grid` into an `example` to "test" it. Add a `law [pure]` only if there is a cross-function invariant (for example, that tampered states always reject).
2. **`law [pure]` replaces magic-number `example` assertions.** Any ordering rule, tie-breaker, symmetry, idempotence, round-trip, or exemption (`a > b => cmp < 0`, `credential => not suppressed`) belongs in `for any ...:` so `fast-check` fuzzes it and Z3 can prove it over all inputs.
3. **`example` earns its keep in only three cases:**
   - A 1–4 line concrete walkthrough embedded in `prose {}` via `@["title"]`, using named `let` bindings so the reader sees *why* it passes.
   - A stateful multi-step trace (`given` + `step`) or deterministic `query` replay on a live adapter.
   - A minimal bug `repro` regression.

### High-Frequency Anti-Patterns & Rewrites

| Anti-pattern | Why it hurts | Rewrite |
| --- | --- | --- |
| **Grid-recitation `example`** (`expect f(a) == x` for every input of `f`) | Doubles maintenance, adds zero verification power | Delete it; `grid` already enforces exhaustiveness & disjointness |
| **Grab-bag `example`** (4 unrelated behaviors, magic `0..5` / `0..8` spans) | Hides the real rule and checks only 3 points | Split universal properties into `law [pure]`; keep at most one short named-`let` walkthrough |
| **Boolean-soup `grid`** (`f(has_a, has_b, clean_a, ok_a, surv_a, ok_b, surv_b)`) | 128-cell unreadable table, easy to swap positional `Bool`s | Classify each sub-domain into a 3–5 variant `enum` via a tiny helper `grid`, then write a 2D `grid(gen_fit, priv_fit)` |
| **Duplicated `let` semicolon wall** (`let init_a = ...; let init_b = ...;`) | Hard to read, obscures shared logic, ugly Markdown output | Extract a private `record` + helper `rule` parameterized by the distinguishing `enum`, formatted across lines |
| **Tautological `binds fn` `law`** (`expect fn(x) == fn(x)`) | Proves nothing | State the independent declarative spec rule/grid/postcondition and bind `fn` against it |
| **Cartesian `law` blowup (`W413`)** (`for any a: A, b: B, c: C, d: D:`) | Starves exploration and timeouts | Split into separate laws or dispatch over one scenario `enum` |
| **Pre-computed `Bool` inputs (`W538`)** (`has_cycle: Bool`, `is_valid: Bool`) | Hides real domain logic behind caller flags | Derive directly from state (`terminal(...)`, entity lookups) |
| **Buried `implies` inside `let` in `[reachable]` laws** | `unwrapTopImplies` misses it; breaks guard-hit coverage | Put `implies` at top level of `{ ... }` or use `for any ... where <guard>:` |
| **Dummy sentinel `let` matches in `workflow`** | Triples workflow size with fake `unknown` fallbacks | Use statement-level `match` (arms can `step` and `return`) and `step sleep(ms)` |

## 1. Architecture and Area Boundaries

- **One canonical owner per entity.** Define core entities (such as `Record`, `Claim`, `Account`) once in their owning area rather than duplicating shadow entities across multiple areas.
- **Split large areas with `fragment area`, not cross-area splits.** When an owning area nears the 400-line hygiene cap, split it into `fragment area <name>` files rather than inventing secondary areas that cannot mutate the owner's entities (`E216` / `E220`). Keep `area` headers, `reads`, `owns`, and `binds` in the primary file only.
- **Break `reads` cycles with stateless leaf type areas.** If area `a` needs pure types or rules from area `b` while `b` needs `reads a`, extract the shared pure types and rules into a stateless leaf area (for example `privacy_types`) so the `reads` graph stays an acyclic DAG.
- **Use thin sidecars for downstream per-entity state.** When a downstream area tracks its own state against `reads owner`, define a thin local entity referencing the foreign entity (`static target: OwnerEntity`) instead of cloning the owner's fields.
- **Keep specs pure and discrete.** Leave floating-point math, cryptographic bytes, regex/ICU internals, and IO behind `binds fn`, `port`, or a `SpecAdapter`, modeling their discrete domain contract in `.canon`.

## 2. Honest Contracts (Anti-Bluffing Checks)

- **Reject tautological `binds fn` laws.** A `law` that invokes a bound function and checks that the same bound function equals itself (or wraps `binds fn` inside a rule tested against itself) proves nothing. State the declarative rule, grid, or postcondition independently in `.canon`, and verify `binds fn` / `binds adapter` against it.
- **Reject pre-computed booleans that hide real logic (`W538`).** Flag inputs like `has_cycle: Bool` or `is_valid: Bool` on stateful decisions when the area already holds the state or graph needed to compute that condition. Stateful areas should derive the condition from real state (`terminal(...)`, entity lookups, or a stateful action + adapter probe).
- **Keep specs implementation-first, not bug-retrofitted.** Reject invariants or examples that codify incidental implementation quirks, leaky internal IDs, or exact error-message prose as domain law.
- **Audit diffs for weakened contracts.** Inspect `canon diff --strict` output for silent `grid_flips`, `wildcard_absorptions`, dropped `invariant` clauses, or relaxed `where` bounds.

## 3. Types, Refinements, and Domain Modeling

- **Make invalid states unrepresentable.** Prefer `enum`, numeric `enum Name: Int = | m = 64` (with `value_of` and `E334`–`E337`), `subset`, `partition`, `lattice`, tagged or named-field unions (`type U = a { x: T } | b`), `Bytes` with explicit `bytes_encoding`, `[pub] const` (`E231`), and refined aliases (`type Cents = Int where self >= 0`, `String(len: 1.., pattern: "...")`, `Decimal(P, S)`, `Interval<T>`) over unconstrained `Int` or `String` fields.
- **Reuse shapes with structural mixins (`...MixIn`).** Share repeated record, entity, or union-variant fields and their conjoined `where` predicates via mixins (`E331`–`E333`, `E420`) instead of copy-pasting fields across declarations.
- **Model catchall objects with `..rest: Map<K, V>(len: ...)`.** Use flat catchall fields for extensible JSON objects and check that fixed keys do not collide with `rest` keys. Under `--target json-schema` with `json_schema = "strict"`, verify every refinement lowers without residual `E338` errors.
- **Model monotonic floors with `lattice` and `join_over`.** Privacy tiers, severity levels, and permission floors belong in a `lattice` with `join_over` rather than manual integer comparisons.
- **Traverse alias/parent chains with `terminal`.** Use `terminal(x in start: step_expr)` for linked optional lookups with automatic cycle detection (`none` on cycle) instead of hand-unrolling fixed-hop `match` pyramids.
- **Pick tight `bound` values.** Keep `atom` and `entity` bounds small (typically 2–4) so exhaustive checks, Z3-BMC unrollings, and property runs stay fast without starving multi-entity scenarios (`bound 3` covers chains like `a -> b -> c` and cycles `c -> a`).
- **Enforce casing and reserved-word rules.** Types (`enum`, `lattice`, `record`, `type`, `atom`, `entity`, `subset`, `partition`, `view`, `mixin`) use `PascalCase`; areas, rules, grids, actions, workflows, fields, variants, and variables use `snake_case` (`E108`). Never name enum variants or bindings `ok` or `refuse` (`E104`).

## 4. Decisions, Rules, Views, and Grids

- **Prefer `grid` for multi-factor policy.** `grid` verifies exhaustiveness and disjointness statically (`E301`–`E306`).
- **Scrutinize wildcards and `otherwise` (`W307`).** Ensure every wildcard `_` or `otherwise` arm is intentional and narrow. If a new enum variant should force an explicit decision update later, enumerate variants explicitly instead of absorbing them into `otherwise`.
- **Use `by priority` only for genuinely ordered overlap.** Do not add `by priority` to a block rule solely to suppress overlap errors before checking whether its `when` guards ought to be disjoint.
- **Keep pure logic out of `query` and `action`.** Express pure computations as `rule` or `grid` so laws, invariants, views, and actions can compose them directly.
- **Audit `[pub] view` information flow (`E341`–`E343`, `E352`).** Verify every `declassify(...)` has a clear `because` justification, `redact` guards do not branch on dropped or redacted secrets, and `--solver z3` 2-safety checks pass without `E352`. See [Policy-Gated Views](./reference/views.md).

## 5. State, Actions, Invariants, and Bounded Workflows

- **Separate `requires` from `refuse when`.** Use `requires` for caller/state preconditions outside the domain, and `refuse when cond => Err` for expected business rejections that return `Result` errors and preserve state.
- **Verify `next(...)` in action returns (`W230`).** Any `return` expression reading a field modified earlier in the same action must wrap it in `next(...)` (for example `return next(state.n)`), otherwise it reads pre-state.
- **Verify state preservation on refusal.** Keep `refuse when` guards before state mutations so refused calls never leave partial updates behind.
- **Do not over-constrain `assume`.** Overly narrow `assume` blocks silently exclude valid reachable/hydrated states and hide bugs. Put guaranteed domain properties in `invariant` instead. See [State and Laws](./reference/state-and-laws.md).
- **Keep `ghost` state strictly non-interfering (`E320`).** `ghost` fields, `ghost var` state, `ghost rule` helpers, and `ghost { ... }` blocks may observe physical state and update ghost variables, but must never influence physical preconditions, refusals, mutations, return values, `pub view`, `pub prose`, or `pub workflow`.
- **Write structural `invariant` blocks.** Stateful areas should assert global invariants that must hold after every step (referential integrity, conservation, monotonicity, uniqueness), not only per-action return expectations.
- **Enforce bounded `workflow` isolation and control-flow discipline (`E822`, `E832`, `E320`).** Verify that `workflow` declarations delegate every state or entity mutation to `action` steps (no direct `:=`, `create`, or `destroy` — `E822`), are never invoked from `action`, `effect`, `query`, `rule`, or `grid` (`E822`), contain no recursive or mutually-recursive workflow call cycles (`E832`), return a value on every branch of non-`Unit` workflows (`E832`), explicitly bind `port` and `query` step results (`E832`), and never depend on `ghost` symbols in `pub workflow` (`E320`). See [Bounded Workflows](./reference/workflows.md).

## 6. Literate Prose and Documentation Boundaries

- **Keep `@[...]` and `@embed(...)` references valid (`E201`).** Confirm every `@[Symbol]`, `@[Owner.member]`, `@[area::Symbol]`, and `@["example title"]` reference inside `prose { ... }` or `pub prose { ... }` resolves cleanly in `canon check`.
- **Prevent private and ghost leaks in `pub prose` (`E320`, `E343`).** `pub prose` blocks render into public user-facing docs (`--target markdown --audience user|both`): they must never reference `ghost` symbols (`E320`), non-`pub` declarations, or private `state` fields (`E343`). Keep internal design notes in non-`pub` `prose { ... }` blocks. See [Literate Docs and Markdown](./reference/literate-and-markdown.md).

## 7. Laws, Examples, Solvers, and Exploration Health

- **Check for vacuity (`W406`) and filter starvation (`W309`).** Narrow input types with refined aliases or scenario enums instead of filtering wide `Int` ranges with sparse `where` guards or rare `a => b` implications.
- **Prevent Cartesian blowups (`W413`).** Avoid stacking 4+ unrelated quantified variables in one `law` (`for any a: A, b: B, c: C, d: D: ...`). Split independent checks into separate laws or dispatch over a single scenario `enum`.
- **Check solver proof honesty (`W308`, `W409`).** Under `--solver z3|auto`, treat `W308` (solver timeout) and `W409` (integer bitwidth saturation) as unproved obligations rather than passes, and distinguish unbounded `smt_unsat` proofs from finite-horizon `bounded` Z3-BMC proofs (which prove unreachability only up to the configured step and atom bounds). Always confirm witness replay succeeded before trusting a solver counterexample. See [Solvers and Z3](./reference/solvers-and-z3.md).
- **Match the law mode to the property:**
  - `[pure]` for stateless algebraic properties (idempotence, commutativity, monotonicity, round-trips).
  - `[any]` for invariants and rules evaluated from any hydrated valid state.
  - `[reachable]` for multi-step histories reachable from initial state and live stateful adapter fuzzing.
- **Verify `hydrate()` and cross-area `given` coverage.** For `reads` areas whose `[reachable]` laws depend on upstream state, implement `hydrate(state, handles)` so directed BFS can seed cross-area `given` states under `stateOrigin: "constructed"` and verify them live (use `canon test --coverage-report` to spot `budget_exhausted` obligations).
- **Keep `example` blocks grounded (`E205`, `W404`).** Use `example` for readable regression traces, deterministic query replay on stateful adapters, and bug `repro` steps. Only `action` and `query` calls use `step`; call pure `rule` and `grid` functions directly inside `expect` or `let`, and resolve any `--draft` statement holes (`W404`) before merging.

## 8. Live Bindings, Adapters, and Codecs

- **Bind production implementations.** Point `binds fn`, `binds schema`, and `binds adapter` at real modules rather than test-only mirrors of the oracle.
- **Separate adapter authoring from implementation under `canon task`.** Keep `SpecAdapter` files out of the implementation agent's `allow_code` scope so implementation edits cannot adjust `project()` to mask discrepancies. See [Task Workflow](./TASK_WORKFLOW.md).
- **Implement `project()` whenever possible.** Action return values alone miss silent state drift. `project()` compares real state against oracle state after every step and is required whenever a single step creates 2+ entities of one kind. See [Testing and Adapters](./TESTING_AND_ADAPTERS.md).
- **Enforce handle discipline (`E509` / `E510`).** Call `handles.created(kind, realId)` in exact creation order, and bind every local entity in `state.entities` during `hydrate` with `handles.bind(h, realId)`.
- **Verify explicit wire codecs and `exports = "pub_only"` surfaces.** Set `[codec]`, `area codec with { ... }`, or `binds ... with { ... }` explicitly (`int = "number"` for JSON/Python `int`, `field_case = "camel"` for camelCase JS/TS APIs, explicit `bytes_encoding` and `option` mode), verify cross-area imported types retain their expected codec, and watch for unused `pub` exports (`W518`/`E518`) plus inline duplicate `z.enum` / `*Wire` / `*Domain` literals (`W525`/`W526`). See [Wire Codecs](./reference/wire-codecs.md).

## 9. Hygiene, Provenance, and Diff Review

- **Write informative `because` rationales.** Each `because "..."` should document the domain rationale (and provenance tags such as `["ADR-012"]` when applicable) rather than restating the symbol name.
- **Enforce semantic hygiene, line, and clone ratchets (`W514` / `W515` / `W528`–`W538`).** Keep `.canon` specs and `SpecAdapter` files at or below 400 lines (`[hygiene] max_spec_lines` and `max_adapter_lines`), enable `[hygiene.specs] strictness = "strict"` and `[hygiene.code] strictness = "strict"` (or `"warn"` with a downward-only ratchet) for semantic checks across specs and TS/JS/Python/Rust code, and run `canon check --ratchet` in CI so size, duplicate AST skeletons, and semantic hygiene findings never regress. See [Spec Hygiene](./reference/spec-hygiene.md) and [Code Hygiene](./reference/code-hygiene.md).
- **Require clean formatting and clean verification gates.** Before approving, confirm all gates pass with no unexplained warnings (`W230`, `W307`, `W308`, `W309`, `W404`, `W406`, `W409`, `W413`, `W503`, `W514`, `W515`, `W518`, `W525`, `W526`, `W528`–`W538`; see [Diagnostic Codes](./reference/diagnostics.md), [Spec Hygiene](./reference/spec-hygiene.md), [Code Hygiene](./reference/code-hygiene.md), and [CLI and Manifest](./reference/cli-and-manifest.md)):

```bash
canon fmt --check
canon check --ratchet
canon test --coverage-report
canon diff --strict
```
