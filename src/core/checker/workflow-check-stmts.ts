/**
 * Helper checkers for `wf_match` and `wf_step_sleep` statements inside workflows.
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Expr, TypeRef, WorkflowDecl, WorkflowStmt } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv, type ProgramEnv } from '../env.ts';
import { cloneContext, synthExpr, type CheckContext } from '../expr.ts';
import { checkPattern } from '../expr/patterns.ts';
import { unwrapType, type SemType } from '../types.ts';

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
