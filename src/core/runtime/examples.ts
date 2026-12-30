import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, isExternalCallAbort, isUnresolvedHoleAbort, type CanonValue, type StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrArea, IrExample } from '../ir/types.ts';
import { evaluateRuntimeAssumes } from './assumes.ts';
import { exampleUsesExternalBindsFn, exampleUsesExternFn, exprUsesExternalBindsFn, irExprUsesExternalBindsFn } from './example-external.ts';
import { buildExampleOfflineExternDispatcher, OfflineStubDiagError } from '../glue/offline-stub-eval.ts';
import { applyExampleGivens } from './example-given.ts';
import { advanceExampleTemporalMemory, checkInitialExampleLaws, checkStepExampleLaws, initExampleTemporalMemory } from './example-laws.ts';
import { validateImportedRuntimeStates } from './imported-seed.ts';
import { checkValueMatchesType, cloneRuntimeState, createRuntimeInitialState, validatePostState } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { matchAndBindIrStepPat } from './step-bind.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

export { exampleUsesExternalBindsFn, exprUsesExternalBindsFn, irExprUsesExternalBindsFn };

export interface VerifyExampleOptions {
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
  readonly onlyExampleNames?: ReadonlySet<string>;
  readonly draft?: boolean;
  readonly seedCollection?: boolean;
  readonly onTraceHit?: StateReaderHooks['onTraceHit'];
}

export interface ExecutedExampleStep {
  readonly action: string;
  readonly argVals: readonly CanonValue[];
}

export type ExampleReplayStep =
  | { readonly kind: 'action'; readonly name: string; readonly argVals: readonly CanonValue[] }
  | { readonly kind: 'query'; readonly name: string; readonly argVals: readonly CanonValue[] };

export interface ExampleQueryReplayPlan {
  readonly exampleName: string;
  readonly hasCustomSetup: boolean;
  readonly initialState?: RuntimeState;
  readonly steps: readonly ExampleReplayStep[];
}

export interface CustomSetupExampleSeed {
  readonly initialState: RuntimeState;
  readonly steps: readonly ExecutedExampleStep[];
  readonly reachedStates: readonly RuntimeState[];
}

export interface SingleExampleTraceResult {
  readonly ok: boolean;
  readonly skippedW411: boolean;
  readonly hasCustomSetup: boolean;
  readonly executedActions: readonly string[];
  readonly executedSteps?: readonly ExecutedExampleStep[];
  readonly replaySteps?: readonly ExampleReplayStep[];
  readonly setupState?: RuntimeState;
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
  readonly customSetupExamples?: readonly CustomSetupExampleSeed[];
  readonly queryReplayPlans?: readonly ExampleQueryReplayPlan[];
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
  addDiag(diags, 'W404', fileForSpan(area, span), span, `Example "${ex.name}" stopped at open question hole in --draft mode: ${detail}`, {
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
  const exFile = fileForSpan(area, ex.span);
  if (
    options?.callExternalFn === undefined &&
    ex.givens.every(g => g.kind !== 'given_fn') &&
    exampleUsesExternalBindsFn(ex, irArea, program) &&
    !exampleUsesExternFn(ex, irArea, program)
  ) {
    warnSkippedExample(diags, area, ex);
    return { ok: false, skippedW411: true, hasCustomSetup: false, executedActions: [], reachableStates: [] };
  }
  const callExt = options?.callExternalFn ?? buildExampleOfflineExternDispatcher(ex, exFile, irArea, area, program, diags);
  if (callExt === undefined && exampleUsesExternalBindsFn(ex, irArea, program)) {
    warnSkippedExample(diags, area, ex);
    return { ok: false, skippedW411: true, hasCustomSetup: false, executedActions: [], reachableStates: [] };
  }
  const diagsBefore = diags.length;
  const init = initialState === undefined ? createRuntimeInitialState(area, program) : { state: initialState };
  if ('error' in init) {
    addDiag(diags, init.error.code, fileForSpan(area, init.error.span), init.error.span, init.error.message, { area: area.areaName });
    return { ok: false, skippedW411: false, hasCustomSetup: false, executedActions: [], reachableStates: [] };
  }
  const state = initialState === undefined ? init.state : cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  let hasCustomSetup = false;

  const handleAbort = (
    err: unknown,
    span: IrExample['span'],
    fallbackMsg: string,
    actions: readonly string[] = [],
    rStates: readonly RuntimeState[] = [],
    vStates: readonly RuntimeState[] = [],
  ): SingleExampleTraceResult => {
    if (err instanceof OfflineStubDiagError) {
      return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [], validStates: [] };
    }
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

  const givenRes = applyExampleGivens(ex, exFile, state, env, irArea, area, program, diags, callExt);
  hasCustomSetup = givenRes.hasCustomSetup;
  if (!givenRes.ok) {
    if (givenRes.abort !== undefined) {
      return handleAbort(givenRes.abort.err, givenRes.abort.span, givenRes.abort.message);
    }
    return { ok: false, skippedW411: false, hasCustomSetup, executedActions: [], reachableStates: [] };
  }

  const setupState = hasCustomSetup ? cloneRuntimeState(state, true, true) : undefined;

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
  const replaySteps: ExampleReplayStep[] = [];
  const reachableStates: RuntimeState[] = [];
  const validStates: RuntimeState[] = [curState];
  const seedCollection = options?.seedCollection === true;
  const temporalMem = initExampleTemporalMemory(curState, irArea, area, program, callExt);
  if (!seedCollection) {
    const initLawRes = checkInitialExampleLaws(curState, temporalMem.values, ex, irArea, area, program, callExt);
    if (!initLawRes.ok) {
      addDiag(diags, 'E401', exFile, ex.span, initLawRes.message, { area: area.areaName });
      return failOut();
    }
  }
  for (const stmt of ex.stmts) {
    const hooks = makeStateReaderHooks(curState, area, undefined, callExt, undefined, options?.onTraceHit);
    if (stmt.kind === 'let') {
      try {
        const val = evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks, stmt.declaredType);
        if (stmt.bind !== undefined) {
          const bindRes = matchAndBindIrStepPat(stmt.bind, val, env, `let in example "${ex.name}"`);
          if (!bindRes.ok) {
            addDiag(diags, bindRes.code, exFile, stmt.span, bindRes.message, { area: area.areaName });
            return failOut();
          }
        } else {
          if (stmt.declaredType !== undefined) {
            const validLet = checkValueMatchesType(val, stmt.declaredType, area, program, hooks, curState);
            if (!validLet.ok) {
              addDiag(diags, 'E407', exFile, stmt.span, `let ${stmt.name}: ${validLet.message}`, { area: area.areaName });
              return failOut();
            }
          }
          env.set(stmt.name, val);
        }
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
          : runRuntimeAction(callEntry, argVals, curState, area, program, undefined, callExt, options?.onTraceHit);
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
        if (res.status === 'ok' || res.status === 'refused') {
          executedSteps.push({ action: callEntry.name, argVals });
          replaySteps.push({ kind: 'action', name: callEntry.name, argVals });
        }
        if (res.status === 'ok') {
          options?.onTraceHit?.(`act:${area.areaName}::${callEntry.name}:ok`);
          validStates.push(res.nextState);
          if (!hasCustomSetup) reachableStates.push(res.nextState);
        }
      } else if (callEntry.kind === 'query' && callEntry.area === area.areaName) {
        if (res.status === 'ok' || res.status === 'refused') {
          replaySteps.push({ kind: 'query', name: callEntry.name, argVals });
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
        const bindRes = matchAndBindIrStepPat(stmt.bind, outcomeVal, env, `step "${callEntry.name}"`);
        if (!bindRes.ok) {
          addDiag(diags, bindRes.code, exFile, stmt.span, bindRes.message, { area: area.areaName });
          return failOut();
        }
      }
      curState = res.nextState;
      advanceExampleTemporalMemory(temporalMem, prevState, curState, irArea, area, program, callExt);
      if (!seedCollection) {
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
      }
    } else if (stmt.kind === 'expect' && !seedCollection) {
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
    executedSteps: ok ? executedSteps : [],
    replaySteps: ok ? replaySteps : [],
    ...(ok && setupState !== undefined ? { setupState } : {}),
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
  const customSetupExamples: CustomSetupExampleSeed[] = [];
  const queryReplayPlans: ExampleQueryReplayPlan[] = [];

  for (const ex of irArea.examples) {
    if (options?.onlyExampleNames !== undefined && !options.onlyExampleNames.has(ex.name)) continue;
    const tr = verifySingleExample(ex, irArea, area, program, diags, initialState, options);
    if (!tr.skippedW411) executedExamples.push(ex.name);
    if (tr.validStates !== undefined && tr.validStates.length > 0) allValidStates.push(...tr.validStates);
    if (!tr.ok) continue;
    if (!tr.hasCustomSetup && tr.executedSteps !== undefined && tr.executedSteps.length > 0) {
      exampleActionTraces.push(tr.executedSteps);
    }
    if (tr.hasCustomSetup && tr.setupState !== undefined) {
      customSetupExamples.push({
        initialState: tr.setupState,
        steps: tr.executedSteps ?? [],
        reachedStates: tr.validStates !== undefined ? tr.validStates.slice(1) : [],
      });
    }
    if (tr.replaySteps !== undefined && tr.replaySteps.length > 0) {
      let lastQueryIdx = -1;
      for (let i = tr.replaySteps.length - 1; i >= 0; i--) {
        if (tr.replaySteps[i]!.kind === 'query') {
          lastQueryIdx = i;
          break;
        }
      }
      if (lastQueryIdx >= 0 && (!tr.hasCustomSetup || tr.setupState !== undefined)) {
        queryReplayPlans.push({
          exampleName: ex.name,
          hasCustomSetup: tr.hasCustomSetup,
          ...(tr.hasCustomSetup && tr.setupState !== undefined ? { initialState: tr.setupState } : {}),
          steps: tr.replaySteps.slice(0, lastQueryIdx + 1),
        });
      }
    }
    for (const a of tr.executedActions) {
      exampleProvenActions.add(a);
      if (!tr.hasCustomSetup) s0ReachableActions.add(a);
    }
    if (!tr.hasCustomSetup) s0ReachableStates.push(...tr.reachableStates);
  }
  return {
    s0ReachableActions,
    s0ReachableStates,
    allValidStates,
    exampleProvenActions,
    executedExamples,
    exampleActionTraces,
    customSetupExamples,
    queryReplayPlans,
  };
}

export const verifyAreaExamples = verifyExamples;
