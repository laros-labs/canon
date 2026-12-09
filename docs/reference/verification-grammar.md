# Verification Grammar

Look up the syntax for laws, examples, and sweep declarations.

## Laws

Specify targets either inside the brackets or immediately after them.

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
```

## Examples

```ebnf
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
```

## Sweeps

The parser accepts sweep declarations. Executing text sweeps is [planned](../ROADMAP.md).

```ebnf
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
