/**
 * Pure Core types and spec-generated classification rules for bounded `workflow` declarations.
 *
 * Consumes `pub` types and decision grids generated from `specs/canon_glue/canon_glue_workflows.canon`
 * (zero hand-written shadow duplicates). Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrExpr, IrWorkflowStmt } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import {
  classifyWorkflowCrashStop,
  classifyWorkflowIsolation,
  classifyWorkflowStaleWorker,
  workflowStepRequiresBinding,
} from './canon_glue_workflows.rules.canon.ts';
import {
  assertWorkflowCallContext,
  assertWorkflowFaultVerdict,
  assertWorkflowIsolationVerdict,
  assertWorkflowStepKind,
  decodeWorkflowCallContext,
  decodeWorkflowFaultVerdict,
  decodeWorkflowIsolationVerdict,
  decodeWorkflowStepKind,
  WORKFLOW_CALL_CONTEXT_MEMBERS,
  WORKFLOW_FAULT_VERDICT_MEMBERS,
  WORKFLOW_ISOLATION_VERDICT_MEMBERS,
  WORKFLOW_STEP_KIND_MEMBERS,
  type WorkflowCallContext,
  type WorkflowFaultVerdict,
  type WorkflowIsolationVerdict,
  type WorkflowStepKind,
} from './canon_glue_workflows.types.canon.ts';

export {
  assertWorkflowCallContext,
  assertWorkflowFaultVerdict,
  assertWorkflowIsolationVerdict,
  assertWorkflowStepKind,
  classifyWorkflowCrashStop,
  classifyWorkflowIsolation,
  classifyWorkflowStaleWorker,
  decodeWorkflowCallContext,
  decodeWorkflowFaultVerdict,
  decodeWorkflowIsolationVerdict,
  decodeWorkflowStepKind,
  WORKFLOW_CALL_CONTEXT_MEMBERS,
  WORKFLOW_FAULT_VERDICT_MEMBERS,
  WORKFLOW_ISOLATION_VERDICT_MEMBERS,
  WORKFLOW_STEP_KIND_MEMBERS,
  workflowStepRequiresBinding,
  type WorkflowCallContext,
  type WorkflowFaultVerdict,
  type WorkflowIsolationVerdict,
  type WorkflowStepKind,
};

/** Groups workflow step items by string key in insertion order. */
export function groupWorkflowItemsBy<T>(items: Iterable<T>, keyFn: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = keyFn(item);
    let bucket = map.get(k);
    if (!bucket) {
      bucket = [];
      map.set(k, bucket);
    }
    bucket.push(item);
  }
  return map;
}

/** Collects every semantic type referenced across workflow signatures, contracts, and bodies. */
export function collectWorkflowTypes(
  workflows: readonly {
    readonly params: readonly { readonly type: SemType }[];
    readonly returnType: SemType;
    readonly requires: readonly IrExpr[];
    readonly refuses: readonly { readonly cond: IrExpr; readonly error: IrExpr }[];
    readonly ensures: readonly { readonly pred: IrExpr }[];
    readonly body: readonly IrWorkflowStmt[];
  }[],
): SemType[] {
  const out: SemType[] = [];
  const walkExpr = (e: IrExpr): void => {
    out.push(e.type);
    switch (e.kind) {
      case 'paren': walkExpr(e.inner); break;
      case 'labeled': walkExpr(e.expr); break;
      case 'field': case 'tuple_proj': walkExpr(e.target); break;
      case 'unary': walkExpr(e.operand); break;
      case 'binary': walkExpr(e.left); walkExpr(e.right); break;
      case 'if': walkExpr(e.cond); walkExpr(e.thenExpr); walkExpr(e.elseExpr); break;
      case 'let': walkExpr(e.value); walkExpr(e.body); break;
      case 'quantified': out.push(e.itemType); walkExpr(e.iter); walkExpr(e.body); break;
      case 'record_lit': for (const f of e.fields) walkExpr(f.value); break;
      case 'record_update': walkExpr(e.target); for (const f of e.fields) walkExpr(f.value); break;
      case 'list_lit': case 'set_lit': case 'tuple_lit': for (const el of e.elements) walkExpr(el); break;
      case 'map_of':
        out.push(e.keyType, e.valType);
        for (const en of e.entries) { walkExpr(en.key); walkExpr(en.value); }
        if (e.comp) { out.push(e.comp.itemType); walkExpr(e.comp.iter); walkExpr(e.comp.key); walkExpr(e.comp.value); if (e.comp.where) walkExpr(e.comp.where); }
        break;
      case 'list_comp': case 'set_comp':
        out.push(e.itemType); walkExpr(e.iter); walkExpr(e.expr); if (e.where) walkExpr(e.where); break;
      case 'closure':
        out.push(e.itemType); walkExpr(e.roots); walkExpr(e.step); break;
      case 'terminal':
        out.push(e.itemType); walkExpr(e.start); walkExpr(e.step); break;
      case 'join_over':
        out.push(e.itemType); walkExpr(e.iter); walkExpr(e.body); break;
      case 'match':
        walkExpr(e.scrutinee);
        for (const a of e.arms) { out.push(a.pattern.type); walkExpr(a.expr); }
        break;
      case 'combinator':
        out.push(e.elemType); walkExpr(e.list); if (e.init) walkExpr(e.init); walkExpr(e.body);
        if (e.sortKeys) for (const sk of e.sortKeys) { out.push(sk.keyType); walkExpr(sk.expr); }
        break;
      case 'builtin': case 'call': for (const a of e.args) walkExpr(a); break;
      default: break;
    }
  };
  const walkStmts = (stmts: readonly IrWorkflowStmt[]): void => {
    for (const s of stmts) {
      switch (s.kind) {
        case 'wf_let': out.push(s.type); walkExpr(s.value); break;
        case 'wf_step_action': case 'wf_step_query': case 'wf_step_port': case 'wf_step_workflow':
          out.push(s.resultType); for (const a of s.args) walkExpr(a); break;
        case 'wf_for': out.push(s.itemType); walkExpr(s.iter); walkStmts(s.body); break;
        case 'wf_if': walkExpr(s.cond); walkStmts(s.thenStmts); walkStmts(s.elseStmts); break;
        case 'wf_match':
          walkExpr(s.scrutinee);
          for (const arm of s.arms) { out.push(arm.pattern.type); walkStmts(arm.stmts); }
          break;
        case 'wf_step_sleep': walkExpr(s.duration); break;
        case 'wf_return': walkExpr(s.value); break;
      }
    }
  };
  for (const wf of workflows) {
    for (const p of wf.params) out.push(p.type);
    out.push(wf.returnType);
    for (const r of wf.requires) walkExpr(r);
    for (const rf of wf.refuses) { walkExpr(rf.cond); walkExpr(rf.error); }
    for (const en of wf.ensures) walkExpr(en.pred);
    walkStmts(wf.body);
  }
  return out;
}

export interface WorkflowStepSig {
  readonly area: string;
  readonly name: string;
  readonly port?: string;
  readonly argTypes: readonly SemType[];
  readonly resultType: SemType;
}

export interface WorkflowRuleRef {
  readonly key: string;
  readonly area: string;
  readonly name: string;
  readonly kind: 'rule' | 'grid' | 'binds_fn';
  readonly isStateReader: boolean;
  readonly argTypes: readonly SemType[];
  readonly resultType: SemType;
}

export interface WorkflowStateFieldRef {
  readonly key: string;
  readonly area: string;
  readonly field: string;
  readonly type: SemType;
}

export interface WorkflowSubCallRef {
  readonly key: string;
  readonly area: string;
  readonly name: string;
  readonly argTypes: readonly SemType[];
  readonly resultType: SemType;
}

export interface WorkflowDepsPlan {
  readonly actions: Map<string, WorkflowStepSig>;
  readonly queries: Map<string, WorkflowStepSig>;
  readonly ports: Map<string, WorkflowStepSig>;
  readonly rules: Map<string, WorkflowRuleRef>;
  readonly stateFields: Map<string, WorkflowStateFieldRef>;
  readonly workflows?: Map<string, WorkflowSubCallRef>;
  usesSleep?: boolean;
}

/** Walks an `IrExpr` collecting referenced rules (`rule`/`grid`/`binds_fn`) and `state_field` reads. */
export function collectWorkflowExprDeps(
  expr: IrExpr,
  out: Pick<WorkflowDepsPlan, 'rules' | 'stateFields'>,
  defaultArea = '',
): void {
  const walk = (e: IrExpr): void => {
    switch (e.kind) {
      case 'state_field': {
        const key = `${e.area}::${e.field}`;
        if (!out.stateFields.has(key)) out.stateFields.set(key, { key, area: e.area, field: e.field, type: e.type });
        break;
      }
      case 'call': {
        const t = e.target;
        if (t.kind === 'rule' || t.kind === 'grid' || t.kind === 'binds_fn') {
          const area = t.area ?? defaultArea;
          const key = `${area}::${t.name}`;
          if (!out.rules.has(key)) {
            out.rules.set(key, {
              key,
              area,
              name: t.name,
              kind: t.kind,
              isStateReader: t.isStateReader,
              argTypes: t.paramTypes.length > 0 ? t.paramTypes : e.args.map(a => a.type),
              resultType: e.type,
            });
          }
        }
        for (const a of e.args) walk(a);
        break;
      }
      case 'paren': walk(e.inner); break;
      case 'labeled': walk(e.expr); break;
      case 'field': case 'tuple_proj': walk(e.target); break;
      case 'unary': walk(e.operand); break;
      case 'binary': walk(e.left); walk(e.right); break;
      case 'if': walk(e.cond); walk(e.thenExpr); walk(e.elseExpr); break;
      case 'let': walk(e.value); walk(e.body); break;
      case 'quantified': walk(e.iter); walk(e.body); break;
      case 'record_lit': for (const f of e.fields) walk(f.value); break;
      case 'record_update': walk(e.target); for (const f of e.fields) walk(f.value); break;
      case 'list_lit': case 'set_lit': case 'tuple_lit': for (const el of e.elements) walk(el); break;
      case 'map_of':
        for (const en of e.entries) { walk(en.key); walk(en.value); }
        if (e.comp) { walk(e.comp.iter); walk(e.comp.key); walk(e.comp.value); if (e.comp.where) walk(e.comp.where); }
        break;
      case 'list_comp': case 'set_comp':
        walk(e.iter); walk(e.expr); if (e.where) walk(e.where); break;
      case 'closure': walk(e.roots); walk(e.step); break;
      case 'terminal': walk(e.start); walk(e.step); break;
      case 'join_over': walk(e.iter); walk(e.body); break;
      case 'match':
        walk(e.scrutinee);
        for (const a of e.arms) walk(a.expr);
        break;
      case 'combinator':
        walk(e.list); if (e.init) walk(e.init); walk(e.body);
        if (e.sortKeys) for (const sk of e.sortKeys) walk(sk.expr);
        break;
      case 'builtin': for (const a of e.args) walk(a); break;
      default: break;
    }
  };
  walk(expr);
}

/** Collects all step, rule, and `state_field` dependencies across a workflow's contracts and body (transitively over stepped sub-workflows when `program` is provided). */
export function collectWorkflowDeps(
  wf: {
    readonly requires: readonly IrExpr[];
    readonly refuses: readonly { readonly cond: IrExpr; readonly error: IrExpr }[];
    readonly ensures: readonly { readonly pred: IrExpr }[];
    readonly body: readonly IrWorkflowStmt[];
  },
  defaultArea = '',
  program?: ProgramEnv,
): WorkflowDepsPlan {
  const out: WorkflowDepsPlan = {
    actions: new Map(),
    queries: new Map(),
    ports: new Map(),
    rules: new Map(),
    stateFields: new Map(),
    workflows: new Map(),
    usesSleep: false,
  };
  const visitedWfs = new Set<string>();
  const walkWorkflow = (
    curWf: {
      readonly requires: readonly IrExpr[];
      readonly refuses: readonly { readonly cond: IrExpr; readonly error: IrExpr }[];
      readonly ensures: readonly { readonly pred: IrExpr }[];
      readonly body: readonly IrWorkflowStmt[];
    },
    curArea: string,
    includeRules: boolean,
  ): void => {
    const exprSink = includeRules
      ? out
      : { rules: new Map<string, WorkflowRuleRef>(), stateFields: out.stateFields };
    const walkStmts = (stmts: readonly IrWorkflowStmt[]): void => {
      for (const s of stmts) {
        if (s.kind === 'wf_let') {
          collectWorkflowExprDeps(s.value, exprSink, curArea);
        } else if (s.kind === 'wf_step_action') {
          const k = `${s.area}::${s.action}`;
          if (!out.actions.has(k)) out.actions.set(k, { area: s.area, name: s.action, argTypes: s.args.map(a => a.type), resultType: s.resultType });
          for (const a of s.args) collectWorkflowExprDeps(a, exprSink, curArea);
        } else if (s.kind === 'wf_step_query') {
          const k = `${s.area}::${s.query}`;
          if (!out.queries.has(k)) out.queries.set(k, { area: s.area, name: s.query, argTypes: s.args.map(a => a.type), resultType: s.resultType });
          for (const a of s.args) collectWorkflowExprDeps(a, exprSink, curArea);
        } else if (s.kind === 'wf_step_port') {
          const k = `${s.area}::${s.port}::${s.op}`;
          if (!out.ports.has(k)) out.ports.set(k, { area: s.area, name: s.op, port: s.port, argTypes: s.args.map(a => a.type), resultType: s.resultType });
          for (const a of s.args) collectWorkflowExprDeps(a, exprSink, curArea);
        } else if (s.kind === 'wf_step_workflow') {
          const k = `${s.area}::${s.workflow}`;
          if (includeRules && !out.workflows!.has(k)) {
            out.workflows!.set(k, { key: k, area: s.area, name: s.workflow, argTypes: s.args.map(a => a.type), resultType: s.resultType });
          }
          for (const a of s.args) collectWorkflowExprDeps(a, exprSink, curArea);
          if (program !== undefined && !visitedWfs.has(k)) {
            visitedWfs.add(k);
            const targetArea = program.areas.get(s.area);
            const calleeWf = targetArea !== undefined ? getOrLowerArea(targetArea, program).workflows?.find(w => w.name === s.workflow) : undefined;
            if (calleeWf !== undefined) walkWorkflow(calleeWf, s.area, false);
          }
        } else if (s.kind === 'wf_for') {
          collectWorkflowExprDeps(s.iter, exprSink, curArea);
          walkStmts(s.body);
        } else if (s.kind === 'wf_if') {
          collectWorkflowExprDeps(s.cond, exprSink, curArea);
          walkStmts(s.thenStmts);
          walkStmts(s.elseStmts);
        } else if (s.kind === 'wf_match') {
          collectWorkflowExprDeps(s.scrutinee, exprSink, curArea);
          for (const arm of s.arms) walkStmts(arm.stmts);
        } else if (s.kind === 'wf_step_sleep') {
          out.usesSleep = true;
          collectWorkflowExprDeps(s.duration, exprSink, curArea);
        } else if (s.kind === 'wf_return') {
          collectWorkflowExprDeps(s.value, exprSink, curArea);
        }
      }
    };
    for (const r of curWf.requires) collectWorkflowExprDeps(r, exprSink, curArea);
    for (const rf of curWf.refuses) { collectWorkflowExprDeps(rf.cond, exprSink, curArea); collectWorkflowExprDeps(rf.error, exprSink, curArea); }
    for (const en of curWf.ensures) collectWorkflowExprDeps(en.pred, exprSink, curArea);
    walkStmts(curWf.body);
  };
  walkWorkflow(wf, defaultArea, true);
  return out;
}

/**
 * Returns `selected` plus any private local workflows in `allWorkflows` transitively
 * referenced via `wf_step_workflow`, preserving declaration order.
 */
export function collectReachableLocalWorkflows<T extends { readonly name: string; readonly body: readonly IrWorkflowStmt[] }>(
  selected: readonly T[],
  allWorkflows: readonly T[],
  areaName: string,
): readonly T[] {
  const byName = new Map(allWorkflows.map(w => [w.name, w]));
  const included = new Set<string>(selected.map(w => w.name));
  const queue: T[] = [...selected];
  const walkStmts = (stmts: readonly IrWorkflowStmt[]): void => {
    for (const s of stmts) {
      if (s.kind === 'wf_step_workflow' && s.area === areaName && !included.has(s.workflow)) {
        const hit = byName.get(s.workflow);
        if (hit !== undefined) {
          included.add(hit.name);
          queue.push(hit);
        }
      } else if (s.kind === 'wf_if') {
        walkStmts(s.thenStmts);
        walkStmts(s.elseStmts);
      } else if (s.kind === 'wf_match') {
        for (const a of s.arms) walkStmts(a.stmts);
      } else if (s.kind === 'wf_for') {
        walkStmts(s.body);
      }
    }
  };
  while (queue.length > 0) walkStmts(queue.shift()!.body);
  return allWorkflows.filter(w => included.has(w.name));
}

/** Collects all parameter, result, and state-field types across a list of `WorkflowDepsPlan`s. */
export function collectWorkflowDepTypes(depsList: readonly WorkflowDepsPlan[]): SemType[] {
  const out: SemType[] = [];
  for (const d of depsList) {
    for (const s of [...d.actions.values(), ...d.queries.values(), ...d.ports.values()]) {
      out.push(...s.argTypes, s.resultType);
    }
    for (const sf of d.stateFields.values()) out.push(sf.type);
  }
  return out;
}
