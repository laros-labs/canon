/**
 * Pure shared target-agnostic planner for opt-in `--features port` codegen across TS, Python, and Rust.
 * Reuses Slice B's `buildExternParamGuardSteps` and `formatExternTargetType` so every target
 * renders identical contracts, active-tx traps (`E822`), fake schedules, and `@idempotent` ledgers.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { buildExternParamGuardSteps, type ContractTargetDialect } from './contract-expr-emit.ts';
import { formatExternTargetType, type ExternTypeTable } from './contracts.ts';
import type { SemType } from '../types.ts';
import { FAKE_SCHEDULE_STEP_KIND_MEMBERS } from './canon_glue_ports.types.canon.ts';
import type { PortOpPlan, PortPlan } from './port-plan.ts';

/** Collects named record/enum/union type symbols referenced by `plans` (for standalone imports). */
export function collectPortReferencedTypes(plans: readonly PortPlan[]): readonly string[] {
  const names = new Set<string>();
  const seen = new Set<SemType>();
  const walk = (t: SemType): void => {
    if (seen.has(t)) return;
    seen.add(t);
    switch (t.kind) {
      case 'record':
        if (t.name !== undefined) names.add(t.name);
        for (const ft of t.fields.values()) walk(ft);
        return;
      case 'enum':
      case 'union':
        names.add(t.name);
        return;
      case 'option':
      case 'list':
      case 'set':
        walk(t.elem);
        return;
      case 'map':
        walk(t.key);
        walk(t.value);
        return;
      case 'result':
        walk(t.ok);
        walk(t.err);
        return;
      case 'tuple':
        for (const el of t.elems) walk(el);
        return;
      case 'refined_alias':
        walk(t.base);
        return;
      default:
        return;
    }
  };
  for (const p of plans) {
    for (const op of p.ops) {
      for (const param of op.contract.params) walk(param.type);
      walk(op.contract.returnType);
    }
  }
  return [...names].sort();
}

export const FAKE_SCHEDULE_STEPS = FAKE_SCHEDULE_STEP_KIND_MEMBERS;

export interface RenderedPortOp {
  readonly portName: string;
  readonly opName: string;
  readonly isReadOnly: boolean;
  readonly isIdempotent: boolean;
  readonly params: readonly { readonly name: string; readonly type: string }[];
  readonly returnType: string;
  readonly guards: ReturnType<typeof buildExternParamGuardSteps>;
}

/** Prepares shared guard steps and formatted types for every op in `plan`. */
export function buildRenderedPortOps(
  plan: PortPlan,
  dialect: ContractTargetDialect,
  typeTable: ExternTypeTable,
): readonly RenderedPortOp[] {
  return plan.ops.map((op: PortOpPlan) => ({
    portName: plan.name,
    opName: op.opName,
    isReadOnly: op.isReadOnly,
    isIdempotent: op.isIdempotent,
    params: op.contract.params.map(p => ({
      name: p.name,
      type: formatExternTargetType(p.type, typeTable),
    })),
    returnType: formatExternTargetType(op.contract.returnType, typeTable),
    guards: buildExternParamGuardSteps(op.contract, dialect),
  }));
}

export function toCamelPortName(snake: string): string {
  return snake
    .split('_')
    .filter(s => s.length > 0)
    .map((s, i) => (i === 0 ? s[0]!.toLowerCase() + s.slice(1) : s[0]!.toUpperCase() + s.slice(1)))
    .join('');
}

export function toSnakePortName(pascal: string): string {
  return pascal.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}
