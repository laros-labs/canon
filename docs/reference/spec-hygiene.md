# Semantic Spec Hygiene

Canon's semantic spec hygiene engine detects redundant laws, dead islands, cross-area domain leakage, unfactored boilerplate, oversized examples, and duplicate AST skeletons across `.canon` specifications.

All six semantic checks (`W528`–`W533`) are off by default under `[hygiene.specs] strictness = "standard"` and opt in cleanly via `canon.toml`, per-check overrides, `deny` promotions, and downward-only ratchets. `W538` (`spec_modeling`) defaults to `"warn"` unless disabled via `preset = "none"` or `[hygiene.specs] spec_modeling = "off"`.

## Configuration

Configure the hygiene preset at `[hygiene]`, clone detection under `[hygiene.clones]`, and spec checks under `[hygiene.specs]` in `canon.toml`:

```toml
[hygiene]
preset = "progressive"         # "none" | "progressive" | "full" | "strict"
deny = ["W515", "W528"]        # promote specific codes to error
ratchet_file = ".canon/hygiene-baseline.json"

[hygiene.clones]
mode = "progressive"           # "progressive" (default) | "all" | "off"
steps = [80, 70, 60, 50]       # descending node ladder for progressive W515
min_nodes = 50                 # default code floor (0 disables)
min_canon_nodes = 25           # default .canon spec floor (0 disables)
near_pct = 80                  # default near-clone similarity (100 = exact-only)

[hygiene.specs]
law_recitation = "error"       # W528: optional override ("off" | "warn" | "error")
spec_islands = "error"         # W529
domain_opacity = "warn"        # W530
unfactored_laws = "warn"       # W531 (LGG anti-unification)
example_bloat = "warn"         # W532
witness_redundancy = "warn"    # W533
spec_modeling = "warn"         # W538
max_example_lines = 80         # default: 80
max_example_steps = 15         # default: 15
allowlist = [
  "W530|billing_ui::badge_color",
]
```

| Field                               | Default            | Effect                                                                                                                                                                                     |
| ----------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `preset`                            | unset              | `"none"` disables hygiene; `"progressive"` enables warnings with progressive bands; `"full"` disables banding and scans full floors; `"strict"` promotes checks and `unused_pub` to errors |
| `deny`                              | `[]`               | List of diagnostic codes promoted to error regardless of profile or ratchet                                                                                                                |
| `ratchet_file`                      | unset              | Path to a downward-only JSON baseline for CI adoption                                                                                                                                      |
| `clones.mode`                       | preset             | `"progressive"` walks `clones.steps` descending and stops at the first tier with hits; `"all"` scans at the floor; `"off"` disables clones                                                 |
| `clones.steps`                      | `[80, 70, 60, 50]` | Descending AST-node ladder for progressive `W515` scanning (validated ints `>= 4`)                                                                                                         |
| `clones.min_nodes`                  | `50`               | Code `W515` floor (`0` disables)                                                                                                                                                           |
| `clones.min_canon_nodes`            | `25`               | `.canon` spec `W515` floor (`[40, 35, 30, 25]` ladder when `clones.steps` unset; `0` disables)                                                                                             |
| `clones.near_pct`                   | `80`               | Near-clone similarity threshold (`100` = exact-only; low-entropy template arrays filtered out when `total > 10` and `max / total > 0.65`)                                                  |
| `specs.strictness`                  | profile            | Baseline profile for `[hygiene.specs]` checks (`"standard"` \| `"strict"`)                                                                                                                 |
| `specs.law_recitation`              | profile            | Per-check override for `W528` (`"off"`, `"warn"`, or `"error"`)                                                                                                                            |
| `specs.spec_islands`                | profile            | Per-check override for `W529` (shadow twins banded `[95, 85, 70]`)                                                                                                                         |
| `specs.domain_opacity`              | profile            | Per-check override for `W530`                                                                                                                                                              |
| `specs.unfactored_laws`             | profile            | Per-check override for `W531` (LGG groups banded `[6, 4, 3]`)                                                                                                                              |
| `specs.example_bloat`               | profile            | Per-check override for `W532` (lines `[300, 200, 120, 80]`, steps `[40, 25, 15]`)                                                                                                          |
| `specs.witness_redundancy`          | profile            | Per-check override for `W533`                                                                                                                                                              |
| `specs.spec_modeling`               | `"warn"`           | Per-check override for `W538` (defaults to `"warn"`; off only under `preset = "none"` or `spec_modeling = "off"`, promoted to `"error"` under `strict` / `deny`)                           |
| `specs.max_example_lines`           | `80`               | Maximum source lines per `example` block before `W532` fires                                                                                                                               |
| `specs.max_example_steps`           | `15`               | Maximum `step` calls per `example` block before `W532` fires                                                                                                                               |
| `specs.allowlist`                   | `[]`               | Targeted exemptions keyed by `<CODE>\|<area>::<decl>`                                                                                                                                      |

Progressive `W514` line-budget findings band `[600, 500, 400]` clamped to `max_spec_lines` for `.canon` files (and `[1000, 800, 700, 600]` down to `limit` for TS/Python/Rust files).

Cross-area ownership policies live under `[boundaries]`:

```toml
[boundaries]
shared_areas = ["core_types", "common_rules"]

[[boundaries.enum_branch_allow]]
enum = "OrderStatus"
area = "orders"
areas = ["order_reports"]
folders = ["src/reports/"]
```

- `shared_areas` marks foundational areas whose nominal types and pure rules may be branched on by consumer areas without triggering `W530`.
- `enum_branch_allow.areas` grants targeted `.canon` consumer areas permission to branch on a specific foreign enum without firing `W530`.

## Downward-Only Ratchet and `deny`

Adopt hygiene checks incrementally in existing repositories with the downward-only ratchet:

```bash
# Write or tighten the baseline from current warnings (exits 0 on success, 2 on denied errors)
canon check --ratchet-update

# Fail only on new or regressed findings (existing baseline warnings are grandfathered)
canon check --ratchet

# Use an explicit baseline file path
canon check --ratchet --ratchet-file .canon/hygiene-baseline.json
```

Key guarantees:

- **`deny` runs before the ratchet consistently** across `--ratchet`, `--ratchet-file`, and `ratchet_file` in `canon.toml`. Existing `error`-severity findings are never downgraded by a baseline.
- **Monotonic shrinkage is rewarded, not punished:**
  - `W515` clone groups allow shrinking member lists.
  - `W531` unrolled-law groups (`W531|<area>|<kind>|<csvMembers>`) treat strict subsets of baseline members as improvements (`0` regressions, tightening hint).
  - `W530` gravity findings use the 3-part key `W530|<area>::<rule>|<dominantArea>` (no `::` in the third segment) and allow dominant-owner drift for the same rule. New `W530` constructor-branch keys (`W530|<area>::<decl>|<owner>::<Type>`) contain `::` in the third segment and are never grandfathered by gravity keys.

## E-Graph `W515` Canonicalization

Before grouping duplicate `.canon` declarations for `W515` (and checking `W528` tautologies), Canon lowers pure expressions into a bounded canonical e-graph IR:

- **Algebraic and control-flow folding:** normalizes `and`/`or`/`implies`, commutativity, `match` guards lifted into `member_set`, integer and cross-scale `Decimal` literals (`1.5 == 1.50` folds to `true`, `1.0 != 1.00` folds to `false`), and simple literal/constructor `match` reduction.
- **Binder and traversal fidelity:** preserves distinct structured nodes for `combinator` (`list_map`, `list_fold`, `list_any`, `list_all`, and siblings), `list_comp`, `set_comp`, `map_of`, `closure`, `terminal`, and `join_over` with fresh alpha-renamed binders so distinct bodies never collapse together.
- **Full 14-kind pattern keys:** encodes `wildcard`, `bool`, `none`, `in_subset`, `binder` (with `subsetTypeKey` unwrapping aliases), `some`, `ok`, `err`, sorted `set`, `tuple`, sorted `record`, `variant` (including `typeName.variantName`), `any_of`, and `paren`.
- **Capture-avoiding beta-inlining:** alpha-renames callee binders whenever an argument could capture a free variable, and shares a bounded `unrollBudget = 64` across nested literal-list `quantified` and `list_any`/`list_all` unrolling to prevent exponential blowup.
- **Cross-area domain clones:** flags `>= 6`-node normalized clones across distinct areas when guarded by nominal domain types (even if individual companion rules are smaller than `clones.min_canon_nodes`), while ignoring trivial generic `Int`/`Bool` predicates.

## Check Reference (`W528`–`W533`)

### `W528` — Law Recitation and CKV Vacuity

Detects `[pure]` laws that merely restate their implementation, prove a constant ground check, claim live parity without binding any external function, or carry vacuous/redundant antecedents.

Flags:

- **Pure recitation:** a law whose body beta-inlines to `true` via a single local pure callee (or a chain of trivial pass-through forwarder rules resolved by root callee).
- **Isolated non-interference slice exemption:** a single slice law smaller than half its callee that eliminates at least one quantified variable is exempted when it is the sole slice for that root callee; multiple slices targeting the same root callee (even via a pass-through alias) are flagged.
- **Ground constant tautologies:** zero-quantifier `[pure]` laws that fold to `true` under beta-inlining (even across multiple local calls such as `score(free) < score(pro) and score(pro) < score(ent)`). Move concrete value checks into `example { expect ... }`.
- **Conjoined recitations:** a `[pure]` law with no `where` guard whose top-level `and` conjuncts each independently qualify as a non-exempt pure recitation.
- **Fake parity names:** laws naming parity, live binding, or language-target checks (`*_matches_ts`, `*_parity`, `*_impl`, `live_*`, `*_live`, `*_bound_to`, `*_ts_oracle`) without calling any `binds fn` or adapter.
- **CKV subformula vacuity:** an implication whose antecedent contains `false`, a contradictory pair `p` and `not p`, or already entails every consequent conjunct.
- **Tautological `unchanged_all`:** asserting `unchanged_all` on a query or error path.
- **Refuse recitation:** a law that only restates a single action `refuse when` guard.

```canon
canon 1.0

area pricing

type Tier = free | pro | ent

rule score(t: Tier) -> Int
  because "Rank subscription tiers for quota priority."
  = match t {
    | free => 1
    | pro => 2
    | ent => 3
  }

-- W528: ground constant check belongs in an example block
law score_order [pure]
  because "Higher tiers outrank lower tiers."
{
  score(free) < score(pro) and score(pro) < score(ent)
}

-- Remediation: verify concrete values in an example
example "tier ranking"
  because "Confirm concrete ordering of subscription tiers."
{
  expect score(free) < score(pro)
  expect score(pro) < score(ent)
}
```

### `W529` — Spec Islands and Shadow Twins

Detects unreachable declarations and near-duplicate nominal types:

- **Mainland and Law Verification-Bridge islands:** non-`pub` declarations unreachable from live roots (laws and examples alone do not keep declarations alive). External `binds fn` calls inside paths matching `[hygiene].test_patterns` are treated as test-only bridges rather than production roots.
- **Record shadow twins:** local and cross-area records with at least 4 shared fields after transitively subtracting shared mixins (`...MixIn`) when Jaccard similarity is `>= 0.7` or containment is `>= 0.85`.
- **Enum shadow twins:** cross-area enums sharing at least 2 members at `>= 0.6` ratio (matching stem) or at least 3 members at `>= 0.75` ratio (distinct stem).

Remediation: extract shared fields into a structural mixin, reuse the owning area's type via `use`, or delete unused internal helpers.

### `W530` — Domain Opacity and Footprint Gravity

Detects areas that reach inside another area's nominal types instead of calling exported rules:

- **Foreign constructor branching:** patterns (`match`, `in_subset`, subset binders, `set`, `variant`) and `==`/`!=`/`in`/`not in` comparisons inspecting foreign `ctor_ref` or `type_ref` values — including inside `paren`, `labeled`, `some`/`ok`/`err`, union variant calls, `set_lit`, `list_lit`, `tuple_lit`, `record_lit`, and `record_update` wrappers.
- **Foreign-footprint gravity:** pure non-reader rules whose nominal domain type footprint belongs solely to foreign workspace-local areas (zero local domain types).

Remediation: move the predicate or rule into the owning area, add the owning area to `[boundaries].shared_areas`, or grant a scoped exemption in `[boundaries].enum_branch_allow`.

### `W531` — Unfactored Law Boilerplate (LGG Anti-Unification)

Uses least-general-generalization anti-unification to group repetitive laws that should be collapsed into a single quantified law or `on @tag` rule:

- **Unrolled enum laws:** separate laws instantiating each member of a finite enum across identical alpha-normalized skeletons. Distinct `where` guards are kept in separate buckets, and nested `match` arm binders receive monotonic offsets so structurally different bodies (`a - b` vs `b - a`) do not collide.
- **Sibling subset expansion:** skips expansion when a multi-variable subset product exceeds `256` to avoid Cartesian blowups.
- **Repeated action and refuse-guard laws:** groups laws with LGG body similarity `>= 0.7` over distinct actions or duplicated `refuse when` guards.

Remediation: collapse repeated per-variant laws into one `for any v: MyEnum:` law, or target shared action contracts with `law ... [reachable on @tag]`.

### `W532` — Example Bloat

Caps oversized and unfocused `example` blocks so specifications stay readable and maintainable:

- Total lines exceeding `max_example_lines` (default `80`, under `[hygiene.specs]`).
- Total `step` calls exceeding `max_example_steps` (default `15`, under `[hygiene.specs]`).
- Pure examples (zero `step` calls) containing more than `15` `expect` assertions in stateful areas.
- **Mixed stateful/pure dumps (`mixed_stateful_pure_dump`):** stateful examples (`stepCount >= 1` or entity/state setup) containing `>= 6` `expect` assertions disconnected from state and state-tainted locals.
- **Unbacked pure sweeps & grab-bags (`unbacked_pure_sweep_or_grab_bag`):** non-prose-embedded examples running `>= 3` composite/magic-literal assertions on a single unbacked non-finite pure rule (`params >= 2`), or `>= 8` pure `expect`s across `>= 4` distinct local pure callees without backing `law`/`invariant` coverage (exempting `@["..."]` prose walkthroughs and `binds fn`/`extern fn` rules).
- **Redundant defaulted `create` fields (`redundant_given_defaults`):** `given x = create Entity { ... }` blocks explicitly repeating `>= 3` fields that match the entity's declared `defaultValue` (never flags typed `given x: Entity { ... }`).

Remediation: split long scenarios into focused single-property examples, omit fields covered by entity defaults, or move pure value sweeps into quantified `law [pure]` properties.

### `W533` — Witness Redundancy

Executes examples with dynamic `onTraceHit` tracking over branches, match arms, grid rows, loops, and quantifiers to detect examples whose assertions add zero new branch or trace coverage beyond earlier examples in the same area.

Also flags **finite-grid row recitations (`grid_recitation`)** even in single-example areas: zero-step, zero-`let`, zero-`given` examples with `>= 6` ground closed `expect`s targeting local `GridDecl`s covering `>= min(|dom(g)|, ceil(0.8 * rows))` rows (exempting `@["..."]` prose walkthroughs and `binds fn`/`extern fn` grids).

Post-witness `EvalAbortError` exceptions inside traced `exists(...)` probes are caught safely so coverage tracing never alters short-circuit evaluation semantics.

Remediation: drop redundant duplicate examples or grid row recitations (grids prove exhaustiveness and disjointness statically), or adjust inputs so each example exercises a distinct branch, edge case, or refusal path.

### `W538` — Spec-Modeling Anti-Patterns (Enabled by Default)

Defaults to `"warn"` even under `strictness = "standard"` (promoted to `"error"` under `strictness = "strict"` or `deny = ["W*"]`):

- **Finite priority rules (`finite_priority_rule`):** finite multi-factor `by priority` rules that belong in a total `grid`.
- **Gated boolean soup (`gated_boolean_soup`):** `RuleDecl` with `>= 3` `Bool` params and `>= 2` polarity-gated flags, or `GridDecl` with `>= 5` `Bool` cols exhibiting parallel axis clusters (`*_gen`/`*_priv`) or two distinct co-active `Bool` gates (linear waterfalls are exempt).
- **Stringly code outputs (`stringly_code_output`):** `pub` rules/grids returning closed sets of snake_case `String` literals instead of a `pub enum`.
- **Unrolled indexed fields (`unrolled_indexed_fields`):** entities/records with sequential numbered field clusters (`a_1`, `a_2`, `a_3`).
- **Unmarked ghost counters (`unmarked_ghost_counter`):** monotonic counters that belong under `ghost`.
- **Parallel `let` pipelines (`parallel_let_pipeline`):** contiguous `let` spines (`k >= 4`) duplicating `>= 2` matched stage pairs (`>= 12` IR nodes per lane) across parallel lanes; extract a private helper `rule` parameterized by an `enum`.
- **Constant-zero entity fields (`constant_zero_entity_fields`):** entities with `>= 6` non-key, non-ghost fields where `>= 5` un-defaulted `Option`/`Set`/`List`/`Map`/`Bool` fields are initialized solely to `none`/`{}`/`[]`/`false` at every `create` site; declare entity field defaults instead.

## Related Documentation

- [Code Hygiene](./code-hygiene.md)
- [Diagnostic Codes](./diagnostics.md)
- [CLI and Manifest](./cli-and-manifest.md)
- [Spec Review Checklist](../SPEC_REVIEW.md)
