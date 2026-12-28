/**
 * Pure shared target-agnostic planner for opt-in `--features port` codegen across TS, Python, and Rust.
 * Reuses Slice B's `buildExternParamGuardSteps`, `formatExternTargetType`, and `collectExternReferencedNamedTypes`
 * so every target renders identical contracts, execution-scoped active-tx traps (`E822`),
 * explicit idempotency-key modeling, fake schedules, and `@idempotent` ledgers.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { buildExternParamGuardSteps, type ContractTargetDialect } from './contract-expr-emit.ts';
import { formatExternTargetType, type ExternTypeTable } from './contracts.ts';
import { collectExternReferencedNamedTypes, unwrapRefinedAlias, type CollectedNamedTypes } from './extern-types.ts';
import type { SemType } from '../types.ts';
import { FAKE_SCHEDULE_STEP_KIND_MEMBERS } from './canon_glue_ports.types.canon.ts';
import type { PortOpPlan, PortPlan } from './port-plan.ts';

export const EXPLICIT_IDEM_KEY_NAMES: readonly string[] = Object.freeze([
  'idempotency_key',
  'operation_id',
  'op_key',
]);

/** Single shared Core transition policy consumed by TS, Python, and Rust fake port emitters. */
export const FAKE_TRANSITION_POLICY = Object.freeze({
  explicitKeyNames: EXPLICIT_IDEM_KEY_NAMES,
  scheduleSteps: FAKE_SCHEDULE_STEP_KIND_MEMBERS,
  commitOnDomainErr: false,
  cacheOnDomainErr: false,
  commitOnLostAck: true,
  defensiveCopyReceipts: true,
});

export interface IdempotencyKeyPlan {
  readonly mode: 'param' | 'record_field' | 'first_scalar' | 'none';
  readonly paramName?: string;
  readonly fieldName?: string;
}

function isScalarKeyType(t: SemType): boolean {
  const u = unwrapRefinedAlias(t);
  return u.kind === 'string' || u.kind === 'int' || u.kind === 'bytes' || (u.kind === 'refined' && (u.base === 'string' || u.base === 'int'));
}

/**
 * Resolves the explicit idempotency key for a `port` `op` instead of blindly assuming `arg[0]`.
 * Priority: explicit param name -> explicit field in a record param -> first scalar param -> none.
 */
export function resolveIdempotencyKeyPlan(op: PortOpPlan): IdempotencyKeyPlan {
  const explicitSet = new Set(EXPLICIT_IDEM_KEY_NAMES);
  for (const p of op.contract.params) {
    if (explicitSet.has(p.name.toLowerCase())) {
      return { mode: 'param', paramName: p.name };
    }
  }
  for (const p of op.contract.params) {
    const u = unwrapRefinedAlias(p.type);
    if (u.kind === 'record') {
      for (const fName of u.fields.keys()) {
        if (explicitSet.has(fName.toLowerCase())) {
          return { mode: 'record_field', paramName: p.name, fieldName: fName };
        }
      }
    }
  }
  for (const p of op.contract.params) {
    if (isScalarKeyType(p.type)) {
      return { mode: 'first_scalar', paramName: p.name };
    }
  }
  return { mode: 'none' };
}

/** Collects named record/enum/subset/union type definitions referenced by `plans` (standalone emission). */
export function collectPortNamedTypeDefs(plans: readonly PortPlan[]): CollectedNamedTypes {
  const extraTypes: SemType[] = [];
  for (const p of plans) {
    for (const op of p.ops) {
      for (const param of op.contract.params) extraTypes.push(param.type);
      extraTypes.push(op.contract.returnType);
    }
  }
  return collectExternReferencedNamedTypes([], extraTypes);
}

/** Collects named record/enum/union type symbols referenced by `plans`. */
export function collectPortReferencedTypes(plans: readonly PortPlan[]): readonly string[] {
  const named = collectPortNamedTypeDefs(plans);
  const names = new Set<string>();
  for (const e of named.enums) names.add(e.name);
  for (const s of named.subsets) names.add(s.name);
  for (const r of named.records) if (r.name !== undefined) names.add(r.name);
  for (const u of named.unions) names.add(u.name);
  return [...names].sort();
}

export const FAKE_SCHEDULE_STEPS = FAKE_SCHEDULE_STEP_KIND_MEMBERS;

export interface RenderedPortOp {
  readonly portName: string;
  readonly opName: string;
  readonly isReadOnly: boolean;
  readonly isIdempotent: boolean;
  readonly isResultReturn: boolean;
  readonly idempotencyKey: IdempotencyKeyPlan;
  readonly params: readonly { readonly name: string; readonly type: string; readonly semType: SemType }[];
  readonly returnType: string;
  readonly returnSemType: SemType;
  readonly guards: ReturnType<typeof buildExternParamGuardSteps>;
}

/** Prepares shared guard steps, idempotency key plan, and formatted types for every op in `plan`. */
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
    isResultReturn: unwrapRefinedAlias(op.contract.returnType).kind === 'result',
    idempotencyKey: resolveIdempotencyKeyPlan(op),
    params: op.contract.params.map(p => ({
      name: p.name,
      type: formatExternTargetType(p.type, typeTable),
      semType: p.type,
    })),
    returnType: formatExternTargetType(op.contract.returnType, typeTable),
    returnSemType: op.contract.returnType,
    guards: buildExternParamGuardSteps(op.contract, dialect),
  }));
}

export function formatIdempotencyKeyExpr(
  keyPlan: IdempotencyKeyPlan,
  wrap: (expr: string) => string,
  emptyLit: string,
): string {
  if ((keyPlan.mode === 'param' || keyPlan.mode === 'first_scalar') && keyPlan.paramName !== undefined) {
    return wrap(keyPlan.paramName);
  }
  if (keyPlan.mode === 'record_field' && keyPlan.paramName !== undefined && keyPlan.fieldName !== undefined) {
    return wrap(`${keyPlan.paramName}.${keyPlan.fieldName}`);
  }
  return emptyLit;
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
