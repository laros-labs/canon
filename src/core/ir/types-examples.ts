import type { Span } from '../diagnostics.ts';
import type { SemType } from '../types.ts';
import type { IrCreateField, IrExpr, IrFieldInit } from './types.ts';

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
  | { readonly kind: 'assigned'; readonly name: string; readonly value: IrExpr; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'state';
      readonly area?: string;
      readonly field: string;
      readonly value: IrExpr;
      readonly type: SemType;
      readonly needsRefinement: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'given_fn';
      readonly target: string;
      readonly targetArea: string;
      readonly fnName: string;
      readonly typeArgs: readonly string[];
      readonly args: readonly IrExpr[];
      readonly value: IrExpr;
      readonly span: Span;
    };

export type IrStepBind =
  | { readonly kind: 'plain'; readonly name: string; readonly type: SemType }
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly inner: IrStepBind }
  | { readonly kind: 'err'; readonly inner: IrStepBind }
  | { readonly kind: 'some'; readonly inner: IrStepBind };

export type IrExampleStmt =
  | {
      readonly kind: 'let';
      readonly name: string;
      readonly bind?: IrStepBind;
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
      readonly bind?: IrStepBind;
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
