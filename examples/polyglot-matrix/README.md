# Polyglot conformance matrix

The vault example asks two separate questions. Does each generated implementation return the specified result? Can every client read every producer's output and reject malformed input? All nine client pairs can pass while all three producers make the same wrong decision.

## Run from the repository root

Use Node, Bun, Rust with edition 2024 support and Python 3.12 with Pydantic 2 and Hypothesis. The driver prefers the repository's `.venv/bin/python` and falls back to `python3`.

```sh
bun install --frozen-lockfile
node examples/polyglot-matrix/run-matrix.mjs
bun test tests/polyglot-matrix.test.ts
node examples/polyglot-matrix/check-mutations.mjs
```

For the additional validators, install `jsonschema` in the same Python environment and prime Cargo once. The runner builds a temporary crate offline using the checked-in lockfile.

```sh
cargo fetch --locked --manifest-path examples/polyglot-matrix/wire/Cargo.toml
node examples/polyglot-matrix/run-matrix.mjs --full
```

The standalone command exits nonzero on any failure. Inspect `failures` in the JSON report for semantic mismatches. Tool failures can terminate the process with a diagnostic on stderr. A successful full run also reports `fullWire` counts.

## Evidence collected today

| Check | Independent expectation | Execution |
| --- | --- | --- |
| Pure functions | 26 hand-written results in `reference.mjs` | Each target, including byte encodings, option and union behavior, collections and decimals |
| Authorization | Explicit permission sets in `conformance.mjs` | All nine viewer/required tier pairs × ping or charge of −0.0001, zero or +0.0001 on each target |
| Views | Six exact wire objects, including two secret variants for each guest projection | Account and nested bundle per target, including field names and extra fields |
| Ledger | Expected outcomes and account ID, tenant, balance and revision after each of nine operations | TS and Python stores, Rust machine, plus a separate Rust StorePort refusal with a staged write and immediate balance readback |
| Interoperability | Six valid and five invalid payloads per producer | TS, Python and Rust producers × Zod, Pydantic and Rust JSON clients, 99 acceptance decisions |
| Schema and Serde | Same validity labels and exact Serde round trips for valid data | Default checks a schema subset and Serde symbols. `--full` also runs Draft 2020-12 and compiled Rust Serde on 33 cases each |

Review fixture changes against the domain specs and inputs. Never refresh expected values by copying an emitter's output. The two bound laws in `specs/canon_targets/polyglot_matrix.canon` at repository root exercise the authorization and rollback comparators. The integration suite runs the generated programs.

The mutation command works in a disposable copy. It requires a green baseline, then separately changes shared authorization lowering from AND to OR, makes that change in TS alone, and commits a refused Rust transaction. Each variant must reach nine successful client pairs and fail with the expected semantic diagnostic. A compiler crash or stale mutation site fails the experiment.

## Proposed release matrix

| When | Required evidence | Work remaining |
| --- | --- | --- |
| Every compiler PR | Run the integration suite, full validators and three mutations above | Make all three required CI jobs with pinned toolchains and cached Cargo dependencies |
| Nightly | Run the same seeded commands against a small hand-written ledger model and each native store | Generate sequences independently of Canon IR. Include multi-tenant batches, duplicate keys, decimal boundaries, deleted handles and refusals. Compare all fields and audit state after each step. Shrink failures and retain the seed and minimized trace |
| Before release | Replay each producer's minimized traces on every target, including a deliberately wrong outcome | Require native executed-step counts, the expected failing index and a clean positive control for each pair. The current CLI test checks a TS replay invocation and area banners. It cannot certify native replay or concurrency |
| Before adding a target | Require the reference corpus, a live store, a real wire client and the complete expanded set of ordered pairs | Add target-specific mutations and include the new target in the required roster. Reject missing or duplicate pairs |

Expand mutations alongside coverage. Prioritize a nested secret leak, a decoder accepting an invalid tag, a dropped revision increment and a wrong decimal rounding boundary. Report the exact surviving cases. Three detected faults establish sensitivity to those faults only.
