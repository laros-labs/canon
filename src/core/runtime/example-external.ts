import type { Expr } from '../ast.ts';
import type { AreaEnv, ProgramEnv } from '../env.ts';
import { defaultPlaceholderValue } from '../eval/enumerate.ts';
import { evalIrExpr } from '../eval/ir-exec.ts';
import type { CanonValue, StateReaderHooks } from '../eval/values.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import { lowerExpr } from '../ir/lower-expr.ts';
import type { IrArea, IrExample, IrExpr } from '../ir/types.ts';
import { irExprHasDependency } from '../ir/dependencies.ts';
import { visitIrEffect } from '../ir/visit.ts';
import { clauseMatchesTarget } from '../target.ts';
import { forEachSemType, typeEquals, unwrapType, type SemType } from '../types.ts';
import { cloneRuntimeState, createRuntimeInitialState, evalIrCreateExpr } from './state.ts';
import { runRuntimeAction, stepRuntimeQuery } from './step.ts';
import { collectIrStepBindLeaves, matchAndBindIrStepPat } from './step-bind.ts';
import { makeStateReaderHooks, type RuntimeState } from './types.ts';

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
  targetFilter?: string,
): BoundSchemaTarget[] {
  const out: BoundSchemaTarget[] = [];
  const seen = new Set<string>();
  const pushTarget = (ownerArea: AreaEnv | undefined, typeName: string, clause: AreaEnv['header']['clauses'][number] | undefined): void => {
    if (ownerArea === undefined || clause === undefined || clause.kind !== 'binds_schema') return;
    const key = `${ownerArea.areaName}::${typeName}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ownerArea, typeName, clause });
  };
  const matchesTargetClause = (c: AreaEnv['header']['clauses'][number], typeName: string): boolean =>
    c.kind === 'binds_schema' &&
    c.target.name.name === typeName &&
    (targetFilter === undefined || clauseMatchesTarget(c.forTarget?.name, targetFilter));

  forEachSemType(t, n => {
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
    if (typeArea !== '' && typeName !== '') {
      const ownerArea = program.areas.get(typeArea);
      const clause =
        ownerArea?.header.clauses.find(c => matchesTargetClause(c, typeName)) ??
        fallbackProgram?.areas.get(typeArea)?.header.clauses.find(c => matchesTargetClause(c, typeName));
      pushTarget(ownerArea, typeName, clause);
      return;
    }
    if (n.kind === 'record' && n.name === undefined) {
      for (const area of program.areaOrder) {
        const clauses = [...area.header.clauses, ...(fallbackProgram?.areas.get(area.areaName)?.header.clauses ?? [])];
        for (const c of clauses) {
          if (c.kind !== 'binds_schema') continue;
          if (targetFilter !== undefined && !clauseMatchesTarget(c.forTarget?.name, targetFilter)) continue;
          const tName = c.target.name.name;
          const targetArea = c.target.area !== undefined ? (program.areas.get(c.target.area.name) ?? area) : area;
          if (n.displayName === tName && (n.area === undefined || n.area === targetArea.areaName)) {
            pushTarget(targetArea, tName, c);
            continue;
          }
          const tEntry = targetArea.types.get(tName) ?? area.types.get(tName);
          if (
            tEntry !== undefined &&
            tEntry.semType.kind === 'record' &&
            tEntry.semType.name === undefined &&
            typeEquals(tEntry.semType, n)
          ) {
            pushTarget(targetArea, tName, c);
          }
        }
      }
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
  targetFilter?: string,
): boolean {
  for (const g of irEx.givens) {
    if (
      g.kind !== 'create' &&
      g.kind !== 'given_fn' &&
      collectBoundSchemaTargets(g.type, program, fallbackProgram, targetFilter).length > 0
    )
      return true;
  }
  for (const st of irEx.stmts) {
    if (
      st.kind === 'let' &&
      (st.bind !== undefined
        ? collectIrStepBindLeaves(st.bind).some(
            leaf => collectBoundSchemaTargets(leaf.type, program, fallbackProgram, targetFilter).length > 0,
          )
        : collectBoundSchemaTargets(st.declaredType ?? st.type, program, fallbackProgram, targetFilter).length > 0)
    ) {
      return true;
    }
    if (
      st.kind === 'step' &&
      st.bind !== undefined &&
      collectIrStepBindLeaves(st.bind).some(leaf => collectBoundSchemaTargets(leaf.type, program, fallbackProgram, targetFilter).length > 0)
    ) {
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
  targetFilter?: string,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const a of program.areaOrder) {
    for (const c of a.header.clauses) {
      if (c.kind !== 'binds_fn') continue;
      if (targetFilter !== undefined && !clauseMatchesTarget(c.forTarget?.name, targetFilter)) continue;
      if (exampleUsesExternalBindsFn(irEx, irArea, program, new Set([`${a.areaName}::${c.name.name}`]))) {
        keys.add(`${a.file}::${c.endpoint.module.value}::${c.endpoint.exportName.name}`);
      }
    }
  }
  return keys;
}

/** Recursively collects evaluated values whose static type (or nested container element) matches `targetArea::targetName`. */
export function collectMatchingSchemaValues(
  val: CanonValue,
  type: SemType,
  targetArea: string,
  targetName: string,
  out: { readonly val: CanonValue; readonly type: SemType }[],
  program?: ProgramEnv,
): void {
  const u = unwrapType(type);
  const targetAliasType = program?.areas.get(targetArea)?.types.get(targetName)?.semType;
  const matchesStructuralRecordAlias =
    u.kind === 'record' &&
    u.name === undefined &&
    ((u.displayName === targetName && (u.area === undefined || u.area === targetArea)) ||
      (val.kind === 'record' && val.typeName === targetName) ||
      (targetAliasType !== undefined &&
        targetAliasType.kind === 'record' &&
        targetAliasType.name === undefined &&
        typeEquals(targetAliasType, u)));
  if (
    (type.kind === 'refined_alias' && type.area === targetArea && type.name === targetName) ||
    ('name' in u && u.name === targetName && ('area' in u ? (u.area ?? targetArea) === targetArea : true)) ||
    matchesStructuralRecordAlias
  ) {
    out.push({ val, type });
  }
  if (u.kind === 'option' && val.kind === 'option' && val.value !== null) {
    collectMatchingSchemaValues(val.value, u.elem, targetArea, targetName, out, program);
  } else if ((u.kind === 'list' || u.kind === 'set') && (val.kind === 'list' || val.kind === 'set')) {
    for (const el of val.elements) collectMatchingSchemaValues(el, u.elem, targetArea, targetName, out, program);
  } else if (u.kind === 'tuple' && val.kind === 'tuple') {
    val.elements.forEach((el, i) => {
      if (u.elems[i] !== undefined) collectMatchingSchemaValues(el, u.elems[i]!, targetArea, targetName, out, program);
    });
  } else if (u.kind === 'result' && val.kind === 'result') {
    collectMatchingSchemaValues(val.value, val.ok ? u.ok : u.err, targetArea, targetName, out, program);
  } else if (u.kind === 'record' && val.kind === 'record') {
    for (const f of val.fields) {
      const ft = u.fields.get(f.name);
      if (ft !== undefined) collectMatchingSchemaValues(f.value, ft, targetArea, targetName, out, program);
    }
  } else if (u.kind === 'map' && val.kind === 'map') {
    for (const { key, value } of val.entries) {
      collectMatchingSchemaValues(key, u.key, targetArea, targetName, out, program);
      collectMatchingSchemaValues(value, u.value, targetArea, targetName, out, program);
    }
  } else if (u.kind === 'union' && val.kind === 'union') {
    const vTypes = u.variants.get(val.variant);
    if (vTypes !== undefined) {
      val.args.forEach((arg, i) => {
        const at = vTypes[i];
        if (at !== undefined) collectMatchingSchemaValues(arg, at, targetArea, targetName, out, program);
      });
    }
  }
}

/** Initializes a fresh cloned `RuntimeState` for stepping an `IrExample`. */
export function initExampleRuntimeEnv(
  area: AreaEnv,
  program: ProgramEnv,
):
  | { readonly ok: true; readonly state: RuntimeState; readonly env: Map<string, CanonValue>; readonly atomCursor: Map<string, number> }
  | { readonly ok: false; readonly message: string } {
  const init = createRuntimeInitialState(area, program);
  if ('error' in init) return { ok: false, message: init.error.message };
  return { ok: true, state: cloneRuntimeState(init.state, true, true), env: new Map(), atomCursor: new Map() };
}

/** Allocates and seeds a `given x: Entity { ... }` instance in `targetState`'s pool. */
export function seedExampleEntityGiven(
  u: Extract<SemType, { kind: 'entity' }>,
  givenFields: readonly { readonly name: string; readonly value: import('../ir/types.ts').IrExpr }[] | undefined,
  env: ReadonlyMap<string, CanonValue>,
  irArea: IrArea,
  area: AreaEnv,
  program: ProgramEnv,
  targetState: RuntimeState,
  hooks: StateReaderHooks,
  requireAllFields: boolean,
): { readonly ok: true; readonly handle: CanonValue } | { readonly ok: false; readonly message: string } {
  const pool = targetState.entities.get(u.name);
  if (pool === undefined || pool.live.size >= pool.bound) {
    return { ok: false, message: `Given exceeds entity bound for "${u.name}".` };
  }
  const id = pool.nextId++;
  const fields = new Map<string, CanonValue>();
  const initMap = new Map((givenFields ?? []).map(f => [f.name, f] as const));
  for (const [fName, fInfo] of u.fields) {
    const fInit = initMap.get(fName);
    const fv =
      fInit !== undefined
        ? evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, fInfo.type)
        : defaultPlaceholderValue(fInfo.type, area, program, targetState);
    if (fv === null) {
      if (requireAllFields) return { ok: false, message: `Cannot initialize field "${fName}" of "${u.name}".` };
      continue;
    }
    fields.set(fName, fv);
  }
  pool.live.set(id, fields);
  return { ok: true, handle: { kind: 'handle', entityKind: u.name, id } };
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
  const runtimeInit = initExampleRuntimeEnv(area, program);
  if (!runtimeInit.ok) return runtimeInit;

  let curState = runtimeInit.state;
  const { env, atomCursor } = runtimeInit;
  const collected: { readonly val: CanonValue; readonly type: SemType }[] = [];

  for (const g of irEx.givens) {
    const hooks = makeStateReaderHooks(curState, area, undefined, callExternalFn);
    if (g.kind === 'assigned') {
      const val = evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks, g.type);
      env.set(g.name, val);
      collected.push({ val, type: g.type });
    } else if (g.kind === 'state') {
      const targetState = g.area === undefined || g.area === area.areaName ? curState : curState.imported?.get(g.area);
      if (targetState === undefined) continue;
      const val = evalIrExpr(g.value, env, irArea, area, program, undefined, 0, hooks, g.type);
      targetState.state.set(g.field, val);
      collected.push({ val, type: g.type });
    } else if (g.kind === 'create') {
      const targetState = g.entityArea === area.areaName ? curState : curState.imported?.get(g.entityArea);
      const pool = targetState?.entities.get(g.entityName);
      if (targetState === undefined || pool === undefined) continue;
      const created = evalIrCreateExpr(g.entityName, g.fields, g.span, new Map(), env, irArea, area, program, targetState, hooks);
      if ('error' in created) return { ok: false, message: created.error };
      pool.live.set(created.instance.id, new Map(created.instance.fields));
      const val: CanonValue = { kind: 'handle', entityKind: created.instance.entityKind, id: created.instance.id };
      env.set(g.name, val);
      collected.push({ val, type: g.entityType });
    } else if (g.kind === 'typed') {
      const u = unwrapType(g.type);
      let val: CanonValue | null = null;
      if (u.kind === 'atom') {
        const idx = atomCursor.get(u.name) ?? 1;
        atomCursor.set(u.name, idx + 1);
        const list = curState.atoms.get(u.name) ?? [];
        if (idx <= list.length) {
          if (g.fields !== undefined && g.fields.length > 0) {
            const cf = new Map(curState.atomFields.get(u.name)?.get(idx) ?? []);
            for (const fInit of g.fields) {
              cf.set(fInit.name, evalIrExpr(fInit.value, env, irArea, area, program, undefined, 0, hooks, u.fields.get(fInit.name)));
            }
            curState.atomFields.get(u.name)?.set(idx, cf);
          }
          val = list[idx - 1] ?? null;
        }
      } else if (u.kind === 'entity') {
        const targetState = u.area === area.areaName ? curState : curState.imported?.get(u.area);
        if (targetState !== undefined) {
          const seeded = seedExampleEntityGiven(u, g.fields, env, irArea, area, program, targetState, hooks, false);
          if (seeded.ok) val = seeded.handle;
        }
      } else if (u.kind === 'record' && g.fields !== undefined) {
        const fields = [...u.fields.entries()].flatMap(([fName, fType]) => {
          const fi = g.fields!.find(x => x.name === fName);
          return fi !== undefined
            ? [{ name: fName, value: evalIrExpr(fi.value, env, irArea, area, program, undefined, 0, hooks, fType) }]
            : [];
        });
        val = { kind: 'record', ...(u.name !== undefined ? { typeName: u.name } : {}), fields };
      } else {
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
      if (st.bind !== undefined) {
        if (!matchAndBindIrStepPat(st.bind, val, env, `let in example "${irEx.name}"`).ok) continue;
        for (const leaf of collectIrStepBindLeaves(st.bind)) {
          const lv = env.get(leaf.name);
          if (lv !== undefined) collected.push({ val: lv, type: leaf.type });
        }
      } else {
        env.set(st.name, val);
        collected.push({ val, type: st.declaredType ?? st.type });
      }
    } else if (st.kind === 'step') {
      const targetArea = st.actionArea !== undefined ? (program.areas.get(st.actionArea) ?? area) : area;
      const callEntry =
        targetArea.callables.get(st.actionName) ?? area.callables.get(st.actionName) ?? area.importedCallables.get(st.actionName);
      if (callEntry === undefined || (callEntry.kind !== 'action' && callEntry.kind !== 'query')) continue;
      const argVals = st.args.map((a, i) => evalIrExpr(a, env, irArea, area, program, undefined, 0, hooks, callEntry.params[i]?.type));
      const res =
        callEntry.kind === 'query'
          ? stepRuntimeQuery(callEntry, argVals, curState, area, program, callExternalFn)
          : runRuntimeAction(callEntry, argVals, curState, area, program, undefined, callExternalFn);
      if (res.status !== 'ok' && res.status !== 'refused') continue;
      curState = res.nextState;
      if (st.bind !== undefined) {
        const outcomeVal: CanonValue = ceHasError(callEntry)
          ? { kind: 'result' as const, ok: res.status === 'ok', value: res.status === 'ok' ? res.value : res.error }
          : res.status === 'ok'
            ? res.value
            : res.error;
        if (!matchAndBindIrStepPat(st.bind, outcomeVal, env, `step "${callEntry.name}"`).ok) continue;
        for (const leaf of collectIrStepBindLeaves(st.bind)) {
          const lv = env.get(leaf.name);
          if (lv !== undefined) collected.push({ val: lv, type: leaf.type });
        }
      }
    }
  }

  return { ok: true, values: collected };
}

function ceHasError(entry: { readonly errorType: SemType }): boolean {
  return entry.errorType.kind !== 'never';
}

/** Returns `true` if a Core IR expression transitively references an external `binds fn` or `extern fn`. */
function irExprUsesHostCallable(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  wantExternFn: boolean,
  visited: Set<string> = new Set(),
  targetKeys?: ReadonlySet<string>,
): boolean {
  return irExprHasDependency(
    expr,
    irArea,
    program,
    (node, owner) => {
      if (node.kind !== 'call' || node.target.kind !== 'binds_fn') return false;
      const areaName = node.target.area ?? owner.areaName;
      const callable = program.areas.get(areaName)?.callables.get(node.target.name);
      if (callable?.kind !== 'binds_fn') return false;
      const isExt = callable.isExternFn === true;
      if (isExt !== wantExternFn) return false;
      return targetKeys === undefined || targetKeys.has(`${areaName}::${node.target.name}`);
    },
    visited,
  );
}

/** Returns `true` if a Core IR expression transitively references an external `binds fn` (optionally matching `targetKeys`). */
export function irExprUsesExternalBindsFn(
  expr: IrExpr,
  irArea: IrArea,
  program: ProgramEnv,
  visited: Set<string> = new Set(),
  targetKeys?: ReadonlySet<string>,
): boolean {
  return irExprUsesHostCallable(expr, irArea, program, false, visited, targetKeys);
}

/** Returns `true` if an AST `Expr` transitively references an external `binds fn`. */
export function exprUsesExternalBindsFn(expr: Expr, area: AreaEnv, program: ProgramEnv): boolean {
  const irArea = getOrLowerArea(area, program);
  const irExpr = lowerExpr(expr, { area, program, vars: new Map() });
  return irExprUsesExternalBindsFn(irExpr, irArea, program);
}

function exampleUsesHostCallable(
  ex: IrExample,
  irArea: IrArea,
  program: ProgramEnv,
  wantExternFn: boolean,
  targetKeys?: ReadonlySet<string>,
): boolean {
  const uses = (e: IrExpr): boolean => irExprUsesHostCallable(e, irArea, program, wantExternFn, new Set(), targetKeys);
  for (const g of ex.givens) {
    if (g.kind === 'given_fn') continue;
    if ((g.kind === 'assigned' || g.kind === 'state') && uses(g.value)) return true;
    if ((g.kind === 'create' || g.kind === 'typed') && g.fields?.some(f => uses(f.value))) return true;
  }
  for (const s of ex.stmts) {
    if (s.kind === 'let' && uses(s.value)) return true;
    if (s.kind === 'expect' && uses(s.expr)) return true;
    if (s.kind === 'step') {
      if (s.args.some(a => uses(a))) return true;
      const targetArea = s.actionArea !== undefined ? program.areas.get(s.actionArea) : undefined;
      const targetIr = targetArea !== undefined ? getOrLowerArea(targetArea, program) : irArea;
      const act = targetIr.actions.find(a => a.name === s.actionName);
      if (act !== undefined) {
        if (act.requires.some(r => uses(r))) return true;
        if (act.returnExpr !== undefined && uses(act.returnExpr)) return true;
        for (const pe of act.preEffects) {
          if (pe.kind === 'let_expr' && uses(pe.value)) return true;
          if ((pe.kind === 'create' || pe.kind === 'create_each') && pe.fields.some(f => uses(f.value))) return true;
          if (pe.kind === 'create_each' && uses(pe.iter)) return true;
          if (pe.kind === 'create' && pe.when !== undefined && uses(pe.when)) return true;
          if (pe.kind === 'choose' && ((pe.domain.kind === 'in' && uses(pe.domain.iter)) || (pe.where !== undefined && uses(pe.where))))
            return true;
          if (pe.kind === 'refuse' && (uses(pe.condition) || uses(pe.errorExpr))) return true;
        }
        let effHit = false;
        for (const eff of act.effects) {
          visitIrEffect(eff, node => {
            if (effHit) return false;
            if (uses(node)) {
              effHit = true;
              return false;
            }
          });
          if (effHit) return true;
        }
      }
    }
  }
  if (irArea.invariants.some(inv => uses(inv.expr))) return true;
  return false;
}

/** Returns `true` if an `IrExample` block invokes any external `binds fn` (optionally filtered by `"area::fn"`). */
export function exampleUsesExternalBindsFn(ex: IrExample, irArea: IrArea, program: ProgramEnv, targetKeys?: ReadonlySet<string>): boolean {
  return exampleUsesHostCallable(ex, irArea, program, false, targetKeys);
}

/** Returns `true` if an `IrExample` block invokes any `extern fn` (excluding legacy `binds fn`). */
export function exampleUsesExternFn(ex: IrExample, irArea: IrArea, program: ProgramEnv, targetKeys?: ReadonlySet<string>): boolean {
  return exampleUsesHostCallable(ex, irArea, program, true, targetKeys);
}

/** Returns `true` if an `IrExample` block invokes any external `binds fn` targeting `targetFilter`. */
export function exampleUsesExternalBindsFnForTarget(ex: IrExample, irArea: IrArea, program: ProgramEnv, targetFilter: string): boolean {
  const keys = new Set<string>();
  for (const a of program.areaOrder) {
    for (const c of a.header.clauses) {
      if (c.kind === 'binds_fn' && c.sig !== undefined && clauseMatchesTarget(c.forTarget?.name, targetFilter)) {
        keys.add(`${a.areaName}::${c.name.name}`);
      }
    }
  }
  return keys.size > 0 && exampleUsesExternalBindsFn(ex, irArea, program, keys);
}
