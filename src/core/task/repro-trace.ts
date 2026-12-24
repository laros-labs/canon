import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { isExternalCallAbort, isUnresolvedHoleAbort, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExample } from '../ir/types.ts';
import { validateImportedRuntimeStates } from '../runtime/imported-seed.ts';
import { cloneRuntimeState, createRuntimeInitialState, evalIrCreateExpr, validatePostState } from '../runtime/state.ts';
import { runRuntimeAction, stepRuntimeQuery } from '../runtime/step.ts';
import { makeStateReaderHooks, type RuntimeState } from '../runtime/types.ts';
import type { CanonicalTrace, CanonicalTraceStep } from '../runtime/witness-replay.ts';
import { unwrapType, type SemType } from '../types.ts';
import { canonValueToTraceWire } from './repro-wire.ts';

function resolveTargetRuntimeState(root: RuntimeState, targetAreaName: string, localAreaName: string): RuntimeState | undefined {
  if (targetAreaName === localAreaName) return root;
  const direct = root.imported?.get(targetAreaName);
  if (direct !== undefined) return direct;
  if (root.imported === undefined) return undefined;
  for (const sub of root.imported.values()) {
    const found = resolveTargetRuntimeState(sub, targetAreaName, '');
    if (found !== undefined) return found;
  }
  return undefined;
}

function serializeStateEntities(
  s: RuntimeState,
  areaEnv: AreaEnv | undefined,
): {
  readonly entities: Record<string, Record<string, Record<string, unknown>>>;
  readonly nextEntityIds: Record<string, number>;
  readonly hasEntities: boolean;
} {
  const entities: Record<string, Record<string, Record<string, unknown>>> = {};
  const nextEntityIds: Record<string, number> = {};
  let hasEntities = false;
  for (const [eName, pool] of s.entities) {
    nextEntityIds[eName] = pool.nextId;
    if (pool.live.size === 0) continue;
    hasEntities = true;
    const rows: Record<string, Record<string, unknown>> = {};
    const entSem = areaEnv?.types.get(eName)?.semType;
    for (const [id, fMap] of pool.live) {
      const row: Record<string, unknown> = {};
      for (const [fn, fv] of fMap) {
        const ft = entSem?.kind === 'entity' ? entSem.fields.get(fn)?.type : undefined;
        row[fn] = canonValueToTraceWire(fv, ft);
      }
      rows[`${eName}#${id}`] = row;
    }
    entities[eName] = rows;
  }
  return { entities, nextEntityIds, hasEntities };
}

function serializeStateFields(
  s: RuntimeState,
  areaEnv: AreaEnv | undefined,
  fields: ReadonlySet<string> | undefined,
): Record<string, unknown> | undefined {
  if (fields === undefined || fields.size === 0) return undefined;
  const out: Record<string, unknown> = {};
  for (const fn of fields) {
    const fv = s.state.get(fn);
    if (fv === undefined) continue;
    const ft = areaEnv?.stateFields.get(fn)?.type;
    out[fn] = canonValueToTraceWire(fv, ft);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function serializeImportedStates(
  s: RuntimeState,
  program: ProgramEnv,
  overriddenState: ReadonlyMap<string, ReadonlySet<string>>,
): Record<string, unknown> | undefined {
  if (s.imported === undefined || s.imported.size === 0) return undefined;
  const out: Record<string, unknown> = {};
  let anyDep = false;
  for (const [depName, depState] of s.imported) {
    const depArea = program.areas.get(depName);
    const serialized = serializeStateEntities(depState, depArea);
    const stateFields = serializeStateFields(depState, depArea, overriddenState.get(depName));
    const subImported = serializeImportedStates(depState, program, overriddenState);
    if (!serialized.hasEntities && stateFields === undefined && subImported === undefined) continue;
    anyDep = true;
    out[depName] = {
      ...(serialized.hasEntities ? { entities: serialized.entities, nextEntityIds: serialized.nextEntityIds } : {}),
      ...(stateFields !== undefined ? { state: stateFields } : {}),
      ...(subImported !== undefined ? { imported: subImported } : {}),
    };
  }
  return anyDep ? out : undefined;
}

function formatTraceError(err: unknown): string {
  if (isExternalCallAbort(err)) return 'Example calls external binds fn.';
  return err instanceof Error ? err.message : String(err);
}

/**
 * Converts a HEAD `ExampleDecl` (`IrExample`) into a deterministic `CanonicalTrace`
 * for `on adapter("<id>")` replay against HEAD and cached `base` worktrees.
 */
export function buildCanonicalTraceFromExample(
  ex: IrExample,
  area: AreaEnv,
  program: ProgramEnv,
  options?: { readonly draft?: boolean },
): { readonly ok: true; readonly trace: CanonicalTrace } | { readonly ok: false; readonly message: string } {
  const irArea = getOrLowerArea(area, program);
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return { ok: false, message: init.error.message };
  const state = cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  const atomCursor = new Map<string, number>();
  const overriddenState = new Map<string, Set<string>>();
  let hasCustomInitial = false;

  for (const g of ex.givens) {
    const hooks = makeStateReaderHooks(state, area);
    if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      if (u.kind === 'atom') {
        const targetState = resolveTargetRuntimeState(state, u.area, area.areaName) ?? state;
        const cKey = `${u.area}::${u.name}`;
        const idx = atomCursor.get(cKey) ?? 1;
        atomCursor.set(cKey, idx + 1);
        const list = targetState.atoms.get(u.name) ?? [];
        if (idx > list.length) return { ok: false, message: `Given exceeds atom bound for "${u.name}".` };
        if (g.fields !== undefined && g.fields.length > 0) {
          if (u.area === area.areaName) hasCustomInitial = true;
          const customFields = new Map(targetState.atomFields.get(u.name)?.get(idx) ?? []);
          for (const fInit of g.fields) {
            try {
              customFields.set(
                fInit.name,
                evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, u.fields.get(fInit.name)),
              );
            } catch (err) {
              return { ok: false, message: formatTraceError(err) };
            }
          }
          targetState.atomFields.get(u.name)?.set(idx, customFields);
        }
        env.set(g.name, list[idx - 1]!);
      } else if (u.kind === 'entity') {
        if (u.area === area.areaName) hasCustomInitial = true;
        const targetState = resolveTargetRuntimeState(state, u.area, area.areaName);
        const pool = targetState?.entities.get(u.name);
        if (targetState === undefined || pool === undefined || pool.live.size >= pool.bound) {
          return { ok: false, message: `Given exceeds entity bound for "${u.name}".` };
        }
        const id = pool.nextId++;
        const fields = new Map<string, CanonValue>();
        const initMap = new Map((g.fields ?? []).map(f => [f.name, f] as const));
        for (const [fName, fInfo] of u.fields) {
          const fInit = initMap.get(fName);
          let fv: CanonValue | null;
          if (fInit !== undefined) {
            try {
              fv = evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fInfo.type);
            } catch (err) {
              return { ok: false, message: formatTraceError(err) };
            }
          } else {
            fv = defaultPlaceholderValue(fInfo.type, area, program, targetState);
          }
          if (fv === null) return { ok: false, message: `Cannot initialize field "${fName}" of "${u.name}".` };
          fields.set(fName, fv);
        }
        pool.live.set(id, fields);
        env.set(g.name, { kind: 'handle', entityKind: u.name, id });
      } else if (u.kind === 'record' && g.fields !== undefined) {
        const fields: { name: string; value: CanonValue }[] = [];
        for (const [fName, fType] of u.fields) {
          const fInit = g.fields.find(fi => fi.name === fName);
          if (fInit !== undefined) {
            try {
              fields.push({ name: fName, value: evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fType) });
            } catch (err) {
              return { ok: false, message: formatTraceError(err) };
            }
          }
        }
        env.set(g.name, { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields });
      } else {
        const v = defaultPlaceholderValue(g.type, area, program, state);
        if (v === null) return { ok: false, message: `Cannot synthesize given "${g.name}".` };
        env.set(g.name, v);
      }
    } else if (g.kind === 'state') {
      const ownerArea = g.area ?? area.areaName;
      if (ownerArea === area.areaName) hasCustomInitial = true;
      const targetState = resolveTargetRuntimeState(state, ownerArea, area.areaName);
      if (targetState === undefined) {
        return { ok: false, message: `Cannot resolve area "${ownerArea}" for "given state.${g.field}".` };
      }
      try {
        targetState.state.set(g.field, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks, g.type));
        let set = overriddenState.get(ownerArea);
        if (set === undefined) {
          set = new Set<string>();
          overriddenState.set(ownerArea, set);
        }
        set.add(g.field);
      } catch (err) {
        return { ok: false, message: formatTraceError(err) };
      }
    } else if (g.kind === 'create') {
      if (g.entityArea === area.areaName) hasCustomInitial = true;
      const targetState = resolveTargetRuntimeState(state, g.entityArea, area.areaName);
      const pool = targetState?.entities.get(g.entityName);
      if (targetState === undefined || pool === undefined || pool.live.size >= pool.bound) {
        return { ok: false, message: `Given exceeds entity bound for "${g.entityName}".` };
      }
      let res: ReturnType<typeof evalIrCreateExpr>;
      try {
        res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, targetState, hooks);
      } catch (err) {
        return { ok: false, message: formatTraceError(err) };
      }
      if ('error' in res) return { ok: false, message: res.error };
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      try {
        env.set(g.name, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks));
      } catch (err) {
        return { ok: false, message: formatTraceError(err) };
      }
    }
  }

  const validInit = validatePostState(state, area, program);
  if (!validInit.ok) return { ok: false, message: validInit.message };
  const validImp = validateImportedRuntimeStates(state, area, program, validatePostState);
  if (!validImp.ok) return { ok: false, message: validImp.message };

  const localSnap = serializeStateEntities(state, area);
  const localStateSnap = serializeStateFields(state, area, overriddenState.get(area.areaName));
  const importedSnap = serializeImportedStates(state, program, overriddenState);

  let curState = state;
  const steps: CanonicalTraceStep[] = [];
  for (const stmt of ex.stmts) {
    const hooks = makeStateReaderHooks(curState, area);
    if (stmt.kind === 'let') {
      try {
        env.set(stmt.name, evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks, stmt.declaredType));
      } catch (err) {
        if (options?.draft === true && isUnresolvedHoleAbort(err)) break;
        return { ok: false, message: formatTraceError(err) };
      }
    } else if (stmt.kind === 'step') {
      const targetArea = stmt.actionArea !== undefined ? (program.areas.get(stmt.actionArea) ?? area) : area;
      const callEntry =
        targetArea.callables.get(stmt.actionName) ?? area.callables.get(stmt.actionName) ?? area.importedCallables.get(stmt.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) {
        return { ok: false, message: `Unknown step target "${stmt.actionName}".` };
      }
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type));
      } catch (err) {
        if (options?.draft === true && isUnresolvedHoleAbort(err)) break;
        return { ok: false, message: formatTraceError(err) };
      }
      const res =
        callEntry.kind === 'query'
          ? stepRuntimeQuery(callEntry, argVals, curState, area, program)
          : runRuntimeAction(callEntry, argVals, curState, area, program);
      if (res.status === 'error') {
        if (options?.draft === true && res.code === 'unresolved_hole') break;
        return { ok: false, message: res.message };
      }
      if (res.status === 'disabled') return { ok: false, message: `Step "${callEntry.name}" is disabled: ${res.detail}` };

      const fallible = callEntry.errorType.kind !== 'never';
      const outcomeVal: CanonValue = fallible
        ? res.status === 'ok'
          ? { kind: 'result', ok: true, value: res.value }
          : { kind: 'result', ok: false, value: res.error }
        : res.status === 'ok'
          ? res.value
          : res.error;
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') env.set(stmt.bind.name, outcomeVal);
        else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') return { ok: false, message: `Step "${callEntry.name}" refused.` };
          env.set(stmt.bind.name, res.value);
        } else {
          if (res.status === 'ok') return { ok: false, message: `Step "${callEntry.name}" unexpectedly succeeded.` };
          env.set(stmt.bind.name, res.error);
        }
      }

      const argsObj: Record<string, unknown> = {};
      callEntry.params.forEach((p, i) => {
        argsObj[p.name] = canonValueToTraceWire(argVals[i]!, p.type);
      });
      const resType: SemType = fallible ? { kind: 'result', ok: callEntry.returnType, err: callEntry.errorType } : callEntry.returnType;
      const expectedOutcome =
        callEntry.kind === 'query'
          ? { query: callEntry.name, result: canonValueToTraceWire(outcomeVal, resType) }
          : { action: callEntry.name, result: canonValueToTraceWire(outcomeVal, resType) };
      steps.push({
        kind: callEntry.kind,
        ...(callEntry.kind === 'query' ? { query: callEntry.name } : { action: callEntry.name }),
        args: argsObj,
        expectedOutcome,
      });
      curState = res.nextState;
    } else if (stmt.kind === 'expect') {
      try {
        const checkRes = evalIrExpr(stmt.expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
        if (checkRes.kind !== 'bool' || !checkRes.value) {
          return { ok: false, message: `Example "${ex.name}" assertion failed on HEAD.` };
        }
      } catch (err) {
        if (options?.draft === true && isUnresolvedHoleAbort(err)) break;
        return { ok: false, message: formatTraceError(err) };
      }
    }
  }

  return {
    ok: true,
    trace: {
      area: area.areaName,
      ...(hasCustomInitial || localSnap.hasEntities || localStateSnap !== undefined
        ? {
            initialState: {
              entities: localSnap.entities,
              nextEntityIds: localSnap.nextEntityIds,
              ...(localStateSnap !== undefined ? { state: localStateSnap } : {}),
            },
          }
        : {}),
      ...(importedSnap !== undefined ? { imported: importedSnap } : {}),
      steps,
    },
  };
}
