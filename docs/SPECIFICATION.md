# Canon 0.8 Language & CLI Specification

**Canon**, by [Laros Systems](https://laros.systems) — authoritative language grammar, type system, diagnostic catalogue (`E1xx`–`E7xx`), runtime semantics, and task-contract specification (`v0.8.4`).

See also: [`ARCHITECTURE.md`](./ARCHITECTURE.md) · [`ROADMAP.md`](./ROADMAP.md) · [`README.md`](../README.md)

---

## 1. Project Layout, Manifest, CLI, and Diagnostics

### 1.1 File Discovery & Versioning
- Every specification file begins with `canon 0.8` (pre-`1.0` unified header) and defines **exactly one** `area <name>`. Using another version header emits `E103 UnsupportedSpecVersion`.
- Files live under `<specs_dir>/<area>.canon` (default `specs/<area>.canon`), where the filename stem must equal `<area>` (`E105`).
- In `binds` clauses (`"..." :: Export`), module specifiers starting with `./` or `../` resolve relative to the directory containing `<area>.canon`; bare package/subpath specifiers (`"acme/routing"`) resolve from the workspace root (`canon.toml` directory) using `tsconfig.json` module resolution.
- **Package & Runtime Baseline**: Published as `@laros/canon` (`https://github.com/laros-labs/canon`, MIT license), 100% standalone with zero dependency on `laros`. All code in `src/` uses standard `node:*` built-ins only (`engines.node >= 22.0.0`) with zero `Bun.*` globals so it runs identically on Node 22+ and Bun, with `#!/usr/bin/env node` on `canon` CLI.

### 1.2 Project Manifest (`canon.toml`)

Placed at the repository root:

```toml
[project]
spec_version = "0.8"              # "0.8" (pre-1.0 unified baseline)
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
| `canon check [--draft] [--json] [--config <path>] [<files...>]` | Parses, enforces identifier casing, typechecks, checks totality/disjointness, runs dead-action BFS & `example` checks (including `assume`, `invariant`, `[reachable]` laws), runs target plugin boundary/hygiene/`binds` rules, pipes to `[governance].verify_cmd`, runs static `W413`/`E404` Alloy-subset lint (`v0.8+`). | All checks pass | Any spec, hole (non-draft), boundary, governance (`E701`), or solver error | `2`: CLI/config error; `3`: solver crash |
| `canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]` | Generates artifacts for built-in (`ts`, `python`) or plugged `CanonEmitter` target modules cleanly inside `<out_dir>`. | Artifacts written | Parse/type error or path collision | `2`: usage/target/module error |
| `canon test [--draft] [--adapter <id>] [--runs <n>] [--concurrency] [--replay-witnesses <dir>]` | Generates `<gen_dir>/<area>.oracle.gen.ts` (or `<area>_oracle_gen.py` for Python), acquires an OS lockdir slot (`max_parallel_slots`), replays committed Alloy witnesses and `<area>.known.json` pins, and executes `SpecAdapter` / `[pure]` / `[any]` / `query` / `--concurrency` linearizability runs (Phase 7 / `v0.7`). | All active tests pass & open known failures fail | Unlisted failure, fixed pin regression, or open failure passing | `2`: usage/adapter missing; `3`: runtime crash |
| `canon task <status\|context\|verify\|finish> [--json] [--task <path>] [--config <path>]` | Enforces `.canon/task.canon` delta contracts: prints task diff/budget (`status`), outputs a type-directed Hoogle Reuse Brief (`context`), checks blast-radius scope, anti-weakening, `repro` red-to-green witnesses, IR/TS anti-duplication (`E709`/`W515`), `canon check`, and `canon test` (`verify`), or cleans up `.canon/task.canon` with commit trailers (`finish`) (Phase 8 / `v0.8`). | Gate / context / finish passes | Any contract, scope, weakening, repro, reuse, check, or test violation (`E703`–`E709`) | `2`: missing/malformed contract or git ref error |
| `canon fmt [--check] [--config <path>] [<files...>]` | Formats `.canon` files canonically (2-space indent, aligned `grid` pipe columns, normalized `because "..." ["id"]` tags and imports). When `<files...>` is omitted, auto-discovers `.canon` files under `<specs_dir>`. | Formatted | Diff exists (`--check`) | `2`: syntax error |
| `canon diff [<base_ref>] [--json] [--strict] [--config <path>]` | Compares `<base_ref>` (default `origin/main`) vs working tree at the checked AST + expanded finite-grid level, reporting `changed_symbols` (with `grid_flips`, `old_decisions`, `new_decisions`) and target `code_surface`. `--strict` enforces `[governance]` & `require_decisions`. | Report printed | Breaking/unapproved diff in `--strict` (`E701`) | `2`: git ref error |
| `canon hook pre-tool [--config <path>] [--decision <id>]` | Reads agent `PreToolUse` JSON on stdin (`Edit`/`Write`/`Bash`); when `.canon/task.canon` is active (`v0.8+`), unconditionally locks `*.task.canon`/`canon.toml`/`*.known.json` (unless `CANON_TASK_UNLOCK=1`), enforces `scope.allow_code`, blocks mutating `Bash` on `specs/**`, and runs in-memory `.canon` AST symbol diffing against `base` on `Edit`/`Write`; otherwise blocks writes to `<specs_dir>/**`, `*.canon`, `*.known.json`, `canon.toml` unless unlocked (`CANON_SPEC_UNLOCK=1` / `CANON_DECISION_UNLOCK` / `--decision`); always blocks `--no-verify` / `-n`. Truncates stderr block messages at `governance.max_hook_output_lines` (default `40`). | Tool call allowed | — | `2`: blocked with stderr explanation |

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
  P --> T["4-Namespace Resolver, Type & Purity Checker"]
  T -->|"grid & finite rule"| Z["Symbolic Maranget + Finite Decision Engine"]
  T -->|"Monomorphize & lower"| IR["Desugared Core IR (src/core/ir/)"]
  IR -->|"Compile-time checks"| EX["Example Evaluator & Bounded Dead-Action BFS"]
  IR -->|"CanonEmitter"| O["TS Oracle (.oracle.gen.ts) / Python Oracle (_oracle_gen.py)"]
  O -->|"SpecAdapter + binds"| F["fast-check (TS) / Hypothesis (Python)"]
  T -->|"CanonTargetPlugin"| B["ts.TypeChecker (TS) / Python ast Boundaries & Clones"]
  P -->|"Base vs HEAD diff"| D["canon diff / canon hook / canon task"]
```

---

## 3. Lexical Rules & Complete Formal Grammar (`canon 0.8` EBNF)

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
VersionHeader   ::= "canon" "0" "." "8"                   (* Pre-1.0 unified header *)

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
canon 0.8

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
## 8. Runtime Integration, Diff, Governance & Task Contracts

### 8.1 `SpecAdapter` & Handle Virtualization (`canon test`)

`canon test` generates standalone test oracles (`<area>.oracle.gen.ts` for TypeScript, `<area>_oracle_gen.py` for Python 3.12+) and drives live differential conformance against `binds adapter`, `binds schema` (Zod/Standard Schema or Pydantic v2/`Enum`), `binds fn`, twin adapters, JSON witnesses (`--replay-witnesses`), and `--concurrency` 2-way linearizability (TypeScript).

```ts
export type EntityHandle<Kind extends string = string> = `${Kind}#${number}`;

/** Passed to `init` and `hydrate` to register pre-existing atoms and hydrated entities */
export interface InitHandles {
  bind(handle: EntityHandle, realId: string): void;
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
}

/** Passed to `step` and witness-bound actions during command execution */
export interface StepHandles {
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
  created<K extends string>(kind: K, realId: string): EntityHandle<K>;
  chose<T>(varName: string, realValue: T): void;
}

export type QueryHandles = Pick<StepHandles, 'toReal' | 'toSpec'>;

export interface SpecAdapter<
  Driver,
  OracleState extends { atoms: unknown; entities: unknown; state: unknown; imported?: unknown },
  ActionCall,
  ActionOutcome,
  QueryCall = never,
  QueryOutcome = never,
> {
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

- **Handle Completeness (`E509`)**: Any atom handle not explicitly bound during `init` defaults to its literal handle string (`'IdempotencyKey#1'`). During `hydrate(state, handles)`, **every** live entity handle in `state.entities` (and `state.imported`) must be bound via `handles.bind(h, realId)` before `hydrate` returns (`E509 UnmappedEntityOrAtomHandle`).
- **Optimistic `created`/`chose` Verification (`E509` / `E510`)**: Before each `adapter.step`, the runner initializes per-kind cursors from `nextEntityIds[kind]` (`1` default) and validates `observedCreated` against `step.createdQueue` in exact length, kind, and order (`E509` on mismatch, including allocations during refused calls). Any action able to allocate two or more entities of the same kind (`create` twice or `create_each`) requires `adapter.project` (`E510 MissingAdapterCapability`).
- **Automatic Trace Shrinking (`E506`)**: Both TypeScript (`fc.asyncModelRun`) and Python (`_shrink_adapter_trace`) shrink failing multi-step sequences down to minimal counterexample traces.

### 8.2 Wire `CodecOptions` (`[codec]`, `codec with`, `binds ... with`)

```ts
export interface CodecOptions {
  readonly field_case?: 'preserve' | 'camel';
  readonly fields?: Readonly<Record<string, string>>;
  readonly wire?: 'string' | 'bytes';
  readonly option?: 'null' | 'undefined';
  readonly int?: 'bigint' | 'number';
  readonly variants?: Readonly<Record<string, {
    readonly tag_field: string;
    readonly tag: string | boolean;
    readonly fields?: readonly string[];
  }>>;
}
```

Precedence: per-`binds` `with { ... }` overrides area `codec with { ... }`, which overrides `[codec]` in `canon.toml`:

```text
-- Bind a Canon type/function with custom wire field casing and tagged-union discriminators:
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

### 8.3 Structural Diff (`canon diff`), `PreToolUse` Hook, & Optional `[governance]`

1. **`canon diff [<base_ref>] [--json] [--strict] [--config <path>]`**: Compares `<base_ref>` (default `origin/main`) against working tree/`HEAD` at the checked AST and expanded finite-grid level (`changed_symbols` with `grid_flips`, `old_decisions`, `new_decisions`, `wildcard_absorptions`, and target `code_surface` including `newExports`, `newTypes`, `newTables`, and per-function patch smells).
2. **`canon hook pre-tool [--config <path>] [--decision <id>]`**: Reads agent tool-call JSON on stdin (`Edit`/`Write`/`Bash`); exits `2` with stderr explanation (truncated to `governance.max_hook_output_lines`, default `40`) on disallowed writes to specs/manifest files or `git commit --no-verify` / `-n`. Unlock tokens: `CANON_SPEC_UNLOCK=1`, `CANON_DECISION_UNLOCK=<id>`, `--decision <id>`, or `CANON_TASK_UNLOCK=1` for task contracts/manifests.
3. **Optional `[governance]` Pipe**: Defaults to `enabled = false` when omitted. When enabled with `verify_cmd`, `canon check` and `canon diff --strict` pipe `{ diff, cited_decisions }` JSON on stdin and map rejections to `E701` / `W702`.

### 8.4 Task Contracts (`.canon/task.canon`, `canon task 0.8`)

Task contracts enforce $\Delta$-level contracts over `base -> HEAD` across `bugfix`, `feature`, and `refactor` modes:

- **`bugfix`**: Default-allows `+example <area>`, requires a `repro` (`E703` if omitted) that fails against `base` (`E707`) and passes on `HEAD` (`E708`) — via in-memory `on spec`, TypeScript `on binds`, or cached detached worktrees (`.canon/cache/worktrees/<sha>`) `on adapter("<id>")`.
- **`feature`**: Explicitly scopes allowed spec additions/edits (`allow_spec`) and code globs (`allow_code`, including `owns(area)`), checked against `must_add`, `must_modify`, `must_reuse`, and `canon check` + `canon test`.
- **`refactor`**: Locks spec semantics (`diffPrograms(base, HEAD) == ∅`, `E704` on changes).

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
    example merge_gate::"pushing a commit after approval blocks merge" on spec
  }

  expect_diff {
    must_modify: [merge_gate::push_commit]
    must_reuse: [tenancy::has_capability]
    preserve_laws: true
    preserve_invariants: true
    preserve_examples: true
    no_wildcard_absorptions: true
    forbid_reimplementation: true
    allow_weaken: []
  }

  verify {
    areas: [merge_gate]
    concurrency: false
  }
}
```

- **Live In-Memory AST Hook**: On `Edit`/`Write` to `.canon` files while `.canon/task.canon` is active, `canon hook pre-tool` applies edits in memory, diffs AST symbols against `base` (`< 5 ms`), and blocks out-of-scope edits (`E704`), weakened laws/invariants/examples (`E705`), or wildcard absorptions (`W307`).
- **Hoogle Reuse Brief & Anti-Reimplementation (`canon task context`, `E709`, `W515`)**: Surfaces import-legal `.canon` callables and target workspace exports matching domain `SemType`s; `must_reuse` checks resolved call graphs (`E706`); diff-scoped checks flag IR $lpha$-/truth-table equivalents (`E709`) and target domain-signature or AST-skeleton clones (`W515`).
- **Static Alloy-Subset Pre-Linter (`W413` / `E404`)**: Validates Core IR eligibility during `canon check`, emitting `E404` for `[inductive]` laws using `Oracle-only` constructs and `W413` for sliced non-`[inductive]` laws.
