# Diagnostic Codes

Look up compiler diagnostics for syntax, types, and decisions and find the fields emitted in JSON.

`canon check --json` and `canon test --json` emit arrays of diagnostic objects when reporting diagnostics. Each object has `code`, `severity`, `file`, `span`, and `message`. The `area`, `because`, and `hint` fields are optional. A span has `start` and `end` positions with one-based `line` and `col` and a zero-based UTF-16 `offset`.

Use the exit status to distinguish failed checks from CLI errors. See [CLI and Manifest](./cli-and-manifest.md#exit-status).

## Syntax

| Code | Meaning |
| --- | --- |
| `E101` | Unexpected token |
| `E102` | Unterminated string |
| `E103` | Unsupported spec version |
| `E104` | Reserved keyword |
| `E105` | Area file mismatch |
| `E106` | Malformed grid columns |
| `E107` | Binder in grid pattern |
| `E108` | Invalid identifier case |

## Names and types

| Code | Meaning |
| --- | --- |
| `E201` | Unresolved name |
| `E202` | Duplicate declaration |
| `E203` | Shadowed builtin |
| `E204` | Ambiguous variant |
| `E205` | Type mismatch |
| `E206` | Partition incomplete |
| `E207` | Partition overlap |
| `E208` | Type annotation required |
| `E209` | Recursive type |
| `E210` | Recursive rule |
| `E211` | Static field mutation |
| `E212` | Impure in pure context |
| `E213` | Temporal outside reachable |
| `E214` | Action called inside an expression |
| `E215` | Duplicate field assign |
| `E216` | Cross area mutation |
| `E217` | Rationale policy violation |
| `E218` | Unqualified state in hyperproperty |
| `E219` | External function used in an oracle-only context |
| `E220` | Stateful cross area import |
| `E221` | Missing or duplicate field init |
| `E222` | Unknown subset member |
| `E223` | Atom references entity |
| `E224` | Inconsistent pattern binders |
| `E225` | Cross area assume |
| `E226` | Invalid lattice order |
| `E227` | Polymorphic or unbounded recursion |
| `E228` | Invalid callable phase |
| `E229` | Reads area cycle |
| `W230` | Return reads a mutated field without `next` |

## Decision coverage

| Code | Meaning |
| --- | --- |
| `E301` | Non-finite or oversized grid parameter |
| `E302` | Incomplete domain |
| `E303` | Overlapping clauses |
| `E304` | Dead clause |
| `E305` | Unresolved draft hole |
| `E306` | Rule coverage cannot be decided |
| `W307` | Wildcard absorbed new variant |
| `W309` | Filter refinement may starve |

`W308` is reserved for solver uncertainty. See [Verification Diagnostics](./verification-diagnostics.md) for runtime, binding, and task codes.
