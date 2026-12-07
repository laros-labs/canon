import type { Span } from './diagnostics.ts';
import type { Comment } from './lexer.ts';

export interface IdentNode {
  readonly name: string;
  readonly span: Span;
}

export interface StringNode {
  readonly value: string;
  readonly span: Span;
}

export interface IntNode {
  readonly value: number;
  readonly raw: string;
  readonly span: Span;
}

export interface QualifiedName {
  readonly segments: readonly IdentNode[];
  readonly span: Span;
}

export interface SpecFile {
  readonly kind: 'SpecFile';
  readonly version: { readonly major: number; readonly minor: number; readonly span: Span };
  readonly area: AreaHeader;
  readonly uses: readonly UseDecl[];
  readonly decls: readonly Decl[];
  readonly comments: readonly Comment[];
  readonly span: Span;
}

export interface AreaHeader {
  readonly kind: 'AreaHeader';
  readonly name: IdentNode;
  readonly clauses: readonly AreaClause[];
  readonly span: Span;
}

export type AreaClause =
  | {
      readonly kind: 'owns_code';
      readonly paths: readonly StringNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'owns_enum';
      readonly enums: readonly IdentNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'guarded';
      readonly paths: readonly StringNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'imports_only';
      readonly areas: readonly IdentNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'imports_code';
      readonly areas: readonly IdentNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_schema';
      readonly target: TypeRef;
      readonly endpoint: Endpoint;
      readonly codecOpts?: CodecOpts;
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_fn';
      readonly name: IdentNode;
      readonly sig?: FnSig;
      readonly endpoint: Endpoint;
      readonly codecOpts?: CodecOpts;
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_adapter';
      readonly name: IdentNode;
      readonly endpoint: Endpoint;
      readonly span: Span;
    };

export interface FnSig {
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly span: Span;
}

export interface Endpoint {
  readonly module: StringNode;
  readonly exportName: IdentNode;
  readonly span: Span;
}

export interface CodecOpts {
  readonly fields: readonly FieldInit[];
  readonly span: Span;
}

export interface UseDecl {
  readonly kind: 'UseDecl';
  readonly area: IdentNode;
  readonly symbols: readonly IdentNode[];
  readonly braced: boolean;
  readonly span: Span;
}

export type Decl =
  | LatticeDecl
  | EnumDecl
  | RecordDecl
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
  | ExampleDecl;

export interface LatticeDecl {
  readonly kind: 'LatticeDecl';
  readonly name: IdentNode;
  readonly rungs: readonly IdentNode[];
  readonly span: Span;
}

export interface EnumDecl {
  readonly kind: 'EnumDecl';
  readonly name: IdentNode;
  readonly variants: readonly IdentNode[];
  readonly subDecls: readonly EnumSubDecl[];
  readonly span: Span;
}

export type EnumSubDecl =
  | {
      readonly kind: 'subset';
      readonly name: IdentNode;
      readonly members: readonly IdentNode[];
      readonly span: Span;
    }
  | {
      readonly kind: 'partition';
      readonly name: IdentNode;
      readonly arms: readonly SubsetBind[];
      readonly span: Span;
    };

export interface SubsetBind {
  readonly name: IdentNode;
  readonly members: readonly IdentNode[];
  readonly span: Span;
}

export interface RecordDecl {
  readonly kind: 'RecordDecl';
  readonly name: IdentNode;
  readonly fields: readonly FieldDecl[];
  readonly span: Span;
}

export interface TypeDecl {
  readonly kind: 'TypeDecl';
  readonly name: IdentNode;
  readonly def:
    | { readonly kind: 'union'; readonly variants: readonly VariantDecl[] }
    | { readonly kind: 'alias'; readonly base: TypeExpr; readonly where?: Expr };
  readonly span: Span;
}

export interface VariantDecl {
  readonly name: IdentNode;
  readonly payload: readonly TypeExpr[];
  readonly span: Span;
}

export interface FieldDecl {
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly span: Span;
}

export interface TypeRef {
  readonly area?: IdentNode;
  readonly name: IdentNode;
  readonly span: Span;
}

export type TypeExpr =
  | {
      readonly kind: 'named';
      readonly ref: TypeRef;
      readonly typeArgs: readonly TypeExpr[];
      readonly bounds?: readonly FieldInit[];
      readonly optional: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'inline_record';
      readonly fields: readonly FieldDecl[];
      readonly optional: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'inline_subset';
      readonly enumRef: TypeRef;
      readonly members: readonly IdentNode[];
      readonly optional: false;
      readonly span: Span;
    };

export interface Param {
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly span: Span;
}

export interface RuleDecl {
  readonly kind: 'RuleDecl';
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly byPriority: boolean;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly body:
    | { readonly kind: 'expr'; readonly expr: Expr }
    | {
        readonly kind: 'cases';
        readonly skips: readonly SkipClause[];
        readonly whens: readonly WhenClause[];
        readonly otherwise?: Outcome;
      };
  readonly span: Span;
}

export interface SkipClause {
  readonly condition: Expr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly span: Span;
}

export interface WhenClause {
  readonly condition: Expr;
  readonly outcome: Outcome;
  readonly span: Span;
}

export interface GridDecl {
  readonly kind: 'GridDecl';
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly skips: readonly SkipClause[];
  readonly headerParams: readonly IdentNode[];
  readonly outcomeLabel: IdentNode;
  readonly rows: readonly GridRow[];
  readonly span: Span;
}

export interface GridRow {
  readonly patterns: readonly Pattern[];
  readonly outcome: Outcome;
  readonly span: Span;
}

export type Pattern =
  | SinglePattern
  | { readonly kind: 'any_of'; readonly items: readonly SinglePattern[]; readonly span: Span };

export type SinglePattern =
  | { readonly kind: 'wildcard'; readonly span: Span }
  | { readonly kind: 'in_subset'; readonly subset: TypeRef; readonly span: Span }
  | { readonly kind: 'paren'; readonly inner: Pattern; readonly span: Span }
  | PatternAtom;

export type PatternAtom =
  | { readonly kind: 'bool'; readonly value: boolean; readonly span: Span }
  | { readonly kind: 'none'; readonly span: Span }
  | { readonly kind: 'binder'; readonly name: IdentNode; readonly subset?: TypeRef; readonly span: Span }
  | { readonly kind: 'some'; readonly inner: Pattern; readonly span: Span }
  | { readonly kind: 'ok'; readonly inner: Pattern; readonly span: Span }
  | { readonly kind: 'err'; readonly inner: Pattern; readonly span: Span }
  | { readonly kind: 'set'; readonly items: readonly IdentNode[]; readonly span: Span }
  | { readonly kind: 'record'; readonly typeRef: TypeRef; readonly fields: readonly FieldPat[]; readonly span: Span }
  | { readonly kind: 'variant'; readonly name: QualifiedName; readonly args: readonly SinglePattern[]; readonly span: Span };

export interface FieldPat {
  readonly name: IdentNode;
  readonly pattern: SinglePattern;
  readonly span: Span;
}

export interface OutcomeExpr {
  readonly kind: 'expr';
  readonly expr: Expr;
  readonly span: Span;
}

export interface OutcomeHole {
  readonly kind: 'hole';
  readonly question?: StringNode;
  readonly span: Span;
}

export type Outcome = OutcomeExpr | OutcomeHole;

export interface AtomDecl {
  readonly kind: 'AtomDecl';
  readonly name: IdentNode;
  readonly bound?: IntNode;
  readonly fields: readonly FieldDecl[];
  readonly hasBraces: boolean;
  readonly span: Span;
}

export interface EntityDecl {
  readonly kind: 'EntityDecl';
  readonly name: IdentNode;
  readonly bound?: IntNode;
  readonly fields: readonly EntityField[];
  readonly span: Span;
}

export interface EntityField {
  readonly mutability: 'static' | 'var';
  readonly explicitMutability: boolean;
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly span: Span;
}

export interface StateDecl {
  readonly kind: 'StateDecl';
  readonly fields: readonly StateField[];
  readonly span: Span;
}

export interface StateField {
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly init: Expr;
  readonly span: Span;
}

export interface AssumeDecl {
  readonly kind: 'AssumeDecl';
  readonly name: IdentNode;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly expr: Expr;
  readonly span: Span;
}

export interface InvariantDecl {
  readonly kind: 'InvariantDecl';
  readonly name: IdentNode;
  readonly inductive: boolean;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly expr: Expr;
  readonly span: Span;
}

export interface ActionDecl {
  readonly kind: 'ActionDecl';
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType?: TypeExpr;
  readonly errorType?: TypeExpr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly requires: readonly Expr[];
  readonly lets: readonly ActionLetStmt[];
  readonly refuses: readonly RefuseClause[];
  readonly effects: readonly EffectStmt[];
  readonly returnExpr?: Expr;
  readonly span: Span;
}

export interface ActionLetStmt {
  readonly name: IdentNode;
  readonly type?: TypeExpr;
  readonly value: CreateExpr | Expr;
  readonly span: Span;
}

export interface CreateExpr {
  readonly kind: 'CreateExpr';
  readonly entityName: IdentNode;
  readonly fields: readonly FieldInit[];
  readonly span: Span;
}

export interface RefuseClause {
  readonly condition: Expr;
  readonly errorExpr: Expr;
  readonly span: Span;
}

export type EffectStmt =
  | {
      readonly kind: 'assign';
      readonly target: { readonly root: IdentNode | 'state'; readonly field: IdentNode; readonly span: Span };
      readonly value: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: 'destroy';
      readonly target: IdentNode;
      readonly span: Span;
    }
  | {
      readonly kind: 'if';
      readonly condition: Expr;
      readonly thenEffects: readonly EffectStmt[];
      readonly thenEndOffset?: number;
      readonly elseEffects?: readonly EffectStmt[];
      readonly span: Span;
    }
  | {
      readonly kind: 'for_each';
      readonly item: IdentNode;
      readonly entityRef: TypeRef;
      readonly where?: Expr;
      readonly effects: readonly EffectStmt[];
      readonly span: Span;
    };

export interface LawDecl {
  readonly kind: 'LawDecl';
  readonly name: IdentNode;
  readonly mode: 'pure' | 'any' | 'reachable';
  readonly inductive: boolean;
  readonly steps?: { readonly min: IntNode; readonly max?: IntNode };
  readonly adapters: readonly IdentNode[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly quantifiers: readonly QuantItem[];
  readonly where?: Expr;
  readonly body: Expr;
  readonly span: Span;
}

export type QuantItem =
  | {
      readonly kind: 'vars';
      readonly names: readonly IdentNode[];
      readonly domain:
        | { readonly kind: 'state' }
        | { readonly kind: 'permutation'; readonly expr: Expr }
        | { readonly kind: 'type'; readonly type: TypeExpr };
      readonly span: Span;
    }
  | {
      readonly kind: 'step';
      readonly action?: IdentNode;
      readonly args?: readonly IdentNode[];
      readonly resultVar?: IdentNode;
      readonly span: Span;
    };

export interface SweepSkip {
  readonly axes: readonly QualifiedName[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly span: Span;
}

export interface SweepDecl {
  readonly kind: 'SweepDecl';
  readonly name: IdentNode;
  readonly target: QualifiedName;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly seeds: readonly StringNode[];
  readonly axes: readonly QualifiedName[];
  readonly skips: readonly SweepSkip[];
  readonly mustStay: readonly StringNode[];
  readonly expectParams: readonly [IdentNode, IdentNode, IdentNode];
  readonly expectExpr: Expr;
  readonly span: Span;
}

export interface ExampleDecl {
  readonly kind: 'ExampleDecl';
  readonly name: StringNode;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly givens: readonly GivenStmt[];
  readonly stmts: readonly ExampleRunStmt[];
  readonly span: Span;
}

export type GivenStmt =
  | {
      readonly kind: 'typed';
      readonly name: IdentNode;
      readonly typeRef: TypeRef;
      readonly fields?: readonly FieldInit[];
      readonly span: Span;
    }
  | {
      readonly kind: 'assigned';
      readonly name: IdentNode;
      readonly value: CreateExpr | Expr;
      readonly span: Span;
    };

export type ExampleRunStmt =
  | {
      readonly kind: 'let';
      readonly name: IdentNode;
      readonly type?: TypeExpr;
      readonly value: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: 'step';
      readonly bind?: StepBind;
      readonly action: IdentNode;
      readonly args: readonly Expr[];
      readonly span: Span;
    }
  | {
      readonly kind: 'expect';
      readonly expr: Expr;
      readonly span: Span;
    };

export type StepBind =
  | { readonly kind: 'plain'; readonly name: IdentNode }
  | { readonly kind: 'ok'; readonly name: IdentNode }
  | { readonly kind: 'err'; readonly name: IdentNode };

export interface FieldInit {
  readonly name: IdentNode;
  readonly value: Expr;
  readonly span: Span;
}

export interface MapEntry {
  readonly key: Expr;
  readonly value: Expr;
  readonly span: Span;
}

export type BinaryOp =
  | 'implies'
  | 'or'
  | 'and'
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | 'not in'
  | 'union'
  | 'inter'
  | 'diff'
  | '..'
  | '+'
  | '-'
  | '*'
  | 'div'
  | 'mod';

export type Expr =
  | { readonly kind: 'int'; readonly raw: string; readonly value: string; readonly span: Span }
  | { readonly kind: 'string'; readonly value: string; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly span: Span }
  | { readonly kind: 'unit'; readonly span: Span }
  | { readonly kind: 'none'; readonly span: Span }
  | { readonly kind: 'self'; readonly span: Span }
  | { readonly kind: 'unchanged_all'; readonly span: Span }
  | { readonly kind: 'state_field'; readonly field: IdentNode; readonly span: Span }
  | { readonly kind: 'ref'; readonly name: QualifiedName; readonly span: Span }
  | { readonly kind: 'builtin'; readonly name: string; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'map_of'; readonly entries: readonly MapEntry[]; readonly span: Span }
  | { readonly kind: 'record_lit'; readonly typeRef?: TypeRef; readonly fields: readonly FieldInit[]; readonly span: Span }
  | { readonly kind: 'set_lit'; readonly elements: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'list_lit'; readonly elements: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'list_comp'; readonly expr: Expr; readonly item: IdentNode; readonly iter: Expr; readonly where?: Expr; readonly span: Span }
  | { readonly kind: 'paren'; readonly inner: Expr; readonly span: Span }
  | { readonly kind: 'field'; readonly target: Expr; readonly field: IdentNode; readonly span: Span }
  | { readonly kind: 'call'; readonly callee: Expr; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'with'; readonly target: Expr; readonly fields: readonly FieldInit[]; readonly span: Span }
  | { readonly kind: 'unary'; readonly op: 'not' | '-'; readonly operand: Expr; readonly span: Span }
  | { readonly kind: 'labeled'; readonly label: IdentNode; readonly expr: Expr; readonly span: Span }
  | { readonly kind: 'binary'; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr; readonly span: Span }
  | { readonly kind: 'quantified'; readonly quantifier: 'all' | 'exists'; readonly item: IdentNode; readonly iter: Expr; readonly body: Expr; readonly span: Span }
  | { readonly kind: 'if'; readonly cond: Expr; readonly thenExpr: Expr; readonly elseExpr: Expr; readonly span: Span }
  | { readonly kind: 'let'; readonly name: IdentNode; readonly type?: TypeExpr; readonly value: Expr; readonly body: Expr; readonly span: Span }
  | { readonly kind: 'match'; readonly byPriority: boolean; readonly scrutinee: Expr; readonly arms: readonly MatchArm[]; readonly span: Span };

export interface MatchArm {
  readonly pattern: Pattern;
  readonly expr: Expr;
  readonly span: Span;
}
