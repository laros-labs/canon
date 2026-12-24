/**
 * Store/transaction plan derived from `ExecutionPlan` and Core IR (Canon 0.9 Consolidation T5).
 *
 * Delegates union variant access mode (F06), Python enum-set parenthesization (F07),
 * canonical `choose` semantics/ordering (F08), and declaration-ordered enum sets (F09)
 * directly to generated `canon_core.rules.canon.ts` contracts.
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { chooseSemanticsOutcome, enumSetOpNeedsParens, variantFieldAccessMode } from '../canon_core.rules.canon.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from './lower.ts';
import { lowerExecution } from './plan-execution.ts';
import type { TransactionPlan } from './plan-types.ts';
import type { IrArea } from './types.ts';
import { analyzeAreaTransactionPlan } from './tx-plan/analyze.ts';
import { resolveSetOrderBasisForElem, resolveUnionVariantProjection } from './tx-plan/types.ts';

export {
  resolveSetOrderBasisForElem,
  resolveUnionVariantProjection,
  type ChooseOrderBasis,
  type ChooseOutcome,
  type ChoosePlan,
  type EnumSetOrderBasis,
  type SetAlgebraOp,
  type SetAlgebraPlan,
  type UnionPatternProjectionPlan,
  type UnionVariantLayout,
  type VariantFieldAccessMode,
} from './tx-plan/types.ts';

/** Derives the area's `TransactionPlan` from `lowerExecution(area, program)` and Core IR analysis. */
export function planTransaction(area: AreaEnv, program: ProgramEnv, irAreaOverride?: IrArea): TransactionPlan {
  const execution = lowerExecution(area, program);
  const irArea = irAreaOverride ?? getOrLowerArea(area, program);
  const analyzed = analyzeAreaTransactionPlan(irArea, area, program);
  const stateInitializers = execution.closedDefaults.filter(d => d.ownerKind === 'state');
  const usesChoose = analyzed.chooses.length > 0 || execution.usedOps.some(usage => usage.op === 'store_choose');

  return {
    schemaVersion: 1,
    areaName: area.areaName,
    stateInitializers,
    enumOrders: execution.enumOrders,
    usesChoose,
    unionPatterns: analyzed.unionPatterns,
    chooses: analyzed.chooses,
    setOps: analyzed.setOps,
    setOrderBasisFor: resolveSetOrderBasisForElem,
    variantAccessModeFor: (unionType, variantName) =>
      unionType === undefined
        ? variantFieldAccessMode('layout_positional')
        : resolveUnionVariantProjection(unionType, variantName).accessMode,
    chooseOutcomeFor: chooseSemanticsOutcome,
    enumSetOpNeedsParens,
  };
}
