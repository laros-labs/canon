/**
 * Pure Canon 1.0 `workflow` declaration checker:
 * - Validates rationale (`E217`), parameter uniqueness (`E202`), `requires`, `refuse when ... with ...`,
 *   `ensures [binder =>] ...`, and body statements (`wf_let`, `wf_step`, `wf_if`, `wf_return`).
 * - Rejects direct state/entity mutation (`:=`, `create`, `destroy`) inside workflows (`E822`).
 * - Rejects calls to workflows from `action`, `effect`, `query`, `rule`, or `grid` (`E822`).
 * - Rejects recursive / mutually-recursive workflow calls and missing return paths (`E832`).
 * - Rejects `ghost` dependencies inside `pub workflow` declarations (`E320`).
 *
 * Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, EffectStmt, Expr, QualifiedName, WorkflowDecl, WorkflowStmt } from '../ast.ts';
import { visitExpr } from '../ast-visit.ts';
import type { Diagnostic, Span } from '../diagnostics.ts';
import { addDiag, checkAreaImportAllowed, checkBecause, fileForSpan, resolveTypeExpr, type AreaEnv, type CallableEntry, type ParamInfo, type ProgramEnv } from '../env.ts';
import { bindLocal, checkExpr, cloneContext, makeBaseContext, synthExpr, type CheckContext } from '../expr.ts';
import type { PortOpPlan } from '../glue/port-plan.ts';
import { unwrapType, type SemType } from '../types.ts';
import {
  classifyWorkflowIsolation,
  workflowStepRequiresBinding,
  type WorkflowCallContext,
} from '../workflow/types.ts';
import { getAreaPortPlans } from './port-check.ts';
import { checkWfMatchStmt, checkWfSleepStmt, stmtsAlwaysReturn } from './workflow-check-stmts.ts';

export type ResolvedWorkflowStepTarget =
  | { readonly kind: 'action'; readonly area: string; readonly action: string; readonly entry: Extract<CallableEntry, { readonly kind: 'action' }>; readonly resultType: SemType }
  | { readonly kind: 'query'; readonly area: string; readonly query: string; readonly entry: Extract<CallableEntry, { readonly kind: 'query' }>; readonly resultType: SemType }
  | { readonly kind: 'port'; readonly area: string; readonly port: string; readonly op: string; readonly opPlan: PortOpPlan; readonly resultType: SemType }
  | { readonly kind: 'workflow'; readonly area: string; readonly workflow: string; readonly params: readonly ParamInfo[]; readonly returnType: SemType };

function callableResultType(entry: Extract<CallableEntry, { readonly kind: 'action' | 'query' }>): SemType {
  return entry.errorType.kind !== 'never'
    ? { kind: 'result', ok: entry.returnType, err: entry.errorType }
    : entry.returnType;
}

function isCrossAreaStepAllowed(area: AreaEnv, targetAreaName: string): boolean {
  if (targetAreaName === area.areaName) return true;
  if (checkAreaImportAllowed(area, targetAreaName) !== null) return false;
  return area.readsAreas.has(targetAreaName) || area.spec.uses.some(u => u.area.name === targetAreaName);
}

/** Resolves a `step` qualified target (`action`, `query`, `Port.op`, or `workflow`) across local and imported areas. */
export function resolveWorkflowStepTarget(
  target: QualifiedName,
  area: AreaEnv,
  program: ProgramEnv,
): ResolvedWorkflowStepTarget | null {
  const segs = target.segments.map(s => s.name);
  if (segs.length === 1) {
    const name = segs[0]!;
    const call = area.callables.get(name) ?? area.importedCallables.get(name);
    if (call !== undefined && call.kind === 'action') {
      return { kind: 'action', area: call.area, action: call.name, entry: call, resultType: callableResultType(call) };
    }
    if (call !== undefined && call.kind === 'query') {
      return { kind: 'query', area: call.area, query: call.name, entry: call, resultType: callableResultType(call) };
    }
    const wfSig = area.workflowSigs?.get(name);
    if (wfSig !== undefined) {
      return { kind: 'workflow', area: area.areaName, workflow: name, params: wfSig.params, returnType: wfSig.returnType };
    }
    return null;
  }

  if (segs.length === 2) {
    const [first, second] = [segs[0]!, segs[1]!];
    // 1. Local `Port.op` / `Port::op`
    const localPort = getAreaPortPlans(area).get(first);
    if (localPort !== undefined) {
      const opPlan = localPort.ops.find(o => o.opName === second);
      if (opPlan !== undefined) {
        return { kind: 'port', area: area.areaName, port: first, op: second, opPlan, resultType: opPlan.contract.returnType };
      }
    }
    // 2. Imported callable from another area via `reads` or `use`
    const otherArea = program.areas.get(first);
    if (otherArea !== undefined && isCrossAreaStepAllowed(area, otherArea.areaName)) {
      const call = otherArea.callables.get(second);
      if (call !== undefined && call.kind === 'action') {
        return { kind: 'action', area: otherArea.areaName, action: call.name, entry: call, resultType: callableResultType(call) };
      }
      if (call !== undefined && call.kind === 'query') {
        return { kind: 'query', area: otherArea.areaName, query: call.name, entry: call, resultType: callableResultType(call) };
      }
      const wfSig = otherArea.workflowSigs?.get(second);
      if (wfSig !== undefined) {
        return { kind: 'workflow', area: otherArea.areaName, workflow: second, params: wfSig.params, returnType: wfSig.returnType };
      }
    }
    // 3. Port declared in an explicitly imported (`reads` / `use`) dependency area
    for (const depArea of program.areaOrder) {
      if (depArea === area || !isCrossAreaStepAllowed(area, depArea.areaName)) continue;
      const depPort = getAreaPortPlans(depArea).get(first);
      const opPlan = depPort?.ops.find(o => o.opName === second);
      if (depPort !== undefined && opPlan !== undefined) {
        return { kind: 'port', area: depArea.areaName, port: first, op: second, opPlan, resultType: opPlan.contract.returnType };
      }
    }
    return null;
  }

  if (segs.length === 3) {
    const [areaName, portName, opName] = [segs[0]!, segs[1]!, segs[2]!];
    const ownerArea = program.areas.get(areaName);
    if (ownerArea === undefined || !isCrossAreaStepAllowed(area, ownerArea.areaName)) return null;
    const portPlan = getAreaPortPlans(ownerArea).get(portName);
    const opPlan = portPlan?.ops.find(o => o.opName === opName);
    if (portPlan !== undefined && opPlan !== undefined) {
      return { kind: 'port', area: ownerArea.areaName, port: portName, op: opName, opPlan, resultType: opPlan.contract.returnType };
    }
  }
  return null;
}

function resolveWorkflowCallKey(qn: QualifiedName, area: AreaEnv, program: ProgramEnv): string | null {
  const segs = qn.segments.map(s => s.name);
  if (segs.length === 1) {
    return area.workflows.has(segs[0]!) ? `${area.areaName}::${segs[0]!}` : null;
  }
  if (segs.length === 2) {
    const targetArea = program.areas.get(segs[0]!);
    if (targetArea !== undefined && targetArea.workflows.has(segs[1]!)) {
      return `${targetArea.areaName}::${segs[1]!}`;
    }
  }
  return null;
}

function collectWorkflowCallsInExpr(expr: Expr, area: AreaEnv, program: ProgramEnv, out: { key: string; span: Span }[]): void {
  visitExpr(expr, e => {
    if (e.kind === 'call' && e.callee.kind === 'ref') {
      const key = resolveWorkflowCallKey(e.callee.name, area, program);
      if (key !== null) out.push({ key, span: e.span });
    }
  });
}

function collectWorkflowCallsInEffects(effects: readonly EffectStmt[], area: AreaEnv, program: ProgramEnv, out: { key: string; span: Span }[]): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign':
        collectWorkflowCallsInExpr(eff.value, area, program, out);
        break;
      case 'if':
        collectWorkflowCallsInExpr(eff.condition, area, program, out);
        collectWorkflowCallsInEffects(eff.thenEffects, area, program, out);
        if (eff.elseEffects !== undefined) collectWorkflowCallsInEffects(eff.elseEffects, area, program, out);
        break;
      case 'for_each':
        if (eff.where !== undefined) collectWorkflowCallsInExpr(eff.where, area, program, out);
        collectWorkflowCallsInEffects(eff.effects, area, program, out);
        break;
      case 'for_each_in':
        collectWorkflowCallsInExpr(eff.iter, area, program, out);
        collectWorkflowCallsInEffects(eff.effects, area, program, out);
        break;
      case 'ghost_block':
        collectWorkflowCallsInEffects(eff.effects, area, program, out);
        break;
      case 'effect_call':
        for (const a of eff.args) collectWorkflowCallsInExpr(a, area, program, out);
        break;
      default:
        break;
    }
  }
}

function checkForbiddenWorkflowCallers(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  const checkDeclCalls = (decl: Decl, ctxKind: WorkflowCallContext, name: string): void => {
    const hits: { key: string; span: Span }[] = [];
    const scanExpr = (e: Expr | undefined): void => {
      if (e !== undefined) collectWorkflowCallsInExpr(e, area, program, hits);
    };
    const scanPreEffects = (preEffects: readonly Extract<Decl, { kind: 'ActionDecl' }>['preEffects'][number][]): void => {
      for (const pe of preEffects) {
        if (pe.kind === 'let' && pe.stmt.value.kind !== 'CreateExpr' && pe.stmt.value.kind !== 'CreateEachExpr' && pe.stmt.value.kind !== 'ChooseExpr') {
          scanExpr(pe.stmt.value);
        } else if (pe.kind === 'refuse') {
          scanExpr(pe.clause.condition);
          scanExpr(pe.clause.errorExpr);
        }
      }
    };
    if (decl.kind === 'RuleDecl') {
      if (decl.body.kind === 'expr') scanExpr(decl.body.expr);
      else {
        for (const w of decl.body.whens) {
          scanExpr(w.condition);
          if (w.outcome.kind === 'expr') scanExpr(w.outcome.expr);
        }
        if (decl.body.otherwise?.kind === 'expr') scanExpr(decl.body.otherwise.expr);
      }
    } else if (decl.kind === 'GridDecl') {
      for (const s of decl.skips) scanExpr(s.condition);
      for (const r of decl.rows) {
        if (r.outcome.kind === 'expr') scanExpr(r.outcome.expr);
      }
    } else if (decl.kind === 'QueryDecl') {
      for (const r of decl.requires) scanExpr(r);
      scanPreEffects(decl.preEffects);
      scanExpr(decl.returnExpr);
    } else if (decl.kind === 'EffectDecl') {
      collectWorkflowCallsInEffects(decl.effects, area, program, hits);
    } else if (decl.kind === 'ActionDecl') {
      for (const r of decl.requires) scanExpr(r);
      scanPreEffects(decl.preEffects);
      collectWorkflowCallsInEffects(decl.effects, area, program, hits);
      scanExpr(decl.returnExpr);
    }

    for (const h of hits) {
      if (classifyWorkflowIsolation(ctxKind, false, false) === 'wf_iso_reject_e822') {
        addDiag(
          diags,
          'E822',
          fileForSpan(area, h.span),
          h.span,
          `Workflow "${h.key}" cannot be called from ${decl.kind.replace('Decl', '').toLowerCase()} "${name}".`,
          { area: area.areaName },
        );
      }
    }
  };

  for (const decl of area.spec.decls) {
    if (decl.kind === 'ActionDecl' || decl.kind === 'EffectDecl') {
      checkDeclCalls(decl, 'wf_ctx_action_or_effect', decl.name.name);
    } else if (decl.kind === 'QueryDecl' || decl.kind === 'RuleDecl' || decl.kind === 'GridDecl') {
      checkDeclCalls(decl, 'wf_ctx_query_or_rule', decl.name.name);
    }
  }
}

function checkExprGhostDependency(
  expr: Expr,
  wfName: string,
  ctx: CheckContext,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
): void {
  const probeCtx: CheckContext = { ...ctx, diags: [] };
  visitExpr(expr, e => {
    if (e.kind === 'state_field') {
      const targetArea = e.area !== undefined ? program.areas.get(e.area.name) : area;
      const sf = targetArea?.stateFields.get(e.field.name);
      if (sf?.isGhost === true) {
        addDiag(
          diags,
          'E320',
          fileForSpan(area, e.span),
          e.span,
          `Public workflow "${wfName}" cannot depend on ghost state field "state.${e.field.name}".`,
          { area: area.areaName },
        );
      }
    } else if (e.kind === 'field') {
      const targetType = unwrapType(synthExpr(e.target, probeCtx));
      if (targetType.kind === 'entity' && targetType.fields.get(e.field.name)?.isGhost === true) {
        addDiag(
          diags,
          'E320',
          fileForSpan(area, e.span),
          e.span,
          `Public workflow "${wfName}" cannot depend on ghost entity field "${targetType.name}.${e.field.name}".`,
          { area: area.areaName },
        );
      }
    } else if (e.kind === 'ref') {
      const segs = e.name.segments.map(s => s.name);
      const targetArea = segs.length === 2 ? program.areas.get(segs[0]!) : area;
      const sym = segs[segs.length - 1]!;
      const call = targetArea?.callables.get(sym) ?? area.importedCallables.get(sym);
      if (call !== undefined && call.kind === 'rule' && call.isGhost === true) {
        addDiag(
          diags,
          'E320',
          fileForSpan(area, e.span),
          e.span,
          `Public workflow "${wfName}" cannot depend on ghost rule "${sym}".`,
          { area: area.areaName },
        );
      }
    }
  });
}

function checkWorkflowArgs(
  args: readonly Expr[],
  params: readonly { readonly name: string; readonly type: SemType }[],
  targetLabel: string,
  span: Span,
  ctx: CheckContext,
  area: AreaEnv,
  diags: Diagnostic[],
): void {
  if (args.length !== params.length) {
    addDiag(
      diags,
      'E204',
      fileForSpan(area, span),
      span,
      `Workflow step "${targetLabel}" expects ${params.length} argument(s), got ${args.length}.`,
      { area: area.areaName },
    );
  }
  const n = Math.min(args.length, params.length);
  for (let i = 0; i < n; i++) {
    checkExpr(args[i]!, params[i]!.type, ctx);
  }
  for (let i = n; i < args.length; i++) {
    synthExpr(args[i]!, ctx);
  }
}

function checkWorkflowStmts(
  stmts: readonly WorkflowStmt[],
  ctx: CheckContext,
  wf: WorkflowDecl,
  returnType: SemType,
  area: AreaEnv,
  program: ProgramEnv,
  diags: Diagnostic[],
  wfEdges: Map<string, Set<string>>,
  exhaustiveMatches: Set<WorkflowStmt>,
): void {
  const wfKey = `${area.areaName}::${wf.name.name}`;
  const file = fileForSpan(area, wf.span);
  const recordExprWfCalls = (e: Expr): void => {
    const hits: { key: string; span: Span }[] = [];
    collectWorkflowCallsInExpr(e, area, program, hits);
    for (const h of hits) {
      let set = wfEdges.get(wfKey);
      if (set === undefined) {
        set = new Set();
        wfEdges.set(wfKey, set);
      }
      set.add(h.key);
    }
    if (wf.isPub === true) checkExprGhostDependency(e, wf.name.name, ctx, area, program, diags);
  };

  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_invalid_mutation': {
        if (classifyWorkflowIsolation('wf_ctx_workflow', true, false) === 'wf_iso_reject_e822') {
          addDiag(diags, 'E822', fileForSpan(area, stmt.span), stmt.span, stmt.detail, { area: area.areaName });
        }
        break;
      }
      case 'wf_let': {
        recordExprWfCalls(stmt.value);
        const valType =
          stmt.type !== undefined
            ? checkExpr(stmt.value, resolveTypeExpr(area, program, stmt.type, diags), ctx)
            : synthExpr(stmt.value, ctx);
        bindLocal(ctx, stmt.name, valType, 'Workflow local');
        break;
      }
      case 'wf_step': {
        for (const a of stmt.args) recordExprWfCalls(a);
        const resolved = resolveWorkflowStepTarget(stmt.target, area, program);
        const targetText = stmt.target.segments.map(s => s.name).join('::');
        if (resolved === null) {
          addDiag(
            diags,
            'E201',
            fileForSpan(area, stmt.target.span),
            stmt.target.span,
            `Unknown workflow step target "${targetText}" (expected action, query, or port operation).`,
            { area: area.areaName },
          );
          for (const a of stmt.args) synthExpr(a, ctx);
          if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, { kind: 'error' }, 'Step binding');
          break;
        }
        if (resolved.kind === 'port') {
          if (workflowStepRequiresBinding('wf_step_port') && stmt.bind === undefined) {
            addDiag(
              diags,
              'E832',
              fileForSpan(area, stmt.span),
              stmt.span,
              `Port step "${resolved.port}.${resolved.op}" must bind its result ("step r = ...").`,
              { area: area.areaName },
            );
          }
          checkWorkflowArgs(stmt.args, resolved.opPlan.contract.params, `${resolved.port}.${resolved.op}`, stmt.span, ctx, area, diags);
          if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, resolved.resultType, 'Step binding');
        } else if (resolved.kind === 'query') {
          if (workflowStepRequiresBinding('wf_step_query') && stmt.bind === undefined) {
            addDiag(
              diags,
              'E832',
              fileForSpan(area, stmt.span),
              stmt.span,
              `Query step "${resolved.query}" must bind its result ("step r = ...").`,
              { area: area.areaName },
            );
          }
          checkWorkflowArgs(stmt.args, resolved.entry.params, resolved.query, stmt.span, ctx, area, diags);
          if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, resolved.resultType, 'Step binding');
        } else if (resolved.kind === 'action') {
          checkWorkflowArgs(stmt.args, resolved.entry.params, resolved.action, stmt.span, ctx, area, diags);
          if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, resolved.resultType, 'Step binding');
        } else {
          let set = wfEdges.get(wfKey);
          if (set === undefined) {
            set = new Set();
            wfEdges.set(wfKey, set);
          }
          set.add(`${resolved.area}::${resolved.workflow}`);
          addDiag(
            diags,
            'E832',
            fileForSpan(area, stmt.target.span),
            stmt.target.span,
            `Workflow "${wf.name.name}" cannot call workflow "${resolved.workflow}" via "step"; workflows may only invoke actions, queries, or port operations.`,
            { area: area.areaName },
          );
          checkWorkflowArgs(stmt.args, resolved.params, resolved.workflow, stmt.span, ctx, area, diags);
          if (stmt.bind !== undefined) bindLocal(ctx, stmt.bind, resolved.returnType, 'Step binding');
        }
        break;
      }
      case 'wf_if': {
        recordExprWfCalls(stmt.cond);
        checkExpr(stmt.cond, { kind: 'bool' }, ctx);
        checkWorkflowStmts(stmt.thenStmts, cloneContext(ctx), wf, returnType, area, program, diags, wfEdges, exhaustiveMatches);
        if (stmt.elseStmts.length > 0) {
          checkWorkflowStmts(stmt.elseStmts, cloneContext(ctx), wf, returnType, area, program, diags, wfEdges, exhaustiveMatches);
        }
        break;
      }
      case 'wf_step_sleep': {
        checkWfSleepStmt(stmt, ctx, area, diags, recordExprWfCalls);
        break;
      }
      case 'wf_match': {
        checkWfMatchStmt(
          stmt,
          ctx,
          wf,
          returnType,
          area,
          program,
          diags,
          wfEdges,
          exhaustiveMatches,
          recordExprWfCalls,
          checkWorkflowStmts,
        );
        break;
      }
      case 'wf_return': {
        recordExprWfCalls(stmt.value);
        checkExpr(stmt.value, returnType, ctx);
        break;
      }
    }
  }
  void file;
}

function detectWorkflowCycles(
  area: AreaEnv,
  wfEdges: ReadonlyMap<string, ReadonlySet<string>>,
  diags: Diagnostic[],
): void {
  const hasCycleFrom = (start: string): boolean => {
    const visited = new Set<string>();
    const stack: string[] = [...(wfEdges.get(start) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur === start) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const next of wfEdges.get(cur) ?? []) stack.push(next);
    }
    return false;
  };

  for (const wf of area.workflows.values()) {
    const key = `${area.areaName}::${wf.name.name}`;
    if (hasCycleFrom(key) && classifyWorkflowIsolation('wf_ctx_workflow', false, true) === 'wf_iso_reject_cycle_e832') {
      addDiag(
        diags,
        'E832',
        fileForSpan(area, wf.name.span),
        wf.name.span,
        `Recursive or mutually-recursive workflow call cycle detected involving "${wf.name.name}".`,
        { area: area.areaName },
      );
    }
  }
}

/** Checks all `WorkflowDecl`s in `area`, plus forbidden workflow callers and call-graph cycles. */
export function checkAreaWorkflows(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): void {
  checkForbiddenWorkflowCallers(area, program, diags);
  if (area.workflows.size === 0) return;

  const wfEdges = new Map<string, Set<string>>();
  // Pre-seed edges from other areas' workflows for cross-area mutual recursion detection
  for (const other of program.areaOrder) {
    if (other === area) continue;
    for (const owf of other.workflows.values()) {
      const oKey = `${other.areaName}::${owf.name.name}`;
      const scanStmts = (stmts: readonly WorkflowStmt[]): void => {
        for (const s of stmts) {
          if (s.kind === 'wf_step') {
            const k = resolveWorkflowCallKey(s.target, other, program);
            if (k !== null) {
              const set = wfEdges.get(oKey) ?? new Set<string>();
              set.add(k);
              wfEdges.set(oKey, set);
            }
          } else if (s.kind === 'wf_if') {
            scanStmts(s.thenStmts);
            scanStmts(s.elseStmts);
          } else if (s.kind === 'wf_match') {
            for (const arm of s.arms) scanStmts(arm.stmts);
          }
        }
      };
      scanStmts(owf.body);
    }
  }

  for (const wf of area.workflows.values()) {
    const file = fileForSpan(area, wf.span);
    checkBecause(wf.because, wf.name.name, file, area.areaName, diags, wf.decisions);
    const sig = area.workflowSigs?.get(wf.name.name);
    const params = sig?.params ?? [];
    const returnType = sig?.returnType ?? resolveTypeExpr(area, program, wf.returnType, diags);

    const ctx = makeBaseContext(area, program, diags, 'query');
    const seenParams = new Set<string>();
    for (let i = 0; i < wf.params.length; i++) {
      const pNode = wf.params[i]!;
      const pType = params[i]?.type ?? resolveTypeExpr(area, program, pNode.type, diags);
      if (seenParams.has(pNode.name.name)) {
        addDiag(diags, 'E202', file, pNode.name.span, `Duplicate parameter "${pNode.name.name}" in workflow "${wf.name.name}".`, {
          area: area.areaName,
        });
        continue;
      }
      seenParams.add(pNode.name.name);
      bindLocal(ctx, pNode.name, pType, 'Workflow parameter');
    }

    for (const req of wf.requires) {
      checkExpr(req, { kind: 'bool' }, ctx);
      if (wf.isPub === true) checkExprGhostDependency(req, wf.name.name, ctx, area, program, diags);
    }
    for (const ref of wf.refuses) {
      checkBecause(ref.because, `${wf.name.name}.refuse`, file, area.areaName, diags, ref.decisions);
      checkExpr(ref.condition, { kind: 'bool' }, ctx);
      synthExpr(ref.errorExpr, ctx);
      if (wf.isPub === true) {
        checkExprGhostDependency(ref.condition, wf.name.name, ctx, area, program, diags);
        checkExprGhostDependency(ref.errorExpr, wf.name.name, ctx, area, program, diags);
      }
    }
    for (const ens of wf.ensures) {
      const ensCtx = cloneContext(ctx);
      const binderNode = ens.binder ?? { name: 'result', span: ens.span };
      bindLocal(ensCtx, binderNode, returnType, 'Workflow ensures binder');
      checkExpr(ens.expr, { kind: 'bool' }, ensCtx);
      if (wf.isPub === true) checkExprGhostDependency(ens.expr, wf.name.name, ensCtx, area, program, diags);
    }

    const exhaustiveMatches = new Set<WorkflowStmt>();
    checkWorkflowStmts(wf.body, cloneContext(ctx), wf, returnType, area, program, diags, wfEdges, exhaustiveMatches);

    if (returnType.kind !== 'unit' && returnType.kind !== 'error' && !stmtsAlwaysReturn(wf.body, exhaustiveMatches)) {
      addDiag(
        diags,
        'E832',
        fileForSpan(area, wf.name.span),
        wf.name.span,
        `Workflow "${wf.name.name}" must return a value on every execution path.`,
        { area: area.areaName },
      );
    }
  }

  detectWorkflowCycles(area, wfEdges, diags);
}
