---
title: Canon Overview
description: Compile business rules into exhaustive Canon 1.0 specs, shrinking TypeScript, JavaScript, Python, and Rust (Edition 2024) property tests, Z3 SMT/BMC proofs, Draft 2020-12 JSON Schema, literate Markdown docs, and ~12ms anti-bluff guardrails for coding agents.
---

# Canon Overview

A decision grid with a missing row fails `canon check`, and Canon prints the exact input combination you forgot.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://docs.laros.systems/headers/canon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://docs.laros.systems/headers/canon-light.svg" />
  <img alt="Canon — Catch missing cases before your code runs." src="https://docs.laros.systems/headers/canon-light.svg" width="1200" height="300" />
</picture>

Point `canon test` at a TypeScript, JavaScript, Python 3.12+, or Rust (Edition 2024) implementation and Canon shrinks failing multi-step sequences to minimal counterexamples, escalates unbounded laws and oversized grids to Z3 SMT and bounded model checking (`--solver z3|auto`), renders verified literate Markdown docs (`--target markdown`), and runs a ~12ms native pre-tool hook that keeps coding agents from weakening specs or editing out of scope.

## Why Canon exists

Markdown specs contradict themselves, drift out of sync, and burn thousands of reasoning tokens while coding agents still miss edge cases. When asked to test their own work, agents routinely write tautological unit tests, edit files outside scope, or weaken assertions to make CI green.

Canon fixes the spec layer one high-risk module at a time:

1. **Scope to one gnarly area.** Apply Canon to billing rules, permissions, rate limiters, sync state machines, or bounded `workflow` orchestrations, and leave boring CRUD glue untouched.
2. **Translate with a fast model, verify with the compiler.** Have a cheap model draft `.canon` from existing `.md` or code; `canon check` immediately flags missing input combinations, overlapping rules, broken state invariants, and unresolved literate `prose` references (`E201`).
3. **Force rationale with `because`.** Under Canon's rationale policy (`E217`), agents cannot silently invent business rules to appease the compiler—contradictions and hallucinated assumptions surface immediately during human or multi-model review.
4. **Cut reasoning tokens and review loops.** Implementation agents code against emitted TypeScript, JavaScript (ESM + JSDoc), Python 3.12+, or Rust (Edition 2024) contracts and generated Markdown docs instead of re-reading stale prose.
5. **Verify with shrinking oracles and Z3—and lock the agent in a box.** `canon test` drives shrinking property tests (`fast-check` + Zod 4 for TypeScript and JavaScript, `Hypothesis` + Pydantic v2 for Python 3.12+, zero-dep `std`-only + offline `serde` for Rust Edition 2024) with deterministic example query replay, optional `--solver z3|auto` SMT/BMC escalation, direct Draft 2020-12 JSON Schema emission, read-only `[dependencies]` across packages, and `canon hook pre-tool` to block spec weakening, adapter bypasses, and out-of-scope edits before disk mutation.

Try a decision grid in the [Browser Playground](https://laros.systems/canon/#playground) with zero install, or read how Canon uncovered [4 real bugs in Python's `limits`](./case-studies/python-limits.md).

## Where Canon fits

| Great Fit                                                   | Bad Fit                                   |
| ----------------------------------------------------------- | ----------------------------------------- |
| Billing, ledgers, refunds, and pricing rules                | 100-table CRUD forms and admin dashboards |
| Auth, RBAC, and complex permission matrices                 | Thin UI layout glue and styling           |
| Rate limiters, retries, queues, and protocol state machines | Unbounded third-party I/O scripts         |
| Cross-language SDK parity and service rewrites (Py ↔ TS/JS/Rust) | Throwaway prototypes                 |

## Start here

- [Getting Started](./GETTING_STARTED.md) — install the native binary, check a decision grid, and bind a TypeScript, JavaScript, Python 3.12+, or Rust (Edition 2024) function.
- [Testing and Adapters](./TESTING_AND_ADAPTERS.md) — zero-adapter `binds fn` / `binds schema` checks, stateful `SpecAdapter` harnesses, deterministic example query replay, twin checks, `--concurrency` linearizability, and witness replay.
- [Task Workflow](./TASK_WORKFLOW.md) — `.canon/task.canon` contracts, ~12ms Claude Code and Antigravity pre-tool hooks, `canon task context` reuse catalogs, and the blind-to-code pattern.
- [Spec Review Checklist](./SPEC_REVIEW.md) — best-practices checklist for reviewing `.canon` specs, area boundaries, honest contracts, literate `pub prose`, `workflow` isolation, and live bindings (also via `canon docs --review`).
- [Spec Hygiene](./reference/spec-hygiene.md) — semantic spec hygiene checks (`W528`–`W533`, `W538`, and e-graph `W515`), `[hygiene.specs]`, `deny`, and downward-only `--ratchet`.
- [Code Hygiene](./reference/code-hygiene.md) — semantic code hygiene checks (`W534`–`W537`, semantic `W515`, and `W518`/`W525`/`W526`) across TypeScript, JavaScript, Python 3.12+, and Rust (Edition 2024).
- [Python Rate Limits](./case-studies/python-limits.md) — how Canon found and shrank 4 unreported bugs in `alisaifee/limits`.

## Reference and architecture

- [Canon Reference](./SPECIFICATION.md) — Canon 1.0 language syntax, mixins, numeric enums, catchall `..rest` records, refinements, decision grids, state machines, [literate docs and Markdown](./reference/literate-and-markdown.md), [Z3 SMT and BMC](./reference/solvers-and-z3.md), [bounded workflows](./reference/workflows.md), diagnostics, `[dependencies]`, wire codecs, CLI, and task contracts.
- [Canon Architecture](./ARCHITECTURE.md) — target-independent Core IR plans, pluggable `VerificationBackend` and Z3 SMT/BMC modules, literate prose and Markdown renderers, unified TypeScript, JavaScript, Python 3.12+, Rust (Edition 2024), and Draft 2020-12 JSON Schema backends, and the pluggable `CanonEmitter` contract.
