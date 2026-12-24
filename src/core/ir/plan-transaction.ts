/**
 * Store/transaction plan derived from `ExecutionPlan`.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { lowerExecution } from './plan-execution.ts';
import type { TransactionPlan } from './plan-types.ts';

/** Derives the area's `TransactionPlan` from `lowerExecution(area, program)`. */
export function planTransaction(area: AreaEnv, program: ProgramEnv): TransactionPlan {
  const execution = lowerExecution(area, program);
  const stateInitializers = execution.closedDefaults.filter(d => d.ownerKind === 'state');
  const usesChoose = execution.usedOps.some(usage => usage.op === 'store_choose');

  return {
    schemaVersion: 1,
    areaName: area.areaName,
    stateInitializers,
    enumOrders: execution.enumOrders,
    usesChoose,
  };
}
