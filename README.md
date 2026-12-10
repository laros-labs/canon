<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://docs.laros.systems/headers/canon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://docs.laros.systems/headers/canon-light.svg" />
  <img alt="Canon — Catch missing cases before your code runs." src="https://docs.laros.systems/headers/canon-light.svg" width="1200" height="300" />
</picture>

**[Laros Systems](https://laros.systems)** · [Docs](https://docs.laros.systems/canon) · [npm (`@laros/canon`)](https://www.npmjs.com/package/@laros/canon) · [GitHub](https://github.com/laros-labs/canon) · [Agent Skill](./skills/canon/SKILL.md) · [`llms.txt`](https://docs.laros.systems/llms.txt)

[![npm version](https://img.shields.io/npm/v/@laros/canon?style=flat-square&color=18181b)](https://www.npmjs.com/package/@laros/canon)
[![License: MIT](https://img.shields.io/badge/license-MIT-18181b?style=flat-square)](./LICENSE)
[![Bun](https://img.shields.io/badge/bun-first-18181b?style=flat-square)](https://bun.sh)
[![Node >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-18181b?style=flat-square)](https://nodejs.org)
[![Targets](https://img.shields.io/badge/targets-TypeScript%20%7C%20Python%203.12%2B-18181b?style=flat-square)](https://docs.laros.systems/canon/getting-started)

<blockquote style="font-family: 'Times New Roman', Times, Georgia, serif;">
  <b>canon</b> <i>(/ˈkænən/, n.)</i> — From Ancient Greek <i>κανών</i> (<i>kanṓn</i>, “a builder’s straight measuring rod”), via Latin <i>canon</i> (“an authoritative rule or standard”); root of <i>canonical</i>: the single, unambiguous form against which every implementation is measured.
</blockquote>

**Executable specifications and coding-agent guardrails for bounded stateful cores.**

Write your domain rules, decision tables, state machines, and invariants once in `.canon` (paired with a thin `SpecAdapter` and `canon.toml` for live code). Canon proves decision tables are complete and disjoint at compile time, generates shrinking **TypeScript** (`fast-check` + Zod) and **Python 3.12+** (`hypothesis` + Pydantic) test oracles, and locks coding agents inside scoped task contracts.

> **Where Canon fits:** Bounded stateful cores and decision logic (rate limiters, payment holds, permission matrices, state machines)—not 100-table ORM apps with background jobs and external I/O.

```sh
# Standalone native AOT binary (~12 ms hook startup, zero JS runtime needed; macOS & Linux):
curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh
# Or via Bun (recommended for TypeScript repos) / npm:
bun install -g @laros/canon   # global CLI (or: npm install -g @laros/canon)
bun add -d @laros/canon       # project-local (run via `bunx canon` or `./node_modules/.bin/canon`)
```

---

## The 10-second example

In `refund_policy.canon`, every combination of inputs must be accounted for and disjoint:

```canon
canon 0.8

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

Check it directly with the CLI:

```sh
canon check refund_policy.canon
# canon check: 1 file(s) ok
```

The moment an engineer or coding agent adds an enum variant or deletes a case without updating the table, `canon check` fails at compile time with the exact uncovered tuple:

```text
refund_policy.canon:11:6: error: Grid "decide_refund" does not cover all domain combinations; missing: (plan = enterprise, health = flagged).
  11 | grid decide_refund(plan: Plan, health: AccountHealth) -> RefundDecision
     |      ^^^^^^^^^^^^^
```

---

## Real-world proof: 4 bugs found in Python's `limits` in < 2s

Pointing `@laros/canon/targets/python` at [`alisaifee/limits`](https://github.com/alisaifee/limits) (`0492c4fb`, behind `Flask-Limiter` and `slowapi`) with three `.canon` specs and a deterministic clock `SpecAdapter` uncovered **4 unreported bugs** across all three rate-limiting strategies (1 in the shared strategy layer, 3 in `MemoryStorage`) and shrunk multi-step fuzz traces down to 2–3 calls:

```text
specs/fixed_window.canon:4:3: error: Run 2 step 2: Adapter 'memory' outcome mismatch on 'check_test':
  expected {'action': 'check_test', 'result': True}, got {'action': 'check_test', 'result': False}.
  (witness=[{'action': 'hit', 'args': {'cost': 6}}, {'action': 'check_test', 'args': {'cost': 2}}])

specs/moving_window.canon:4:3: error: Run 4 step 3: Adapter 'memory' outcome mismatch on 'stats':
  expected {'action': 'stats', 'result': {'remaining': 4, 'reset_in_ms': 1000}},
  got {'action': 'stats', 'result': {'remaining': 4, 'reset_in_ms': -912}}.
  (witness=[{'action': 'hit', 'args': {'cost': 1}}, {'action': 'advance_clock', 'args': {'dt_ms': 1912}}, {'action': 'stats', 'args': {}}])
```

- **Why unit tests missed it:** Upstream's `test_fixed_window_multiple_cost` asserted `assert not limiter.hit(limit, "k2", cost=6)` and stopped one line short — missing that rejected `cost > 1` hits call `incr()` unconditionally and silently drain quota across Memory, Redis, Memcached, and MongoDB.
- **Why moving-window tests missed it:** In `MemoryStorage`, `events[oldest - 1]` wraps to `events[-1]` after expiry and returns `reset_time` in the past; at the exact reset boundary, `test()` returns `True` while `hit()` returns `False`.

[Read the full `limits` case study & reproduction harness →](https://docs.laros.systems/canon/case-studies/python-limits) · ([local](./docs/case-studies/python-limits.md))

---

## Why Canon?

| Capability | Prose Specs / PRDs | Unit Tests | TLA+ / Alloy | Canon |
| :--- | :--- | :--- | :--- | :--- |
| **Decision completeness** | Ambiguous English gaps | Sampled paths only | Proven on abstract model | **Compile-time completeness & disjointness checks with exact missing tuples** |
| **Bound to real code** | Drifts within days | Imports target code | Disconnected model | **`binds schema` (Zod/Pydantic), `binds fn`, & `SpecAdapter`** |
| **Stateful sequence fuzzing** | None | Hand-written scenarios | Bounded exploration | **Generated `fast-check` (TS) & `hypothesis` (Python) oracles + shrinking** |
| **Architecture & hygiene** | Conventions only | ESLint / Ruff | None | **Area/enum ownership, import/call firewalls, & clone detection** |
| **Coding-agent guardrails** | Prompting & hope | Agents weaken tests | None | **`.canon/task.canon` scope locks, failing-to-green `repro` gates, & `--no-verify` blocks** |

---

## Built for TypeScript, Python & coding agents

- **Live bindings & linearizability**: Attach `binds schema` (Zod / Pydantic), `binds fn`, and stateful `SpecAdapter` implementations with declarative wire codecs, 2-way `--concurrency` linearizability checking, and committed `--replay-witnesses` regression suites.
- **Architectural firewalls**: Enforce `owns code`, `owns enum`, `siblings_isolated`, banned-call rules, file size budgets, and AST-skeleton clone grouping.
- **Scoped agent execution**: Guard protected specs with Antigravity and Claude Code `PreToolUse` hooks (`canon hook pre-tool`), guide agents with Hoogle-style type reuse briefs (`canon task context`), and gate PRs with failing-to-passing `repro` contracts (`canon task verify`).

---

## For AI agents

- **Built into the binary (zero network, zero `node_modules/` needed)**: Run `canon docs` to print the complete version-pinned `.canon` language & `SpecAdapter` reference offline, or `canon skill install` (`--global` for user-wide) to write the version-pinned agent skill into `.agents/skills/canon/SKILL.md` and `.claude/skills/canon/SKILL.md`.
- **Package / Skill installs**: After `bun add -d @laros/canon`, agents can also read `node_modules/@laros/canon/LLMS.md` or [`LLMS.md`](./LLMS.md), or add [`skills/canon/SKILL.md`](./skills/canon/SKILL.md) via `bunx skills add laros-labs/canon` (`npx skills add laros-labs/canon`).
- **Hosted LLM corpus**: [`https://docs.laros.systems/llms.txt`](https://docs.laros.systems/llms.txt) (page index) and [`https://docs.laros.systems/llms-full.txt`](https://docs.laros.systems/llms-full.txt) (full Markdown corpus).

---

## Documentation & license

Full guides and reference live at **[docs.laros.systems/canon](https://docs.laros.systems/canon)** (and locally under [`docs/`](./docs)):

- [Overview & Map](https://docs.laros.systems/canon/overview) · [Getting Started](https://docs.laros.systems/canon/getting-started)
- [Testing & SpecAdapters](https://docs.laros.systems/canon/testing-and-adapters) · [Agent Task Workflow & Hooks](https://docs.laros.systems/canon/task-workflow)
- [Language & CLI Reference](https://docs.laros.systems/canon/specification) · [Architecture](https://docs.laros.systems/canon/architecture) · [Roadmap](https://docs.laros.systems/canon/roadmap)

MIT © [Laros Systems](https://laros.systems) — see [`LICENSE`](./LICENSE).
