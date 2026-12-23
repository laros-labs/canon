import type { Span } from '../diagnostics.ts';
import type { SemType } from '../types.ts';
import type { IrEffect, IrExpr } from './types.ts';

export type IrCombinatorKind =
  | 'list_map'
  | 'list_filter'
  | 'list_flat_map'
  | 'list_fold'
  | 'list_any'
  | 'list_all'
  | 'list_count'
  | 'list_find'
  | 'list_partition'
  | 'list_dedup_by'
  | 'list_group_by'
  | 'list_sort_by'
  | 'list_min_by'
  | 'list_max_by';

export interface IrSortKeyComponent {
  readonly direction: 'asc' | 'desc';
  readonly expr: IrExpr;
  readonly keyType: SemType;
  readonly span: Span;
}

export interface IrDecimalExpr {
  readonly kind: 'decimal';
  readonly raw: string;
  readonly mantissa: bigint;
  readonly scale: number;
  readonly type: SemType;
  readonly span: Span;
}

export interface IrCombinatorExpr {
  readonly kind: 'combinator';
  readonly combinator: IrCombinatorKind;
  readonly list: IrExpr;
  readonly elemType: SemType;
  readonly init?: IrExpr;
  readonly accParam?: string;
  readonly accType?: SemType;
  readonly itemParam: string;
  readonly body: IrExpr;
  readonly sortKeys?: readonly IrSortKeyComponent[];
  readonly keyType?: SemType;
  readonly type: SemType;
  readonly span: Span;
}

export interface IrGhostBlockEffect {
  readonly kind: 'ghost_block';
  readonly effects: readonly IrEffect[];
  readonly span: Span;
}
