---
name: canon
description: |
  Write, check, format, bind, and verify `.canon` specifications and `.canon/task.canon` contracts with `@laros/canon`.
  Use when authoring `.canon` files, implementing TypeScript or Python `SpecAdapter` bindings, running `canon check`/`test`, or working under `canon hook pre-tool`.
license: MIT
metadata:
  version: '0.9.0-next2'
---

# Working with Canon (`@laros/canon`)

Canon specifies domain types, total decision grids, state transitions, and invariants in `.canon` files and checks live TypeScript and Python 3.12+ implementations against them.

Offline single-file reference built directly into the CLI binary (`canon docs`) or in any installed repo (`node_modules/@laros/canon/LLMS.md`).
Hosted docs & LLM index: `https://docs.laros.systems/canon` · `https://docs.laros.systems/llms.txt`.

## 1. Essential CLI Commands

Install via `curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh`, `bun install -g @laros/canon` (or `npm i -g @laros/canon`), or invoke `bunx canon` / `./node_modules/.bin/canon`:

```bash
canon check [--json] [--draft] [--target <id>] [--jobs <n>] [--no-cache] [--profile] [--ratchet] [--ratchet-update] [files...]
canon test [--json] [--target <id>] [--area <name>] [--concurrency] [--runs <n>] [--seed <n>] [--replay-witnesses <path>] [--coverage-report] [--witness-cache <dir> | --no-witness-cache] [--quiet-warnings]
canon codegen [--out-dir <dir>] [--target ts-app,python-app,ts-zod,py-pydantic,ts-store,py-store,ts-adapter,py-adapter] [--check] [files...]
canon exports [--file <path>]... [--area <name>]... [--json] # Barrel/area export catalog with JSDoc
canon fmt [--check | --write] [files...]       # Canonical 2-space formatting & aligned grid columns
canon diff [<base_ref>] [--json] [--strict]    # AST, grid_flips, and target code_surface diff
canon task <init|status|context|lock-spec|verify|finish|abort> # Scoped task contract workflow
canon hook pre-tool [--format claude|antigravity]
canon docs [--skill | --review]                # Print offline LLMS.md, SKILL.md, or review checklist
canon skill [print|install [--global] [--dir <path>]]
```

## 2. `.canon` Syntax Rules & Common Traps

Follow these rules closely — they eliminate almost every agent parse/check error:

- **File header & casing (`E108`)**: Start files with `canon 0.9` (or `canon 0.8`) and `area <file_stem>`, or split an area across multiple files with `fragment area <name>` (any filename stem; shares the primary's namespace, merged `state {}`, and adapter without `use` boilerplate; forbids header clauses `E101`; preserves diagnostics on the declaring fragment file and canonical `--seed` stability across file moves). Types (`enum`, `lattice`, `record`, `type`, `atom`, `entity`, `subset`, `partition`) are `PascalCase`; areas, rules, grids, actions, fields, variants, and variables are `snake_case`.
- **Canon 0.9 additions**: Named union variants (`| by_id { record_id: String }`), `union_style: "untagged_exclusive"` (`E312`–`E313`), `ghost` fields/state/rules/blocks (`E310`, `E320`), `Decimal(P, S)` (`E328`–`E330`), `Interval<T>`, record-level `where` (`E314`), `|>` pipe operator + 15 total `list_*` combinators (`E109`, `E322`–`E327`), contextual entity `key`/`index`/`unique`/`acyclic` + `for each x in <expr>` + `next_seq` + `scan_all` (`E420`–`E427`, `W431`), and `repro { law <area>::<law> witness "<path>" on spec }` in task contracts.
- **No semicolons between statements (`E101`)**: `action` and `example` bodies separate statements with newlines only. Semicolons appear _only_ inside expression-level `let x = e1; e2`.
- **Reserved words (`E104`)**: Never name enum variants or bindings `ok` or `refuse` (or any of the 114 reserved keywords); they _are_ legal as record field names after `.` or before `:`.
- **Rule bodies**: Expression rules use `= match x { | a => ... }` (2-space indent on `|` arms). Block rules `{ ... }` require `when cond => outcome` clauses.
- **`example` statements (`E205`)**: `step` only invokes an `action` or `query`. Evaluate pure `rule` or `grid` functions directly inside `expect` or `let`:
  - Good: `expect decide_refund(pro, good) == instant_refund`
  - Bad: `step r = decide_refund(pro, good)`
- **Action return state (`W230`)**: Field reads in `action` return expressions read pre-state unless wrapped in `next(...)` (`return next(state.total)`).
- **Signed refined literals**: Negative literals like `-1` check directly against `Int where self >= -4` bounds.
- **Avoid Cartesian `W415` blowups**: Do not stack unrelated quantified variables in one `law` (`for any a: A, b: B, c: C: ...`). Split independent checks into separate laws or dispatch over one scenario enum (`for any c: ScenarioCase: ...`). Disjoint products `> 256` and finite domains `> 1024` emit `W415`, and runtime evaluation joint-samples domains `> 1024`.
- **Keep specs pure & discrete**: Keep floating-point math, byte crypto, regex/ICU engines, and IO behind `binds fn` or `SpecAdapter`.

## 3. Binding Live Code (TypeScript & Python 3.12+)

Header clauses inside `area <name>` (endpoints resolve relative to the `.canon` file):

```text
area billing
  owns code "src/billing/"
  owns enum BillingTier
  binds schema BillingTier = "../src/billing/models.ts"::BillingTierSchema
  binds fn calc_fee(cents: Int) -> Int for typescript = "../src/billing/fees.ts"::calcFee
  binds fn calc_fee(cents: Int) -> Int for python = "../billing/fees.py"::calc_fee
  binds adapter memory = "../tests/billing.adapter.ts"::billingAdapter
```

- **Codec precedence**: `binds ... with { ... }` > `area codec with { ... }` > `[codec]` in `canon.toml` (`field_case: "camel"`, `option: "omit" | "undefined" | "null" | "nullish"`, `int: "number" | "bigint"`, `variants` with optional union-level `tag_field`, `fields`).
- **Python strict wire decoding**: Set `[codec] int = "number"` when using JSON/Python `int`. The Python runner rejects `float`, `str`, and `bool` for `Int`, and checks union variant payload arity strictly.
- **String generator bounds**: Use `String(format: iana_timezone | iso_date | uuid | email | slug)` for domain-validated fuzzing/decoding or `String(sample: ["UTC", "Europe/Madrid"])` for custom generator pools (avoiding arbitrary Unicode crashes in live adapters).
- **Handles (`E509` / `E510`)**:
  - Outcome mismatches (`E506`) are reported before created-handle mismatches (`E509`) so returned adapter errors are never hidden behind missing handles.
  - Unbound atoms in `init` default to their literal string (`"CommitSha#1"`).
  - Actions creating instances must call `handles.created(kind, realId)` in exact creation order (`project` required when creating `2+` of one kind).
  - In `hydrate`, bind every live local entity in `state.entities` with `handles.bind(h, realId)` (imported `reads` entities auto-bind if omitted).
- **Automatic failure witnesses**: On TypeScript or Python adapter `E506`/`E509` failures, Canon shrinks the trace and writes a replayable `CanonicalTrace` witness to `<gen_dir>/witnesses/<area>.<adapter>.failure.witness.json`; replay any single `.json` file or witness directory via `canon test --replay-witnesses <path>`.

## 4. Working Inside a Locked Repo (`canon task`)

When `.agents/hooks.json` or `.claude/settings.json` runs `canon hook pre-tool`:

1. **Do not touch `specs/*.canon` or `canon.toml` unprompted** — edits without an active `.canon/task.canon` contract (or explicit user unlock) are blocked. Never pass `git commit --no-verify` / `-n` / `HUSKY=0`.
2. **Start a scoped contract**:
   ```bash
   canon task init bugfix "Short description" --area <area> --draft
   canon task init feature "Short description" --area <area> --allow-spec "+rule <area>" --allow-code "owns(<area>), tests/"
   canon task init feature "Spec first" --area <area> --phase spec --blind-spec-reads
   ```
   Syntax reminder: `--allow-spec` uses `+rule area`, `+example area`, `area::symbol`, `+area::symbol`, or `area::area_header` (not `area::+rule`). Use `--allow-weaken` for intentional contract weakening overrides, `canon task lock-spec` to freeze specs and unlock `allow_code` (`phase: code`), `canon task abort` to drop an active task contract, and `[hook] blind_spec_reads = true` in `canon.toml` to block reading owned code during `--phase spec`.
3. **Separate adapter authoring from implementation**: Keep stateful `SpecAdapter` files outside the implementation agent's `allow_code` scope (blind-to-code adapter pattern) so implementation work cannot fudge `project()`.
4. **Reuse before writing new helpers**: Run `canon task context` first to inspect matching `.canon` callables and target exports (`E709` / `W515` check against duplicate reimplementations).
5. **Verify & finish**: Replace the scaffold `repro` placeholder with a failing `base` example, implement the fix, run `canon task verify`, then `canon task finish` before committing.
