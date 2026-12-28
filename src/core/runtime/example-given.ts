/**
 * Pure Core `given` setup evaluator split out of `runtime/examples.ts`.
 */

import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue, StateReaderHooks } from '../eval/values.ts';
import type { IrArea, IrExample } from '../ir/types.ts';
import { formatSemType, unwrapType } from '../types.ts';
import { evalIrCreateExpr } from './state.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

export interface GivenSetupResult {
  readonly ok: boolean;
  readonly hasCustomSetup: boolean;
  readonly abort?: { readonly err: unknown; readonly span: IrExample['span']; readonly message: string };
}

/** Evaluates all `given` clauses for an `IrExample`, populating `env` and mutating `state`. */
export function applyExampleGivens(
  ex: IrExample,
  exFile: string,
  state: RuntimeState,
  env: Map<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  callExt: StateReaderHooks['callExternalFn'] | undefined,
): GivenSetupResult {
  const atomCursor = new Map<string, number>();
  let hasCustomSetup = false;

  for (const g of ex.givens) {
    if (g.kind === 'given_fn') continue;
    const hooks = makeStateReaderHooks(state, area, undefined, callExt);
    if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = state.atoms.get(u.name) ?? [];
        if (idx > list.length) {
          addDiag(diags, 'E402', exFile, g.span, `Example "${ex.name}" exceeds atom bound for "${u.name}".`, { area: area.areaName });
          return { ok: false, hasCustomSetup };
        }
        if (g.fields !== undefined && g.fields.length > 0) {
          hasCustomSetup = true;
          const customFields = new Map(state.atomFields.get(u.name)?.get(idx) ?? []);
          for (const fInit of g.fields) {
            try {
              customFields.set(
                fInit.name,
                evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, u.fields.get(fInit.name)),
              );
            } catch (err) {
              return {
                ok: false,
                hasCustomSetup,
                abort: {
                  err,
                  span: fInit.span,
                  message: `Given atom field "${fInit.name}" error: ${err instanceof Error ? err.message : String(err)}`,
                },
              };
            }
          }
          state.atomFields.get(u.name)?.set(idx, customFields);
        }
        env.set(g.name, list[idx - 1]!);
      } else if (u.kind === 'entity') {
        hasCustomSetup = true;
        const targetState = u.area === area.areaName ? state : state.imported?.get(u.area);
        const pool = targetState?.entities.get(u.name);
        if (pool === undefined || pool.live.size >= pool.bound) {
          addDiag(diags, 'E402', exFile, g.span, `Example "${ex.name}" exceeds entity bound for "${u.name}".`, { area: area.areaName });
          return { ok: false, hasCustomSetup };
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
              return {
                ok: false,
                hasCustomSetup,
                abort: {
                  err,
                  span: fInit.span,
                  message: `Given entity field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
                },
              };
            }
          } else {
            fv = defaultPlaceholderValue(fInfo.type, area, program, targetState!);
          }
          if (fv === null) {
            addDiag(diags, 'E407', exFile, g.span, `Cannot initialize field "${fName}" of entity "${u.name}" in given "${g.name}".`, {
              area: area.areaName,
            });
            return { ok: false, hasCustomSetup };
          }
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
              return {
                ok: false,
                hasCustomSetup,
                abort: {
                  err,
                  span: fInit.span,
                  message: `Given record field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
                },
              };
            }
          }
        }
        env.set(g.name, { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields });
      } else {
        const v = defaultPlaceholderValue(g.type, area, program, state);
        if (v === null) {
          addDiag(diags, 'E402', exFile, g.span, `Cannot synthesize value for given "${g.name}" (${formatSemType(g.type)}).`, {
            area: area.areaName,
          });
          return { ok: false, hasCustomSetup };
        }
        env.set(g.name, v);
      }
    } else if (g.kind === 'state') {
      hasCustomSetup = true;
      const targetState = g.area === undefined || g.area === area.areaName ? state : state.imported?.get(g.area);
      if (targetState === undefined) {
        addDiag(diags, 'E407', exFile, g.span, `Cannot resolve imported area "${g.area}" for "given ${g.area}::state.${g.field}".`, {
          area: area.areaName,
        });
        return { ok: false, hasCustomSetup };
      }
      let val: CanonValue;
      try {
        val = evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks, g.type);
      } catch (err) {
        return {
          ok: false,
          hasCustomSetup,
          abort: {
            err,
            span: g.span,
            message: `Given state field "${g.field}" error: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
      targetState.state.set(g.field, val);
    } else if (g.kind === 'create') {
      hasCustomSetup = true;
      const targetState = g.entityArea === area.areaName ? state : state.imported?.get(g.entityArea);
      const pool = targetState?.entities.get(g.entityName);
      if (targetState === undefined || pool === undefined || pool.live.size >= pool.bound) {
        addDiag(diags, 'E402', exFile, g.span, `Example "${ex.name}" exceeds entity bound for "${g.entityName}".`, { area: area.areaName });
        return { ok: false, hasCustomSetup };
      }
      let res: ReturnType<typeof evalIrCreateExpr>;
      try {
        res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, targetState, hooks, g.entityArea);
      } catch (err) {
        return {
          ok: false,
          hasCustomSetup,
          abort: { err, span: g.span, message: `Given create evaluation error: ${err instanceof Error ? err.message : String(err)}` },
        };
      }
      if ('error' in res) {
        addDiag(diags, 'E407', exFile, g.span, res.error, { area: area.areaName });
        return { ok: false, hasCustomSetup };
      }
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      try {
        env.set(g.name, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks));
      } catch (err) {
        return {
          ok: false,
          hasCustomSetup,
          abort: { err, span: g.span, message: `Given evaluation error: ${err instanceof Error ? err.message : String(err)}` },
        };
      }
    }
  }
  return { ok: true, hasCustomSetup };
}
