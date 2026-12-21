import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, isExternalCallAbort, isUnresolvedHoleAbort, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExample } from '../ir/types.ts';
import { formatSemType, unwrapType } from '../types.ts';
import { evaluateRuntimeAssumes } from './assumes.ts';
import { exampleUsesExternalBindsFn, exprUsesExternalBindsFn, irExprUsesExternalBindsFn } from './example-external.ts';
import { advanceExampleTemporalMemory, checkInitialExampleLaws, checkStepExampleLaws, initExampleTemporalMemory } from './example-laws.ts';
import { validateImportedRuntimeStates } from './imported-seed.ts';
import { checkValueMatchesType, cloneRuntimeState, createRuntimeInitialState, evalIrCreateExpr, validatePostState } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

export { exampleUsesExternalBindsFn, exprUsesExternalBindsFn, irExprUsesExternalBindsFn };

export interface VerifyExampleOptions {
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly onlyExampleNames?: ReadonlySet<string>;
  readonly draft?: boolean;
}

export interface ExecutedExampleStep {
  readonly action: string;
  readonly argVals: readonly CanonValue[];
}

export interface SingleExampleTraceResult {
  readonly ok: boolean;
  readonly skippedW411: boolean;
  readonly hasCustomSetup: boolean;
  readonly executedActions: readonly string[];
  readonly executedSteps?: readonly ExecutedExampleStep[];
  readonly reachableStates: readonly RuntimeState[];
  readonly validStates?: readonly RuntimeState[];
}

export interface ExampleSeedInfo {
  readonly s0ReachableActions: ReadonlySet<string>;
  readonly s0ReachableStates: readonly RuntimeState[];
  readonly allValidStates: readonly RuntimeState[];
  readonly exampleProvenActions: ReadonlySet<string>;
  readonly executedExamples: readonly string[];
  readonly exampleActionTraces?: readonly (readonly ExecutedExampleStep[])[];
}

function warnSkippedExample(diags: Diagnostic[], area: AreaEnv, ex: IrExample): void {
  addDiag(
    diags,
    'W411',
    fileForSpan(area, ex.span),
    ex.span,
    `Example "${ex.name}" skipped because it references external "binds fn" calls.`,
    { severity: 'warning', area: area.areaName },
  );
}

function warnDraftHoleExample(diags: Diagnostic[], area: AreaEnv, ex: IrExample, span: IrExample['span'], detail: string): void {
  addDiag(diags, 'W414', fileForSpan(area, span), span, `Example "${ex.name}" stopped at open question hole in --draft mode: ${detail}`, {
    severity: 'warning',
    area: area.areaName,
  });
}

/** Executes and verifies a single Core IR `IrExample` block, emitting `W411`/`E401`/`E402`/`E407`. */
export function verifySingleExample(
  ex: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  initialState?: RuntimeState,
  options?: VerifyExampleOptions,
): SingleExampleTraceResult {
  const callExt = options?.callExternalFn;
  if (callExt === undefined && exampleUsesExternalBindsFn(ex, irArea, program)) {
    warnSkippedExample(diags, area, ex);
    return { ok: false, skippedW411: true, hasCustomSetup: false, executedActions: [], reachableStates: [] };
  }
  const exFile = fileForSpan(area, ex.span);
  const diagsBefore = diags.length;
  const init = initialState === undefined ? createRuntimeInitialState(area, program) : { state: initialState };
  if ('error' in init) {
    addDiag(diags, init.error.code, fileForSpan(area, init.error.span), init.error.span, init.error.message, { area: area.areaName });
    return { ok: false, skippedW411: false, hasCustomSetup: false, executedActions: [], reachableStates: [] };
  }
  const state = initialState === undefined ? init.state : cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  const atomCursor = new Map<string, number>();
  let hasCustomSetup = false;

  const handleAbort = (
    err: unknown,
    span: IrExample['span'],
    fallbackMsg: string,
    actions: readonly string[] = [],
    rStates: readonly RuntimeState[] = [],
    vStates: readonly RuntimeState[] = [],
  ): SingleExampleTraceResult => {
    if (isExternalCallAbort(err)) {
      warnSkippedExample(diags, area, ex);
      return { ok: false, skippedW411: true, hasCustomSetup, executedActions: [], reachableStates: [], validStates: [] };
    }
    if (options?.draft === true && isUnresolvedHoleAbort(err)) {
      warnDraftHoleExample(diags, area, ex, span, err.message);
      return {
        ok: false,
        skippedW411: false,
        hasCustomSetup,
        executedActions: actions,
        reachableStates: !hasCustomSetup ? rStates : [],
        validStates: vStates,
      };
    }
    addDiag(diags, 'E401', exFile, span, fallbackMsg, { area: area.areaName });
    return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [], validStates: [] };
  };

  for (const g of ex.givens) {
    const hooks = makeStateReaderHooks(state, area, undefined, callExt);
    if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = state.atoms.get(u.name) ?? [];
        if (idx > list.length) {
          addDiag(diags, 'E402', exFile, g.span, `Example "${ex.name}" exceeds atom bound for "${u.name}".`, { area: area.areaName });
          return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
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
              return handleAbort(
                err,
                fInit.span,
                `Given atom field "${fInit.name}" error: ${err instanceof Error ? err.message : String(err)}`,
              );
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
          return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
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
              return handleAbort(
                err,
                fInit.span,
                `Given entity field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          } else {
            fv = defaultPlaceholderValue(fInfo.type, area, program, targetState!);
          }
          if (fv === null) {
            addDiag(diags, 'E407', exFile, g.span, `Cannot initialize field "${fName}" of entity "${u.name}" in given "${g.name}".`, {
              area: area.areaName,
            });
            return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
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
              return handleAbort(
                err,
                fInit.span,
                `Given record field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`,
              );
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
          return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
        }
        env.set(g.name, v);
      }
    } else if (g.kind === 'create') {
      hasCustomSetup = true;
      const targetState = g.entityArea === area.areaName ? state : state.imported?.get(g.entityArea);
      const pool = targetState?.entities.get(g.entityName);
      if (targetState === undefined || pool === undefined || pool.live.size >= pool.bound) {
        addDiag(diags, 'E402', exFile, g.span, `Example "${ex.name}" exceeds entity bound for "${g.entityName}".`, { area: area.areaName });
        return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
      }
      let res: ReturnType<typeof evalIrCreateExpr>;
      try {
        res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, targetState, hooks);
      } catch (err) {
        return handleAbort(err, g.span, `Given create evaluation error: ${err instanceof Error ? err.message : String(err)}`);
      }
      if ('error' in res) {
        addDiag(diags, 'E407', exFile, g.span, res.error, { area: area.areaName });
        return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
      }
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      try {
        env.set(g.name, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks));
      } catch (err) {
        return handleAbort(err, g.span, `Given evaluation error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const failOut = (): SingleExampleTraceResult => ({
    ok: false,
    skippedW411: false,
    hasCustomSetup,
    executedActions: [],
    reachableStates: [],
    validStates: [],
  });
  const initialValid = validatePostState(state, area, program);
  if (!initialValid.ok) {
    addDiag(diags, 'E407', exFile, ex.span, initialValid.message, { area: area.areaName });
    return failOut();
  }

  const impValid = validateImportedRuntimeStates(state, area, program, validatePostState);
  if (!impValid.ok) {
    addDiag(diags, impValid.code, exFile, ex.span, impValid.message, { area: area.areaName });
    return failOut();
  }

  const assumeRes = evaluateRuntimeAssumes(state, irArea, area, program);
  if (!assumeRes.ok) {
    addDiag(diags, 'E401', exFile, ex.span, `Example "${ex.name}" violates assume "${assumeRes.assumeName}": ${assumeRes.message}`, {
      area: area.areaName,
    });
    return failOut();
  }

  let curState = state;
  const executedActions: string[] = [];
  const executedSteps: ExecutedExampleStep[] = [];
  const reachableStates: RuntimeState[] = [];
  const validStates: RuntimeState[] = [curState];
  const temporalMem = initExampleTemporalMemory(curState, irArea, area, program, callExt);
  const initLawRes = checkInitialExampleLaws(curState, temporalMem.values, ex, irArea, area, program, callExt);
  if (!initLawRes.ok) {
    addDiag(diags, 'E401', exFile, ex.span, initLawRes.message, { area: area.areaName });
    return failOut();
  }
  for (const stmt of ex.stmts) {
    const hooks = makeStateReaderHooks(curState, area, undefined, callExt);
    if (stmt.kind === 'let') {
      try {
        const val = evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks, stmt.declaredType);
        if (stmt.declaredType !== undefined) {
          const validLet = checkValueMatchesType(val, stmt.declaredType, area, program, hooks, curState);
          if (!validLet.ok) {
            addDiag(diags, 'E407', exFile, stmt.span, `let ${stmt.name}: ${validLet.message}`, { area: area.areaName });
            return failOut();
          }
        }
        env.set(stmt.name, val);
      } catch (err) {
        return handleAbort(
          err,
          stmt.span,
          `Error evaluating example let "${stmt.name}": ${err instanceof Error ? err.message : String(err)}`,
          executedActions,
          reachableStates,
          validStates,
        );
      }
    } else if (stmt.kind === 'step') {
      const targetArea = stmt.actionArea !== undefined ? (program.areas.get(stmt.actionArea) ?? area) : area;
      const callEntry =
        targetArea.callables.get(stmt.actionName) ?? area.callables.get(stmt.actionName) ?? area.importedCallables.get(stmt.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) return failOut();
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type));
      } catch (err) {
        return handleAbort(
          err,
          stmt.span,
          `Cannot evaluate arguments for "${callEntry.name}": ${err instanceof Error ? err.message : String(err)}`,
          executedActions,
          reachableStates,
          validStates,
        );
      }
      const res =
        callEntry.kind === 'query'
          ? stepRuntimeQuery(callEntry, argVals, curState, area, program, callExt)
          : runRuntimeAction(callEntry, argVals, curState, area, program, undefined, callExt);
      if (res.status === 'error') {
        if (res.code === 'external_fn') {
          warnSkippedExample(diags, area, ex);
          return { ok: false, skippedW411: true, hasCustomSetup, executedActions: [], reachableStates: [], validStates: [] };
        }
        if (res.code === 'unresolved_hole' && options?.draft === true) {
          warnDraftHoleExample(diags, area, ex, stmt.span, res.message);
          return {
            ok: false,
            skippedW411: false,
            hasCustomSetup,
            executedActions,
            reachableStates: !hasCustomSetup ? reachableStates : [],
            validStates,
          };
        }
        addDiag(diags, res.code === 'E407' ? 'E407' : 'E401', exFile, stmt.span, res.message, { area: area.areaName });
        return failOut();
      }
      if (res.status === 'disabled') {
        addDiag(diags, 'E402', exFile, stmt.span, `Step "${callEntry.name}" is disabled in example "${ex.name}": ${res.detail}`, {
          area: area.areaName,
        });
        return failOut();
      }
      if (callEntry.kind === 'action' && callEntry.area === area.areaName) {
        executedActions.push(callEntry.name);
        if (res.status === 'ok') {
          executedSteps.push({ action: callEntry.name, argVals });
          validStates.push(res.nextState);
          if (!hasCustomSetup) reachableStates.push(res.nextState);
        }
      }
      const prevState = curState;
      const fallible = callEntry.errorType.kind !== 'never';
      const outcomeVal: CanonValue = fallible
        ? res.status === 'ok'
          ? { kind: 'result', ok: true, value: res.value }
          : { kind: 'result', ok: false, value: res.error }
        : res.status === 'ok'
          ? res.value
          : res.error;
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') {
          env.set(stmt.bind.name, outcomeVal);
        } else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') {
            addDiag(
              diags,
              'E402',
              exFile,
              stmt.span,
              `Expected step "${callEntry.name}" to succeed (ok), but it refused with ${formatCanonValue(res.error)}.`,
              { area: area.areaName },
            );
            return failOut();
          }
          env.set(stmt.bind.name, res.value);
        } else {
          if (res.status === 'ok') {
            addDiag(
              diags,
              'E401',
              exFile,
              stmt.span,
              `Expected step "${callEntry.name}" to refuse (err), but it succeeded with ${formatCanonValue(res.value)}.`,
              { area: area.areaName },
            );
            return failOut();
          }
          env.set(stmt.bind.name, res.error);
        }
      }
      curState = res.nextState;
      advanceExampleTemporalMemory(temporalMem, prevState, curState, irArea, area, program, callExt);
      const stepLawRes = checkStepExampleLaws(
        prevState,
        curState,
        callEntry.name,
        argVals,
        outcomeVal,
        temporalMem.values,
        ex,
        irArea,
        area,
        program,
        callEntry.kind,
        callEntry.area,
        callExt,
      );
      if (!stepLawRes.ok) {
        addDiag(diags, 'E401', exFile, stmt.span, stepLawRes.message, { area: area.areaName });
        return failOut();
      }
    } else if (stmt.kind === 'expect') {
      try {
        const res = evalIrExpr(stmt.expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
        if (res.kind !== 'bool' || !res.value) {
          addDiag(diags, 'E401', exFile, stmt.span, `Example "${ex.name}" assertion failed: expected true, got ${formatCanonValue(res)}.`, {
            area: area.areaName,
          });
        }
      } catch (err) {
        return handleAbort(
          err,
          stmt.span,
          `Example "${ex.name}" assertion error: ${err instanceof Error ? err.message : String(err)}`,
          executedActions,
          reachableStates,
          validStates,
        );
      }
    }
  }
  const ok = diags.length === diagsBefore;
  return {
    ok,
    skippedW411: false,
    hasCustomSetup,
    executedActions: ok ? executedActions : [],
    executedSteps: ok && !hasCustomSetup ? executedSteps : [],
    reachableStates: ok && !hasCustomSetup ? reachableStates : [],
    validStates: ok ? validStates : [],
  };
}

/** Verifies every `IrExample` in `area` using lowered Core IR and collects passing-trace seeds. */
export function verifyExamples(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  initialState?: RuntimeState,
  options?: VerifyExampleOptions,
): ExampleSeedInfo {
  const irArea = getOrLowerArea(area, program);
  const s0ReachableActions = new Set<string>();
  const s0ReachableStates: RuntimeState[] = [];
  const allValidStates: RuntimeState[] = [];
  const exampleProvenActions = new Set<string>();
  const executedExamples: string[] = [];
  const exampleActionTraces: (readonly ExecutedExampleStep[])[] = [];

  for (const ex of irArea.examples) {
    if (options?.onlyExampleNames !== undefined && !options.onlyExampleNames.has(ex.name)) continue;
    const tr = verifySingleExample(ex, irArea, area, program, diags, initialState, options);
    if (!tr.skippedW411) executedExamples.push(ex.name);
    if (tr.validStates !== undefined && tr.validStates.length > 0) allValidStates.push(...tr.validStates);
    if (!tr.ok) continue;
    if (!tr.hasCustomSetup && tr.executedSteps !== undefined && tr.executedSteps.length > 0) {
      exampleActionTraces.push(tr.executedSteps);
    }
    for (const a of tr.executedActions) {
      exampleProvenActions.add(a);
      if (!tr.hasCustomSetup) s0ReachableActions.add(a);
    }
    if (!tr.hasCustomSetup) s0ReachableStates.push(...tr.reachableStates);
  }
  return { s0ReachableActions, s0ReachableStates, allValidStates, exampleProvenActions, executedExamples, exampleActionTraces };
}

export const verifyAreaExamples = verifyExamples;
