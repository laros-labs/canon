import type { Span } from './diagnostics.ts';
import type { ChooseExpr, CreateEachExpr, StepParam } from './ast-v06.ts';

export * from './ast-v06.ts';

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
      readonly decimalParams?: readonly Expr[];
      readonly optional: boolean;
      readonly span: Span;
    }
  | { readonly kind: 'inline_record'; readonly fields: readonly FieldDecl[]; readonly optional: boolean; readonly span: Span }
  | {
      readonly kind: 'inline_subset';
      readonly enumRef: TypeRef;
      readonly members: readonly IdentNode[];
      readonly optional: false;
      readonly span: Span;
    }
  | { readonly kind: 'tuple'; readonly elems: readonly TypeExpr[]; readonly optional: boolean; readonly span: Span };

export interface Param {
  readonly name: IdentNode;
  readonly type: TypeExpr;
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

export interface GridRow {
  readonly patterns: readonly Pattern[];
  readonly outcome: Outcome;
  readonly span: Span;
}

export type Pattern = SinglePattern | { readonly kind: 'any_of'; readonly items: readonly SinglePattern[]; readonly span: Span };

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
  | { readonly kind: 'tuple'; readonly elements: readonly Pattern[]; readonly span: Span }
  | { readonly kind: 'record'; readonly typeRef: TypeRef; readonly fields: readonly FieldPat[]; readonly span: Span }
  | {
      readonly kind: 'variant';
      readonly name: QualifiedName;
      readonly args: readonly SinglePattern[];
      readonly namedFields?: readonly FieldPat[];
      readonly hasRest?: boolean;
      readonly span: Span;
    };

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

export interface ActionLetStmt {
  readonly name: IdentNode;
  readonly type?: TypeExpr;
  readonly value: CreateExpr | CreateEachExpr | ChooseExpr | Expr;
  readonly span: Span;
}

export interface CreateExpr {
  readonly kind: 'CreateExpr';
  readonly entityRef: TypeRef;
  readonly fields: readonly FieldInit[];
  readonly when?: Expr;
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
      readonly target: { readonly area?: IdentNode; readonly root: IdentNode | 'state'; readonly field: IdentNode; readonly span: Span };
      readonly value: Expr;
      readonly span: Span;
    }
  | { readonly kind: 'destroy'; readonly target: IdentNode; readonly span: Span }
  | { readonly kind: 'effect_call'; readonly target: QualifiedName; readonly args: readonly Expr[]; readonly span: Span }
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
    }
  | {
      readonly kind: 'for_each_in';
      readonly item: IdentNode;
      readonly iter: Expr;
      readonly effects: readonly EffectStmt[];
      readonly span: Span;
    }
  | { readonly kind: 'ghost_block'; readonly effects: readonly EffectStmt[]; readonly span: Span }
  | { readonly kind: 'hole'; readonly question?: StringNode; readonly span: Span };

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
      readonly stepParams?: readonly StepParam[];
      readonly resultVar?: IdentNode;
      readonly span: Span;
    };

export interface SweepSkip {
  readonly axes: readonly QualifiedName[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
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
  | { readonly kind: 'assigned'; readonly name: IdentNode; readonly value: CreateExpr | Expr; readonly span: Span }
  | { readonly kind: 'state'; readonly area?: IdentNode; readonly field: IdentNode; readonly value: Expr; readonly span: Span }
  | {
      readonly kind: 'given_fn';
      readonly target: QualifiedName;
      readonly typeArgs?: readonly TypeExpr[];
      readonly args: readonly Expr[];
      readonly value: Expr;
      readonly span: Span;
    };

export type ExampleRunStmt =
  | {
      readonly kind: 'let';
      readonly name: IdentNode;
      readonly bind?: StepBind;
      readonly type?: TypeExpr;
      readonly value: Expr;
      readonly span: Span;
    }
  | { readonly kind: 'step'; readonly bind?: StepBind; readonly action: IdentNode; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'expect'; readonly expr: Expr; readonly span: Span };

export type StepBind =
  | { readonly kind: 'plain'; readonly name: IdentNode; readonly span?: Span }
  | { readonly kind: 'none'; readonly span: Span }
  | { readonly kind: 'ok'; readonly inner: StepBind; readonly span: Span }
  | { readonly kind: 'err'; readonly inner: StepBind; readonly span: Span }
  | { readonly kind: 'some'; readonly inner: StepBind; readonly span: Span };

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

export interface MapCompClause {
  readonly key: Expr;
  readonly value: Expr;
  readonly item: IdentNode;
  readonly iter: Expr;
  readonly where?: Expr;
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

export interface LambdaParam {
  readonly name: IdentNode;
  readonly type?: TypeExpr;
  readonly span: Span;
}

export type Expr =
  | { readonly kind: 'int'; readonly raw: string; readonly value: string; readonly span: Span }
  | { readonly kind: 'decimal'; readonly raw: string; readonly unscaled: string; readonly scale: number; readonly span: Span }
  | { readonly kind: 'string'; readonly value: string; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly span: Span }
  | { readonly kind: 'unit'; readonly span: Span }
  | { readonly kind: 'none'; readonly span: Span }
  | { readonly kind: 'self'; readonly span: Span }
  | { readonly kind: 'unchanged_all'; readonly span: Span }
  | { readonly kind: 'state_field'; readonly area?: IdentNode; readonly field: IdentNode; readonly span: Span }
  | { readonly kind: 'ref'; readonly name: QualifiedName; readonly span: Span }
  | { readonly kind: 'builtin'; readonly name: string; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'map_of'; readonly entries: readonly MapEntry[]; readonly comp?: MapCompClause; readonly span: Span }
  | {
      readonly kind: 'record_lit';
      readonly typeRef?: TypeRef;
      readonly typeArgs?: readonly TypeExpr[];
      readonly fields: readonly FieldInit[];
      readonly span: Span;
    }
  | { readonly kind: 'named_variant_lit'; readonly name: QualifiedName; readonly fields: readonly FieldInit[]; readonly span: Span }
  | { readonly kind: 'set_lit'; readonly elements: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'list_lit'; readonly elements: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'tuple_lit'; readonly elements: readonly Expr[]; readonly span: Span }
  | {
      readonly kind: 'set_comp';
      readonly expr: Expr;
      readonly item: IdentNode;
      readonly iter: Expr;
      readonly where?: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: 'list_comp';
      readonly expr: Expr;
      readonly item: IdentNode;
      readonly iter: Expr;
      readonly where?: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: 'closure';
      readonly inclusive: boolean;
      readonly item: IdentNode;
      readonly roots: Expr;
      readonly step: Expr;
      readonly span: Span;
    }
  | { readonly kind: 'terminal'; readonly item: IdentNode; readonly start: Expr; readonly step: Expr; readonly span: Span }
  | { readonly kind: 'join_over'; readonly item: IdentNode; readonly iter: Expr; readonly body: Expr; readonly span: Span }
  | { readonly kind: 'paren'; readonly inner: Expr; readonly span: Span }
  | { readonly kind: 'field'; readonly target: Expr; readonly field: IdentNode; readonly span: Span }
  | {
      readonly kind: 'tuple_proj';
      readonly target: Expr;
      readonly index: number;
      readonly rawIndex: string;
      readonly indexSpan: Span;
      readonly span: Span;
    }
  | { readonly kind: 'call'; readonly callee: Expr; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'with'; readonly target: Expr; readonly fields: readonly FieldInit[]; readonly span: Span }
  | { readonly kind: 'unary'; readonly op: 'not' | '-'; readonly operand: Expr; readonly span: Span }
  | { readonly kind: 'labeled'; readonly label: IdentNode; readonly expr: Expr; readonly span: Span }
  | { readonly kind: 'binary'; readonly op: BinaryOp; readonly left: Expr; readonly right: Expr; readonly span: Span }
  | {
      readonly kind: 'quantified';
      readonly quantifier: 'all' | 'exists';
      readonly item: IdentNode;
      readonly iter: Expr;
      readonly body: Expr;
      readonly span: Span;
    }
  | { readonly kind: 'if'; readonly cond: Expr; readonly thenExpr: Expr; readonly elseExpr: Expr; readonly span: Span }
  | {
      readonly kind: 'let';
      readonly name: IdentNode;
      readonly type?: TypeExpr;
      readonly value: Expr;
      readonly body: Expr;
      readonly span: Span;
    }
  | {
      readonly kind: 'match';
      readonly byPriority: boolean;
      readonly scrutinee: Expr;
      readonly arms: readonly MatchArm[];
      readonly span: Span;
    }
  | { readonly kind: 'lambda'; readonly params: readonly LambdaParam[]; readonly body: Expr; readonly span: Span }
  | { readonly kind: 'hole'; readonly question?: StringNode; readonly span: Span };

export interface MatchArm {
  readonly pattern: Pattern;
  readonly expr: Expr;
  readonly span: Span;
}
