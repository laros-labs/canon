import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue, StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExample, IrExpr, IrOutcome } from '../ir/types.ts';
import { visitIrExpr, visitIrOutcome } from '../ir/visit.ts';
import { forEachSemType, unwrapType, type SemType } from '../types.ts';
import { cloneRuntimeState, createRuntimeInitialState } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { makeStateReaderHooks } from './types.ts';

export interface BoundSchemaTarget {
  readonly ownerArea: AreaEnv;
  readonly typeName: string;
  readonly clause: Extract<AreaEnv['header']['clauses'][number], { kind: 'binds_schema' }>;
}

/** Collects all `binds schema` clauses referenced anywhere inside `t`. */
export function collectBoundSchemaTargets(
  t: SemType,
  program: ProgramEnv,
  fallbackProgram?: ProgramEnv,
): BoundSchemaTarget[] {
  const out: BoundSchemaTarget[] = [];
  const seen = new Set<string>();
  forEachSemType(t, (n) => {
    const typeArea =
      n.kind === 'record' && n.name !== undefined
        ? (n.area ?? '')
        : n.kind === 'enum' ||
            n.kind === 'subset' ||
            n.kind === 'lattice' ||
            n.kind === 'opaque' ||
            n.kind === 'refined_alias' ||
            n.kind === 'union'
          ? n.area
          : '';
    const typeName = 'name' in n && typeof n.name === 'string' ? n.name : '';
    if (typeArea === '' || typeName === '') return;
    const key = `${typeArea}::${typeName}`;
    if (seen.has(key)) return;
    seen.add(key);
    const ownerArea = program.areas.get(typeArea);
    const clause =
      ownerArea?.header.clauses.find((c) => c.kind === 'binds_schema' && c.target.name.name === typeName) ??
      fallbackProgram?.areas.get(typeArea)?.header.clauses.find((c) => c.kind === 'binds_schema' && c.target.name.name === typeName);
    if (ownerArea !== undefined && clause !== undefined && clause.kind === 'binds_schema') {
      out.push({ ownerArea, typeName, clause });
    }
  });
  return out;
}

/** Returns `true` when `irEx` constructs or binds any value whose type has a `binds schema` clause. */
export function exampleUsesBoundSchema(
  irEx: IrExample,
  _area: AreaEnv,
  program: ProgramEnv,
  fallbackProgram?: ProgramEnv,
): boolean {
  for (const g of irEx.givens) {
    if (g.kind !== 'create' && collectBoundSchemaTargets(g.type, program, fallbackProgram).length > 0) return true;
  }
  for (const st of irEx.stmts) {
    if (st.kind === 'let' && collectBoundSchemaTargets(st.declaredType ?? st.type, program, fallbackProgram).length > 0) {
      return true;
    }
    if (st.kind === 'step' && st.bind !== undefined && collectBoundSchemaTargets(st.bind.type, program, fallbackProgram).length > 0) {
      return true;
    }
  }
  return false;
}

/** Collects `"areaFile::module::exportName"` keys for `binds fn` clauses invoked in `irEx`. */
export function collectCalledBindsFnEndpointKeys(
  irEx: IrExample,
  irArea: IrArea,
  program: ProgramEnv,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const a of program.areaOrder) {
    for (const c of a.header.clauses) {
      if (c.kind !== 'binds_fn') continue;
      if (exampleUsesExternalBindsFn(irEx, irArea, program, new Set([`${a.areaName}::${c.name.name}`]))) {
        keys.add(`${a.file}::${c.endpoint.module.value}::${c.endpoint.exportName.name}`);
      }
    }
  }
  return keys;
}

/** Evaluates `irEx` steps and returns every bound `given`, `let`, and `step` value paired with its static type. */
export function collectExampleEvaluatedValues(
  irEx: IrExample,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  callExternalFn?: StateReaderHooks['callExternalFn'],
):
  | { readonly ok: true; readonly values: readonly { readonly val: CanonValue; readonly type: SemType }[] }
  | { readonly ok: false; readonly message: string } {
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return { ok: false, message: init.error.message };

  let curState = cloneRuntimeState(init.state, true, true);
  const env = new Map<string, CanonValue>();
  const collected: { readonly val: CanonValue; readonly type: SemType }[] = [];

  for (const g of irEx.givens) {
    const hooks = makeStateReaderHooks(curState, area, undefined, callExternalFn);
    if (g.kind === 'assigned') {
      const val = evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks, g.type);
      env.set(g.name, val);
      collected.push({ val, type: g.type });
    } else if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      let val: CanonValue | null = null;
      if (u.kind === 'record' && g.fields !== undefined) {
        const fields = [...u.fields.entries()].flatMap(([fName, fType]) => {
          const fi = g.fields!.find((x) => x.name === fName);
          return fi !== undefined
            ? [{ name: fName, value: evalIrExpr(fi.value, env, irArea, area, program, undefined, 0, hooks, fType) }]
            : [];
        });
        val = { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
      } else if (u.kind !== 'atom' && u.kind !== 'entity') {
        val = defaultPlaceholderValue(g.type, area, program, curState);
      }
      if (val !== null) {
        env.set(g.name, val);
        collected.push({ val, type: g.type });
      }
    }
  }

  for (const st of irEx.stmts) {
    const hooks = makeStateReaderHooks(curState, area, undefined, callExternalFn);
    if (st.kind === 'let') {
      const val = evalIrExpr(st.value, env, irArea, area, program, undefined, 0, hooks, st.declaredType);
      env.set(st.name, val);
      collected.push({ val, type: st.declaredType ?? st.type });
    } else if (st.kind === 'step') {
      const targetArea = st.actionArea !== undefined ? (program.areas.get(st.actionArea) ?? area) : area;
      const callEntry = targetArea.callables.get(st.actionName) ?? area.callables.get(st.actionName) ?? area.importedCallables.get(st.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) continue;
      const argVals = st.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type));
      const res =
        callEntry.kind === 'query'
          ? stepRuntimeQuery(callEntry, argVals, curState, area, program, callExternalFn)
          : runRuntimeAction(callEntry, argVals, curState, area, program, undefined, callExternalFn);
      if (res.status !== 'ok' && res.status !== 'refused') continue;
      curState = res.nextState;
      if (st.bind !== undefined) {
        const val =
          st.bind.kind === 'plain' && ceHasError(callEntry)
            ? { kind: 'result' as const, ok: res.status === 'ok', value: res.status === 'ok' ? res.value : res.error }
            : res.status === 'ok'
              ? res.value
              : res.error;
        env.set(st.bind.name, val);
        collected.push({ val, type: st.bind.type });
      }
    }
  }

  return { ok: true, values: collected };
}

function ceHasError(entry: { readonly errorType: SemType }): boolean {
  return entry.errorType.kind !== 'never';
}

/** Returns `true` if a Core IR expression transitively references an external `binds fn` (optionally matching `targetKeys`). */
export function irExprUsesExternalBindsFn(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
  targetKeys?: ReadonlySet<string>,
): boolean {
  let found = false;
  const visitNode = (node: IrExpr, areaIr: IrArea): boolean | void => {
    if (found) return false;
    if (node.kind !== 'call') return;
    if (node.target.kind === 'binds_fn') {
      const targetArea = node.target.area ?? areaIr.areaName;
      if (targetKeys === undefined || targetKeys.has(`${targetArea}::${node.target.name}`)) {
        found = true;
        return false;
      }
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

/** Returns `true` if an `IrExample` block invokes any external `binds fn` (optionally filtered by `"area::fn"`). */
export function exampleUsesExternalBindsFn(
  ex: IrExample,
  irArea: IrArea,
  program: ProgramEnv,
  targetKeys?: ReadonlySet<string>,
): boolean {
  const uses = (e: IrExpr): boolean => irExprUsesExternalBindsFn(e, irArea, program, new Set(), targetKeys);
  for (const g of ex.givens) {
    if (g.kind === 'assigned' && uses(g.value)) return true;
    if ((g.kind === 'create' || g.kind === 'typed') && g.fields?.some((f) => uses(f.value))) return true;
  }
  for (const s of ex.stmts) {
    if (s.kind === 'let' && uses(s.value)) return true;
    if (s.kind === 'expect' && uses(s.expr)) return true;
    if (s.kind === 'step' && s.args.some((a) => uses(a))) return true;
  }
  return false;
}
