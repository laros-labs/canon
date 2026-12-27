/**
 * Canon 0.10 Core IR declarations for `const` and policy-gated `view` projections.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import type { Span } from '../diagnostics.ts';
import type { ParamInfo } from '../env.ts';
import type { CodecOptions } from '../config-codec.ts';
import type { SemType } from '../types.ts';
import type { IrExpr } from './types.ts';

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
