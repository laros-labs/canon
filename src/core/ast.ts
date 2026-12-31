import type { Position, Span } from './diagnostics.ts';
import type { Comment } from './lexer.ts';
import type {
  CheckDecl,
  EffectDecl,
  EffectStmt,
  Expr,
  FieldDecl,
  FieldInit,
  GivenStmt,
  GridRow,
  IdentNode,
  IntNode,
  LawTarget,
  Outcome,
  Param,
  Pattern,
  PreEffectStmt,
  QualifiedName,
  QuantItem,
  QueryDecl,
  SkipClause,
  StringNode,
  SweepSkip,
  TypeExpr,
  TypeRef,
  WhenClause,
  ExampleRunStmt,
} from './ast-expr.ts';

export * from './ast-expr.ts';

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
  readonly isFragment?: boolean;
  readonly clauses: readonly AreaClause[];
  readonly span: Span;
}

export type GlueRoleAstKind = 'store' | 'externs' | 'ffi' | 'surface' | 'port' | 'component';

export interface GlueRoleAst {
  readonly kind: GlueRoleAstKind;
  readonly target?: string;
  readonly span: Span;
}

export type AreaClause =
  | { readonly kind: 'owns_code'; readonly paths: readonly StringNode[]; readonly span: Span }
  | { readonly kind: 'owns_glue'; readonly paths: readonly StringNode[]; readonly roles: readonly GlueRoleAst[]; readonly span: Span }
  | { readonly kind: 'owns_enum'; readonly enums: readonly IdentNode[]; readonly span: Span }
  | { readonly kind: 'guarded'; readonly paths: readonly StringNode[]; readonly span: Span }
  | { readonly kind: 'imports_only'; readonly areas: readonly IdentNode[]; readonly span: Span }
  | { readonly kind: 'imports_code'; readonly areas: readonly IdentNode[]; readonly span: Span }
  | { readonly kind: 'reads'; readonly areas: readonly IdentNode[]; readonly span: Span }
  | {
      readonly kind: 'binds_schema';
      readonly target: TypeRef;
      readonly forTarget?: IdentNode;
      readonly endpoint: Endpoint;
      readonly codecOpts?: CodecOpts;
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_fn';
      readonly name: IdentNode;
      readonly sig?: FnSig;
      readonly forTarget?: IdentNode;
      readonly endpoint: Endpoint;
      readonly codecOpts?: CodecOpts;
      readonly span: Span;
    }
  | {
      readonly kind: 'binds_adapter';
      readonly name: IdentNode;
      readonly forTarget?: IdentNode;
      readonly endpoint: Endpoint;
      readonly codecOpts?: CodecOpts;
      readonly span: Span;
    }
  | { readonly kind: 'codec'; readonly codecOpts: CodecOpts; readonly span: Span };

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
  | MixinDecl
  | ViewDecl
  | ConstDecl
  | ExternFnDecl
  | PortDecl
  | WorkflowDecl
  | TypeDecl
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
  | SectionDecl
  | ProseDecl;

export interface ContractClause {
  readonly kind: 'requires' | 'ensures';
  readonly binder?: IdentNode;
  readonly expr: Expr;
  readonly span: Span;
}

export interface ExternFnDecl {
  readonly kind: 'ExternFnDecl';
  readonly isPub?: boolean;
  readonly isAsync?: boolean;
  readonly name: IdentNode;
  readonly typeParams?: readonly IdentNode[];
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly contracts: readonly ContractClause[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly span: Span;
}

export interface ConstDecl {
  readonly kind: 'ConstDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly because?: StringNode;
  readonly value: Expr;
  readonly span: Span;
}

export interface MixinDecl {
  readonly kind: 'MixinDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly fields: readonly EntityField[];
  readonly mixins?: readonly { readonly target: TypeExpr; readonly span: Span }[];
  readonly span: Span;
}

export type ViewFieldClause =
  | { readonly kind: 'keep'; readonly field: IdentNode; readonly wireAlias?: IdentNode; readonly span: Span }
  | { readonly kind: 'drop'; readonly field: IdentNode; readonly span: Span }
  | {
      readonly kind: 'redact';
      readonly field: IdentNode;
      readonly outType?: TypeExpr;
      readonly whenExpr: Expr;
      readonly thenExpr?: Expr;
      readonly elseExpr?: Expr;
      readonly shorthand: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'compute';
      readonly name: IdentNode;
      readonly type: TypeExpr;
      readonly because?: StringNode;
      readonly expr: Expr;
      readonly span: Span;
    };

export interface ViewDecl {
  readonly kind: 'ViewDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly source: TypeRef;
  readonly params: readonly Param[];
  readonly codecOpts?: CodecOpts;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly clauses: readonly ViewFieldClause[];
  readonly span: Span;
}

export interface LatticeDecl {
  readonly kind: 'LatticeDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly rungs: readonly IdentNode[];
  readonly chains?: readonly (readonly IdentNode[])[];
  readonly span: Span;
}

export interface EnumDecl {
  readonly kind: 'EnumDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly backingType?: 'Int';
  readonly variants: readonly IdentNode[];
  readonly variantValues?: readonly (number | undefined)[];
  readonly subDecls: readonly EnumSubDecl[];
  readonly codecOpts?: CodecOpts;
  readonly span: Span;
}

export type EnumSubDecl =
  | { readonly kind: 'subset'; readonly name: IdentNode; readonly members: readonly IdentNode[]; readonly span: Span }
  | { readonly kind: 'partition'; readonly name: IdentNode; readonly arms: readonly SubsetBind[]; readonly span: Span };

export interface SubsetBind {
  readonly name: IdentNode;
  readonly members: readonly IdentNode[];
  readonly span: Span;
}

export interface PortOpDecl {
  readonly name: IdentNode;
  readonly tags: readonly ('read_only' | 'idempotent')[];
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly contracts: readonly ContractClause[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly span: Span;
}

export interface PortDecl {
  readonly kind: 'PortDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly ops: readonly PortOpDecl[];
  readonly span: Span;
}

export interface RecordDecl {
  readonly kind: 'RecordDecl';
  readonly isPub?: boolean;
  readonly isRec?: boolean;
  readonly name: IdentNode;
  readonly typeParams?: readonly IdentNode[];
  readonly maxDepth?: IntNode;
  readonly maxDepthRef?: IdentNode;
  readonly fields: readonly FieldDecl[];
  readonly mixins?: readonly { readonly target: TypeExpr; readonly span: Span }[];
  readonly restField?: FieldDecl;
  readonly where?: Expr;
  readonly codecOpts?: CodecOpts;
  readonly span: Span;
}

export interface TypeDecl {
  readonly kind: 'TypeDecl';
  readonly isPub?: boolean;
  readonly isRec?: boolean;
  readonly name: IdentNode;
  readonly typeParams?: readonly IdentNode[];
  readonly maxDepth?: IntNode;
  readonly maxDepthRef?: IdentNode;
  readonly def:
    | { readonly kind: 'union'; readonly variants: readonly VariantDecl[] }
    | { readonly kind: 'alias'; readonly base: TypeExpr; readonly where?: Expr }
    | { readonly kind: 'opaque' };
  readonly codecOpts?: CodecOpts;
  readonly span: Span;
}

export interface NamedVariantFieldDecl {
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly defaultValue?: Expr;
  readonly span: Span;
}

export interface VariantDecl {
  readonly name: IdentNode;
  readonly payload: readonly TypeExpr[];
  readonly namedFields?: readonly NamedVariantFieldDecl[];
  readonly mixins?: readonly { readonly target: TypeExpr; readonly span: Span }[];
  readonly span: Span;
}

export interface RuleDecl {
  readonly kind: 'RuleDecl';
  readonly isPub?: boolean;
  readonly isGhost?: boolean;
  readonly isRec?: boolean;
  readonly maxDepth?: IntNode;
  readonly maxDepthRef?: IdentNode;
  readonly name: IdentNode;
  readonly typeParams?: readonly IdentNode[];
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly byPriority: boolean;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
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

export interface GridDecl {
  readonly kind: 'GridDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly skips: readonly SkipClause[];
  readonly headerParams: readonly IdentNode[];
  readonly outcomeLabel: IdentNode;
  readonly rows: readonly GridRow[];
  readonly span: Span;
}

export interface AtomDecl {
  readonly kind: 'AtomDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly bound?: IntNode;
  readonly boundRef?: IdentNode;
  readonly fields: readonly FieldDecl[];
  readonly hasBraces: boolean;
  readonly span: Span;
}

export interface EntityIndexDecl {
  readonly kind: 'index' | 'unique';
  readonly name: IdentNode;
  readonly fields: readonly IdentNode[];
  readonly span: Span;
}

export interface EntityAcyclicDecl {
  readonly field: IdentNode;
  readonly maxHops?: IntNode;
  readonly maxHopsRef?: IdentNode;
  readonly isNegative?: boolean;
  readonly span: Span;
}

export interface EntityDecl {
  readonly kind: 'EntityDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly bound?: IntNode;
  readonly boundRef?: IdentNode;
  readonly fields: readonly EntityField[];
  readonly mixins?: readonly { readonly target: TypeExpr; readonly span: Span }[];
  readonly keys?: readonly EntityField[];
  readonly indexes?: readonly EntityIndexDecl[];
  readonly acyclics?: readonly EntityAcyclicDecl[];
  readonly span: Span;
}

export interface EntityField {
  readonly isGhost?: boolean;
  readonly isKey?: boolean;
  readonly mutability: 'static' | 'var';
  readonly explicitMutability: boolean;
  readonly name: IdentNode;
  readonly type: TypeExpr;
  readonly defaultValue?: Expr;
  readonly span: Span;
}

export interface StateDecl {
  readonly kind: 'StateDecl';
  readonly fields: readonly StateField[];
  readonly span: Span;
}

export interface StateField {
  readonly isGhost?: boolean;
  readonly mutability?: 'static' | 'var';
  readonly explicitMutability?: boolean;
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
  readonly decisionsEnd?: Position;
  readonly expr: Expr;
  readonly span: Span;
}

export interface InvariantDecl {
  readonly kind: 'InvariantDecl';
  readonly name: IdentNode;
  readonly inductive: boolean;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly expr: Expr;
  readonly span: Span;
}

export interface ActionDecl {
  readonly kind: 'ActionDecl';
  readonly isPub?: boolean;
  readonly isEnv: boolean;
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
  readonly effects: readonly EffectStmt[];
  readonly returnExpr?: Expr;
  readonly span: Span;
}

export interface LawDecl {
  readonly kind: 'LawDecl';
  readonly name: IdentNode;
  readonly mode: 'pure' | 'any' | 'reachable';
  readonly inductive: boolean;
  readonly steps?: { readonly min: IntNode; readonly max?: IntNode };
  readonly targets: readonly LawTarget[];
  readonly adapters: readonly IdentNode[];
  readonly tagTargets: readonly IdentNode[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly quantifiers: readonly QuantItem[];
  readonly where?: Expr;
  readonly body: Expr;
  readonly span: Span;
}

export interface SweepDecl {
  readonly kind: 'SweepDecl';
  readonly name: IdentNode;
  readonly target: QualifiedName;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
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
  readonly decisionsEnd?: Position;
  readonly givens: readonly GivenStmt[];
  readonly stmts: readonly ExampleRunStmt[];
  readonly span: Span;
}

export interface SectionDecl {
  readonly kind: 'SectionDecl';
  readonly depth: 1 | 2 | 3;
  readonly title: string;
  readonly span: Span;
}

export interface ProseDecl {
  readonly kind: 'ProseDecl';
  readonly isPub?: boolean;
  readonly markdown: string;
  readonly span: Span;
}

export interface WorkflowRefuseClause {
  readonly condition: Expr;
  readonly errorExpr: Expr;
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly span: Span;
}

export type WorkflowStmt =
  | { readonly kind: 'wf_let'; readonly name: IdentNode; readonly type?: TypeExpr; readonly value: Expr; readonly span: Span }
  | { readonly kind: 'wf_step'; readonly bind?: IdentNode; readonly target: QualifiedName; readonly portOpDot?: boolean; readonly args: readonly Expr[]; readonly span: Span }
  | { readonly kind: 'wf_if'; readonly cond: Expr; readonly thenStmts: readonly WorkflowStmt[]; readonly elseStmts: readonly WorkflowStmt[]; readonly span: Span }
  | {
      readonly kind: 'wf_match';
      readonly byPriority?: boolean;
      readonly scrutinee: Expr;
      readonly arms: readonly { readonly pattern: Pattern; readonly stmts: readonly WorkflowStmt[]; readonly span: Span }[];
      readonly span: Span;
    }
  | { readonly kind: 'wf_step_sleep'; readonly duration: Expr; readonly span: Span }
  | {
      readonly kind: 'wf_for';
      readonly binder: IdentNode;
      readonly iter: Expr;
      readonly limit: Expr;
      readonly body: readonly WorkflowStmt[];
      readonly span: Span;
    }
  | { readonly kind: 'wf_return'; readonly value: Expr; readonly span: Span }
  | { readonly kind: 'wf_invalid_mutation'; readonly detail: string; readonly span: Span };

export interface WorkflowDecl {
  readonly kind: 'WorkflowDecl';
  readonly isPub?: boolean;
  readonly name: IdentNode;
  readonly params: readonly Param[];
  readonly returnType: TypeExpr;
  readonly requires: readonly Expr[];
  readonly refuses: readonly WorkflowRefuseClause[];
  readonly ensures: readonly ContractClause[];
  readonly because: StringNode;
  readonly decisions?: readonly StringNode[];
  readonly decisionsEnd?: Position;
  readonly body: readonly WorkflowStmt[];
  readonly span: Span;
}

/** Returns the identifier or string name declared by a top-level `Decl`, when present. */
export function getDeclName(decl: Decl): string | undefined {
  if (decl.kind === 'SectionDecl') return decl.title;
  if (decl.kind === 'ProseDecl') return undefined;
  if ('name' in decl && decl.name !== undefined) {
    return 'name' in decl.name ? decl.name.name : decl.name.value;
  }
  return undefined;
}
