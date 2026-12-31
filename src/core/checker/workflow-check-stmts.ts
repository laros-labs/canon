/**
 * Helper checkers for `wf_match` and `wf_step_sleep` statements inside workflows.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, TypeRef, WorkflowDecl, WorkflowStmt } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ParamInfo, type ProgramEnv } from '../env.ts';
import { extractConstInt } from '../env-resolve-builtins.ts';
import { bindLocal, cloneContext, makeBaseContext, synthExpr, type CheckContext } from '../expr.ts';
import { checkPattern } from '../expr/patterns.ts';
import { formatSemType, unwrapType, type SemType } from '../types.ts';
import { checkExprGhostDependency, checkWorkflowArgs, resolveWorkflowStepTarget } from './workflow-check.ts';

function isIntOrDuration(raw: SemType): boolean {
  let cur = raw;
  const seen = new WeakSet<object>();
  while (cur.kind === 'refined_alias' && !seen.has(cur)) {
    seen.add(cur);
    cur = cur.base;
  }
  const u = unwrapType(cur);
  return u.kind === 'int' || u.kind === 'duration' || (u.kind === 'refined' && u.base === 'int');
}

export function isCatchAllWfPattern(pat: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>['arms'][number]['pattern']): boolean {
  if (pat.kind === 'wildcard') return true;
  if (pat.kind === 'binder') return pat.subset === undefined;
  if (pat.kind === 'paren') return isCatchAllWfPattern(pat.inner);
  if (pat.kind === 'any_of') return pat.items.some(it => isCatchAllWfPattern(it));
  return false;
}

type WfPat = Extract<WorkflowStmt, { readonly kind: 'wf_match' }>['arms'][number]['pattern'];

function collectFlatWfPats(stmt: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>): WfPat[] {
  const flat: WfPat[] = [];
  const visit = (p: WfPat): void => {
    if (p.kind === 'paren') visit(p.inner);
    else if (p.kind === 'any_of') for (const it of p.items) visit(it);
    else flat.push(p);
  };
  for (const a of stmt.arms) visit(a.pattern);
  return flat;
}

function resolveSubsetMembers(ref: TypeRef, area: AreaEnv, program: ProgramEnv): readonly string[] | null {
  const targetArea = ref.area !== undefined ? program.areas.get(ref.area.name) : area;
  const te =
    targetArea?.types.get(ref.name.name) ??
    (ref.area === undefined ? area.importedTypes.get(ref.name.name) : undefined);
  if (te === undefined) return null;
  const u = unwrapType(te.semType);
  return u.kind === 'subset' || u.kind === 'enum' || u.kind === 'lattice' ? u.members : null;
}

function checkNamedMembersExhaustive(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>,
  flat: readonly WfPat[],
  expected: readonly string[],
  typeName: string,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  isUnion: boolean,
): boolean {
  const covered = new Set<string>();
  for (const p of flat) {
    if (p.kind === 'variant') {
      if (isUnion) {
        const posCatchAll = p.args.every(isCatchAllWfPattern);
        const namedCatchAll = p.namedFields === undefined || p.namedFields.every(nf => isCatchAllWfPattern(nf.pattern));
        if (!posCatchAll || !namedCatchAll) continue;
      }
      covered.add(p.name.segments[p.name.segments.length - 1]!.name);
    } else if (!isUnion && p.kind === 'in_subset') {
      for (const m of resolveSubsetMembers(p.subset, area, program) ?? []) covered.add(m);
    } else if (!isUnion && p.kind === 'binder' && p.subset !== undefined) {
      for (const m of resolveSubsetMembers(p.subset, area, program) ?? []) covered.add(m);
    }
  }
  const missing = expected.filter(m => !covered.has(m));
  if (missing.length > 0 && stmt.byPriority !== true) {
    addDiag(diags, 'E302', fileForSpan(area, stmt.span), stmt.span, `Non-exhaustive workflow match on "${typeName}"; missing: ${missing.join(', ')}.`, { area: area.areaName });
  }
  return missing.length === 0;
}

function checkBinaryPairExhaustive(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>,
  flat: readonly WfPat[],
  hasFirst: (p: WfPat) => boolean,
  hasSecond: (p: WfPat) => boolean,
  label: string,
  area: AreaEnv,
  diags: Diagnostic[],
): boolean {
  const ok = flat.some(hasFirst) && flat.some(hasSecond);
  if (!ok && stmt.byPriority !== true) {
    addDiag(diags, 'E302', fileForSpan(area, stmt.span), stmt.span, `Non-exhaustive workflow match on ${label}.`, { area: area.areaName });
  }
  return ok;
}

export function checkWfMatchExhaustiveBasic(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>,
  scrutType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): boolean {
  if (stmt.arms.length === 0) {
    addDiag(diags, 'E302', fileForSpan(area, stmt.span), stmt.span, 'Workflow match must have at least one arm.', { area: area.areaName });
    return false;
  }
  if (stmt.arms.some(a => isCatchAllWfPattern(a.pattern))) return true;
  const flat = collectFlatWfPats(stmt);
  const u = unwrapType(scrutType);
  if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
    return checkNamedMembersExhaustive(stmt, flat, u.members, u.name, area, program, diags, false);
  }
  if (u.kind === 'union') {
    return checkNamedMembersExhaustive(stmt, flat, [...u.variants.keys()], u.name, area, program, diags, true);
  }
  if (u.kind === 'bool') {
    return checkBinaryPairExhaustive(stmt, flat, p => p.kind === 'bool' && p.value, p => p.kind === 'bool' && !p.value, 'Bool', area, diags);
  }
  if (u.kind === 'option') {
    return checkBinaryPairExhaustive(stmt, flat, p => p.kind === 'some' && isCatchAllWfPattern(p.inner), p => p.kind === 'none', 'Option', area, diags);
  }
  if (u.kind === 'result') {
    return checkBinaryPairExhaustive(stmt, flat, p => p.kind === 'ok' && isCatchAllWfPattern(p.inner), p => p.kind === 'err' && isCatchAllWfPattern(p.inner), 'Result', area, diags);
  }
  if (stmt.byPriority !== true) {
    addDiag(
      diags,
      'E302',
      fileForSpan(area, stmt.span),
      stmt.span,
      'Non-exhaustive workflow match; add a catch-all "_" arm to cover remaining values.',
      { area: area.areaName },
    );
  }
  return false;
}

export function checkWfSleepStmt(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_step_sleep' }>,
  ctx: CheckContext,
  area: AreaEnv,
  diags: Diagnostic[],
  recordExprWfCalls: (e: Expr) => void,
): void {
  recordExprWfCalls(stmt.duration);
  const t = synthExpr(stmt.duration, ctx);
  if (t.kind !== 'error' && !isIntOrDuration(t)) {
    addDiag(
      diags,
      'E205',
      fileForSpan(area, stmt.duration.span),
      stmt.duration.span,
      'Workflow "step sleep(...)" expects Int (milliseconds) or Duration.',
      { area: area.areaName },
    );
  }
}

export function checkWfMatchStmt(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_match' }>,
  ctx: CheckContext,
  wf: WorkflowDecl,
  returnType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  wfEdges: Map<string, Set<string>>,
  exhaustiveMatches: Set<WorkflowStmt>,
  recordExprWfCalls: (e: Expr) => void,
  checkStmts: (
    stmts: readonly WorkflowStmt[],
    subCtx: CheckContext,
    wf: WorkflowDecl,
    returnType: SemType,
    area: AreaEnv,
    program: ProgramEnv,
    diags: Diagnostic[],
    wfEdges: Map<string, Set<string>>,
    exhaustiveMatches: Set<WorkflowStmt>,
  ) => void,
): void {
  recordExprWfCalls(stmt.scrutinee);
  const scrT = synthExpr(stmt.scrutinee, ctx);
  if (scrT.kind !== 'error' && checkWfMatchExhaustiveBasic(stmt, scrT, area, program, diags)) {
    exhaustiveMatches.add(stmt);
  }
  for (const arm of stmt.arms) {
    const armCtx = cloneContext(ctx);
    const bindings = checkPattern(arm.pattern, scrT, armCtx);
    for (const [bName, bType] of bindings) {
      if (ctx.locals.has(bName)) {
        addDiag(diags, 'E202', fileForSpan(area, arm.pattern.span), arm.pattern.span, `Match binder "${bName}" shadows an existing local binding.`, { area: area.areaName });
      }
      armCtx.locals.set(bName, bType);
    }
    checkStmts(arm.stmts, armCtx, wf, returnType, area, program, diags, wfEdges, exhaustiveMatches);
  }
}

export const WF_FOR_MAX_LIMIT = 10_000;

type CheckWorkflowStmtsFn = (
  stmts: readonly WorkflowStmt[],
  subCtx: CheckContext,
  wf: WorkflowDecl,
  returnType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  wfEdges: Map<string, Set<string>>,
  exhaustiveMatches: Set<WorkflowStmt>,
) => void;

/** Checks `for binder in iter limit BOUND { ... }` inside a workflow. */
export function checkWfForStmt(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_for' }>,
  ctx: CheckContext,
  wf: WorkflowDecl,
  returnType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  wfEdges: Map<string, Set<string>>,
  exhaustiveMatches: Set<WorkflowStmt>,
  recordExprWfCalls: (e: Expr) => void,
  checkStmts: CheckWorkflowStmtsFn,
): void {
  recordExprWfCalls(stmt.iter);
  recordExprWfCalls(stmt.limit);
  const iterT = unwrapType(synthExpr(stmt.iter, ctx));
  let elemT: SemType = { kind: 'error' };
  if (iterT.kind === 'list' || iterT.kind === 'set') {
    elemT = iterT.elem;
  } else if (iterT.kind !== 'error') {
    addDiag(
      diags,
      'E205',
      fileForSpan(area, stmt.iter.span),
      stmt.iter.span,
      `Workflow "for" expects List<T> or Set<T>, got ${formatSemType(iterT)}.`,
      { area: area.areaName },
    );
  }
  const bound = extractConstInt(stmt.limit, area.constInts, area, program);
  if (bound === null || !Number.isInteger(bound) || bound < 1 || bound > WF_FOR_MAX_LIMIT) {
    addDiag(
      diags,
      'E832',
      fileForSpan(area, stmt.limit.span),
      stmt.limit.span,
      `Workflow "for" limit must be a compile-time Int constant in 1..${WF_FOR_MAX_LIMIT}.`,
      { area: area.areaName },
    );
  }
  const bodyCtx = cloneContext(ctx);
  bindLocal(bodyCtx, stmt.binder, elemT, 'Loop item');
  checkStmts(stmt.body, bodyCtx, wf, returnType, area, program, diags, wfEdges, exhaustiveMatches);
}

/** Returns true if `targetWf` (or any transitively stepped sub-workflow) depends on ghost state/fields/rules. */
function workflowDependsOnGhost(
  targetArea: AreaEnv,
  targetWf: WorkflowDecl,
  program: ProgramEnv,
  visited = new Set<string>(),
): boolean {
  const key = `${targetArea.areaName}::${targetWf.name.name}`;
  if (visited.has(key)) return false;
  visited.add(key);

  const probeDiags: Diagnostic[] = [];
  const ctx = makeBaseContext(targetArea, program, probeDiags, 'query');
  const sig = targetArea.workflowSigs?.get(targetWf.name.name);
  for (let i = 0; i < targetWf.params.length; i++) {
    const p = targetWf.params[i]!;
    const pType = sig?.params[i]?.type ?? ({ kind: 'error' } as const);
    ctx.locals.set(p.name.name, pType);
  }
  const checkE = (e: Expr, c: CheckContext): boolean => {
    const before = probeDiags.length;
    checkExprGhostDependency(e, targetWf.name.name, c, targetArea, program, probeDiags);
    return probeDiags.slice(before).some(d => d.code === 'E320');
  };
  for (const r of targetWf.requires) if (checkE(r, ctx)) return true;
  for (const rf of targetWf.refuses) if (checkE(rf.condition, ctx) || checkE(rf.errorExpr, ctx)) return true;
  for (const en of targetWf.ensures) {
    const eCtx = cloneContext(ctx);
    eCtx.locals.set(en.binder?.name ?? 'result', sig?.returnType ?? { kind: 'error' });
    if (checkE(en.expr, eCtx)) return true;
  }
  const scanStmts = (stmts: readonly WorkflowStmt[], c: CheckContext): boolean => {
    for (const s of stmts) {
      switch (s.kind) {
        case 'wf_let': {
          if (checkE(s.value, c)) return true;
          const vt = synthExpr(s.value, c);
          c.locals.set(s.name.name, vt);
          break;
        }
        case 'wf_step': {
          for (const a of s.args) if (checkE(a, c)) return true;
          const res = resolveWorkflowStepTarget(s.target, targetArea, program);
          if (res !== null) {
            if (res.kind === 'workflow') {
              const calleeArea = program.areas.get(res.area);
              const calleeWf = calleeArea?.workflows.get(res.workflow);
              if (calleeArea !== undefined && calleeWf !== undefined && workflowDependsOnGhost(calleeArea, calleeWf, program, visited)) {
                return true;
              }
              if (s.bind !== undefined) c.locals.set(s.bind.name, res.returnType);
            } else if (s.bind !== undefined) {
              c.locals.set(s.bind.name, res.resultType);
            }
          }
          break;
        }
        case 'wf_if':
          if (checkE(s.cond, c)) return true;
          if (scanStmts(s.thenStmts, cloneContext(c)) || scanStmts(s.elseStmts, cloneContext(c))) return true;
          break;
        case 'wf_for': {
          if (checkE(s.iter, c) || checkE(s.limit, c)) return true;
          const it = unwrapType(synthExpr(s.iter, c));
          const bCtx = cloneContext(c);
          bCtx.locals.set(s.binder.name, it.kind === 'list' || it.kind === 'set' ? it.elem : { kind: 'error' });
          if (scanStmts(s.body, bCtx)) return true;
          break;
        }
        case 'wf_match':
          if (checkE(s.scrutinee, c)) return true;
          for (const arm of s.arms) if (scanStmts(arm.stmts, cloneContext(c))) return true;
          break;
        case 'wf_step_sleep':
          if (checkE(s.duration, c)) return true;
          break;
        case 'wf_return':
          if (checkE(s.value, c)) return true;
          break;
        case 'wf_invalid_mutation':
          break;
      }
    }
    return false;
  };
  return scanStmts(targetWf.body, cloneContext(ctx));
}

function workflowHasUnboundRefusal(
  area: AreaEnv,
  wf: WorkflowDecl,
  program: ProgramEnv,
  visited = new Set<string>(),
): boolean {
  const key = `${area.areaName}::${wf.name.name}`;
  if (visited.has(key)) return false;
  visited.add(key);
  if (wf.refuses.length > 0) return true;
  const scan = (stmts: readonly WorkflowStmt[]): boolean => {
    for (const st of stmts) {
      if (st.kind === 'wf_if') {
        if (scan(st.thenStmts) || scan(st.elseStmts)) return true;
      } else if (st.kind === 'wf_for') {
        if (scan(st.body)) return true;
      } else if (st.kind === 'wf_match') {
        if (st.arms.some(a => scan(a.stmts))) return true;
      } else if (st.kind === 'wf_step') {
        const res = resolveWorkflowStepTarget(st.target, area, program);
        if (res === null) continue;
        if (res.kind === 'workflow') {
          if (res.hasRefuses) return true;
          const subArea = program.areas.get(res.area);
          const subWf = subArea?.workflows.get(res.workflow);
          if (subArea !== undefined && subWf !== undefined && workflowHasUnboundRefusal(subArea, subWf, program, visited)) {
            return true;
          }
        } else if ((res.kind === 'action' || res.kind === 'query') && st.bind === undefined && res.entry.errorType.kind !== 'never') {
          return true;
        }
      }
    }
    return false;
  };
  return scan(wf.body);
}

/** Validates an acyclic sub-workflow `step` call (visibility, binding, refusal-free, ghost taint, args). */
export function checkWfSubWorkflowStep(
  stmt: Extract<WorkflowStmt, { readonly kind: 'wf_step' }>,
  resolved: {
    readonly area: string;
    readonly workflow: string;
    readonly params: readonly ParamInfo[];
    readonly returnType: SemType;
    readonly isPub: boolean;
    readonly hasRefuses: boolean;
  },
  wf: WorkflowDecl,
  wfKey: string,
  ctx: CheckContext,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  wfEdges: Map<string, Set<string>>,
): void {
  let set = wfEdges.get(wfKey);
  if (set === undefined) {
    set = new Set();
    wfEdges.set(wfKey, set);
  }
  set.add(`${resolved.area}::${resolved.workflow}`);

  if (resolved.area !== area.areaName && !resolved.isPub) {
    addDiag(
      diags,
      'E220',
      fileForSpan(area, stmt.target.span),
      stmt.target.span,
      `Workflow "${resolved.area}::${resolved.workflow}" is private; declare it "pub workflow" to step it from area "${area.areaName}".`,
      { area: area.areaName },
    );
  }
  if (stmt.bind === undefined && unwrapType(resolved.returnType).kind !== 'unit') {
    addDiag(
      diags,
      'E832',
      fileForSpan(area, stmt.span),
      stmt.span,
      `Sub-workflow step "${resolved.workflow}" returns ${formatSemType(resolved.returnType)} and must bind its result ("step r = ...").`,
      { area: area.areaName },
    );
  }
  const calleeArea = program.areas.get(resolved.area);
  const calleeWf = calleeArea?.workflows.get(resolved.workflow);
  if (resolved.hasRefuses) {
    addDiag(
      diags,
      'E832',
      fileForSpan(area, stmt.target.span),
      stmt.target.span,
      `Sub-workflow "${resolved.workflow}" declares "refuse when" clauses and cannot be stepped; return Result<Ok, Err> instead.`,
      { area: area.areaName },
    );
  } else if (calleeArea !== undefined && calleeWf !== undefined && workflowHasUnboundRefusal(calleeArea, calleeWf, program)) {
    addDiag(
      diags,
      'E832',
      fileForSpan(area, stmt.target.span),
      stmt.target.span,
      `Sub-workflow "${resolved.workflow}" executes an unbound refusing action or query and cannot be stepped; bind the action result and return Result<Ok, Err> instead.`,
      { area: area.areaName },
    );
  }
  if (wf.isPub === true && !resolved.isPub) {
    if (calleeArea !== undefined && calleeWf !== undefined && workflowDependsOnGhost(calleeArea, calleeWf, program)) {
      addDiag(
        diags,
        'E320',
        fileForSpan(area, stmt.target.span),
        stmt.target.span,
        `Public workflow "${wf.name.name}" cannot step private workflow "${resolved.workflow}" because it depends on ghost state, fields, or rules.`,
        { area: area.areaName },
      );
    }
  }
  checkWorkflowArgs(stmt.args, resolved.params, resolved.workflow, stmt.span, ctx, area, diags);
  if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, resolved.returnType, 'Step binding');
}

export function stmtsAlwaysReturn(stmts: readonly WorkflowStmt[], exhaustiveMatches: ReadonlySet<WorkflowStmt>): boolean {
  for (const stmt of stmts) {
    if (stmt.kind === 'wf_return') return true;
    if (
      stmt.kind === 'wf_if' &&
      stmt.elseStmts.length > 0 &&
      stmtsAlwaysReturn(stmt.thenStmts, exhaustiveMatches) &&
      stmtsAlwaysReturn(stmt.elseStmts, exhaustiveMatches)
    ) {
      return true;
    }
    if (
      stmt.kind === 'wf_match' &&
      stmt.arms.length > 0 &&
      exhaustiveMatches.has(stmt) &&
      stmt.arms.every(a => stmtsAlwaysReturn(a.stmts, exhaustiveMatches))
    ) {
      return true;
    }
  }
  return false;
}
