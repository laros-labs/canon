# State and Laws

Canon models transitions over bounded entity pools and checks properties of values, snapshots, and traces.

## State model

An `atom` is a static value with a bounded universe. An `entity` has a live instance set and can have mutable `var` fields. Fields are static by default. Singleton `state` fields have explicit initial values. An `assume` constrains the area's static world, and an `invariant` states a condition expected to hold in reachable state.

Use `reads` to include read-only snapshots from another area. Examples can seed imported atoms and entities through `given` statements. Entity references in state must resolve to live instances.

## Action execution

1. Evaluate `requires` in the pre-state. A failed requirement disables the action.
2. Run `let`, `check`, and `refuse when` in source order. Allocations are tentative. The first matching refusal discards them and returns an error with the original state. A `choose` with no valid candidates disables the action.
3. Check capacity for any tentative allocations. In bounded runs, exceeding the entity bound disables the action at this point, after refusals have been handled.
4. Commit creations, updates, and destruction together. Effect expressions read the pre-state and earlier bindings. Unassigned fields keep their values. Writing the same location twice is an error.
5. Evaluate the return expression. Ordinary reads use the pre-state. Use `next(expr)` to read committed state, such as `return next(state.total)`.

Entity fields may declare a default with `= expression` for either `static` or `var` fields. `create` and `create_each` use it only when the field is omitted; explicit values, including `none` and empty collections, take precedence. Fields without defaults remain required, including optional fields. Defaults must be closed, deterministic expressions: they cannot read state, use caller variables, or call external bindings. Pure rules on constants are allowed. Defaults are checked even if no creation uses them, and each creation evaluates its own value. Projection and hydration still require the declared entity fields.

`create_each` iterates lists in index order and sets in canonical order. It returns a list of newly created handles for a list input or a map from input values to handles for a set input. Use `terminal(x in start: step_expr)` (`Option<T>`) to follow option-returning steps until termination or cycle (`none`), and `join_over(x in iter: expr)` to compute lattice joins over finite sets or lists (returning lattice bottom when empty).

## Queries and environment actions

A `query` supports requirements, checks, local bindings, refusals, and return values. A query call preserves state. Use an `env action` for harness-controlled transitions such as advancing a synthetic clock. Adapter-backed runs support environment actions when the adapter advertises `supportsEnvActions`.

## Law modes

| Mode          | Checks                                                                                 |
| ------------- | -------------------------------------------------------------------------------------- |
| `[pure]`      | Properties of value inputs and pure computations                                       |
| `[any]`       | Properties of sampled state snapshots or corresponding steps from those snapshots      |
| `[reachable]` | Properties along generated traces, including step outcomes and past temporal operators |

Use `at(snapshot, expr)` to evaluate reads against a named snapshot. In a step law, `next(expr)` reads the post-state. `once` and `historically` include the current state. An `on @tag` target applies a law to tagged actions or queries with compatible parameter prefixes.

For adapter-targeted snapshot laws, implement `hydrate` and `project`. Step laws require `hydrate` and can also require `project` when they read post-state. See [Testing and Adapters](../TESTING_AND_ADAPTERS.md).

The `[inductive]` modifier opts into the static Alloy-subset lint. This lint checks whether the law uses supported constructs. It does not run Alloy or prove the law.

See [Language Grammar](./grammar.md#state-actions-checks-and-queries).

## Bound law input products

Canon warns with `W415` when independent quantifier groups produce more than 256 combinations or a finite Cartesian domain contains more than 1,024 tuples. TypeScript law evaluation can switch to joint sampling for large finite products. Split independent properties into separate laws, or enumerate related scenarios in a single case enum.

```canon
canon 0.8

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
