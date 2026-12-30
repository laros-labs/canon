/**
 * Rust Edition 2024 `workflow` codegen emitter (std-only, zero external crates).
 *
 * Consumes `collectWorkflowDeps` from `emitter-sdk.ts`, supports unbound refused
 * `Result` action early-exit after rollback (RC-03), exact `CanonDecimal`
 * arithmetic (RC-05), and rule inlining + required state snapshot reads (RC-06).
 */

import {
  collectUnboundResultActionErrors,
  collectWorkflowDeps,
  unwrapType,
  type AreaEnv,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
} from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { emitRustPreamble } from './preamble.ts';
import { emitRsWfExpr, rsWfType, type RustWfCtx } from './workflow-expr.ts';
import {
  buildRsStateFieldExprMap,
  emitInlinedRsRule,
  emitRsStateSnapshotStructs,
  RS_WF_CANON_DECIMAL_LINES,
  resolveRustWorkflowRules,
} from './workflow-rules.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface RustWorkflowEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly includePrivate?: boolean;
}

function stripOuterParens(code: string): string {
  let s = code.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let balanced = true;
    let hasTopLevelComma = false;
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      else if (depth === 1 && s[i] === ',') hasTopLevelComma = true;
      if (depth === 0 && i < s.length - 1) { balanced = false; break; }
    }
    if (!balanced || hasTopLevelComma) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function makeWfCtx(
  wfPascal: string,
  shared: Pick<RustWfCtx, 'importTypesFrom' | 'defaultArea' | 'ruleCalls' | 'recordByKey' | 'records' | 'enumByKey' | 'enums' | 'unionByKey' | 'unions' | 'usesDecimal' | 'usesRoundingMode' | 'usesTimestamp' | 'usesDuration' | 'usesInterval' | 'usesWireValue' | 'nextRecId'>,
): RustWfCtx {
  return { wfPascal, vars: new Map(), varTypes: new Map(), ...shared };
}

function emitRsStmts(
  stmts: readonly IrWorkflowStmt[],
  ctx: RustWfCtx,
  indent: string,
  hasStateSnapshot: boolean,
  formatRefuseErr: (errExpr: string, errType: SemType) => string,
  emitReturn: (exprCode: string, curCtx: RustWfCtx, ind: string, out: string[]) => void,
  out: string[],
): boolean {
  const vars = new Map(ctx.vars);
  const varTypes = new Map(ctx.varTypes);
  const curCtx: RustWfCtx = { ...ctx, vars, varTypes };

  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_let': {
        const vName = escapeRustIdent(rsSnakeName(stmt.name));
        out.push(`${indent}let ${vName}: ${rsWfType(stmt.type, curCtx)} = ${stripOuterParens(emitRsWfExpr(stmt.value, curCtx, true))};`);
        vars.set(stmt.name, vName);
        varTypes.set(stmt.name, stmt.type);
        break;
      }
      case 'wf_step_action': {
        const mName = escapeRustIdent(`action_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.action)}`);
        const args = stmt.args.map(a => emitRsWfExpr(a, curCtx, true)).join(', ');
        const uRet = unwrapType(stmt.resultType);
        out.push(`${indent}_wf_deps.begin_tx();`);
        if (stmt.bind !== undefined) {
          const vName = escapeRustIdent(rsSnakeName(stmt.bind));
          out.push(`${indent}let ${vName}: ${rsWfType(stmt.resultType, curCtx)} = _wf_deps.${mName}(${args});`);
          if (uRet.kind === 'result') {
            out.push(`${indent}if ${vName}.is_ok() { _wf_deps.commit_tx(); } else { _wf_deps.rollback_tx(); }`);
          } else {
            out.push(`${indent}_wf_deps.commit_tx();`);
          }
          if (hasStateSnapshot) out.push(`${indent}_wf_state = _wf_deps.state();`);
          vars.set(stmt.bind, vName);
          varTypes.set(stmt.bind, stmt.resultType);
        } else if (uRet.kind === 'result') {
          out.push(`${indent}let _wf_act_res = _wf_deps.${mName}(${args});`);
          out.push(`${indent}match _wf_act_res {`);
          out.push(`${indent}    Ok(_) => { _wf_deps.commit_tx();${hasStateSnapshot ? ' _wf_state = _wf_deps.state();' : ''} }`);
          out.push(`${indent}    Err(_wf_err) => { _wf_deps.rollback_tx(); return WorkflowOutcome::Refused(${formatRefuseErr('_wf_err', uRet.err)}); }`);
          out.push(`${indent}}`);
        } else {
          out.push(`${indent}_wf_deps.${mName}(${args});`);
          out.push(`${indent}_wf_deps.commit_tx();`);
          if (hasStateSnapshot) out.push(`${indent}_wf_state = _wf_deps.state();`);
        }
        break;
      }
      case 'wf_step_query': {
        const mName = escapeRustIdent(`query_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.query)}`);
        const args = stmt.args.map(a => emitRsWfExpr(a, curCtx, true)).join(', ');
        const vName = escapeRustIdent(rsSnakeName(stmt.bind));
        out.push(`${indent}let ${vName}: ${rsWfType(stmt.resultType, curCtx)} = _wf_deps.${mName}(${args});`);
        vars.set(stmt.bind, vName);
        varTypes.set(stmt.bind, stmt.resultType);
        break;
      }
      case 'wf_step_port': {
        const mName = escapeRustIdent(`port_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.port)}_${rsSnakeName(stmt.op)}`);
        const args = stmt.args.map(a => emitRsWfExpr(a, curCtx, true)).join(', ');
        const vName = escapeRustIdent(rsSnakeName(stmt.bind));
        out.push(`${indent}let ${vName}: ${rsWfType(stmt.resultType, curCtx)} = _wf_deps.${mName}(${args});`);
        vars.set(stmt.bind, vName);
        varTypes.set(stmt.bind, stmt.resultType);
        break;
      }
      case 'wf_if': {
        out.push(`${indent}if ${stripOuterParens(emitRsWfExpr(stmt.cond, curCtx, false))} {`);
        const thenRet = emitRsStmts(stmt.thenStmts, { ...curCtx, vars: new Map(vars), varTypes: new Map(varTypes) }, `${indent}    `, hasStateSnapshot, formatRefuseErr, emitReturn, out);
        if (stmt.elseStmts.length > 0) {
          out.push(`${indent}} else {`);
          const elseRet = emitRsStmts(stmt.elseStmts, { ...curCtx, vars: new Map(vars), varTypes: new Map(varTypes) }, `${indent}    `, hasStateSnapshot, formatRefuseErr, emitReturn, out);
          out.push(`${indent}}`);
          if (thenRet && elseRet) return true;
        } else {
          out.push(`${indent}}`);
        }
        break;
      }
      case 'wf_return': {
        emitReturn(stripOuterParens(emitRsWfExpr(stmt.value, curCtx, true)), curCtx, indent, out);
        return true;
      }
    }
  }
  return false;
}

function emitSingleRustWorkflow(wf: IrWorkflow, deps: WorkflowDepsPlan, ctx: RustWfCtx): string {
  const wfPascal = rsPascalName(wf.name);
  const okType = rsWfType(wf.returnType, ctx);
  const unboundErrSemTypes: SemType[] = [];
  collectUnboundResultActionErrors(wf.body, unboundErrSemTypes);
  const allErrTypes = [
    ...new Set([
      ...wf.refuses.map(r => rsWfType(r.error.type, ctx)),
      ...unboundErrSemTypes.map(t => rsWfType(t, ctx)),
    ]),
  ];
  const multiRefuseErr = allErrTypes.length > 1;
  const errType = allErrTypes.length === 0 ? '()' : multiRefuseErr ? 'String' : allErrTypes[0]!;
  const formatRefuseErr = (exprCode: string, semTy: SemType): string =>
    multiRefuseErr && rsWfType(semTy, ctx) !== 'String' ? `format!("{:?}", ${exprCode})` : exprCode;

  const hasStateSnapshot = deps.stateFields.size > 0;
  const stateSnapOut: string[] = [];
  let stateSnapName: string | undefined;
  if (hasStateSnapshot) {
    const snap = emitRsStateSnapshotStructs(wfPascal, deps.stateFields, t => rsWfType(t, ctx));
    stateSnapName = snap.structName;
    stateSnapOut.push(...snap.lines);
  }

  const paramTypes = wf.params.map(p => ({ name: escapeRustIdent(rsSnakeName(p.name)), rawName: p.name, type: p.type, rs: rsWfType(p.type, ctx) }));
  const traitLines: string[] = [`pub trait ${wfPascal}Deps {`];
  for (const bucket of [deps.actions, deps.queries, deps.ports]) {
    for (const s of bucket.values()) {
      const mName =
        bucket === deps.actions
          ? escapeRustIdent(`action_${rsSnakeName(s.area)}_${rsSnakeName(s.name)}`)
          : bucket === deps.queries
            ? escapeRustIdent(`query_${rsSnakeName(s.area)}_${rsSnakeName(s.name)}`)
            : escapeRustIdent(`port_${rsSnakeName(s.area)}_${rsSnakeName(s.port!)}_${rsSnakeName(s.name)}`);
      const args = s.argTypes.map((t, i) => `arg${i}: ${rsWfType(t, ctx)}`).join(', ');
      const sigArgs = args.length > 0 ? `&mut self, ${args}` : '&mut self';
      traitLines.push(`    fn ${mName}(${sigArgs}) -> ${rsWfType(s.resultType, ctx)};`);
    }
  }
  if (stateSnapName !== undefined) traitLines.push(`    fn state(&self) -> ${stateSnapName};`);
  traitLines.push('    fn begin_tx(&mut self) {}', '    fn commit_tx(&mut self) {}', '    fn rollback_tx(&mut self) {}', '}');

  const bodyLines: string[] = [];
  if (hasStateSnapshot) {
    bodyLines.push('    let mut _wf_state = _wf_deps.state();');
  }
  const fnVars = new Map<string, string>();
  const fnVarTypes = new Map<string, SemType>();
  for (const p of paramTypes) {
    bodyLines.push(`    let ${p.name}: ${p.rs} = _wf_input.${p.name};`);
    fnVars.set(p.rawName, p.name);
    fnVarTypes.set(p.rawName, p.type);
  }
  const fnCtx: RustWfCtx = {
    ...ctx,
    vars: fnVars,
    varTypes: fnVarTypes,
    stateFields: buildRsStateFieldExprMap(deps.stateFields, '_wf_state'),
  };

  for (const req of wf.requires) {
    bodyLines.push(`    if !(${stripOuterParens(emitRsWfExpr(req, fnCtx, false))}) {`);
    bodyLines.push('        return WorkflowOutcome::Disabled;');
    bodyLines.push('    }');
  }
  for (const ref of wf.refuses) {
    const rawErrExpr = stripOuterParens(emitRsWfExpr(ref.error, fnCtx, true));
    bodyLines.push(`    if ${stripOuterParens(emitRsWfExpr(ref.cond, fnCtx, false))} {`);
    bodyLines.push(`        return WorkflowOutcome::Refused(${formatRefuseErr(rawErrExpr, ref.error.type)});`);
    bodyLines.push('    }');
  }

  const emitReturn = (exprCode: string, curCtx: RustWfCtx, ind: string, out: string[]): void => {
    if (wf.ensures.length === 0) { out.push(`${ind}return WorkflowOutcome::Ok(${exprCode});`); return; }
    out.push(`${ind}let _wf_result: ${okType} = ${exprCode};`);
    for (let i = 0; i < wf.ensures.length; i++) {
      const ens = wf.ensures[i]!;
      const ensVars = new Map(curCtx.vars);
      const ensTypes = new Map(curCtx.varTypes);
      ensVars.set(ens.binder ?? 'result', '_wf_result');
      ensTypes.set(ens.binder ?? 'result', wf.returnType);
      const predCode = stripOuterParens(emitRsWfExpr(ens.pred, { ...curCtx, vars: ensVars, varTypes: ensTypes }, false));
      const msg = `Workflow "${wf.name}" ensures clause #${i + 1} failed.`;
      out.push(`${ind}if !(${predCode}) {`, `${ind}    return WorkflowOutcome::EnsuresViolation(${JSON.stringify(msg)}.to_string());`, `${ind}}`);
    }
    out.push(`${ind}return WorkflowOutcome::Ok(_wf_result);`);
  };

  const alwaysRet = emitRsStmts(wf.body, fnCtx, '    ', hasStateSnapshot, formatRefuseErr, emitReturn, bodyLines);
  if (!alwaysRet) {
    if (unwrapType(wf.returnType).kind === 'unit') emitReturn('()', fnCtx, '    ', bodyLines);
    else bodyLines.push(`    WorkflowOutcome::EnsuresViolation(${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)}.to_string())`);
  }

  const out: string[] = [...stateSnapOut];
  if (paramTypes.length > 0) {
    out.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${wfPascal}Input {`);
    for (const p of paramTypes) out.push(`    pub ${p.name}: ${p.rs},`);
    out.push('}', '');
  }
  out.push(...traitLines, '');
  const sigInput = paramTypes.length > 0 ? `, _wf_input: ${wfPascal}Input` : '';
  out.push(`pub fn run_${escapeRustIdent(rsSnakeName(wf.name))}<D: ${wfPascal}Deps>(_wf_deps: &mut D${sigInput}) -> WorkflowOutcome<${okType}, ${errType}> {`);
  out.push(...bodyLines, '}');
  return out.join('\n');
}

function emitCollectedDefs(ctx: RustWfCtx, lines: string[]): void {
  if (ctx.importTypesFrom === undefined) {
    if (ctx.usesDecimal) lines.push(...RS_WF_CANON_DECIMAL_LINES);
    if (ctx.usesTimestamp) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonTimestamp { pub epoch_nanos: i128 }', '');
    if (ctx.usesDuration) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonDuration { pub total_millis: i128 }', '');
    if (ctx.usesInterval) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonInterval<T: Ord> { pub lo: T, pub hi: T }', '');
    if (ctx.usesWireValue) lines.push('pub type WireValue = String;', '');
  }
  for (const en of ctx.enums) {
    lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', `pub enum ${en.name} {`);
    for (const m of en.members) lines.push(`    ${rsPascalName(m)},`);
    lines.push('}', '');
  }
  for (const un of ctx.unions) {
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub enum ${un.name} {`);
    for (const v of un.variants) {
      const vn = rsPascalName(v.name);
      if (v.namedFields && v.namedFields.length > 0) {
        lines.push(`    ${vn} { ${v.namedFields.map(nf => `${escapeRustIdent(rsSnakeName(nf.name))}: ${rsWfType(nf.type, ctx)}`).join(', ')} },`);
      } else if (v.args.length === 0) lines.push(`    ${vn},`);
      else lines.push(`    ${vn}(${v.args.map(a => rsWfType(a, ctx)).join(', ')}),`);
    }
    lines.push('}', '');
  }
  for (const rec of ctx.records) {
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${rec.name} {`);
    for (const f of rec.fields) lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.name))}: ${rsWfType(f.type, ctx)},`);
    lines.push('}', '');
  }
}

function syncFlags(target: RustWfCtx, src: RustWfCtx): void {
  target.usesDecimal = target.usesDecimal || src.usesDecimal;
  target.usesRoundingMode = target.usesRoundingMode || src.usesRoundingMode;
  target.usesTimestamp = target.usesTimestamp || src.usesTimestamp;
  target.usesDuration = target.usesDuration || src.usesDuration;
  target.usesInterval = target.usesInterval || src.usesInterval;
  target.usesWireValue = target.usesWireValue || src.usesWireValue;
}

/** Emits Rust Edition 2024 code for a single `IrWorkflow` (without shared `WorkflowOutcome`). */
export function emitRustWorkflow(wf: IrWorkflow, options?: RustWorkflowEmitOptions): string {
  const areaName = options?.area?.areaName ?? '';
  const deps = collectWorkflowDeps(wf, areaName);
  const rules = resolveRustWorkflowRules(areaName, [deps], options ?? {});
  const sharedCtx = makeWfCtx(rsPascalName(wf.name), {
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
    defaultArea: areaName,
    ruleCalls: rules.ruleCalls,
    recordByKey: new Map(), records: [], enumByKey: new Map(), enums: [], unionByKey: new Map(), unions: [],
    usesDecimal: false, usesRoundingMode: false, usesTimestamp: false, usesDuration: false, usesInterval: false, usesWireValue: false, nextRecId: 0,
  });
  const ruleBlocks = rules.inlineRules.map(ir =>
    emitInlinedRsRule(ir.irRule, ir.ident, ir.stateFields, ir.needsState, sharedCtx, t => rsWfType(t, sharedCtx)),
  );
  const body = emitSingleRustWorkflow(wf, deps, sharedCtx);
  const out: string[] = [];
  emitCollectedDefs(sharedCtx, out);
  for (const rb of ruleBlocks) out.push(rb, '');
  out.push(body);
  return out.join('\n');
}

/** Emits a std-only Rust Edition 2024 module containing `pub workflow` runners and reports `_runtime` helpers used. */
export function generateRustWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: RustWorkflowEmitOptions,
): { readonly content: string; readonly usedRuntimeHelpers: readonly string[] } {
  const selected = options?.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const depsList = selected.map(wf => collectWorkflowDeps(wf, areaName));
  const rules = resolveRustWorkflowRules(areaName, depsList, options ?? {});
  const sharedCtx = makeWfCtx(rsPascalName(areaName), {
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
    defaultArea: areaName,
    ruleCalls: rules.ruleCalls,
    recordByKey: new Map(), records: [], enumByKey: new Map(), enums: [], unionByKey: new Map(), unions: [],
    usesDecimal: false, usesRoundingMode: false, usesTimestamp: false, usesDuration: false, usesInterval: false, usesWireValue: false, nextRecId: 0,
  });
  const ruleBlocks = rules.inlineRules.map(ir =>
    emitInlinedRsRule(ir.irRule, ir.ident, ir.stateFields, ir.needsState, sharedCtx, t => rsWfType(t, sharedCtx)),
  );
  const bodyBlocks = selected.map((wf, idx) => {
    sharedCtx.nextRecId = 0;
    const wfCtx: RustWfCtx = { ...sharedCtx, wfPascal: rsPascalName(wf.name), vars: new Map(), varTypes: new Map() };
    const blk = emitSingleRustWorkflow(wf, depsList[idx]!, wfCtx);
    syncFlags(sharedCtx, wfCtx);
    return blk;
  });

  const usedRuntimeHelpers: string[] = [];
  if (sharedCtx.usesDecimal) usedRuntimeHelpers.push('CanonDecimal');
  if (sharedCtx.usesRoundingMode) usedRuntimeHelpers.push('CanonRoundingMode');
  if (sharedCtx.usesTimestamp) usedRuntimeHelpers.push('CanonTimestamp');
  if (sharedCtx.usesDuration) usedRuntimeHelpers.push('CanonDuration');
  if (sharedCtx.usesInterval) usedRuntimeHelpers.push('CanonInterval');
  if (sharedCtx.usesWireValue) usedRuntimeHelpers.push('WireValue');

  const extraUses: string[] = [];
  if (options?.importTypesFrom !== undefined) {
    extraUses.push(`${options.importTypesFrom}::*`);
    if (options.importTypesFrom.startsWith('super::')) {
      if (usedRuntimeHelpers.length === 1) extraUses.push(`super::_runtime::${usedRuntimeHelpers[0]}`);
      else if (usedRuntimeHelpers.length > 1) extraUses.push(`super::_runtime::{${usedRuntimeHelpers.join(', ')}}`);
    }
  }

  const lines: string[] = [];
  emitRustPreamble(lines, { title: `${areaName} workflows`, ...(extraUses.length > 0 ? { extraUses } : {}) });
  lines.push(
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub enum WorkflowOutcome<Ok, Err> {',
    '    Ok(Ok),',
    '    Disabled,',
    '    Refused(Err),',
    '    EnsuresViolation(String),',
    '}',
    '',
  );
  emitCollectedDefs(sharedCtx, lines);
  for (const rb of ruleBlocks) lines.push(rb, '');
  for (const blk of bodyBlocks) lines.push(blk, '');
  return { content: lines.join('\n'), usedRuntimeHelpers };
}

/** Emits a std-only Rust Edition 2024 module containing `pub workflow` runners. */
export function emitRustWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: RustWorkflowEmitOptions,
): string {
  return generateRustWorkflowModule(areaName, workflows, options).content;
}
