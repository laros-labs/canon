/**
 * Rust Edition 2024 workflow helpers for bounded `for` loops (`wf_for`) and
 * acyclic local/cross-area sub-workflow calls (`wf_step_workflow`).
 */

import {
  collectWorkflowDeps,
  getOrLowerArea,
  resolveWorkflowRulePlan,
  unwrapType,
  type IrWorkflowStmt,
  type ProgramEnv,
  type SemType,
  type WorkflowDepsPlan,
  type WorkflowStateFieldRef,
} from '../../../core/emitter-sdk.ts';
import { escapeRustIdent, rsPascalName, rsSnakeName } from './context.ts';
import { stripOuterParens } from './expr-ownership.ts';
import { emitRustRuntimeBlocks } from './runtime-v09.ts';
import { needsBoxForEdge } from './types-scc.ts';
import { classifyRsParamMode } from './types-traits.ts';
import { emitRsWfExpr, rsWfType, type RustWfCtx } from './workflow-expr.ts';
import { emitStandaloneDecimalRuntime } from './workflow-rules.ts';

export interface RsSubWorkflowLookup {
  readonly callerTraitName: string;
  readonly currentArea: string;
  readonly program?: ProgramEnv;
  readonly areaStateStructOverride?: ReadonlyMap<string, string>;
  readonly resolveCrossAreaWorkflowsFrom?: (ownerArea: string) => string | undefined;
  readonly lookupStepParamNames: (
    program: ProgramEnv | undefined,
    areaName: string,
    kind: 'action' | 'query' | 'port',
    targetName: string,
    argCount: number,
    portName?: string,
  ) => string[];
  readonly tmpCounter: { value: number };
}

export interface RsDepsMethodSpec {
  readonly methodName: string;
  readonly sigArgs: string;
  readonly callArgs: string;
  readonly retType: string;
}

/** Collects trait/adapter method signatures for all action, query, and port dependencies of a Rust workflow. */
export function collectRsDepsMethodSpecs(
  deps: WorkflowDepsPlan,
  program: ProgramEnv | undefined,
  ctx: RustWfCtx,
  lookupStepParamNames: RsSubWorkflowLookup['lookupStepParamNames'],
): RsDepsMethodSpec[] {
  const out: RsDepsMethodSpec[] = [];
  for (const [kind, bucket] of [
    ['action', deps.actions],
    ['query', deps.queries],
    ['port', deps.ports],
  ] as const) {
    for (const s of bucket.values()) {
      const methodName =
        kind === 'action'
          ? escapeRustIdent(`action_${rsSnakeName(s.area)}_${rsSnakeName(s.name)}`)
          : kind === 'query'
            ? escapeRustIdent(`query_${rsSnakeName(s.area)}_${rsSnakeName(s.name)}`)
            : escapeRustIdent(`port_${rsSnakeName(s.area)}_${rsSnakeName(s.port!)}_${rsSnakeName(s.name)}`);
      const pNames = lookupStepParamNames(program, s.area, kind, s.name, s.argTypes.length, s.port);
      const sigParams = pNames.map((pn, i) => `${pn}: ${rsWfType(s.argTypes[i]!, ctx)}`).join(', ');
      out.push({
        methodName,
        sigArgs: sigParams.length > 0 ? `&mut self, ${sigParams}` : '&mut self',
        callArgs: pNames.join(', '),
        retType: rsWfType(s.resultType, ctx),
      });
    }
  }
  return out;
}

/** Emits a fail-closed bounded `for` loop (`len > limit` returns `EnsuresViolation`). */
export function emitRsWfForStmt(
  stmt: Extract<IrWorkflowStmt, { readonly kind: 'wf_for' }>,
  curCtx: RustWfCtx,
  indent: string,
  isBinderUsed: boolean,
  tmpCounter: { value: number },
  emitBody: (bodyCtx: RustWfCtx, bodyIndent: string) => void,
  out: string[],
): void {
  tmpCounter.value += 1;
  const iterVar = `_wf_iter_${tmpCounter.value}`;
  const iterCode = stripOuterParens(emitRsWfExpr(stmt.iter, curCtx, true));
  const rawIdent = escapeRustIdent(rsSnakeName(stmt.binder));
  const declIdent = isBinderUsed ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
  out.push(`${indent}let ${iterVar} = ${iterCode};`);
  out.push(`${indent}if ${iterVar}.len() > ${stmt.limit} {`);
  out.push(
    `${indent}    return WorkflowOutcome::EnsuresViolation(${JSON.stringify(`E506: Workflow for-loop exceeded limit ${stmt.limit}`)}.to_string());`,
  );
  out.push(`${indent}}`);
  out.push(`${indent}for ${declIdent} in ${iterVar} {`);
  const bodyVars = new Map(curCtx.vars);
  const bodyVarTypes = new Map(curCtx.varTypes);
  const bodyBorrowed = new Map(curCtx.rsCtx.borrowedParams ?? []);
  bodyVars.set(stmt.binder, declIdent);
  bodyVarTypes.set(stmt.binder, stmt.itemType);
  bodyBorrowed.delete(declIdent);
  emitBody(
    { ...curCtx, vars: bodyVars, varTypes: bodyVarTypes, rsCtx: { ...curCtx.rsCtx, borrowedParams: bodyBorrowed } },
    `${indent}    `,
  );
  out.push(`${indent}}`);
}

/** Emits a zero-cost `_SubDepsAdapter` delegating `<Caller>Deps` to `<Callee>Deps` and calls the sub-workflow runner. */
export function emitRsWfSubWorkflowStmt(
  stmt: Extract<IrWorkflowStmt, { readonly kind: 'wf_step_workflow' }>,
  curCtx: RustWfCtx,
  indent: string,
  depsVar: string,
  stateVar: string | undefined,
  isBindUsed: boolean,
  lookup: RsSubWorkflowLookup,
  out: string[],
): { readonly bindRaw: string; readonly bindIdent: string; readonly bindType: SemType } | null {
  lookup.tmpCounter.value += 1;
  const id = lookup.tmpCounter.value;
  const isCross = stmt.area !== lookup.currentArea;
  const modPrefix = isCross
    ? `${lookup.resolveCrossAreaWorkflowsFrom?.(stmt.area) ?? `super::${rsSnakeName(stmt.area)}_workflows`}::`
    : '';
  const calleePascal = rsPascalName(stmt.workflow);
  const calleeFn = `${modPrefix}run_${escapeRustIdent(rsSnakeName(stmt.workflow))}`;
  const calleeTrait = `${modPrefix}${calleePascal}Deps`;
  const outcomePath = `${modPrefix}WorkflowOutcome`;
  const adapterName = `_SubDeps${id}`;

  const calleeArea = lookup.program?.areas.get(stmt.area);
  const calleeWf =
    calleeArea !== undefined && lookup.program !== undefined
      ? getOrLowerArea(calleeArea, lookup.program).workflows?.find(w => w.name === stmt.workflow)
      : undefined;
  const calleeDeps =
    calleeWf !== undefined ? collectWorkflowDeps(calleeWf, stmt.area, lookup.program) : undefined;

  out.push(`${indent}struct ${adapterName}<'a, D: ${lookup.callerTraitName}>(&'a mut D);`);
  out.push(`${indent}impl<D: ${lookup.callerTraitName}> ${calleeTrait} for ${adapterName}<'_, D> {`);
  if (calleeDeps !== undefined) {
    for (const m of collectRsDepsMethodSpecs(calleeDeps, lookup.program, curCtx, lookup.lookupStepParamNames)) {
      out.push(`${indent}    fn ${m.methodName}(${m.sigArgs}) -> ${m.retType} { self.0.${m.methodName}(${m.callArgs}) }`);
    }
    if (calleeDeps.stateFields.size > 0) {
      const subSnapName = `${modPrefix}${calleePascal}StateSnapshot`;
      const byArea = new Map<string, WorkflowStateFieldRef[]>();
      for (const sf of calleeDeps.stateFields.values()) {
        const list = byArea.get(sf.area) ?? [];
        list.push(sf);
        byArea.set(sf.area, list);
      }
      const crossSharedAreas = new Set<string>();
      if (isCross && calleeArea !== undefined && lookup.program !== undefined) {
        const allCalleeWfs = getOrLowerArea(calleeArea, lookup.program).workflows ?? [];
        const pubWfs = allCalleeWfs.filter(w => w.isPub);
        const calleeDepsList = (pubWfs.length > 0 ? pubWfs : allCalleeWfs).map(w => collectWorkflowDeps(w, stmt.area, lookup.program));
        const cPlan = resolveWorkflowRulePlan(stmt.area, calleeDepsList, {
          area: calleeArea,
          program: lookup.program,
          targetLabel: 'Rust workflow codegen',
          formatAliasIdent: (a, n) => `_wf_rule_${rsSnakeName(a)}_${rsSnakeName(n)}`,
          formatExportName: name => escapeRustIdent(rsSnakeName(name).replace(/^r#/, '')),
        });
        for (const ir of cPlan.inlineRules) {
          if (ir.needsState) crossSharedAreas.add(ir.irRule.area);
        }
      }
      const fieldAssigns = [...byArea.entries()]
        .map(([a, fields]) => {
          const aField = escapeRustIdent(rsSnakeName(a));
          const calleeAreaStruct = isCross
            ? (crossSharedAreas.has(a) ? `${rsPascalName(a)}State` : `${calleePascal}${rsPascalName(a)}State`)
            : (lookup.areaStateStructOverride?.get(a) ?? `${calleePascal}${rsPascalName(a)}State`);
          const innerAssigns = fields
            .map(sf => {
              const fn = escapeRustIdent(rsSnakeName(sf.field));
              return `${fn}: _st.${aField}.${fn}`;
            })
            .join(', ');
          return `${aField}: ${modPrefix}${calleeAreaStruct} { ${innerAssigns} }`;
        })
        .join(', ');
      out.push(`${indent}    fn state(&self) -> ${subSnapName} { let _st = self.0.state(); ${subSnapName} { ${fieldAssigns} } }`);
    }
    if (calleeDeps.usesSleep === true) {
      out.push(`${indent}    fn sleep(&mut self, ms: i64) { self.0.sleep(ms); }`);
    }
  }
  out.push(`${indent}    fn begin_tx(&mut self) { self.0.begin_tx(); }`);
  out.push(`${indent}    fn commit_tx(&mut self) { self.0.commit_tx(); }`);
  out.push(`${indent}    fn rollback_tx(&mut self) { self.0.rollback_tx(); }`);
  out.push(`${indent}}`);

  const argParts: string[] = [];
  for (let i = 0; i < stmt.args.length; i++) {
    const a = stmt.args[i]!;
    const pType = calleeWf?.params[i]?.type ?? a.type;
    const mode = classifyRsParamMode(pType, curCtx.rsCtx);
    const ownedExpr = stripOuterParens(emitRsWfExpr(a, curCtx, true));
    if (mode === 'val') {
      argParts.push(ownedExpr);
    } else {
      const tmpArg = `_sub_arg_${id}_${i}`;
      out.push(`${indent}let ${tmpArg} = ${ownedExpr};`);
      argParts.push(mode === 'str' ? `AsRef::<str>::as_ref(&${tmpArg})` : `&${tmpArg}`);
    }
  }

  const callArgs = [`&mut ${adapterName}(${depsVar})`, ...argParts].join(', ');
  const matchHead = `match ${calleeFn}(${callArgs})`;
  if (stmt.bind !== undefined) {
    const rawIdent = escapeRustIdent(rsSnakeName(stmt.bind));
    const declIdent = isBindUsed ? rawIdent : `_${rawIdent.startsWith('r#') ? rawIdent.slice(2) : rawIdent}`;
    out.push(`${indent}let ${declIdent}: ${rsWfType(stmt.resultType, curCtx)} = ${matchHead} {`);
    out.push(`${indent}    ${outcomePath}::Ok(_v) => _v,`);
    out.push(`${indent}    ${outcomePath}::Disabled => return WorkflowOutcome::Disabled,`);
    out.push(`${indent}    ${outcomePath}::Refused(_) => return WorkflowOutcome::EnsuresViolation("Sub-workflow refused".to_string()),`);
    out.push(`${indent}    ${outcomePath}::EnsuresViolation(_m) => return WorkflowOutcome::EnsuresViolation(_m),`);
    out.push(`${indent}};`);
    if (calleeDeps !== undefined && calleeDeps.actions.size > 0 && stateVar !== undefined) {
      out.push(`${indent}${stateVar} = ${depsVar}.state();`);
    }
    return { bindRaw: stmt.bind, bindIdent: declIdent, bindType: stmt.resultType };
  }

  const uRet = unwrapType(stmt.resultType);
  out.push(`${indent}${matchHead} {`);
  out.push(`${indent}    ${outcomePath}::Ok(${uRet.kind === 'unit' ? '()' : '_'}) => {}`);
  out.push(`${indent}    ${outcomePath}::Disabled => return WorkflowOutcome::Disabled,`);
  out.push(`${indent}    ${outcomePath}::Refused(_) => return WorkflowOutcome::EnsuresViolation("Sub-workflow refused".to_string()),`);
  out.push(`${indent}    ${outcomePath}::EnsuresViolation(_m) => return WorkflowOutcome::EnsuresViolation(_m),`);
  out.push(`${indent}}`);
  if (calleeDeps !== undefined && calleeDeps.actions.size > 0 && stateVar !== undefined) {
    out.push(`${indent}${stateVar} = ${depsVar}.state();`);
  }
  return null;
}

/** Emits standalone runtime helpers and collected local enum/union/record definitions for a Rust workflow module. */
export function emitRsWfCollectedDefs(ctx: RustWfCtx, lines: string[]): void {
  if (ctx.importTypesFrom === undefined) {
    if (ctx.usesDecimal || ctx.usesRoundingMode) {
      emitStandaloneDecimalRuntime(lines, ctx.usesTimestamp, ctx.usesDuration, ctx.usesInterval, ctx.usesWireValue);
    } else {
      if (ctx.usesTimestamp) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonTimestamp { pub epoch_nanos: i128 }', '');
      if (ctx.usesDuration) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonDuration { pub total_millis: i128 }', '');
      if (ctx.usesInterval) lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', 'pub struct CanonInterval<T: Ord> { pub lo: T, pub hi: T }', '');
      if (ctx.usesWireValue) emitRustRuntimeBlocks(lines, new Set(['WireValue']), false);
    }
    const strHelpers = [...ctx.rsCtx.usedRuntimeHelpers].filter(h => h === 'canon_slice_str' || h === 'canon_index_of_str');
    if (strHelpers.length > 0) emitRustRuntimeBlocks(lines, new Set(strHelpers), false);
  }
  for (const en of ctx.enums) {
    lines.push('#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]', `pub enum ${en.name} {`);
    for (const m of en.members) lines.push(`    ${rsPascalName(m)},`);
    lines.push('}', '');
  }
  const fieldTy = (ownerKey: string | undefined, t: SemType): string => {
    const base = rsWfType(t, ctx);
    return needsBoxForEdge(ctx.rsCtx, ownerKey, t) ? `Box<${base}>` : base;
  };
  for (const un of ctx.unions) {
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub enum ${un.name} {`);
    for (const v of un.variants) {
      const vn = rsPascalName(v.name);
      if (v.namedFields && v.namedFields.length > 0) {
        lines.push(`    ${vn} { ${v.namedFields.map(nf => `${escapeRustIdent(rsSnakeName(nf.name))}: ${fieldTy(un.ownerKey, nf.type)}`).join(', ')} },`);
      } else if (v.args.length === 0) lines.push(`    ${vn},`);
      else lines.push(`    ${vn}(${v.args.map(a => fieldTy(un.ownerKey, a)).join(', ')}),`);
    }
    lines.push('}', '');
  }
  for (const rec of ctx.records) {
    lines.push('#[derive(Debug, Clone, PartialEq, Eq)]', `pub struct ${rec.name} {`);
    for (const f of rec.fields) lines.push(`    pub ${escapeRustIdent(rsSnakeName(f.name))}: ${fieldTy(rec.ownerKey, f.type)},`);
    lines.push('}', '');
  }
}
