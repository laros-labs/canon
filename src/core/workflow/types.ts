/**
 * Pure Core types and spec-generated classification rules for bounded `workflow` declarations.
 *
 * Consumes `pub` types and decision grids generated from `specs/canon_glue/canon_glue_workflows.canon`
 * (zero hand-written shadow duplicates). Pure module — zero `node:*`, `bun:*`, or `typescript` imports.
 */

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
        case 'wf_step_action': case 'wf_step_query': case 'wf_step_port':
          out.push(s.resultType); for (const a of s.args) walkExpr(a); break;
        case 'wf_if': walkExpr(s.cond); walkStmts(s.thenStmts); walkStmts(s.elseStmts); break;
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
