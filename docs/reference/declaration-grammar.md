# Declaration Grammar

Read the syntax for spec headers, area clauses, imports, and type declarations.

The productions show syntax. See [Language and Types](./language-and-types.md) for naming and type rules.

## Files and areas

```ebnf
SpecFile        ::= VersionHeader AreaHeader UseDecl* Decl*
VersionHeader   ::= "canon" "0" "." ("5" | "6" | "7" | "8")

AreaHeader      ::= "area" Ident AreaClause*
AreaClause      ::= "owns" "code" StringLit ("," StringLit)*
                  | "owns" "enum" Ident ("," Ident)*
                  | "guarded" StringLit ("," StringLit)*
                  | "imports" "only" Ident ("," Ident)*
                  | "imports" "code" Ident ("," Ident)*
                  | "reads" Ident ("," Ident)*                     (* read-only entity/state access *)
                  | "codec" CodecOpts                              (* area default CodecOptions *)
                  | "binds" "schema" TypeRef "=" Endpoint CodecOpts?
                  | "binds" "fn" Ident FnSig? "=" Endpoint CodecOpts?
                  | "binds" "adapter" Ident "=" Endpoint

FnSig           ::= "(" ParamList? ")" "->" TypeExpr
Endpoint        ::= StringLit "::" Ident
CodecOpts       ::= "with" "{" FieldInitList "}"

UseDecl         ::= "use" Ident "::" (Ident | "{" Ident ("," Ident)* ","? "}")
```

## Declarations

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
```

## Types and parameters

```ebnf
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

See [decision syntax](./decision-grids.md#grammar), [state syntax](./state-grammar.md), and [expression syntax](./expression-grammar.md).
