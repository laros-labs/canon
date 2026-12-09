import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue, evalIrExpr, type CanonValue, type StateReaderHooks } from '../evaluator.ts';
import type { IrArea, IrExample } from '../ir/types.ts';
import { forEachSemType, unwrapType, type SemType } from '../types.ts';
import { cloneRuntimeState, createRuntimeInitialState } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { makeStateReaderHooks } from './types.ts';

export interface BoundSchemaTarget {
  readonly ownerArea: AreaEnv;
  readonly typeName: string;
  readonly clause: Extract<AreaEnv['header']['clauses'][number], { kind: 'binds_schema' }>;
}

/** Collects all `binds schema` targets referenced transitively by `t`. */
export function collectBoundSchemaTargets(
  t: SemType,
  program: ProgramEnv,
  fallbackProgram?: ProgramEnv,
): BoundSchemaTarget[] {
  const out: BoundSchemaTarget[] = [];
  const seen = new Set<string>();
  forEachSemType(t, (n) => {
    let typeArea = '';
    let typeName = '';
    if (
      n.kind === 'enum' ||
      n.kind === 'subset' ||
      n.kind === 'lattice' ||
      n.kind === 'opaque' ||
      n.kind === 'refined_alias' ||
      n.kind === 'union'
    ) {
      typeArea = n.area;
      typeName = n.name;
    } else if (n.kind === 'record' && n.name !== undefined) {
      typeArea = n.area ?? '';
      typeName = n.name;
    }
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

/** Returns `true` if `irEx` constructs or binds values whose types have `binds schema` clauses. */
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

/** Evaluates `irEx` against the pure spec runtime and returns all bound values paired with their `binds schema` targets. */
export function collectExampleBoundSchemaItems(params: {
  readonly irEx: IrExample;
  readonly irArea: IrArea;
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly callExternalFn?: StateReaderHooks['callExternalFn'];
}): { readonly ok: true; readonly items: readonly { readonly val: CanonValue; readonly type: SemType }[] } | { readonly ok: false; readonly message: string } {
  const { irEx, irArea, area, program, callExternalFn } = params;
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
      const res = callEntry.kind === 'query'
        ? stepRuntimeQuery(callEntry, argVals, curState, area, program, callExternalFn)
        : runRuntimeAction(callEntry, argVals, curState, area, program, undefined, callExternalFn);
      if (res.status !== 'ok' && res.status !== 'refused') continue;
      curState = res.nextState;
      if (st.bind !== undefined) {
        const val = st.bind.kind === 'plain' && callEntry.errorType.kind !== 'never'
          ? { kind: 'result' as const, ok: res.status === 'ok', value: res.status === 'ok' ? res.value : res.error }
          : res.status === 'ok' ? res.value : res.error;
        env.set(st.bind.name, val);
        collected.push({ val, type: st.bind.type });
      }
    }
  }

  return { ok: true, items: collected };
}
