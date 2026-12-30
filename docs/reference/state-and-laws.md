# State and Laws

Canon models transitions over bounded entity pools and checks properties of values, snapshots, and traces.

## State model

An `atom` is a static value with a bounded universe. An `entity` has a live instance set and can have mutable `var` fields. Fields are static by default. Entities can declare `key`, `index`, `unique`, and `acyclic` constraints enforced across Core, TypeScript `StorePort`, and Python `StorePort` twins (use `scan_all` for bounded pool scans and `next_seq` for monotonic integer sequences). Singleton `state` fields have explicit initial values. An `assume` constrains the area's static world, and an `invariant` states a condition expected to hold in reachable state.

### Ghost state and non-interference

Use `ghost` fields on entities, `ghost var` singleton state fields, `ghost rule` helpers, and `ghost { ... }` blocks inside actions to express specification-only observability (such as audit histories, logical timestamps, or monotonic counters) that does not exist in physical database schemas. Canon enforces strict non-interference (`E320`): physical preconditions, refusals, mutations, and return expressions cannot read `ghost` values. Generated `app` and `store` modules strip ghost state, while `create<Area>SpecAdapter` exposes `GhostWitnesses<Driver, RawAudit>` so live adapters can project ghost fields from real driver state and handles.

Use `reads` to include read-only snapshots from another area. Examples can seed imported atoms and entities, as well as local or imported scalar/collection state fields, through `given` statements (including `given g: upstream::Gate { ready: true }`, qualified `given g = create upstream::Gate { ready: true }`, `given state.next_seq = 2`, and `given upstream::state.flag = true`). Entity references in state must resolve to live instances.

## Action execution

1. Evaluate `requires` in the pre-state. A failed requirement disables the action.
2. Run `let`, `check`, and `refuse when` in source order. Allocations are tentative. The first matching refusal discards them and returns an error with the original state. `choose` evaluates candidates in canonical deterministic order across Core, TypeScript, and Python (first valid match in sorted domain order, or disabled when no valid candidate exists).
3. Check capacity for any tentative allocations. In bounded runs, exceeding the entity bound disables the action at this point, after refusals have been handled.
4. Commit creations, updates, and destruction together. Effect expressions read the pre-state and earlier bindings. Unassigned fields keep their values. Writing the same location twice is an error.
5. Evaluate the return expression. Ordinary reads use the pre-state. Use `next(expr)` to read committed state, such as `return next(state.total)`.

Entity fields may declare a default with `= expression` for either `static` or `var` fields. `create` and `create_each` use it only when the field is omitted; explicit values, including `none` and empty collections, take precedence. Fields without defaults remain required, including optional fields. Defaults must be closed, deterministic expressions: they cannot read state, use caller variables, or call external bindings. Pure rules on constants are allowed. Defaults are checked even if no creation uses them, and each creation evaluates its own value. Projection and hydration still require the declared entity fields.

`create_each` iterates lists in index order and sets in canonical order. It returns a list of newly created handles for a list input or a map from input values to handles for a set input. Use `terminal(x in start: step_expr)` (`Option<T>`) to follow option-returning steps until termination or cycle (`none`), and `join_over(x in iter: expr)` to compute lattice joins over finite sets or lists (returning lattice bottom when empty).

## Queries and environment actions

A `query` supports requirements, checks, local bindings, refusals, and return values. A query call preserves state. Use an `env action` for harness-controlled transitions such as advancing a synthetic clock. Adapter-backed runs support environment actions when the adapter advertises `supportsEnvActions`.

## Law modes and coverage honesty

| Mode          | Checks                                                                                 |
| ------------- | -------------------------------------------------------------------------------------- |
| `[pure]`      | Properties of value inputs and pure computations                                       |
| `[any]`       | Properties of sampled state snapshots or corresponding steps from those snapshots      |
| `[reachable]` | Properties along generated traces, including step outcomes and past temporal operators |

Use `at(snapshot, expr)` to evaluate reads against a named snapshot. In a step law, `next(expr)` reads the post-state. `once` and `historically` include the current state. An `on @tag` target applies a law to tagged actions or queries with compatible parameter prefixes.

Canon reports law verification honestly per obligation (`model_only` vs `adapter_observed` when running `canon test --coverage-report`), never treating vacuous non-hits or exhausted budgets as passing:

- **`covered`**: requires positive guard-hit evidence plus a shrunk, minimality-verified witness (cached under `--witness-cache` unless `--no-witness-cache` is passed).
- **`failed`**: a witness falsified the law or diverged on a bound adapter.
- **`budget_exhausted`**: no qualifying witness was found within the configured BFS depth/node or sampling budget.
- **`unsupported`** / **`missing_adapter_capability`**: the law uses an unsupported construct or targets an adapter lacking required `hydrate`/`project` hooks.

For `[reachable]` laws, directed BFS searches from `s0` first (`stateOrigin: "reached"`), replaying `init()`-rooted `example` prefixes when an adapter lacks `hydrate()`. When `hydrate()` is supported (or an area declares `reads` dependencies), `given`-seeded custom-setup example states and sampled imported worlds are searched strictly under `stateOrigin: "constructed"` so unreachable `given` scenarios never impersonate `s0`-reachable coverage.

For adapter-targeted snapshot laws, implement `hydrate` and `project`. Step laws require `hydrate` and can also require `project` when they read post-state. On stateful `live_*` adapters across TypeScript, Python, and Rust, Canon records `query` steps in `example` blocks into deterministic `queryReplayPlans` and schedules uncovered queries round-robin (`src/core/query-schedule.ts`) so large query surfaces are probed at least once even at low `--runs` budgets. See [Testing and Adapters](../TESTING_AND_ADAPTERS.md) and [Solvers and Z3](./solvers-and-z3.md).

See [Language Grammar](./grammar.md#state-actions-checks-and-queries).

## Bound law input products

Canon warns with `W413` when independent quantifier groups produce more than 256 combinations or a finite Cartesian domain contains more than 1,024 tuples. TypeScript law evaluation can switch to joint sampling for large finite products. Split independent properties into separate laws, or enumerate related scenarios in a single case enum.

```canon
canon 1.0

area support_tiers

enum Plan = free | pro | enterprise

enum SupportTier = community | priority | dedicated

enum SupportedPlanCase = free_community | pro_community | pro_priority | enterprise_dedicated

rule plan_for_case(c: SupportedPlanCase) -> Plan
  because "Maps each valid support bundle to its billing plan."
  = match c {
    | free_community => free
    | pro_community => pro
    | pro_priority => pro
    | enterprise_dedicated => enterprise
  }

rule tier_for_case(c: SupportedPlanCase) -> SupportTier
  because "Maps each valid support bundle to its support tier."
  = match c {
    | free_community => community
    | pro_community => community
    | pro_priority => priority
    | enterprise_dedicated => dedicated
  }

grid tier_included(plan: Plan, tier: SupportTier) -> Bool
  because "Each billing plan includes only its supported response tiers."
{
  | plan       | tier      | => included |
  | free       | community | => true     |
  | free       | priority  | => false    |
  | free       | dedicated | => false    |
  | pro        | community | => true     |
  | pro        | priority  | => true     |
  | pro        | dedicated | => false    |
  | enterprise | _         | => true     |
}

law supported_cases_included [pure]
  because "Every supported bundle pairs a plan with an included support tier."
{
  for any c: SupportedPlanCase:
    tier_included(plan_for_case(c), tier_for_case(c))
}
```
