/**
 * Pure Core port-contract lowering and resolution helpers for `executeWorkflow`.
 *
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { PortOpDecl } from '../ast.ts';
import { ensureAreaPortPlans } from '../checker/port-check.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { evalIrExpr, type CanonValue, type StateReaderHooks } from '../evaluator.ts';
import type { PortOpPlan } from '../glue/port-plan.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExpr } from '../ir/types.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';

export interface WorkflowPortOpContract {
  readonly tags: readonly ('read_only' | 'idempotent')[];
  readonly requires?: readonly ((args: readonly CanonValue[]) => boolean)[];
  readonly ensures?: readonly ((result: CanonValue, args: readonly CanonValue[]) => boolean)[];
}

function lookupPortOpDecl(area: AreaEnv, portName: string, opName: string): PortOpDecl | undefined {
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'PortDecl' || decl.name.name !== portName) continue;
    return decl.ops.find(op => op.name.name === opName);
  }
  return undefined;
}

interface LoweredPortOpContracts {
  readonly params: readonly string[];
  readonly requires: readonly IrExpr[];
  readonly ensures: readonly { readonly binder: string; readonly expr: IrExpr }[];
}

const loweredPortContractCache = new WeakMap<PortOpPlan, LoweredPortOpContracts>();

function getLoweredPortContracts(opPlan: PortOpPlan, ownerArea: AreaEnv, program: ProgramEnv): LoweredPortOpContracts {
  const cached = loweredPortContractCache.get(opPlan);
  if (cached !== undefined) return cached;
  const paramVars = new Map(opPlan.contract.params.map(p => [p.name, p.type]));
  const requires = opPlan.contract.requires.map(req =>
    lowerExpr(req.expr, { area: ownerArea, program, vars: paramVars }, { kind: 'bool' }),
  );
  const ensures = opPlan.contract.ensures.map(ens => {
    const binder = ens.binder || 'result';
    const ensVars = new Map(paramVars);
    ensVars.set(binder, opPlan.contract.returnType);
    return {
      binder,
      expr: lowerExpr(ens.expr, { area: ownerArea, program, vars: ensVars }, { kind: 'bool' }),
    };
  });
  const lowered: LoweredPortOpContracts = {
    params: opPlan.contract.params.map(p => p.name),
    requires,
    ensures,
  };
  loweredPortContractCache.set(opPlan, lowered);
  return lowered;
}

export function resolvePortContract(
  ownerArea: AreaEnv,
  program: ProgramEnv,
  port: string,
  op: string,
  state: RuntimeState,
  callExternalFn: StateReaderHooks['callExternalFn'],
  overrides: ReadonlyMap<string, WorkflowPortOpContract> | undefined,
): WorkflowPortOpContract {
  const key = `${ownerArea.areaName}::${port}.${op}`;
  const found = overrides?.get(key) ?? overrides?.get(`${port}.${op}`);
  const opPlan = ensureAreaPortPlans(ownerArea, program).get(port)?.ops.find(o => o.opName === op);
  const opDecl = opPlan === undefined ? lookupPortOpDecl(ownerArea, port, op) : undefined;
  const tags = found?.tags ?? opPlan?.tags ?? opDecl?.tags ?? [];
  const declaredReq: ((args: readonly CanonValue[]) => boolean)[] = [];
  const declaredEns: ((result: CanonValue, args: readonly CanonValue[]) => boolean)[] = [];
  if (opPlan !== undefined && (opPlan.contract.requires.length > 0 || opPlan.contract.ensures.length > 0)) {
    const lowered = getLoweredPortContracts(opPlan, ownerArea, program);
    const ownerIrArea = getOrLowerArea(ownerArea, program);
    const hooks = makeStateReaderHooks(state, ownerArea, undefined, callExternalFn);
    for (const reqExpr of lowered.requires) {
      declaredReq.push(args => {
        if (args.length !== lowered.params.length) return false;
        const pEnv = new Map<string, CanonValue>();
        for (let i = 0; i < lowered.params.length; i++) pEnv.set(lowered.params[i]!, args[i]!);
        try {
          const v = evalIrExpr(reqExpr, pEnv, ownerIrArea, ownerArea, program, undefined, 0, hooks, { kind: 'bool' });
          return v.kind === 'bool' && v.value;
        } catch {
          return false;
        }
      });
    }
    for (const ensItem of lowered.ensures) {
      declaredEns.push((result, args) => {
        if (args.length !== lowered.params.length) return false;
        const eEnv = new Map<string, CanonValue>();
        for (let i = 0; i < lowered.params.length; i++) eEnv.set(lowered.params[i]!, args[i]!);
        eEnv.set(ensItem.binder, result);
        try {
          const v = evalIrExpr(ensItem.expr, eEnv, ownerIrArea, ownerArea, program, undefined, 0, hooks, { kind: 'bool' });
          return v.kind === 'bool' && v.value;
        } catch {
          return false;
        }
      });
    }
  }
  return {
    tags,
    requires: [...declaredReq, ...(found?.requires ?? [])],
    ensures: [...declaredEns, ...(found?.ensures ?? [])],
  };
}
