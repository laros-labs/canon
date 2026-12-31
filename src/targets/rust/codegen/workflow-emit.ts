/**
 * Rust Edition 2024 `workflow` codegen emitter (std-only, zero external crates).
 *
 * Wave 2 unified architecture:
 * - Reuses Wave 1's `emitRustExpr`, `emitOwnedRustExpr`, `emitRustRuleBody`,
 *   `compileRustPatAlts`, `isCopyRsType`, `rsParamType`, and `runtime-decimal.ts`.
 * - Calls exported `super::<stem>::<rule>` functions directly instead of duplicating them.
 * - Drops `*Input` wrapper structs in favor of direct borrowed/Copy parameters.
 * - Emits clean `#![allow(dead_code)]`-only files clean under `rustc --edition 2024 -D warnings`.
 */

import {
  collectReachableLocalWorkflows,
  collectUnboundResultActionErrors,
  collectWorkflowDeps,
  getOrLowerArea,
  unwrapType,
  type AreaEnv,
  type IrParam,
  type IrWorkflow,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import { ensureAreaPortPlans } from '../../../core/checker/port-check.ts';
import { irExprMentionsLocal, stripOuterParens } from './expr-ownership.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { emitRustPreamble } from './preamble.ts';
import { classifyRsParamMode } from './types-traits.ts';
import { compileRsWfMatchArmAlts, emitRsWfExpr, rsWfType, type RustWfCtx } from './workflow-expr.ts';
import {
  buildRsStateFieldExprMap,
  emitInlinedRsRule,
  emitRsStateSnapshotStructs,
  makeWorkflowRsContext,
  resolveRustWorkflowRules,
} from './workflow-rules.ts';
import { collectRsDepsMethodSpecs, emitRsWfCollectedDefs, emitRsWfForStmt, emitRsWfSubWorkflowStmt, type RsSubWorkflowLookup } from './workflow-subcall.ts';

export type { IrParam, IrWorkflow, IrWorkflowStmt };
export type WorkflowParam = IrParam;

export interface RustWorkflowEmitOptions {
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
  readonly importTypesFrom?: string;
  readonly includePrivate?: boolean;
  readonly resolveCrossAreaModPath?: (ownerArea: string) => string | undefined;
  readonly resolveCrossAreaWorkflowsFrom?: (ownerArea: string) => string | undefined;
  readonly isExportedFromArea?: (ownerArea: string, ruleFnName: string) => boolean;
}

function stmtsMentionLocal(stmts: readonly IrWorkflowStmt[], name: string): boolean {
  return stmts.some(s => {
    switch (s.kind) {
      case 'wf_let': return irExprMentionsLocal(s.value, name);
      case 'wf_step_action': case 'wf_step_query': case 'wf_step_port': case 'wf_step_workflow':
        return s.args.some(a => irExprMentionsLocal(a, name));
      case 'wf_for': return irExprMentionsLocal(s.iter, name) || stmtsMentionLocal(s.body, name);
      case 'wf_if': return irExprMentionsLocal(s.cond, name) || stmtsMentionLocal(s.thenStmts, name) || stmtsMentionLocal(s.elseStmts, name);
      case 'wf_match': return irExprMentionsLocal(s.scrutinee, name) || s.arms.some(a => stmtsMentionLocal(a.stmts, name));
      case 'wf_step_sleep': return irExprMentionsLocal(s.duration, name);
      case 'wf_return': return irExprMentionsLocal(s.value, name);
    }
  });
}

function wfMentionsParam(wf: IrWorkflow, name: string): boolean {
  if (wf.requires.some(r => irExprMentionsLocal(r, name))) return true;
  if (wf.refuses.some(rf => irExprMentionsLocal(rf.cond, name) || irExprMentionsLocal(rf.error, name))) return true;
  if (wf.ensures.some(en => irExprMentionsLocal(en.pred, name))) return true;
  return stmtsMentionLocal(wf.body, name);
}

function lookupStepParamNames(
  program: ProgramEnv | undefined,
  areaName: string,
  kind: 'action' | 'query' | 'port',
  targetName: string,
  argCount: number,
  portName?: string,
): string[] {
  const owner = program?.areas.get(areaName);
  if (owner !== undefined && program !== undefined) {
    if (kind === 'action' || kind === 'query') {
      const entry = owner.callables.get(targetName);
      if (entry !== undefined && (entry.kind === 'action' || entry.kind === 'query') && entry.params.length === argCount) {
        return entry.params.map(p => escapeRustIdent(rsSnakeName(p.name)));
      }
    } else if (kind === 'port' && portName !== undefined) {
      const opPlan = ensureAreaPortPlans(owner, program).get(portName)?.ops.find(o => o.opName === targetName);
      if (opPlan !== undefined && opPlan.contract.params.length === argCount) {
        return opPlan.contract.params.map(p => escapeRustIdent(rsSnakeName(p.name)));
      }
    }
  }
  return Array.from({ length: argCount }, (_, i) => `arg${i}`);
}

function pickLocalName(preferred: string, taken: ReadonlySet<string>): string {
  if (!taken.has(preferred)) return preferred;
  const fallback = `_wf_${preferred}`;
  return taken.has(fallback) ? `${fallback}_` : fallback;
}

function emitRsStmts(
  stmts: readonly IrWorkflowStmt[],
  ctx: RustWfCtx,
  indent: string,
  depsVar: string,
  stateVar: string | undefined,
  ensuresPreds: readonly IrWorkflow['ensures'][number][],
  formatRefuseErr: (errExpr: string, errType: SemType) => string,
  emitReturn: (exprCode: string, curCtx: RustWfCtx, ind: string, out: string[]) => void,
  out: string[],
  subLookup?: RsSubWorkflowLookup,
): boolean {
  const vars = new Map(ctx.vars);
  const varTypes = new Map(ctx.varTypes);
  const borrowedParams = new Map(ctx.rsCtx.borrowedParams ?? []);
  const curCtx: RustWfCtx = { ...ctx, vars, varTypes, rsCtx: { ...ctx.rsCtx, borrowedParams } };

  const isUsedAfter = (idx: number, rawName: string): boolean =>
    stmtsMentionLocal(stmts.slice(idx + 1), rawName) ||
    ensuresPreds.some(en => irExprMentionsLocal(en.pred, rawName));

  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i]!;
    switch (stmt.kind) {
      case 'wf_let': {
        const rawIdent = escapeRustIdent(rsSnakeName(stmt.name));
        const used = isUsedAfter(i, stmt.name);
        const declIdent = used ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
        out.push(`${indent}let ${declIdent}: ${rsWfType(stmt.type, curCtx)} = ${stripOuterParens(emitRsWfExpr(stmt.value, curCtx, true))};`);
        vars.set(stmt.name, declIdent);
        varTypes.set(stmt.name, stmt.type);
        borrowedParams.delete(declIdent);
        break;
      }
      case 'wf_step_action': {
        const mName = escapeRustIdent(`action_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.action)}`);
        const args = stmt.args.map(a => stripOuterParens(emitRsWfExpr(a, curCtx, true))).join(', ');
        const uRet = unwrapType(stmt.resultType);
        out.push(`${indent}${depsVar}.begin_tx();`);
        if (stmt.bind !== undefined) {
          const rawIdent = escapeRustIdent(rsSnakeName(stmt.bind));
          const used = isUsedAfter(i, stmt.bind) || uRet.kind === 'result';
          const declIdent = used ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
          out.push(`${indent}let ${declIdent}: ${rsWfType(stmt.resultType, curCtx)} = ${depsVar}.${mName}(${args});`);
          if (uRet.kind === 'result') {
            out.push(`${indent}if ${declIdent}.is_ok() { ${depsVar}.commit_tx(); } else { ${depsVar}.rollback_tx(); }`);
          } else {
            out.push(`${indent}${depsVar}.commit_tx();`);
          }
          if (stateVar !== undefined) out.push(`${indent}${stateVar} = ${depsVar}.state();`);
          vars.set(stmt.bind, declIdent);
          varTypes.set(stmt.bind, stmt.resultType);
          borrowedParams.delete(declIdent);
        } else if (uRet.kind === 'result') {
          const resVar = pickLocalName('act_res', new Set([...vars.values(), depsVar]));
          out.push(`${indent}let ${resVar} = ${depsVar}.${mName}(${args});`);
          out.push(`${indent}match ${resVar} {`);
          out.push(`${indent}    Ok(_) => { ${depsVar}.commit_tx();${stateVar !== undefined ? ` ${stateVar} = ${depsVar}.state();` : ''} }`);
          out.push(`${indent}    Err(err) => { ${depsVar}.rollback_tx(); return WorkflowOutcome::Refused(${formatRefuseErr('err', uRet.err)}); }`);
          out.push(`${indent}}`);
        } else {
          out.push(`${indent}${depsVar}.${mName}(${args});`);
          out.push(`${indent}${depsVar}.commit_tx();`);
          if (stateVar !== undefined) out.push(`${indent}${stateVar} = ${depsVar}.state();`);
        }
        break;
      }
      case 'wf_step_query': {
        const mName = escapeRustIdent(`query_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.query)}`);
        const args = stmt.args.map(a => stripOuterParens(emitRsWfExpr(a, curCtx, true))).join(', ');
        const rawIdent = escapeRustIdent(rsSnakeName(stmt.bind));
        const used = isUsedAfter(i, stmt.bind);
        const declIdent = used ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
        out.push(`${indent}let ${declIdent}: ${rsWfType(stmt.resultType, curCtx)} = ${depsVar}.${mName}(${args});`);
        vars.set(stmt.bind, declIdent);
        varTypes.set(stmt.bind, stmt.resultType);
        borrowedParams.delete(declIdent);
        break;
      }
      case 'wf_step_port': {
        const mName = escapeRustIdent(`port_${rsSnakeName(stmt.area)}_${rsSnakeName(stmt.port)}_${rsSnakeName(stmt.op)}`);
        const args = stmt.args.map(a => stripOuterParens(emitRsWfExpr(a, curCtx, true))).join(', ');
        const rawIdent = escapeRustIdent(rsSnakeName(stmt.bind));
        const used = isUsedAfter(i, stmt.bind);
        const declIdent = used ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
        out.push(`${indent}let ${declIdent}: ${rsWfType(stmt.resultType, curCtx)} = ${depsVar}.${mName}(${args});`);
        vars.set(stmt.bind, declIdent);
        varTypes.set(stmt.bind, stmt.resultType);
        borrowedParams.delete(declIdent);
        break;
      }
      case 'wf_if': {
        out.push(`${indent}if ${stripOuterParens(emitRsWfExpr(stmt.cond, curCtx, false))} {`);
        const nextInd = `${indent}    `;
        const thenRet = emitRsStmts(stmt.thenStmts, curCtx, nextInd, depsVar, stateVar, ensuresPreds, formatRefuseErr, emitReturn, out, subLookup);
        const hasElse = stmt.elseStmts.length > 0;
        if (hasElse) out.push(`${indent}} else {`);
        const elseRet = hasElse && emitRsStmts(stmt.elseStmts, curCtx, nextInd, depsVar, stateVar, ensuresPreds, formatRefuseErr, emitReturn, out, subLookup);
        out.push(`${indent}}`);
        if (thenRet && elseRet) return true;
        break;
      }
      case 'wf_for': {
        const used = stmtsMentionLocal(stmt.body, stmt.binder) || ensuresPreds.some(en => irExprMentionsLocal(en.pred, stmt.binder));
        emitRsWfForStmt(stmt, curCtx, indent, used, subLookup?.tmpCounter ?? { value: 0 }, (bCtx, bInd) => {
          emitRsStmts(stmt.body, bCtx, bInd, depsVar, stateVar, ensuresPreds, formatRefuseErr, emitReturn, out, subLookup);
        }, out);
        break;
      }
      case 'wf_step_workflow': {
        const used = stmt.bind !== undefined && isUsedAfter(i, stmt.bind);
        const bound = emitRsWfSubWorkflowStmt(stmt, curCtx, indent, depsVar, stateVar, used, subLookup!, out);
        if (bound !== null) {
          vars.set(bound.bindRaw, bound.bindIdent);
          varTypes.set(bound.bindRaw, bound.bindType);
          borrowedParams.delete(bound.bindIdent);
        }
        break;
      }
      case 'wf_step_sleep': {
        const durExpr = stripOuterParens(emitRsWfExpr(stmt.duration, curCtx, true));
        const msExpr = stmt.durationKind === 'duration' ? `${durExpr}.total_millis as i64` : durExpr;
        out.push(`${indent}${depsVar}.sleep(${msExpr});`);
        break;
      }
      case 'wf_match': {
        out.push(`${indent}match ${stripOuterParens(emitRsWfExpr(stmt.scrutinee, curCtx, true))} {`);
        const armInd = `${indent}    `;
        const bodyInd = `${armInd}    `;
        let allArmsRet = stmt.arms.length > 0;
        let hasCatchall = false;
        let needsFallback = false;
        for (const arm of stmt.arms) {
          if (arm.pattern.kind === 'set' || (arm.pattern.kind === 'binder' && arm.pattern.subset !== undefined)) needsFallback = true;
          const isUsed = (b: string) => stmtsMentionLocal(arm.stmts, b) || ensuresPreds.some(en => irExprMentionsLocal(en.pred, b));
          for (const alt of compileRsWfMatchArmAlts(arm.pattern, curCtx, isUsed)) {
            if (alt.guard !== undefined) needsFallback = true;
            if (alt.guard === undefined && alt.irrefutable) hasCatchall = true;
            const armVars = new Map(vars);
            const armTypes = new Map(varTypes);
            const armBorrowed = new Map(borrowedParams);
            for (const ub of alt.usedBindings) {
              armVars.set(ub.raw, ub.rust);
              armBorrowed.delete(ub.rust);
              if (ub.type !== undefined) armTypes.set(ub.raw, ub.type);
            }
            out.push(`${armInd}${alt.patternText}${alt.guard ? ` if ${alt.guard}` : ''} => {`);
            for (const uStmt of alt.unboxStmts) out.push(`${bodyInd}${uStmt}`);
            const armCtx: RustWfCtx = { ...curCtx, vars: armVars, varTypes: armTypes, rsCtx: { ...curCtx.rsCtx, borrowedParams: armBorrowed } };
            if (!emitRsStmts(arm.stmts, armCtx, bodyInd, depsVar, stateVar, ensuresPreds, formatRefuseErr, emitReturn, out, subLookup)) allArmsRet = false;
            out.push(`${armInd}}`);
          }
        }
        if (needsFallback && !hasCatchall) out.push(`${armInd}_ => unreachable!("exhaustive workflow match"),`);
        out.push(`${indent}}`);
        if (allArmsRet) return true;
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

function emitSingleRustWorkflow(
  wf: IrWorkflow,
  deps: WorkflowDepsPlan,
  ctx: RustWfCtx,
  program: ProgramEnv | undefined,
  areaStateStructOverride?: ReadonlyMap<string, string>,
  resolveCrossAreaWorkflowsFrom?: (ownerArea: string) => string | undefined,
): string {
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

  const paramInfo = wf.params.map(p => {
    const rawIdent = escapeRustIdent(rsSnakeName(p.name));
    const used = wfMentionsParam(wf, p.name);
    const sigIdent = used ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
    const ownedTy = rsWfType(p.type, ctx);
    const mode = classifyRsParamMode(p.type, ctx.rsCtx);
    const rsParam = mode === 'val' ? ownedTy : mode === 'str' ? '&str' : mode === 'bytes_slice' ? '&[u8]' : mode === 'slice' && unwrapType(p.type).kind === 'list' ? `&[${rsWfType((unwrapType(p.type) as Extract<SemType, { kind: 'list' }>).elem, ctx)}]` : `&${ownedTy}`;
    return { rawName: p.name, ident: rawIdent, sigIdent, type: p.type, mode, rsParam };
  });
  const paramNames = new Set(paramInfo.map(p => p.ident));
  const usesDeps =
    deps.actions.size > 0 ||
    deps.queries.size > 0 ||
    deps.ports.size > 0 ||
    deps.stateFields.size > 0 ||
    (deps.workflows?.size ?? 0) > 0 ||
    deps.usesSleep === true;
  const rawDepsVar = pickLocalName('deps', paramNames);
  const depsVar = usesDeps ? rawDepsVar : `_${rawDepsVar.startsWith('r#') ? rawDepsVar.slice(2) : rawDepsVar}`;
  const hasStateSnapshot = deps.stateFields.size > 0;
  const stateVar = hasStateSnapshot ? pickLocalName('state', new Set([...paramNames, depsVar])) : undefined;

  const stateSnapOut: string[] = [];
  let stateSnapName: string | undefined;
  const areaStateExprs = new Map<string, string>();
  if (hasStateSnapshot && stateVar !== undefined) {
    const snap = emitRsStateSnapshotStructs(wfPascal, deps.stateFields, t => rsWfType(t, ctx), areaStateStructOverride);
    stateSnapName = snap.structName;
    stateSnapOut.push(...snap.lines);
    for (const area of snap.areaStructs.keys()) {
      areaStateExprs.set(area, `${stateVar}.${escapeRustIdent(rsSnakeName(area))}`);
    }
  }

  const traitLines: string[] = [`pub trait ${wfPascal}Deps {`];
  for (const m of collectRsDepsMethodSpecs(deps, program, ctx, lookupStepParamNames)) {
    traitLines.push(`    fn ${m.methodName}(${m.sigArgs}) -> ${m.retType};`);
  }
  if (stateSnapName !== undefined) traitLines.push(`    fn state(&self) -> ${stateSnapName};`);
  if (deps.usesSleep === true) traitLines.push('    fn sleep(&mut self, ms: i64);');
  traitLines.push('    fn begin_tx(&mut self) {}', '    fn commit_tx(&mut self) {}', '    fn rollback_tx(&mut self) {}', '}');

  const bodyLines: string[] = [];
  const stateInitIdx = bodyLines.length;
  const fnVars = new Map<string, string>();
  const fnVarTypes = new Map<string, SemType>();
  const borrowedParams = new Map<string, 'str' | 'slice' | 'bytes_slice' | 'ref'>();
  for (const p of paramInfo) {
    fnVars.set(p.rawName, p.ident);
    fnVarTypes.set(p.rawName, p.type);
    if (p.mode !== 'val') borrowedParams.set(p.ident, p.mode);
  }
  const fnCtx: RustWfCtx = {
    ...ctx,
    vars: fnVars,
    varTypes: fnVarTypes,
    rsCtx: { ...ctx.rsCtx, borrowedParams },
    stateFields: stateVar !== undefined ? buildRsStateFieldExprMap(deps.stateFields, stateVar) : new Map(),
    ...(stateVar !== undefined ? { stateVarRoot: stateVar } : {}),
    areaStateExprs,
  };

  for (const req of wf.requires) {
    bodyLines.push(`    if !(${stripOuterParens(emitRsWfExpr(req, fnCtx, false))}) {`, '        return WorkflowOutcome::Disabled;', '    }');
  }
  for (const ref of wf.refuses) {
    const rawErrExpr = stripOuterParens(emitRsWfExpr(ref.error, fnCtx, true));
    bodyLines.push(`    if ${stripOuterParens(emitRsWfExpr(ref.cond, fnCtx, false))} {`, `        return WorkflowOutcome::Refused(${formatRefuseErr(rawErrExpr, ref.error.type)});`, '    }');
  }

  const emitReturn = (exprCode: string, curCtx: RustWfCtx, ind: string, out: string[]): void => {
    if (wf.ensures.length === 0) { out.push(`${ind}return WorkflowOutcome::Ok(${exprCode});`); return; }
    const resName = pickLocalName('result', new Set([...curCtx.vars.values(), depsVar, ...(stateVar ? [stateVar] : [])]));
    out.push(`${ind}let ${resName}: ${okType} = ${exprCode};`);
    for (let i = 0; i < wf.ensures.length; i++) {
      const ens = wf.ensures[i]!;
      const ensVars = new Map(curCtx.vars);
      const ensTypes = new Map(curCtx.varTypes);
      const ensBorrowed = new Map(curCtx.rsCtx.borrowedParams ?? []);
      ensVars.set(ens.binder ?? 'result', resName);
      ensTypes.set(ens.binder ?? 'result', wf.returnType);
      ensBorrowed.delete(resName);
      const predCode = stripOuterParens(
        emitRsWfExpr(ens.pred, { ...curCtx, vars: ensVars, varTypes: ensTypes, rsCtx: { ...curCtx.rsCtx, borrowedParams: ensBorrowed } }, false),
      );
      const msg = `Workflow "${wf.name}" ensures clause #${i + 1} failed.`;
      out.push(`${ind}if !(${predCode}) {`, `${ind}    return WorkflowOutcome::EnsuresViolation(${JSON.stringify(msg)}.to_string());`, `${ind}}`);
    }
    out.push(`${ind}return WorkflowOutcome::Ok(${resName});`);
  };

  const subLookup: RsSubWorkflowLookup = {
    callerTraitName: `${wfPascal}Deps`,
    currentArea: ctx.defaultArea ?? ctx.rsCtx.areaName,
    ...(program !== undefined ? { program } : {}),
    ...(areaStateStructOverride !== undefined ? { areaStateStructOverride } : {}),
    ...(resolveCrossAreaWorkflowsFrom !== undefined ? { resolveCrossAreaWorkflowsFrom } : {}),
    lookupStepParamNames,
    tmpCounter: { value: 0 },
  };
  const alwaysRet = emitRsStmts(wf.body, fnCtx, '    ', depsVar, stateVar, wf.ensures, formatRefuseErr, emitReturn, bodyLines, subLookup);
  if (!alwaysRet) {
    if (unwrapType(wf.returnType).kind === 'unit') emitReturn('()', fnCtx, '    ', bodyLines);
    else bodyLines.push(`    WorkflowOutcome::EnsuresViolation(${JSON.stringify(`Workflow "${wf.name}" completed without returning a value.`)}.to_string())`);
  }
  if (stateVar !== undefined) {
    const refreshRe = new RegExp(`^(\\s*)${stateVar}\\s*=\\s*${depsVar}\\.state\\(\\);$`);
    const svRe = new RegExp(`(?<!\\.)\\b${stateVar}\\b(?!\\s*\\()`);
    const stripS = (s: string) => s.replace(/"(?:\\.|[^"\\])*"/g, '""');
    const firstUse = bodyLines.findIndex(l => !refreshRe.test(l) && svRe.test(stripS(l)));
    if (firstUse >= 0) {
      const anyUse = bodyLines.findIndex(l => svRe.test(stripS(l)));
      const firstRef = anyUse >= 0 ? bodyLines[anyUse]!.match(refreshRe) : null;
      if (firstRef && firstRef[1] === '    ') {
        bodyLines[anyUse] = `    let ${bodyLines.slice(anyUse + 1).some(l => refreshRe.test(l)) ? 'mut ' : ''}${stateVar} = ${depsVar}.state();`;
      } else {
        bodyLines.splice(stateInitIdx, 0, `    let ${bodyLines.some(l => refreshRe.test(l)) ? 'mut ' : ''}${stateVar} = ${depsVar}.state();`);
      }
    } else {
      for (let i = bodyLines.length - 1; i >= 0; i--) if (refreshRe.test(bodyLines[i]!)) bodyLines.splice(i, 1);
    }
  }

  const sigParams = [`${depsVar}: &mut D`, ...paramInfo.map(p => `${p.sigIdent}: ${p.rsParam}`)].join(', ');
  const out: string[] = [...stateSnapOut, ...traitLines, ''];
  out.push(`pub fn run_${escapeRustIdent(rsSnakeName(wf.name))}<D: ${wfPascal}Deps>(${sigParams}) -> WorkflowOutcome<${okType}, ${errType}> {`);
  out.push(...bodyLines, '}');
  return out.join('\n');
}

function makeSharedCtx(areaName: string, options: RustWorkflowEmitOptions | undefined, ruleCalls: RustWfCtx['ruleCalls']): RustWfCtx {
  const rsCtx = makeWorkflowRsContext({
    areaName,
    ...(options?.area !== undefined ? { area: options.area } : {}),
    ...(options?.program !== undefined ? { program: options.program } : {}),
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
  });
  return {
    wfPascal: rsPascalName(areaName),
    vars: new Map(),
    varTypes: new Map(),
    rsCtx,
    ...(options?.importTypesFrom !== undefined ? { importTypesFrom: options.importTypesFrom } : {}),
    ...(options?.resolveCrossAreaModPath !== undefined ? { resolveCrossAreaModPath: options.resolveCrossAreaModPath } : {}),
    defaultArea: areaName,
    ...(ruleCalls !== undefined ? { ruleCalls } : {}),
    recordByKey: new Map(), records: [], enumByKey: new Map(), enums: [], unionByKey: new Map(), unions: [],
    usesDecimal: false, usesRoundingMode: false, usesTimestamp: false, usesDuration: false, usesInterval: false, usesWireValue: false, nextRecId: 0,
  };
}

function syncFlags(target: RustWfCtx, src: RustWfCtx): void {
  target.usesDecimal = target.usesDecimal || src.usesDecimal;
  target.usesRoundingMode = target.usesRoundingMode || src.usesRoundingMode;
  target.usesTimestamp = target.usesTimestamp || src.usesTimestamp;
  target.usesDuration = target.usesDuration || src.usesDuration;
  target.usesInterval = target.usesInterval || src.usesInterval;
  target.usesWireValue = target.usesWireValue || src.usesWireValue;
}

function emitSharedAreaStateStructs(
  areaRuleStateFields: ReadonlyMap<string, ReadonlyMap<string, WorkflowStateFieldRef>>,
  depsList: readonly WorkflowDepsPlan[],
  ctx: RustWfCtx,
): { readonly lines: string[]; readonly structByArea: Map<string, string> } {
  const lines: string[] = [];
  const structByArea = new Map<string, string>();
  for (const [area, fields] of areaRuleStateFields) {
    const merged = new Map(fields);
    for (const d of depsList) {
      for (const [k, sf] of d.stateFields) {
        if (sf.area === area) merged.set(k, sf);
      }
    }
    const name = `${rsPascalName(area)}State`;
    structByArea.set(area, name);
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${name} {`);
    for (const f of merged.values()) {
      lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.field))}: ${rsWfType(f.type, ctx)},`);
    }
    lines.push('}', '');
  }
  return { lines, structByArea };
}

/** Emits Rust Edition 2024 code for a single `IrWorkflow` (without shared `WorkflowOutcome`). */
export function emitRustWorkflow(wf: IrWorkflow, options?: RustWorkflowEmitOptions): string {
  const areaName = options?.area?.areaName ?? '';
  const deps = collectWorkflowDeps(wf, areaName, options?.program);
  const rules = resolveRustWorkflowRules(areaName, [deps], options ?? {});
  const sharedCtx = makeSharedCtx(areaName, options, rules.ruleCalls);
  const sharedState = emitSharedAreaStateStructs(rules.areaRuleStateFields, [deps], sharedCtx);
  const ruleBlocks = rules.inlineRules.map(ir =>
    emitInlinedRsRule(ir.irRule, ir.ident, ir.needsState, sharedState.structByArea.get(ir.irRule.area), sharedCtx, t => rsWfType(t, sharedCtx)),
  );
  const body = emitSingleRustWorkflow(wf, deps, sharedCtx, options?.program, sharedState.structByArea, options?.resolveCrossAreaWorkflowsFrom);
  const out: string[] = [];
  emitRsWfCollectedDefs(sharedCtx, out);
  out.push(...sharedState.lines);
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
  const rootSelected = options?.includePrivate ? workflows : workflows.filter(w => w.isPub);
  const selected = collectReachableLocalWorkflows(rootSelected, workflows, areaName);
  const depsList = selected.map(wf => collectWorkflowDeps(wf, areaName, options?.program));
  const rules = resolveRustWorkflowRules(areaName, depsList, options ?? {});
  const sharedCtx = makeSharedCtx(areaName, options, rules.ruleCalls);
  const sharedState = emitSharedAreaStateStructs(rules.areaRuleStateFields, depsList, sharedCtx);
  const ruleBlocks = rules.inlineRules.map(ir =>
    emitInlinedRsRule(ir.irRule, ir.ident, ir.needsState, sharedState.structByArea.get(ir.irRule.area), sharedCtx, t => rsWfType(t, sharedCtx)),
  );
  const bodyBlocks = selected.map((wf, idx) => {
    sharedCtx.nextRecId = 0;
    const wfCtx: RustWfCtx = { ...sharedCtx, wfPascal: rsPascalName(wf.name), vars: new Map(), varTypes: new Map() };
    const blk = emitSingleRustWorkflow(wf, depsList[idx]!, wfCtx, options?.program, sharedState.structByArea, options?.resolveCrossAreaWorkflowsFrom);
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
  if (sharedCtx.rsCtx.usedRuntimeHelpers.has('canon_slice_str')) usedRuntimeHelpers.push('canon_slice_str');
  if (sharedCtx.rsCtx.usedRuntimeHelpers.has('canon_index_of_str')) usedRuntimeHelpers.push('canon_index_of_str');

  const bodyLines: string[] = [
    '#[derive(Debug, Clone, PartialEq, Eq)]',
    'pub enum WorkflowOutcome<Ok, Err> {',
    '    Ok(Ok),',
    '    Disabled,',
    '    Refused(Err),',
    '    EnsuresViolation(String),',
    '}',
    '',
    'impl<Ok: fmt::Debug, Err: fmt::Debug> fmt::Display for WorkflowOutcome<Ok, Err> {',
    '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result {',
    '        match self {',
    '            Self::Ok(v) => write!(f, "ok({v:?})"),',
    '            Self::Disabled => f.write_str("disabled"),',
    '            Self::Refused(e) => write!(f, "refused: {e:?}"),',
    '            Self::EnsuresViolation(m) => write!(f, "ensures violation: {m}"),',
    '        }',
    '    }',
    '}',
    '',
    'impl<Ok: fmt::Debug, Err: fmt::Debug> std::error::Error for WorkflowOutcome<Ok, Err> {}',
    '',
  ];
  emitRsWfCollectedDefs(sharedCtx, bodyLines);
  bodyLines.push(...sharedState.lines);
  for (const rb of ruleBlocks) bodyLines.push(rb, '');
  for (const blk of bodyBlocks) bodyLines.push(blk, '');

  const bodyText = bodyLines.join('\n');
  const extraUses: string[] = [];
  if (options?.importTypesFrom !== undefined) {
    const modPrefix = options.importTypesFrom;
    const genTypeNames =
      options.area !== undefined && options.program !== undefined
        ? (getOrLowerArea(options.area, options.program).generatedTypes ?? []).map(g => (g.name.includes('__') ? g.name : rsPascalName(g.name)))
        : [];
    const areaTypeNames = options.area
      ? [...[...options.area.types.keys(), ...options.area.importedTypes.keys()].map(n => rsPascalName(n)), ...genTypeNames]
      : [];
    const codeOnly = bodyText.replace(/\/\/[^\n]*/g, '').replace(/"(?:\\.|[^"\\])*"/g, '""');
    const usesModType =
      options.area === undefined || areaTypeNames.some(tn => new RegExp(`(?<!::)\\b${tn}\\b`).test(codeOnly));
    if (usesModType) extraUses.push(`${modPrefix}::*`);
    if (modPrefix.startsWith('super::')) {
      const neededRt = usedRuntimeHelpers.filter(h => new RegExp(`\\b${h}\\b`).test(bodyText));
      if (neededRt.length === 1) extraUses.push(`super::_runtime::${neededRt[0]}`);
      else if (neededRt.length > 1) extraUses.push(`super::_runtime::{${neededRt.join(', ')}}`);
    }
  }
  const lines: string[] = [];
  emitRustPreamble(lines, { title: `${areaName} workflows`, bodyText, ...(extraUses.length > 0 ? { extraUses } : {}) });
  lines.push(...bodyLines);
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
