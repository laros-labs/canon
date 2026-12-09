# Canon Language & Compiler Specification (v0.1–v0.11)

A typed, executable specification language and verification toolchain for human-and-agent software engineering.

In this system, **`.canon` is the single authored source of truth**, and **English prose is a deterministic build preview** (like Markdown to HTML) — never hand-edited.

> **Release Alignment**: Phases 1–5 (`v0.1`–`v0.5`) are shipped (`HEAD`). **Wave 1** is Phase 6 (`v0.6`, base hardening + core language extensions). **Wave 2** is Phase 7 (`v0.7`, `SpecAdapter` & `canon test`). **Wave 3** spans Phases 8–11 (`v0.8` Task Contracts `.task.canon`, symbol-scoped hooks & AST reuse/anti-duplication; `v0.9` Alloy 6.2 backend; `v0.10` `.known.json` ratchet; `v0.11` Z3 / sweeps / `canon doc` / deep Zod / secrets). See §11.2 for the full version matrix.

---

## 1. Project Layout, Manifest, CLI, and Diagnostics

### 1.1 File Discovery & Versioning
- Every specification file begins with `canon 0.6` (the greenfield `v0.6` baseline; no legacy `0.5` dialect exists pre-`v1.0`) and defines **exactly one** `area <name>`. Using another version header emits `E103 UnsupportedSpecVersion`.
- Files live under `<specs_dir>/<area>.canon` (default `specs/<area>.canon`), where the filename stem must equal `<area>` (`E105`).
- In `binds` clauses (`"..." :: Export`), module specifiers starting with `./` or `../` resolve relative to the directory containing `<area>.canon`; bare package/subpath specifiers (`"acme/routing"`) resolve from the workspace root (`canon.toml` directory) using `tsconfig.json` module resolution.
- **Package & Runtime Baseline**: Published as `@laros/canon` (`https://github.com/laros-labs/canon`, MIT license), 100% standalone with zero dependency on `laros`. All code in `src/` uses standard `node:*` built-ins only (`engines.node >= 22.0.0`) with zero `Bun.*` globals so it runs identically on Node 22+ and Bun, with `#!/usr/bin/env node` on `canon` CLI.

### 1.2 Project Manifest (`canon.toml`)

Placed at the repository root:

```toml
[project]
spec_version = "0.6"              # "0.6" (greenfield baseline)
specs_dir    = "specs"
gen_dir      = "tests/.canon-gen"
target       = "typescript"       # Target plugin id ("typescript" | "python" | custom plugin)
locales      = ["en", "es", "ca"] # Used by std::text_axes::languages

[targets.typescript]
tsconfig     = "tsconfig.json"
test_runner  = "bun"              # "bun" | "vitest" | "node"

[targets.python]
# python     = ".venv/bin/python3"
test_runner  = "pytest"           # "pytest" | "unittest"

# Optional project-wide wire codec defaults (Phase 6 / v0.6; overridden by area `codec with` and per-`binds` `with`)
[codec]
field_case   = "preserve"         # "preserve" | "camel"
option       = "null"             # "null" | "undefined"
int          = "bigint"           # "bigint" | "number"

# Code-only areas that have no .canon file yet (usable in `imports code`)
[code_areas]
models  = ["src/models/"]
routing = ["src/scheduler/routing/"]
infra   = ["infra/"]

[verification]
default_bound      = 3            # Default atom/entity bound for Alloy & fast-check pools
alloy_steps        = "1..6"       # Default bounded trace range
alloy_int_bitwidth = 6            # Signed range [-32..31], run with --nooverflow + saturation probe
alloy_jar          = "/opt/alloy/org.alloytools.alloy.dist.jar"
alloy_solver       = "sat4j"      # "sat4j" | "minisat"
z3_timeout_ms      = 5000
fc_runs            = 200          # Default property/sequence runs
fc_max_steps       = 30           # Default max commands per sequence
max_parallel_slots = 2            # OS lockdir semaphore limiting concurrent `canon test` workers (Phase 7 / v0.7)

# Optional per-adapter overrides for slower integration backends
[verification.adapters.postgres]
fc_runs            = 50
fc_max_steps       = 25
concurrency_trials = 5            # Parallel `Promise.all` trials in `--concurrency` mode (Phase 7 / v0.7)

# Optional target-checked repo boundaries & hygiene rules (absorbed from Fabrica)
[boundaries]
siblings_isolated = ["packages/packs/"]
only_in = [
  { packages = ["@anthropic-ai/*"], folders = ["src/core/security/egress/"] },
]
banned_calls = [
  { folders = ["src/core/"], patterns = ["Date.now", "Math.random"] },
]

[hygiene]
max_code_lines = 400
max_test_lines = 600
test_patterns  = ["tests/", "*.test.ts", "*.spec.ts"]
scan_secrets   = false            # Deferred to Phase 11 / v0.11 (`@laros/canon/secrets`)

# Optional governance plugin seam (`governance.enabled` defaults to `false` in `DEFAULT_CANON_CONFIG`;
# defaults to `true` when `[governance]` is present unless `enabled = false`)
# [governance]
# enabled               = true
# require_decisions     = true
# verify_cmd            = "laros canon-verify"
# max_hook_output_lines = 40        # CLI default when omitted
```

### 1.3 CLI Commands & Exit Codes

| Command | Behaviour | Exit `0` | Exit `1` | Exit `2` / `3` |
| :--- | :--- | :--- | :--- | :--- |
| `canon check [--draft] [--json] [--config <path>] [--export-witnesses <dir>] [<files...>]` | Parses, enforces identifier casing, typechecks, checks totality/disjointness, runs dead-action BFS & `example` checks (including `assume`, `invariant`, `[reachable]` laws), runs target plugin boundary/hygiene/`binds` rules, pipes to `[governance].verify_cmd`, runs static `W413`/`E404` Alloy-subset lint (`v0.8+`), and (in `v0.9+`) runs Alloy 6.2 & optionally exports `CanonicalTrace` JSON witnesses. | All checks pass | Any spec, hole (non-draft), boundary, governance (`E701`), or solver error | `2`: CLI/config error; `3`: solver crash |
| `canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]` | Generates artifacts for built-in (`ts`, `python`) or plugged `CanonEmitter` target modules cleanly inside `<out_dir>`. | Artifacts written | Parse/type error or path collision | `2`: usage/target/module error |
| `canon test [--draft] [--adapter <id>] [--runs <n>] [--concurrency] [--replay-witnesses <dir>]` | Generates `<gen_dir>/<area>.oracle.gen.ts` (or `<area>_oracle_gen.py` for Python), acquires an OS lockdir slot (`max_parallel_slots`), replays committed Alloy witnesses and `<area>.known.json` pins, and executes `SpecAdapter` / `[pure]` / `[any]` / `query` / `--concurrency` linearizability runs (Phase 7 / `v0.7`). | All active tests pass & open known failures fail | Unlisted failure, fixed pin regression, or open failure passing | `2`: usage/adapter missing; `3`: runtime crash |
| `canon task <status\|context\|verify\|finish> [--json] [--task <path>] [--config <path>]` | Enforces `.canon/task.canon` delta contracts: prints task diff/budget (`status`), outputs a type-directed Hoogle Reuse Brief (`context`), checks blast-radius scope, anti-weakening, `repro` red-to-green witnesses, IR/TS anti-duplication (`E709`/`W515`), `canon check`, and `canon test` (`verify`), or cleans up `.canon/task.canon` with commit trailers (`finish`) (Phase 8 / `v0.8`). | Gate / context / finish passes | Any contract, scope, weakening, repro, reuse, check, or test violation (`E703`–`E709`) | `2`: missing/malformed contract or git ref error |
| `canon fmt [--check] [--config <path>] [<files...>]` | Formats `.canon` files canonically (2-space indent, aligned `grid` pipe columns, normalized `because "..." ["id"]` tags and imports). When `<files...>` is omitted, auto-discovers `.canon` files under `<specs_dir>`. | Formatted | Diff exists (`--check`) | `2`: syntax error |
| `canon diff [<base_ref>] [--json] [--strict] [--config <path>]` | Compares `<base_ref>` (default `origin/main`) vs working tree at the checked AST + expanded finite-grid level, reporting `changed_symbols` (with `grid_flips`, `old_decisions`, `new_decisions`) and target `code_surface`. `--strict` enforces `[governance]` & `require_decisions`. | Report printed | Breaking/unapproved diff in `--strict` (`E701`) | `2`: git ref error |
| `canon hook pre-tool [--config <path>] [--decision <id>]` | Reads agent `PreToolUse` JSON on stdin (`Edit`/`Write`/`Bash`); when `.canon/task.canon` is active (`v0.8+`), unconditionally locks `*.task.canon`/`canon.toml`/`*.known.json` (unless `CANON_TASK_UNLOCK=1`), enforces `scope.allow_code`, blocks mutating `Bash` on `specs/**`, and runs in-memory `.canon` AST symbol diffing against `base` on `Edit`/`Write`; otherwise blocks writes to `<specs_dir>/**`, `*.canon`, `*.known.json`, `canon.toml` unless unlocked (`CANON_SPEC_UNLOCK=1` / `CANON_DECISION_UNLOCK` / `--decision`); always blocks `--no-verify` / `-n`. Truncates stderr block messages at `governance.max_hook_output_lines` (default `40`). | Tool call allowed | — | `2`: blocked with stderr explanation |
| `canon doc [--out <dir>]` | Renders deterministic English + Markdown/HTML grids, decision provenance badges, and status badges from `.canon` + `.known.json` (zero LLM calls, Phase 11 / `v0.11`). | Docs written | Spec fails `check --draft` | `2`: I/O error |
| `canon known add --finding <ref> <report.json>` | Validates synthetic-only inputs and records a new `open` entry in `<area>.known.json` (Phase 10 / `v0.10`). | Entry added | Duplicate or non-synthetic input | `2`: missing `--finding` |
| `canon bless [<id>]` | Verifies that `open` entry `<id>` now passes across its scoped adapters, transitioning status `open` → `fixed` (Phase 10 / `v0.10`). | Entries blessed | Named entry still fails | `2`: unknown `<id>` |

### 1.4 Structured Diagnostics (`--json`) & Unique Error Code Catalogue

Every diagnostic emits `{ code, severity: "error" | "warning", area, file, span: { start: { line, col, offset }, end: { line, col, offset } }, message, because?, hint? }`. Numeric IDs are unique across errors (`E`) and warnings (`W`):

- **`1xx` Lexical & Syntax**: `E101 UnexpectedToken`, `E102 UnterminatedString`, `E103 UnsupportedSpecVersion`, `E104 ReservedKeyword`, `E105 AreaFileMismatch`, `E106 MalformedGridColumns`, `E107 BinderInGridPattern`, `E108 InvalidIdentifierCase`.
- **`2xx` Resolution, Types & Purity**: `E201 UnresolvedName`, `E202 DuplicateDeclaration`, `E203 ShadowedBuiltin`, `E204 AmbiguousVariant`, `E205 TypeMismatch`, `E206 PartitionIncomplete`, `E207 PartitionOverlap`, `E208 TypeAnnotationRequired`, `E209 RecursiveType`, `E210 RecursiveRule`, `E211 StaticFieldMutation`, `E212 ImpureInPureContext`, `E213 TemporalOutsideReachable`, `E214 ActionCallInExpr`, `E215 DuplicateFieldAssign`, `E216 CrossAreaMutation`, `E217 RationalePolicyViolation` *(including empty or duplicate decision IDs in `Because`)*, `E218 UnqualifiedStateInHyperproperty`, `E219 ExternalFnInOracle`, `E220 StatefulCrossAreaImport`, `E221 MissingOrDuplicateFieldInit`, `E222 UnknownSubsetMember`, `E223 AtomReferencesEntity`, `E224 InconsistentPatternBinders`, `E225 CrossAreaAssume`, `E226 InvalidLatticeOrder` *(cycle, non-unique join/meet/bottom/top, or `min`/`max` on non-linear lattice)*, `E227 PolymorphicOrUnboundedRecursion` *(non-monomorphizable generic cycle or `rec` ADT without inhabited `depth 1` base case)*, `E228 InvalidCallablePhase` *(mutation/`next` in `query`, pre-effect/return in `effect`, or mutation in `check`)*, `E229 ReadsAreaCycle`.
- **`3xx` Decision Rules, Grids & Z3**: `E301 NonFiniteGridParam`, `E302 IncompleteDomain`, `E303 OverlappingClauses`, `E304 DeadClause`, `E305 UnresolvedQuestionHole`, `E306 UndecidableRuleDomain`, `W307 WildcardAbsorbedNewVariant`, `W308 SolverUnknownDeadClause`, `W309 FilterRefinementMayStarve`.
- **`4xx` State, Alloy & Examples**: `E401 ExampleFailed`, `E402 ExampleDisabledRequires`, `E403 AlloyCounterexample`, `E404 AlloyUnsupportedConstruct` *(strictly for `[inductive]` laws or core state declarations that cannot be encoded in Alloy)*, `E405 DeadAction`, `W406 VacuousLaw`, `E407 DanglingEntityReference`, `E408 AssumeReferencesMutableState`, `W409 AlloyIntBoundReached`, `E410 AtomBoundExceeded`, `W411 SkippedExternalFnExample`, `W412 PossiblyDeadAction`, `W413 AlloyLawSliced` *(non-`[inductive]` law or helper rule using Oracle-only constructs such as `List` slicing/folds, `String` concatenation, or `rec` value ADTs — sliced out of Alloy and verified via `fast-check`)*.
- **`5xx` Binds, Boundaries & Hygiene**: `E501 MissingBoundExport`, `E502 ZodShapeMismatch`, `W503 UnverifiedZodRefinement`, `E504 UnauthorizedAreaImport`, `E505 ForeignEnumBranching`, `E506 OracleMismatch`, `E507 ImpureRuleBind`, `E508 UnboundOwnedEnum`, `E509 UnmappedEntityOrAtomHandle`, `E510 MissingAdapterCapability`, `E511 SiblingBoundaryViolation`, `E512 PackageBoundaryViolation`, `E513 BannedCallViolation`, `W514 FileSizeExceeded`, `W515 DuplicateImplementation`.
- **`6xx` Known-Failures Ledger**: `E601 MissingFindingLink`, `E602 NonSyntheticTestData`, `E603 OpenFailureNowPasses`, `E604 FixedPinRegression`, `W605 KnownBugSaturatedSearch`.
- **`7xx` Governance, Provenance & Task Contracts**: `E701 UnapprovedSpecChange`, `W702 SupersededDecisionRef`, `E703 InvalidTaskContract`, `E704 TaskScopeViolation`, `E705 TaskWeakeningViolation`, `E706 TaskIncompleteDiff`, `E707 ReproAlreadyPassesOnBase`, `E708 ReproFailsOnHead`, `E709 ReimplementedExistingSymbol`.

---

## 2. Compiler Pipeline

```mermaid
flowchart TD
  S["specs/<area>.canon"] --> P["Lexer, Case Checker, Parser & Formatter"]
  P --> T["Name Resolver, Type & Purity Checker"]
  T -->|"Finite enumeration & QF_DT+QF_LIA"| Z["Decision Checker (Enumerator / Z3)"]
  T -->|"Alloy-subset atoms, entities, rules, actions, laws"| A["Alloy 6.2 Emitter & Trace Extractor"]
  T -->|"Single canonical evaluator + law checkers"| O["Generated TS Oracle (<area>.oracle.gen.ts)"]
  O -->|"Oracle check during canon check"| EX["Compile-Time Example Verifier"]
  O -->|"binds fn + SpecAdapter + sweeps"| F["fast-check & Vitest/Bun Runner"]
  T -->|"owns code, owns enum, imports"| B["ts.TypeChecker Boundary & Enum Linter"]
  T -->|"Deterministic CNL AST weaver"| D["English + Grid Preview (canon doc)"]
  K["specs/<area>.known.json"] <-->|"Phase 1 pins + Phase 2 action-excluding filter"| F
```

---

## 3. Lexical Rules & Complete Formal Grammar (v0.6 EBNF)

### 3.1 Lexical & Case Rules

1. **Encoding & Comments**: UTF-8. Whitespace is not indentation-sensitive. Line comments `-- ... \n`; non-nesting block comments `/* ... */`.
2. **Unsigned Integer Literals**: `IntLit ::= [0-9]+ ("_" [0-9]+)*`. Signs are **never** part of `IntLit`; `-1` parses as unary `-` applied to `1`, so `x - 1` and `x -1` both lex cleanly as `Ident("x") "-" IntLit("1")`.
3. **Strings & Booleans**: `StringLit` is double-quoted `"..."` with escapes `\"`, `\\`, `\n`, `\r`, `\t`, `\u{XXXX}`. `BoolLit ::= "true" | "false"`.
4. **Enforced Identifier Case (`E108 InvalidIdentifierCase`)**:
   - **Type names** (`lattice`, `enum`, `subset`, `partition`, `record`, `type`, `atom`, `entity`) **must** match `PascalCase` (`^[A-Z][A-Za-z0-9]*$`).
   - **Area, callable, field, variant, label, and variable names** (`area`, `rule`, `grid`, `action`, `law`, `sweep`, `assume`, `invariant`, fields, enum/lattice variants, parameters, `let`/`for any`/`given`/`step` bindings, including state variables `s1, s2: state`) **must** match `snake_case` (`^[a-z][a-z0-9_]*$`). External TypeScript export names after `::` in `Endpoint` (`"module"::ExportName`) are exempt from `E108`.
5. **Hard-Reserved Keywords vs Contextual Names**:
   - **Hard-Reserved Keywords (114)** (alphabetical; mechanically verified against §3.2):
     `action`, `adapter`, `all`, `and`, `any`, `area`, `assume`, `at`, `atom`, `axes`, `because`, `binds`, `bottom`, `bound`, `by`, `canon`, `check`, `choose`, `closure`, `closure_inclusive`, `code`, `codec`, `create`, `create_each`, `depth`, `destroy`, `diff`, `div`, `each`, `effect`, `else`, `entity`, `enum`, `env`, `err`, `example`, `exists`, `expect`, `false`, `fn`, `for`, `given`, `grid`, `guarded`, `historically`, `if`, `implies`, `imports`, `in`, `inductive`, `instances`, `inter`, `invariant`, `is_err`, `is_ok`, `lattice`, `law`, `let`, `live`, `map_empty`, `map_of`, `match`, `mod`, `must_stay`, `next`, `none`, `not`, `ok`, `on`, `once`, `only`, `opaque`, `or`, `otherwise`, `owns`, `partition`, `permutation`, `priority`, `pure`, `query`, `reachable`, `reads`, `rec`, `record`, `refuse`, `requires`, `return`, `rule`, `schema`, `seeds`, `self`, `skip`, `skips`, `some`, `state`, `static`, `step`, `steps`, `subset`, `sweep`, `then`, `top`, `true`, `tuple`, `type`, `unchanged`, `unchanged_all`, `union`, `unit`, `use`, `var`, `when`, `where`, `with`.
     Using any hard-reserved keyword as an identifier triggers `E104 ReservedKeyword`. Built-in `PascalCase` scalar names (`Timestamp`, `Duration`, `AnyResult`) are reserved type names (`E203`), not lexer keywords.
   - **Contextual `FieldName` & `GenBounds` Keys**: `FieldName ::= Ident | Keyword`. Any keyword is legal after `.` (`a.state`, `res.ok`, `item.step`, `req.query`, `cfg.depth`) and before `:` in field declarations, record literals, `create` initializers, `GenBounds`, `CodecOpts`, and `with` updates. Type-bound keys (`len`, `alphabet`) and alphabet names (`ascii_printable`, `utf8`, `digits`, `hex`) are validated contextually inside `GenBounds` by the typechecker rather than reserved globally, keeping `len(x)` and variable names like `digits` or `hex` valid everywhere.
6. **Syntactic Disambiguation Invariants**:
   - **No `{` ambiguity before block bodies**: `HeaderExpr` (used in `if <HeaderExpr> {`, `for each ... where <HeaderExpr> {`, and `match <HeaderExpr> {`) omits unparenthesized `TypeRef { ... }` record literals and `with { ... }` updates.
   - **No `let` vs `in` conflict**: Expression-level `let` uses `;` (`let x = e1; e2`).
   - **Explicit `let` binders in `match` patterns**: `let v` (or subset-narrowing `let v in SubsetRef`) binds variable `v`; bare `snake_case` names match enum/union variants (`| some(running) => ...`).
   - **Semicolon-free statement boundaries**: Every statement in `ActionBody` and `ExampleDecl` starts with a keyword or `(Ident | "state") "." FieldName ":="`, and no expression continues with a bare `Ident`.
   - **Structural-only `|`**: Set operations use `union`, `inter`, `diff`.
   - **Tuples vs grouping vs disjunctive patterns (`v0.6`)**: In `PrimaryType` and `PrimaryNoBraceExpr`, `(x)` is parenthesized grouping whereas `(x, y, ...)` (2+ comma-separated elements) is a tuple type/value. Tuple field projection uses `.0`, `.1` (`IntLit` after `.`, unambiguous because Canon has no floating-point literals). In `Pattern`, `(p1, p2)` retains its `v0.5` meaning (parenthesized `any_of` disjunction), while `tuple(p1, p2, ...)` matches tuple constructors with zero lookahead ambiguity.
   - **Set comprehension vs set literal vs anonymous record (`v0.6`)**: Inside `{ ... }`, `FieldName ":"` (with 2+ fields) parses an anonymous record literal; otherwise parse the first `Expr`, then `"for"` branches to a set comprehension `{ expr for x in iter where? }` and `"," | "}"` branches to a set literal.
   - **Closure binder syntax without higher-order function types (`v0.6`)**: `closure(x in roots: step_expr)` and `closure_inclusive(x in roots: step_expr)` reuse `all(x in S: P)` binder syntax so `SemType` requires zero general arrow types.

### 3.2 Complete EBNF

```ebnf
SpecFile        ::= VersionHeader AreaHeader UseDecl* Decl*
VersionHeader   ::= "canon" IntLit "." IntLit

AreaHeader      ::= "area" Ident AreaClause*
AreaClause      ::= "owns" "code" StringLit ("," StringLit)*
                  | "owns" "enum" Ident ("," Ident)*
                  | "guarded" StringLit ("," StringLit)*
                  | "imports" "only" Ident ("," Ident)*
                  | "imports" "code" Ident ("," Ident)*
                  | "reads" Ident ("," Ident)*                     (* [v0.6] read-only entity/state access *)
                  | "codec" CodecOpts                              (* [v0.6] area default CodecOptions *)
                  | "binds" "schema" TypeRef "=" Endpoint CodecOpts?
                  | "binds" "fn" Ident FnSig? "=" Endpoint CodecOpts?
                  | "binds" "adapter" Ident "=" Endpoint

FnSig           ::= "(" ParamList? ")" "->" TypeExpr
Endpoint        ::= StringLit "::" Ident
CodecOpts       ::= "with" "{" FieldInitList "}"

UseDecl         ::= "use" Ident "::" (Ident | "{" Ident ("," Ident)* ","? "}")

Decl            ::= LatticeDecl
                  | EnumDecl
                  | TypeDecl
                  | AtomDecl
                  | EntityDecl
                  | StateDecl
                  | AssumeDecl
                  | InvariantDecl
                  | RuleDecl
                  | GridDecl
                  | CheckDecl                                      (* [v0.6] *)
                  | EffectDecl                                     (* [v0.6] *)
                  | QueryDecl                                      (* [v0.6] *)
                  | ActionDecl
                  | LawDecl
                  | SweepDecl
                  | ExampleDecl

(* --- Finite, Algebraic & Refined Types --- *)
LatticeDecl     ::= "lattice" Ident "=" Ident ("<" Ident)+
                  | "lattice" Ident "{" LatticeChain ("," LatticeChain)* ","? "}" (* [v0.6] partial-order Hasse chains *)
LatticeChain    ::= Ident ("<" Ident)+                             (* [v0.6] *)

EnumDecl        ::= "enum" Ident "=" Ident ("|" Ident)* EnumSubDecl*
EnumSubDecl     ::= "subset" Ident "=" Ident ("|" Ident)*
                  | "partition" Ident "{" SubsetBind ("," SubsetBind)* ","? "}"
SubsetBind      ::= Ident "=" Ident ("|" Ident)*

TypeDecl        ::= "rec"? "record" Ident TypeParams? ("depth" IntLit)? "{" FieldDecl* "}"
                  | "rec"? "type" Ident TypeParams? ("depth" IntLit)? "=" TypeDef
                  | "opaque" "type" Ident                          (* [v0.6] nominal uninterpreted sort *)
TypeParams      ::= "<" Ident ("," Ident)* ">"                     (* [v0.6] compile-time monomorphized *)

TypeDef         ::= VariantDecl ("|" VariantDecl)+               (* tagged union, >= 2 variants *)
                  | TypeExpr ("where" Expr)?                     (* domain refinement over `self` *)

FieldDecl       ::= FieldName ":" TypeExpr ","?
TypeRef         ::= (Ident "::")? Ident
QualifiedName   ::= Ident ("::" Ident ("::" Ident)?)?

TypeExpr        ::= PrimaryType "?"?
                  | TypeRef "in" "{" Ident ("," Ident)* "}"      (* inline finite enum subset *)

PrimaryType     ::= TypeRef ("<" TypeExpr ("," TypeExpr)* ">")? GenBounds?
                  | "{" FieldDecl+ "}"
                  | "(" TypeExpr ("," TypeExpr)+ ")"               (* [v0.6] tuple type, >= 2 elems *)

GenBounds       ::= "(" FieldInitList ")"                        (* Contextual keys: len: a..b, alphabet: ascii_printable|utf8|digits|hex *)

VariantDecl     ::= Ident ("(" TypeExpr ("," TypeExpr)* ")")?

ParamList       ::= Param ("," Param)*
Param           ::= Ident ":" TypeExpr

(* --- Pure Rules, Finite Grids, Checks, Effects & Queries --- *)
RuleDecl        ::= "rule" Ident TypeParams? "(" ParamList? ")" "->" TypeExpr
                    ("by" "priority")?
                    Because
                    RuleBody

RuleBody        ::= "=" Expr
                  | "{" SkipClause* WhenClause+ OtherwiseClause? "}"

WhenClause      ::= "when" Expr "=>" Outcome
OtherwiseClause ::= "otherwise" "=>" Outcome                     (* legal ONLY with `by priority` *)

GridDecl        ::= "grid" Ident "(" ParamList ")" "->" TypeExpr
                    Because
                    "{" SkipClause* GridHeader GridRow+ "}"

SkipClause      ::= "skip" "when" Expr Because
GridHeader      ::= "|" (Ident "|")+ "=>" Ident "|"
GridRow         ::= "|" (Pattern "|")+ "=>" Outcome "|"

Pattern         ::= SinglePattern ("," SinglePattern)*
SinglePattern   ::= "_"
                  | "in" TypeRef
                  | "(" Pattern ")"
                  | PatternAtom

PatternAtom     ::= "true" | "false" | "none"
                  | "let" Ident ("in" TypeRef)?                  (* valid in `match`; rejected in `grid` with E107 *)
                  | "some" "(" Pattern ")"
                  | "ok" "(" Pattern ")"
                  | "err" "(" Pattern ")"
                  | "tuple" "(" Pattern ("," Pattern)+ ")"       (* [v0.6] tuple pattern *)
                  | "{" (Ident ("," Ident)*)? "}"
                  | TypeRef "{" (FieldPat ("," FieldPat)* ","?)? "}"
                  | QualifiedName ("(" SinglePattern ("," SinglePattern)* ")")?

FieldPat        ::= FieldName ":" SinglePattern
Outcome         ::= Expr
                  | "?" ("(" StringLit ")")?

(* --- Atoms, Entities, Singleton State, Assumptions, Invariants, Actions --- *)
AtomDecl        ::= "atom" Ident ("bound" IntLit)? ("{" FieldDecl* "}")?

EntityDecl      ::= "entity" Ident ("bound" IntLit)? "{" EntityField* "}"
EntityField     ::= ("static" | "var")? FieldName ":" TypeExpr ","? (* omitted mutability defaults to static *)

StateDecl       ::= "state" "{" StateField+ "}"
StateField      ::= FieldName ":" TypeExpr "=" Expr ","?

AssumeDecl      ::= "assume" Ident Because "{" Expr "}"
InvariantDecl   ::= "invariant" Ident ("[" "inductive" "]")? Because "{" Expr "}"

CheckDecl       ::= "check" Ident "(" ParamList? ")" "!" TypeExpr Because "{" CheckStmt* "}" (* [v0.6] *)
CheckStmt       ::= "let" Ident (":" TypeExpr)? "=" Expr
                  | RefuseClause
                  | "check" QualifiedName "(" ArgList? ")"

EffectDecl      ::= "effect" Ident "(" ParamList? ")" Because "{" EffectStmt* "}" (* [v0.6] *)

QueryDecl       ::= ("@" Ident)* "query" Ident "(" ParamList? ")" (* [v0.6] *)
                    ("->" TypeExpr)? ("!" TypeExpr)?
                    Because "{" QueryBody "}"
QueryBody       ::= RequiresClause* (CheckCallStmt | NonAllocLetStmt | RefuseClause)* ReturnStmt?
NonAllocLetStmt ::= "let" Ident (":" TypeExpr)? "=" Expr

ActionDecl      ::= "env"? ("@" Ident)* "action" Ident "(" ParamList? ")"
                    ("->" TypeExpr)?
                    ("!" TypeExpr)?
                    Because
                    "{" ActionBody "}"

ActionBody      ::= RequiresClause*
                    PreEffectStmt*
                    EffectStmt*
                    ReturnStmt?

RequiresClause  ::= "requires" Expr
PreEffectStmt   ::= LetStmt | RefuseClause | CheckCallStmt       (* interleaved top-to-bottom in v0.6 *)
LetStmt         ::= "let" Ident (":" TypeExpr)? "=" (CreateExpr | CreateEachExpr | ChooseExpr | Expr)
CreateExpr      ::= "create" TypeRef "{" FieldInitList? "}" ("when" Expr)? (* `Area::Entity` valid only in `example` `given` seeding `reads`; `E216` in `action` *)
CreateEachExpr  ::= "create_each" Ident "in" Expr "=>" Ident "{" FieldInitList? "}" (* [v0.6] *)
ChooseExpr      ::= "choose" Ident (":" TypeExpr | "in" Expr) ("where" Expr)? (* [v0.6] *)
CheckCallStmt   ::= "check" QualifiedName "(" ArgList? ")"       (* [v0.6] *)
RefuseClause    ::= "refuse" "when" Expr "=>" Expr

EffectStmt      ::= LValue ":=" Expr
                  | "destroy" Ident
                  | "effect" QualifiedName "(" ArgList? ")"      (* [v0.6] single-frame inline effect *)
                  | "if" HeaderExpr "{" EffectStmt* "}" ("else" "{" EffectStmt* "}")?
                  | "for" "each" Ident ":" TypeRef ("where" HeaderExpr)? "{" EffectStmt* "}"

LValue          ::= (Ident | "state") "." FieldName
ReturnStmt      ::= "return" Expr

(* --- Laws, Sweeps, Examples --- *)
LawDecl         ::= "law" Ident "[" LawModifiers "]"
                    Because
                    "{" LawBody "}"

LawModifiers    ::= LawMode ("," LawOpt)* ("on" LawTarget ("," LawTarget)*)?
LawTarget       ::= Ident | "@" Ident                              (* [v0.6] `@tag` matrix target *)
LawMode         ::= "pure" | "any" | "reachable"
LawOpt          ::= "inductive"
                  | "steps" IntLit (".." IntLit)?

LawBody         ::= ("for" "any" QuantItem ("," QuantItem)* ("where" Expr)? ":")?
                    Expr

QuantItem       ::= Ident ("," Ident)* ":" QuantDomain
                  | "step" Ident? ("(" (StepParam ("," StepParam)*)? ")")? ("->" Ident)?
StepParam       ::= Ident (":" TypeExpr)?                          (* optional type for `@tag` laws *)

QuantDomain     ::= "state"
                  | "permutation" "(" Expr ")"
                  | TypeExpr

SweepDecl       ::= "sweep" Ident "on" QualifiedName
                    Because
                    "{"
                      "seeds" "[" StringLit ("," StringLit)* ","? "]"
                      "axes" "[" QualifiedName ("," QualifiedName)* ","? "]"
                      ("skips" "[" QualifiedName ("," QualifiedName)* "]" Because)*
                      ("must_stay" "[" StringLit ("," StringLit)* ","? "]")?
                      "expect" "(" Ident "," Ident "," Ident ")" ":" Expr
                    "}"

(* All `given` bindings MUST precede `let`, `step`, and `expect` statements *)
ExampleDecl     ::= "example" StringLit
                    Because
                    "{" GivenStmt* ExampleRunStmt+ "}"

GivenStmt       ::= "given" Ident ":" TypeRef ("{" FieldInitList? "}")?
                  | "given" Ident "=" (CreateExpr | Expr)

ExampleRunStmt  ::= "let" Ident (":" TypeExpr)? "=" Expr
                  | "step" (StepBind "=")? Ident "(" ArgList? ")" (* `Ident` names an `action` or `query` (state unchanged on `query`); `query`s are also callable inside `let`/`expect` *)
                  | "expect" Expr

StepBind        ::= Ident
                  | "ok" "(" Ident ")"
                  | "err" "(" Ident ")"

Because         ::= "because" StringLit ("[" StringLit ("," StringLit)* ","? "]")?

(* --- Expressions (lowest to highest precedence) --- *)
Expr            ::= LetExpr
                  | IfExpr
                  | MatchExpr
                  | QuantifiedExpr
                  | ImpliesExpr

LetExpr         ::= "let" Ident (":" TypeExpr)? "=" Expr ";" Expr
IfExpr          ::= "if" Expr "then" Expr "else" Expr
MatchExpr       ::= "match" ("by" "priority")? HeaderExpr "{" MatchArm+ "}"
MatchArm        ::= "|" Pattern "=>" Expr

QuantifiedExpr  ::= ("all" | "exists") "(" Ident "in" Expr ":" Expr ")"
ImpliesExpr     ::= OrExpr ("implies" ImpliesExpr)?              (* right-associative *)
OrExpr          ::= AndExpr ("or" AndExpr)*
AndExpr         ::= LabeledNotExpr ("and" LabeledNotExpr)*
LabeledNotExpr  ::= ("@" Ident ":")? NotExpr
NotExpr         ::= "not" NotExpr | CmpExpr
CmpExpr         ::= SetExpr (CmpOp SetExpr)?                     (* non-associative *)
CmpOp           ::= "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "not" "in"
SetExpr         ::= RangeExpr (("union" | "inter" | "diff") RangeExpr)*
RangeExpr       ::= AddExpr (".." AddExpr)?
AddExpr         ::= MulExpr (("+" | "-") MulExpr)*
MulExpr         ::= UnaryExpr (("*" | "div" | "mod") UnaryExpr)*
UnaryExpr       ::= "-" UnaryExpr | PostfixExpr

PostfixExpr     ::= PrimaryExpr PostfixOp*
PostfixOp       ::= "." (FieldName | IntLit)                       (* [v0.6] `.0`, `.1` tuple projection *)
                  | "(" ArgList? ")"
                  | "with" "{" FieldInitList "}"

HeaderExpr      ::= ImpliesNoBraceExpr
ImpliesNoBraceExpr ::= OrNoBraceExpr ("implies" ImpliesNoBraceExpr)?
OrNoBraceExpr   ::= AndNoBraceExpr ("or" AndNoBraceExpr)*
AndNoBraceExpr  ::= ("@" Ident ":")? NotNoBraceExpr ("and" ("@" Ident ":")? NotNoBraceExpr)*
NotNoBraceExpr  ::= "not" NotNoBraceExpr | CmpNoBraceExpr
CmpNoBraceExpr  ::= SetNoBraceExpr (CmpOp SetNoBraceExpr)?
SetNoBraceExpr  ::= RangeNoBraceExpr (("union" | "inter" | "diff") RangeNoBraceExpr)*
RangeNoBraceExpr ::= AddNoBraceExpr (".." AddNoBraceExpr)?
AddNoBraceExpr  ::= MulNoBraceExpr (("+" | "-") MulNoBraceExpr)*
MulNoBraceExpr  ::= UnaryNoBraceExpr (("*" | "div" | "mod") UnaryNoBraceExpr)*
UnaryNoBraceExpr ::= "-" UnaryNoBraceExpr | PostfixNoBraceExpr
PostfixNoBraceExpr ::= PrimaryNoBraceExpr ("." (FieldName | IntLit) | "(" ArgList? ")")*

ArgList         ::= Expr ("," Expr)*
FieldInitList   ::= FieldInit ("," FieldInit)* ","?
FieldInit       ::= FieldName ":" Expr
MapEntry        ::= Expr "->" Expr

PrimaryExpr     ::= PrimaryNoBraceExpr
                  | TypeRef "{" FieldInitList? "}"               (* `record` literal only; never `atom` or `entity` *)

PrimaryNoBraceExpr ::= Literal
                  | "unit" | "none" | "self" | "unchanged_all"
                  | "state" "." FieldName
                  | BuiltinCall
                  | QualifiedName
                  | "{" "}"
                  | "{" Expr "for" Ident "in" Expr ("where" Expr)? "}" (* [v0.6] set comprehension *)
                  | "{" Expr ("," Expr)* ","? "}"
                  | "{" FieldInit ("," FieldInit)+ ","? "}"
                  | "[" "]"
                  | "[" Expr ("," Expr)* ","? "]"
                  | "[" Expr "for" Ident "in" Expr ("where" Expr)? "]"
                  | "(" Expr ("," Expr)* ")"                       (* [v0.6] 1 = group, >=2 = tuple *)

BuiltinCall     ::= ("some" | "ok" | "err" | "is_ok" | "is_err" | "live" | "instances"
                    | "bottom" | "top" | "at" | "next" | "once" | "historically"
                    | "map_empty" | "unchanged")
                    "(" ArgList? ")"
                  | ("closure" | "closure_inclusive") "(" Ident "in" Expr ":" Expr ")" (* [v0.6] *)
                  | "map_of" "(" "[" (MapEntry ("," MapEntry)* ","?)? "]" ")"

Literal         ::= IntLit | StringLit | BoolLit
```

---

## 4. Built-in Types, Lattices, Generics, Standard Library, and Ordering

### 4.1 Inductive Definition of Finite Types & Symbolic Decision Checking (Maranget)

A type $T$ is **Finite** (eligible as a `grid` parameter, with per-parameter cardinality $|T| \le 16{,}384$ via `GRID_MAX_CARDINALITY`, `E301`) iff $T$ is `Unit`, `Bool`, `lattice` (linear or partial-order), `enum` or subset, `U?` ($U$ Finite), `Result<A, B>` ($A, B$ Finite), `Set<U>` ($U$ Finite, $|U| \le 12$ via `GRID_SET_ELEM_MAX_CARDINALITY = 12`), `record` of Finite fields, tuple `(T_1, ..., T_k)` ($T_i$ Finite), or a non-recursive tagged union of Finite payloads (`rec` ADTs are non-finite, `E301`).

- **Symbolic Pattern-Matrix Engine (`skip`-free grids & `match`) vs Product Enumerator (`skip when`, `MAX_PRODUCT_DOMAIN = 65,536`)**:
  - In `v0.6` (`src/core/decision/maranget.ts`), structural `grid`s and `match` expressions replace brute-force Cartesian product enumeration with **Maranget's symbolic pattern-matrix usefulness algorithm** $\mathcal{U}(P, \vec{q})$:
    1. **Set Column Lowering**: Any column of type `Set<U>` with finite universe $U = \{u_1, \dots, u_m\}$ ($m \le 12$) expands symbolically into an $m$-column `Bool` tuple `(u_1 in s, ..., u_m in s)`, where set pattern `{a, b}` compiles to `(true_for_a, true_for_b, false_elsewhere)` and `in SubsetS` (or wildcard `_`) splits cleanly into constructor cases.
    2. **Checks (`E302`, `E303`, `E304`, `W307`)**:
       - *Exhaustiveness (`E302`)*: $\mathcal{U}(P, (\_, \dots, \_)) = \text{true}$ yields a concrete uncovered witness tuple directly from the specialization tree without materializing $10^{12}+$ cells.
       - *Overlap (`E303`)*: For row $i$ against row $j < i$, intersect pattern rows $P_i \cap P_j$; non-empty intersection yields a concrete overlap witness.
       - *Dead Clause (`E304`)*: Row $i$ is dead iff $\neg\mathcal{U}(P_{0..i-1}, P_i)$.
       - *`grid_flips` in `canon diff`*: Compare decision trees $T_{\text{old}}$ vs $T_{\text{new}}$ symbolically by intersecting leaf pairs $(L_{\text{old}}, L_{\text{new}})$ whose normalized outcome ASTs differ (respecting `skip when` preconditions).

The built-in opaque type `AnyResult` (assigned to wildcard `step -> res` result bindings in laws) represents the heterogeneous outcome of any action: it is non-finite (`finiteCardinality` is `null`), accepted by `is_ok(r)` and `is_err(r)`, lowers to `unknown` in generated TypeScript, and cannot be shadowed (`E203`).

### 4.2 Refinement Types (`where`), `GenBounds`, and Backend Handling

`type T = Base where P(self)`, `String(len: a..b, alphabet: K)`, and `List<U>(len: a..b)` define semantic subtypes (`T <: Base`):

1. **Dynamic Oracle & Boundary Enforcement**: Every value constructed at or marshaled into type `T` (`let x: T = ...`, `create`, `create_each`, `:=`, `return`, `binds fn` boundary, `hydrate`) evaluates $P(\text{val})$ (or length/alphabet bounds) and traps with `SpecRefinementError` on violation.
2. **Recognized Generator Forms vs Filter Fallback (`W309`)**:
   - **Direct generation (zero rejection)**: `String(len: a..b, alphabet: K)`, `List<U>(len: a..b)`, and `Int`/`Timestamp`/`Duration` `where ...` conjunctions of constant linear bounds (`lo <= self`, `self < hi`, etc., merged into `[min, max]`).
   - **Arbitrary predicates** (e.g., `Int where self mod 7 == 3` or multi-field `record` refinements): `fast-check` generates the underlying `Base` (intersected with any extracted linear interval) wrapped in `.filter(v => evalPred(v))` (capped at 1,000 draws per sample) and `canon check` emits warning `W309 FilterRefinementMayStarve`.
3. **Backend Solver Treatment**:
   - **Z3 (`QF_DT + QF_LIA + QF_UF`, Phase 11 / `v0.11`)**: Linear `Int`/`Timestamp`/`Duration`, `opaque` equality (`QF_UF`), and finite-field `record`/`tuple`/`union` `where` predicates are encoded directly in SMT-LIB2 (assumed on inputs, proved on `rule` outputs of type `T`). Because `String` and `List` lie outside `QF_DT + QF_LIA + QF_UF` (avoiding undecidable/fragile `QF_SLIA` word equations), Z3 leaves `String(...)` and `List(...)` values as uninterpreted sorts during `rule` guard analysis (skipping static output-bound proof on string/list bounds and deferring to dynamic oracle checks; branching on `len(...)` without `by priority` + `otherwise` still raises `E306`).
   - **Alloy 6 (Phase 9 / `v0.9`, statically pre-checked via `W413`/`E404` in `v0.8+`)**: Alloy-subset `where` predicates compile to predicate `wf_T[v]`, included in the global state well-formedness predicate `wf_state` (assumed on pre-states of `[inductive]`/`[any]` checks and asserted on post-states of every `action`).

### 4.2a (`v0.6`) Domain Scalars, Partial-Order Lattices, Opaque Sorts, Generics & Bounded `rec` ADTs

1. **Opaque / Branded Sorts (`opaque type Name`)**:
   - Nominal distinct types supporting `==`, `!=`, and `<_canon` ordering only (never structural field access or string ops).
   - Lowers to `(declare-sort Name 0)` in Z3 (`QF_UF`), a finite `sig Name {}` with scope `default_bound` in Alloy, and branded `string` (or `CodecOptions.wire`) in TypeScript (`E223`-free, usable in `atom`, `entity`, `record`, `Map`).
2. **Nominal Logical Time (`Timestamp`, `Duration`)**:
   - Built-in nominal `Int`-backed sorts constructed via `timestamp_of(Int)` / `duration_of(Int)` and unwrapped via `ticks_of(x) -> Int`.
   - **Dimensional Type Rules** (`E205` on mismatch): `Timestamp + Duration -> Timestamp`, `Duration + Timestamp -> Timestamp`, `Timestamp - Duration -> Timestamp`, `Timestamp - Timestamp -> Duration`, `Duration + Duration -> Duration`, `Duration - Duration -> Duration`, `Duration * Int -> Duration`, `Duration div Int -> Duration`, and ordered comparisons (`<`, `<=`, `>`, `>=`, `min`, `max`) within the same sort (`Timestamp` or `Duration`). `Timestamp + Timestamp` and `Timestamp * Int` are `E205` errors.
   - Lowers to linear `Int` in Z3 `QF_LIA` and 6-bit logical ticks in Alloy (`W409`-probed).
   - *Why `Decimal` / `Real` is excluded from Core:* Arbitrary-precision real multiplication (`rate * amount`) pushes Z3 into undecidable non-linear mixed arithmetic (`QF_NIRA`) and has no Alloy counterpart. Model monetary/quota quantities as scaled minor-unit `Int`s (`type Cents = Int where self >= 0`) and keep arbitrary-precision scientific/decimal math in host code behind `binds fn`.
3. **Partial-Order `lattice`s**:
   - Syntax `lattice Cap { read < admin, write < admin, read < owner, write < owner }` declares covering chains of a Hasse diagram.
   - Phase 2 (`src/core/resolver/validation.ts`) computes transitive closure + reflexive reduction in $O(|L|^3)$ and verifies: (a) strict acyclicity, (b) unique `bottom(L)` and `top(L)`, and (c) unique least upper bound `join(a, b)` ($\sqcup$) and greatest lower bound `meet(a, b)` ($\sqcap$) for every pair `(a, b)` (`E226 InvalidLatticeOrder` on violation).
   - Calling `min`/`max` on a non-linear partial-order lattice emits `E226` (use `meet`/`join` or `meet_of`/`join_of`). Compiles to finite enum lookup tables in TS, Alloy, and Z3.
4. **Tuples `(A, B, ...)`**:
   - Positional product types (`>= 2` elements) with `.0`, `.1` projection, destructurable in `match` via `tuple(p0, p1, ...)`. Finite iff all elements are finite; inline-flattened in Alloy; `QF_DT` in Z3. Tuple-keyed maps `Map<(Account, Vault), Role>` replace synthetic join-table `entity` pools.
5. **Compile-Time Monomorphized Generics (`<T>`)**:
   - `record Page<T>`, `type Range<T>`, and pure `rule unwrap_page<T>(...)` are typechecked polymorphically in Phase 2, then **monomorphized** to concrete symbols (`Page__Hold`) in `src/core/ir/monomorphize.ts` before Core IR lowering (`src/core/ir/lower.ts`) so TS codegen, `SpecAdapter`, Alloy, and Z3 remain 100% monomorphic.
   - Expanding type recursion (e.g., `record Box<T> { inner: Box<List<T>> }`) is rejected in $O(|Types|)$ during instantiation expansion with `E227 PolymorphicOrUnboundedRecursion`.
6. **Bounded Recursive Value ADTs (`rec ... depth N`)**:
   - Syntax `rec type FilterExpr depth 4 = ...` or `rec record FolderNode depth 4 { ... }` permits structural value recursion bounded by depth $N \ge 1$, provided at least one base variant/branch is inhabited at `depth 1` (`E227` otherwise).
   - **Backend policy**: Generates via `fc.letrec` capped at `N` in TS arbitraries; non-finite for `grid` (`E301`); encoded as `declare-datatypes` in Z3; **sliced out of Alloy** (`W413 AlloyLawSliced` on non-`[inductive]` laws, `E404` on `[inductive]` laws). *Design rule:* Stateful hierarchies (`Vault`, `Task`, `Folder`) **must** use `entity`/`atom` parent/edge fields + `closure`, never `rec` value trees.

### 4.3 Built-in Functions Catalogue

User declarations cannot shadow any built-in below (`E203`). **Backend Eligibility**: `All` = TS Oracle + Alloy 6 + Z3; `Alloy+Oracle` = TS Oracle + Alloy 6 (never in pure unbounded-`Int` Z3 `rule`s); `Oracle+Z3` = TS Oracle + Z3 (sliced in Alloy via `W413` if non-`[inductive]`); `Oracle-only` = TS Oracle + `fast-check` (uninterpreted in Z3, sliced out of Alloy via `W413`).

| Function / Form | Signature | Backend | Semantics |
| :--- | :--- | :--- | :--- |
| `bottom(L)` / `top(L)` | `(type L: lattice) -> L` | `All` | Least / greatest element of `lattice L` |
| `join(a, b)` / `meet(a, b)` *(v0.6)* | `(L, L) -> L` (`L: lattice`) | `All` | Least upper bound / greatest lower bound in `lattice L` |
| `join_of(c, d)` / `meet_of(c, d)` *(v0.6)* | `(Set<L> \| List<L>, L) -> L` | `Alloy+Oracle` | Order-independent lattice fold (`d` if empty); total even on cycles |
| `min(a, b)` / `max(a, b)` | `(T, T) -> T` (`T`: `Int \| Timestamp \| Duration \| linear lattice`) | `All` | Lesser / greater of two totally ordered values (`E226` on partial lattice) |
| `min_of(c, default)` / `max_of(c, default)` | `(Set<T> \| List<T>, T) -> T` | `Alloy+Oracle` | Fold `min`/`max` over collection (`default` if empty) |
| `closure(x in roots: step)` *(v0.6)* | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>` | `Alloy+Oracle` | Strict non-reflexive transitive closure ($1+$ steps) from `roots` |
| `closure_inclusive(x in roots: step)` *(v0.6)* | `(roots: T \| Set<T>, step: T? \| Set<T>) -> Set<T>` | `Alloy+Oracle` | Reflexive-transitive closure ($0+$ steps) including `roots` |
| `size(s)` / `count(s)` *(v0.6 alias)* / `is_empty(s)` | `(Set<T> \| Map<K, V>) -> Int` / `Bool` | `All` | Cardinality / emptiness test |
| `union_all(sets)` *(v0.6)* | `(Set<Set<T>> \| List<Set<T>>) -> Set<T>` | `Alloy+Oracle` | Distributed union over a collection of sets |
| `disjoint(a, b)` / `subset_of(a, b)` *(v0.6)* | `(Set<T>, Set<T>) -> Bool` | `All` | `is_empty(a inter b)` / `size(a diff b) == 0` |
| `to_set(xs)` / `to_list(s)` *(v0.6)* | `(List<T>) -> Set<T>` / `(Set<T>) -> List<T>` | `Oracle-only` | Set conversion / canonical `<_canon`-sorted list |
| `sum(c)` *(v0.6)* | `(Set<T> \| List<T>) -> T` (`T: Int \| Duration`) | `Alloy+Oracle` | Arithmetic sum (`sum([expr for x in set_expr where?])` is first-class `Alloy+Oracle` bag comprehension without `W413`; `sum({ expr ... })` deduplicates equal values before summing; `W409`-probed in Alloy) |
| `len(x)` | `(String \| List<T>) -> Int` | `Oracle-only` | Unicode code-point count of `String` or element count of `List<T>` |
| `first(xs)` / `last(xs)` / `nth(xs, i)` *(v0.6)* | `(List<T>[, Int]) -> T?` | `Oracle-only` | Safe `none` on out-of-bounds |
| `slice(xs, a, b)` / `flatten(xss)` *(v0.6)* | `(List<T>, Int, Int) -> List<T>` / `(List<List<T>>) -> List<T>` | `Oracle-only` | Clamped code/element slice / 1-level list flatten |
| `concat(a, b)` | `(List<T>, List<T>) -> List<T>` | `Oracle-only` | List concatenation |
| `contains(s, sub)` / `starts_with` / `ends_with` *(v0.6)* | `(String, String) -> Bool` | `Oracle-only` | Substring / prefix / suffix predicates |
| `concat_str(a, b)` / `trim(s)` / `lower_ascii(s)` / `upper_ascii(s)` *(v0.6)* | `(String[, String]) -> String` | `Oracle-only` | Pure string transforms (uninterpreted in Z3; atom-abstracted in Alloy) |
| `timestamp_of(i)` / `duration_of(i)` / `ticks_of(t)` *(v0.6)* | `Int <-> Timestamp \| Duration` | `All` | Nominal logical time constructors & accessor |
| `get(m, k)` | `(Map<K, V>, K) -> V?` | `All` | Returns `some(v)` if `k` present, else `none` |
| `put(m, k, v)` / `remove(m, k)` | `(Map<K, V>, K, V) -> Map<K, V>` | `All` | Functional map update / key removal |
| `keys(m)` / `values(m)` *(v0.6)* / `entries(m)` *(v0.6)* | `Map<K, V> -> Set<K> \| Set<V> \| List<(K, V)>` | `Alloy+Oracle` | Key set / value set / `<_canon`-sorted entry list (`entries` `Oracle-only`) |
| `unwrap_or(opt, fallback)` | `(T?, T) -> T` | `All` | Unwraps `some(v)` or returns `fallback` |
| `is_ok(r)` / `is_err(r)` | `(Result<T, E> \| AnyResult) -> Bool` | `All` | Result tag predicates |
| `instances(X)` | `(type X: atom \| entity) -> Set<X>` | `Alloy+Oracle` | Fixed universe of `atom X` or current live set $\text{live}_X(S)$ of `entity X` |
| `live(e)` | `(E: entity) -> Bool` | `Alloy+Oracle` | Equivalent to `e in instances(E)` |
| `at(s_var, expr)` | `(state, T) -> T` *(multi-state `[any]` laws)* | `Alloy+Oracle` | Evaluates `StateReader` operations inside `expr` against state snapshot `s_var` |
| `next(expr)` | `(T) -> T` *(reachable `step` laws & `v0.6` `return`)* | `Alloy+Oracle` | Evaluates `StateReader` operations inside `expr` against post-state $S'$ |
| `once(p)` / `historically(p)` | `(Bool) -> Bool` *(reachable laws)* | `Alloy+Oracle` | Inclusive past temporal operators over $S_0 \dots S_t$ |
| `unchanged(target, ...)` | `(entity \| state.field, ...) -> Bool` | `Alloy+Oracle` | Asserts live set & all `var` fields of named targets equal in $S$ and $S'$ |
| `unchanged_all` | `Bool` *(reachable `step` laws)* | `Alloy+Oracle` | Expands to `unchanged(...)` across all declared `entity` types and `state` fields |

### 4.4 Canonical Total Order (`<_canon`) & UTF-32 Code-Point String Note

Set comprehensions `{f(x) for x in set_expr}`, `[f(x) for x in set_expr]`, `create_each` over sets, `for each x: E`, and JSON set serialization iterate in canonical total order `<_canon`: `Unit` < `Bool` (`false < true`) < `Int` / `Timestamp` / `Duration` (numeric) < `String` (**Unicode scalar code-point order**) < `lattice`/`enum` (declaration order; for partial-order lattices, declaration order of identifiers across `LatticeChain`s) < `atom`/`entity`/`opaque` handles (numeric index `E#1 < E#2 < E#10` or canonical string order for `opaque`) < `Option` (`none < some(x)`) < `Result` (`err < ok`) < `List`/`Set` (lexicographic) < `tuple` (element-wise lexicographic) < `record` (field declaration order) < tagged `union` (variant declaration order, then payload tuple).

*Implementation Warning for TS Oracle*: JavaScript `<` and `Array.prototype.sort()` compare UTF-16 code units, ordering BMP U+E000..U+FFFF *after* astral plane characters (U+10000+ surrogate pairs `0xD800..0xDFFF`). The generated TS oracle **must** compare strings by iterating Unicode code points (`for (const cp of str)` / `codePointAt`), never raw UTF-16 `<`.

### 4.5 Integer `div` / `mod` Semantics

Both `div` and `mod` operate on arbitrary-precision `Int` (`bigint`) values and abort/throw on a zero divisor (`b == 0`):
- **`a div b`**: **Truncated integer division toward zero** (matching JS/TS `bigint` `/` via `divInt`: e.g., `-7 div 3 == -2`, `7 div -3 == -2`).
- **`a mod b`**: **Truncated-division remainder** (matching JS/TS `bigint` `%` via `modInt`), retaining the sign of the dividend `a` so `(a div b) * b + (a mod b) == a` (e.g., `-7 mod 3 == -1`, `7 mod -3 == 1`).

---

## 5. Name Resolution, Typechecking, and Flow Narrowing

### 5.1 Namespaces, Atom Isolation, and Oracle Purity
1. **Four Namespaces**: Areas (`snake_case`), Types (`PascalCase`), Callables/Values (`snake_case`), and Constructors/Variants (`snake_case`), enforced by `E108`.
2. **Atom Restrictions**:
   - An `atom`'s static fields may only reference `Pure` value types and other `atom`s — never dynamic `entity` types (`E223 AtomReferencesEntity`).
   - `assume` clauses may only constrain `atom`s declared in the **same** area (`E225 CrossAreaAssume`); when another area imports `atom A`, the owning area's `assume`s govern `A`'s valid worlds.
   - `TypeRef { ... }` in `PrimaryExpr` constructs `record` types only; `atom` field values are initialized solely in `example` `given a: AtomType { ... }` statements (or randomly/symbolically across valid worlds in laws).
3. **Cross-Area & External Function Isolation**:
   - **`use other_area::Symbol` (`v0.5`)**: By default, imports only `Pure` types, `rule`s, and `grid`s (`E220` on `entity`, `state`, `StateReader` rules, or `action`s).
   - **Cross-Area `reads` Composition (`v0.6`)**: Declaring `reads area_a, area_b` in `AreaHeader` permits read-only imports from `area_a` (`use area_a::{Vault, effective_privacy}`): foreign `entity` types (usable in fields, parameters, `instances(area_a::E)`, `live(e)`), `state` fields (`area_a::state.field` or imported `StateReader` rules), `check`s, and `query`s.
     - **Acyclicity & Frame Ownership**: The transitive `reads` graph across areas must be a strict DAG (`E229 ReadsAreaCycle`). `E216 CrossAreaMutation` remains absolute — only the owning area can `create`, `create_each`, `destroy`, or `:=` on its entities/state, and `action` / `effect` declarations are never importable (`E220`).
     - **Oracle & Alloy Representation**: Area `B`'s `AreaOracleState` embeds `readonly imported: { readonly area_a: ProjectedAreaState & { readonly atoms: ... } }`, bound in `InitHandles.bind` / `hydrate`. Because `B` cannot mutate `A` (`E216`), `reads`-imported entity pools cannot stay permanently empty:
       - **`example` Seeding**: `B`'s `example` blocks accept `given x = create A::Entity { ... }`, `given x: A::Entity { ... }`, and `given a: A::Atom { ... }` to seed `state.imported.A` before Step 1, checking `A`'s `assume`s, `WF` (refinements + cross-area no-dangling-refs), and `A`'s `invariant`s (`E401`/`E407` on violation).
       - **Runtime & `canon test` Seeding**: `createInitialState(bounds?, imported?)` accepts an optional `imported` snapshot. In `B`'s `arbValidWorld()`, `imported.A` is synthesized by running a short reachable prefix of `A`'s actions from `A`'s `arbValidWorld()` (guaranteeing `A`'s reachable invariants hold without filter starvation), and passed into `adapter.init(atoms, handles, imported)`. Dead-action BFS (`6H`) likewise seeds `imported.A` via bounded BFS on `A` (depth 4 / 16 states, selecting states maximizing populated `A` entity kinds) before searching `B`.
       - **Alloy Combined `.als`**: When emitting `.als` for `B`, `init` constrains `A`'s `World` fields to an arbitrary snapshot satisfying `A.assumes and A.wf_state and A.inductive_invariants` (rather than `no World.live_A`) and keeps `A` framed across `B`'s steps while verifying cross-area `no_dangling_refs`.
   - External `binds fn f(...) -> T = ...` (no `.canon` body) may only be called in `sweep`, `[pure]` `law`, and `example` (`E219 ExternalFnInOracle`). `binds fn` on a `StateReader` rule is rejected (`E507`). `owns enum E` requires `binds schema E = ...` (`E508`).

### 5.2 Subtyping, General Join (`lub`), Pattern Binders, and Flow Narrowing
- **Subtyping ($T_1 <: T_2$)**: Reflexive-transitive closure of `SubsetS <: EnumE`, `RefinedT <: Base` (including `GenBounds`), and covariant `Option`, `Set`, `List`, `Result`.
- **General Join ($\text{lub}(T_1, T_2)$)**: If $T_1 <: T_2$, returns $T_2$ (and symmetrically); if $S_1, S_2 <: E$ are subsets of `enum E`, returns $E$; if $R_1, R_2 <: B$ are refinements of $B$, returns $B$; lifts covariantly over containers (`E205` if undefined).
- **Flow Narrowing & Subset Pattern Binders**:
  1. **Conditional & Pre-State Path Narrowing**: Because variables are immutable and all reads inside an `action` observe immutable pre-state $S$, flow narrowing applies both to bare identifiers `x` and to stable field paths `x.f_1...f_k` (including `a.state` and `state.field`):
     - Inside the positive branch of `if p in SubsetS then pos else neg`, `if cond and p in SubsetS then pos else neg`, `if p in SubsetS { ... }` (action effect), or `when p in SubsetS => rhs`, path `p` is narrowed to `SubsetS` (and narrowed to `CompS` in `else` when `SubsetS` belongs to a 2-arm `partition { SubsetS, CompS }`).
     - After `requires p in SubsetS` in an `action` or `query`, path `p` is narrowed to `SubsetS` across all subsequent clauses of that body.
  2. **Pattern Narrowing**: In `match`, `let v in SubsetS` matches values belonging to `SubsetS` and binds `v: SubsetS` in the arm's RHS.
  3. **Disjunctive Pattern Binders**: In a multi-pattern cell/arm `pat_1, pat_2 => rhs`, **every** alternative $pat_i$ must bind the **exact same set of variable names**, and each variable's type across alternatives joins via $\text{lub}$ (`E224 InconsistentPatternBinders`).

---

## 6. Operational & Runtime Semantics

### 6.1 Five-Step Action Execution Order (Refusals Preceding Bounded-Pool Guard)

For `action a(params) -> Ret ! Err` (or `env action`) invoked in pre-state $S$:
1. **Step 1 — Preconditions (`requires`)**: Evaluates all `requires` clauses in pre-state $S$ (with entity parameters in $\text{live}_E(S)$). If any `requires` is `false`, the transition is **disabled** (`E402` if called in `example`).
2. **Step 2 & Step 3 — Interleaved Pre-Effects (`let`, `create`, `create_each`, `choose`, `check`, `refuse when`)**:
   - **Interleaved Pre-Effects (`let`, `create`, `create_each`, `choose`, `check`, `refuse when`)**:
   - `(LetStmt | RefuseClause | CheckCallStmt)*` execute top-to-bottom over immutable pre-state $S$ (and prior `let` bindings), allowing early refusal before expensive allocations and post-`choose` refusal guards:
   - **`let x = create E { f: v, ... }`**: Allocates 1 tentative instance of `E`. With optional `when cond`, evaluates `cond` in $S$: binds `some(e)` (1 tentative allocation) when true, or `none` (0 allocations) when false (type `E?`).
   - **`let m = create_each k in coll => E { f: v, ... }`**: Iterates `coll` in deterministic order (`Set<K>` in `<_canon` order → returns `Map<K, E>`; `List<V>` in index order → returns `List<E>`), allocating one tentative instance per element and appending handles to `createdQueue` in that exact order. Automatically marks the area `requiresProjectCapability = true` (`E510`).
   - **`let w = choose x: T where P` / `choose x in coll where P`**: Computes the candidate set $C \subseteq D$ satisfying `P` in $S$. If $C = \emptyset$, the transition is **disabled** (`E402`). In standalone oracle execution (`example`, BFS), selects $\min_{<_canon}(C)$. In `SpecAdapter` execution (`canon test`), reads the real implementation's witness via `handles.chose('x', val)`, validates `val in C` (`E506` on mismatch), and binds `w = val`.
   - **`check guard(args)`**: Inlines a `check` declaration's `let`/`refuse when` sequence top-to-bottom (`E228` if a `check` attempts mutation).
   - **`refuse when G => code`**: The first true guard **discards all tentative `create` / `create_each` allocations** and returns `(Err(code), S)` with zero state change — **even if the live entity pool is at `bound B`**, ensuring refusal paths remain reachable and testable in full-pool states.
3. **Step 4 — Pool-Capacity Guard, Simultaneous Effects (`:=`, `destroy`, `effect`) & Implicit Frame**:
   - *Bounded Capacity Guard*: In bounded verification modes (Alloy and bounded `fast-check` pools), if committing Step 2's tentative `create` / `create_each` instances would exceed `bound B` ($|\text{live}_E(S)| + k_E > B$), the transition is **disabled** here (after non-refusal is confirmed).
   - *Simultaneous Effects*: All `if` headers, `for each` domains (`instances(E)` in $S$), `effect` helper calls (inlined at Core IR lowering), and `:=` RHS expressions read pre-state $S$ (plus Step 2 `let`s) and write to post-state $S'$ at most once per concrete `(instance, field)` or `state.field` (`E215` / `SpecDuplicateWriteError`). Tentative allocations enter $\text{live}_E(S')$; `destroy e` removes $e$ from $\text{live}_E(S')$. Unassigned locations retain $S'(l) = S(l)$.
4. **Step 5 — Return (`return`)**: Evaluates over pre-state $S$ and Step 2 `let` bindings (default `unit`), except `next(expr)` inside `return` (typechecked in mode `'action_return'`) evaluates against committed post-state $S'$ (trapping cleanly with `E407` / `SpecDanglingReferenceError` if accessing an entity destroyed in Step 4). Returns `(Ok(val), S')` (when `! Err` is declared) or `(val, S')` (when infallible). In `'action_return'`, temporal operators `once`, `historically`, `unchanged`, and `unchanged_all` remain `E213`; `next(...)` remains `E228` in `query`/`check`/`effect` and `E213` in `requires`/`let`/`refuse`/`rule`/`invariant`.

### 6.1a (`v0.6`) Queries (`query`), Environment Actions (`env action`), and `@tag` Matrix Laws

- **`query q(params) -> Ret ! Err`**: Shares Steps 1–3 and 5 without Step 4 effects (`create`, `create_each`, `choose`, `:=`, `destroy`, `effect`, and `next(...)` are rejected with `E228`). `query`s do not advance state (`S' == S`), do not consume Alloy `steps` or `fc_max_steps` trace budget, are checked as state-indexed predicates in Alloy, execute as read probes between commands in `canon test`, can appear inside `at(s, q(...))` in `[any]` zero-oracle hyperproperties, and can be invoked in `example` `step` / `let` / `expect` statements (preserving state when stepped).
- **`env action`**: Marks harness-driven transitions (clock advances, lease expiry, background failures, webhooks). Excluded from default public-API command weighting unless the adapter declares `supportsEnvActions = true` (and tracked separately in dead-action reports).
- **`@tag` Refusal-Matrix Laws**: Declarations `@mutating action ...` or `@scoped query ...` can be targeted uniformly by `law L [reachable] on @scoped { for any step(scope: Scope) -> res: ... }`. Unnamed `step(params...)` bindings without an action `Ident` are allowed **only** when `on @tag` is specified (`E205` otherwise); `@tag` must match at least one declared callable (`E201` otherwise); typechecking verifies every callable carrying `@tag` declares parameters starting at prefix position with those exact/compatible types (`E205` on mismatch) and expands the law across all tagged `action`s and `query`s (on `query`s, `prevState = nextState = state`, so `unchanged_all` holds vacuously and `next(expr)` equals `expr`).

### 6.2 Sound Joint Induction with State Well-Formedness Hypothesis ($\text{WF}(S)$)

Define **State Well-Formedness** $\text{WF}(S)$ as the conjunction of:
1. Every live entity's fields hold values of their declared types satisfying all `where`/`GenBounds` refinements, and every `state.field` satisfies its refinement.
2. Inactive entity atoms ($e \notin \text{live}_E(S)$) have all fields cleared (`none` / empty).
3. **No Dangling References**: Every entity-typed reference inside a live entity field or `state.field` targets a currently live entity ($t \in \text{live}_{E_2}(S)$).

Let $A$ be the conjunction of area `assume`s (static `atom` facts) and $I_{\text{ind}}(S) = \bigwedge_k I_k(S)$ be the conjunction of all `[inductive]` invariants/state-laws (in areas using `destroy`, the auto-generated `no_dangling_refs` law is automatically included in $I_{\text{ind}}$ so $\text{WF}(S')$ is proved inductively alongside user laws):
- **Joint Base Case**: $A \implies (\text{WF}(S_0) \land I_{\text{ind}}(S_0))$.
- **Joint Inductive Step**: $\forall S, \text{call}, S':\ (A \land \text{WF}(S) \land I_{\text{ind}}(S) \land \text{Step}(S, \text{call}, S')) \implies (\text{WF}(S') \land I_{\text{ind}}(S'))$.
- **Inductive `step` Law $T$**: $\forall S, \text{call}, S', \text{res}:\ (A \land \text{WF}(S) \land I_{\text{ind}}(S) \land \text{Step}(S, \text{call}, S', \text{res})) \implies T(S, \text{call}, S', \text{res})$.

### 6.3 `[any]` Laws Against Adapters
- A `[any]` law without a `step` quantifier (`for any s1: state:` or `for any s1, s2: state:`) asserts a relation over `StateReader` projections (`at(s1, ...)`). On a bound `adapter`, `canon test` runs `driver = await adapter.hydrate(s_i, initHandles)` followed by `projected = await adapter.project(driver, stepHandles)`, asserting round-trip state equivalence and evaluating the law over `projected` (requires **both** `hydrate` and `project`; raises `E510` if `on <adapter>` lacks either).
- A `[any]` law with a `step` quantifier (`for any s1, s2: state, step act(x) -> res:` using `at(s1, res)` / `at(s2, res)` and `at(s1, next(...))` / `at(s2, next(...))`) hydrates `s1` and `s2` into two isolated driver instances, executes `adapter.step` with `act(x)` on each (requiring `act(x)` enabled in both `s1` and `s2`), and asserts the hyperproperty across the real outcomes (requiring `hydrate`, with `project` optional unless `next(...)` reads unreturned state).

---

## 7. Verified Flagship Example: `payments.canon`

Idempotent payment authorization holds with capture-window expiry:

```text
canon 0.6

area payments
  owns code "src/payments/"
  imports only core
  imports code ledger, models
  binds adapter memory = "./adapters/payments.memory.ts"::paymentsMemoryAdapter
  binds adapter postgres = "./adapters/payments.postgres.ts"::paymentsPostgresAdapter

enum HoldState = authorized | captured | expired
  partition Lifecycle {
    ActiveHold = authorized,
    FinalHold = captured | expired,
  }

enum ErrorCode = key_conflict

atom IdempotencyKey bound 3

entity Hold bound 3 {
  static idempotency_key: IdempotencyKey
  var state: HoldState
  var window_elapsed: Bool
}

rule effective_status(h: Hold) -> HoldState
  because "An uncaptured authorization hold past its capture window reads as expired without rewriting the row."
  = if h.state == authorized and h.window_elapsed then expired else h.state

action authorize(key: IdempotencyKey) -> Hold
  because "First authorization allocates an active hold bound to the idempotency key."
{
  let h = create Hold {
    idempotency_key: key,
    state: authorized,
    window_elapsed: false,
  }
  return h
}

action retry_authorize(h: Hold, key: IdempotencyKey) -> HoldState ! ErrorCode
  because "Retrying an existing hold ID returns its status on key match, or refuses key_conflict."
{
  refuse when h.idempotency_key != key => key_conflict
  return effective_status(h)
}

action inspect_hold(h: Hold) -> HoldState
  because "Inspecting an existing hold projects capture-window expiry without mutating state."
{
  return effective_status(h)
}

action expire_window(h: Hold)
  because "The capture-window boundary only fires once while a hold is still authorized."
{
  requires h.state == authorized and not h.window_elapsed
  h.window_elapsed := true
}

action settle_hold(h: Hold, outcome: FinalHold)
  because "A late settlement webhook arriving after window expiry must leave the expired hold untouched."
{
  requires h.state == authorized
  h.state := if h.window_elapsed then authorized else outcome
}

law expired_hold_cannot_capture [reachable, inductive, steps 1..6]
  because "Once an authorized hold passes its capture window, no subsequent transition can capture or delete it."
{
  for any step, h: Hold:
    (h.state == authorized and h.window_elapsed) implies (@still_live: next(live(h)) and @still_authorized: next(h.state) == authorized and @window_sticky: next(h.window_elapsed))
}

law retry_is_idempotent_or_conflicts [reachable, steps 1..6]
  because "A retry leaves every row unchanged, returning effective_status on key match or refusing key_conflict."
{
  for any step retry_authorize(h, key) -> res:
    @frame_unchanged: unchanged_all and @outcome_matches: (if key == h.idempotency_key then res == ok(effective_status(h)) else res == err(key_conflict))
}

example "late capture after window expiry stays expired on retry"
  because "A settlement webhook arriving after the capture window must not overwrite the expired state."
{
  given key: IdempotencyKey
  step h = authorize(key)
  step expire_window(h)
  step settle_hold(h, captured)
  step r = retry_authorize(h, key)
  expect r == ok(expired)
}
```

---

## 8. Backend, Target Plugin, Governance & Phase 6–8 Blueprints

### 8.0 Language-Agnostic Core (`src/core/`) vs. Target Plugins (`src/targets/`)

Just as `src/core/emitter.ts` isolates code generation behind `CanonEmitter` + `EmitterRegistry`, static code analysis, test adaptation, boundary checking, and code hygiene sit behind `CanonTargetPlugin` + `TargetRegistry` in `src/core/target.ts`:
- **`src/core/` (zero target-language dependencies)**: `.canon` lexer/parser/formatter, typechecker, symbolic Maranget + finite decision engine, runtime verifier, `CanonEmitter` / `CanonTargetPlugin` contracts, `canon.toml` loader, `canon diff`, `canon hook`, `.task.canon` task contracts, `canon doc`, `.known.json` schema, and Alloy 6.2 / Z3 emitters. All modules obey `[hygiene] max_code_lines = 400`.
- **`src/targets/ts/` (`target = "typescript"`)**:
  1. `tsOracleEmitter` + Phase 7 (`v0.7`) `SpecAdapter` runner (`canon test`, OS lockdir semaphore honoring `max_parallel_slots`).
  2. `ts.TypeChecker` area boundary (`owns code`, `imports only`, `imports code` → `E504`), `owns enum` foreign branching linter (`E505`), and generic `canon.toml` `[boundaries]` rules (`siblings_isolated` → `E511`, `only_in` → `E512`, `banned_calls` → `E513`).
  3. Full `binds` inspector (`binds schema`, `binds fn`, `binds adapter` → `E501`, `E502`, `W503`).
  4. Code hygiene (`[hygiene]`): `max_code_lines` / `max_test_lines` (`W514`), AST structural surface delta (`newExports`, `newTypes`, `newTables`, per-function patch smells) emitted in `canon diff --json` `code_surface`, and diff-scoped TS domain-signature / AST-skeleton duplicate detection (`W515` / `E709`).
- **Standalone Credential Scanner (Phase 11 / `v0.11`)**: `"./secrets"` (`@laros/canon/secrets`) provides a zero-dependency vendored gitleaks scanner (`findCredentials` / `scanRepository`) wired into `[hygiene] scan_secrets = true`.
- **Non-Goal**: Canon never scrapes Markdown spec/task/area files or greps prose quotes; `.canon` replaces Markdown specs as the single authored truth.

### 8.0a Phase 5 (`v0.5`, Shipped) — Read-Only Spec Lock, `canon diff --json`, and Optional `[governance]`

1. **`canon diff [<base_ref>] [--json] [--strict] [--config <path>]`**: Compares `<base_ref>` (default `origin/main`) against working tree/`HEAD` at the checked AST and expanded finite-grid level:
   ```json
   {
     "base_ref": "origin/main",
     "changed_symbols": [
       { "area": "egress", "kind": "grid", "name": "item_routes", "change": "modified", "grid_flips": [...], "old_decisions": ["d_01..."], "new_decisions": ["d_01...", "ADR-12"] }
     ],
     "wildcard_absorptions": [],
     "code_surface": { "newExports": [], "newTypes": [], "newTables": [], "warnings": [] }
   }
   ```
2. **`canon hook pre-tool [--config <path>] [--decision <id>]`**: Reads agent tool-call JSON on stdin (`Edit`/`Write`/`Bash`); exits `2` with stderr explanation (truncated to `governance.max_hook_output_lines`, defaulting to `40` lines when omitted) on:
   - Any write/redirect/mutation targeting `<specs_dir>/**`, `*.canon`, `*.known.json`, or `canon.toml` unless `CANON_SPEC_UNLOCK=1`, `CANON_DECISION_UNLOCK=<id>`, or a valid `--decision <id>` unlock token (`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`) is present.
   - Any `git commit --no-verify` / `-n` invocation (always blocked).
3. **Optional `[governance]` `verify_cmd` Pipe**: In `DEFAULT_CANON_CONFIG`, `governance.enabled` defaults to `false` (and defaults to `true` when a `[governance]` table is present without `enabled = false`). When `governance.enabled` is `true` and `verify_cmd` is set, `canon check` and `canon diff --strict` pipe `{ diff, cited_decisions }` JSON on stdin and parse `{ ok: boolean, diagnostics: [{ symbol, status: "missing" | "undecided" | "superseded" | "rejected", message, superseded_by? }] }`, mapping errors to `E701` and superseded refs to `W702`. When `[governance]` is omitted or `enabled = false`, Canon makes zero external calls.

### 8.1 Phase 4 (`v0.4`, Shipped + `v0.6` Extensions) — TS Oracle Exports, Law Evaluators, Temporal Registers, and Arbitraries

`<gen_dir>/<area>.oracle.gen.ts` exports:

1. **State & Transition Core**:
   - `AreaOracleState` (including `readonly imported` snapshots for `reads` dependencies and `nextEntityIds` counters in `v0.6`), `ProjectedAreaState` (`Pick<AreaOracleState, 'entities' | 'state'>`), `createInitialState(bounds?, imported?)`, `canRunAction(state, call)`, `stepAction(state, call, witnesses?) -> { nextState, outcome, createdQueue }`, and `runQuery(state, call)` (`v0.6`).
   - When area `B` has `reads A`, `B`'s `arbValidWorld()` synthesizes valid `imported.A` snapshots by running a short reachable prefix of `A`'s actions from `A`'s `arbValidWorld()` via `A`'s oracle (guaranteeing `A`'s reachable invariants hold without filter starvation).
2. **Past-Temporal Boolean Register Bank (`once` / `historically`)**:
   - Each `once(P_k)` or `historically(P_k)` AST subformula across all `[reachable]` laws is assigned a static integer slot `0 .. M-1`.
   - `initLawMemory(s0): ReadonlyArray<boolean>` computes `reg[k] = evalBool(P_k, s0)`.
   - `advanceLawMemory(prevReg, sNext): ReadonlyArray<boolean>` updates `reg[once_k] = prevReg[once_k] || evalBool(P_k, sNext)` and `reg[hist_k] = prevReg[hist_k] && evalBool(P_k, sNext)` in $O(M)$ per step.
3. **Per-Step & Standalone Law Evaluators & Two-Pass `@label` Diagnosis**:
   - `checkInitialLaws(s0, mem0): LawFailure | null` evaluates all `[reachable]` state laws at $S_0$.
   - `checkStepLaws(prevState, call, nextState, outcome, nextMem): LawFailure | null` evaluates:
     - Every `[reachable]` **state law** at `(nextState, nextMem)`, ranging `for any e: E` over `nextState.entities.E.keys()`.
     - Every `[reachable]` **transition (`step`) law** matching `call`, ranging `for any e: E` over `prevState.entities.E.keys()`, evaluating bare `StateReader` expressions against `prevState`, `next(expr)` against `nextState`, and `once`/`historically` from `nextMem`.
   - `checkPureLaws(rngSeed?, boundFns?)` and `checkAnyLaws(statePairs, stepRunner?)` (`v0.6` fix): generated in `<area>.oracle.gen.ts` alongside `[reachable]` evaluators so `example`s, unit tests, and `canon test` share one evaluator.
   - **Zero-Overhead `@label` Hook**: On the passing path, laws run compiled boolean JS functions. Only when a law returns `false` does `diagnoseLaw(ast, ctx)` walk the falsified AST branch (`@lbl: P` returns `diagnose(P) ?? "lbl"` when `P` is false; `A and B` descends into the first false operand; `A implies B` descends into `B`; `A or B` returns `diagnose(A) ?? diagnose(B)`; `not A` stops and returns `null`; `all(x in S: P)` descends into the first `<_canon` element falsifying `P`), returning `{ law, label: string | null, witness }`.
4. **`fast-check` Arbitrary Synthesis (Complete Type Table)**:
   - `Unit` → `fc.constant(undefined)`; `Bool` → `fc.boolean()`; `enum`/`lattice`/subset → `fc.constantFrom(...members)`.
   - `atom A` → `fc.constantFrom(...oracleState.atoms.A)` (plus valid static field tables satisfying all `assume`s).
   - `entity E` (in `fc.commands` generator at `modelState`): draws `fc.constantFrom(...modelState.entities.E.keys())`; if `modelState.entities.E.size === 0`, actions taking an `E` parameter are skipped at command-generation time.
   - `Int` / `Timestamp` / `Duration` (`v0.6`) → `fc.bigInt({ min, max })` from extracted linear `where` bounds (default `[-1_000_000n, 1_000_000n]`), chained with `.filter(pred)` if `W309` non-linear conjuncts exist.
   - `opaque type O` (`v0.6`) → `fc.constantFrom(...oracleState.opaques.O)` (bounded pool `'O#1'..'O#B'` or custom codec sample).
   - `String` → `fc.string({ minLength: a, maxLength: b, unit })` (`len: 0..64, alphabet: utf8` when unannotated).
   - `T?` → `fc.option(arbT, { nil: null })`; `Result<T, E>` → `fc.oneof(arbT.map(ok), arbE.map(err))`.
   - `List<U>` → `fc.array(arbU, { minLength: a, maxLength: b })` (`len: 0..12` when unannotated).
   - `Set<U>` → `fc.uniqueArray(arbU, { comparator: canonEq }).map(canonSort)`.
   - `Map<K, V>` → `fc.uniqueArray(fc.tuple(arbK, arbV), { selector: ([k]) => k, comparator: canonEq }).map(canonSortEntries)`.
   - `tuple (A, B, ...)` (`v0.6`) → `fc.tuple(arbA, arbB, ...)`.
   - `record R { f1: T1, ... }` → `fc.record({ f1: arbT1, ... })` (chained with `.filter(pred)` if refined via `where`).
   - Tagged union `v1(A1, ...) | v2` → `fc.oneof(fc.tuple(arbA1, ...).map(args => ({ kind: 'v1', args })), fc.constant({ kind: 'v2' }), ...)`.
   - `rec ... depth N` (`v0.6`) → `fc.letrec(tie => ...)` with `depthIdentifier` capped at `N`, falling back to base-case variants at max depth.
   - JSON serialization in `CanonicalTrace` and `.known.json` encodes `bigint` as `{ "$int": "<decimal>" }`.

### 8.2 Phase 6 (`v0.6`, Wave 1) — Base Hardening & Core Language Implementation Units

Each unit (`6A`–`6I`) is scoped to one self-contained module cluster (`<= 400` lines/file) and test suite:

- **Unit 6A — `assume` Enforcement & `atom`-in-`atom` Codegen Fix**:
  - Fix `compileAtomDefaultField` in `src/core/codegen/types-state.ts` (`case 'atom':` emitting `state.atoms.<A>[((index) - 1) % state.atoms.<A>.length]!`).
  - Update `src/core/runtime/state.ts` and `emitCreateInitialState` in `src/core/codegen/types-state.ts` to solve/search finite atom field assignments satisfying all area `assume`s (bounded backtracking over candidate field values, failing cleanly with `W406` if unsat).
  - Update `verifySingleExample` in `src/core/runtime/examples.ts` to evaluate all local and `reads`-imported `assume`s over `given` atom worlds before Step 1 (`E401` on violation).
  - Emit `arbValidWorld()` in `src/core/codegen/arbitraries.ts` synthesizing valid atom tables before sequence runs.
- **Unit 6B — `example` Invariant/Law Verification, Full Law Codegen & BFS Hardening**:
  - In `src/core/runtime/examples.ts`, evaluate `invariant`s at $S_0$ and post-step $S'$, initialize/advance past-temporal registers, and verify all `[reachable]` state and matching `step` laws on every `example` step (`E401` with `@label` witness on failure).
  - In `src/core/codegen.ts` and `src/core/codegen/laws.ts`: remove the `mode === 'reachable'` filter; emit `checkPureLaws` and `checkAnyLaws`; replace hardcoded `{ numRuns: 32, seed: 42 }` with caller-seeded `fc.sample` / `fc.check`; replace cyclic-only `permutation(xs)` with exact enumeration for `len <= 4` ($n! \le 24$) and seeded Fisher-Yates shuffles + pairwise transpositions for `len > 4`.
  - In `src/core/runtime/dead-actions.ts`: seed non-empty `Map` candidates, raise default caps (`MAX_DEPTH = 16`, `MAX_STATES = 4096`, `ACTION_ARG_TUPLE_LIMIT = 128`, configurable), and distinguish `env action` reachability.
- **Unit 6C — `CodecOptions` (`field_case`, `fields`, `wire`) & Deep TS `binds` Checker**:
  - Parse `[codec]` in `src/core/config.ts` and area `codec with { ... }` in `src/core/parser/header.ts`; thread merged `CodecOptions` (`binds` overrides area `codec`, which overrides `[codec]`) into codegen and schema checks.
  - Extend `src/targets/ts/boundaries.ts` and split checks into `src/targets/ts/binds-fn-check.ts` + `src/targets/ts/schema-check.ts`:
    - Verify `binds fn` and `binds adapter` module/export existence (`E501`) and check `binds fn` parameter arity/types + return type against `ts.TypeChecker` (`E502`).
    - Extend Zod inspector in `schema-check.ts` beyond flat `z.enum` / top-level keys to handle `lattice`, `subset`, `refined_alias`, `z.strictObject` vs `z.object`, `z.discriminatedUnion` / `z.union` (honoring `CodecOptions.variants`), nested `record`/`Option`/`List`/`Set`/`Map` value types, `field_case: "camel"` / `fields` aliases, and `.refine`/`.superRefine`/`.transform` (`W503 UnverifiedZodRefinement`).
- **Unit 6D — Tuples, Partial-Order Lattices, Opaque Sorts & Nominal Time**:
  - Reserve the 14 `v0.6` keywords directly in `src/core/tokens.ts` (`114` total, greenfield `canon 0.6`).
  - Add tuple parsing/types/patterns/`.0` projection (`src/core/parser/`, `src/core/types-core.ts`, `src/core/expr/`, `src/core/codegen/`).
  - Add partial-order `lattice { ... }` $O(|L|^3)$ Hasse validation (`E226`) and `join`/`meet`/`join_of`/`meet_of` in `src/core/resolver/validation.ts`, `src/core/expr/builtins.ts`, `src/core/eval/builtins.ts`, and codegen.
  - Add `opaque type`, `Timestamp`, `Duration`, `timestamp_of`, `duration_of`, `ticks_of`, and dimensional operator checks in `src/core/expr/binary.ts`.
- **Unit 6E — Monomorphized Generics `<T>` & Bounded `rec ... depth N` ADTs**:
  - Typecheck generic `record<T>`, `type<T>`, and pure `rule<T>` in `src/core/resolver/`, rejecting expanding cycles (`E227`).
  - Add `src/core/ir/monomorphize.ts` running immediately before `src/core/ir/lower.ts` to instantiate concrete `Page__Hold` / `rule__Hold` IR nodes.
  - Add `rec ... depth N` parsing, `depth 1` base-case habitation check (`E227`), `E301` non-finite mark, and `fc.letrec` emission in `src/core/codegen/arbitraries.ts`.
- **Unit 6F — Transitive Closure & Collection/String Built-ins**:
  - Parse `{ expr for x in iter where? }` and `closure` / `closure_inclusive` in `src/core/parser/expr-primary.ts`.
  - Implement cycle-safe BFS closure in `src/core/eval/builtins.ts` and TS codegen (`Set` visited tracking) plus `to_set`, `to_list`, `union_all`, `disjoint`, `subset_of`, `values`, `entries`, `count`, `sum`, `first`, `last`, `nth`, `slice`, `flatten`, and pure string helpers (`concat_str`, `starts_with`, `ends_with`, `trim`, `lower_ascii`, `upper_ascii`).
- **Unit 6G — Symbolic Pattern-Matrix Decision Engine (Maranget)**:
  - Raise `GRID_SET_ELEM_MAX_CARDINALITY` in `src/core/types-core.ts` from `6` to `12`.
  - Add `src/core/decision/maranget.ts` implementing pattern-matrix specialization, $m$-column `Bool` expansion for `Set<U>`, symbolic `E302`/`E303`/`E304`/`W307` checking, and symbolic `grid_flips` leaf intersection for `src/core/diff/grid-flips.ts`.
- **Unit 6H — Cross-Area `reads` Stateful Composition**:
  - Parse `reads` in `src/core/parser/header.ts` (and qualified `Area::Entity` in `example` `given` `CreateExpr`/`TypeRef` inside `decls-examples.ts`); enforce strict DAG (`E229`) in `src/core/resolver/cross-area.ts`; permit read-only imports of foreign `entity` / `state` / `StateReader` rules, `check`s, and `query`s in `src/core/resolver/uses.ts` and `purity.ts` while keeping `E216` / `E220` on `action` & `effect`.
  - Support `given x = create A::Entity { ... }` / `given x: A::Entity { ... }` in `src/core/runtime/examples.ts` (validating `A`'s `assume`s, `WF`, and `invariant`s); seed `imported.A` via bounded BFS on `A` in `src/core/runtime/dead-actions.ts`; emit `AreaOracleState.imported`, `createInitialState(bounds?, imported?)`, and reachable `imported` prefix synthesis in `arbValidWorld()` inside `src/core/codegen/{types-state,arbitraries}.ts`.
- **Unit 6I — `query`, `check`, `effect`, Interleaved Pre-Effects, `create ... when` / `create_each`, `choose`, `return next(...)` & `@tag` Laws**:
  - Update `src/core/parser/decls-actions.ts`, `decls-laws.ts` (allowing `step(params...) -> res` without action `Ident`), `decls-examples.ts` (`query` calls), `src/core/checker/{actions,examples,laws}.ts` (`E228`, `'action_return'` mode for `return next(...)`, `@tag` prefix matching + `E201`/`E205`), `src/core/ir/lower.ts` (inline `check` and `effect` statements; tag `next(...)` inside `return`), `src/core/runtime/{step,examples,example-laws}.ts`, and `src/core/codegen/{actions,laws}.ts` (`stepAction(state, call, witnesses?)` validating `chose` witnesses + `@tag` `query`/`action` law checking).

### 8.3 Phase 7 (`v0.7`, Wave 2) — `SpecAdapter`, `InitHandles` vs `StepHandles`, and `canon test`

```ts
export type EntityHandle<Kind extends string = string> = `${Kind}#${number}`;

/** Passed to `init` and `hydrate` to register pre-existing atoms and hydrated entities */
export interface InitHandles {
  /** Bind a spec atom or pre-existing hydrated entity handle ('IdempotencyKey#1', 'Hold#1') to a real ID */
  bind(handle: EntityHandle, realId: string): void;
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
}

/** Passed to `step` and witness-bound actions during command execution */
export interface StepHandles {
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
  /**
   * Optimistically allocates the next tentative handle `${kind}#${cursor[kind]++}` during `adapter.step`
   * and records `{ kind, handle, realId }` in `observedCreated` alongside a step-local binding.
   * After `adapter.step` resolves and `stepAction(oracleState, call, witnesses)` runs, `observedCreated`
   * is verified against `step.createdQueue` in exact length, kind, and order (`E509` on mismatch,
   * including any `created()` call made during a refused outcome). Committed only on `ok`.
   */
  created<K extends string>(kind: K, realId: string): EntityHandle<K>;
  /** Records an adapter's concrete choice for a witness-bound `choose` variable (`E506` if missing or outside allowed set `C`). */
  chose<T>(varName: string, realValue: T): void;
}

/** Read-only handle lookup interface passed to `query` and `project` */
export type QueryHandles = Pick<StepHandles, 'toReal' | 'toSpec'>;

export interface SpecAdapter<Driver, OracleState extends { atoms: unknown; entities: unknown; state: unknown; imported?: unknown }, ActionCall, ActionOutcome, QueryCall = never, QueryOutcome = never> {
  readonly name: string;
  readonly supportsEnvActions?: boolean;
  init(atoms: OracleState['atoms'], handles: InitHandles, imported?: OracleState['imported']): Promise<Driver>;
  step(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>;
  query?(driver: Driver, call: QueryCall, handles: QueryHandles): Promise<QueryOutcome>;
  project?(driver: Driver, handles: QueryHandles): Promise<Pick<OracleState, 'entities' | 'state'>>;
  hydrate?(state: OracleState, handles: InitHandles): Promise<Driver>;
  teardown?(driver: Driver): Promise<void>;
}
```

- **Handle Completeness**: Any atom handle not explicitly bound during `init` defaults to its literal handle string (`'IdempotencyKey#1'`). During `hydrate(state, handles)`, **every** live entity handle in `state.entities` (and `state.imported`) must be bound via `handles.bind(h, realId)` before `hydrate` resolves (`E509 UnmappedEntityOrAtomHandle`).
- **Same-Kind Multi-Create Order & Optimistic `created`/`chose` Order (`create` / `create_each` / `choose`)**: Before each `adapter.step`, the runner initializes per-kind handle counters from `oracleState.nextEntityIds[kind]` (`1` default) and collects `observedCreated` + `witnesses` while the adapter executes (allowing `choose` followed by `create_each` without precomputing `createdQueue`). Once `adapter.step` resolves, `stepAction(oracleState, call, witnesses)` validates every `chose` witness against candidate set $C$ (`E506`) and asserts `observedCreated.map(x => x.handle)` equals `step.createdQueue` in exact lexical/`<_canon`/index order (`E509` on extra, missing, refused, or reordered creates). Whenever one action can execute two or more `create E` expressions (or `create_each`) of the **same** entity kind `E`, `canon test` requires `adapter.project` to be implemented (`E510 MissingAdapterCapability`).
- **`v0.7` Build Units**:
  - **7A (`src/cli/cmd-test.ts`, `src/cli/args.ts`, `src/core/lockdir.ts`)**: CLI `canon test` orchestration, per-adapter config overrides (`[verification.adapters.<name>]`), OS atomic `mkdir` lockdir semaphore honoring `max_parallel_slots` with stale-PID cleanup, and consolidating CLI flag/option parsing on `node:util` `parseArgs` (mapping `ERR_PARSE_ARGS_*` to exit `2` + Canon usage wording, guarding missing `--config` paths) + `styleText` applied **strictly at the CLI print edge** when `process.stderr.isTTY && !NO_COLOR` (never in `src/core/` or `--json`).
  - **7B (`src/targets/ts/test-runner.ts`)**: `fast-check` `fc.asyncModelRun` + `fc.commands` runner implementing `StepHandles` (optimistic `created` + post-`stepAction` `createdQueue` & `chose` witness verification) and `QueryHandles`, executing `step` + interleaved `query` probes against `SpecAdapter`, shrinking failing sequences on `E506 OracleMismatch` or violated `[reachable]`/`invariant` laws, and counting `where`/`implies` antecedent hits (`W406 VacuousLaw` on 0 hits). Recommend `BEGIN`/`ROLLBACK` per-run transactions and reduced `[verification.adapters.<name>]` shrink budgets on DB adapters.
  - **7C (`src/targets/ts/twin-runner.ts`)**: Twin-adapter differential runner executing identical command sequences across two adapters (e.g., `memory` vs `postgres`) and diffing both `ActionOutcome` and `project`ed state.
  - **7D (`src/targets/ts/law-runners.ts`)**: `[pure]` `binds fn` property runner (marshaled via merged `CodecOptions`, plus dynamic `import()` validation of bound schema exports via `.safeParse()` / Standard Schema `['~standard'].validate` only — never Zod internal `_def`) and `[any]` multi-state `hydrate`/`project` hyperproperty runner (checking `at(s1, ...)` / `at(s2, ...)` and `query` indistinguishability).
  - **7E (`src/targets/ts/concurrency-runner.ts`)**: `canon test --concurrency` 2-way linearizability mode (validating `adapter.hydrate` and `adapter.project` exist with `E510` first) using `fast-check` `fc.scheduler()` adversarial Promise interleaving (`Promise.all([adapter.step(d, c1), adapter.step(d, c2)])`, paired with repeated real `Promise.all` trials configured by `[verification.adapters.<name>] concurrency_trials` on external DB adapters like Postgres) from an identical hydrated state and verifying final `project`ed state + pair of outcomes match either sequential oracle linearization `(c1; c2)` or `(c2; c1)` (`E506` if neither matches). Concurrent `adapter.step` calls against the same `driver` must be transaction/session-safe (e.g., each opening a pooled DB transaction; adapters wishing to widen DB race windows may insert seeded pre-write jitter or barriers internally).
  - **7F (`src/core/runtime/witness-replay.ts`)**: Replays committed `CanonicalTrace` JSON witnesses (`--replay-witnesses <dir>`) against both the TS oracle and real `SpecAdapter`s with zero JVM dependency.

### 8.4 Phase 8 (`v0.8`, Wave 3a) — Task Contracts (`.task.canon`), Symbol-Scoped Hooks & Anti-Reimplementation

Phase 8 adds enforceable **transition contracts** ($\Delta$-specs over `base -> HEAD`) so coding agents work inside verifiable blast-radius, anti-weakening, red-to-green repro, and whole-repo reuse guardrails right after `v0.7` `canon test` ships.

1. **Task Modes (`bugfix` | `feature` | `refactor`) & Lifecycle**:
   - An active task contract lives at `.canon/task.canon` (or `--task <path>`), beginning with header `canon task 0.8`:
     - **`task bugfix "..."`**: Default-allows `+example <area>` (plus explicit `allow_spec` symbols if fixing a spec bug). **Requires** `repro` (`E703` if omitted): witness must **FAIL** against `base` (`E707`) and **PASS** on `HEAD` (`E708`).
     - **`task feature "..."`**: Explicit `+action`/`+rule`/`area::sym` `allow_spec` whitelist, verified against `must_add`/`must_modify` and `canon check` + `canon test`.
     - **`task refactor "..."`**: Locks `allow_spec: []` by default and asserts zero semantic spec diff (`diffPrograms(base, HEAD) == ∅`).
   - Rather than duplicating a test DSL inside `.task.canon`, `repro` points to a **permanent `example`** added in `specs/<area>.canon` (which remains in the repo as a permanent regression test after `canon task finish` removes `.canon/task.canon` and emits commit trailers).

   ```text
   canon task 0.8

   task bugfix "Reset review when new commit is pushed" {
     base: "origin/main"
     decision: "ADR-042"

     scope {
       allow_spec: [merge_gate::push_commit, +example merge_gate]
       allow_code: [owns(merge_gate), "tests/merge_gate/**"]
     }

     repro {
       -- `on spec`: runs HEAD's example AST in-memory against `base`'s spec oracle (~5ms)
       -- `on adapter("<id>")`: runs against `base` in a cached detached worktree
       example merge_gate::"pushing a commit after approval blocks merge" on spec
     }

     expect_diff {
       must_modify: [merge_gate::push_commit]
       must_reuse: [tenancy::has_capability]  -- checked via resolved call graph
       preserve_laws: true                    -- default: true
       preserve_invariants: true              -- default: true
       preserve_examples: true                -- default: true
       no_wildcard_absorptions: true          -- default: true (promotes W307 -> E705)
       forbid_reimplementation: true          -- default: true (promotes W515 -> E709)
       allow_weaken: []
     }

     verify {
       areas: [merge_gate]
       concurrency: false
     }
   }
   ```

2. **Live In-Memory AST Sandboxing in `canon hook pre-tool`**:
   - **Self-Protection**: `canon hook pre-tool` unconditionally blocks agent edits to `*.task.canon`, `canon.toml`, and `*.known.json` unless a human sets `CANON_TASK_UNLOCK=1`.
   - **Code-Path & Spec-Symbol Firewall**: Rejects (`exit 2`) code `Edit`/`Write`/mutating `Bash` outside `scope.allow_code` (with `owns(area)` expanding `owns code` + `[code_areas]`), and blocks mutating `Bash` on `specs/**`. On `Edit`/`Write` to `specs/<area>.canon`, `canon hook` applies the edit **in memory**, parses it, and runs `diffPrograms` against `git show <base>:specs/<area>.canon` in `< 5 ms`, blocking disallowed symbol changes or weakened laws/invariants/examples (`E704`/`E705`) without needing a global `CANON_SPEC_UNLOCK=1`.

3. **Whole-Repo Reuse & Anti-Reimplementation Defenses (`E709` / `W515`)**:
   - **Type-Directed "Hoogle" Reuse Brief (`canon task context` & first-touch hook banner)**: From domain `SemType`s referenced in `scope.allow_spec`, queries import-legal `ProgramEnv` symbols, `binds fn` targets, and `ts.TypeChecker` workspace exports to surface exact `use` and `import` paths before the agent starts coding.
   - **Frictionless Legal Imports, Gated Local Helpers**: Adding legal `use <area>::<symbol>` in allowed `.canon` files and boundary-legal TS `import` statements requires zero pre-listing in `allow_spec`, whereas adding new `+rule`/`+grid` declarations requires explicit allowance and new TS helpers undergo diff-only clone checks.
   - **Dual AST Anti-Duplication Gate on `git diff <base>..HEAD`**:
     - *Canon IR Equivalence (`E709`)*: Alpha-normalizes (`normalize.ts`) newly added/grown `rule`/`check` expressions and compares against existing `ProgramEnv` declarations (plus Maranget truth-table equivalence on finite domains).
     - *TS `ts.TypeChecker` Domain-Signature & AST-Skeleton Check (`W515`, promoted to `E709` under `forbid_reimplementation: true`)*: Flags newly added TS functions matching an importable workspace export's domain-type signature (ignoring pure-primitive helpers) or `>= 85%` identifier-erased `SyntaxKind` skeleton similarity (`>= 20` AST nodes).
     - *Call-Graph `must_reuse` Check*: Verifies via resolved `ProgramEnv` calls / `ts.TypeChecker` call expressions (never comments or dead imports).

4. **Static Alloy-Subset Pre-Linter (`8D`, `src/core/checker/alloy-subset.ts`)**: Runs as part of `canon check` starting in `v0.8` to flag `Oracle-only` expressions in `[inductive]` laws (`E404`) and sliced non-`[inductive]` laws (`W413`) before Alloy 6.2 executes in `v0.9`.

5. **Phase 8 (`v0.8`) Build Units**:
   - **8A (`src/core/task/types.ts`, `src/core/task/parser.ts`)**: `.task.canon` parser, formatter, `ProgramEnv` resolver (`E703`).
   - **8B (`src/core/task/verify-diff.ts`, `src/cli/hook.ts`)**: `scope` / `expect_diff` verifier (`E704`–`E706`), default-allowed legal `use`/`import`, and live in-memory `.canon` AST firewall in `canon hook pre-tool`.
   - **8C (`src/core/task/repro.ts`, `src/cli/cmd-task.ts`)**: In-memory `on spec` `base` oracle runner, cached detached-worktree (`.canon/cache/worktrees/<sha>`) `on adapter` runner (`E707`–`E708`), and `canon task status|context|verify|finish`.
   - **8D (`src/core/checker/alloy-subset.ts`)**: Static Core IR Alloy-eligibility check (`W413` / `E404`).
   - **8E (`src/core/task/reuse.ts`, `src/targets/ts/reuse-check.ts`)**: Type-directed Hoogle Reuse Brief, `must_reuse` call-graph check, IR α-equivalence / Maranget equivalence, and TS domain-signature & AST-skeleton duplicate check (`W515` / `E709`).

---

## 9. Phase 9 (`v0.9`, Wave 3b) — Complete Alloy 6.2.0 Encoding, Abstraction/Slicing & Witness Export

1. **Atoms, Dynamic Entities, Cross-Area `reads` & `World` Singleton**:
   - `atom A bound B { f: T }` → `sig A { f: one T_enc }` with scope `exactly B A` and `fact` blocks for `assume`s.
   - `entity E bound B { static s: T, var m: U }` → `sig E { var s: lone T_enc, var m: lone U_enc }` and `one sig World { var live_E: set E, ...var_state_fields }` with scope `B E`:
     - **Initial state (`init`)**: `no World.live_E and no s and no m` (and `World.state_field = init_val`).
     - **Inactive-entity invariant**: `all e: E - World.live_E | no e.s and no e.m` (and primed on `World.live_E'`).
     - **Static-field frame**: `all e: World.live_E & World.live_E' | e.s' = e.s` (initialized on `create`, immutable while live).
     - **Per-field unmodified dynamic frame**: Tracked **per `(Entity, var_field)` pair** (never per entity as a whole): for every `var` field `m` of `E`, `all e: (World.live_E & World.live_E') - touched_E_m | e.m' = e.m`.
   - **Cross-Area `reads` Merging**: When checking area `B` that `reads A`, `src/core/alloy/emit.ts` emits one combined `.als` module over the transitive `reads` closure: `init` initializes `A`'s `World` fields to an arbitrary valid snapshot satisfying `A.assumes and A.wf_state and A.inductive_invariants` (never constraining `no World.live_A`, which would leave imported pools permanently empty), keeps `A`'s entities and `state` fields framed (`unchanged`) during `B`'s actions, and verifies cross-area `no_dangling_refs`.
2. **Compound Type & `v0.6` Relational Lowering**:
   - Scalar `T?` → `lone T`; nested options or `Result<T, E>` flatten to `prefix_is_ok: one Bool, prefix_val: lone T, prefix_err: lone E` (`prefix_is_ok = True => no prefix_err else no prefix_val`).
   - `record R { f1: A, f2: B }` and `tuple (A, B)` flatten inline to `<prefix>_f1`, `<prefix>_f2` (or `_0`, `_1`); `Map<(A, B), V>` lowers to ternary relation `A -> B -> lone V`.
   - Tagged union `U = tag1(A) | tag2(B)` flattens to `<prefix>_tag: one U_Tag` plus payload fields constrained to `none` whenever `<prefix>_tag` is another tag.
   - `closure(x in roots: step)` / `closure_inclusive(x in roots: step)` → `roots.^( { a, b: T | b in step(a) } )` / `roots.*(...)` (optimizing single-field projections `x.parent` directly to `roots.^parent` / `roots.*parent`).
   - `sum([expr for x in set_expr where?])` → lowers directly to Alloy's bag sum `sum x: set_expr | (where => expr else 0)` without `W413` slicing.
   - `create ... when` / `create_each` → conditional `one e: E - World.live_E` and injective allocation relation `alloc: keys -> lone (E - World.live_E)`.
   - Witness-bound `choose x in C where P` → existential `some x: C | P[x] and ...`.
3. **Automatic Abstraction & Per-Law Slicing (`W413` vs `E404`)**:
   - `opaque type O` and equality-only `String` values compile automatically to finite `sig O {}` / `sig StringAtom {}` (`bound default_bound`), preserving full Alloy verification on entities with `display_name: String`.
   - Non-`[inductive]` laws or pure helper rules that use Oracle-only `List` slicing/folds, `String` concat/prefix, or `rec` value ADTs are **sliced out** of `.als` with warning `W413 AlloyLawSliced` (and verified via `fast-check`) instead of failing the entire area. `E404 AlloyUnsupportedConstruct` is reserved strictly for `[inductive]` laws or core state fields requiring Alloy proof that use unencodable constructs.
4. **Rules, Grids, Queries, Refinements & `Trace` Sig**:
   - `rule` / `grid` / `query` → Alloy `fun` (single/set relations) or `pred` (`Bool` and multi-column flattened outputs). For `StateReader` symbols inside `next(...)`, codegen emits a primed `fun_next` / `pred_next` reading `World.live_E'` and primed fields `f'`.
   - Refinements `where P(self)` compile to `pred wf_state`, assumed in pre-states of `[inductive]`/`[any]` checks and asserted on post-states of actions.
   - `one sig Trace { var event: one Event, var is_ok: one Bool, var err: lone ErrorUnion, var arg_*: ..., var ret_*: ... }` with terminal stutter `Trace.event = Stutter implies (frame_all and after always Trace.event = Stutter)`.
5. **Verified Alloy 6.2.0 CLI Invocation, `receipt.json`, & Witness Export**:
   *(Verified against `/opt/alloy/org.alloytools.alloy.dist.jar exec --help`)*:
   ```bash
   java -jar "$ALLOY_JAR" exec -f -o "$OUT_DIR" -t none -s "$SOLVER" --nooverflow -q "$MODEL_ALS"
   ```
   `src/core/alloy/runner.ts` caches emitted `.als` + solver config hashes via `node:crypto` `createHash('sha256')` to skip ~1.2s JVM startup on unchanged areas, parses `$OUT_DIR/receipt.json` into `CanonicalTrace`, replays counterexamples against `<area>.oracle.gen.ts`, runs integer saturation probes (`W409`), detects vacuous antecedents (`W406`), and (`--export-witnesses <dir>`) writes deterministic JSON traces for JVM-free CI replay (`canon test --replay-witnesses <dir>`).

---

## 10. Phase 10 (`v0.10`, Wave 3c) — TypeScript `binds` Codec Schema & Known-Failures Ratchet

### 10.1 Formal `CodecOptions` Schema & `variants` Example

```ts
export interface CodecOptions {
  readonly field_case?: 'preserve' | 'camel'; // v0.6: auto-maps snake_case <-> camelCase; default 'preserve'
  readonly fields?: Readonly<Record<string, string>>; // v0.6: per-field wire name overrides
  readonly wire?: 'string' | 'bytes';         // v0.6: opaque / Timestamp wire mapping override
  readonly option?: 'null' | 'undefined';     // default: 'null'
  readonly int?: 'bigint' | 'number';         // default: 'bigint'
  readonly variants?: Readonly<Record<string, {
    readonly tag_field: string;               // e.g. 'kind' or 'status'
    readonly tag: string | boolean;           // e.g. 'route' or true
    readonly fields?: readonly string[];      // maps positional union payload args to named TS object keys
  }>>;
}
```

Example `.canon` binding mapping `assigned(Pool) | rejected(RejectCode)` to `{ kind: 'assigned', pool } | { kind: 'rejected', code }` with automatic `camelCase` fields:

```text
-- Phase 6 (v0.6) codec & variant binding
binds fn select_pool = "acme/routing"::selectPool with {
  field_case: "camel",
  option: "undefined",
  int: "number",
  variants: {
    assigned: { tag_field: "kind", tag: "assigned", fields: ["pool"] },
    rejected: { tag_field: "kind", tag: "rejected", fields: ["code"] },
  },
}
```

### 10.2 Known-Failures Ratchet (`.known.json`, `canon known add`, `canon bless`)

- **Ledger Schema (`<specs_dir>/<area>.known.json`)**: Stores `{ id, status: "open" | "fixed", finding_ref, adapters: string[], action?, match?, minimal_input: CanonicalJson }`. Validates non-empty `finding_ref` (`E601 MissingFindingLink`) and synthetic-only test payloads (`E602 NonSyntheticTestData`).
- **Phase 1 (Adapter-Scoped Pin Replay)**: Replays `minimal_input` for `fixed` entries (`E604 FixedPinRegression` on failure) and `open` entries (`E603 OpenFailureNowPasses` if passing on a listed adapter; verifies unlisted adapters pass).
- **Phase 2 (Slice/Action Exclusion & Downstream Starvation Detection `W605`)**:
  - In **stateful `fc.commands` runs**, when an action triggers an `open` known entry $\ge 20$ times with $>80\%$ hit rate, the runner first narrows exclusion to the matching argument predicate when `match` pins specific enum/variant arguments; if the entire action saturates, it drops that action from the active command pool for remaining `fc_runs` sequences and emits `W605 KnownBugSaturatedSearch`.
  - **Downstream Starvation Report**: The runner tracks per-action execution counts across Phase 2. If excluding a creator/prerequisite action (such as `authorize`) leaves any other non-excluded action with `0` executed steps, `W605` explicitly names every starved downstream action (`W605: saturation of 'authorize' (#42) starved downstream actions: retry_authorize, inspect_hold, expire_window, settle_hold (0 executions)`).
  - If *every* action (or a single-function `[pure]` law) saturates ($\ge 80\%$ known hits after 50 trials, or `totalTrials >= fc_runs * 5`), the runner halts that law's fuzz loop early and emits `W605 KnownBugSaturatedSearch`.
- **Implementation Modules (`v0.10`)**: `src/core/known/schema.ts`, `src/core/known/ratchet.ts`, and `src/cli/cmd-known.ts` (`canon known add`, `canon bless`).

---

## 11. Phase 11 (`v0.11`, Wave 3d) — Formatter, English Weaver (`canon doc`), Z3, Sweeps, Secrets & Roadmap

### 11.1 Per-Expression & Declaration English Templates (`canon doc`)

| AST Node | Deterministic English Rendering |
| :--- | :--- |
| `reads a, b` *(v0.6)* | *"Reads state from `a`, `b` (mutated solely by owning areas)."* |
| `partition P { A = x, B = y \| z }` | *"Every `<Enum>` falls into exactly one `<P>`: **A** (`x`) or **B** (`y`, `z`)."* |
| `check g(...) ! E` *(v0.6)* | *"Reusable refusal guard `g` (may refuse with `E`, never mutates state)."* |
| `query q(...)` *(v0.6)* | *"Read-only query `q` (leaves all state unchanged)."* |
| `requires G` | **Precondition (enabled only when):** $\mathcal{E}(G)$ |
| `refuse when G => c` | **Refuses with** `c` **when:** $\mathcal{E}(G)$ *(leaves all state unchanged)* |
| `create_each k in S => E` *(v0.6)* | *"Create one `E` for each `k` in $\mathcal{E}(S)$."* |
| `choose x in C where P` *(v0.6)* | *"Choose some `x` in $\mathcal{E}(C)$ where $\mathcal{E}(P)$."* |
| `closure(x in R: step)` *(v0.6)* | *"all nodes reachable from $\mathcal{E}(R)$ via $\mathcal{E}(\text{step})$"* |
| `let x = A; B` | *"Let `x` be $\mathcal{E}(A)$; then $\mathcal{E}(B)$"* |
| `if A then B else C` | *"$\mathcal{E}(B)$ when $\mathcal{E}(A)$; otherwise $\mathcal{E}(C)$"* |
| `match E { \| P => R }` | *"Matching $\mathcal{E}(E)$: when $\mathcal{P}(P)$ → $\mathcal{E}(R)$"* |
| `A implies B` | *"Whenever $\mathcal{E}(A)$, $\mathcal{E}(B)$ holds"* |
| `all(x in S: P)` / `exists(x in S: P)` | *"for every `x` in $\mathcal{E}(S)$, $\mathcal{E}(P)$"* / *"for at least one `x` in $\mathcal{E}(S)$, $\mathcal{E}(P)$"* |
| `[f(x) for x in S where P]` / `{f(x) ...}` | *"$\mathcal{E}(f(x))$ for each `x` in $\mathcal{E}(S)$ where $\mathcal{E}(P)$"* |
| `at(s, e)` / `next(e)` | *"$\mathcal{E}(e)$ in state `s`"* / *"$\mathcal{E}(e)$ after the step"* |
| `once(P)` / `historically(P)` | *"$\mathcal{E}(P)$ held at least once up to now"* / *"$\mathcal{E}(P)$ has held at every step up to now"* |
| `unchanged_all` | *"every entity and state variable remains unchanged"* |
| `because "..." ["d1"]` | *"Rationale: ... (Decisions: `d1`)"* *(rendered as provenance badges)* |
| `?("question")` | **Open Question:** *"question"* *(amber badge; blocks non-draft merge)* |

### 11.2 Phase 11 (`v0.11`) Tooling Blueprint & Master Release Matrix

Phase 11 (`v0.11`, Wave 3d) adds five self-contained backends:
1. **Z3 `QF_DT + QF_LIA + QF_UF` Solver (`src/core/decision/z3.ts`)**: Encodes non-finite `when` decision `rule`s over `Int`, `Timestamp`, `Duration`, `opaque` (`QF_UF`), finite `Set<U>` bitvectors, and `record`/`tuple`/`union` (`QF_DT`) into SMT-LIB2 with `z3_timeout_ms` (`E302`/`E303`/`E304`/`W308`), proving `where`-refined return types and keeping `String`/`List` uninterpreted (no `QF_SLIA`, no `QF_NIRA`). Executes the native `z3 -in -smt2` CLI binary via `spawnSync` (explicitly no `z3-solver` npm WASM dependency, avoiding ~34 MB package bloat and Emscripten worker-thread exit hangs).
2. **`sweep` Engine (`src/core/sweep/`)**: Executes `std::text_axes` (`separators`, `neighbours`, `letter_case`, `unicode_forms`, `line_breaks`, `position`, `languages` from `canon.toml` `locales`) using built-in JS `Intl.Segmenter`, `String.prototype.normalize`, and `toLocaleLowerCase(locale)` **exclusively** for `sweep` input mutation (never inside `<_canon`, `canon diff`, or `lower_ascii`), enforcing `must_stay` invariants, validating `skips` justifications, and persisting concrete mutated strings in `.known.json` so pin replay stays ICU-independent.
3. **`canon doc` (`src/core/doc/`, `src/cli/cmd-doc.ts`)**: Deterministic Markdown + HTML generator using §11.1 templates, decision provenance badges, and `.known.json` status badges (zero LLM calls).
4. **Zod Negative-Input Fuzzer (`src/targets/ts/zod-fuzz.ts`)**: Generates malformed/boundary-violating inputs from `binds schema` Zod ASTs and verifies runtime validation via public `.safeParse()` / Standard Schema `['~standard'].validate` only (never internal `_def`, staying compatible across Zod v3 & v4).
5. **`@laros/canon/secrets` (`src/secrets/`)**: Zero-dependency vendored scanner using a curated ~50 prefix-anchored linear-time JS-safe regex ruleset + line-length cap (never raw PCRE `gitleaks.toml` regexes, preventing V8 ReDoS), wired into `[hygiene] scan_secrets = true`.

| Wave / Phase | Version | Deliverables |
| :--- | :--- | :--- |
| **Shipped** / Phase 1 | `v0.1` | Lexer, `E108` case checker, recursive-descent parser, AST, `canon fmt`. |
| **Shipped** / Phase 2 | `v0.2` | 4-namespace resolver, `lub` + flow narrowing, `partition` checker, purity/DAG validator, `--json` diagnostics. |
| **Shipped** / Phase 3 | `v0.3` | Finite decision engine for `grid`s and finite `rule`s (`E301`–`E305`). |
| **Shipped** / Phase 4 | `v0.4` | TS oracle (`<area>.oracle.gen.ts`), temporal registers, `@label` diagnoser, `fast-check` arbitraries, `example` verifier, dead-action BFS, `CanonEmitter` & `canon codegen`. |
| **Shipped** / Phase 5 | `v0.5` | `Because` provenance, `canon.toml`, `CanonTargetPlugin` (`src/targets/ts/` boundaries/hygiene), `canon diff [--strict]`, `canon hook pre-tool`, `[governance]` pipe (`E701`/`W702`). |
| **Wave 1** / Phase 6 | `v0.6` | Base hardening (`assume`, `example` invariants/laws, `[pure]`/`[any]` codegen, non-cyclic `permutation`, BFS caps, deep TS `binds` + `CodecOptions` `field_case`), Maranget symbolic grid engine (`|U|<=12`), `closure`/`closure_inclusive`, cross-area `reads`, `query`/`check`/`effect`/`create_each`/`choose`/`env action`/`return next(...)`, tuples, partial-order `lattice`, `opaque`, `Timestamp`/`Duration`, monomorphized `<T>`, `rec depth N`. |
| **Wave 2** / Phase 7 | `v0.7` | `canon test`, `SpecAdapter` (`InitHandles`/`StepHandles.created`/`chose`/`query`), twin-adapter differential testing, `[pure]`/`[any]` runners, `W406` vacuity, OS lockdir `max_parallel_slots`, `--concurrency` 2-way linearizability, `--replay-witnesses`. |
| **Wave 3** / Phase 8 | `v0.8` | `.task.canon` Task Contracts (`bugfix`/`feature`/`refactor`), live symbol-scoped `canon hook` AST firewall, `repro` (`on spec` / cached worktree `on adapter`), `canon task context` Hoogle reuse brief, dual IR/TS anti-reimplementation gate (`E709`/`W515`), static Alloy-subset pre-lint (`W413`/`E404`). |
| **Wave 3** / Phase 9 | `v0.9` | Alloy 6.2.0 `.als` backend (`exec -t none --nooverflow`, `receipt.json`), `v0.6` relational/`reads` lowering, auto `String`/`opaque` atom abstraction & `W413` per-law slicing, `W409` saturation probes, JSON witness export. |
| **Wave 3** / Phase 10 | `v0.10` | `<area>.known.json` ratchet, Phase 1 pin replay (`E603`/`E604`), Phase 2 slice/action exclusion + `W605` downstream starvation report, `canon known add`, `canon bless`. |
| **Wave 3** / Phase 11 | `v0.11` | Z3 `QF_DT + QF_LIA + QF_UF` solver, `std::text_axes` `sweep` runner, `canon doc` English/HTML weaver, Zod negative-input fuzzer, `@laros/canon/secrets`. |

---

## 12. Scope Boundary, Explicit Non-Goals & Post-`v0.11` Horizons (`v0.12+`)

1. **What Canon + Alloy Never Compiles (Keep Behind `binds fn` / `SpecAdapter`)**:
   - **Heavy numerical, decimal, or ML math**: arbitrary-precision unit/decimal algebra, floating-point embeddings, cosine similarity, RRF scoring (`@laros/metior` stays in host code; Canon models integer minor units or abstract bounds).
   - **Byte-level cryptography & timing side-channels**: AES-GCM, scrypt, WebAuthn, TOTP, constant-time comparisons (model their *abstract guarantees* — e.g. ciphertext AAD binding via `opaque` types — not bit-level rounds).
   - **Locale, calendar & parsing engines**: ICU/CLDR formatting, IANA tzdata DST tables, RFC 5545 RRULE expansion, complex regex/tokenizers (tested via `sweep` + `binds fn` + external conformance tables).
   - **Visual UI, CSS & infrastructure**: React/Expo components, layout assertions, Dockerfiles, CI VM provisioning, and live LLM evals.
2. **Dependency & Runtime Invariants (Explicitly Rejected Dependencies)**:
   - **Target-decoupled pure core (`src/core/`)**: `src/core/` uses zero `node:*`, `Bun.*`, `typescript`, or target-runtime dependencies (`dist/cli/bin.js` `--version`, `fmt`, and `check` run natively on Node 22+ and Bun). Runtime npm `"dependencies"` are limited strictly to `fast-check` and `typescript` for `@laros/canon/targets/ts`, while `@laros/canon/targets/python` drives external Python 3.12+ with zero npm dependencies; Alloy/Z3 remain external binaries.
   - **Keep `src/core/toml.ts` over `smol-toml`**: Preserves zero-dep TOML parsing and `TomlFloatValue` float-on-int rejection (`10.0` vs `10`).
   - **Keep `readdirSync` walkers in `src/cli/workspace.ts` over `fs.globSync`**: Preserves $O(1)$ early pruning of `node_modules`/`.git`/`dist` and avoids Node 22.x vs Bun `exclude` compatibility drift.
   - **No parser generators (`chevrotain`/`tree-sitter`), `graphology`, `marked`, or `z3-solver` WASM**.
3. **Post-`v0.11` Horizons (`v0.12+`)**:
   - **Alloy-only Liveness (`[liveness]`)**: Future-temporal LTL properties (`eventually`, `always`, fairness preconditions) verified solely in Alloy 6.2 (excluded from finite-prefix `SpecAdapter` runs).
   - **Additional `CanonTargetPlugin`s & `CanonEmitter`s**: Python shipped via `@laros/canon/targets/python` (`v0.8.3`); Rust, Go, OpenAPI/wire, and SQL RLS emitters build modularly on `src/core/target.ts` and `src/core/emitter.ts`.
   - **`canon lsp`**: Language Server Protocol server providing go-to-definition, hover types, live Maranget grid-gap diagnostics, and cross-area rename refactoring.
