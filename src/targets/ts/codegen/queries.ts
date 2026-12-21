import type { QueryToEmit } from '../../../core/ir/name-tables.ts';
import type { IrEffect, IrExpr, IrQuery } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { emitCallableParamChecks } from './actions.ts';
import { emitCallArbitrary } from './arbitraries.ts';
import { cloneCompileCtx, formatAreaReaderCtxParam, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, sanitizeIdent, vName } from './names.ts';
import { compilePreEffectsSequential, suppressUnusedBindings } from './pre-effects.ts';
import { compileParamLivenessCheckForType, compileRuntimeRefinementCheck } from './refinements.ts';

export type { QueryToEmit } from '../../../core/ir/name-tables.ts';

/** Emits `QueryCall`, `QueryOutcome`, `canRunQuery`, `runQuery`, and `arbQueryCall` for queries in `area`. */
export function emitQueryTypesAndRunner(lines: string[], queries: readonly IrQuery[], baseCtx: CompileContext): void {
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
    const argFields = q.params.map(p => `readonly ${p.name}: ${resolveTypeNameTS(p.type, baseCtx)}`).join('; ');
    lines.push(`  | { readonly query: ${JSON.stringify(q.name)}; readonly args: { ${argFields} } }`);
  }
  lines[lines.length - 1] += ';';
  lines.push('');
  lines.push('export type QueryOutcome =');
  for (const q of queries) {
    const retTs = resolveTypeNameTS(q.returnType, baseCtx);
    const resTs = q.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${resolveTypeNameTS(q.errorType, baseCtx)}>` : retTs;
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
    const reqLines = q.requires.map(req => `  if (!(${compileIrExpr(req, qCtx)})) return false;`);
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
    const argsList = ['{ state }', ...q.params.map(p => `call.args.${p.name}`)].join(', ');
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
  const fullRetTs = ir.errorType.kind !== 'never' ? `CanonResult<${retBaseTs}, ${resolveTypeNameTS(ir.errorType, baseCtx)}>` : retBaseTs;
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
    bodyLines.push(
      `  if (!(${compileIrExpr(req, qCtx)})) throw new SpecExecutionAbortError(${JSON.stringify(`Precondition failed in query "${ir.name}"`)});`,
    );
  }
  const stepCtx = cloneCompileCtx(qCtx, { vars: new Map(qVars), varTypes: new Map(qTypes) });
  const { finalCtx, declaredBindings } = compilePreEffectsSequential(
    bodyLines,
    ir.preEffects,
    stepCtx,
    baseCtx,
    [],
    ir.name,
    ir.errorType,
    true,
  );
  const rawRet = ir.returnExpr !== undefined ? compileIrExpr(ir.returnExpr, finalCtx) : 'undefined';
  const retRf = compileRuntimeRefinementCheck('_retVal', ir.returnType, `return of ${ir.name}`, baseCtx);
  suppressUnusedBindings(bodyLines, declaredBindings, `${rawRet}\n${retRf ?? ''}`);
  if (retRf !== null) {
    bodyLines.push(`  const _retVal: ${resolveTypeNameTS(ir.returnType, baseCtx)} = ${rawRet};`);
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
    const ep = ['state: AreaOracleState', ...ir.params.map(p => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`)];
    const callArgs = ['{ state }', ...ir.params.map(p => vName(p.name))];
    lines.push(`export function ${q.exportedName}(${ep.join(', ')}): ${fullRetTs} { return ${q.fnName}(${callArgs.join(', ')}); }`);
  }
  lines.push('');
  return lines;
}
