/**
 * Plan validation gate delegating outcome precedence to the generated spec rule
 * `planValidationOutcome` from `canon_core.rules.canon.ts`.
 */

import { planValidationOutcome } from '../canon_core.rules.canon.ts';
import { checkTargetCapabilities } from './operation-inventory.ts';
import type {
  ExecutionPlan,
  PlanDiagnostic,
  PlanSourceRef,
  TargetCapabilitySet,
  ValidationPlanResult,
} from './plan-types.ts';

const EMPTY_SPAN = {
  start: { line: 1, col: 1, offset: 0 },
  end: { line: 1, col: 1, offset: 0 },
} as const;

/** Validates an `ExecutionPlan` against target capabilities, defaults, ghost taint, and bindings. */
export function validatePlan(
  plan: ExecutionPlan,
  capabilities: TargetCapabilitySet,
  opts?: { readonly requireClosedStateDefaults?: boolean },
): ValidationPlanResult {
  const diagnostics: PlanDiagnostic[] = [];

  const unsupportedDiags = checkTargetCapabilities(plan.usedOps, capabilities);
  diagnostics.push(...unsupportedDiags);
  const hasUnsupported = unsupportedDiags.length > 0;

  if (plan.hasGhostLeak) {
    const source: PlanSourceRef = { area: plan.areaName, symbol: plan.areaName, span: EMPTY_SPAN };
    diagnostics.push({
      code: 'PLAN_GHOST_LEAK',
      severity: 'error',
      layer: 'layer_execution',
      target: capabilities.family,
      message: `Area "${plan.areaName}" leaks ghost state or ghost rules into a runtime sink.`,
      remediation: 'Erase ghost references from runtime expressions, guards, returns, and state initializers.',
      source,
    });
  }

  let hasInvalidDefault = false;
  const requireClosedStateDefaults = opts?.requireClosedStateDefaults === true;
  for (const entry of plan.closedDefaults) {
    if (entry.status !== 'non_closed') continue;
    if (entry.ownerKind === 'state' && !requireClosedStateDefaults) continue;
    hasInvalidDefault = true;
    diagnostics.push({
      code: 'PLAN_INVALID_DEFAULT',
      severity: 'error',
      layer: entry.ownerKind === 'state' ? 'layer_transaction' : 'layer_execution',
      target: capabilities.family,
      message: `Default "${entry.ownerName}.${entry.fieldName}" in area "${plan.areaName}" is not closed: ${entry.error ?? 'evaluation failed'}.`,
      remediation: 'Replace the default with a closed pure Core expression or require an explicit initial value.',
      source: entry.source,
    });
  }

  const hasMissingBinding = plan.missingBindings.length > 0;
  for (const binding of plan.missingBindings) {
    diagnostics.push({
      code: 'PLAN_MISSING_BINDING',
      severity: 'error',
      layer: 'layer_validation',
      target: capabilities.family,
      message: `Missing required binding for "${binding.area}.${binding.symbol}".`,
      remediation: 'Provide the missing binds_fn, binds_schema, or binds_adapter binding for the active target.',
      source: binding,
    });
  }

  const outcome = planValidationOutcome(
    hasUnsupported,
    hasInvalidDefault,
    plan.hasGhostLeak,
    hasMissingBinding,
  );

  return {
    outcome,
    ok: outcome === 'gate_ok',
    diagnostics,
  };
}
