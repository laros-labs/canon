import type { Span } from '../diagnostics.ts';
import type { SemType } from '../types.ts';
import type { IrEffect, IrExpr } from './types.ts';

/** Resolved query/scan access plan attached by the StorePlan checker to StorePort IR nodes. */
export type ResolvedAccessPath =
  | {
      readonly kind: 'by_key';
      readonly area: string;
      readonly entity: string;
      readonly keyExpr: IrExpr;
      readonly residualFilter?: IrExpr;
    }
  | {
      readonly kind: 'by_keys';
      readonly area: string;
      readonly entity: string;
      readonly keysExpr: IrExpr;
      readonly residualFilter?: IrExpr;
    }
    /**
     * Index-prefix plan. `eqPrefix` is ALWAYS a contiguous leading prefix matching
     * `index.fields[0 .. eqPrefix.length - 1]`. When `inField` or `rangeField` is
     * present, it matches the immediately following column (`index.fields[eqPrefix.length]`);
     * any predicates on later columns are placed in `residualFilter`.
     */
    | {
      readonly kind: 'by_index';
      readonly area: string;
      readonly entity: string;
      readonly indexName: string;
      readonly isUnique: boolean;
      readonly eqPrefix: readonly { readonly field: string; readonly expr: IrExpr }[];
      readonly inField?: { readonly field: string; readonly expr: IrExpr };
      readonly rangeField?: {
        readonly field: string;
        readonly lower?: { readonly op: '>' | '>='; readonly expr: IrExpr };
        readonly upper?: { readonly op: '<' | '<='; readonly expr: IrExpr };
      };
      readonly residualFilter?: IrExpr;
    }
  | {
      readonly kind: 'scan_all';
      readonly area: string;
      readonly entity: string;
      readonly residualFilter?: IrExpr;
    };

export interface IrForEachInEffect {
  readonly kind: 'for_each_in';
  readonly item: string;
  readonly itemType: SemType;
  readonly iter: IrExpr;
  readonly effects: readonly IrEffect[];
  readonly span: Span;
}
