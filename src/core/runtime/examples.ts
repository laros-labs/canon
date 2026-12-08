import type { Expr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, isExternalCallAbort, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExample, IrExpr, IrOutcome } from '../ir/types.ts';
import { visitIrExpr, visitIrOutcome } from '../ir/visit.ts';
import { formatSemType, unwrapType } from '../types.ts';
import { evaluateRuntimeAssumes } from './assumes.ts';
import {
  advanceExampleTemporalMemory,
  checkInitialExampleLaws,
  checkStepExampleLaws,
  initExampleTemporalMemory,
} from './example-laws.ts';
import { validateImportedRuntimeStates } from './imported-seed.ts';
import { checkValueMatchesType, cloneRuntimeState, createRuntimeInitialState, evalIrCreateExpr, validatePostState } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

/** Returns `true` if a Core IR expression transitively references an external `binds fn`. */
export function irExprUsesExternalBindsFn(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
): boolean {
  let found = false;
  const visitNode = (node: IrExpr, areaIr: IrArea): boolean | void => {
    if (found) return false;
    if (node.kind !== 'call') return;
    if (node.target.kind === 'binds_fn') {
      found = true;
      return false;
    }
    if (node.target.kind === 'rule' || node.target.kind === 'grid') {
      const owner = node.target.area !== undefined ? program.areas.get(node.target.area) : undefined;
      const ownerIr = owner !== undefined ? getOrLowerArea(owner, program) : areaIr;
      const key = `${ownerIr.areaName}::${node.target.name}`;
      if (!visited.has(key)) {
        visited.add(key);
        const rule = ownerIr.rulesByName.get(node.target.name);
        if (rule !== undefined) {
          if (rule.body.kind === 'expr') {
            checkExpr(rule.body.expr, ownerIr);
          } else {
            for (const sk of rule.body.skips) checkExpr(sk.condition, ownerIr);
            for (const br of rule.body.branches) {
              if (br.condition !== undefined) checkExpr(br.condition, ownerIr);
              checkOutcome(br.outcome, ownerIr);
            }
            if (rule.body.otherwise !== undefined) checkOutcome(rule.body.otherwise, ownerIr);
          }
        }
      }
    }
    if (found) return false;
  };
  const checkExpr = (e: IrExpr, areaIr: IrArea): void => {
    if (!found) visitIrExpr(e, (node) => visitNode(node, areaIr));
  };
  const checkOutcome = (o: IrOutcome, areaIr: IrArea): void => {
    if (!found) visitIrOutcome(o, (node) => visitNode(node, areaIr));
  };
  checkExpr(expr, irArea);
  return found;
}

/** Returns `true` if an AST `Expr` transitively references an external `binds fn`. */
export function exprUsesExternalBindsFn(expr: Expr, area: AreaEnv, program: ProgramEnv): boolean {
  const irArea = getOrLowerArea(area, program);
  const irExpr = lowerExpr(expr, { area, program, vars: new Map() });
  return irExprUsesExternalBindsFn(irExpr, irArea, program);
}

function warnSkippedExample(diags: Diagnostic[], area: AreaEnv, ex: IrExample): void {
  addDiag(diags, 'W411', area.file, ex.span, `Example "${ex.name}" skipped because it references external "binds fn" calls.`, {
    severity: 'warning',
    area: area.areaName,
  });
}

function exampleUsesExternalBindsFn(ex: IrExample, irArea: IrArea, program: ProgramEnv): boolean {
  for (const g of ex.givens) {
    if (g.kind === 'assigned' && irExprUsesExternalBindsFn(g.value, irArea, program)) return true;
    if ((g.kind === 'create' || g.kind === 'typed') && g.fields?.some((f) => irExprUsesExternalBindsFn(f.value, irArea, program))) return true;
  }
  for (const s of ex.stmts) {
    if (s.kind === 'let' && irExprUsesExternalBindsFn(s.value, irArea, program)) return true;
    if (s.kind === 'expect' && irExprUsesExternalBindsFn(s.expr, irArea, program)) return true;
    if (s.kind === 'step' && s.args.some((a) => irExprUsesExternalBindsFn(a, irArea, program))) return true;
  }
  return false;
}

/** Executes and verifies a single Core IR `IrExample` block, emitting `W411`/`E401`/`E402`/`E407`. */
export function verifySingleExample(
  ex: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  initialState?: RuntimeState,
): void {
  if (exampleUsesExternalBindsFn(ex, irArea, program)) {
    warnSkippedExample(diags, area, ex);
    return;
  }
  const init = initialState === undefined ? createRuntimeInitialState(area, program) : { state: initialState };
  if ('error' in init) {
    addDiag(diags, init.error.code, area.file, init.error.span, init.error.message, { area: area.areaName });
    return;
  }
  const state = initialState === undefined ? init.state : cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  const atomCursor = new Map<string, number>();

  for (const g of ex.givens) {
    const hooks = makeStateReaderHooks(state, area);
    if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = state.atoms.get(u.name) ?? [];
        if (idx > list.length) {
          addDiag(diags, 'E402', area.file, g.span, `Example "${ex.name}" exceeds atom bound for "${u.name}".`, { area: area.areaName });
          return;
        }
        if (g.fields !== undefined && g.fields.length > 0) {
          const customFields = new Map(state.atomFields.get(u.name)?.get(idx) ?? []);
          for (const fInit of g.fields) {
            try {
              customFields.set(fInit.name, evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, u.fields.get(fInit.name)));
            } catch (err) {
              if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
              addDiag(diags, 'E401', area.file, fInit.span, `Given atom field "${fInit.name}" error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
              return;
            }
          }
          state.atomFields.get(u.name)?.set(idx, customFields);
        }
        env.set(g.name, list[idx - 1]!);
      } else if (u.kind === 'entity') {
        const targetState = u.area === area.areaName ? state : state.imported?.get(u.area);
        const pool = targetState?.entities.get(u.name);
        if (pool === undefined || pool.live.size >= pool.bound) {
          addDiag(diags, 'E402', area.file, g.span, `Example "${ex.name}" exceeds entity bound for "${u.name}".`, { area: area.areaName });
          return;
        }
        const id = pool.nextId++;
        const fields = new Map<string, CanonValue>();
        const initMap = new Map((g.fields ?? []).map((f) => [f.name, f] as const));
        for (const [fName, fInfo] of u.fields) {
          const fInit = initMap.get(fName);
          let fv: CanonValue | null;
          if (fInit !== undefined) {
            try {
              fv = evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fInfo.type);
            } catch (err) {
              if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
              addDiag(diags, 'E401', area.file, fInit.span, `Given entity field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
              return;
            }
          } else {
            fv = defaultPlaceholderValue(fInfo.type, area, program, targetState!);
          }
          if (fv === null) {
            addDiag(diags, 'E407', area.file, g.span, `Cannot initialize field "${fName}" of entity "${u.name}" in given "${g.name}".`, { area: area.areaName });
            return;
          }
          fields.set(fName, fv);
        }
        pool.live.set(id, fields);
        env.set(g.name, { kind: 'handle', entityKind: u.name, id });
      } else if (u.kind === 'record' && g.fields !== undefined) {
        const fields: { name: string; value: CanonValue }[] = [];
        for (const [fName, fType] of u.fields) {
          const fInit = g.fields.find((fi) => fi.name === fName);
          if (fInit !== undefined) {
            try {
              fields.push({ name: fName, value: evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fType) });
            } catch (err) {
              if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
              addDiag(diags, 'E401', area.file, fInit.span, `Given record field "${fName}" error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
              return;
            }
          }
        }
        env.set(g.name, { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields });
      } else {
        const v = defaultPlaceholderValue(g.type, area, program, state);
        if (v === null) {
          addDiag(diags, 'E402', area.file, g.span, `Cannot synthesize value for given "${g.name}" (${formatSemType(g.type)}).`, { area: area.areaName });
          return;
        }
        env.set(g.name, v);
      }
    } else if (g.kind === 'create') {
      const targetState = g.entityArea === area.areaName ? state : state.imported?.get(g.entityArea);
      const pool = targetState?.entities.get(g.entityName);
      if (targetState === undefined || pool === undefined || pool.live.size >= pool.bound) {
        addDiag(diags, 'E402', area.file, g.span, `Example "${ex.name}" exceeds entity bound for "${g.entityName}".`, { area: area.areaName });
        return;
      }
      let res: ReturnType<typeof evalIrCreateExpr>;
      try {
        res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, targetState, hooks);
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, g.span, `Given create evaluation error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
        return;
      }
      if ('error' in res) { addDiag(diags, 'E407', area.file, g.span, res.error, { area: area.areaName }); return; }
      pool.live.set(res.instance.id, res.instance.fields);
      pool.nextId = res.instance.id + 1;
      env.set(g.name, { kind: 'handle', entityKind: res.instance.entityKind, id: res.instance.id });
    } else {
      try {
        env.set(g.name, evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks));
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, g.span, `Given evaluation error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
        return;
      }
    }
  }

  const initialValid = validatePostState(state, area, program);
  if (!initialValid.ok) { addDiag(diags, 'E407', area.file, ex.span, initialValid.message, { area: area.areaName }); return; }

  const impValid = validateImportedRuntimeStates(state, area, program, validatePostState);
  if (!impValid.ok) { addDiag(diags, impValid.code, area.file, ex.span, impValid.message, { area: area.areaName }); return; }

  const assumeRes = evaluateRuntimeAssumes(state, irArea, area, program);
  if (!assumeRes.ok) {
    addDiag(diags, 'E401', area.file, ex.span, `Example "${ex.name}" violates assume "${assumeRes.assumeName}": ${assumeRes.message}`, { area: area.areaName });
    return;
  }

  let curState = state;
  const temporalMem = initExampleTemporalMemory(curState, irArea, area, program);
  const initLawRes = checkInitialExampleLaws(curState, temporalMem.values, ex, irArea, area, program);
  if (!initLawRes.ok) {
    addDiag(diags, 'E401', area.file, ex.span, initLawRes.message, { area: area.areaName });
    return;
  }
  for (const stmt of ex.stmts) {
    const hooks = makeStateReaderHooks(curState, area);
    if (stmt.kind === 'let') {
      try {
        const val = evalIrExpr(stmt.value, env, irArea, area, program, undefined, 0, hooks, stmt.declaredType);
        if (stmt.declaredType !== undefined) {
          const validLet = checkValueMatchesType(val, stmt.declaredType, area, program, hooks, curState);
          if (!validLet.ok) { addDiag(diags, 'E407', area.file, stmt.span, `let ${stmt.name}: ${validLet.message}`, { area: area.areaName }); return; }
        }
        env.set(stmt.name, val);
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, stmt.span, `Error evaluating example let "${stmt.name}": ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
        return;
      }
    } else if (stmt.kind === 'step') {
      const targetArea = stmt.actionArea !== undefined ? (program.areas.get(stmt.actionArea) ?? area) : area;
      const callEntry = targetArea.callables.get(stmt.actionName) ?? area.callables.get(stmt.actionName) ?? area.importedCallables.get(stmt.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) return;
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type));
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, stmt.span, `Cannot evaluate arguments for "${callEntry.name}": ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
        return;
      }
      const res = callEntry.kind === 'query'
        ? stepRuntimeQuery(callEntry, argVals, curState, area, program)
        : runRuntimeAction(callEntry, argVals, curState, area, program);
      if (res.status === 'error') {
        if (res.code === 'external_fn') { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, res.code === 'E407' ? 'E407' : 'E401', area.file, stmt.span, res.message, { area: area.areaName });
        return;
      }
      if (res.status === 'disabled') {
        addDiag(diags, 'E402', area.file, stmt.span, `Step "${callEntry.name}" is disabled in example "${ex.name}": ${res.detail}`, { area: area.areaName });
        return;
      }
      const prevState = curState;
      const fallible = callEntry.errorType.kind !== 'never';
      const outcomeVal: CanonValue = fallible
        ? (res.status === 'ok' ? { kind: 'result', ok: true, value: res.value } : { kind: 'result', ok: false, value: res.error })
        : (res.status === 'ok' ? res.value : res.error);
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') {
          env.set(stmt.bind.name, outcomeVal);
        } else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') {
            addDiag(diags, 'E402', area.file, stmt.span, `Expected step "${callEntry.name}" to succeed (ok), but it refused with ${formatCanonValue(res.error)}.`, { area: area.areaName });
            return;
          }
          env.set(stmt.bind.name, res.value);
        } else {
          if (res.status === 'ok') {
            addDiag(diags, 'E401', area.file, stmt.span, `Expected step "${callEntry.name}" to refuse (err), but it succeeded with ${formatCanonValue(res.value)}.`, { area: area.areaName });
            return;
          }
          env.set(stmt.bind.name, res.error);
        }
      }
      curState = res.nextState;
      advanceExampleTemporalMemory(temporalMem, prevState, curState, irArea, area, program);
      const stepLawRes = checkStepExampleLaws(
        prevState, curState, callEntry.name, argVals, outcomeVal, temporalMem.values, ex, irArea, area, program,
        callEntry.kind, callEntry.area,
      );
      if (!stepLawRes.ok) {
        addDiag(diags, 'E401', area.file, stmt.span, stepLawRes.message, { area: area.areaName });
        return;
      }
    } else if (stmt.kind === 'expect') {
      try {
        const res = evalIrExpr(stmt.expr, env, irArea, area, program, undefined, 0, hooks, { kind: 'bool' });
        if (res.kind !== 'bool' || !res.value) {
          addDiag(diags, 'E401', area.file, stmt.span, `Example "${ex.name}" assertion failed: expected true, got ${formatCanonValue(res)}.`, { area: area.areaName });
        }
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, stmt.span, `Example "${ex.name}" assertion error: ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
      }
    }
  }
}

/** Verifies every `IrExample` in `area` using lowered Core IR. */
export function verifyExamples(
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  initialState?: RuntimeState,
): void {
  const irArea = getOrLowerArea(area, program);
  for (const ex of irArea.examples) verifySingleExample(ex, irArea, area, program, diags, initialState);
}

export const verifyAreaExamples = verifyExamples;
