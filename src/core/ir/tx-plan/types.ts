/**
 * Pure Core TransactionPlan descriptors for Canon 0.9 Consolidation (T5: F06–F09).
 *
 * Re-exports the generated spec-owned enums from `canon_core.types.canon.ts`
 * so Core, TS StorePort, and Python StorePort share one vocabulary with zero drift.
 */

import { setElementOrderBasis, variantFieldAccessMode } from '../../canon_core.rules.canon.ts';
import type {
  ChooseOrderBasis,
  ChooseOutcome,
  EnumSetOrderBasis,
  SetAlgebraOp,
  UnionVariantLayout,
  VariantFieldAccessMode,
} from '../../canon_core.types.canon.ts';
import { unwrapType, type SemType } from '../../types.ts';
import type { PlanSourceRef } from '../plan-types.ts';

export type {
  ChooseOrderBasis,
  ChooseOutcome,
  EnumSetOrderBasis,
  SetAlgebraOp,
  UnionVariantLayout,
  VariantFieldAccessMode,
};

/** Resolved field-access descriptor for a single union variant pattern (F06). */
export interface UnionPatternProjectionPlan {
  readonly ownerKind: 'rule' | 'query' | 'action' | 'invariant' | 'law';
  readonly ownerName: string;
  readonly typeName: string;
  readonly variantName: string;
  readonly layout: UnionVariantLayout;
  readonly accessMode: VariantFieldAccessMode;
  readonly namedFields?: readonly string[];
  readonly positionalArity: number;
  readonly isNested: boolean;
  readonly source: PlanSourceRef;
}

/** Resolved deterministic canonical `choose` descriptor (F08). */
export interface ChoosePlan {
  readonly ownerKind: 'action' | 'query';
  readonly ownerName: string;
  readonly name: string;
  readonly binderName: string;
  readonly itemType: SemType;
  readonly isKeyedEntity: boolean;
  readonly orderBasis: ChooseOrderBasis;
  readonly domainKind: 'type' | 'in';
  readonly hasWhere: boolean;
  readonly dominatingBindings: readonly string[];
  readonly hasDominatingBinding: boolean;
  readonly source: PlanSourceRef;
}

/** Resolved set-algebra operation descriptor for intersection / difference (F07, F09). */
export interface SetAlgebraPlan {
  readonly ownerKind: 'rule' | 'query' | 'action' | 'invariant' | 'law';
  readonly ownerName: string;
  readonly op: SetAlgebraOp;
  readonly isEnumOrSubset: boolean;
  readonly orderBasis: EnumSetOrderBasis;
  readonly source: PlanSourceRef;
}

/** Resolves canonical set ordering basis (`enum_order_declaration` vs `enum_order_scalar_ord`) for an element type. */
export function resolveSetOrderBasisForElem(elemType: SemType): EnumSetOrderBasis {
  const u = unwrapType(elemType);
  return setElementOrderBasis(u.kind === 'enum' || u.kind === 'lattice' || u.kind === 'subset');
}

/** Resolves union variant layout and field-access mode (`access_by_field_name` vs `access_by_positional_args`). */
export function resolveUnionVariantProjection(
  unionType: Extract<SemType, { kind: 'union' }> | undefined,
  variantName: string,
): {
  readonly layout: UnionVariantLayout;
  readonly accessMode: VariantFieldAccessMode;
  readonly namedFields?: readonly string[];
  readonly positionalArity: number;
} {
  const named = unionType?.namedVariants?.get(variantName);
  const layout: UnionVariantLayout = named !== undefined ? 'layout_named' : 'layout_positional';
  const positionalArity = unionType?.variants.get(variantName)?.length ?? 0;
  return {
    layout,
    accessMode: variantFieldAccessMode(layout),
    ...(named !== undefined ? { namedFields: Object.freeze(named.map(f => f.name)) } : {}),
    positionalArity,
  };
}
