/**
 * Pure shared target-agnostic planner for opt-in `--features port` codegen across TS, Python, and Rust.
 * Reuses Slice B's `buildExternParamGuardSteps`, `formatExternTargetType`, and `collectExternReferencedNamedTypes`
 * so every target renders identical contracts, execution-scoped active-tx traps (`E822`),
 * explicit idempotency-key modeling, fake schedules, and `@idempotent` ledgers.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import { buildExternParamGuardSteps, type ContractModeOptions, type ContractTargetDialect } from './contract-expr-emit.ts';
import { formatExternTargetType, type ExternTypeTable } from './contracts.ts';
import { collectExternReferencedNamedTypes, unwrapRefinedAlias, type CollectedNamedTypes } from './extern-types.ts';
import { snakeToCamel, toSnakeCase } from '../naming.ts';
import type { SemType } from '../types.ts';
import { FAKE_SCHEDULE_STEP_KIND_MEMBERS } from './canon_glue_ports.types.canon.ts';
import type { PortOpPlan, PortPlan } from './port-plan.ts';

export const EXPLICIT_IDEM_KEY_NAMES: readonly string[] = Object.freeze(['idempotency_key', 'operation_id', 'op_key', 'key', 'request_id']);

/** Single shared Core transition policy consumed by TS, Python, and Rust fake port emitters. */
export const FAKE_TRANSITION_POLICY = Object.freeze({
  explicitKeyNames: EXPLICIT_IDEM_KEY_NAMES,
  scheduleSteps: FAKE_SCHEDULE_STEP_KIND_MEMBERS,
  commitOnDomainErr: false,
  cacheOnDomainErr: false,
  commitOnLostAck: true,
  defensiveCopyReceipts: true,
  scopeIdempotencyByPortAndOp: true,
});

/** Pure helper returning the canonical `(portName, opName, idempotencyKey)` scoped receipt key. */
export function formatScopedReceiptKey(portName: string, opName: string, idempotencyKey: string): string {
  return `${portName}::${opName}::${idempotencyKey}`;
}

export interface IdempotencyKeyPlan {
  readonly mode: 'param' | 'record_field' | 'first_scalar' | 'none';
  readonly paramName?: string;
  readonly fieldName?: string;
}

function isSafeIdemKeyScalarType(t: SemType): boolean {
  const u = unwrapRefinedAlias(t);
  return u.kind === 'string' || u.kind === 'int' || (u.kind === 'refined' && (u.base === 'string' || u.base === 'int'));
}

/**
 * Resolves the explicit idempotency key for a `port` `op` instead of blindly assuming `arg[0]`.
 * Priority: explicit key param name (skipping `Bytes`/collections) -> explicit field in a record param ->
 * single unambiguous `String`/`Int` param -> none (never guesses `Bytes` payload!).
 */
export function resolveIdempotencyKeyPlan(op: PortOpPlan): IdempotencyKeyPlan {
  const explicitSet = new Set(EXPLICIT_IDEM_KEY_NAMES);
  for (const p of op.contract.params) {
    if (explicitSet.has(p.name.toLowerCase()) && isSafeIdemKeyScalarType(p.type)) {
      return { mode: 'param', paramName: p.name };
    }
  }
  for (const p of op.contract.params) {
    const u = unwrapRefinedAlias(p.type);
    if (u.kind === 'record') {
      for (const [fName, fType] of u.fields.entries()) {
        if (explicitSet.has(fName.toLowerCase()) && isSafeIdemKeyScalarType(fType)) {
          return { mode: 'record_field', paramName: p.name, fieldName: fName };
        }
      }
    }
  }
  const safeScalars = op.contract.params.filter(p => isSafeIdemKeyScalarType(p.type));
  if (safeScalars.length === 1) {
    return { mode: 'first_scalar', paramName: safeScalars[0]!.name };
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
  for (const l of named.lattices) names.add(l.name);
  for (const ra of named.refinedAliases) names.add(ra.name);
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
  context?: ContractModeOptions & { readonly area?: import('../env.ts').AreaEnv; readonly program?: import('../env.ts').ProgramEnv },
): readonly RenderedPortOp[] {
  return plan.ops.map((op: PortOpPlan) => ({
    portName: plan.name,
    opName: op.opName,
    isReadOnly: op.isReadOnly,
    isIdempotent: op.isIdempotent,
    isResultReturn: unwrapRefinedAlias(op.contract.returnType).kind === 'result',
    idempotencyKey: resolveIdempotencyKeyPlan(op),
    params: op.contract.params.map(p => ({ name: p.name, type: formatExternTargetType(p.type, typeTable), semType: p.type })),
    returnType: formatExternTargetType(op.contract.returnType, typeTable),
    returnSemType: op.contract.returnType,
    guards: buildExternParamGuardSteps(op.contract, dialect, context),
  }));
}

/** Builds rendered ops across `plans`, checks `unsupportedPredicates` (`E824`), and collects pure helpers/flags. */
export function collectRenderedPortPlans(
  plans: readonly PortPlan[],
  dialect: ContractTargetDialect,
  typeTable: ExternTypeTable,
  targetLabel: string,
  context?: ContractModeOptions & { readonly area?: import('../env.ts').AreaEnv; readonly program?: import('../env.ts').ProgramEnv },
): {
  readonly renderedByPlan: readonly { readonly plan: PortPlan; readonly ops: readonly RenderedPortOp[] }[];
  readonly helpers: readonly import('./contract-expr-emit.ts').PureHelperDef[];
  readonly usesDecimal: boolean;
  readonly usesTypedEq: boolean;
} {
  const renderedByPlan = plans.map(plan => ({ plan, ops: buildRenderedPortOps(plan, dialect, typeTable, context) }));
  const helpers = new Map<string, import('./contract-expr-emit.ts').PureHelperDef>();
  let usesDecimal = false;
  let usesTypedEq = false;
  for (const { ops } of renderedByPlan) {
    for (const op of ops) {
      if (op.guards.unsupportedPredicates.length > 0) {
        throw new Error(`E824: Cannot lower port contract guard(s) for ${targetLabel}: ${op.guards.unsupportedPredicates.join(', ')}`);
      }
      if (op.guards.usesDecimal) usesDecimal = true;
      if (op.guards.usesTypedEq) usesTypedEq = true;
      for (const h of op.guards.helperDefs) helpers.set(h.fnName, h);
    }
  }
  return { renderedByPlan, helpers: [...helpers.values()], usesDecimal, usesTypedEq };
}

export function formatPortInterfaceName(portName: string): string {
  return portName.endsWith('Port') ? portName : `${portName}Port`;
}

/** Canonical generated TypeScript symbol names for a declared `port`. */
export function formatPortSymbols(portName: string): {
  readonly interfaceName: string;
  readonly guardFn: string;
  readonly fakeFn: string;
  readonly allTsSymbols: readonly string[];
} {
  const interfaceName = formatPortInterfaceName(portName);
  const guardFn = `guard${interfaceName}`;
  const fakeFn = `createFake${interfaceName}`;
  return {
    interfaceName,
    guardFn,
    fakeFn,
    allTsSymbols: [...new Set([portName, interfaceName, guardFn, fakeFn, `guard${portName}`, `createFake${portName}`])],
  };
}

export function formatIdempotencyKeyExpr(
  keyPlan: IdempotencyKeyPlan,
  wrap: (expr: string) => string,
  emptyLit: string,
  resolveFieldName?: (name: string, ownerType?: SemType) => string,
  paramType?: SemType,
): string {
  if ((keyPlan.mode === 'param' || keyPlan.mode === 'first_scalar') && keyPlan.paramName !== undefined) {
    return wrap(keyPlan.paramName);
  }
  if (keyPlan.mode === 'record_field' && keyPlan.paramName !== undefined && keyPlan.fieldName !== undefined) {
    const field = resolveFieldName !== undefined ? resolveFieldName(keyPlan.fieldName, paramType) : keyPlan.fieldName;
    return wrap(`${keyPlan.paramName}.${field}`);
  }
  return emptyLit;
}

export function toCamelPortName(snake: string): string {
  const camel = snakeToCamel(snake.replace(/^_+/, ''));
  return camel.length > 0 ? camel[0]!.toLowerCase() + camel.slice(1) : camel;
}

export function toSnakePortName(pascal: string): string {
  return toSnakeCase(pascal);
}
