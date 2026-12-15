import { AdapterDiagnosticError, type EntityHandle, type StepHandles } from '../../core/adapter.ts';
import type { ActionCallLike, AnySpecAdapter, OracleStateLike, QueryCallLike } from '../../core/adapter-step.ts';
import type { CodecOptions } from '../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { unwrapType, type SemType } from '../../core/types.ts';
import { oracleToWireValue, wireToOracleValue } from './adapter-codec-values.ts';

export { oracleToWireValue, wireToOracleValue } from './adapter-codec-values.ts';

function handleRecordType(area: AreaEnv, kind: string): SemType | undefined {
  const sem = area.types.get(kind)?.semType;
  if (sem === undefined) return undefined;
  const u = unwrapType(sem);
  if (u.kind === 'atom') return { kind: 'record', fields: u.fields };
  if (u.kind !== 'entity') return undefined;
  const fields = new Map<string, SemType>();
  for (const [fn, ef] of u.fields) fields.set(fn, ef.type);
  return { kind: 'record', fields };
}

function marshalHandleFieldMap(
  pools: Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>>,
  area: AreaEnv,
  opts: CodecOptions,
  program: ProgramEnv,
  prefix: 'entities' | 'atomFields',
): Readonly<Record<string, ReadonlyMap<EntityHandle, unknown>>> {
  const out: Record<string, ReadonlyMap<EntityHandle, unknown>> = {};
  for (const [kind, pool] of Object.entries(pools)) {
    const recType = handleRecordType(area, kind);
    const mapped = new Map<EntityHandle, unknown>();
    for (const [h, rec] of pool.entries()) {
      mapped.set(
        h,
        recType !== undefined ? oracleToWireValue(rec, recType, opts, program, `${prefix}.${kind}[${h}]`) : rec,
      );
    }
    out[kind] = mapped;
  }
  return out;
}

function marshalStateRecord(
  stateRec: Readonly<Record<string, unknown>>,
  area: AreaEnv,
  opts: CodecOptions,
  program: ProgramEnv,
): Readonly<Record<string, unknown>> {
  const irArea = getOrLowerArea(area, program);
  const fieldTypes = new Map(irArea.stateFields.map((f) => [f.name, f.type]));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(stateRec)) {
    const ft = fieldTypes.get(k);
    out[k] = ft !== undefined ? oracleToWireValue(v, ft, opts, program, `state.${k}`) : v;
  }
  return out;
}

function marshalImported(
  imported: Readonly<Record<string, unknown>>,
  opts: CodecOptions,
  program: ProgramEnv,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [impName, impVal] of Object.entries(imported)) {
    const impArea = program.areas.get(impName);
    if (impArea !== undefined && impVal !== null && typeof impVal === 'object') {
      const iv = impVal as OracleStateLike;
      out[impName] = {
        ...iv,
        ...(iv.atomFields !== undefined
          ? { atomFields: marshalHandleFieldMap(iv.atomFields, impArea, opts, program, 'atomFields') }
          : {}),
        entities: marshalHandleFieldMap(iv.entities ?? {}, impArea, opts, program, 'entities'),
        state: marshalStateRecord(iv.state ?? {}, impArea, opts, program),
        ...(iv.imported !== undefined ? { imported: marshalImported(iv.imported, opts, program) } : {}),
      };
    } else {
      out[impName] = impVal;
    }
  }
  return out;
}

function marshalOracleState(
  world: OracleStateLike,
  area: AreaEnv,
  opts: CodecOptions,
  program: ProgramEnv,
): OracleStateLike {
  return {
    ...world,
    ...(world.atomFields !== undefined
      ? { atomFields: marshalHandleFieldMap(world.atomFields, area, opts, program, 'atomFields') }
      : {}),
    entities: marshalHandleFieldMap(world.entities, area, opts, program, 'entities'),
    state: marshalStateRecord(world.state, area, opts, program),
    ...(world.imported !== undefined ? { imported: marshalImported(world.imported, opts, program) } : {}),
  };
}

/** Wraps a TypeScript `SpecAdapter` so all wire inputs and outputs obey `CodecOptions`. */
export function wrapAdapterWithCodec(
  raw: AnySpecAdapter,
  area: AreaEnv,
  program: ProgramEnv,
  opts: CodecOptions,
): AnySpecAdapter {
  const irArea = getOrLowerArea(area, program);
  const actionsByName = new Map(irArea.actions.map((a) => [a.name, a]));
  const queriesByName = new Map(irArea.queries.map((q) => [q.name, q]));
  const stateTypes = new Map(irArea.stateFields.map((f) => [f.name, f.type]));

  return {
    name: raw.name,
    ...(raw.supportsEnvActions !== undefined ? { supportsEnvActions: raw.supportsEnvActions } : {}),
    init(atoms, handles, imported) {
      return raw.init(atoms, handles, imported !== undefined ? marshalImported(imported, opts, program) : undefined);
    },
    ...(typeof raw.hydrate === 'function'
      ? {
          hydrate(world, handles) {
            return raw.hydrate!(marshalOracleState(world, area, opts, program), handles);
          },
        }
      : {}),
    async step(driver, call: ActionCallLike, handles: StepHandles) {
      const act = actionsByName.get(call.action);
      if (act === undefined) return raw.step(driver, call, handles);
      const wireArgs: Record<string, unknown> = {};
      for (const p of act.params) {
        wireArgs[p.name] = oracleToWireValue(call.args[p.name], p.type, opts, program, `${act.name}.${p.name}`);
      }
      const chooseTypes = new Map<string, SemType>();
      for (const pe of act.preEffects) {
        if (pe.kind === 'choose') {
          chooseTypes.set(pe.name, pe.itemType);
          chooseTypes.set(pe.binderName, pe.itemType);
        }
      }
      const wrappedHandles: StepHandles = {
        toReal: (h) => handles.toReal(h),
        toSpec: (k, id) => handles.toSpec(k, id),
        created: (k, id) => handles.created(k, id),
        chose(varName, realValue) {
          const ct = chooseTypes.get(varName);
          const decoded =
            ct !== undefined ? wireToOracleValue(realValue, ct, { opts, program, label: `choose.${varName}` }) : realValue;
          handles.chose(varName, decoded);
        },
      };
      const rawOut = await raw.step(driver, { action: call.action, args: wireArgs }, wrappedHandles);
      if (rawOut === null || typeof rawOut !== 'object' || !('action' in rawOut)) {
        throw new AdapterDiagnosticError('E506', `Adapter "${raw.name}" step("${call.action}") must return { action, result }.`);
      }
      const outObj = rawOut as { readonly action: unknown; readonly result?: unknown };
      if (outObj.action !== call.action) return rawOut;
      const resType: SemType =
        act.errorType.kind !== 'never' ? { kind: 'result', ok: act.returnType, err: act.errorType } : act.returnType;
      if (!('result' in rawOut)) {
        if (unwrapType(resType).kind === 'unit') return { action: outObj.action, result: undefined };
        throw new AdapterDiagnosticError('E506', `Adapter "${raw.name}" step("${call.action}") must return { action, result }.`);
      }
      return {
        action: outObj.action,
        result: wireToOracleValue(outObj.result, resType, { opts, program, label: `${act.name}.result` }),
      };
    },
    ...(typeof raw.query === 'function'
      ? {
          async query(driver, call: QueryCallLike, handles) {
            const q = queriesByName.get(call.query);
            if (q === undefined) return raw.query!(driver, call, handles);
            const wireArgs: Record<string, unknown> = {};
            for (const p of q.params) {
              wireArgs[p.name] = oracleToWireValue(call.args[p.name], p.type, opts, program, `${q.name}.${p.name}`);
            }
            const rawOut = await raw.query!(driver, { query: call.query, args: wireArgs }, handles);
            if (rawOut === null || typeof rawOut !== 'object' || !('query' in rawOut)) {
              throw new AdapterDiagnosticError('E506', `Adapter "${raw.name}" query("${call.query}") must return { query, result }.`);
            }
            const outObj = rawOut as { readonly query: unknown; readonly result?: unknown };
            if (outObj.query !== call.query) return rawOut;
            const resType: SemType =
              q.errorType.kind !== 'never' ? { kind: 'result', ok: q.returnType, err: q.errorType } : q.returnType;
            if (!('result' in rawOut)) {
              if (unwrapType(resType).kind === 'unit') return { query: outObj.query, result: undefined };
              throw new AdapterDiagnosticError('E506', `Adapter "${raw.name}" query("${call.query}") must return { query, result }.`);
            }
            return {
              query: outObj.query,
              result: wireToOracleValue(outObj.result, resType, { opts, program, label: `${q.name}.result` }),
            };
          },
        }
      : {}),
    ...(typeof raw.project === 'function'
      ? {
          async project(driver, handles) {
            const rawProj = await raw.project!(driver, handles);
            if (rawProj === null || typeof rawProj !== 'object') {
              throw new AdapterDiagnosticError('E506', `Adapter "${raw.name}" project() must return { entities, state }.`);
            }
            const proj = rawProj as { readonly entities?: unknown; readonly state?: unknown };
            const entitiesOut: Record<string, ReadonlyMap<EntityHandle, unknown>> = {};
            if (proj.entities !== null && typeof proj.entities === 'object') {
              for (const [kind, pool] of Object.entries(proj.entities as Record<string, unknown>)) {
                const recType = handleRecordType(area, kind);
                const entries: readonly [string, unknown][] =
                  pool instanceof Map
                    ? [...pool.entries()]
                    : pool !== null && typeof pool === 'object'
                      ? Object.entries(pool as Record<string, unknown>)
                      : [];
                const decodedPool = new Map<EntityHandle, unknown>();
                for (const [h, rec] of entries) {
                  decodedPool.set(
                    h as EntityHandle,
                    recType !== undefined
                      ? wireToOracleValue(rec, recType, { opts, program, label: `project.entities.${kind}[${h}]` })
                      : rec,
                  );
                }
                entitiesOut[kind] = decodedPool;
              }
            }
            const stateOut: Record<string, unknown> = {};
            if (proj.state !== null && typeof proj.state === 'object') {
              for (const [k, v] of Object.entries(proj.state as Record<string, unknown>)) {
                const ft = stateTypes.get(k);
                stateOut[k] = ft !== undefined ? wireToOracleValue(v, ft, { opts, program, label: `project.state.${k}` }) : v;
              }
            }
            return { entities: entitiesOut, state: stateOut };
          },
        }
      : {}),
    ...(typeof raw.teardown === 'function' ? { teardown: (driver) => raw.teardown!(driver) } : {}),
  };
}
