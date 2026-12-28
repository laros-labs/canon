<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://docs.laros.systems/headers/canon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://docs.laros.systems/headers/canon-light.svg" />
  <img alt="Canon — Catch missing cases before your code runs." src="https://docs.laros.systems/headers/canon-light.svg" width="1200" height="300" />
</picture>

# Canon

**Stop feeding coding agents contradictory Markdown. Compile your business rules into exhaustive specs, shrinking property tests, and ~12ms anti-bluff guardrails.**

[Browser Playground](https://laros.systems/canon/#playground) · [Documentation](https://docs.laros.systems/canon) · [Case Study: 4 Bugs Found in Python `limits`](./docs/case-studies/python-limits.md) · MIT License

---

## Why Canon Exists

Markdown specs don't scale with coding agents. As a project grows, `.md` files contradict themselves, go stale, and burn thousands of reasoning tokens every turn while agents re-read prose—only to still drop edge case #14 out of context.

Worse, when you ask an agent to test its own work, it bluffs: it writes **tautological unit tests** that mirror its own buggy implementation, edits files outside its scope, or weakens assertions just to make CI green.

**Canon fixes the spec layer—one high-risk module at a time:**

1. **You don't spec your whole codebase.** Drop Canon onto _one_ gnarly area (billing rules, permissions, rate limiters, sync state machines) and ignore the boring CRUD glue.
2. **Let a cheap, fast model translate your `.md` or existing code into `.canon`.** Canon’s compiler immediately flags missing input combinations, overlapping rules, and broken state invariants at compile time.
3. **Force rationale with `because` clauses.** Agents can't silently guess missing business rules just to appease the compiler. Canon enforces `because "..."` justifications on decisions—making contradictions and hallucinated assumptions jump off the page during human or multi-model review.
4. **Slash reasoning tokens and review loops.** Implementation agents code against emitted TypeScript, Python, or Rust (Edition 2024) types and a compact, unambiguous spec instead of burning context tokens parsing 3,000 lines of prose.
5. **Test live code with shrinking oracles—and lock the agent in a box.** Canon 0.10 adds `[pub] const` (`E231`), `Bytes` (`base64`/`base64url`/`hex`/`raw`), canonical `mixin` / `entity ...Mixin`, policy-gated [`[pub] view` + `declassify`](./docs/reference/views.md) (`E341`–`E343`, verified across all targets by `examples/polyglot-matrix/`), Rust Edition 2024 `canon test` parity, and configurable progressive hygiene presets (`preset = "none" | "progressive" | "full" | "strict"`). It generates stateful property-based tests (`fast-check` + Zod for TypeScript, `Hypothesis` + Pydantic for Python 3.12+, zero-dep `std`-only + offline `serde` for Rust Edition 2024), supports one-way read-only `[dependencies]` across packages, enforces [semantic spec hygiene](./docs/reference/spec-hygiene.md) (`W528`–`W533`, e-graph `W515`, `--ratchet`) and [semantic code hygiene](./docs/reference/code-hygiene.md) (`W534`–`W537`, 3-target `unused_pub`/`W525`/`W526`), and ships a **~12ms native pre-tool hook** that blocks agents from weakening specs, bypassing adapters, or editing out of scope.

---

## Proof: 4 Real Bugs Found in Python `limits`

We pointed Canon’s Python target at [`limits`](https://github.com/alisaifee/limits) (the battle-tested rate-limiting library behind `Flask-Limiter` and `slowapi`). Translating its three rate-limiting strategies into `.canon` uncovered **4 real edge-case bugs**, shrinking each down to a minimal reproduction.

Here is one right when a moving window resets:

```python
limiter.get_window_stats(limit, "u").remaining  # 4 units available
limiter.test(limit, "u", cost=4)                # True  (dry-run says allowed)
limiter.hit(limit, "u", cost=4)                 # False (actual call rejected!)
```

`get_window_stats` reports 4 units remaining and dry-run `test()` returns `True`—then `hit()` rejects the request on the exact same key, cost, and timestamp. Standard hand-written unit tests missed it; Canon's generated `Hypothesis` state-machine oracle shrank straight to the boundary timestamp.

👉 **[Read all 4 `limits` findings and standalone reproductions →](./docs/case-studies/python-limits.md)**

---

## Install in 10 Seconds

Canon is self-hosted, MIT-licensed, and ships as a **standalone native AOT binary** (~9–12ms startup latency, zero Node/Bun runtime required—works cleanly inside pure Python repos with no `node_modules`).

```bash
# Standalone native binary (macOS & Linux; Windows binaries on GitHub Releases):
curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh

# Or via Bun / npm:
bun install -g @laros/canon        # global CLI (or: npm install -g @laros/canon)
bun add -d @laros/canon            # project-local

# Wire offline agent skills into .claude/skills/ and .agents/skills/:
canon skill install
```

---

## The 15-Second Example

In `refund_policy.canon`, every combination of inputs must be accounted for, disjoint, and justified:

```canon
canon 1.0

area refund_policy

enum Plan = free | pro | enterprise

enum AccountHealth = good | flagged

enum RefundDecision = instant_refund | manual_review | deny

grid decide_refund(plan: Plan, health: AccountHealth) -> RefundDecision
  because "Paid accounts in good standing refund automatically; flagged paid accounts go to manual review."
{
  | plan       | health  | => decision       |
  | free       | _       | => deny           |
  | pro        | good    | => instant_refund |
  | pro        | flagged | => manual_review  |
  | enterprise | good    | => instant_refund |
  | enterprise | flagged | => manual_review  |
}
```

Check totality, disjointness, types, and rationale policies in milliseconds:

```bash
canon check refund_policy.canon
# canon check: 1 file(s) ok
```

Delete a row (or try it live in the **[Browser Playground](https://laros.systems/canon/#playground)** by clicking _"Remove a case"_) and `canon check` immediately catches the unhandled combination before a single line of application code or test code is written.

Bind pure functions (`binds fn`) or schemas (`binds schema`) directly with **zero adapter boilerplate**, or pair stateful modules with a thin `SpecAdapter` and run `canon test` to fuzz your real implementation and database against the spec.

---

## How the Anti-Bluff Agent Loop Works

Coding agents love taking shortcuts when tests fail. Canon closes every escape hatch:

- **Forced Rationale (`because`):** Under Canon's rationale policy, an LLM translating prose or code into `.canon` must explain _why_ each decision grid or rule exists (or fail with `E217`). Run a fast model to draft `.canon` specs from existing code/docs, then let a frontier model or human audit the `because` clauses—contradictions surface immediately.
- **Blind-to-Code Oracles:** A spec agent (or human) authors the `.canon` spec and `SpecAdapter` against your public API boundary _without_ reading implementation internals.
- **Scoped Task Contracts (`.canon/task.canon`):** Lock the implementation agent to `allow_code: [owns(<area>)]`, keeping `specs/`, `canon.toml`, and adapters strictly read-only.
- **~12ms Pre-Tool Hook (`canon hook pre-tool`):** Intercepts `Edit`, `Write`, `MultiEdit`, and heredoc/shell write commands in **Claude Code** and **Antigravity** _before_ disk mutation. Because the native binary starts in ~12ms, you get zero `npx` lag on tool calls.
- **Anti-Duplication Catalog (`canon task context` & `canon exports`):** Deterministically scans your TypeScript, Python, and Rust exports for callables matching the types in your task so subagents reuse existing helpers instead of inventing duplicate utilities, and prints barrel signatures and JSDoc/doc-comment summaries standalone via `canon exports`.
- **Behavioral PR Diffs:** See exact decision-table and contract changes per commit/PR so silent scope creep never slips through code review.

---

## What You Get Out of One `.canon` File

- **Rich Domain Types Without Turing-Complete Footguns:** Refinement types (`type Cents = Int where self >= 0`), `Decimal(P, S)`, `Interval<T>`, bounded generators (`String(len: 1.., pattern: "^[a-z]+$", format: iana_timezone | iso_date | uuid | email | slug, sample: ["UTC", "Europe/Madrid"])`), structural record & variant mixins (`...MixIn`), catchall records (`..extra: Map<String, String>(len: 1..)`), typed numeric enums (`enum BucketSize: Int = | b_64 = 64 | b_256 = 256` with `value_of`), exhaustive `partition` groups, ordered `lattice` types, compile-time `ghost` erasure, explicit cross-area `reads` graphs, `[workspace]` monorepos, `hygiene.scan_secrets` (`@laros/celo/ci`), and temporal `[reachable]` properties (`once`, `historically`, `next(...)`).
- **Unified Codegen Targets Out of the Box:**

| Target       | Flags                                                          | Output                                                                                                                                                                                                               |
| :----------- | :------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript   | `--target ts --features app,zod,store,oracle,adapter`          | Zero-`enum`-keyword strict TS contracts (`*WireSchema` + `*Codec`), Zod 4 schemas, `StorePort` + `InMemory`, shrinking `fast-check` oracles, `create<Area>SpecAdapter`.                                              |
| Python 3.12+ | `--target python --features app,pydantic,store,oracle,adapter` | Frozen dataclasses, `enum.IntEnum` rejecting `bool`, Pydantic v2 models with standalone validators, `StorePort` + `InMemory`, shrinking `Hypothesis` oracles.                                                        |
| JSON Schema  | `--target json-schema` (alias `jsonschema`)                    | Direct Draft 2020-12 schemas with sequential `grid`/`match`, `list_all`/`list_any`/`list_count`, `..rest` `propertyNames`, depth-unrolled `rec ... depth N` vs `cyclic_ref`, and `strict` (`E338`) vs `best_effort`. |

- **Concurrency & Twin Testing:** Run identical action sequences across two implementations (e.g., an in-memory reference vs. live Postgres/Redis, or Python vs. TypeScript during a port) and test overlapping action pairs for linearizability with `canon test --concurrency`.
- **Pluggable Emitter Contract:** Want Rust, Go, or Kotlin? Canon uses the same public Emitter API internally for its TypeScript, Python, and JSON Schema targets.

---

## Where Canon Fits (And Where It Doesn't)

| Great Fit                                                    | Bad Fit                                 |
| :----------------------------------------------------------- | :-------------------------------------- |
| Billing, ledgers, refunds, & pricing rules                   | 100-table CRUD forms & admin dashboards |
| Auth, RBAC, & complex permission matrices                    | Thin UI layout glue & styling           |
| Rate limiters, retries, queues, & protocol state machines    | Unbounded third-party I/O scripts       |
| Cross-language SDK parity & service rewrites (e.g., Py ↔ TS) | Throwaway prototypes                    |

Start with **one** module where bugs are expensive or where coding agents keep regressing. Leave the rest of your repo untouched.

---

## Documentation

- **[Language & Specification Reference](./docs/SPECIFICATION.md)** — types, refinements, decision grids, state transitions, and area boundaries.
- **[Testing & Adapters](./docs/TESTING_AND_ADAPTERS.md)** — `canon test`, zero-adapter pure/schema bindings, stateful `SpecAdapter` harnesses, twin checks, and concurrency.
- **[Task Workflow & Agent Hooks](./docs/TASK_WORKFLOW.md)** — `.canon/task.canon`, Claude Code & Antigravity pre-tool hooks, reuse catalogs, and the blind-to-code pattern.
- **[Case Study: Python `limits`](./docs/case-studies/python-limits.md)** — how Canon found and shrank 4 bugs in production rate-limiting strategies.
- **[Browser Playground](https://laros.systems/canon/#playground)** — test decision grids and totality checks in your browser with zero install.

---

## Project status

Canon is self-hosting. Its own specifications verify the compiler, CLI and test engine.

Built by **[Laros Systems](https://laros.systems)** under one premise: _Don't give all the work to AI._  
Issues, pain points, and PRs welcome.
