import type { AreaEnv, CallableEntry, ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, isExternalCallAbort, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrEffect } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import { checkValueMatchesType, cloneRuntimeState, evalIrCreateExpr, validatePostState } from './state.ts';
import { makeStateReaderHooks, type RuntimeState, type RuntimeStepResult, type TentativeInstance } from './types.ts';

type EntityWrite = { readonly entityKind: string; readonly id: number; readonly field: string; readonly value: CanonValue };
type DestroyOp = { readonly entityKind: string; readonly id: number };
type EffectOutcome = { ok: true } | { ok: false; code: 'duplicate_write' | 'eval_error'; message: string };

function collectIrEffects(
  effects: readonly IrEffect[],
  effectEnv: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooks: StateReaderHooks,
  stateWrites: Map<string, CanonValue>,
  entityWrites: Map<string, EntityWrite>,
  destroys: DestroyOp[],
): EffectOutcome {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state': {
        if (!area.stateFields.has(eff.field)) return { ok: false, code: 'eval_error', message: `Unknown state field "${eff.field}".` };
        if (stateWrites.has(eff.field)) return { ok: false, code: 'duplicate_write', message: `Duplicate write to state.${eff.field} in step.` };
        stateWrites.set(eff.field, evalIrExpr(eff.value, effectEnv, irArea, area, program, undefined, 0, hooks, eff.fieldType));
        break;
      }
      case 'assign_entity': {
        const targetVal = effectEnv.get(eff.targetVar);
        if (targetVal === undefined || targetVal.kind !== 'handle') {
          return { ok: false, code: 'eval_error', message: `Assign target "${eff.targetVar}" is not an entity handle.` };
        }
        const locKey = `${targetVal.entityKind}#${targetVal.id}.${eff.field}`;
        if (entityWrites.has(locKey)) return { ok: false, code: 'duplicate_write', message: `Duplicate write to ${locKey} in step.` };
        entityWrites.set(locKey, {
          entityKind: targetVal.entityKind,
          id: targetVal.id,
          field: eff.field,
          value: evalIrExpr(eff.value, effectEnv, irArea, area, program, undefined, 0, hooks, eff.fieldType),
        });
        break;
      }
      case 'destroy': {
        const targetVal = effectEnv.get(eff.targetVar);
        if (targetVal === undefined || targetVal.kind !== 'handle') {
          return { ok: false, code: 'eval_error', message: `Destroy target "${eff.targetVar}" is not an entity handle.` };
        }
        destroys.push({ entityKind: targetVal.entityKind, id: targetVal.id });
        break;
      }
      case 'if': {
        const cond = evalIrExpr(eff.condition, effectEnv, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
        if (cond.kind !== 'bool') return { ok: false, code: 'eval_error', message: 'Effect if condition must be Bool.' };
        const sub = collectIrEffects(
          cond.value ? eff.thenEffects : (eff.elseEffects ?? []),
          effectEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys,
        );
        if (!sub.ok) return sub;
        break;
      }
      case 'for_each': {
        if (unwrapType(eff.entityType).kind !== 'entity') return { ok: false, code: 'eval_error', message: 'for each requires entity domain.' };
        for (const h of hooks.instancesOf(eff.entityName)) {
          const loopEnv = new Map(effectEnv);
          loopEnv.set(eff.item, h);
          if (eff.where !== undefined) {
            const keep = evalIrExpr(eff.where, loopEnv, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
            if (keep.kind !== 'bool') return { ok: false, code: 'eval_error', message: 'for each where must be Bool.' };
            if (!keep.value) continue;
          }
          const sub = collectIrEffects(eff.effects, loopEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
          if (!sub.ok) return sub;
        }
        break;
      }
    }
  }
  return { ok: true };
}

/**
 * Executes an `action` step against `preState` using lowered Core IR (`IrAction`)
 * in exact §6.1 step order (`requires` -> `lets` -> `refuses` -> capacity/effects -> `return`).
 */
export function runRuntimeAction(
  actionEntry: Extract<CallableEntry, { kind: 'action' }>,
  argVals: readonly CanonValue[],
  preState: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
): RuntimeStepResult {
  const irArea = getOrLowerArea(area, program);
  const irAction = irArea.actions.find((a) => a.name === actionEntry.name);
  if (irAction === undefined) {
    return { status: 'error', code: 'eval_error', message: `Action "${actionEntry.name}" not found in IR.` };
  }
  if (argVals.length !== irAction.params.length) {
    return { status: 'error', code: 'eval_error', message: `Action "${irAction.name}" expects ${irAction.params.length} args, got ${argVals.length}.` };
  }

  const hooksPre = makeStateReaderHooks(preState, area);
  const paramEnv = new Map<string, CanonValue>();
  for (let i = 0; i < irAction.params.length; i++) {
    const p = irAction.params[i]!;
    const v = argVals[i]!;
    const pu = unwrapType(p.type);
    if (pu.kind === 'entity') {
      if (v.kind !== 'handle' || v.entityKind !== pu.name || !(preState.entities.get(pu.name)?.live.has(v.id) ?? false)) {
        return { status: 'disabled', reason: 'requires', detail: `Parameter "${p.name}" (${formatCanonValue(v)}) is not live in pre-state.` };
      }
    } else {
      const valid = checkValueMatchesType(v, p.type, area, program, hooksPre, preState);
      if (!valid.ok) return { status: 'disabled', reason: 'requires', detail: `Parameter "${p.name}" violates type/refinement: ${valid.message}` };
    }
    paramEnv.set(p.name, v);
  }

  try {
    // Step 1 — Preconditions (requires)
    for (const req of irAction.requires) {
      const res = evalIrExpr(req, paramEnv, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
      if (res.kind !== 'bool') return { status: 'error', code: 'eval_error', message: 'requires clause did not evaluate to Bool.' };
      if (!res.value) return { status: 'disabled', reason: 'requires', detail: `Precondition failed in action "${irAction.name}".` };
    }

    // Step 2 — Local bindings & tentative allocations (let / create)
    const stepEnv = new Map(paramEnv);
    const tentativeCreates: TentativeInstance[] = [];
    const tentativeByKind = new Map<string, Map<number, Map<string, CanonValue>>>();
    const nextIdOffset = new Map<string, number>();
    const hooksWithTentative = makeStateReaderHooks(preState, area, tentativeByKind);

    for (const letStmt of irAction.lets) {
      if (letStmt.kind === 'create') {
        const created = evalIrCreateExpr(
          letStmt.entityName, letStmt.fields, letStmt.span, nextIdOffset, stepEnv, irArea, area, program, preState, hooksWithTentative,
        );
        if ('error' in created) return { status: 'error', code: 'eval_error', message: created.error };
        const inst = created.instance;
        tentativeCreates.push(inst);
        let kindMap = tentativeByKind.get(inst.entityKind);
        if (kindMap === undefined) {
          kindMap = new Map();
          tentativeByKind.set(inst.entityKind, kindMap);
        }
        kindMap.set(inst.id, inst.fields);
        stepEnv.set(letStmt.name, { kind: 'handle', entityKind: inst.entityKind, id: inst.id });
      } else {
        const val = evalIrExpr(letStmt.value, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, letStmt.declaredType);
        if (letStmt.declaredType !== undefined) {
          const validLet = checkValueMatchesType(val, letStmt.declaredType, area, program, hooksWithTentative, preState);
          if (!validLet.ok) return { status: 'error', code: 'E407', message: `let ${letStmt.name}: ${validLet.message}` };
        }
        stepEnv.set(letStmt.name, val);
      }
    }

    // Step 3 — Domain refusals (refuse when) — discards tentative creates even if pool is full
    for (const ref of irAction.refuses) {
      const cond = evalIrExpr(ref.condition, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, { kind: 'bool' });
      if (cond.kind !== 'bool') return { status: 'error', code: 'eval_error', message: 'refuse when guard did not evaluate to Bool.' };
      if (cond.value) {
        const errVal = evalIrExpr(ref.errorExpr, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, irAction.errorType);
        const validErr = checkValueMatchesType(errVal, irAction.errorType, area, program, hooksWithTentative, preState);
        if (!validErr.ok) return { status: 'error', code: 'E407', message: `refusal of "${irAction.name}": ${validErr.message}` };
        return { status: 'refused', error: errVal, nextState: preState, createdQueue: [] };
      }
    }

    // Step 4 — Pool-capacity guard, simultaneous effects & implicit frame
    const createCounts = new Map<string, number>();
    for (const inst of tentativeCreates) createCounts.set(inst.entityKind, (createCounts.get(inst.entityKind) ?? 0) + 1);
    for (const [entKind, k] of createCounts) {
      const pool = preState.entities.get(entKind);
      if (pool !== undefined && pool.live.size + k > pool.bound) {
        return {
          status: 'disabled',
          reason: 'bound',
          detail: `Creating ${k} ${entKind}(s) would exceed bound ${pool.bound} (live: ${pool.live.size}).`,
        };
      }
    }

    const stateWrites = new Map<string, CanonValue>();
    const entityWrites = new Map<string, EntityWrite>();
    const destroys: DestroyOp[] = [];
    const effectRes = collectIrEffects(irAction.effects, stepEnv, irArea, area, program, hooksWithTentative, stateWrites, entityWrites, destroys);
    if (!effectRes.ok) return { status: 'error', code: effectRes.code, message: effectRes.message };

    const nextState = cloneRuntimeState(preState);
    for (const [k, v] of stateWrites) nextState.state.set(k, v);
    for (const inst of tentativeCreates) {
      const pool = nextState.entities.get(inst.entityKind);
      if (pool !== undefined) {
        pool.live.set(inst.id, new Map(inst.fields));
        if (inst.id >= pool.nextId) pool.nextId = inst.id + 1;
      }
    }
    for (const w of entityWrites.values()) nextState.entities.get(w.entityKind)?.live.get(w.id)?.set(w.field, w.value);
    for (const d of destroys) nextState.entities.get(d.entityKind)?.live.delete(d.id);

    const postValid = validatePostState(nextState, area, program);
    if (!postValid.ok) return { status: 'error', code: 'E407', message: postValid.message };

    // Step 5 — Return (evaluated over pre-state S + step let bindings)
    const retVal = irAction.returnExpr !== undefined
      ? evalIrExpr(irAction.returnExpr, stepEnv, irArea, area, program, undefined, 0, hooksWithTentative, irAction.returnType)
      : ({ kind: 'unit' } as const);

    const hooksPost = makeStateReaderHooks(nextState, area);
    const validRet = checkValueMatchesType(retVal, irAction.returnType, area, program, hooksPost, nextState);
    if (!validRet.ok) return { status: 'error', code: 'E407', message: `return of "${irAction.name}": ${validRet.message}` };

    return {
      status: 'ok',
      value: retVal,
      nextState,
      createdQueue: tentativeCreates.map((c) => ({ kind: 'handle' as const, entityKind: c.entityKind, id: c.id })),
    };
  } catch (err) {
    if (isExternalCallAbort(err)) return { status: 'error', code: 'external_fn', message: err instanceof Error ? err.message : String(err) };
    return { status: 'error', code: 'eval_error', message: err instanceof Error ? err.message : String(err) };
  }
}
