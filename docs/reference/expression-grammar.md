# Expression Grammar

Look up expression forms, operator precedence, and literals.

## Precedence and postfix forms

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

## Block headers

A block header is an `ImpliesExpr` with postfix record updates and named record literals disabled at the outer level. Wrap a record literal, update, or expression-level `if`, `let`, or `match` in parentheses to use it before a block.

## Arguments and primary expressions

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
                  | ("closure" | "closure_inclusive") "(" Ident "in" Expr ":" Expr ")"
                  | "map_of" "(" "[" (MapEntry ("," MapEntry)* ","?)? "]" ")"

Literal         ::= IntLit | StringLit | BoolLit
```
