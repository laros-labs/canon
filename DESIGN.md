# Canon Language & Compiler Specification (v0.5)

A typed, executable specification language and verification toolchain for human-and-agent software engineering.

In this system, **`.canon` is the single authored source of truth**, and **English prose is a deterministic build preview** (like Markdown to HTML) — never hand-edited.

---

## 1. Project Layout, Manifest, CLI, and Diagnostics

### 1.1 File Discovery & Versioning
- Every specification file begins with `canon 0.5` and defines **exactly one** `area <name>`.
- Files live under `<specs_dir>/<area>.canon` (default `specs/<area>.canon`), where the filename stem must equal `<area>` (`E105`).
- In `binds` clauses (`"..." :: Export`), module specifiers starting with `./` or `../` resolve relative to the directory containing `<area>.canon`; bare package/subpath specifiers (`"acme/routing"`) resolve from the workspace root (`canon.toml` directory) using `tsconfig.json` module resolution.
- **Package & Runtime Baseline**: Published as `@laros/canon` (`https://github.com/laros-labs/canon`, MIT license), 100% standalone with zero dependency on `laros`. All code in `src/` uses standard `node:*` built-ins only (`engines.node >= 22.0.0`) with zero `Bun.*` globals so it runs identically on Node 22+ and Bun, with `#!/usr/bin/env node` on `canon` CLI.

### 1.2 Project Manifest (`canon.toml`)

Placed at the repository root:

```toml
[project]
spec_version = "0.5"
specs_dir    = "specs"
gen_dir      = "tests/.canon-gen"
target       = "typescript"       # Target plugin id ("typescript" | "ts" | custom plugin)
tsconfig     = "tsconfig.json"
test_runner  = "bun"              # "bun" | "vitest" | "node"
locales      = ["en", "es", "ca"] # Used by std::text_axes::languages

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
max_parallel_slots = 2            # OS lockdir semaphore limiting concurrent `canon test` workers

# Optional per-adapter overrides for slower integration backends
[verification.adapters.postgres]
fc_runs            = 50
fc_max_steps       = 25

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
scan_secrets   = false            # Deferred to Phase 9 (`@laros/canon/secrets`)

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
| `canon check [--draft] [--json] [--config <path>] [<files...>]` | Parses, enforces identifier casing, typechecks, checks totality/disjointness, runs dead-action BFS & `example` checks, runs target plugin boundary & hygiene rules (`[boundaries]`, `[hygiene]`, `owns code`, `owns enum`), and pipes to `[governance].verify_cmd` when configured. | All checks pass | Any spec, hole (non-draft), boundary, governance (`E701`), or solver error | `2`: CLI/config error; `3`: solver crash |
| `canon codegen [--config <path>] [--out-dir <dir>] [--target <id>]... [--emitter <module>]... [--list-targets] [<files...>]` | Generates artifacts for built-in (`ts`) or plugged `CanonEmitter` target modules cleanly inside `<out_dir>`. | Artifacts written | Parse/type error or path collision | `2`: usage/target/module error |
| `canon test [--draft] [--adapter <id>] [--runs <n>]` | Generates `<gen_dir>/<area>.oracle.gen.ts`, acquires an OS lockdir slot (`max_parallel_slots`), replays `<area>.known.json` pins, and executes `SpecAdapter` & `fast-check` runs (Phase 6). | All active tests pass & open known failures fail | Unlisted failure, fixed pin regression, or open failure passing | `2`: usage/adapter missing; `3`: runtime crash |
| `canon fmt [--check] [--config <path>] [<files...>]` | Formats `.canon` files canonically (2-space indent, aligned `grid` pipe columns, normalized `because "..." ["id"]` tags and imports). When `<files...>` is omitted, auto-discovers `.canon` files under `<specs_dir>`. | Formatted | Diff exists (`--check`) | `2`: syntax error |
| `canon diff [<base_ref>] [--json] [--strict] [--config <path>]` | Compares `<base_ref>` (default `origin/main`) vs working tree at the checked AST + expanded finite-grid level, reporting `changed_symbols` (with `grid_flips`, `old_decisions`, `new_decisions`) and target `code_surface`. `--strict` enforces `[governance]` & `require_decisions`. | Report printed | Breaking/unapproved diff in `--strict` (`E701`) | `2`: git ref error |
| `canon hook pre-tool [--config <path>] [--decision <id>]` | Reads agent `PreToolUse` JSON on stdin (`Edit`/`Write`/`Bash`); blocks writes to `<specs_dir>/**`, `*.canon`, `*.known.json`, `canon.toml` unless `CANON_SPEC_UNLOCK=1`, `CANON_DECISION_UNLOCK=<id>`, or valid `--decision <id>`, and always blocks `git commit --no-verify` / `-n`. Truncates stderr block messages at `governance.max_hook_output_lines` (default `40`). | Tool call allowed | — | `2`: blocked with stderr explanation |
| `canon doc [--out <dir>]` | Renders deterministic English + Markdown/HTML grids, decision provenance badges, and status badges from `.canon` + `.known.json` (zero LLM calls). | Docs written | Spec fails `check --draft` | `2`: I/O error |
| `canon known add --finding <ref> <report.json>` | Validates synthetic-only inputs and records a new `open` entry in `<area>.known.json`. | Entry added | Duplicate or non-synthetic input | `2`: missing `--finding` |
| `canon bless [<id>]` | Verifies that `open` entry `<id>` now passes across its scoped adapters, transitioning status `open` → `fixed`. | Entries blessed | Named entry still fails | `2`: unknown `<id>` |

### 1.4 Structured Diagnostics (`--json`) & Unique Error Code Catalogue

Every diagnostic emits `{ code, severity: "error" | "warning", area, file, span: { start: { line, col, offset }, end: { line, col, offset } }, message, because?, hint? }`. Numeric IDs are unique across errors (`E`) and warnings (`W`):

- **`1xx` Lexical & Syntax**: `E101 UnexpectedToken`, `E102 UnterminatedString`, `E103 UnsupportedSpecVersion`, `E104 ReservedKeyword`, `E105 AreaFileMismatch`, `E106 MalformedGridColumns`, `E107 BinderInGridPattern`, `E108 InvalidIdentifierCase`.
- **`2xx` Resolution, Types & Purity**: `E201 UnresolvedName`, `E202 DuplicateDeclaration`, `E203 ShadowedBuiltin`, `E204 AmbiguousVariant`, `E205 TypeMismatch`, `E206 PartitionIncomplete`, `E207 PartitionOverlap`, `E208 TypeAnnotationRequired`, `E209 RecursiveType`, `E210 RecursiveRule`, `E211 StaticFieldMutation`, `E212 ImpureInPureContext`, `E213 TemporalOutsideReachable`, `E214 ActionCallInExpr`, `E215 DuplicateFieldAssign`, `E216 CrossAreaMutation`, `E217 RationalePolicyViolation` *(including empty or duplicate decision IDs in `Because`)*, `E218 UnqualifiedStateInHyperproperty`, `E219 ExternalFnInOracle`, `E220 StatefulCrossAreaImport`, `E221 MissingOrDuplicateFieldInit`, `E222 UnknownSubsetMember`, `E223 AtomReferencesEntity`, `E224 InconsistentPatternBinders`, `E225 CrossAreaAssume`.
- **`3xx` Decision Rules, Grids & Z3**: `E301 NonFiniteGridParam`, `E302 IncompleteDomain`, `E303 OverlappingClauses`, `E304 DeadClause`, `E305 UnresolvedQuestionHole`, `E306 UndecidableRuleDomain`, `W307 WildcardAbsorbedNewVariant`, `W308 SolverUnknownDeadClause`, `W309 FilterRefinementMayStarve`.
- **`4xx` State, Alloy & Examples**: `E401 ExampleFailed`, `E402 ExampleDisabledRequires`, `E403 AlloyCounterexample`, `E404 AlloyUnsupportedConstruct`, `E405 DeadAction`, `W406 VacuousLaw`, `E407 DanglingEntityReference`, `E408 AssumeReferencesMutableState`, `W409 AlloyIntBoundReached`, `E410 AtomBoundExceeded`, `W411 SkippedExternalFnExample`, `W412 PossiblyDeadAction`.
- **`5xx` Binds, Boundaries & Hygiene**: `E501 MissingBoundExport`, `E502 ZodShapeMismatch`, `W503 UnverifiedZodRefinement`, `E504 UnauthorizedAreaImport`, `E505 ForeignEnumBranching`, `E506 OracleMismatch`, `E507 ImpureRuleBind`, `E508 UnboundOwnedEnum`, `E509 UnmappedEntityOrAtomHandle`, `E510 MissingAdapterCapability`, `E511 SiblingBoundaryViolation`, `E512 PackageBoundaryViolation`, `E513 BannedCallViolation`, `W514 FileSizeExceeded`.
- **`6xx` Known-Failures Ledger**: `E601 MissingFindingLink`, `E602 NonSyntheticTestData`, `E603 OpenFailureNowPasses`, `E604 FixedPinRegression`, `W605 KnownBugSaturatedSearch`.
- **`7xx` Governance & Provenance**: `E701 UnapprovedSpecChange`, `W702 SupersededDecisionRef`.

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

## 3. Lexical Rules & Complete Formal Grammar (v0.5 EBNF)

### 3.1 Lexical & Case Rules

1. **Encoding & Comments**: UTF-8. Whitespace is not indentation-sensitive. Line comments `-- ... \n`; non-nesting block comments `/* ... */`.
2. **Unsigned Integer Literals**: `IntLit ::= [0-9]+ ("_" [0-9]+)*`. Signs are **never** part of `IntLit`; `-1` parses as unary `-` applied to `1`, so `x - 1` and `x -1` both lex cleanly as `Ident("x") "-" IntLit("1")`.
3. **Strings & Booleans**: `StringLit` is double-quoted `"..."` with escapes `\"`, `\\`, `\n`, `\r`, `\t`, `\u{XXXX}`. `BoolLit ::= "true" | "false"`.
4. **Enforced Identifier Case (`E108 InvalidIdentifierCase`)**:
   - **Type names** (`lattice`, `enum`, `subset`, `partition`, `record`, `type`, `atom`, `entity`) **must** match `PascalCase` (`^[A-Z][A-Za-z0-9]*$`).
   - **Area, callable, field, variant, label, and variable names** (`area`, `rule`, `grid`, `action`, `law`, `sweep`, `assume`, `invariant`, fields, enum/lattice variants, parameters, `let`/`for any`/`given`/`step` bindings, including state variables `s1, s2: state`) **must** match `snake_case` (`^[a-z][a-z0-9_]*$`). External TypeScript export names after `::` in `Endpoint` (`"module"::ExportName`) are exempt from `E108`.
5. **Hard-Reserved Keywords vs Contextual Names**:
   - **Hard-Reserved Keywords (100)** (alphabetical; mechanically verified against §3.2):
     `action`, `adapter`, `all`, `and`, `any`, `area`, `assume`, `at`, `atom`, `axes`, `because`, `binds`, `bottom`, `bound`, `by`, `canon`, `code`, `create`, `destroy`, `diff`, `div`, `each`, `else`, `entity`, `enum`, `err`, `example`, `exists`, `expect`, `false`, `fn`, `for`, `given`, `grid`, `guarded`, `historically`, `if`, `implies`, `imports`, `in`, `inductive`, `instances`, `inter`, `invariant`, `is_err`, `is_ok`, `lattice`, `law`, `let`, `live`, `map_empty`, `map_of`, `match`, `mod`, `must_stay`, `next`, `none`, `not`, `ok`, `on`, `once`, `only`, `or`, `otherwise`, `owns`, `partition`, `permutation`, `priority`, `pure`, `reachable`, `record`, `refuse`, `requires`, `return`, `rule`, `schema`, `seeds`, `self`, `skip`, `skips`, `some`, `state`, `static`, `step`, `steps`, `subset`, `sweep`, `then`, `top`, `true`, `type`, `unchanged`, `unchanged_all`, `union`, `unit`, `use`, `var`, `when`, `where`, `with`.
   - **Contextual `FieldName` & `GenBounds` Keys**: `FieldName ::= Ident | Keyword`. Any keyword is legal after `.` (`a.state`, `res.ok`, `item.step`) and before `:` in field declarations, record literals, `create` initializers, `GenBounds`, `CodecOpts`, and `with` updates. Type-bound keys (`len`, `alphabet`) and alphabet names (`ascii_printable`, `utf8`, `digits`, `hex`) are validated contextually inside `GenBounds` by the typechecker rather than reserved globally, keeping `len(x)` and variable names like `digits` or `hex` valid everywhere.
6. **Syntactic Disambiguation Invariants**:
   - **No `{` ambiguity before block bodies**: `HeaderExpr` (used in `if <HeaderExpr> {`, `for each ... where <HeaderExpr> {`, and `match <HeaderExpr> {`) omits unparenthesized `TypeRef { ... }` record literals and `with { ... }` updates.
   - **No `let` vs `in` conflict**: Expression-level `let` uses `;` (`let x = e1; e2`).
   - **Explicit `let` binders in `match` patterns**: `let v` (or subset-narrowing `let v in SubsetRef`) binds variable `v`; bare `snake_case` names match enum/union variants (`| some(running) => ...`).
   - **Semicolon-free statement boundaries**: Every statement in `ActionBody` and `ExampleDecl` starts with a keyword or `(Ident | "state") "." FieldName ":="`, and no expression continues with a bare `Ident`.
   - **Structural-only `|`**: Set operations use `union`, `inter`, `diff`.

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
                  | ActionDecl
                  | LawDecl
                  | SweepDecl
                  | ExampleDecl

(* --- Finite, Algebraic & Refined Types --- *)
LatticeDecl     ::= "lattice" Ident "=" Ident ("<" Ident)+

EnumDecl        ::= "enum" Ident "=" Ident ("|" Ident)* EnumSubDecl*
EnumSubDecl     ::= "subset" Ident "=" Ident ("|" Ident)*
                  | "partition" Ident "{" SubsetBind ("," SubsetBind)* ","? "}"
SubsetBind      ::= Ident "=" Ident ("|" Ident)*

TypeDecl        ::= "record" Ident "{" FieldDecl* "}"
                  | "type" Ident "=" TypeDef

TypeDef         ::= VariantDecl ("|" VariantDecl)+               (* tagged union, >= 2 variants *)
                  | TypeExpr ("where" Expr)?                     (* domain refinement over `self` *)

FieldDecl       ::= FieldName ":" TypeExpr ","?
TypeRef         ::= (Ident "::")? Ident
QualifiedName   ::= Ident ("::" Ident ("::" Ident)?)?

TypeExpr        ::= PrimaryType "?"?
                  | TypeRef "in" "{" Ident ("," Ident)* "}"      (* inline finite enum subset *)

PrimaryType     ::= TypeRef ("<" TypeExpr ("," TypeExpr)* ">")? GenBounds?
                  | "{" FieldDecl+ "}"

GenBounds       ::= "(" FieldInitList ")"                        (* Contextual keys: len: a..b, alphabet: ascii_printable|utf8|digits|hex *)

VariantDecl     ::= Ident ("(" TypeExpr ("," TypeExpr)* ")")?

ParamList       ::= Param ("," Param)*
Param           ::= Ident ":" TypeExpr

(* --- Pure Rules & Finite Grids --- *)
RuleDecl        ::= "rule" Ident "(" ParamList? ")" "->" TypeExpr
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

ActionDecl      ::= "action" Ident "(" ParamList? ")"
                    ("->" TypeExpr)?
                    ("!" TypeExpr)?
                    Because
                    "{" ActionBody "}"

ActionBody      ::= RequiresClause*
                    LetStmt*
                    RefuseClause*
                    EffectStmt*
                    ReturnStmt?

RequiresClause  ::= "requires" Expr
LetStmt         ::= "let" Ident (":" TypeExpr)? "=" (CreateExpr | Expr)
CreateExpr      ::= "create" Ident "{" FieldInitList? "}"
RefuseClause    ::= "refuse" "when" Expr "=>" Expr

EffectStmt      ::= LValue ":=" Expr
                  | "destroy" Ident
                  | "if" HeaderExpr "{" EffectStmt* "}" ("else" "{" EffectStmt* "}")?
                  | "for" "each" Ident ":" TypeRef ("where" HeaderExpr)? "{" EffectStmt* "}"

LValue          ::= (Ident | "state") "." FieldName
ReturnStmt      ::= "return" Expr

(* --- Laws, Sweeps, Examples --- *)
LawDecl         ::= "law" Ident "[" LawModifiers "]"
                    Because
                    "{" LawBody "}"

LawModifiers    ::= LawMode ("," LawOpt)* ("on" Ident ("," Ident)*)?
LawMode         ::= "pure" | "any" | "reachable"
LawOpt          ::= "inductive"
                  | "steps" IntLit (".." IntLit)?

LawBody         ::= ("for" "any" QuantItem ("," QuantItem)* ("where" Expr)? ":")?
                    Expr

QuantItem       ::= Ident ("," Ident)* ":" QuantDomain
                  | "step" (Ident "(" (Ident ("," Ident)*)? ")")? ("->" Ident)?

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
                  | "step" (StepBind "=")? Ident "(" ArgList? ")"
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
PostfixOp       ::= "." FieldName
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
PostfixNoBraceExpr ::= PrimaryNoBraceExpr ("." FieldName | "(" ArgList? ")")*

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
                  | "{" Expr ("," Expr)* ","? "}"
                  | "{" FieldInit ("," FieldInit)+ ","? "}"
                  | "[" "]"
                  | "[" Expr ("," Expr)* ","? "]"
                  | "[" Expr "for" Ident "in" Expr ("where" Expr)? "]"
                  | "(" Expr ")"

BuiltinCall     ::= ("some" | "ok" | "err" | "is_ok" | "is_err" | "live" | "instances"
                    | "bottom" | "top" | "at" | "next" | "once" | "historically"
                    | "map_empty" | "unchanged")
                    "(" ArgList? ")"
                  | "map_of" "(" "[" (MapEntry ("," MapEntry)* ","?)? "]" ")"

Literal         ::= IntLit | StringLit | BoolLit
```

---

## 4. Built-in Types, Refinements, Standard Library, and Ordering

### 4.1 Inductive Definition of Finite Types (for `grid`)

A type $T$ is **Finite** (eligible as a `grid` parameter, with per-parameter cardinality $|T| \le 16{,}384$ via `GRID_MAX_CARDINALITY`, `E301`) iff $T$ is `Unit`, `Bool`, `lattice`, `enum` or subset, `U?` ($U$ Finite), `Result<A, B>` ($A, B$ Finite), `Set<U>` ($U$ Finite, $|U| \le 6$), `record` of Finite fields, or a non-recursive tagged union of Finite payloads. Across all parameters of a `grid` or finite `rule`, the total Cartesian product is capped at `MAX_PRODUCT_DOMAIN = 65,536` combinations (`src/core/decision.ts`).

The built-in opaque type `AnyResult` (assigned to wildcard `step -> res` result bindings in laws) represents the heterogeneous outcome of any action: it is non-finite (`finiteCardinality` is `null`), accepted by `is_ok(r)` and `is_err(r)`, lowers to `unknown` in generated TypeScript, and cannot be shadowed (`E203`).

### 4.2 Refinement Types (`where`), `GenBounds`, and Backend Handling

`type T = Base where P(self)`, `String(len: a..b, alphabet: K)`, and `List<U>(len: a..b)` define semantic subtypes (`T <: Base`):

1. **Dynamic Oracle & Boundary Enforcement**: Every value constructed at or marshaled into type `T` (`let x: T = ...`, `create`, `:=`, `return`, `binds fn` boundary, `hydrate`) evaluates $P(\text{val})$ (or length/alphabet bounds) and traps with `SpecRefinementError` on violation.
2. **Recognized Generator Forms vs Filter Fallback (`W309`)**:
   - **Direct generation (zero rejection)**: `String(len: a..b, alphabet: K)`, `List<U>(len: a..b)`, and `Int where ...` conjunctions of constant linear bounds (`lo <= self`, `self < hi`, etc., merged into `[min, max]`).
   - **Arbitrary predicates** (e.g., `Int where self mod 7 == 3` or multi-field `record` refinements): `fast-check` generates the underlying `Base` (intersected with any extracted linear interval) wrapped in `.filter(v => evalPred(v))` (capped at 1,000 draws per sample) and `canon check` emits warning `W309 FilterRefinementMayStarve`.
3. **Backend Solver Treatment**:
   - **Z3 (`QF_DT + QF_LIA`)**: Linear `Int` and finite-field `record`/`union` `where` predicates are encoded directly in SMT-LIB2 (assumed on inputs, proved on `rule` outputs of type `T`). Because `String` and `List` lie outside `QF_DT + QF_LIA`, Z3 leaves `String(...)` and `List(...)` values as uninterpreted sorts during `rule` guard analysis (skipping static output-bound proof on string/list bounds and deferring to dynamic oracle checks; branching on `len(...)` without `by priority` + `otherwise` still raises `E306`).
   - **Alloy 6**: Alloy-subset `where` predicates compile to predicate `wf_T[v]`, included in the global state well-formedness predicate `wf_state` (assumed on pre-states of `[inductive]`/`[any]` checks and asserted on post-states of every `action`!).

### 4.3 Built-in Functions Catalogue

User declarations cannot shadow any built-in below (`E203`):

| Function | Signature | Semantics |
| :--- | :--- | :--- |
| `bottom(L)` / `top(L)` | `(type L: lattice) -> L` | Least / greatest rung of `lattice L` |
| `min(a, b)` / `max(a, b)` | `(T, T) -> T` (`T`: `Int` or `lattice`) | Lesser / greater of two ordered values |
| `min_of(c, default)` / `max_of(c, default)` | `(Set<T> \| List<T>, T) -> T` | Fold `min`/`max` over collection (`default` if empty) |
| `size(s)` / `is_empty(s)` | `(Set<T> \| Map<K, V>) -> Int` / `Bool` | Cardinality / emptiness test |
| `len(x)` | `(String \| List<T>) -> Int` | Unicode code-point count of `String` or element count of `List<T>` |
| `contains(s, sub)` | `(String, String) -> Bool` | Substring test |
| `concat(a, b)` | `(List<T>, List<T>) -> List<T>` | List concatenation |
| `get(m, k)` | `(Map<K, V>, K) -> V?` | Returns `some(v)` if `k` present, else `none` |
| `put(m, k, v)` / `remove(m, k)` | `(Map<K, V>, K, V) -> Map<K, V>` | Functional map update / key removal |
| `keys(m)` | `(Map<K, V>) -> Set<K>` | Set of keys present in `m` |
| `unwrap_or(opt, fallback)` | `(T?, T) -> T` | Unwraps `some(v)` or returns `fallback` |
| `is_ok(r)` / `is_err(r)` | `(Result<T, E> \| AnyResult) -> Bool` | Result tag predicates |
| `instances(X)` | `(type X: atom \| entity) -> Set<X>` | Fixed universe of `atom X` or current live set $\text{live}_X(S)$ of `entity X` |
| `live(e)` | `(E: entity) -> Bool` | Equivalent to `e in instances(E)` |
| `at(s_var, expr)` | `(state, T) -> T` *(multi-state `[any]` laws)* | Evaluates `StateReader` operations inside `expr` against state snapshot `s_var` |
| `next(expr)` | `(T) -> T` *(reachable `step` laws)* | Evaluates `StateReader` operations inside `expr` against post-state $S'$ |
| `once(p)` / `historically(p)` | `(Bool) -> Bool` *(reachable laws)* | Inclusive past temporal operators over $S_0 \dots S_t$ |
| `unchanged(target, ...)` | `(entity \| state.field, ...) -> Bool` | Asserts live set & all `var` fields of named targets equal in $S$ and $S'$ |
| `unchanged_all` | `Bool` *(reachable `step` laws)* | Expands to `unchanged(...)` across all declared `entity` types and `state` fields |

### 4.4 Canonical Total Order (`<_canon`) & UTF-32 Code-Point String Note

Set comprehensions `[f(x) for x in set_expr]`, `for each x: E`, and JSON set serialization iterate in canonical total order `<_canon`: `Unit` < `Bool` (`false < true`) < `Int` (numeric) < `String` (**Unicode scalar code-point order**) < `lattice`/`enum` (declaration order) < `atom`/`entity` handles (numeric index `E#1 < E#2 < E#10`) < `Option` (`none < some(x)`) < `Result` (`err < ok`) < `List`/`Set` (lexicographic) < `record` (field declaration order) < tagged `union` (variant declaration order, then payload tuple).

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
   - `use other_area::Symbol` may only import types and `Pure` `rule`s/`grid`s (`E220` on `entity`, `state`, `StateReader` rules, or `action`s).
   - External `binds fn f(...) -> T = ...` (no `.canon` body) may only be called in `sweep`, `[pure]` `law`, and `example` (`E219 ExternalFnInOracle`). `binds fn` on a `StateReader` rule is rejected (`E507`). `owns enum E` requires `binds schema E = ...` (`E508`).

### 5.2 Subtyping, General Join (`lub`), Pattern Binders, and Flow Narrowing
- **Subtyping ($T_1 <: T_2$)**: Reflexive-transitive closure of `SubsetS <: EnumE`, `RefinedT <: Base` (including `GenBounds`), and covariant `Option`, `Set`, `List`, `Result`.
- **General Join ($\text{lub}(T_1, T_2)$)**: If $T_1 <: T_2$, returns $T_2$ (and symmetrically); if $S_1, S_2 <: E$ are subsets of `enum E`, returns $E$; if $R_1, R_2 <: B$ are refinements of $B$, returns $B$; lifts covariantly over containers (`E205` if undefined).
- **Flow Narrowing & Subset Pattern Binders**:
  1. **Conditional & Pre-State Path Narrowing**: Because variables are immutable and all reads inside an `action` observe immutable pre-state $S$, flow narrowing applies both to bare identifiers `x` and to stable field paths `x.f_1...f_k` (including `a.state` and `state.field`):
     - Inside the positive branch of `if p in SubsetS then pos else neg`, `if cond and p in SubsetS then pos else neg`, `if p in SubsetS { ... }` (action effect), or `when p in SubsetS => rhs`, path `p` is narrowed to `SubsetS` (and narrowed to `CompS` in `else` when `SubsetS` belongs to a 2-arm `partition { SubsetS, CompS }`).
     - After `requires p in SubsetS` in an `action`, path `p` is narrowed to `SubsetS` across all subsequent clauses of that `action`.
  2. **Pattern Narrowing**: In `match`, `let v in SubsetS` matches values belonging to `SubsetS` and binds `v: SubsetS` in the arm's RHS.
  3. **Disjunctive Pattern Binders**: In a multi-pattern cell/arm `pat_1, pat_2 => rhs`, **every** alternative $pat_i$ must bind the **exact same set of variable names**, and each variable's type across alternatives joins via $\text{lub}$ (`E224 InconsistentPatternBinders`).

---

## 6. Operational & Runtime Semantics

### 6.1 Five-Step Action Execution Order (Refusals Preceding Bounded-Pool Guard)

For `action a(params) -> Ret ! Err` invoked in pre-state $S$:
1. **Step 1 — Preconditions (`requires`)**: Evaluates all `requires` clauses in pre-state $S$ (with entity parameters in $\text{live}_E(S)$). If any `requires` is `false`, the transition is **disabled** (`E402` if called in `example`).
2. **Step 2 — Local Bindings & Tentative Allocations (`let` / `create`)**: Evaluates `let` bindings sequentially over $S$. `let x = create E { f: v, ... }` builds a tentative instance with fields `{ f: v, ... }`.
3. **Step 3 — Domain Refusals (`refuse when`)**: Evaluates `refuse when` clauses top-to-bottom over $S$ and `let` bindings. The first true guard **discards tentative `create`s** and returns `(Err(code), S)` with zero state change — **even if the live entity pool is at `bound B`**, ensuring refusal paths remain reachable and testable in full-pool states.
4. **Step 4 — Pool-Capacity Guard, Simultaneous Effects & Implicit Frame**:
   - *Bounded Capacity Guard*: In bounded verification modes (Alloy and bounded `fast-check` pools), if committing Step 2's tentative `create E` instances would exceed `bound B` ($|\text{live}_E(S)| + k_E > B$), the transition is **disabled** here (after non-refusal is confirmed).
   - *Simultaneous Effects*: All `if` headers, `for each` domains (`instances(E)` in $S$), and `:=` RHS expressions read pre-state $S$ (plus Step 2 `let`s) and write to post-state $S'$ at most once per concrete `(instance, field)` or `state.field` (`E215` / `SpecDuplicateWriteError`). Tentative `create`s enter $\text{live}_E(S')$; `destroy e` removes $e$ from $\text{live}_E(S')$. Unassigned locations retain $S'(l) = S(l)$.
5. **Step 5 — Return (`return`)**: Evaluates over pre-state $S$ and `let` bindings (default `unit`), returning `(Ok(val), S')` (when `! Err` is declared) or `(val, S')` (when infallible).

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
canon 0.5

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

## 8. Backend, Target Plugin & Governance Specifications (Phases 4–7)

### 8.0 Language-Agnostic Core (`src/core/`) vs. Target Plugins (`src/targets/`)

Just as `src/core/emitter.ts` isolates code generation behind `CanonEmitter` + `EmitterRegistry`, static code analysis, test adaptation, boundary checking, and code hygiene sit behind `CanonTargetPlugin` + `TargetRegistry` in `src/core/target.ts`:
- **`src/core/` (zero target-language dependencies)**: `.canon` lexer/parser/formatter, typechecker, finite decision engine, runtime verifier, `CanonEmitter` / `CanonTargetPlugin` contracts, `canon.toml` loader, `canon diff`, `canon hook`, `canon doc`, `.known.json` schema, and Alloy 6.2 / Z3 emitters.
- **`src/targets/ts/` (`target = "typescript"`)**:
  1. `tsOracleEmitter` + Phase 6 `SpecAdapter` runner (`canon test`, OS lockdir semaphore honoring `max_parallel_slots`).
  2. `ts.TypeChecker` area boundary (`owns code`, `imports only`, `imports code` → `E504`), `owns enum` foreign branching linter (`E505`), and generic `canon.toml` `[boundaries]` rules (`siblings_isolated` → `E511`, `only_in` → `E512`, `banned_calls` → `E513`).
  3. Zod `binds schema` shape inspector (`E501`, `E502`, `W503`).
  4. Code hygiene (`[hygiene]`): `max_code_lines` / `max_test_lines` (`W514`) and AST structural surface delta (`newExports`, `newTypes`, `newTables`, per-function patch smells) emitted in `canon diff --json` `code_surface`.
- **Standalone Credential Scanner (Phase 9)**: `"./secrets"` (`@laros/canon/secrets`) will provide a zero-dependency vendored gitleaks scanner (`findCredentials` / `scanRepository`) wired into `[hygiene] scan_secrets = true`.
- **Non-Goal**: Canon never scrapes Markdown spec/task/area files or greps prose quotes; `.canon` replaces Markdown specs as the single authored truth.

### 8.0a Phase 5 — Read-Only Spec Lock (`canon hook pre-tool`), `canon diff --json`, and Optional `[governance]`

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

### 8.1 Phase 4 — TS Oracle Exports, Law Evaluators, Temporal Registers, and Arbitraries

`<gen_dir>/<area>.oracle.gen.ts` exports:

1. **State & Transition Core**:
   - `AreaOracleState`, `ProjectedAreaState` (`Pick<AreaOracleState, 'entities' | 'state'>`), `createInitialState(bounds?)`, `canRunAction(state, call)`, and `stepAction(state, call) -> { nextState, outcome, createdQueue }`.
2. **Past-Temporal Boolean Register Bank (`once` / `historically`)**:
   - Each `once(P_k)` or `historically(P_k)` AST subformula across all `[reachable]` laws is assigned a static integer slot `0 .. M-1`.
   - `initLawMemory(s0): ReadonlyArray<boolean>` computes `reg[k] = evalBool(P_k, s0)`.
   - `advanceLawMemory(prevReg, sNext): ReadonlyArray<boolean>` updates `reg[once_k] = prevReg[once_k] || evalBool(P_k, sNext)` and `reg[hist_k] = prevReg[hist_k] && evalBool(P_k, sNext)` in $O(M)$ per step.
3. **Per-Step Law Evaluators & Two-Pass `@label` Diagnosis**:
   - `checkInitialLaws(s0, mem0): LawFailure | null` evaluates all `[reachable]` state laws at $S_0$.
   - `checkStepLaws(prevState, call, nextState, outcome, nextMem): LawFailure | null` evaluates:
     - Every `[reachable]` **state law** at `(nextState, nextMem)`, ranging `for any e: E` over `nextState.entities.E.keys()`.
     - Every `[reachable]` **transition (`step`) law** matching `call`, ranging `for any e: E` over `prevState.entities.E.keys()`, evaluating bare `StateReader` expressions against `prevState`, `next(expr)` against `nextState`, and `once`/`historically` from `nextMem`.
   - **Zero-Overhead `@label` Hook**: On the passing path, laws run compiled boolean JS functions. Only when a law returns `false` does `diagnoseLaw(ast, ctx)` walk the falsified AST branch (`@lbl: P` returns `diagnose(P) ?? "lbl"` when `P` is false; `A and B` descends into the first false operand; `A implies B` descends into `B`; `A or B` returns `diagnose(A) ?? diagnose(B)`; `not A` stops and returns `null`; `all(x in S: P)` descends into the first `<_canon` element falsifying `P`), returning `{ law, label: string | null, witness }`.
4. **`fast-check` Arbitrary Synthesis (Complete Type Table)**:
   - `Unit` → `fc.constant(undefined)`; `Bool` → `fc.boolean()`; `enum`/`lattice`/subset → `fc.constantFrom(...members)`.
   - `atom A` → `fc.constantFrom(...oracleState.atoms.A)` (plus valid static field tables satisfying `assume`).
   - `entity E` (in `fc.commands` generator at `modelState`): draws `fc.constantFrom(...modelState.entities.E.keys())`; if `modelState.entities.E.size === 0`, actions taking an `E` parameter are skipped at command-generation time.
   - `Int` → `fc.bigInt({ min, max })` from extracted linear `where` bounds (default `[-1_000_000n, 1_000_000n]`), chained with `.filter(pred)` if `W309` non-linear conjuncts exist.
   - `String` → `fc.string({ minLength: a, maxLength: b, unit })` (`len: 0..64, alphabet: utf8` when unannotated).
   - `T?` → `fc.option(arbT, { nil: null })`; `Result<T, E>` → `fc.oneof(arbT.map(ok), arbE.map(err))`.
   - `List<U>` → `fc.array(arbU, { minLength: a, maxLength: b })` (`len: 0..12` when unannotated).
   - `Set<U>` → `fc.uniqueArray(arbU, { comparator: canonEq }).map(canonSort)`.
   - `Map<K, V>` → `fc.uniqueArray(fc.tuple(arbK, arbV), { selector: ([k]) => k, comparator: canonEq }).map(canonSortEntries)`.
   - `record R { f1: T1, ... }` → `fc.record({ f1: arbT1, ... })` (chained with `.filter(pred)` if refined via `where`).
   - Tagged union `v1(A1, ...) | v2` → `fc.oneof(fc.tuple(arbA1, ...).map(args => ({ kind: 'v1', args })), fc.constant({ kind: 'v2' }), ...)`.
   - JSON serialization in `CanonicalTrace` and `.known.json` encodes `bigint` as `{ "$int": "<decimal>" }`.

### 8.2 Phase 6 — `SpecAdapter`, `InitHandles` vs `StepHandles`, and Multi-Create Order

```ts
export type EntityHandle<Kind extends string = string> = `${Kind}#${number}`;

/** Passed to `init` and `hydrate` to register pre-existing atoms and hydrated entities */
export interface InitHandles {
  /** Bind a spec atom or pre-existing hydrated entity handle ('IdempotencyKey#1', 'Hold#1') to a real ID */
  bind(handle: EntityHandle, realId: string): void;
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
}

/** Passed to `step` and `project` during command execution */
export interface StepHandles {
  toReal(handle: EntityHandle): string;
  toSpec(kind: string, realId: string): EntityHandle | undefined;
  /**
   * Pops the next expected handle of `kind` from the oracle's `createdQueue` in lexical `let` evaluation order,
   * binds `handle <-> realId`, and returns `handle`. Throws E509 if unexpected.
   */
  created<K extends string>(kind: K, realId: string): EntityHandle<K>;
}

export interface SpecAdapter<Driver, OracleState extends { atoms: unknown; entities: unknown; state: unknown }, ActionCall, ActionOutcome> {
  readonly name: string;
  init(atoms: OracleState['atoms'], handles: InitHandles): Promise<Driver>;
  step(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>;
  project?(driver: Driver, handles: StepHandles): Promise<Pick<OracleState, 'entities' | 'state'>>;
  hydrate?(state: OracleState, handles: InitHandles): Promise<Driver>;
  teardown?(driver: Driver): Promise<void>;
}
```

- **Handle Completeness**: Any atom handle not explicitly bound during `init` defaults to its literal handle string (`'IdempotencyKey#1'`). During `hydrate(state, handles)`, **every** live entity handle in `state.entities` must be bound via `handles.bind(h, realId)` before `hydrate` resolves (`E509 UnmappedEntityOrAtomHandle`).
- **Same-Kind Multi-Create Order**: If one action executes two or more `create E` expressions of the **same** entity kind `E` (`let e1 = create E ...` then `let e2 = create E ...`), the adapter must report `handles.created('E', id1)` and `handles.created('E', id2)` in that exact `let` order, **and `canon test` requires `adapter.project` to be implemented** (`E510 MissingAdapterCapability` if `project` is omitted on an area with same-kind multi-creates, since handle-swap inversions cannot be detected without field projection).

### 8.3 Phase 7 — Complete Alloy 6.2.0 Encoding & Verified CLI

1. **Atoms, Dynamic Entities & `World` Singleton**:
   - `atom A bound B { f: T }` → `sig A { f: one T_enc }` with scope `exactly B A` and `fact` blocks for `assume`s.
   - `entity E bound B { static s: T, var m: U }` → `sig E { var s: lone T_enc, var m: lone U_enc }` and `one sig World { var live_E: set E, ...var_state_fields }` with scope `B E`:
     - **Initial state (`init`)**: `no World.live_E and no s and no m` (and `World.state_field = init_val`).
     - **Inactive-entity invariant**: `all e: E - World.live_E | no e.s and no e.m` (and primed on `World.live_E'`).
     - **Static-field frame**: `all e: World.live_E & World.live_E' | e.s' = e.s` (initialized on `create`, immutable while live).
     - **Per-field unmodified dynamic frame**: Tracked **per `(Entity, var_field)` pair** (never per entity as a whole, so mutating `h.state` still frames `h.window_elapsed`): for every `var` field `m` of `E`, `all e: (World.live_E & World.live_E') - touched_E_m | e.m' = e.m`, where `touched_E_m` is the exact set of instances assigned on field `m` in the active branch.
2. **Compound Type Flattening**:
   - Scalar `T?` → `lone T`; nested options or `Result<T, E>` flatten to `prefix_is_ok: one Bool, prefix_val: lone T, prefix_err: lone E` (`prefix_is_ok = True => no prefix_err else no prefix_val`).
   - `record R { f1: A, f2: B }` flattens inline to `<prefix>_f1`, `<prefix>_f2`.
   - Tagged union `U = tag1(A) | tag2(B)` flattens to `<prefix>_tag: one U_Tag` plus payload fields constrained to `none` whenever `<prefix>_tag` is another tag.
3. **Rules, Grids, Refinements & `Trace` Sig**:
   - `rule` / `grid` → Alloy `fun` (for single/set relations) or `pred` (for `Bool` and multi-column flattened outputs). For `StateReader` rules referenced inside `next(...)`, codegen emits a primed `fun_next` / `pred_next` reading `World.live_E'` and primed fields `f'`.
   - Refinements `where P(self)` compile to `pred wf_state`, assumed in pre-states of `[inductive]`/`[any]` checks and asserted on post-states of actions.
   - `one sig Trace { var event: one Event, var is_ok: one Bool, var err: lone ErrorUnion, var arg_*: ..., var ret_*: ... }` with terminal stutter `Trace.event = Stutter implies (frame_all and after always Trace.event = Stutter)`.
4. **Verified Alloy 6.2.0 CLI Invocation & `receipt.json`** *(verified directly against `/opt/alloy/org.alloytools.alloy.dist.jar exec --help`: `-t, --type <none|text|table|json|xml>`, `-n, --nooverflow`, `-o, --output <dir>`, `-s, --solver`, `-f, --force`, `-q, --quiet`)*:
   ```bash
   java -jar "$ALLOY_JAR" exec -f -o "$OUT_DIR" -t none -s "$SOLVER" --nooverflow -q "$MODEL_ALS"
   ```
   `-t none` skips per-solution text/table file formatting while writing **`$OUT_DIR/receipt.json`** directly at the root of `$OUT_DIR`. `canon check` parses `$OUT_DIR/receipt.json` into `CanonicalTrace`, replays counterexamples against `<area>.oracle.gen.ts`, and runs integer saturation probes (`W409`) checking whether any `Int` expression can hit $2^{B-1}-1$ or $-2^{B-1}$.

---

## 9. TypeScript `binds` Codec Schema & Known-Failures Runner

### 9.1 Formal `CodecOptions` Schema & `variants` Example

```ts
export interface CodecOptions {
  readonly option?: 'null' | 'undefined';     // default: 'null'
  readonly int?: 'bigint' | 'number';         // default: 'bigint'
  readonly variants?: Readonly<Record<string, {
    readonly tag_field: string;               // e.g. 'kind' or 'status'
    readonly tag: string | boolean;           // e.g. 'route' or true
    readonly fields?: readonly string[];      // maps positional union payload args to named TS object keys
  }>>;
}
```

Example `.canon` binding mapping `assigned(Pool) | rejected(RejectCode)` to `{ kind: 'assigned', pool } | { kind: 'rejected', code }`:

```text
binds fn select_pool = "acme/routing"::selectPool with {
  option: "undefined",
  int: "number",
  variants: {
    assigned: { tag_field: "kind", tag: "assigned", fields: ["pool"] },
    rejected: { tag_field: "kind", tag: "rejected", fields: ["code"] },
  },
}
```

### 9.2 Known-Failures Action Exclusion & Degraded-Coverage Warning (`W605`)

1. **Phase 1 (Adapter-Scoped Pin Replay)**: Replays `minimal_input` for `fixed` entries (`E604` on failure) and `open` entries (`E603` if passing on a listed adapter; verifies unlisted adapters pass).
2. **Phase 2 (Slice/Action Exclusion & Downstream Starvation Detection `W605`)**:
   - In **stateful `fc.commands` runs**, when an action triggers an `open` known entry $\ge 20$ times with $>80\%$ hit rate, the runner first narrows exclusion to the matching argument predicate when `match` pins specific enum/variant arguments; if the entire action saturates, it drops that action from the active command pool for remaining `fc_runs` sequences and emits `W605 KnownBugSaturatedSearch`.
   - **Downstream Starvation Report**: The runner tracks per-action execution counts across Phase 2. If excluding a creator/prerequisite action (such as `authorize`) leaves any other non-excluded action with `0` executed steps (starved because its entity pool stayed empty or its `requires` never became reachable), `W605` explicitly names every starved downstream action (`W605: saturation of 'authorize' (#42) starved downstream actions: retry_authorize, inspect_hold, expire_window, settle_hold (0 executions)`).
   - If *every* action (or a single-function `[pure]` law) saturates ($\ge 80\%$ known hits after 50 trials, or `totalTrials >= fc_runs * 5`), the runner halts that law's fuzz loop early, catches `KnownBugSaturatedSignal` / `PreconditionFailure`, and emits `W605 KnownBugSaturatedSearch`.

---

## 10. Formatter (`canon fmt`), English Weaver (`canon doc`), and Build Order

### 10.1 Per-Expression & Declaration English Templates (`canon doc`)

| AST Node | Deterministic English Rendering |
| :--- | :--- |
| `partition P { A = x, B = y \| z }` | *"Every `<Enum>` falls into exactly one `<P>`: **A** (`x`) or **B** (`y`, `z`)."* |
| `requires G` | **Precondition (enabled only when):** $\mathcal{E}(G)$ |
| `refuse when G => c` | **Refuses with** `c` **when:** $\mathcal{E}(G)$ *(leaves all state unchanged)* |
| `let x = A; B` | *"Let `x` be $\mathcal{E}(A)$; then $\mathcal{E}(B)$"* |
| `if A then B else C` | *"$\mathcal{E}(B)$ when $\mathcal{E}(A)$; otherwise $\mathcal{E}(C)$"* |
| `match E { \| P => R }` | *"Matching $\mathcal{E}(E)$: when $\mathcal{P}(P)$ → $\mathcal{E}(R)$"* |
| `A implies B` | *"Whenever $\mathcal{E}(A)$, $\mathcal{E}(B)$ holds"* |
| `all(x in S: P)` / `exists(x in S: P)` | *"for every `x` in $\mathcal{E}(S)$, $\mathcal{E}(P)$"* / *"for at least one `x` in $\mathcal{E}(S)$, $\mathcal{E}(P)$"* |
| `[f(x) for x in S where P]` | *"$\mathcal{E}(f(x))$ for each `x` in $\mathcal{E}(S)$ where $\mathcal{E}(P)$"* |
| `at(s, e)` / `next(e)` | *"$\mathcal{E}(e)$ in state `s`"* / *"$\mathcal{E}(e)$ after the step"* |
| `once(P)` / `historically(P)` | *"$\mathcal{E}(P)$ held at least once up to now"* / *"$\mathcal{E}(P)$ has held at every step up to now"* |
| `unchanged_all` | *"every entity and state variable remains unchanged"* |
| `because "..." ["d1"]` | *"Rationale: ... (Decisions: `d1`)"* *(rendered as provenance badges)* |
| `?("question")` | **Open Question:** *"question"* *(amber badge; blocks non-draft merge)* |

### 10.2 Compiler Implementation Order
1. **Phase 1 — Front-End**: Lexer (unsigned `IntLit`, contextual `FieldName`), `E108` case checker, recursive-descent parser (`HeaderExpr`, `let x = e1; e2`, `let v in Subset` binders, `given`-first examples), AST, and `canon fmt`.
2. **Phase 2 — Static Semantics**: 4-namespace resolver, general `lub` + flow narrowing, `partition` checker, `Pure`/`StateReader` & `at(s, ...)` validator, DAG check, and `--json` diagnostics.
3. **Phase 3 — Finite Decision Engine**: Exact finite enumerator for `grid`s and finite `rule`s (`E301..E305`).
4. **Phase 4 — TS Oracle, Law Codegen & Pluggable Emitters**: `<area>.oracle.gen.ts` (code-point `<_canon`, past-temporal register bank, two-pass `@label` diagnoser, `fast-check` arbitrary synthesis, `example` verifier, dead-action BFS), plus `CanonEmitter` / `EmitterRegistry` and `canon codegen`.
5. **Phase 5 — Provenance, `canon.toml`, Target Boundaries/Hygiene, `canon diff`, `canon hook` & Governance Seam**: `Because` `["id"]` provenance refs, Node 22+ / Bun portability, `canon.toml` loader, `CanonTargetPlugin` + `src/targets/ts/` (`siblings_isolated`, `only_in`, `banned_calls`, `owns code`/`owns enum`, `[hygiene]` file sizes + AST `code_surface` delta), `canon diff [--json] [--strict]`, `canon hook pre-tool`, and optional `[governance]` `verify_cmd` pipe (`E701`/`W702`).
6. **Phase 6 — `SpecAdapter` & Real Code Testing**: `InitHandles.bind` + `StepHandles.created`, `ProjectedAreaState` twin diffing, `[any]` hydrate/project runner, `CodecOptions` marshaling, and OS lockdir `max_parallel_slots`.
7. **Phase 7 — Alloy 6.2.0 Backend**: Full `.als` emitter (`exec -f -o $OUT -t none -s $SOLVER --nooverflow -q`, `$OUT/receipt.json` trace extractor, `wf_state` refinements, `W409` integer bound probes).
8. **Phase 8 — `.known.json` Ratchet**: Adapter-scoped Phase 1 pin replay, Phase 2 action-excluding continuation + `W605` degraded-coverage warnings, `canon known add`, and `canon bless`.
9. **Phase 9 — Extended Tooling**: `@laros/canon/secrets` vendored credential scanner (`scan_secrets`), Z3 `QF_DT + QF_LIA` solver, `std::text_axes` sweeps, Zod runtime inspector, and `canon doc`.
