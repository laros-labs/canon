import type { AreaEnv, ProgramEnv } from '../env.ts';
import { getOrLowerArea } from '../ir/lower.ts';
import type { IrEffect, IrExpr, IrQuery } from '../ir/types.ts';
import type { SemType } from '../types.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { resolveTypeNameTS, vName } from './names.ts';
import { compilePreEffectsSequential, suppressUnusedBindings } from './pre-effects.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

export interface QueryToEmit {
  readonly irQuery: IrQuery;
  readonly fnName: string;
  readonly exportedName: string | null;
}

/** Compiles a single lowered `IrQuery` into internal `fn_*` and optional exported `query_*` TS functions. */
export function compileQueryLines(q: QueryToEmit, baseCtx: CompileContext): string[] {
  const lines: string[] = [];
  const ir = q.irQuery;
  const qVars = new Map<string, string>();
  const qTypes = new Map<string, SemType>();
  const paramDecls: string[] = ['ctx: EvalCtx'];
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
