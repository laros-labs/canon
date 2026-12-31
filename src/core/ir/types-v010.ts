/**
 * Canon 0.10 Core IR declarations for `const` and policy-gated `view` projections.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Span } from '../diagnostics.ts';
import type { ParamInfo } from '../env.ts';
import type { CodecOptions } from '../config-codec.ts';
import type { SemType } from '../types.ts';
import type { IrExpr, IrPat } from './types.ts';

export type IrParam = ParamInfo;

export interface IrConst {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  readonly type: SemType;
  readonly value: IrExpr;
  readonly resolvedValue?: unknown;
  readonly span: Span;
}

export type IrViewClause =
  | { readonly kind: 'keep'; readonly field: string; readonly wireName: string; readonly type: SemType; readonly span: Span }
  | { readonly kind: 'drop'; readonly field: string; readonly span: Span }
  | {
      readonly kind: 'redact';
      readonly field: string;
      readonly wireName: string;
      readonly outType: SemType;
      readonly whenExpr: IrExpr;
      readonly thenExpr: IrExpr;
      readonly elseExpr: IrExpr;
      readonly shorthand: boolean;
      readonly span: Span;
    }
  | {
      readonly kind: 'compute';
      readonly name: string;
      readonly wireName: string;
      readonly type: SemType;
      readonly because?: string;
      readonly hasDeclassify?: boolean;
      readonly expr: IrExpr;
      readonly span: Span;
    };

export interface IrViewDeclassify {
  readonly field: string;
  readonly because: string;
  readonly expr: IrExpr;
  readonly span: Span;
}

export interface IrView {
  readonly name: string;
  readonly area: string;
  readonly isPub: boolean;
  readonly sourceType: SemType;
  readonly params: readonly ParamInfo[];
  readonly codecOpts?: CodecOptions;
  readonly clauses: readonly IrViewClause[];
  readonly declassifyExprs?: readonly IrViewDeclassify[];
  readonly outputFields: ReadonlyMap<string, SemType>;
  readonly wireNames: ReadonlyMap<string, string>;
  readonly span: Span;
}

export type IrWorkflowStmt =
  | { readonly kind: 'wf_let'; readonly name: string; readonly value: IrExpr; readonly type: SemType; readonly span: Span }
  | {
      readonly kind: 'wf_step_action';
      readonly bind?: string;
      readonly area: string;
      readonly action: string;
      readonly args: readonly IrExpr[];
      readonly resultType: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_step_query';
      readonly bind: string;
      readonly area: string;
      readonly query: string;
      readonly args: readonly IrExpr[];
      readonly resultType: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_step_port';
      readonly bind: string;
      readonly area: string;
      readonly port: string;
      readonly op: string;
      readonly args: readonly IrExpr[];
      readonly resultType: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_step_workflow';
      readonly bind?: string;
      readonly area: string;
      readonly workflow: string;
      readonly args: readonly IrExpr[];
      readonly resultType: SemType;
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_for';
      readonly binder: string;
      readonly itemType: SemType;
      readonly iter: IrExpr;
      readonly isSet: boolean;
      readonly limit: number;
      readonly body: readonly IrWorkflowStmt[];
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_if';
      readonly cond: IrExpr;
      readonly thenStmts: readonly IrWorkflowStmt[];
      readonly elseStmts: readonly IrWorkflowStmt[];
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_match';
      readonly byPriority?: boolean;
      readonly scrutinee: IrExpr;
      readonly arms: readonly {
        readonly pattern: IrPat;
        readonly stmts: readonly IrWorkflowStmt[];
        readonly span: Span;
      }[];
      readonly span: Span;
    }
  | {
      readonly kind: 'wf_step_sleep';
      readonly duration: IrExpr;
      readonly durationKind: 'int_ms' | 'duration';
      readonly span: Span;
    }
  | { readonly kind: 'wf_return'; readonly value: IrExpr; readonly span: Span };

export interface IrWorkflow {
  readonly name: string;
  readonly isPub: boolean;
  readonly params: readonly IrParam[];
  readonly returnType: SemType;
  readonly requires: readonly IrExpr[];
  readonly refuses: readonly { readonly cond: IrExpr; readonly error: IrExpr; readonly rationale?: string; readonly span: Span }[];
  readonly ensures: readonly { readonly binder?: string; readonly pred: IrExpr; readonly span: Span }[];
  readonly body: readonly IrWorkflowStmt[];
  readonly rationale?: string;
  readonly span: Span;
}
