# Diagnostic Codes

Look up compiler diagnostics for syntax, types, and decisions and find the fields emitted in JSON.

`canon check --json` and `canon test --json` emit arrays of diagnostic objects when reporting diagnostics. Each object has `code`, `severity`, `file`, `span`, and `message`. The `area`, `because`, and `hint` fields are optional. A span has `start` and `end` positions with one-based `line` and `col` and a zero-based UTF-16 `offset`.

Use the exit status to distinguish failed checks from CLI errors. See [CLI and Manifest](./cli-and-manifest.md#exit-status).

## Syntax

| Code   | Meaning                                                          |
| ------ | ---------------------------------------------------------------- |
| `E101` | Unexpected token (including header clauses on a `fragment area`) |
| `E102` | Unterminated string                                              |
| `E103` | Unsupported spec version                                         |
| `E104` | Reserved keyword                                                 |
| `E105` | Area file mismatch                                               |
| `E106` | Malformed grid columns                                           |
| `E107` | Binder in grid pattern                                           |
| `E108` | Invalid identifier case                                          |

## Names and types

| Code   | Meaning                                                                   |
| ------ | ------------------------------------------------------------------------- |
| `E201` | Unresolved name (including orphan `fragment area` without a primary file) |
| `E202` | Duplicate declaration                                                     |
| `E203` | Shadowed builtin                                                          |
| `E204` | Ambiguous variant                                                         |
| `E205` | Type mismatch                                                             |
| `E206` | Partition incomplete                                                      |
| `E207` | Partition overlap                                                         |
| `E208` | Type annotation required                                                  |
| `E209` | Recursive type                                                            |
| `E210` | Recursive rule                                                            |
| `E211` | Static field mutation                                                     |
| `E212` | Impure in pure context                                                    |
| `E213` | Temporal outside reachable                                                |
| `E214` | Action called inside an expression                                        |
| `E215` | Duplicate field assign                                                    |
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
| `E227` | Polymorphic or unbounded recursion                                        |
| `E228` | Invalid callable phase                                                    |
| `E229` | Reads area cycle                                                          |
| `W230` | Return reads a mutated field without `next`                               |

## Decision coverage

| Code   | Meaning                                |
| ------ | -------------------------------------- |
| `E301` | Non-finite or oversized grid parameter |
| `E302` | Incomplete domain                      |
| `E303` | Overlapping clauses                    |
| `E304` | Dead clause                            |
| `E305` | Unresolved draft hole                  |
| `E306` | Rule coverage cannot be decided        |
| `W307` | Wildcard absorbed new variant          |
| `W309` | Filter refinement may starve           |

`W308` is reserved for solver uncertainty.

## State and verification

| Code   | Meaning                                                 |
| ------ | ------------------------------------------------------- |
| `E401` | Example failed                                          |
| `E402` | Example called an action whose requirements failed      |
| `E403` | Generated Python law failed or could not decode a value |
| `E404` | Required construct outside the static Alloy subset      |
| `E405` | Dead action                                             |
| `W406` | Vacuous law                                             |
| `E407` | Dangling entity reference                               |
| `E408` | Assume references mutable state                         |
| `E410` | Atom bound exceeded                                     |
| `W411` | Example requires an external function during testing    |
| `W412` | Possibly dead action                                    |
| `W413` | Law outside the static Alloy subset                     |
| `W414` | Draft statement hole hit                                |
| `W415` | Cartesian law quantifier product                        |

## Bindings and boundaries

| Code            | Meaning                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `E501`          | Missing bound export                                                                                                             |
| `E502`          | Bound schema shape mismatch                                                                                                      |
| `W503`          | Schema refinement could not be verified                                                                                          |
| `E504`          | Unauthorized area import                                                                                                         |
| `E505`          | Foreign enum branching (outside owning area and `[boundaries] enum_branch_allow`)                                                |
| `E506`          | Oracle mismatch (checked before `E509` on adapter steps so returned errors surface directly)                                     |
| `E507`          | Impure rule bind                                                                                                                 |
| `E508`          | Unbound owned enum                                                                                                               |
| `E509`          | Unmapped or mismatched entity/atom handle (reported after `E506` outcome comparison)                                             |
| `E510`          | Missing adapter capability                                                                                                       |
| `E511`          | Sibling boundary violation                                                                                                       |
| `E512`          | Package boundary violation                                                                                                       |
| `E513`          | Banned call violation                                                                                                            |
| `W514`          | File size exceeded (source, test, spec, or bound adapter; error on `--ratchet` regression)                                       |
| `W515`          | Duplicate or near-duplicate AST skeleton (source, spec, or bound adapter; error on `--ratchet` regression)                       |
| `E516`          | Circular import cycle (`[boundaries] no_cycles`, boolean or scoped `{ folders?, except? }`)                                      |
| `E517`          | Non-barrel cross-area import (`[boundaries] barrel`, string, scoped table, or array of rules)                                    |
| `W518` / `E518` | Unused `pub` rule, grid, action, query, or type with zero callers under `caller_roots` (companions are not independent subjects) |
| `E519`          | Unowned source file under `[boundaries] require_owned`                                                                           |
| `E520`          | Disallowed file extension under `[boundaries] require_extensions`                                                                |
| `E521`          | Test file or framework import outside `[hygiene].test_patterns`                                                                  |
| `E522`          | Forbidden or disallowed import under `[boundaries] forbid_imports` or `allow_imports` (including banned dynamic imports)         |
| `E523`          | Missing, stale, or invalid generated codegen artifact or `canon.lock.json` (`canon check --codegen`)                             |
| `W524`          | Custom `--emitter` target in `canon.lock.json` skipped by built-in `canon check --codegen`                                       |
| `W525`          | Handwritten TypeScript literal union or string enum duplicates a generated contract type                                         |
| `W526`          | Handwritten TypeScript member array duplicates a generated enum, subset, or lattice member list                                  |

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
