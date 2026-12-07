import type { Expr } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, type AreaEnv, type ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import { formatCanonValue, isExternalCallAbort, type CanonValue } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExample, IrExpr } from '../ir/types.ts';
import { formatSemType, unwrapType } from '../types.ts';
import { checkValueMatchesType, createRuntimeInitialState, evalIrCreateExpr, validatePostState } from './state.ts';
import { runRuntimeAction } from './step.ts';
import { makeStateReaderHooks } from './types.ts';

/** Returns `true` if a Core IR expression transitively references an external `binds fn`. */
export function irExprUsesExternalBindsFn(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
): boolean {
  switch (expr.kind) {
    case 'paren': case 'labeled':
      return irExprUsesExternalBindsFn(expr.kind === 'paren' ? expr.inner : expr.expr, irArea, program, visited);
    case 'unary': return irExprUsesExternalBindsFn(expr.operand, irArea, program, visited);
    case 'binary':
      return irExprUsesExternalBindsFn(expr.left, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.right, irArea, program, visited);
    case 'field': return irExprUsesExternalBindsFn(expr.target, irArea, program, visited);
    case 'record_update':
      return irExprUsesExternalBindsFn(expr.target, irArea, program, visited) ||
        expr.fields.some((f) => irExprUsesExternalBindsFn(f.value, irArea, program, visited));
    case 'record_lit': return expr.fields.some((f) => irExprUsesExternalBindsFn(f.value, irArea, program, visited));
    case 'set_lit': case 'list_lit': return expr.elements.some((el) => irExprUsesExternalBindsFn(el, irArea, program, visited));
    case 'map_of':
      return expr.entries.some((e) => irExprUsesExternalBindsFn(e.key, irArea, program, visited) || irExprUsesExternalBindsFn(e.value, irArea, program, visited));
    case 'list_comp':
      return irExprUsesExternalBindsFn(expr.expr, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.iter, irArea, program, visited) ||
        (expr.where !== undefined && irExprUsesExternalBindsFn(expr.where, irArea, program, visited));
    case 'quantified':
      return irExprUsesExternalBindsFn(expr.iter, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.body, irArea, program, visited);
    case 'if':
      return irExprUsesExternalBindsFn(expr.cond, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.thenExpr, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.elseExpr, irArea, program, visited);
    case 'let':
      return irExprUsesExternalBindsFn(expr.value, irArea, program, visited) ||
        irExprUsesExternalBindsFn(expr.body, irArea, program, visited);
    case 'match':
      return irExprUsesExternalBindsFn(expr.scrutinee, irArea, program, visited) ||
        expr.arms.some((a) => irExprUsesExternalBindsFn(a.expr, irArea, program, visited));
    case 'builtin': return expr.args.some((a) => irExprUsesExternalBindsFn(a, irArea, program, visited));
    case 'call': {
      if (expr.target.kind === 'binds_fn') return true;
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid') {
        const owner = expr.target.area !== undefined ? program.areas.get(expr.target.area) : undefined;
        const ownerIr = owner !== undefined ? getOrLowerArea(owner, program) : irArea;
        const key = `${ownerIr.areaName}::${expr.target.name}`;
        if (!visited.has(key)) {
          visited.add(key);
          const rule = ownerIr.rulesByName.get(expr.target.name);
          if (rule !== undefined) {
            if (rule.body.kind === 'expr') {
              if (irExprUsesExternalBindsFn(rule.body.expr, ownerIr, program, visited)) return true;
            } else {
              for (const sk of rule.body.skips) {
                if (irExprUsesExternalBindsFn(sk.condition, ownerIr, program, visited)) return true;
              }
              for (const br of rule.body.branches) {
                if ((br.condition !== undefined && irExprUsesExternalBindsFn(br.condition, ownerIr, program, visited)) ||
                  (br.outcome.kind === 'expr' && irExprUsesExternalBindsFn(br.outcome.expr, ownerIr, program, visited))) {
                  return true;
                }
              }
              if (rule.body.otherwise?.kind === 'expr' && irExprUsesExternalBindsFn(rule.body.otherwise.expr, ownerIr, program, visited)) {
                return true;
              }
            }
          }
        }
      }
      return expr.args.some((a) => irExprUsesExternalBindsFn(a, irArea, program, visited));
    }
    default: return false;
  }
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
): void {
  if (exampleUsesExternalBindsFn(ex, irArea, program)) {
    warnSkippedExample(diags, area, ex);
    return;
  }
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) {
    addDiag(diags, init.error.code, area.file, init.error.span, init.error.message, { area: area.areaName });
    return;
  }
  const state = init.state;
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
        const pool = state.entities.get(u.name);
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
            fv = defaultPlaceholderValue(fInfo.type, area, program, state);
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
      const pool = state.entities.get(g.entityName);
      if (pool === undefined || pool.live.size >= pool.bound) {
        addDiag(diags, 'E402', area.file, g.span, `Example "${ex.name}" exceeds entity bound for "${g.entityName}".`, { area: area.areaName });
        return;
      }
      let res: ReturnType<typeof evalIrCreateExpr>;
      try {
        res = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, state, hooks);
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

  let curState = state;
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
      const actEntry = area.callables.get(stmt.actionName) ?? area.importedCallables.get(stmt.actionName);
      if (actEntry === undefined || actEntry.kind !== 'action') return;
      let argVals: CanonValue[];
      try {
        argVals = stmt.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, actEntry.params[i]?.type));
      } catch (err) {
        if (isExternalCallAbort(err)) { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, 'E401', area.file, stmt.span, `Cannot evaluate arguments for "${actEntry.name}": ${err instanceof Error ? err.message : String(err)}`, { area: area.areaName });
        return;
      }
      const res = runRuntimeAction(actEntry, argVals, curState, area, program);
      if (res.status === 'error') {
        if (res.code === 'external_fn') { warnSkippedExample(diags, area, ex); return; }
        addDiag(diags, res.code === 'E407' ? 'E407' : 'E401', area.file, stmt.span, res.message, { area: area.areaName });
        return;
      }
      if (res.status === 'disabled') {
        addDiag(diags, 'E402', area.file, stmt.span, `Step "${actEntry.name}" is disabled in example "${ex.name}": ${res.detail}`, { area: area.areaName });
        return;
      }
      curState = res.nextState;
      const fallible = actEntry.errorType.kind !== 'never';
      if (stmt.bind !== undefined) {
        if (stmt.bind.kind === 'plain') {
          env.set(stmt.bind.name, fallible
            ? (res.status === 'ok' ? { kind: 'result', ok: true, value: res.value } : { kind: 'result', ok: false, value: res.error })
            : (res.status === 'ok' ? res.value : res.error));
        } else if (stmt.bind.kind === 'ok') {
          if (res.status === 'refused') {
            addDiag(diags, 'E402', area.file, stmt.span, `Expected step "${actEntry.name}" to succeed (ok), but it refused with ${formatCanonValue(res.error)}.`, { area: area.areaName });
            return;
          }
          env.set(stmt.bind.name, res.value);
        } else {
          if (res.status === 'ok') {
            addDiag(diags, 'E401', area.file, stmt.span, `Expected step "${actEntry.name}" to refuse (err), but it succeeded with ${formatCanonValue(res.value)}.`, { area: area.areaName });
            return;
          }
          env.set(stmt.bind.name, res.error);
        }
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
export function verifyExamples(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const irArea = getOrLowerArea(area, program);
  for (const ex of irArea.examples) verifySingleExample(ex, irArea, area, program, diags);
}

export const verifyAreaExamples = verifyExamples;
