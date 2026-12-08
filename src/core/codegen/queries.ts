import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrExpr, IrQuery } from '../ir/types.ts';
import { getAreaAssumes } from '../runtime/assumes.ts';
import type { SemType } from '../types.ts';
import { emitCallableParamChecks } from './actions.ts';
import { emitCallArbitrary } from './arbitraries.ts';
import { cloneCompileCtx, formatAreaReaderCtxParam, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compilePreEffectsSequential, suppressUnusedBindings } from './pre-effects.ts';
import { compileParamLivenessCheckForType, compileRuntimeRefinementCheck } from './refinements.ts';

export interface QueryToEmit {
  readonly irQuery: IrQuery;
  readonly fnName: string;
  readonly exportedName: string | null;
}

/** Emits `QueryCall`, `QueryOutcome`, `canRunQuery`, `runQuery`, and `arbQueryCall` for queries in `area`. */
export function emitQueryTypesAndRunner(
  lines: string[],
  queries: readonly IrQuery[],
  baseCtx: CompileContext,
): void {
  if (queries.length === 0) {
    lines.push('export type QueryCall = never;');
    lines.push('export type QueryOutcome = never;');
    lines.push('export function canRunQuery(state: AreaOracleState, call: QueryCall): boolean {');
    lines.push('  void state; void call;');
    lines.push('  return false;');
    lines.push('}');
    lines.push('export function runQuery(state: AreaOracleState, call: QueryCall): QueryOutcome {');
    lines.push('  void state; void call;');
    lines.push("  throw new Error('Area declares no queries');");
    lines.push('}');
    lines.push('');
    emitCallArbitrary(lines, 'arbQueryCall', 'QueryCall', 'query', 'No queries declared in area', [], baseCtx);
    lines.push('');
    return;
  }

  lines.push('export type QueryCall =');
  for (const q of queries) {
    const argFields = q.params.map((p) => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ');
    lines.push(`  | { readonly query: ${JSON.stringify(q.name)}; readonly args: { ${argFields} } }`);
  }
  lines[lines.length - 1] += ';';
  lines.push('');
  lines.push('export type QueryOutcome =');
  for (const q of queries) {
    const retTs = resolveTypeNameTS(q.returnType, baseCtx);
    const resTs = q.errorType.kind !== 'never'
      ? `CanonResult<${retTs}, ${resolveTypeNameTS(q.errorType, baseCtx)}>`
      : retTs;
    lines.push(`  | { readonly query: ${JSON.stringify(q.name)}; readonly result: ${resTs} }`);
  }
  lines[lines.length - 1] += ';';
  lines.push('');

  for (const q of queries) {
    const argsType = `Extract<QueryCall, { query: ${JSON.stringify(q.name)} }>['args']`;
    lines.push(`function $canRunQuery_${sanitizeIdent(q.name)}(state: AreaOracleState, args: ${argsType}): boolean {`);
    const qVars = new Map<string, string>();
    const qTypes = new Map<string, SemType>();
    for (const p of q.params) {
      qVars.set(p.name, vName(p.name));
      qTypes.set(p.name, p.type);
    }
    const qCtx = cloneCompileCtx(baseCtx, { ctxVar: 'qCtx', vars: qVars, varTypes: qTypes });
    const reqLines = q.requires.map((req) => `  if (!(${compileIrExpr(req, qCtx)})) return false;`);
    const reqText = reqLines.join('\n');
    const paramLines: string[] = [];
    const usedAny = emitCallableParamChecks(paramLines, q.params, reqText, baseCtx, 'args', 'return false;');
    const bodyText = `${paramLines.join('\n')}\n${reqText}`;
    if (!usedAny) lines.push('  void args;');
    if (hasIdentUsage(reqText, 'qCtx')) lines.push('  const qCtx: EvalCtx = { state };');
    else if (!hasIdentUsage(bodyText, 'state')) lines.push('  void state;');
    lines.push(...paramLines, ...reqLines);
    lines.push('  return true;');
    lines.push('}');
    lines.push('');
  }

  lines.push('export function canRunQuery(state: AreaOracleState, call: QueryCall): boolean {');
  lines.push('  switch (call.query) {');
  for (const q of queries) {
    lines.push(`    case ${JSON.stringify(q.name)}: return $canRunQuery_${sanitizeIdent(q.name)}(state, call.args);`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');

  lines.push('export function runQuery(state: AreaOracleState, call: QueryCall): QueryOutcome {');
  lines.push('  if (!canRunQuery(state, call)) throw new SpecExecutionAbortError(`Query "${call.query}" preconditions failed`);');
  lines.push('  switch (call.query) {');
  for (const q of queries) {
    const fnKey = `${q.area}::${q.name}`;
    const fnName = baseCtx.ruleFnByKey.get(fnKey) ?? `fn_query_${sanitizeIdent(q.name)}`;
    const argsList = ['{ state }', ...q.params.map((p) => `call.args.${p.name}`)].join(', ');
    lines.push(`    case ${JSON.stringify(q.name)}: return { query: ${JSON.stringify(q.name)}, result: ${fnName}(${argsList}) };`);
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');

  emitCallArbitrary(lines, 'arbQueryCall', 'QueryCall', 'query', 'No queries declared in area', queries, baseCtx);
  lines.push('');
}

/** Compiles a single lowered `IrQuery` into internal `fn_*` and optional exported `query_*` TS functions. */
export function compileQueryLines(q: QueryToEmit, baseCtx: CompileContext): string[] {
  const lines: string[] = [];
  const ir = q.irQuery;
  const qVars = new Map<string, string>();
  const qTypes = new Map<string, SemType>();
  const paramDecls: string[] = [formatAreaReaderCtxParam(ir.area, baseCtx)];
  for (const p of ir.params) {
    const pn = vName(p.name);
    qVars.set(p.name, pn);
    qTypes.set(p.name, p.type);
    paramDecls.push(`${pn}: ${resolveTypeNameTS(p.type, baseCtx)}`);
  }
  const retBaseTs = resolveTypeNameTS(ir.returnType, baseCtx);
  const fullRetTs = ir.errorType.kind !== 'never'
    ? `CanonResult<${retBaseTs}, ${resolveTypeNameTS(ir.errorType, baseCtx)}>`
    : retBaseTs;
  lines.push(`function ${q.fnName}(${paramDecls.join(', ')}): ${fullRetTs} {`);

  const qCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', vars: qVars, varTypes: qTypes });
  const bodyLines: string[] = [];
  for (const p of ir.params) {
    const live = compileParamLivenessCheckForType(
      vName(p.name),
      p.type,
      'ctx.state',
      `throw new SpecExecutionAbortError(${JSON.stringify(`Query parameter "${p.name}" is not live`)});`,
      baseCtx,
    );
    if (live !== null) bodyLines.push(`  ${live}`);
  }
  for (const req of ir.requires) {
    bodyLines.push(`  if (!(${compileIrExpr(req, qCtx)})) throw new SpecExecutionAbortError(${JSON.stringify(`Precondition failed in query "${ir.name}"`)});`);
  }
  const stepCtx = cloneCompileCtx(qCtx, { vars: new Map(qVars), varTypes: new Map(qTypes) });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    bodyLines, ir.preEffects, stepCtx, baseCtx, [], ir.name, ir.errorType, true,
  );
  const rawRet = ir.returnExpr !== undefined ? compileIrExpr(ir.returnExpr, finalCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', ir.returnType, `return of ${ir.name}`, baseCtx);
  suppressUnusedBindings(bodyLines, declaredBindings, `${rawRet}\n${retRf ?? ''}`);
  if (retRf !== null) {
    bodyLines.push(`  const _retVal = ${rawRet};`);
    bodyLines.push(`  ${retRf}`);
    bodyLines.push(`  return ${ir.errorType.kind !== 'never' ? 'ok(_retVal)' : '_retVal'};`);
  } else {
    bodyLines.push(`  return ${ir.errorType.kind !== 'never' ? `ok(${rawRet})` : rawRet};`);
  }

  const bodyText = bodyLines.join('\n');
  if (!hasIdentUsage(bodyText, 'ctx')) lines.push('  void ctx;');
  for (const p of ir.params) {
    const pn = vName(p.name);
    if (!hasIdentUsage(bodyText, pn)) lines.push(`  void ${pn};`);
  }
  lines.push(...bodyLines);
  lines.push('}');

  if (q.exportedName !== null) {
    const ep = ['state: AreaOracleState', ...ir.params.map((p) => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`)];
    const callArgs = ['{ state }', ...ir.params.map((p) => vName(p.name))];
    lines.push(`export function ${q.exportedName}(${ep.join(', ')}): ${fullRetTs} { return ${q.fnName}(${callArgs.join(', ')}); }`);
  }
  lines.push('');
  return lines;
}

/** Walks `IrQuery`, `IrEffect` (`block`), and transitive `reads` dependencies to register types and callables. */
export function walkQueriesEffectsAndReads(
  area: AreaEnv,
  program: ProgramEnv,
  ensureType: (t: SemType) => void,
  walkExpr: (e: IrExpr, defaultArea: string) => void,
  walkEffect: (eff: IrEffect, defaultArea: string) => void,
  enqueueQuery: (areaName: string, qName: string) => void,
  enqueueRule: (areaName: string, fnName: string) => void,
): void {
  const irArea = getOrLowerArea(area, program);
  for (const asEntry of getAreaAssumes(irArea, area, program)) walkExpr(asEntry.expr, area.areaName);
  for (const q of irArea.queries) {
    enqueueQuery(q.area, q.name);
    for (const p of q.params) ensureType(p.type);
    ensureType(q.returnType);
    ensureType(q.errorType);
    for (const req of q.requires) walkExpr(req, q.area);
    for (const pe of q.preEffects) {
      if (pe.kind === 'let_expr') { ensureType(pe.type); walkExpr(pe.value, q.area); }
      else if (pe.kind === 'choose') {
        ensureType(pe.itemType);
        if (pe.domain.kind === 'type') ensureType(pe.domain.domainType); else walkExpr(pe.domain.iter, q.area);
        if (pe.where !== undefined) walkExpr(pe.where, q.area);
      } else if (pe.kind === 'refuse') {
        walkExpr(pe.condition, q.area); walkExpr(pe.errorExpr, q.area);
      }
    }
    if (q.returnExpr !== undefined) walkExpr(q.returnExpr, q.area);
  }

  for (const depArea of program.areaOrder) {
    if (!area.transitiveReadsAreas.has(depArea.areaName)) continue;
    const depIr = getOrLowerArea(depArea, program);
    for (const te of depArea.types.values()) {
      if (te.typeParams === undefined || te.typeParams.length === 0) ensureType(te.semType);
    }
    for (const sf of depIr.stateFields) { ensureType(sf.type); walkExpr(sf.init, depArea.areaName); }
    for (const inv of depIr.invariants) walkExpr(inv.expr, depArea.areaName);
    for (const asEntry of getAreaAssumes(depIr, depArea, program)) walkExpr(asEntry.expr, depArea.areaName);
    for (const act of depIr.actions) {
      for (const p of act.params) ensureType(p.type);
      ensureType(act.returnType); ensureType(act.errorType);
      for (const req of act.requires) walkExpr(req, depArea.areaName);
      for (const pe of act.preEffects) {
        if (pe.kind === 'create' || pe.kind === 'create_each') {
          ensureType(pe.entityType);
          if (pe.kind === 'create_each') { ensureType(pe.itemType); walkExpr(pe.iter, depArea.areaName); }
          else if (pe.when !== undefined) walkExpr(pe.when, depArea.areaName);
          for (const f of pe.fields) { ensureType(f.fieldType); walkExpr(f.value, depArea.areaName); }
        } else if (pe.kind === 'let_expr') { ensureType(pe.type); walkExpr(pe.value, depArea.areaName); }
        else if (pe.kind === 'choose') {
          ensureType(pe.itemType);
          if (pe.domain.kind === 'type') ensureType(pe.domain.domainType); else walkExpr(pe.domain.iter, depArea.areaName);
          if (pe.where !== undefined) walkExpr(pe.where, depArea.areaName);
        } else { walkExpr(pe.condition, depArea.areaName); walkExpr(pe.errorExpr, depArea.areaName); }
      }
      for (const eff of act.effects) walkEffect(eff, depArea.areaName);
      if (act.returnExpr !== undefined) walkExpr(act.returnExpr, depArea.areaName);
    }
    for (const q of depIr.queries) {
      for (const p of q.params) ensureType(p.type);
      ensureType(q.returnType); ensureType(q.errorType);
    }
    for (const r of depIr.rules) {
      if (depArea.areaName === area.areaName) enqueueRule(r.area, r.name);
    }
  }
}
