# Semantic Code Hygiene

Canon's semantic code hygiene engine detects policy shadows, adapter dishonesty, boundary cast bypasses, dead or duplicated code exports, semantically duplicated AST skeletons, unused generated contracts, and weak or unrolled tests across TypeScript, JavaScript (`allowJs`/`checkJs`), Python 3.12+, and Rust (Edition 2024).

All four new semantic code checks (`W534`–`W537`) are off by default under `[hygiene.code] strictness = "standard"` and opt in via `canon.toml`, per-check overrides, `deny` promotions, and downward-only ratchets.

## Configuration

Configure the hygiene preset at `[hygiene]`, clone detection under `[hygiene.clones]`, and code checks under `[hygiene.code]` in `canon.toml`:

```toml
[hygiene]
preset = "progressive"               # "none" | "progressive" | "full" | "strict"
ratchet_file = ".canon/hygiene-ratchet.json"
deny = ["W534", "W535"]

[hygiene.clones]
mode = "progressive"                 # "progressive" (default) | "all" | "off"
steps = [80, 70, 60, 50]             # descending node ladder (default floor 50)
near_pct = 80                        # default near-clone similarity (100 = exact-only)

[hygiene.code]
policy_shadow = "warn"               # W534 override ("off" | "warn" | "error")
adapter_honesty = "error"            # W535 override ("off" | "warn" | "error")
code_islands = "warn"                # W536 override ("off" | "warn" | "error")
test_hygiene = "warn"                # W537 override ("off" | "warn" | "error")
max_adapter_action_complexity = 10   # W422 per-hook cyclomatic complexity budget (default 10)
max_adapter_action_branch_depth = 4  # W422 per-hook nested branch-depth budget (default 4)
allowlist = [
  "src/compat/legacy.ts::parseLegacyPayload",
  "W536|src/public-api.ts::helperHook",
]
```

- `preset = "none"` disables all hygiene checks (including progressive clones and `W514`) unless explicitly overridden.
- `preset = "progressive"` enables `W528`–`W537` as warnings with progressive band scanning (`W514`: `[1000, 800, 700, 600]`, `W515`: `[80, 70, 60, 50]` down to `50` with low-entropy template filtering, `W536` twins: `[95, 88, 80]`, `W537` unrolled test groups: `[6, 4, 3]`) and `unused_pub = "warn"` when codegen is configured.
- `preset = "full"` disables progressive banding and scans the full floor immediately as warnings.
- `preset = "strict"` disables progressive banding and promotes checks and `unused_pub` to errors.
- Per-check overrides (`policy_shadow`, `adapter_honesty`, `code_islands`, `test_hygiene`) override `preset`/`strictness`, and `deny` promotes listed diagnostic codes to errors consistently across plain `canon check`, `--ratchet`, config `ratchet_file`, and `--ratchet-update`.
- `[hygiene.code] allowlist` accepts `<file>::<symbol>`, `<code>|<file>::<symbol>`, or `<code>|<file>` entries.
- Inline suppression pragmas (`// canon-allow: <code> <reason>` in TS/Rust, `# canon-allow: <code> <reason>` in Python; `@canon-allow` is also recognized) suppress `W421`, `W422`, `W534`, `W535`, `W536`, and `W537` findings on the annotated declaration/block only when a non-empty reason is provided. Bare pragmas without a reason are rejected.

Pillar 5 contract hygiene is configured under `[codegen]` / `[codegen.<family>]` (`unused_pub = "off" | "warn" | "error"`, `caller_roots`, `unused_pub_ignore_areas`) and `[hygiene.clones]` (`generated_type_clones`, `generated_member_clones`, `contract_allowlist`).

## The Six Pillars

### `W534` — Policy Shadows

Detects hand-written pure functions in TypeScript, Python, and Rust that duplicate or shadow `.canon` rules or decision grids instead of calling generated code or binding the live function:

- **Exact e-graph shadow:** lifts pure code functions (`if`/early-return, ternary, `switch`/`match`, `matches!`, `in`/`not in`, De Morgan, `any`/`all`, `.iter().filter(...).count() > 0`, `let` locals, class-property arrows, closure ref patterns) into Canon's normalized `CanonNormNode` representation. Canonicalizes flipped `if` branches, associative/commutative ordering (preserving duplicates for `+` and `*`), and structural role-signature parameter renumbering (`swappedParams` and `extraParam`).
- **Drifted domain shadow:** flags functions sharing nominal domain types or enum-member string literals with a `.canon` rule when normalized 4-gram shingle overlap is `>= 75%`.
- **Scope and honesty note:** matching uses pure structural normalization and nominal domain-type or enum-member overlap. Tiny primitive comparators (`min`/`max` on `bigint` with zero domain-type overlap and `< 14` normalized nodes) are exempted, while `refined_alias` domain types (such as `type PriorityLevel = Int where ...`) keep their nominal identity. Async, unsafe, and I/O functions using unrelated field vocabularies are intentionally out of scope.
- **Exemptions:** generated files (`canon.lock.json` / `gen_dir` / `*.canon.ts`) and exact `(file, name)` `binds fn` targets (including extensionless and `crate::mod` paths) are exempt.

```canon
canon 1.0

area orders
  owns code "src/orders.ts"

record OrderCtx {
  active: Bool
  total: Int
  role: String
}

pub rule can_export(ctx: OrderCtx, limit: Int) -> Bool
  because "Allow active admins or owners with positive totals within limit."
  = ctx.active and (ctx.total > 0) and (ctx.total <= limit) and ((ctx.role == "admin") or (ctx.role == "owner"))
```

### `W535` — Adapter Honesty and Boundary Cast Bypasses

Guards the boundary between `.canon` specs, live adapters, and production decoders:

- **`binds adapter` vs. `binds fn` anti-cheat:**
  - `binds adapter` files forbid importing generated `*.rules.canon.*`, `*.oracle.canon.*`, `step*Action`, `canRun*Action`, or re-exporting oracle modules, and flag hollow hooks (`init`/`hydrate`/`step`/`project` with empty `catch {}` or ignored `driver` parameters). Abstract/Protocol methods and `catch { return { ok: false }; }` error translations are allowed.
  - Non-`owns code` `binds fn` files (for example test-adapter harnesses) forbid importing generated `*.rules.canon.*` modules outright.
  - `owns code` `binds fn` files may import generated rule helpers, except direct 1-call passthrough exports (`return helperRule(x)`) and direct re-exports (`export { helperRule as boundFn } from './gen/...'`, namespace `rules.helperRule(x)`, or Python `from src.gen import orders_canon` wrappers).
  - Type-only `binds schema` files importing generated types or enums remain clean.
- **Bidirectional domain casts and unchecked parses:**
  - **TypeScript:** flags `as unknown as Domain`, `as any` targeting or erasing a Canon domain type (including parenthesized and angle-bracket assertions), direct `JSON.parse(...)` flowing into domain-typed returns/variables, and comment-trivia `@ts-ignore`/`@ts-expect-error` suppressions on domain lines (emitting once per `JSON.parse(s) as ...` statement and ignoring string literals and generic utility types such as `Record<K, V>`).
  - **Python:** flags unvalidated `json.loads(...)` flowing into domain returns, annotations (including string forward refs), or `typing.cast`, while allowing `model_validate(json.loads(...))` and `from_json_*` decoders. Excludes Python built-ins (`dict`, `list`, `str`, `int`, `Any`, etc.).
  - **Rust:** flags `serde_json::from_str`/`from_value`/`from_slice` targeting domain types (both turbofish and `let x: Domain = serde_json::from_str(...)`, ignoring `FromStr::from_str` on non-`serde_json` types and std/serde built-ins like `HashMap<String, Value>`).
- **Companion adapter lints (`W421` & `W422`, enabled with `adapter_honesty` across TS, Python, and Rust):**
  - `W421`: flags adapter helper functions (including local and relative-imported helpers) where a `bool`, enum, or literal-union parameter only ever receives the same constant literal across all adapter call sites.
  - `W422`: flags individual adapter hooks (`step` per action branch, plus `init`, `hydrate`, `query`, and `project`) that exceed `max_adapter_action_complexity` or `max_adapter_action_branch_depth`, encouraging logic to live in production code rather than thick test adapters.

### `W536` — Code Islands and Shadow Twins

Flags dead or test-only public code exports and duplicate record shapes:

- **Export reachability:** performs transitive BFS from live roots (root and nested workspace `package.json` `main`/`module`/`types`/`bin`/`exports`/`typings` entrypoints, `src/index.ts`, `src/lib.rs`, `src/main.rs`, target-filtered `binds_*` targets, and non-test callers). Dead intermediate barrels, unreferenced `pub use` re-exports, and test-file re-exports never keep exports alive. Distinguishes exports used only within their own file (superfluous `export`) from exports with zero non-test callers.
- **Language-specific accuracy:** tracks default exports, `export * as ns`, and local `export { name }` in TypeScript; `__init__.py` re-exports, `from . import submodule`, `@app.get`/`@pytest.fixture`, and module-level `logger`/`TypeVar`/`UPPER_CASE` values in Python; and glob `owns code "src/**/*.rs"` with `#[cfg(test)]` exclusion in Rust.
- **Shadow and revision twins:** flags `record`/`interface`/`dataclass`/`BaseModel`/`TypedDict`/`struct` pairs sharing `>= 4` non-inherited fields at Jaccard `>= 0.80` or containment `>= 0.85`, plus word-boundary revision stems (`*V2`/`*_v2`/`*New`/`Legacy*`, avoiding false hits on `Renew`, `Threshold`, `Ipv4`, or `Ipv6`).

### Pillar 4 — Semantic `W515` Clone Normalization

Upgrades code-level `W515` AST clone detection across TypeScript, Python, and Rust to match semantically equivalent idioms:

- Early-return `if (c) return a; return b;` ↔ ternary `c ? a : b` (when the `then` branch truly terminates with `return`).
- `x == 'a' || x == 'b'` ↔ `['a', 'b'].includes(x)` / `x in ('a', 'b')` / `matches!(x, "a" | "b")` (including negated chains such as `!(r === 'a' || r === 'b')` ↔ `!['a', 'b'].includes(r)`).
- De Morgan negations and redundant `== true` / `== false` comparisons.
- `.filter(p).length > 0` ↔ `.some(p)` (TS), `len([x for x in xs if p]) > 0` ↔ `any(p for x in xs)` (Python, without mis-equating `bool(genexpr)`), and `.iter().filter(p).count() > 0` ↔ `.iter().any(p)` (Rust, matching literal `0` only).
- Alpha-renamed commutative sorting in Python so parameter renames still detect duplicates.

### Pillar 5 — Contract Hygiene (`W518`/`E518`, `W525`, `W526`)

Brings full 4-target parity across TypeScript, JavaScript (`allowJs`/`checkJs`), Python, and Rust:

- **`W518` / `E518` (`unused_pub`):** checks generated `pub` types, rules, grids, actions, and queries against non-test callers under `caller_roots` (respecting `unused_pub_ignore_areas`, transitive type dependencies, module-alias attribute calls in Python, and `#[cfg(test)]` exclusion + generated-module import checks in Rust).
- **`W525`:** flags hand-written enums, literal unions, interfaces, `@dataclass`/`BaseModel`/`TypedDict` classes, and Rust `enum`/`struct` declarations duplicating generated Canon contracts.
- **`W526`:** flags hand-written member slices/tuples, `z.enum([...])`, literal `dict` lookup tables, and `match` lookup tables duplicating generated Canon enums (honoring `contract_allowlist` and `generated_type_clones`/`generated_member_clones` severities under `[hygiene.clones]` across all 3 targets).

### `W537` — Test Hygiene

Flags low-signal, deceptive, or repetitive tests in TypeScript, Python, and Rust:

- **Vacuous and self-mocking tests:** catches zero-assertion tests, trivial-only assertions (`expect(true).toBe(true)`, `expect(true).not.toBe(false)`, `toBeDefined()`, `assert True`, `assert_eq!(true, true)`, `assert!(true, "msg")`), and self-mocking of the imported subject under test (`vi.mock`/`jest.mock`/`mock.module` with normalized paths, test-scoped `spyOn`, `unittest.mock.patch` on segment boundaries). Recognizes assertion chains (`.not`, `.resolves`, `.rejects`), 2-hop local helper assertions, Python `with raises(...)`, and Rust `#[should_panic]`, `assert_matches!`, and `prop_assert*!`. Allows `mocker.spy`. Supports `test.only`/`test.skip`/`test.concurrent`.
- **Exhaustively bound rule recitation:** flags constant-input assertions against `binds fn` targets referenced by an unconditional `0`-`where` non-`implies` `[pure]` equality (`==`), `match`, or `if` law — both in small loop-free tests (`<= 15` statements) and as direct assertion-level recitations (`expect(fn(1)).toBe(2)`, `assert fn(x=1) == 2`, `assert_eq!(fn(1), 2)`) inside larger tests, while exempting weak inequalities, selective `where` laws, mixed dynamic calls, and setup calls before non-bound pipelines.
- **Unrolled clone groups:** emits one `W537` diagnostic per group of `>= 3` sibling tests sharing an identical literal-erased skeleton while preserving called function names so tests calling distinct functions (`sq`/`neg`/`half`) never collide.

## Downward Ratchet and Cache Invariance

- Every `W534`–`W537` finding carries a stable ratchet key stored in `.canon/hygiene-ratchet.json` (or `ratchet_file` / `--ratchet-file`), including `W536|<file>|island|<name>`, `W536|<file>|twin|<name>`, and `W537|<file>|unrolled|<csvTests>`.
- Duplicate findings with the same base key receive deterministic occurrence ordinals (`#2`, `#3`, ...) sorted by file and span so adding a second `as unknown as Domain` cast in the same file always triggers a `--ratchet` regression.
- Unrolled `W537` clone groups allow monotonic shrinkage (`4 -> 3` tests) with an improvement note while rejecting any newly added member.
- `canon check` persists `specHygieneRatchetKey` in its check cache so warm cached `canon check --ratchet` behaves identically to `canon check --no-cache --ratchet`. Cache keys also hash `binds_fn`, `binds_adapter`, `binds_schema`, non-`pub` rule/law bodies (when code hygiene is enabled), and root + workspace sub-package `package.json` entrypoints.

## Related Documentation

- [Spec Hygiene](./spec-hygiene.md)
- [Diagnostic Codes](./diagnostics.md)
- [CLI and Manifest](./cli-and-manifest.md)
- [Spec Review Checklist](../SPEC_REVIEW.md)
