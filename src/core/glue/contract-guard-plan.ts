/**
 * Shared target-agnostic planner for `extern fn` / `port` `op` parameter snapshot and
 * refinement guard steps (split from `contract-expr-emit.ts` to stay well under 600 lines).
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import type { SemType } from '../types.ts';
import { pyDeepCopyBytesExpr, rsDeepCopyBytesExpr, tsDeepCopyBytesExpr } from './bytes-copy.ts';
import {
  emitContractPredicateExpr,
  type ContractModeOptions,
  type ContractTargetDialect,
  type PureHelperDef,
} from './contract-expr-emit.ts';
import { emitRecursiveRefinementChecks, type RefinementCheck } from './contract-refinement-emit.ts';
import { resolveContractBytesEncoding } from './contract-builtin-emit.ts';
import { typeContainsRawBytesOrTypeParam, type ContractSpecPlan } from './contracts.ts';

/** Emits recursive target refinement guard checks (including `where` predicates & container payloads). */
export function emitRefinementGuardChecks(
  t: SemType,
  valueExpr: string,
  dialect: ContractTargetDialect,
  label: string,
  options?: ContractModeOptions & {
    readonly area?: AreaEnv;
    readonly program?: ProgramEnv;
    readonly usedHelpers?: Map<string, PureHelperDef>;
    readonly flags?: { usesDecimal: boolean; usesTypedEq: boolean };
    readonly unsupported?: string[];
  },
): readonly RefinementCheck[] {
  const unsupported = options?.unsupported ?? [];
  const mode = {
    ...(options?.resultErrKey !== undefined ? { resultErrKey: options.resultErrKey } : {}),
    ...(options?.intMode !== undefined ? { intMode: options.intMode } : {}),
    ...(options?.optionMode !== undefined ? { optionMode: options.optionMode } : {}),
    ...(options?.resolveEnumMember !== undefined ? { resolveEnumMember: options.resolveEnumMember } : {}),
    ...(options?.resolveFieldName !== undefined ? { resolveFieldName: options.resolveFieldName } : {}),
    ...(options?.bytesEncoding !== undefined ? { bytesEncoding: options.bytesEncoding } : {}),
    ...(options?.resolveBytesEncoding !== undefined ? { resolveBytesEncoding: options.resolveBytesEncoding } : {}),
    ...(options?.unionTagKey !== undefined ? { unionTagKey: options.unionTagKey } : {}),
  };
  return emitRecursiveRefinementChecks(t, valueExpr, dialect, label, {
    emitPredicate: (expr, d, predOpts) => {
      const env = new Map<string, SemType>();
      if (predOpts?.selfType !== undefined) env.set('self', predOpts.selfType);
      return emitContractPredicateExpr(expr, d, undefined, undefined, {
        typeEnv: env,
        ...(options?.area !== undefined ? { area: options.area } : {}),
        ...(options?.program !== undefined ? { program: options.program } : {}),
        ...(predOpts?.selfExpr !== undefined ? { selfExpr: predOpts.selfExpr } : {}),
        ...(predOpts?.selfType !== undefined ? { selfType: predOpts.selfType } : {}),
        ...(options?.usedHelpers !== undefined ? { usedHelpers: options.usedHelpers } : {}),
        ...(options?.flags !== undefined ? { flags: options.flags } : {}),
        ...mode,
      });
    },
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
    ...mode,
    unsupported,
  });
}

export interface ExternParamGuardStep {
  readonly paramName: string;
  readonly callArg: string;
  readonly snapshotExpr?: string;
  readonly checks: readonly RefinementCheck[];
}

/**
 * Shared target-agnostic planner for `extern fn` parameter snapshot and refinement guards.
 * Each target adapter renders the returned steps in its own statement syntax.
 */
export function buildExternParamGuardSteps(
  plan: ContractSpecPlan,
  dialect: ContractTargetDialect,
  context?: ContractModeOptions & { readonly area?: AreaEnv; readonly program?: ProgramEnv },
): {
  readonly steps: readonly ExternParamGuardStep[];
  readonly callArgs: readonly string[];
  readonly requiresChecks: readonly RefinementCheck[];
  readonly returnChecks: readonly RefinementCheck[];
  readonly ensuresChecks: readonly RefinementCheck[];
  readonly unsupportedPredicates: readonly string[];
  readonly helperDefs: readonly PureHelperDef[];
  readonly usesDecimal: boolean;
  readonly usesTypedEq: boolean;
  readonly returnSnapshotExpr?: string;
} {
  const errKey = context?.resultErrKey ?? 'error';
  const isRawBytes = (t: SemType): boolean => resolveContractBytesEncoding(t, dialect, context) === 'raw';
  const deepCopy =
    dialect === 'ts'
      ? (t: SemType, v: string) =>
          tsDeepCopyBytesExpr(t, v, {
            resultErrKey: errKey,
            ...(context?.bytesEncoding !== undefined ? { bytesEncoding: context.bytesEncoding } : {}),
            ...(context?.resolveBytesEncoding !== undefined ? { resolveBytesEncoding: context.resolveBytesEncoding } : {}),
            ...(context?.resolveFieldName !== undefined ? { resolveFieldName: context.resolveFieldName } : {}),
          })
      : dialect === 'python'
        ? pyDeepCopyBytesExpr
        : rsDeepCopyBytesExpr;
  const unsupportedPredicates: string[] = [];
  const usedHelpers = new Map<string, PureHelperDef>();
  const flags = { usesDecimal: false, usesTypedEq: false };
  const area = context?.area ?? context?.program?.areas.get(plan.area);
  const program = context?.program;
  const modeOpts = {
    ...(context?.resultErrKey !== undefined ? { resultErrKey: context.resultErrKey } : {}),
    ...(context?.intMode !== undefined ? { intMode: context.intMode } : {}),
    ...(context?.optionMode !== undefined ? { optionMode: context.optionMode } : {}),
    ...(context?.resolveEnumMember !== undefined ? { resolveEnumMember: context.resolveEnumMember } : {}),
    ...(context?.resolveFieldName !== undefined ? { resolveFieldName: context.resolveFieldName } : {}),
    ...(context?.bytesEncoding !== undefined ? { bytesEncoding: context.bytesEncoding } : {}),
    ...(context?.resolveBytesEncoding !== undefined ? { resolveBytesEncoding: context.resolveBytesEncoding } : {}),
    ...(context?.unionTagKey !== undefined ? { unionTagKey: context.unionTagKey } : {}),
  };

  const baseTypeEnv = new Map<string, SemType>();
  for (const p of plan.params) baseTypeEnv.set(p.name, p.type);

  const steps: ExternParamGuardStep[] = [];
  const callArgs: string[] = [];
  for (const p of plan.params) {
    const needCopy = p.needsBytesCopy && (dialect !== 'ts' || typeContainsRawBytesOrTypeParam(p.type, isRawBytes));
    const callArg = needCopy ? `_snap_${p.name}` : p.name;
    callArgs.push(callArg);
    steps.push({
      paramName: p.name,
      callArg,
      ...(needCopy ? { snapshotExpr: deepCopy(p.type, p.name) } : {}),
      checks: emitRefinementGuardChecks(p.type, callArg, dialect, `${plan.qualifiedName}.${p.name}`, {
        ...(area !== undefined ? { area } : {}),
        ...(program !== undefined ? { program } : {}),
        usedHelpers,
        flags,
        unsupported: unsupportedPredicates,
        ...modeOpts,
      }),
    });
  }

  const requiresChecks = plan.requires.flatMap(req => {
    const cond = emitContractPredicateExpr(req.expr, dialect, undefined, undefined, {
      typeEnv: baseTypeEnv,
      ...(area !== undefined ? { area } : {}),
      ...(program !== undefined ? { program } : {}),
      usedHelpers,
      flags,
      ...modeOpts,
    });
    if (cond === null) {
      unsupportedPredicates.push(`requires on ${plan.qualifiedName}`);
      return [];
    }
    return [{ cond, msg: `E506: requires failed on ${plan.qualifiedName}.` }];
  });

  const returnChecks = emitRefinementGuardChecks(plan.returnType, '_res', dialect, `${plan.qualifiedName}.result`, {
    ...(area !== undefined ? { area } : {}),
    ...(program !== undefined ? { program } : {}),
    usedHelpers,
    flags,
    unsupported: unsupportedPredicates,
    ...modeOpts,
  });

  const ensuresChecks = plan.ensures.flatMap(ens => {
    const ensEnv = new Map(baseTypeEnv);
    ensEnv.set(ens.binder, plan.returnType);
    ensEnv.set('result', plan.returnType);
    const cond = emitContractPredicateExpr(ens.expr, dialect, '_res', ens.binder, {
      typeEnv: ensEnv,
      ...(area !== undefined ? { area } : {}),
      ...(program !== undefined ? { program } : {}),
      usedHelpers,
      flags,
      ...modeOpts,
    });
    if (cond === null) {
      unsupportedPredicates.push(`ensures on ${plan.qualifiedName}`);
      return [];
    }
    return [{ cond, msg: `E506: ensures failed on ${plan.qualifiedName}.` }];
  });

  return {
    steps,
    callArgs,
    requiresChecks,
    returnChecks,
    ensuresChecks,
    unsupportedPredicates,
    helperDefs: [...usedHelpers.values()],
    usesDecimal: flags.usesDecimal,
    usesTypedEq: flags.usesTypedEq,
    ...(plan.returnNeedsBytesCopy && (dialect !== 'ts' || typeContainsRawBytesOrTypeParam(plan.returnType, isRawBytes))
      ? { returnSnapshotExpr: deepCopy(plan.returnType, '_res') }
      : {}),
  };
}
