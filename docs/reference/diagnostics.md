# Diagnostic Codes

Look up compiler diagnostics for syntax, types, decisions, codecs, and boundaries, and find the fields emitted in JSON.

`canon check --json` and `canon test --json` emit arrays of diagnostic objects when reporting diagnostics. Each object has `code`, `severity`, `file`, `span`, and `message`. The `area`, `because`, and `hint` fields are optional. A span has `start` and `end` positions with one-based `line` and `col` and a zero-based UTF-16 `offset`. Source-line echoing is suppressed for `E527` secret-scan findings.

Use the exit status to distinguish failed checks from CLI errors. See [CLI and Manifest](./cli-and-manifest.md#exit-status).

## Syntax

| Code   | Meaning                                                           |
| ------ | ----------------------------------------------------------------- |
| `E101` | Unexpected token (including header clauses on a `fragment area`)  |
| `E102` | Unterminated string                                               |
| `E103` | Unsupported spec version                                          |
| `E104` | Reserved keyword                                                  |
| `E105` | Area file mismatch                                                |
| `E106` | Malformed grid columns                                            |
| `E107` | Binder in grid pattern                                            |
| `E108` | Invalid identifier case                                           |
| `E109` | Right-hand side of `\|>` pipe is not a call expression (`f(...)`) |

## Names and types

| Code   | Meaning                                                                   |
| ------ | ------------------------------------------------------------------------- |
| `E201` | Unresolved name (including orphan `fragment area` without a primary file and unresolved `@[...]` / `@embed(...)` prose references) |
| `E202` | Duplicate declaration                                                     |
| `E203` | Shadowed builtin                                                          |
| `E204` | Ambiguous variant                                                         |
| `E205` | Type mismatch                                                             |
| `E206` | Partition incomplete                                                      |
| `E207` | Partition overlap                                                         |
| `E208` | Type annotation required                                                  |
| `E209` | Recursive type                                                            |
| `E210` | Recursive rule or grid cycle without `rec rule ... depth N` on every member |
| `E211` | Static field mutation                                                     |
| `E212` | Impure expression in pure context (grids, generic rules, `rec rule`s)     |
| `E213` | Temporal outside reachable                                                |
| `E214` | Action called inside an expression                                        |
| `E215` | Duplicate field assign or conflicting `next_seq(state.<field>)`           |
| `E216` | Cross area mutation                                                       |
| `E217` | Rationale policy violation                                                |
| `E218` | Unqualified state in hyperproperty                                        |
| `E219` | External function used in an oracle-only context                          |
| `E220` | Stateful cross area import                                                |
| `E221` | Missing or duplicate field init                                           |
| `E222` | Unknown subset member                                                     |
| `E223` | Atom references entity                                                    |
| `E224` | Inconsistent pattern binders                                              |
| `E225` | Cross area assume                                                         |
| `E226` | Invalid lattice order                                                     |
| `E227` | Polymorphic or unbounded recursion (`rec type`/`rec record`/`rec rule` depth out of range) |
| `E228` | Invalid callable phase                                                    |
| `E229` | Reads area cycle                                                          |
| `W230` | Return reads a mutated field without `next`                               |
| `E231` | Invalid, cyclic, or non-constant `const` declaration initializer          |

## Decision coverage, codecs, and domain types

| Code   | Meaning                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------ |
| `E301` | Non-finite or oversized grid parameter                                                                             |
| `E302` | Incomplete domain                                                                                                  |
| `E303` | Overlapping clauses                                                                                                |
| `E304` | Dead clause                                                                                                        |
| `E305` | Unresolved draft hole                                                                                              |
| `E306` | Rule coverage cannot be decided                                                                                    |
| `W307` | Wildcard absorbed new variant                                                                                      |
| `W308` | Verification solver backend timed out before completing proof or search                                            |
| `W309` | Filter refinement may starve                                                                                       |
| `E310` | `ghost` rule declared `pub`                                                                                        |
| `E311` | Functional `with` update applied to a multi-variant union (match the variant first)                                |
| `E312` | Overlapping untagged exclusive union wire shapes (`WirePlan` disjointness check)                                   |
| `E313` | Non-strict untagged exclusive union branch cannot be discriminated unambiguously                                   |
| `E314` | Invalid record `where` refinement predicate                                                                        |
| `E315` | Tagged union discriminator collision across named or positional variants                                           |
| `E320` | Observable code, `pub prose`, or `pub workflow` reads, returns, branches on, or references `ghost` state, fields, or rules |
| `E322` | Lambda `fn(...) => ...` used outside a built-in `list_*` combinator lambda slot                                    |
| `E323` | Non-lambda argument passed to a combinator lambda slot                                                             |
| `E324` | `list_dedup_by` / `list_group_by` key type does not satisfy `Eq` (and `Keyable`)                                   |
| `E325` | Key or interval element type does not satisfy `Ord`                                                                |
| `E326` | `asc(...)` or `desc(...)` used outside a `list_sort_by` key lambda                                                 |
| `E327` | `to_list(s)` requires an `Ord` element type in exported or effect runtime code                                     |
| `E328` | Invalid `Decimal(P, S)` precision/scale or non-literal scale argument                                              |
| `E329` | Unclosed `list_fold` accumulator or unsupported `Decimal` arithmetic/widening                                      |
| `E330` | Raw `/` operator used on `Decimal` (use `div_decimal(num, den, scale, mode)`)                                      |
| `E331` | Structural mixin target is not a record, or variant mixin record has a `where` clause                              |
| `E332` | Cyclic structural mixin graph                                                                                      |
| `E333` | Mixed-in field name collides with a prior mixin or local field                                                     |
| `E334` | String enum assigns an integer backing value (add `: Int`)                                                         |
| `E335` | Numeric enum member is missing an explicit integer backing value                                                   |
| `E336` | Duplicate integer backing value in a numeric enum                                                                  |
| `E337` | String codec option (`enum_variants` or `strip_prefix`) applied to a numeric enum                                  |
| `E338` | Predicate cannot be lowered to JSON Schema under `json_schema: "strict"`                                           |
| `W339` | Advisory warning for residual JSON Schema predicates under `json_schema: "best_effort"`                            |
| `E341` | `view` omits one or more non-ghost source fields                                                                   |
| `E342` | `view` duplicates a source or output field                                                                         |
| `E343` | `view` taint violation (disclosed `drop` field, raw `self`, unguarded `redact`, or `declassify` without `because`), or `pub prose` referencing a non-`pub` symbol, private `state.*`, or `drop`ped view field |
| `E352` | `view` 2-safety non-interference violation (SMT found two low-equivalent worlds with diverging view outputs)       |

## State and verification

| Code   | Meaning                                                                                                                                                                                         |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E401` | Example failed                                                                                                                                                                                  |
| `E402` | Example called an action whose requirements failed                                                                                                                                              |
| `E403` | Generated Python law failed or could not decode a value                                                                                                                                         |
| `W404` | Draft statement hole hit                                                                                                                                                                        |
| `E405` | Dead action                                                                                                                                                                                     |
| `W406` | Vacuous law                                                                                                                                                                                     |
| `E407` | Dangling entity reference                                                                                                                                                                       |
| `E408` | Assume references mutable state                                                                                                                                                                 |
| `W409` | Solver backend integer bitwidth saturated                                                                                                                                                       |
| `E410` | Atom bound exceeded during verification                                                                                                                                                         |
| `W411` | Example requires an external function during testing                                                                                                                                            |
| `W412` | Possibly dead action                                                                                                                                                                            |
| `W413` | Cartesian law quantifier product                                                                                                                                                                |
| `E420` | Entity declares more than one `key` field                                                                                                                                                       |
| `E421` | Invalid `StorePort` entity annotation (`key`, `index`, `unique`, or `acyclic` references an unknown or `ghost` field, invalid key type, duplicate index name, or empty field list)              |
| `W421` | Adapter helper parameter is always passed the same constant literal (`bool`, enum member, or literal union) across call sites (see [Code Hygiene](./code-hygiene.md))                           |
| `E422` | Attempt to mutate an immutable entity `key` field                                                                                                                                               |
| `W422` | Adapter hook (`step` action branch, `init`, `hydrate`, `query`, `project`) exceeds `max_adapter_action_complexity` or `max_adapter_action_branch_depth` (see [Code Hygiene](./code-hygiene.md)) |
| `E423` | `StorePort` area touches an unkeyed entity                                                                                                                                                      |
| `E424` | Invalid `next_seq(state.<field>)` usage (outside actions/effects, in a combinator lambda, or targeting a foreign, unknown, `ghost`, non-`var`, or non-`Int` state field)                        |
| `E425` | Invalid `acyclic` declaration (field is not optional self-entity `E?`, or `max_hops` is outside `1..64`)                                                                                        |
| `E426` | Unindexed `instances(...)` scan in a `StorePort` spec (use an index or `scan_all(...)`)                                                                                                         |
| `E427` | Executable `terminal(...)` does not directly traverse an `acyclic` field                                                                                                                        |
| `W431` | Explicit full scan `scan_all(...)` in `StorePort` code                                                                                                                                          |

## Bindings and boundaries

| Code            | Meaning                                                                                                                                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `E501`          | Missing bound export                                                                                                                                                                                                                                      |
| `E502`          | Bound schema shape mismatch                                                                                                                                                                                                                               |
| `W503`          | Schema refinement could not be verified                                                                                                                                                                                                                   |
| `E504`          | Unauthorized area import                                                                                                                                                                                                                                  |
| `E505`          | Foreign enum branching (outside owning area and `[boundaries] enum_branch_allow`)                                                                                                                                                                         |
| `E506`          | Oracle mismatch (checked before `E509` on adapter steps so returned errors surface directly)                                                                                                                                                              |
| `E507`          | Impure rule bind                                                                                                                                                                                                                                          |
| `E508`          | Unbound owned enum                                                                                                                                                                                                                                        |
| `E509`          | Unmapped or mismatched entity/atom handle (reported after `E506` outcome comparison)                                                                                                                                                                      |
| `E510`          | Missing adapter capability                                                                                                                                                                                                                                |
| `E511`          | Sibling boundary violation                                                                                                                                                                                                                                |
| `E512`          | Package boundary violation                                                                                                                                                                                                                                |
| `E513`          | Banned call violation                                                                                                                                                                                                                                     |
| `W514`          | File size exceeded (source, test, spec, or bound adapter; error on `--ratchet` regression)                                                                                                                                                                |
| `W515`          | Duplicate or near-duplicate AST skeleton (source, spec, or bound adapter; e-graph canonicalized with cross-area domain-rule clones; error on `--ratchet` regression; see [Spec Hygiene](./spec-hygiene.md))                                               |
| `E516`          | Circular import cycle (`[boundaries] no_cycles`, boolean or scoped `{ folders?, except? }`)                                                                                                                                                               |
| `E517`          | Non-barrel cross-area import (`[boundaries] barrel`, string, scoped table, or array of rules)                                                                                                                                                             |
| `W518` / `E518` | Unused `pub` rule, grid, action, query, or type with zero callers under `caller_roots` (Zod companion imports satisfy usage; companions are not subjects)                                                                                                 |
| `E519`          | Unowned source file under `[boundaries] require_owned`                                                                                                                                                                                                    |
| `E520`          | Disallowed file extension under `[boundaries] require_extensions`                                                                                                                                                                                         |
| `E521`          | Test file or framework import outside `[hygiene].test_patterns`                                                                                                                                                                                           |
| `E522`          | Forbidden or disallowed import under `[boundaries] forbid_imports` or `allow_imports` (including banned dynamic imports)                                                                                                                                  |
| `E523`          | Missing, stale, orphaned, or invalid generated codegen artifact or `canon.lock.json` (`canon check --codegen`)                                                                                                                                            |
| `W524`          | Custom `--emitter` target in `canon.lock.json` skipped by built-in `canon check --codegen`                                                                                                                                                                |
| `W525`          | Handwritten TypeScript literal union or string enum duplicates a generated contract type (Zod companion imports recognized)                                                                                                                               |
| `W526`          | Handwritten TypeScript member array or inline `z.enum([...])` duplicates a generated enum/subset/lattice (`*Wire`/`*Domain` exemptions; external `[dependencies]` owner emissions indexed)                                                                |
| `E527`          | Secret or forbidden filename detected by `@laros/celo/ci` when `[hygiene.secrets]` is enabled (masked preview and 64-hex SHA-256 fingerprint only)                                                                                                      |
| `W528`          | Law recitation, ground constant tautology, conjoined recitation, fake parity name, CKV vacuous antecedent, or refuse restatement (opt-in via `[hygiene.specs].strictness`; see [Spec Hygiene](./spec-hygiene.md))                                         |
| `W529`          | Unreachable spec island or structural shadow twin after shared-mixin subtraction (see [Spec Hygiene](./spec-hygiene.md))                                                                                                                                  |
| `W530`          | Foreign domain constructor/wrapper branching or foreign-footprint gravity (respects `[boundaries].shared_areas` and `enum_branch_allow.areas`; see [Spec Hygiene](./spec-hygiene.md))                                                                     |
| `W531`          | Unfactored law boilerplate detected via LGG anti-unification across enum variants, actions, or refuse guards (see [Spec Hygiene](./spec-hygiene.md))                                                                                                      |
| `W532`          | Oversized `example` exceeding `max_example_lines`, `max_example_steps`, or zero-step pure `expect` dumps in stateful areas (see [Spec Hygiene](./spec-hygiene.md))                                                                                        |
| `W533`          | Redundant `example` adding zero dynamic branch/trace coverage beyond earlier examples (see [Spec Hygiene](./spec-hygiene.md))                                                                                                                             |
| `W534`          | Hand-written pure function duplicates or drifted-shadows a `.canon` rule/grid across TS, Python, or Rust (opt-in via `[hygiene.code].strictness`; see [Code Hygiene](./code-hygiene.md))                                                                  |
| `W535`          | Adapter oracle echo, hollow hook, `binds fn` passthrough, domain double cast, or unchecked JSON parse bypass (see [Code Hygiene](./code-hygiene.md))                                                                                                      |
| `W536`          | Dead/test-only code export, superfluous local `export`, or revision/structural record shadow twin (see [Code Hygiene](./code-hygiene.md))                                                                                                                 |
| `W537`          | Vacuous or self-mocking test, exhaustively bound rule recitation, or `>= 3` unrolled test clone group (see [Code Hygiene](./code-hygiene.md))                                                                                                             |
| `W538`          | Spec-modeling anti-pattern (`finite_priority_rule`, `gated_boolean_soup`, `stringly_code_output`, `unrolled_indexed_fields`, `unmarked_ghost_counter`; defaults to `warn`, override via `[hygiene.specs].spec_modeling`, see [Spec Hygiene](./spec-hygiene.md)) |

## Governance and tasks

| Code   | Meaning                       |
| ------ | ----------------------------- |
| `E701` | Unapproved spec change        |
| `W702` | Superseded decision ref       |
| `E703` | Invalid task contract         |
| `E704` | Task scope violation          |
| `E705` | Task weakening violation      |
| `E706` | Task incomplete diff          |
| `E707` | Repro already passes on base  |
| `E708` | Repro fails on head           |
| `E709` | Reimplemented existing symbol |

## Host glue and ports (Canon 1.0)

| Code   | Meaning                                                                                  |
| ------ | ---------------------------------------------------------------------------------------- |
| `E820` | Offline example reaches an unstubbed `extern fn` call                                    |
| `E821` | Missing required live target binding for a reachable `extern fn`                         |
| `E822` | `port` referenced from a forbidden pure, contract, or transactional context; direct mutation inside `workflow`; or calling a `workflow` from an `action`, `effect`, `query`, `rule`, or `grid` |
| `E823` | `port` `op` does not return a typed `Result<T, E>`                                       |
| `E824` | Contract predicate has invalid scope, binder, cycle, or contradictory stub               |
| `E825` | Conflicting physical ownership (cross-area or same-area code-vs-glue overlap)            |
| `E826` | Missing or insufficient structural evidence for a declared glue role                     |
| `E827` | Role-specific package boundary violation                                                 |
| `E828` | Demand-driven snapshot store driver read limit exceeded or non-progressing turn          |
| `W829` | Glue file exceeds `max_glue_lines` or `max_glue_branch_depth`                            |
| `W830` | Ambiguous retry metadata or unsynthesizable fake output without an explicit handler      |
| `W831` | Public `extern fn` or `port` has no consumer in configured spec, package, and glue roots |
| `E832` | Recursive/cyclic `workflow` call graph, missing return, or invalid unbound step          |

See [Host Glue and Ports](./host-glue.md), [Bounded Workflows](./workflows.md), [Literate Docs and Markdown](./literate-and-markdown.md), and [Solvers and Z3](./solvers-and-z3.md) for details.
