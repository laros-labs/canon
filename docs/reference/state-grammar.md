# State and Action Grammar

Look up declarations for state, actions, checks, effects, and queries.

## State declarations

```ebnf
AtomDecl        ::= "atom" Ident ("bound" IntLit)? ("{" FieldDecl* "}")?

EntityDecl      ::= "entity" Ident ("bound" IntLit)? "{" EntityField* "}"
EntityField     ::= ("static" | "var")? FieldName ":" TypeExpr ","? (* omitted mutability defaults to static *)

StateDecl       ::= "state" "{" StateField+ "}"
StateField      ::= FieldName ":" TypeExpr "=" Expr ","?

AssumeDecl      ::= "assume" Ident Because "{" Expr "}"
InvariantDecl   ::= "invariant" Ident ("[" "inductive" "]")? Because "{" Expr "}"
```

## Checks and queries

```ebnf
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
```

## Actions and effects

```ebnf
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
CreateEachExpr  ::= "create_each" Ident "in" Expr "=>" Ident "{" FieldInitList? "}"
ChooseExpr      ::= "choose" Ident (":" TypeExpr | "in" Expr) ("where" Expr)?
CheckCallStmt   ::= "check" QualifiedName "(" ArgList? ")"
RefuseClause    ::= "refuse" "when" Expr "=>" Expr

EffectStmt      ::= LValue ":=" Expr
                  | "destroy" Ident
                  | "effect" QualifiedName "(" ArgList? ")"      (* single-frame inline effect *)
                  | "if" HeaderExpr "{" EffectStmt* "}" ("else" "{" EffectStmt* "}")?
                  | "for" "each" Ident ":" TypeRef ("where" HeaderExpr)? "{" EffectStmt* "}"

LValue          ::= (Ident | "state") "." FieldName
ReturnStmt      ::= "return" Expr
```

See [state and law semantics](./state-and-laws.md).
