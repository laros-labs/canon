import type { AreaEnv, CallableEntry, ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { evalIrQuery } from '../eval/ir-query.ts';
import {
  EvalAbortError,
  formatCanonValue,
  isExternalCallAbort,
  isUnresolvedHoleAbort,
  UnresolvedHoleError,
  type CanonValue,
  type StateReaderHooks,
} from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrEffect } from '../ir/types.ts';
import { unwrapType } from '../types.ts';
import { evalActionReturnExpr, runRuntimePreEffects } from './pre-effects.ts';
import { checkValueMatchesType, cloneRuntimeState, validatePostState } from './state.ts';
import { makeStateReaderHooks, type RuntimeState, type RuntimeStepResult, type TentativeInstance } from './types.ts';

type EntityWrite = { readonly entityKind: string; readonly id: number; readonly field: string; readonly value: CanonValue };
type DestroyOp = { readonly entityKind: string; readonly id: number };
type EffectOutcome = { ok: true } | { ok: false; code: 'duplicate_write' | 'eval_error' | 'E407'; message: string };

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
        if (stateWrites.has(eff.field))
          return { ok: false, code: 'duplicate_write', message: `Duplicate write to state.${eff.field} in step.` };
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
        hooks.onTraceHit?.(`eff_if:${eff.span.start.line}:${eff.span.start.col}:${cond.value ? 'T' : 'F'}`);
        const sub = collectIrEffects(
          cond.value ? eff.thenEffects : (eff.elseEffects ?? []),
          effectEnv,
          irArea,
          area,
          program,
          hooks,
          stateWrites,
          entityWrites,
          destroys,
        );
        if (!sub.ok) return sub;
        break;
      }
      case 'block': {
        const blockEnv = new Map(effectEnv);
        for (const b of eff.bindings) {
          const val = evalIrExpr(b.value, blockEnv, irArea, area, program, undefined, 0, hooks, b.type);
          if (b.needsRefinement) {
            const valid = checkValueMatchesType(val, b.type, area, program, hooks);
            if (!valid.ok) return { ok: false, code: 'E407', message: `effect binding ${b.name}: ${valid.message}` };
          }
          blockEnv.set(b.name, val);
        }
        const sub = collectIrEffects(eff.effects, blockEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
        if (!sub.ok) return sub;
        break;
      }
      case 'for_each': {
        if (unwrapType(eff.entityType).kind !== 'entity')
          return { ok: false, code: 'eval_error', message: 'for each requires entity domain.' };
        let hit = 0;
        for (const h of hooks.instancesOf(eff.entityName, eff.entityArea)) {
          const loopEnv = new Map(effectEnv);
          loopEnv.set(eff.item, h);
          if (eff.where !== undefined) {
            const keep = evalIrExpr(eff.where, loopEnv, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
            if (keep.kind !== 'bool') return { ok: false, code: 'eval_error', message: 'for each where must be Bool.' };
            if (!keep.value) continue;
          }
          hit += 1;
          const sub = collectIrEffects(eff.effects, loopEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
          if (!sub.ok) return sub;
        }
        hooks.onTraceHit?.(`eff_for:${eff.span.start.line}:${eff.span.start.col}:${hit === 0 ? '0' : hit === 1 ? '1' : '2+'}`);
        break;
      }
      case 'for_each_in': {
        const iterVal = evalIrExpr(eff.iter, effectEnv, irArea, area, program, undefined, 0, hooks);
        if (iterVal.kind !== 'list' && iterVal.kind !== 'set') {
          return { ok: false, code: 'eval_error', message: `for each ... in expects List or Set, got ${iterVal.kind}.` };
        }
        hooks.onTraceHit?.(
          `eff_for_in:${eff.span.start.line}:${eff.span.start.col}:${iterVal.elements.length === 0 ? '0' : iterVal.elements.length === 1 ? '1' : '2+'}`,
        );
        for (const el of iterVal.elements) {
          const loopEnv = new Map(effectEnv);
          loopEnv.set(eff.item, el);
          const sub = collectIrEffects(eff.effects, loopEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
          if (!sub.ok) return sub;
        }
        break;
      }
      case 'ghost_block': {
        const sub = collectIrEffects(eff.effects, effectEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
        if (!sub.ok) return sub;
        break;
      }
      case 'hole':
        throw new UnresolvedHoleError(eff.question);
      default: {
        const _exhaustive: never = eff;
        void _exhaustive;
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
  witnesses?: ReadonlyMap<string, CanonValue>,
  callExternalFn?: StateReaderHooks['callExternalFn'],
  onTraceHit?: StateReaderHooks['onTraceHit'],
): RuntimeStepResult {
  const irArea = getOrLowerArea(area, program);
  const irAction = irArea.actions.find(a => a.name === actionEntry.name);
  if (irAction === undefined) {
    return { status: 'error', code: 'eval_error', message: `Action "${actionEntry.name}" not found in IR.` };
  }
  if (argVals.length !== irAction.params.length) {
    return {
      status: 'error',
      code: 'eval_error',
      message: `Action "${irAction.name}" expects ${irAction.params.length} args, got ${argVals.length}.`,
    };
  }

  const hooksPre = makeStateReaderHooks(preState, area, undefined, callExternalFn, undefined, onTraceHit);
  const paramEnv = new Map<string, CanonValue>();
  for (let i = 0; i < irAction.params.length; i++) {
    const p = irAction.params[i]!;
    const v = argVals[i]!;
    const pu = unwrapType(p.type);
    if (pu.kind === 'entity') {
      if (v.kind !== 'handle' || v.entityKind !== pu.name || !hooksPre.isLive(v, pu.area)) {
        return {
          status: 'disabled',
          reason: 'requires',
          detail: `Parameter "${p.name}" (${formatCanonValue(v)}) is not live in pre-state.`,
        };
      }
    } else {
      const valid = checkValueMatchesType(v, p.type, area, program, hooksPre, preState);
      if (!valid.ok)
        return { status: 'disabled', reason: 'requires', detail: `Parameter "${p.name}" violates type/refinement: ${valid.message}` };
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

    // Step 2 & 3 — Interleaved pre-effects & refusals (`let`, `create`, `create_each`, `choose`, `refuse`)
    const stepEnv = new Map(paramEnv);
    const tentativeCreates: TentativeInstance[] = [];
    const tentativeByKind = new Map<string, Map<number, Map<string, CanonValue>>>();
    const nextIdOffset = new Map<string, number>();
    const seqAllocations = new Map<string, number>();
    const nextSeq = (fieldName: string): CanonValue => {
      const baseVal = preState.state.get(fieldName);
      if (baseVal === undefined || baseVal.kind !== 'int') {
        throw new EvalAbortError(`next_seq target "state.${fieldName}" must be an Int state field.`);
      }
      const count = seqAllocations.get(fieldName) ?? 0;
      seqAllocations.set(fieldName, count + 1);
      return { kind: 'int', value: baseVal.value + BigInt(count) };
    };
    const hooksWithTentative = makeStateReaderHooks(preState, area, tentativeByKind, callExternalFn, nextSeq, onTraceHit);

    const peOutcome = runRuntimePreEffects(
      irAction.preEffects,
      stepEnv,
      irArea,
      area,
      program,
      preState,
      irAction.name,
      irAction.errorType,
      tentativeCreates,
      tentativeByKind,
      nextIdOffset,
      hooksWithTentative,
      witnesses,
    );
    if (peOutcome.kind === 'disabled') return { status: 'disabled', reason: 'requires', detail: peOutcome.detail };
    if (peOutcome.kind === 'refused') return { status: 'refused', error: peOutcome.error, nextState: preState, createdQueue: [] };
    if (peOutcome.kind === 'error') return { status: 'error', code: peOutcome.code, message: peOutcome.message };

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
    const effectRes = collectIrEffects(
      irAction.effects,
      stepEnv,
      irArea,
      area,
      program,
      hooksWithTentative,
      stateWrites,
      entityWrites,
      destroys,
    );
    if (!effectRes.ok) return { status: 'error', code: effectRes.code, message: effectRes.message };

    for (const [fieldName, count] of seqAllocations) {
      if (stateWrites.has(fieldName)) {
        return {
          status: 'error',
          code: 'duplicate_write',
          message: `Duplicate write to state.${fieldName} (combined explicit assignment and next_seq).`,
        };
      }
      const baseVal = preState.state.get(fieldName);
      if (baseVal !== undefined && baseVal.kind === 'int') {
        stateWrites.set(fieldName, { kind: 'int', value: baseVal.value + BigInt(count) });
      }
    }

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

    // Step 5 — Return (evaluated over pre-state S + step bindings, with next(...) over post-state S')
    const hooksPost = makeStateReaderHooks(nextState, area, undefined, callExternalFn, undefined, onTraceHit);
    const retVal =
      irAction.returnExpr !== undefined
        ? evalActionReturnExpr(irAction.returnExpr, stepEnv, irArea, area, program, hooksWithTentative, hooksPost, irAction.returnType)
        : ({ kind: 'unit' } as const);

    const validRet = checkValueMatchesType(retVal, irAction.returnType, area, program, hooksPost, nextState);
    if (!validRet.ok) return { status: 'error', code: 'E407', message: `return of "${irAction.name}": ${validRet.message}` };

    return {
      status: 'ok',
      value: retVal,
      nextState,
      createdQueue: tentativeCreates.map(c => ({ kind: 'handle' as const, entityKind: c.entityKind, id: c.id })),
    };
  } catch (err) {
    if (isExternalCallAbort(err))
      return { status: 'error', code: 'external_fn', message: err instanceof Error ? err.message : String(err) };
    if (isUnresolvedHoleAbort(err)) return { status: 'error', code: 'unresolved_hole', message: err.message };
    return { status: 'error', code: 'eval_error', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Executes a read-only `query` step against `state` without mutating state. */
export function stepRuntimeQuery(
  queryEntry: Extract<CallableEntry, { kind: 'query' }>,
  argVals: readonly CanonValue[],
  state: RuntimeState,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
): RuntimeStepResult {
  const ownerArea = program.areas.get(queryEntry.area) ?? area;
  const ownerIrArea = getOrLowerArea(ownerArea, program);
  const irQuery = ownerIrArea.queriesByName.get(queryEntry.name);
  if (irQuery === undefined) {
    return { status: 'error', code: 'eval_error', message: `Query "${queryEntry.name}" not found in IR.` };
  }
  const hooks = makeStateReaderHooks(state, area, undefined, callExternalFn);
  try {
    const res = evalIrQuery(irQuery, argVals, ownerIrArea, ownerArea, program, 0, hooks, evalIrExpr);
    if (res.status === 'disabled') return { status: 'disabled', reason: 'requires', detail: res.detail };
    if (res.status === 'refused') return { status: 'refused', error: res.error, nextState: state, createdQueue: [] };
    return { status: 'ok', value: res.value, nextState: state, createdQueue: [] };
  } catch (err) {
    if (isExternalCallAbort(err))
      return { status: 'error', code: 'external_fn', message: err instanceof Error ? err.message : String(err) };
    if (isUnresolvedHoleAbort(err)) return { status: 'error', code: 'unresolved_hole', message: err.message };
    return { status: 'error', code: 'eval_error', message: err instanceof Error ? err.message : String(err) };
  }
}
