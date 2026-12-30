/**
 * Rust Edition 2024 `workflow` codegen emitter (std-only, zero external crates).
 *
 * Reuses `IrWorkflow` / `IrWorkflowStmt` / `IrParam` from Core IR, `emitRustPreamble`
 * for `#![forbid(unsafe_code)]` / `#![allow(...)]`, honors `importTypesFrom` to avoid
 * duplicating named area types, and delegates expression/type lowering to `workflow-expr.ts`.
 */

import {
  unwrapType,
  type AreaEnv,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
} from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { emitRustPreamble } from './preamble.ts';
import {
  emitRsWfExpr,
  RS_WF_CANON_DECIMAL_LINES,
  rsWfType,
  type RustWfCtx,
} from './workflow-expr.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface RustWorkflowEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly includePrivate?: boolean;
}

interface StepSig {
  readonly methodName: string;
  readonly argTypes: readonly SemType[];
  readonly resultType: SemType;
}

interface CollectedDeps {
  readonly actions: Map<string, StepSig>;
  readonly queries: Map<string, StepSig>;
  readonly ports: Map<string, StepSig>;
}

function collectDeps(stmts: readonly IrWorkflowStmt[], out: CollectedDeps): void {
  for (const s of stmts) {
    if (s.kind === 'wf_step_action') {
      const k = `${s.area}::${s.action}`;
      if (!out.actions.has(k)) {
        out.actions.set(k, {
          methodName: escapeRustIdent(`action_${rsSnakeName(s.area)}_${rsSnakeName(s.action)}`),
          argTypes: s.args.map(a => a.type),
          resultType: s.resultType,
        });
      }
    } else if (s.kind === 'wf_step_query') {
      const k = `${s.area}::${s.query}`;
      if (!out.queries.has(k)) {
        out.queries.set(k, {
          methodName: escapeRustIdent(`query_${rsSnakeName(s.area)}_${rsSnakeName(s.query)}`),
          argTypes: s.args.map(a => a.type),
          resultType: s.resultType,
        });
      }
    } else if (s.kind === 'wf_step_port') {
      const k = `${s.area}::${s.port}::${s.op}`;
      if (!out.ports.has(k)) {
        out.ports.set(k, {
          methodName: escapeRustIdent(`port_${rsSnakeName(s.area)}_${rsSnakeName(s.port)}_${rsSnakeName(s.op)}`),
          argTypes: s.args.map(a => a.type),
          resultType: s.resultType,
        });
      }
    } else if (s.kind === 'wf_if') {
      collectDeps(s.thenStmts, out);
      collectDeps(s.elseStmts, out);
    }
  }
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
      if (depth === 0 && i < s.length - 1) {
        balanced = false;
        break;
      }
    }
    if (!balanced || hasTopLevelComma) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function emitRsStmts(
  stmts: readonly IrWorkflowStmt[],
  ctx: RustWfCtx,
  indent: string,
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
          vars.set(stmt.bind, vName);
          varTypes.set(stmt.bind, stmt.resultType);
        } else if (uRet.kind === 'result') {
          out.push(`${indent}let _wf_act_res = _wf_deps.${mName}(${args});`);
          out.push(`${indent}if _wf_act_res.is_ok() { _wf_deps.commit_tx(); } else { _wf_deps.rollback_tx(); }`);
        } else {
          out.push(`${indent}_wf_deps.${mName}(${args});`);
          out.push(`${indent}_wf_deps.commit_tx();`);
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
        const thenRet = emitRsStmts(stmt.thenStmts, { ...curCtx, vars: new Map(vars), varTypes: new Map(varTypes) }, `${indent}    `, emitReturn, out);
        if (stmt.elseStmts.length > 0) {
          out.push(`${indent}} else {`);
          const elseRet = emitRsStmts(stmt.elseStmts, { ...curCtx, vars: new Map(vars), varTypes: new Map(varTypes) }, `${indent}    `, emitReturn, out);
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

function makeWfCtx(wfPascal: string, shared: Pick<RustWfCtx, 'importTypesFrom' | 'recordByKey' | 'records' | 'enumByKey' | 'enums' | 'unionByKey' | 'unions' | 'usesDecimal' | 'usesTimestamp' | 'usesDuration' | 'usesInterval' | 'usesWireValue' | 'nextRecId'>): RustWfCtx {
  return {
    wfPascal,
    vars: new Map(),
    varTypes: new Map(),
    ...shared,
  };
}

function emitSingleRustWorkflow(wf: IrWorkflow, ctx: RustWfCtx): string {
  const wfPascal = rsPascalName(wf.name);
  const deps: CollectedDeps = { actions: new Map(), queries: new Map(), ports: new Map() };
  collectDeps(wf.body, deps);

  const okType = rsWfType(wf.returnType, ctx);
  const errTypes = [...new Set(wf.refuses.map(r => rsWfType(r.error.type, ctx)))];
  const multiRefuseErr = errTypes.length > 1;
  const errType = errTypes.length === 0 ? '()' : multiRefuseErr ? 'String' : errTypes[0]!;
  const paramTypes = wf.params.map(p => ({ name: escapeRustIdent(rsSnakeName(p.name)), rawName: p.name, type: p.type, rs: rsWfType(p.type, ctx) }));

  const traitLines: string[] = [`pub trait ${wfPascal}Deps {`];
  for (const bucket of [deps.actions, deps.queries, deps.ports]) {
    for (const s of bucket.values()) {
      const args = s.argTypes.map((t, i) => `arg${i}: ${rsWfType(t, ctx)}`).join(', ');
      const sigArgs = args.length > 0 ? `&mut self, ${args}` : '&mut self';
      traitLines.push(`    fn ${s.methodName}(${sigArgs}) -> ${rsWfType(s.resultType, ctx)};`);
    }
  }
  traitLines.push('    fn begin_tx(&mut self) {}', '    fn commit_tx(&mut self) {}', '    fn rollback_tx(&mut self) {}', '}');

  const bodyLines: string[] = [];
  const fnVars = new Map<string, string>();
  const fnVarTypes = new Map<string, SemType>();
  for (const p of paramTypes) {
    bodyLines.push(`    let ${p.name}: ${p.rs} = _wf_input.${p.name};`);
    fnVars.set(p.rawName, p.name);
    fnVarTypes.set(p.rawName, p.type);
  }
  const fnCtx: RustWfCtx = { ...ctx, vars: fnVars, varTypes: fnVarTypes };

  for (const req of wf.requires) {
    bodyLines.push(`    if !(${stripOuterParens(emitRsWfExpr(req, fnCtx, false))}) {`);
    bodyLines.push(`        return WorkflowOutcome::Disabled;`);
    bodyLines.push('    }');
  }
  for (const ref of wf.refuses) {
    const rawErrExpr = stripOuterParens(emitRsWfExpr(ref.error, fnCtx, true));
    const refErrRsType = rsWfType(ref.error.type, fnCtx);
    const errExpr = multiRefuseErr && refErrRsType !== 'String' ? `format!("{:?}", ${rawErrExpr})` : rawErrExpr;
    bodyLines.push(`    if ${stripOuterParens(emitRsWfExpr(ref.cond, fnCtx, false))} {`);
    bodyLines.push(`        return WorkflowOutcome::Refused(${errExpr});`);
    bodyLines.push('    }');
  }

  const emitReturn = (exprCode: string, curCtx: RustWfCtx, ind: string, out: string[]): void => {
    if (wf.ensures.length === 0) {
      out.push(`${ind}return WorkflowOutcome::Ok(${exprCode});`);
      return;
    }
    out.push(`${ind}let _wf_result: ${okType} = ${exprCode};`);
    for (let i = 0; i < wf.ensures.length; i++) {
      const ens = wf.ensures[i]!;
      const ensVars = new Map(curCtx.vars);
      const ensTypes = new Map(curCtx.varTypes);
      const binder = ens.binder ?? 'result';
      ensVars.set(binder, '_wf_result');
      ensTypes.set(binder, wf.returnType);
      const predCode = stripOuterParens(emitRsWfExpr(ens.pred, { ...curCtx, vars: ensVars, varTypes: ensTypes }, false));
      const msg = `Workflow "${wf.name}" ensures clause #${i + 1} failed.`;
      out.push(`${ind}if !(${predCode}) {`);
      out.push(`${ind}    return WorkflowOutcome::EnsuresViolation(${JSON.stringify(msg)}.to_string());`);
      out.push(`${ind}}`);
    }
    out.push(`${ind}return WorkflowOutcome::Ok(_wf_result);`);
  };

  const alwaysRet = emitRsStmts(wf.body, fnCtx, '    ', emitReturn, bodyLines);
  if (!alwaysRet) {
    if (unwrapType(wf.returnType).kind === 'unit') {
      emitReturn('()', fnCtx, '    ', bodyLines);
    } else {
      bodyLines.push(`    WorkflowOutcome::EnsuresViolation(${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)}.to_string())`);
    }
  }

  const out: string[] = [];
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
    if (ctx.usesTimestamp) {
      lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonTimestamp { pub epoch_nanos: i128 }', '');
    }
    if (ctx.usesDuration) {
      lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonDuration { pub total_millis: i128 }', '');
    }
    if (ctx.usesInterval) {
      lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonInterval<T: Ord> { pub lo: T, pub hi: T }', '');
    }
    if (ctx.usesWireValue) {
      lines.push('pub type WireValue = String;', '');
    }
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
      } else if (v.args.length === 0) {
        lines.push(`    ${vn},`);
      } else {
        lines.push(`    ${vn}(${v.args.map(a => rsWfType(a, ctx)).join(', ')}),`);
      }
    }
    lines.push('}', '');
  }
  for (const rec of ctx.records) {
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${rec.name} {`);
    for (const f of rec.fields) lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.name))}: ${rsWfType(f.type, ctx)},`);
    lines.push('}', '');
  }
}

/** Emits Rust Edition 2024 code for a single `IrWorkflow` (without shared `WorkflowOutcome`). */
export function emitRustWorkflow(wf: IrWorkflow, options?: RustWorkflowEmitOptions): string {
  const wfPascal = rsPascalName(wf.name);
  const ctx = makeWfCtx(wfPascal, {
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
    recordByKey: new Map(),
    records: [],
    enumByKey: new Map(),
    enums: [],
    unionByKey: new Map(),
    unions: [],
    usesDecimal: false,
    usesTimestamp: false,
    usesDuration: false,
    usesInterval: false,
    usesWireValue: false,
    nextRecId: 0,
  });
  const body = emitSingleRustWorkflow(wf, ctx);
  const out: string[] = [];
  emitCollectedDefs(ctx, out);
  out.push(body);
  return out.join('\n');
}

/** Emits a std-only Rust Edition 2024 module containing `pub workflow` runners. */
export function emitRustWorkflowModule(
  areaName: string,
  workflows: readonly IrWorkflow[],
  options?: RustWorkflowEmitOptions,
): string {
  const selected = options?.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const sharedCtx = makeWfCtx(rsPascalName(areaName), {
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
    recordByKey: new Map(),
    records: [],
    enumByKey: new Map(),
    enums: [],
    unionByKey: new Map(),
    unions: [],
    usesDecimal: false,
    usesTimestamp: false,
    usesDuration: false,
    usesInterval: false,
    usesWireValue: false,
    nextRecId: 0,
  });
  const bodyBlocks = selected.map(wf => {
    sharedCtx.nextRecId = 0;
    const wfCtx: RustWfCtx = { ...sharedCtx, wfPascal: rsPascalName(wf.name), vars: new Map(), varTypes: new Map() };
    const blk = emitSingleRustWorkflow(wf, wfCtx);
    sharedCtx.usesDecimal = sharedCtx.usesDecimal || wfCtx.usesDecimal;
    sharedCtx.usesTimestamp = sharedCtx.usesTimestamp || wfCtx.usesTimestamp;
    sharedCtx.usesDuration = sharedCtx.usesDuration || wfCtx.usesDuration;
    sharedCtx.usesInterval = sharedCtx.usesInterval || wfCtx.usesInterval;
    sharedCtx.usesWireValue = sharedCtx.usesWireValue || wfCtx.usesWireValue;
    return blk;
  });

  const extraUses: string[] = [];
  if (options?.importTypesFrom !== undefined) {
    extraUses.push(`${options.importTypesFrom}::*`);
    if (options.importTypesFrom.startsWith('super::')) {
      const rtNames: string[] = [];
      if (sharedCtx.usesDecimal) rtNames.push('CanonDecimal');
      if (sharedCtx.usesTimestamp) rtNames.push('CanonTimestamp');
      if (sharedCtx.usesDuration) rtNames.push('CanonDuration');
      if (sharedCtx.usesInterval) rtNames.push('CanonInterval');
      if (sharedCtx.usesWireValue) rtNames.push('WireValue');
      if (rtNames.length === 1) extraUses.push(`super::_runtime::${rtNames[0]}`);
      else if (rtNames.length > 1) extraUses.push(`super::_runtime::{${rtNames.join(', ')}}`);
    }
  }

  const lines: string[] = [];
  emitRustPreamble(lines, {
    title: `${areaName} workflows`,
    ...(extraUses.length > 0 ? { extraUses } : {}),
  });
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
  for (const blk of bodyBlocks) {
    lines.push(blk, '');
  }
  return lines.join('\n');
}
