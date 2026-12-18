# Language Grammar

Complete EBNF syntax for Canon specs: files, areas, declarations, types, expressions, state, actions, and verification constructs.

See [Language and Types](./language-and-types.md), [Decision Grids](./decision-grids.md), and [State and Laws](./state-and-laws.md) for semantics.

## Files and areas

```ebnf
SpecFile        ::= VersionHeader AreaHeader UseDecl* Decl*
VersionHeader   ::= "canon" "0" "." ("5" | "6" | "7" | "8")

AreaHeader      ::= "area" Ident AreaClause*
                  | "fragment" "area" Ident                      (* companion fragment file; no header clauses *)
AreaClause      ::= "owns" "code" StringLit ("," StringLit)*
                  | "owns" "enum" Ident ("," Ident)*
                  | "guarded" StringLit ("," StringLit)*
                  | "imports" "only" Ident ("," Ident)*
                  | "imports" "code" Ident ("," Ident)*
                  | "reads" Ident ("," Ident)*                     (* read-only entity/state access *)
                  | "codec" CodecOpts                              (* area default CodecOptions *)
                  | "binds" "schema" TypeRef ("for" Ident)? "=" Endpoint CodecOpts?
                  | "binds" "fn" Ident FnSig? ("for" Ident)? "=" Endpoint CodecOpts?
                  | "binds" "adapter" Ident ("for" Ident)? "=" Endpoint CodecOpts?

FnSig           ::= "(" ParamList? ")" "->" TypeExpr
Endpoint        ::= StringLit "::" Ident
CodecOpts       ::= "with" "{" FieldInitList "}"

UseDecl         ::= "use" Ident "::" (Ident | "{" Ident ("," Ident)* ","? "}")
```

## Declarations and types

```ebnf
Decl            ::= LatticeDecl
                  | EnumDecl
                  | TypeDecl
                  | OpaqueDecl
                  | AtomDecl
                  | EntityDecl
                  | StateDecl
                  | AssumeDecl
                  | InvariantDecl
                  | RuleDecl
                  | GridDecl
                  | CheckDecl
                  | EffectDecl
                  | QueryDecl
                  | ActionDecl
                  | LawDecl
                  | SweepDecl
                  | ExampleDecl

Because         ::= "because" StringLit ("[" StringLit ("," StringLit)* ","? "]")?

LatticeDecl     ::= "lattice" Ident "=" Ident ("<" Ident)+
                  | "lattice" Ident "{" LatticeChain ("," LatticeChain)* ","? "}" (* partial-order Hasse chains *)
LatticeChain    ::= Ident ("<" Ident)+

EnumDecl        ::= "enum" Ident "=" Ident ("|" Ident)* EnumSubDecl*
EnumSubDecl     ::= "subset" Ident "=" Ident ("|" Ident)*
                  | "partition" Ident "{" SubsetBind ("," SubsetBind)* ","? "}"
SubsetBind      ::= Ident "=" Ident ("|" Ident)*

TypeDecl        ::= "record" Ident TypeParams? "{" FieldDecl* "}"
                  | "rec" "record" Ident TypeParams? "depth" IntLit "{" FieldDecl* "}"
                  | "type" Ident TypeParams? "=" TypeDef
                  | "rec" "type" Ident TypeParams? "depth" IntLit "=" TypeDef
OpaqueDecl      ::= "opaque" "type" Ident
TypeParams      ::= "<" Ident ("," Ident)* ">"                     (* compile-time monomorphized *)

TypeDef         ::= VariantDecl ("|" VariantDecl)+               (* tagged union, >= 2 variants *)
                  | TypeExpr ("where" Expr)?                     (* domain refinement over `self` *)

FieldDecl       ::= FieldName ":" TypeExpr ","?
TypeRef         ::= (Ident "::")? Ident
QualifiedName   ::= Ident ("::" Ident ("::" Ident)?)?

TypeExpr        ::= PrimaryType "?"?
                  | TypeRef "in" "{" Ident ("," Ident)* "}"      (* inline finite enum subset *)

PrimaryType     ::= TypeRef ("<" TypeExpr ("," TypeExpr)* ">")? GenBounds?
                  | "{" FieldDecl+ "}"
                  | "(" TypeExpr ("," TypeExpr)* ")"

GenBounds       ::= "(" FieldInitList ")"                        (* Contextual keys: len: a..b, alphabet: ascii_printable|utf8|digits|hex *)
VariantDecl     ::= Ident ("(" TypeExpr ("," TypeExpr)* ")")?
ParamList       ::= Param ("," Param)*
Param           ::= Ident ":" TypeExpr
```

## Expressions

```ebnf
Expr            ::= LetExpr
                  | IfExpr
                  | MatchExpr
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
PostfixOp       ::= "." (FieldName | IntLit)                       (* `.0`, `.1` tuple projection *)
                  | "(" ArgList? ")"
                  | "with" "{" FieldInitList "}"
```

A block header (`HeaderExpr`) is an `ImpliesExpr` with postfix record updates and named record literals disabled at the outer level. Wrap a record literal, update, or expression-level `if`, `let`, or `match` in parentheses to use it before a block.

```ebnf
ArgList         ::= Expr ("," Expr)*
FieldInitList   ::= FieldInit ("," FieldInit)* ","?
FieldInit       ::= FieldName ":" Expr
MapEntry        ::= Expr "->" Expr

PrimaryExpr     ::= PrimaryNoBraceExpr
                  | TypeRef "{" FieldInitList? "}"               (* `record` literal only; never `atom` or `entity` *)

PrimaryNoBraceExpr ::= Literal
                  | "unit" | "none" | "self" | "unchanged_all"
                  | "state" "." FieldName
                  | QuantifiedExpr
                  | BuiltinCall
                  | QualifiedName
                  | "{" "}"
                  | "{" Expr "for" Ident "in" Expr ("where" Expr)? "}" (* set comprehension *)
                  | "{" Expr ("," Expr)* ","? "}"
                  | "{" FieldInit ("," FieldInit)+ ","? "}"
                  | "[" "]"
                  | "[" Expr ("," Expr)* ","? "]"
                  | "[" Expr "for" Ident "in" Expr ("where" Expr)? "]"
                  | "(" Expr ("," Expr)* ")"                       (* 1 = group, >=2 = tuple *)

BuiltinCall     ::= ("some" | "ok" | "err" | "is_ok" | "is_err" | "live" | "instances"
                    | "bottom" | "top" | "at" | "next" | "once" | "historically"
                    | "map_empty" | "unchanged")
                    "(" ArgList? ")"
                  | ("closure" | "closure_inclusive" | "terminal" | "join_over") "(" Ident "in" Expr ":" Expr ")"
                  | "map_of" "(" "[" (MapEntry ("," MapEntry)* ","?)? "]" ")"

Literal         ::= IntLit | StringLit | BoolLit
```

## State, actions, checks, and queries

```ebnf
AtomDecl        ::= "atom" Ident ("bound" IntLit)? ("{" FieldDecl* "}")?
EntityDecl      ::= "entity" Ident ("bound" IntLit)? "{" EntityField* "}"
EntityField     ::= ("static" | "var")? FieldName ":" TypeExpr ("=" Expr)? ","? (* omitted mutability defaults to static *)
StateDecl       ::= "state" "{" StateField+ "}"
StateField      ::= FieldName ":" TypeExpr "=" Expr ","?

AssumeDecl      ::= "assume" Ident Because "{" Expr "}"
InvariantDecl   ::= "invariant" Ident ("[" "inductive" "]")? Because "{" Expr "}"

CheckDecl       ::= "check" Ident "(" ParamList? ")" "!" TypeExpr Because "{" CheckStmt* "}"
CheckStmt       ::= "let" Ident (":" TypeExpr)? "=" Expr
                  | RefuseClause
                  | "check" QualifiedName "(" ArgList? ")"

EffectDecl      ::= "effect" Ident "(" ParamList? ")" Because "{" EffectStmt* "}"

QueryDecl       ::= ("@" Ident)* "query" Ident "(" ParamList? ")"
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
PreEffectStmt   ::= LetStmt | RefuseClause | CheckCallStmt
LetStmt         ::= "let" Ident (":" TypeExpr)? "=" (CreateExpr | CreateEachExpr | ChooseExpr | Expr)
CreateExpr      ::= "create" TypeRef "{" FieldInitList? "}" ("when" Expr)?
CreateEachExpr  ::= "create_each" Ident "in" Expr "=>" Ident "{" FieldInitList? "}"
ChooseExpr      ::= "choose" Ident (":" TypeExpr | "in" Expr) ("where" Expr)?
CheckCallStmt   ::= "check" QualifiedName "(" ArgList? ")"
RefuseClause    ::= "refuse" "when" Expr "=>" Expr

EffectStmt      ::= LValue ":=" Expr
                  | "destroy" Ident
                  | "effect" QualifiedName "(" ArgList? ")"
                  | "if" HeaderExpr "{" EffectStmt* "}" ("else" "{" EffectStmt* "}")?
                  | "for" "each" Ident ":" TypeRef ("where" HeaderExpr)? "{" EffectStmt* "}"

LValue          ::= (Ident | "state") "." FieldName
ReturnStmt      ::= "return" Expr
```

## Laws, examples, and sweeps

```ebnf
LawDecl         ::= "law" Ident "[" LawModifiers "]" ("on" LawTarget ("," LawTarget)*)?
                    Because
                    "{" LawBody "}"

LawModifiers    ::= LawMode ("," LawOpt)* ("on" LawTarget ("," LawTarget)*)?
LawTarget       ::= Ident | "@" Ident                              (* `@tag` matrix target *)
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

SweepDecl       ::= "sweep" Ident "on" QualifiedName
                    Because
                    "{"
                      "seeds" "[" StringLit ("," StringLit)* ","? "]"
                      "axes" "[" QualifiedName ("," QualifiedName)* ","? "]"
                      ("skips" "[" QualifiedName ("," QualifiedName)* ","? "]" Because)*
                      ("must_stay" "[" StringLit ("," StringLit)* ","? "]")?
                      "expect" "(" Ident "," Ident "," Ident ")" ":" Expr
                    "}"
```

See [Decision Grids](./decision-grids.md#grammar) for `grid` and `rule` syntax.
