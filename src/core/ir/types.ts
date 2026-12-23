import type { BinaryOp } from '../ast.ts';
import type { Span } from '../diagnostics.ts';
import type { ParamInfo } from '../env.ts';
import type { SemType } from '../types.ts';
import type { IrForEachInEffect, ResolvedAccessPath } from './store-plan.ts';
import type { IrCombinatorExpr, IrDecimalExpr, IrGhostBlockEffect } from './types-v09.ts';
export * from './store-plan.ts';
export * from './types-v09.ts';

export interface IrFieldPat {
  readonly name: string;
  readonly pattern: IrPat;
  readonly fieldType: SemType;
  readonly span: Span;
}

export type IrPat =
  | { readonly kind: 'wildcard'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'none'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'in_subset'; readonly subset: SemType; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'binder'; readonly name: string; readonly subset?: SemType; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'some'; readonly inner: IrPat; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'ok'; readonly inner: IrPat; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'err'; readonly inner: IrPat; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'set'; readonly items: readonly string[]; readonly elemType: SemType; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'tuple';
      readonly elements: readonly IrPat[];
      readonly elemTypes: readonly SemType[];
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'record';
      readonly typeName?: string;
      readonly fields: ReadonlyMap<string, SemType>;
      readonly fieldPats: readonly IrFieldPat[];
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'variant';
      readonly targetKind: 'enum' | 'union' | 'unknown';
      readonly typeName?: string;
      readonly variantName: string;
      readonly args: readonly IrPat[];
      readonly argTypes: readonly SemType[];
      readonly ordinal?: number;
      readonly type: SemType;
      readonly span: Span;
    }
  | { readonly kind: 'any_of'; readonly items: readonly IrPat[]; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'paren'; readonly inner: IrPat; readonly type: SemType; readonly span: Span };

export interface IrFieldInit {
  readonly name: string;
  readonly value: IrExpr;
  readonly span: Span;
}

export interface IrMapEntry {
  readonly key: IrExpr;
  readonly value: IrExpr;
  readonly span: Span;
}

export interface IrMapCompClause {
  readonly key: IrExpr;
  readonly value: IrExpr;
  readonly item: string;
  readonly itemType: SemType;
  readonly iter: IrExpr;
  readonly where?: IrExpr;
  readonly resolvedAccessPath?: ResolvedAccessPath;
}

export interface IrMatchArm {
  readonly pattern: IrPat;
  readonly expr: IrExpr;
  readonly span: Span;
}

export type IrCallTarget = {
  readonly kind: 'rule' | 'grid' | 'binds_fn' | 'query' | 'union_variant' | 'builtin' | 'unresolved';
  readonly area?: string;
  readonly typeName?: string;
  readonly name: string;
  readonly isStateReader: boolean;
  readonly paramTypes: readonly SemType[];
  readonly errorType?: SemType;
  readonly ordinal?: number;
};

export type IrExpr =
  | { readonly kind: 'unit'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'bool'; readonly value: boolean; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'int'; readonly raw: string; readonly value: bigint; readonly type: SemType; readonly span: Span }
  | IrDecimalExpr
  | IrCombinatorExpr
  | { readonly kind: 'string'; readonly value: string; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'none'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'local'; readonly name: string; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'self'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'state_field'; readonly area: string; readonly field: string; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'unchanged_all'; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'labeled'; readonly label: string; readonly expr: IrExpr; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'paren'; readonly inner: IrExpr; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'field';
      readonly target: IrExpr;
      readonly field: string;
      readonly targetKind: 'record' | 'atom' | 'entity' | 'unknown';
      readonly targetArea?: string;
      readonly targetName?: string;
      readonly type: SemType;
      readonly span: Span;
    }
  | { readonly kind: 'tuple_proj'; readonly target: IrExpr; readonly index: number; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'record_lit';
      readonly typeName?: string;
      readonly fields: readonly IrFieldInit[];
      readonly schema?: ReadonlyMap<string, SemType>;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'record_update';
      readonly target: IrExpr;
      readonly fields: readonly IrFieldInit[];
      readonly schema?: ReadonlyMap<string, SemType>;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'set_lit';
      readonly elements: readonly IrExpr[];
      readonly elemType: SemType;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'list_lit';
      readonly elements: readonly IrExpr[];
      readonly elemType: SemType;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'tuple_lit';
      readonly elements: readonly IrExpr[];
      readonly elemTypes: readonly SemType[];
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'map_of';
      readonly entries: readonly IrMapEntry[];
      readonly comp?: IrMapCompClause;
      readonly keyType: SemType;
      readonly valType: SemType;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'set_comp';
      readonly expr: IrExpr;
      readonly item: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly where?: IrExpr;
      readonly resolvedAccessPath?: ResolvedAccessPath;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'list_comp';
      readonly expr: IrExpr;
      readonly item: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly where?: IrExpr;
      readonly resolvedAccessPath?: ResolvedAccessPath;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'closure';
      readonly inclusive: boolean;
      readonly item: string;
      readonly itemType: SemType;
      readonly roots: IrExpr;
      readonly rootsIsSet: boolean;
      readonly step: IrExpr;
      readonly stepIsSet: boolean;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'terminal';
      readonly item: string;
      readonly itemType: SemType;
      readonly start: IrExpr;
      readonly step: IrExpr;
      readonly maxHops?: number;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'join_over';
      readonly item: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly iterKind: 'set' | 'list';
      readonly body: IrExpr;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'quantified';
      readonly quantifier: 'all' | 'exists';
      readonly item: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly body: IrExpr;
      readonly resolvedAccessPath?: ResolvedAccessPath;
      readonly type: SemType;
      readonly span: Span;
    }
  | { readonly kind: 'unary'; readonly op: 'not' | '-'; readonly operand: IrExpr; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'binary';
      readonly op: BinaryOp;
      readonly left: IrExpr;
      readonly right: IrExpr;
      readonly leftType: SemType;
      readonly rightType: SemType;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'if';
      readonly cond: IrExpr;
      readonly thenExpr: IrExpr;
      readonly elseExpr: IrExpr;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'let';
      readonly name: string;
      readonly value: IrExpr;
      readonly body: IrExpr;
      readonly needsRefinement: boolean;
      readonly declaredType?: SemType;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'match';
      readonly byPriority: boolean;
      readonly scrutinee: IrExpr;
      readonly arms: readonly IrMatchArm[];
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'builtin';
      readonly name: string;
      readonly args: readonly IrExpr[];
      readonly resolvedAccessPath?: ResolvedAccessPath;
      readonly type: SemType;
      readonly span: Span;
    }
  | { readonly kind: 'call'; readonly target: IrCallTarget; readonly args: readonly IrExpr[]; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'ctor_ref';
      readonly ctorKind: 'enum' | 'lattice' | 'union_nullary';
      readonly typeName: string;
      readonly memberOrVariant: string;
      readonly ordinal: number;
      readonly type: SemType;
      readonly span: Span;
    }
  | { readonly kind: 'type_ref'; readonly area: string; readonly name: string; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'unresolved'; readonly segments: readonly string[]; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'hole'; readonly question?: string; readonly type: SemType; readonly span: Span };

export interface IrOutcomeExpr {
  readonly kind: 'expr';
  readonly expr: IrExpr;
  readonly span: Span;
}
export interface IrOutcomeHole {
  readonly kind: 'hole';
  readonly question?: string;
  readonly type: SemType;
  readonly span: Span;
}
export type IrOutcome = IrOutcomeExpr | IrOutcomeHole;
export interface IrSkip {
  readonly condition: IrExpr;
  readonly because: string;
  readonly span: Span;
}
export interface IrCaseBranch {
  readonly patterns?: readonly IrPat[];
  readonly condition?: IrExpr;
  readonly outcome: IrOutcome;
  readonly span: Span;
}
export type IrRuleBody =
  | { readonly kind: 'expr'; readonly expr: IrExpr }
  | {
      readonly kind: 'cases';
      readonly skips: readonly IrSkip[];
      readonly branches: readonly IrCaseBranch[];
      readonly otherwise?: IrOutcome;
    };

export interface IrRule {
  readonly sourceKind: 'rule' | 'grid';
  readonly name: string;
  readonly area: string;
  readonly isGhost?: boolean;
  readonly params: readonly ParamInfo[];
  readonly returnType: SemType;
  readonly purity: 'pure' | 'state_reader';
  readonly byPriority: boolean;
  readonly body: IrRuleBody;
  readonly span: Span;
}

export interface IrCreateField {
  readonly name: string;
  readonly value: IrExpr;
  readonly fieldType: SemType;
  readonly needsRefinement: boolean;
  readonly span: Span;
}

export type IrPreEffect =
  | {
      readonly kind: 'let_expr';
      readonly name: string;
      readonly value: IrExpr;
      readonly type: SemType;
      readonly declaredType?: SemType;
      readonly needsRefinement: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'create';
      readonly name: string;
      readonly entityArea: string;
      readonly entityName: string;
      readonly entityType: SemType;
      readonly fields: readonly IrCreateField[];
      readonly when?: IrExpr;
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'create_each';
      readonly name: string;
      readonly item: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly collectionKind: 'set' | 'list';
      readonly entityName: string;
      readonly entityType: SemType;
      readonly fields: readonly IrCreateField[];
      readonly type: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'choose';
      readonly name: string;
      readonly binderName: string;
      readonly itemType: SemType;
      readonly domain: { readonly kind: 'type'; readonly domainType: SemType } | { readonly kind: 'in'; readonly iter: IrExpr };
      readonly where?: IrExpr;
      readonly declaredType?: SemType;
      readonly needsRefinement: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'refuse';
      readonly condition: IrExpr;
      readonly errorExpr: IrExpr;
      readonly errorNeedsRefinement: boolean;
      readonly span: Span;
    };

export type IrEffect =
  | { readonly kind: 'assign_state'; readonly field: string; readonly fieldType: SemType; readonly value: IrExpr; readonly span: Span }
  | {
      readonly kind: 'assign_entity';
      readonly targetVar: string;
      readonly entityName: string;
      readonly field: string;
      readonly fieldType: SemType;
      readonly value: IrExpr;
      readonly span: Span;
    }
  | { readonly kind: 'destroy'; readonly targetVar: string; readonly entityName: string; readonly span: Span }
  | {
      readonly kind: 'block';
      readonly bindings: readonly {
        readonly name: string;
        readonly value: IrExpr;
        readonly type: SemType;
        readonly needsRefinement: boolean;
      }[];
      readonly effects: readonly IrEffect[];
      readonly span: Span;
    }
  | {
      readonly kind: 'if';
      readonly condition: IrExpr;
      readonly thenEffects: readonly IrEffect[];
      readonly elseEffects?: readonly IrEffect[];
      readonly span: Span;
    }
  | {
      readonly kind: 'for_each';
      readonly item: string;
      readonly entityArea: string;
      readonly entityName: string;
      readonly entityType: SemType;
      readonly where?: IrExpr;
      readonly resolvedAccessPath?: ResolvedAccessPath;
      readonly effects: readonly IrEffect[];
      readonly span: Span;
    }
  | IrForEachInEffect
  | IrGhostBlockEffect
  | { readonly kind: 'hole'; readonly question?: string; readonly span: Span };

export interface IrQuery {
  readonly name: string;
  readonly area: string;
  readonly tags: readonly string[];
  readonly params: readonly ParamInfo[];
  readonly returnType: SemType;
  readonly errorType: SemType;
  readonly requires: readonly IrExpr[];
  readonly preEffects: readonly IrPreEffect[];
  readonly returnExpr?: IrExpr;
  readonly span: Span;
}

export interface IrAction {
  readonly name: string;
  readonly area: string;
  readonly isEnv: boolean;
  readonly tags: readonly string[];
  readonly params: readonly ParamInfo[];
  readonly returnType: SemType;
  readonly errorType: SemType;
  readonly requires: readonly IrExpr[];
  readonly preEffects: readonly IrPreEffect[];
  readonly createdEntities: readonly string[];
  readonly hasChoose: boolean;
  readonly effects: readonly IrEffect[];
  readonly returnExpr?: IrExpr;
  readonly span: Span;
}

export interface IrStepTarget {
  readonly kind: 'action' | 'query';
  readonly area: string;
  readonly name: string;
  readonly params: readonly { readonly name: string; readonly paramName: string; readonly type: SemType }[];
  readonly resultType: SemType;
}

export type IrQuantItem =
  | {
      readonly kind: 'vars';
      readonly names: readonly string[];
      readonly domainKind: 'state' | 'permutation' | 'type';
      readonly varType: SemType;
      readonly permExpr?: IrExpr;
      readonly span: Span;
    }
  | {
      readonly kind: 'step';
      readonly actionName?: string;
      readonly actionArea?: string;
      readonly args?: readonly { readonly name: string; readonly paramName: string; readonly type: SemType }[];
      readonly targets?: readonly IrStepTarget[];
      readonly resultVar?: string;
      readonly resultType?: SemType;
      readonly span: Span;
    };

export interface IrLaw {
  readonly name: string;
  readonly area: string;
  readonly mode: 'pure' | 'any' | 'reachable';
  readonly inductive: boolean;
  readonly steps?: { readonly min: number; readonly max?: number };
  readonly adapters: readonly string[];
  readonly tagTargets: readonly string[];
  readonly quantifiers: readonly IrQuantItem[];
  readonly where?: IrExpr;
  readonly body: IrExpr;
  readonly hasStepQuantifier: boolean;
  readonly hasStateQuantifier: boolean;
  readonly span: Span;
}

export interface IrStateField {
  readonly name: string;
  readonly type: SemType;
  readonly init: IrExpr;
  readonly isGhost?: boolean;
  readonly needsRefinement: boolean;
  readonly span: Span;
}
export interface IrInvariant {
  readonly name: string;
  readonly area: string;
  readonly inductive: boolean;
  readonly expr: IrExpr;
  readonly span: Span;
}

export type IrGiven =
  | { readonly kind: 'typed'; readonly name: string; readonly type: SemType; readonly fields?: readonly IrFieldInit[]; readonly span: Span }
  | {
      readonly kind: 'create';
      readonly name: string;
      readonly entityArea: string;
      readonly entityName: string;
      readonly entityType: SemType;
      readonly fields: readonly IrCreateField[];
      readonly span: Span;
    }
  | { readonly kind: 'assigned'; readonly name: string; readonly value: IrExpr; readonly type: SemType; readonly span: Span };

export type IrExampleStmt =
  | {
      readonly kind: 'let';
      readonly name: string;
      readonly value: IrExpr;
      readonly type: SemType;
      readonly declaredType?: SemType;
      readonly needsRefinement: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'step';
      readonly callableKind: 'action' | 'query';
      readonly actionName: string;
      readonly actionArea?: string;
      readonly args: readonly IrExpr[];
      readonly bind?: { readonly kind: 'plain' | 'ok' | 'err'; readonly name: string; readonly type: SemType };
      readonly span: Span;
    }
  | { readonly kind: 'expect'; readonly expr: IrExpr; readonly span: Span };

export interface IrExample {
  readonly name: string;
  readonly area: string;
  readonly givens: readonly IrGiven[];
  readonly stmts: readonly IrExampleStmt[];
  readonly span: Span;
}

export interface IrArea {
  readonly areaName: string;
  readonly file: string;
  readonly localHandleKinds: readonly string[];
  readonly stateFields: readonly IrStateField[];
  readonly rules: readonly IrRule[];
  readonly rulesByName: ReadonlyMap<string, IrRule>;
  readonly queries: readonly IrQuery[];
  readonly queriesByName: ReadonlyMap<string, IrQuery>;
  readonly actions: readonly IrAction[];
  readonly invariants: readonly IrInvariant[];
  readonly laws: readonly IrLaw[];
  readonly examples: readonly IrExample[];
  readonly isStorePort?: boolean;
  readonly generatedTypes?: readonly { readonly key: string; readonly area: string; readonly name: string; readonly semType: SemType }[];
}

export interface IrProgram {
  readonly areas: ReadonlyMap<string, IrArea>;
  readonly areaOrder: readonly IrArea[];
}
