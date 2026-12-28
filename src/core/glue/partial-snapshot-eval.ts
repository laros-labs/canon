/**
 * Pure Core demand-driven partial-snapshot evaluator for Canon store actions and queries.
 *
 * Reuses Canon's existing Core IR evaluator (`runRuntimeAction`, `stepRuntimeQuery`)
 * with a suspending `StateReaderHooks` layer over `SnapshotEnvelope.loadedSlices`.
 * Zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { bindAndCheckIrParams, evalIrQuery } from '../eval/ir-query.ts';
import { EvalAbortError, formatCanonValue, UnresolvedHoleError, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrEffect } from '../ir/types.ts';
import { evalActionReturnExpr, runRuntimePreEffects } from '../runtime/pre-effects.ts';
import { checkValueMatchesType, cloneRuntimeState, validatePostState } from '../runtime/state.ts';
import type { RuntimeEntityPool, RuntimeState, TentativeInstance } from '../runtime/types.ts';
import { unwrapType } from '../types.ts';
import {
  canonicalTicketId,
  canonicalizeAndDedupTickets,
  decodeWireValue,
  encodeWireValue,
  isSliceLoaded,
  sliceProvesAbsence,
  validateSnapshotEnvelope,
  wireKeyId,
  type LoadedSlice,
  type MutationBatch,
  type MutationOp,
  type ReadTicket,
  type SnapshotEnvelope,
  type TurnResult,
  type WireRow,
} from './snapshot-protocol.ts';

class NeedReadSuspension extends Error {
  readonly ticket: ReadTicket;
  constructor(ticket: ReadTicket) {
    super(`Need read slice: ${canonicalTicketId(ticket)}`);
    this.name = 'NeedReadSuspension';
    this.ticket = ticket;
  }
}

export interface PartialEvalOptions {
  readonly faultUnloadedAsEmpty?: boolean;
  readonly faultLeakProvisionalBatch?: boolean;
  readonly faultDropWrite?: boolean;
  readonly ghostFields?: ReadonlySet<string>;
}

interface LoadedIndex {
  readonly byId: Map<string, LoadedSlice>;
  readonly stateFields: Map<string, { value: CanonValue; version: number }>;
  readonly listAllByEntity: Map<string, { loaded: boolean; truncated: boolean; rows: Map<number, WireRow> }>;
  readonly rowsByHandle: Map<string, Map<number, WireRow>>;
  readonly entityKeyField: Map<string, string>;
  readonly entityHandleToKeyId: Map<string, Map<number, { keyId: string; key: WireRow['key']; version: number }>>;
}

function buildLoadedIndex(area: AreaEnv, envelope: SnapshotEnvelope): LoadedIndex {
  const byId = new Map<string, LoadedSlice>();
  const stateFields = new Map<string, { value: CanonValue; version: number }>();
  const listAllByEntity = new Map<string, { loaded: boolean; truncated: boolean; rows: Map<number, WireRow> }>();
  const rowsByHandle = new Map<string, Map<number, WireRow>>();
  const entityKeyField = new Map<string, string>();
  const entityHandleToKeyId = new Map<string, Map<number, { keyId: string; key: WireRow['key']; version: number }>>();

  for (const t of area.types.values()) {
    const u = unwrapType(t.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) entityKeyField.set(u.name, u.keyField);
  }

  for (const slice of envelope.loadedSlices) {
    if (!isSliceLoaded(slice.loadState)) continue;
    byId.set(canonicalTicketId(slice.ticket), slice);
    const t = slice.ticket;
    if (t.kind === 'ticket_state_field' && slice.stateValue !== undefined) {
      stateFields.set(`${t.area}::${t.field}`, { value: decodeWireValue(slice.stateValue), version: slice.stateVersion ?? 1 });
    } else if (t.kind === 'ticket_list_all') {
      const eKey = `${t.area}::${t.entity}`;
      const rows = new Map<number, WireRow>();
      for (const r of slice.rows) rows.set(r.handleId, r);
      listAllByEntity.set(eKey, { loaded: true, truncated: slice.truncated === true, rows });
      let hMap = rowsByHandle.get(eKey);
      if (hMap === undefined) {
        hMap = new Map();
        rowsByHandle.set(eKey, hMap);
      }
      let metaMap = entityHandleToKeyId.get(t.entity);
      if (metaMap === undefined) {
        metaMap = new Map();
        entityHandleToKeyId.set(t.entity, metaMap);
      }
      for (const r of slice.rows) {
        hMap.set(r.handleId, r);
        metaMap.set(r.handleId, { keyId: r.keyId, key: r.key, version: r.rowVersion });
      }
    } else if (t.kind === 'ticket_get_by_key' || t.kind === 'ticket_index_query') {
      const eKey = `${t.area}::${t.entity}`;
      let hMap = rowsByHandle.get(eKey);
      if (hMap === undefined) {
        hMap = new Map();
        rowsByHandle.set(eKey, hMap);
      }
      let metaMap = entityHandleToKeyId.get(t.entity);
      if (metaMap === undefined) {
        metaMap = new Map();
        entityHandleToKeyId.set(t.entity, metaMap);
      }
      for (const r of slice.rows) {
        hMap.set(r.handleId, r);
        metaMap.set(r.handleId, { keyId: r.keyId, key: r.key, version: r.rowVersion });
      }
    }
  }

  return { byId, stateFields, listAllByEntity, rowsByHandle, entityKeyField, entityHandleToKeyId };
}

function collectGhostFieldNames(area: AreaEnv): ReadonlySet<string> {
  const ghost = new Set<string>();
  for (const t of area.types.values()) {
    const u = unwrapType(t.semType);
    if (u.kind !== 'entity' || t.area !== area.areaName) continue;
    for (const [fname, fInfo] of u.fields) {
      if (fInfo.isGhost === true) ghost.add(fname);
    }
  }
  return ghost;
}

function buildPartialRuntimeState(area: AreaEnv, program: ProgramEnv, index: LoadedIndex): RuntimeState {
  const entities = new Map<string, RuntimeEntityPool>();
  for (const t of area.types.values()) {
    const u = unwrapType(t.semType);
    if (u.kind !== 'entity' || t.area !== area.areaName) continue;
    const bound = t.decl.kind === 'EntityDecl' && t.decl.bound !== undefined ? Math.max(1, Number(t.decl.bound.value)) : 1000;
    const live = new Map<number, Map<string, CanonValue>>();
    let maxId = 0;
    const hMap = index.rowsByHandle.get(`${area.areaName}::${u.name}`);
    if (hMap !== undefined) {
      for (const [id, row] of hMap) {
        const fields = new Map<string, CanonValue>();
        for (const [fname, fval] of row.fields) fields.set(fname, decodeWireValue(fval));
        // Populate absent ghost fields only in memory so Core post-state checks succeed;
        // ghost fields are always stripped from outgoing MutationBatch ops and envelopes.
        for (const [fname, fInfo] of u.fields) {
          if (fInfo.isGhost === true && !fields.has(fname)) {
            const placeholder = defaultPlaceholderValue(fInfo.type, area, program);
            if (placeholder !== null) fields.set(fname, placeholder);
          }
        }
        live.set(id, fields);
        if (id > maxId) maxId = id;
      }
    }
    entities.set(u.name, { bound, nextId: maxId + 1, live });
  }
  const stateMap = new Map<string, CanonValue>();
  for (const sf of area.stateFields.values()) {
    const entry = index.stateFields.get(`${area.areaName}::${sf.name}`);
    if (entry !== undefined) stateMap.set(sf.name, entry.value);
    else if (sf.isGhost === true) {
      const placeholder = defaultPlaceholderValue(sf.type, area, program);
      if (placeholder !== null) stateMap.set(sf.name, placeholder);
    }
  }
  return { atoms: new Map(), atomFields: new Map(), entities, state: stateMap };
}

function makeSuspendingHooks(
  area: AreaEnv,
  state: RuntimeState,
  index: LoadedIndex,
  tentative: ReadonlyMap<string, Map<number, Map<string, CanonValue>>> | undefined,
  suppliedExterns: ReadonlyMap<string, CanonValue>,
  nextSeq: StateReaderHooks['nextSeq'] | undefined,
  opts: PartialEvalOptions,
): StateReaderHooks {
  const faultEmpty = opts.faultUnloadedAsEmpty === true;
  const resolveArea = (explicit?: string) => explicit ?? area.areaName;

  const ensureListLoaded = (entityName: string, explicitArea?: string): Map<number, WireRow> | null => {
    const targetArea = resolveArea(explicitArea);
    const eKey = `${targetArea}::${entityName}`;
    const entry = index.listAllByEntity.get(eKey);
    if (entry !== undefined && entry.loaded && !entry.truncated) return entry.rows;
    if (faultEmpty) return new Map();
    throw new NeedReadSuspension({ kind: 'ticket_list_all', area: targetArea, entity: entityName });
  };

  return {
    readStateField: (fieldName, explicitArea) => {
      const targetArea = resolveArea(explicitArea);
      const entry = index.stateFields.get(`${targetArea}::${fieldName}`);
      if (entry === undefined) {
        if (faultEmpty) return { kind: 'int', value: 0n };
        throw new NeedReadSuspension({ kind: 'ticket_state_field', area: targetArea, field: fieldName });
      }
      return entry.value;
    },
    readEntityField: (handle, fieldName, explicitArea) => {
      const targetArea = resolveArea(explicitArea);
      const tentFields = tentative?.get(handle.entityKind)?.get(handle.id);
      if (tentFields !== undefined) {
        const v = tentFields.get(fieldName);
        if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on tentative ${handle.entityKind}#${handle.id}.`);
        return v;
      }
      const row = index.rowsByHandle.get(`${targetArea}::${handle.entityKind}`)?.get(handle.id);
      if (row === undefined) {
        ensureListLoaded(handle.entityKind, targetArea);
        throw new EvalAbortError(`Entity ${handle.entityKind}#${handle.id} is not live.`);
      }
      const liveFields = state.entities.get(handle.entityKind)?.live.get(handle.id);
      const v = liveFields?.get(fieldName);
      if (v === undefined) throw new EvalAbortError(`Missing field "${fieldName}" on ${handle.entityKind}#${handle.id}.`);
      return v;
    },
    instancesOf: (typeName, explicitArea) => {
      const targetArea = resolveArea(explicitArea);
      const rows = ensureListLoaded(typeName, targetArea)!;
      const ids = [...rows.keys()].sort((a, b) => a - b);
      return ids.map(id => ({ kind: 'handle' as const, entityKind: typeName, id }));
    },
    isLive: (handle, explicitArea) => {
      const targetArea = resolveArea(explicitArea);
      if (tentative?.get(handle.entityKind)?.has(handle.id)) return true;
      const row = index.rowsByHandle.get(`${targetArea}::${handle.entityKind}`)?.get(handle.id);
      if (row !== undefined) return true;
      const listEntry = index.listAllByEntity.get(`${targetArea}::${handle.entityKind}`);
      if (listEntry !== undefined && listEntry.loaded && !listEntry.truncated) return false;
      if (faultEmpty) return false;
      throw new NeedReadSuspension({ kind: 'ticket_list_all', area: targetArea, entity: handle.entityKind });
    },
    callExternalFn: (extArea, fnName, args) => {
      const key = `${extArea}::${fnName}`;
      const hit = suppliedExterns.get(key);
      if (hit !== undefined) return hit;
      throw new EvalAbortError(`Extern "${key}" (${args.length} args) has no supplied value for snapshot step.`);
    },
    ...(nextSeq !== undefined ? { nextSeq } : {}),
  };
}

function collectEffectWrites(
  effects: readonly IrEffect[],
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  hooks: StateReaderHooks,
  stateWrites: Map<string, CanonValue>,
  entityWrites: Map<string, { entityKind: string; id: number; field: string; value: CanonValue }>,
  destroys: { entityKind: string; id: number }[],
): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state':
        stateWrites.set(eff.field, evalIrExpr(eff.value, env, irArea, area, program, undefined, 0, hooks, eff.fieldType));
        break;
      case 'assign_entity': {
        const targetVal = env.get(eff.targetVar);
        if (targetVal === undefined || targetVal.kind !== 'handle') {
          throw new EvalAbortError(`Assign target "${eff.targetVar}" is not an entity handle.`);
        }
        entityWrites.set(`${targetVal.entityKind}#${targetVal.id}.${eff.field}`, {
          entityKind: targetVal.entityKind,
          id: targetVal.id,
          field: eff.field,
          value: evalIrExpr(eff.value, env, irArea, area, program, undefined, 0, hooks, eff.fieldType),
        });
        break;
      }
      case 'destroy': {
        const targetVal = env.get(eff.targetVar);
        if (targetVal === undefined || targetVal.kind !== 'handle') {
          throw new EvalAbortError(`Destroy target "${eff.targetVar}" is not an entity handle.`);
        }
        destroys.push({ entityKind: targetVal.entityKind, id: targetVal.id });
        break;
      }
      case 'if': {
        const cond = evalIrExpr(eff.condition, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
        if (cond.kind !== 'bool') throw new EvalAbortError('Effect if condition must be Bool.');
        collectEffectWrites(
          cond.value ? eff.thenEffects : (eff.elseEffects ?? []),
          env,
          irArea,
          area,
          program,
          hooks,
          stateWrites,
          entityWrites,
          destroys,
        );
        break;
      }
      case 'block': {
        const blockEnv = new Map(env);
        for (const b of eff.bindings) {
          blockEnv.set(b.name, evalIrExpr(b.value, blockEnv, irArea, area, program, undefined, 0, hooks, b.type));
        }
        collectEffectWrites(eff.effects, blockEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
        break;
      }
      case 'for_each': {
        for (const h of hooks.instancesOf(eff.entityName, eff.entityArea)) {
          const loopEnv = new Map(env);
          loopEnv.set(eff.item, h);
          if (eff.where !== undefined) {
            const keep = evalIrExpr(eff.where, loopEnv, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
            if (keep.kind !== 'bool' || !keep.value) continue;
          }
          collectEffectWrites(eff.effects, loopEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
        }
        break;
      }
      case 'for_each_in': {
        const iterVal = evalIrExpr(eff.iter, env, irArea, area, program, undefined, 0, hooks);
        if (iterVal.kind !== 'list' && iterVal.kind !== 'set') {
          throw new EvalAbortError(`for each ... in expects List or Set, got ${iterVal.kind}.`);
        }
        for (const el of iterVal.elements) {
          const loopEnv = new Map(env);
          loopEnv.set(eff.item, el);
          collectEffectWrites(eff.effects, loopEnv, irArea, area, program, hooks, stateWrites, entityWrites, destroys);
        }
        break;
      }
      case 'ghost_block':
        break;
      case 'hole':
        throw new UnresolvedHoleError(eff.question);
    }
  }
}

/** Evaluates one demand-driven turn of a Canon store action or query over a partial `SnapshotEnvelope`. */
export function evaluatePartialSnapshotTurn(
  program: ProgramEnv,
  areaName: string,
  rawEnvelope: SnapshotEnvelope,
  opts: PartialEvalOptions = {},
): TurnResult {
  let envelope: SnapshotEnvelope;
  try {
    envelope = validateSnapshotEnvelope(rawEnvelope, opts.ghostFields);
  } catch (err) {
    return { kind: 'protocol_failure', code: 'E828', message: err instanceof Error ? err.message : String(err) };
  }
  const area = program.areas.get(areaName);
  if (area === undefined) {
    return { kind: 'protocol_failure', code: 'E828', message: `Unknown area "${areaName}".` };
  }
  const irArea = getOrLowerArea(area, program);
  const index = buildLoadedIndex(area, envelope);
  const preState = buildPartialRuntimeState(area, program, index);
  const suppliedExterns = new Map<string, CanonValue>();
  for (const s of envelope.suppliedExterns) suppliedExterns.set(s.externKey, decodeWireValue(s.result));

  let argVals: CanonValue[];
  try {
    argVals = envelope.args.map(decodeWireValue);
  } catch (err) {
    return { kind: 'protocol_failure', code: 'E828', message: `Malformed args: ${err instanceof Error ? err.message : String(err)}` };
  }

  const emptyBatch: MutationBatch = { schemaDigest: envelope.schemaDigest, attemptId: envelope.attemptId, ops: [] };
  const callable = area.callables.get(envelope.operation);
  if (callable === undefined) {
    return { kind: 'protocol_failure', code: 'E828', message: `Unknown operation "${areaName}::${envelope.operation}".` };
  }

  const suspend = (ticket: ReadTicket): TurnResult => {
    const tickets = canonicalizeAndDedupTickets([ticket]);
    if (opts.faultLeakProvisionalBatch === true) {
      return {
        kind: 'done',
        outcome: { status: 'ok', value: { t: 'unit' } },
        batch: {
          schemaDigest: envelope.schemaDigest,
          attemptId: envelope.attemptId,
          ops: [{ op: 'set_state', area: areaName, field: '__provisional_leak__', value: { t: 'bool', v: true } }],
        },
      };
    }
    return { kind: 'need_reads', tickets };
  };

  if (callable.kind === 'query') {
    const irQuery = irArea.queriesByName.get(callable.name);
    if (irQuery === undefined) return { kind: 'protocol_failure', code: 'E828', message: `Query "${callable.name}" not found in IR.` };
    const hooks = makeSuspendingHooks(area, preState, index, undefined, suppliedExterns, undefined, opts);
    try {
      const res = evalIrQuery(irQuery, argVals, irArea, area, program, 0, hooks, evalIrExpr);
      if (res.status === 'disabled') {
        return { kind: 'done', outcome: { status: 'disabled', reason: 'requires', detail: res.detail }, batch: emptyBatch };
      }
      if (res.status === 'refused') {
        return { kind: 'done', outcome: { status: 'refused', error: encodeWireValue(res.error) }, batch: emptyBatch };
      }
      return { kind: 'done', outcome: { status: 'ok', value: encodeWireValue(res.value) }, batch: emptyBatch };
    } catch (err) {
      if (err instanceof NeedReadSuspension) return suspend(err.ticket);
      return { kind: 'protocol_failure', code: 'E828', message: err instanceof Error ? err.message : String(err) };
    }
  }

  if (callable.kind !== 'action') {
    return { kind: 'protocol_failure', code: 'E828', message: `Operation "${envelope.operation}" is not an action or query.` };
  }

  const irAction = irArea.actions.find(a => a.name === callable.name);
  if (irAction === undefined) return { kind: 'protocol_failure', code: 'E828', message: `Action "${callable.name}" not found in IR.` };
  if (argVals.length !== irAction.params.length) {
    return { kind: 'protocol_failure', code: 'E828', message: `Expected ${irAction.params.length} args, got ${argVals.length}.` };
  }

  const hooksPre = makeSuspendingHooks(area, preState, index, undefined, suppliedExterns, undefined, opts);
  try {
    const bound = bindAndCheckIrParams(
      irAction.params,
      argVals,
      hooksPre,
      (v, t) => checkValueMatchesType(v, t, area, program, hooksPre, preState),
      (p, v) => `Parameter "${p}" (${formatCanonValue(v)}) is not live.`,
      (p, msg) => `Parameter "${p}": ${msg}`,
    );
    if (!bound.ok) {
      return { kind: 'done', outcome: { status: 'disabled', reason: 'requires', detail: bound.detail }, batch: emptyBatch };
    }
    const paramEnv = bound.env;
    for (const req of irAction.requires) {
      const ok = evalIrExpr(req, paramEnv, irArea, area, program, undefined, 0, hooksPre, { kind: 'bool' });
      if (ok.kind !== 'bool' || !ok.value) {
        return {
          kind: 'done',
          outcome: { status: 'disabled', reason: 'requires', detail: `Precondition failed in "${irAction.name}".` },
          batch: emptyBatch,
        };
      }
    }

    const stepEnv = new Map(paramEnv);
    const tentativeCreates: TentativeInstance[] = [];
    const tentativeByKind = new Map<string, Map<number, Map<string, CanonValue>>>();
    const nextIdOffset = new Map<string, number>();
    const seqAllocations = new Map<string, number>();
    const nextSeq = (fieldName: string): CanonValue => {
      const entry = index.stateFields.get(`${areaName}::${fieldName}`);
      if (entry === undefined) throw new NeedReadSuspension({ kind: 'ticket_state_field', area: areaName, field: fieldName });
      if (entry.value.kind !== 'int') throw new EvalAbortError(`next_seq target "state.${fieldName}" must be Int.`);
      const count = seqAllocations.get(fieldName) ?? 0;
      seqAllocations.set(fieldName, count + 1);
      return { kind: 'int', value: entry.value.value + BigInt(count) };
    };
    const hooksWithTentative = makeSuspendingHooks(area, preState, index, tentativeByKind, suppliedExterns, nextSeq, opts);

    const pe = runRuntimePreEffects(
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
    );
    if (pe.kind === 'disabled') {
      return { kind: 'done', outcome: { status: 'disabled', reason: 'requires', detail: pe.detail }, batch: emptyBatch };
    }
    if (pe.kind === 'refused') {
      return { kind: 'done', outcome: { status: 'refused', error: encodeWireValue(pe.error) }, batch: emptyBatch };
    }
    if (pe.kind === 'error') {
      return { kind: 'protocol_failure', code: pe.code, message: pe.message };
    }

    const stateWrites = new Map<string, CanonValue>();
    const entityWrites = new Map<string, { entityKind: string; id: number; field: string; value: CanonValue }>();
    const destroys: { entityKind: string; id: number }[] = [];
    collectEffectWrites(irAction.effects, stepEnv, irArea, area, program, hooksWithTentative, stateWrites, entityWrites, destroys);

    for (const [fieldName, count] of seqAllocations) {
      const base = preState.state.get(fieldName);
      if (base !== undefined && base.kind === 'int') {
        stateWrites.set(fieldName, { kind: 'int', value: base.value + BigInt(count) });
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
    if (!postValid.ok) return { kind: 'protocol_failure', code: 'E407', message: postValid.message };

    const hooksPost = makeSuspendingHooks(area, nextState, index, undefined, suppliedExterns, undefined, opts);
    const retVal =
      irAction.returnExpr !== undefined
        ? evalActionReturnExpr(irAction.returnExpr, stepEnv, irArea, area, program, hooksWithTentative, hooksPost, irAction.returnType)
        : ({ kind: 'unit' } as const);

    const ops: MutationOp[] = [];
    for (const [field, val] of stateWrites) {
      ops.push({ op: 'set_state', area: areaName, field, value: encodeWireValue(val) });
    }
    const touchedEntities = new Set<string>();
    for (const inst of tentativeCreates) touchedEntities.add(`${inst.entityKind}#${inst.id}`);
    for (const w of entityWrites.values()) touchedEntities.add(`${w.entityKind}#${w.id}`);
    const ghostFieldNames = collectGhostFieldNames(area);
    for (const ref of touchedEntities) {
      const [entityKind, idStr] = ref.split('#');
      const id = Number(idStr);
      const rowFields = nextState.entities.get(entityKind!)?.live.get(id);
      if (rowFields === undefined) continue;
      const keyField = index.entityKeyField.get(entityKind!) ?? 'id';
      const existingMeta = index.entityHandleToKeyId.get(entityKind!)?.get(id);
      const rawKeyVal = rowFields.get(keyField);
      const keyWire = existingMeta?.key ?? (rawKeyVal !== undefined ? encodeWireValue(rawKeyVal) : { t: 'int' as const, v: String(id) });
      const keyId = existingMeta?.keyId ?? wireKeyId(keyWire);
      const encodedFields = [...rowFields.entries()]
        .filter(([fname]) => !opts.ghostFields?.has(fname) && !ghostFieldNames.has(fname))
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([fname, fval]) => [fname, encodeWireValue(fval)] as const);
      ops.push({
        op: 'upsert_row',
        area: areaName,
        entity: entityKind!,
        keyId,
        handleId: id,
        key: keyWire,
        fields: encodedFields,
        ...(existingMeta !== undefined ? { expectedVersion: existingMeta.version } : {}),
      });
    }
    for (const d of destroys) {
      const existingMeta = index.entityHandleToKeyId.get(d.entityKind)?.get(d.id);
      if (existingMeta !== undefined) {
        ops.push({
          op: 'delete_row',
          area: areaName,
          entity: d.entityKind,
          keyId: existingMeta.keyId,
          expectedVersion: existingMeta.version,
        });
      }
    }

    const finalOps = opts.faultDropWrite === true && ops.length > 0 ? ops.slice(0, ops.length - 1) : ops;
    return {
      kind: 'done',
      outcome: {
        status: 'ok',
        value: encodeWireValue(retVal),
        createdHandles: tentativeCreates.map(c => encodeWireValue({ kind: 'handle', entityKind: c.entityKind, id: c.id })),
      },
      batch: { schemaDigest: envelope.schemaDigest, attemptId: envelope.attemptId, ops: finalOps },
    };
  } catch (err) {
    if (err instanceof NeedReadSuspension) return suspend(err.ticket);
    return { kind: 'protocol_failure', code: 'E828', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Convenience helper checking whether a loaded slice proves absence (non-truncated empty or missing row). */
export function doesSliceProveAbsence(slice: LoadedSlice | undefined): boolean {
  if (slice === undefined) return false;
  return sliceProvesAbsence(slice.loadState, slice.truncated === true);
}
