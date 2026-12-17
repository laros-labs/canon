import type { Position, Span } from './diagnostics.ts';
import type {
  ActionLetStmt,
  EffectStmt,
  Expr,
  FieldInit,
  IdentNode,
  Param,
  QualifiedName,
  RefuseClause,
  StringNode,
  TypeExpr,
  TypeRef,
} from './ast-expr.ts';

export interface CreateEachExpr {
  readonly kind: 'CreateEachExpr';
  readonly item: IdentNode;
  readonly iter: Expr;
  readonly entityRef: TypeRef;
  readonly fields: readonly FieldInit[];
  readonly span: Span;
}

export interface ChooseExpr {
  readonly kind: 'ChooseExpr';
  readonly item: IdentNode;
  readonly domain:
    | { readonly kind: 'type'; readonly type: TypeExpr }
    | { readonly kind: 'in'; readonly expr: Expr };
  readonly where?: Expr;
  readonly span: Span;
}

export interface CheckCallStmt {
  readonly kind: 'check_call';
  readonly target: QualifiedName;
  readonly args: readonly Expr[];
  readonly span: Span;
}

export type PreEffectStmt =
  | { readonly kind: 'let'; readonly stmt: ActionLetStmt; readonly span: Span }
  | { readonly kind: 'refuse'; readonly clause: RefuseClause; readonly span: Span }
  | CheckCallStmt;

export interface InvalidPhaseStmt {
  readonly kind: 'requires' | 'alloc_let' | 'pre_effect' | 'effect' | 'return' | 'env_query';
  readonly message: string;
  readonly span: Span;
}

export interface CheckDecl {
  readonly kind: 'CheckDecl';
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly errorType: TypeExpr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly preEffects: readonly PreEffectStmt[];
  readonly invalidPhaseStmts?: readonly InvalidPhaseStmt[];
  readonly span: Span;
}

export interface EffectDecl {
  readonly kind: 'EffectDecl';
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly effects: readonly EffectStmt[];
  readonly invalidPhaseStmts?: readonly InvalidPhaseStmt[];
  readonly span: Span;
}

export interface QueryDecl {
  readonly kind: 'QueryDecl';
  readonly isPub?: boolean;
  readonly tags: readonly IdentNode[];
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType?: TypeExpr;
  readonly errorType?: TypeExpr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly requires: readonly Expr[];
  readonly preEffects: readonly PreEffectStmt[];
  readonly returnExpr?: Expr;
  readonly invalidPhaseStmts?: readonly InvalidPhaseStmt[];
  readonly span: Span;
}

export type LawTarget =
  | { readonly kind: 'adapter'; readonly name: IdentNode; readonly span: Span }
  | { readonly kind: 'tag'; readonly name: IdentNode; readonly span: Span };

export interface StepParam {
  readonly name: IdentNode;
  readonly type?: TypeExpr;
  readonly span: Span;
}
