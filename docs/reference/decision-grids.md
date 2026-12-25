# Decision Grids and Rules

Canon checks that finite decision tables cover every valid input and reports concrete witnesses for gaps and overlaps.

## Grid coverage

Each column in the grid header names a parameter. Each row matches the column patterns together and returns the expression after `=>`.

```canon
canon 0.9

area parcel_route

enum Size = small | medium | large

enum Route = locker | counter

grid route_parcel(parcel_size: Size, staffed: Bool) -> Route
  because "Small and medium parcels can use a locker when the counter is closed."
{
  | parcel_size   | staffed | => route   |
  | small, medium | false   | => locker  |
  | small, medium | true    | => counter |
  | large         | _       | => counter |
}
```

- A missing combination reports `E302`. An overlapping pair of rows reports `E303`.
- `_` matches any value in a column. Comma-separated patterns (`small, medium`) match any listed alternative in a single row. `in SubsetName` matches members of an enum subset. Set patterns match the exact set.
- Grid rows cannot bind variables with `let` (`E107`). Use binders in `match` arms to extract payloads.
- An outcome of `?` or `?("reason")` is an unresolved hole (`E305`). Use `--draft` during authoring.

## Finite input types

Finite inputs include `Unit`, `Bool`, enums, subsets, lattices, and combinations built with finite records, tuples, optionals, results, tagged unions, and sets. A set's element domain may contain at most 12 values. Composite cardinality is capped at 16,384. Unbounded types such as `Int` and `String`, and recursive value types, cannot be grid parameters.

Ordinary grids use symbolic pattern analysis. A finite set column becomes Boolean membership columns, so the checker can find missing and overlapping rows without enumerating the full product. A grid with `skip when` uses bounded product enumeration to evaluate the guards. The product limit is 65,536.

## Rules and matches

A `rule` can return a single expression or use `when` clauses. Canon checks guarded rules over finite inputs. If coverage cannot be decided, use an explicit `by priority` rule with an `otherwise` branch to define first-match behavior. `match by priority` also chooses the first matching arm.

`canon diff` reports changed decision outcomes as `grid_flips` and warns when an existing wildcard absorbs a newly introduced variant (`W307`).

## Grammar

```ebnf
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
                  | "tuple" "(" Pattern ("," Pattern)+ ")"       (* tuple pattern *)
                  | "{" (Ident ("," Ident)*)? "}"
                  | TypeRef "{" (FieldPat ("," FieldPat)* ","?)? "}"
                  | QualifiedName ("(" SinglePattern ("," SinglePattern)* ")")?

FieldPat        ::= FieldName ":" SinglePattern
Outcome         ::= Expr
                  | "?" ("(" StringLit ")")?
```
