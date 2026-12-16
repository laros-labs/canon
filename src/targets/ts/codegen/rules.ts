import type { IrOutcome } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { cloneCompileCtx, formatAreaReaderCtxParam, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { callableKey, resolveTypeNameTS, vName, type RuleToEmit } from './names.ts';
import { compilePatternCheck } from './patterns.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

/** Compiles a single lowered `IrRule` (rule or grid) into TypeScript lines. */
export function compileRuleLines(r: RuleToEmit, baseCtx: CompileContext): string[] {
  const lines: string[] = [];
  const ir = r.irRule;
  const isReader = baseCtx.isReaderByKey.get(callableKey(ir.area, ir.name)) ?? (ir.purity === 'state_reader');
  const rVars = new Map<string, string>();
  const rTypes = new Map<string, SemType>();
  const paramDecls: string[] = isReader ? [formatAreaReaderCtxParam(ir.area, baseCtx)] : [];
  for (const p of ir.params) {
    const pn = vName(p.name);
    rVars.set(p.name, pn);
    rTypes.set(p.name, p.type);
    paramDecls.push(`${pn}: ${resolveTypeNameTS(p.type, baseCtx)}`);
  }
  const rCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', vars: rVars, varTypes: rTypes });
  const retTs = resolveTypeNameTS(ir.returnType, baseCtx);
  lines.push(`function ${r.fnName}(${paramDecls.join(', ')}): ${retTs} {`);

  const retRfCheck = compileRuntimeRefinementCheck('_ret', ir.returnType, `return of ${ir.name}`, baseCtx);
  const emitReturnExpr = (exprCode: string, pad: string): string =>
    retRfCheck === null
      ? `${pad}return ${exprCode};`
      : `${pad}const _ret: ${retTs} = ${exprCode}; ${retRfCheck} return _ret;`;
  const emitOutcome = (outcome: IrOutcome, evalCtx: CompileContext, pad: string): string =>
    outcome.kind === 'hole'
      ? `${pad}throw new Error('Unresolved question hole ? in ${ir.sourceKind} "${ir.name}"');`
      : emitReturnExpr(compileIrExpr(outcome.expr, evalCtx), pad);

  if (ir.body.kind === 'expr') {
    lines.push(emitReturnExpr(compileIrExpr(ir.body.expr, rCtx), '  '));
  } else {
    const kindLabel = ir.sourceKind === 'grid' ? 'Grid' : 'Rule';
    for (const sk of ir.body.skips) {
      const cond = compileIrExpr(sk.condition, rCtx);
      lines.push(`  if (${cond}) throw new Error('${kindLabel} "${ir.name}" hit skipped condition');`);
    }
    for (const br of ir.body.branches) {
      const condParts: string[] = [];
      const pendingLets: { readonly bn: string; readonly expr: string }[] = [];
      let branchCtx = rCtx;
      if (br.patterns !== undefined) {
        const subVars = new Map(rVars);
        const subTypes = new Map(rTypes);
        for (let i = 0; i < br.patterns.length; i++) {
          const p = ir.params[i]!;
          const m = compilePatternCheck(br.patterns[i]!, vName(p.name), rCtx);
          if (m.cond !== 'true') condParts.push(m.cond);
          for (const b of m.bindings) {
            const bn = vName(b.name);
            subVars.set(b.name, bn);
            subTypes.set(b.name, b.type);
            pendingLets.push({ bn, expr: b.expr });
          }
        }
        branchCtx = cloneCompileCtx(rCtx, { vars: subVars, varTypes: subTypes });
      } else if (br.condition !== undefined) {
        condParts.push(compileIrExpr(br.condition, rCtx));
      }
      const guard = condParts.length === 0 ? 'true' : condParts.join(' && ');
      const bodyStmt = emitOutcome(br.outcome, branchCtx, '');
      const letStmts = pendingLets
        .filter((l) => hasIdentUsage(bodyStmt, l.bn))
        .map((l) => `const ${l.bn} = ${l.expr};`);
      if (letStmts.length > 0) {
        lines.push(`  if (${guard}) { ${letStmts.join(' ')} ${bodyStmt} }`);
      } else {
        lines.push(`  if (${guard}) { ${bodyStmt} }`);
      }
    }
    if (ir.body.otherwise !== undefined) {
      lines.push(emitOutcome(ir.body.otherwise, rCtx, '  '));
    } else {
      const fallback = ir.sourceKind === 'grid' ? 'had no matching row' : 'had no matching clause';
      lines.push(`  throw new Error('${kindLabel} "${ir.name}" ${fallback}');`);
    }
  }
  const bodyText = lines.slice(1).join('\n');
  const voidStmts: string[] = [];
  if (isReader && !hasIdentUsage(bodyText, 'ctx')) voidStmts.push('  void ctx;');
  for (const p of ir.params) {
    const pn = vName(p.name);
    if (!hasIdentUsage(bodyText, pn)) voidStmts.push(`  void ${pn};`);
  }
  if (voidStmts.length > 0) lines.splice(1, 0, ...voidStmts);
  lines.push('}');

  if (r.exportedName !== null) {
    if (isReader) {
      const ep = ['state: AreaOracleState', ...ir.params.map((p) => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`)];
      const callArgs = ['{ state }', ...ir.params.map((p) => vName(p.name))];
      lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
    } else {
      const ep = ir.params.map((p) => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`);
      const callArgs = ir.params.map((p) => vName(p.name));
      lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
    }
  }
  lines.push('');
  return lines;
}

/** Emits unified TypeScript functions and public wrappers for all lowered `IrRule`s (rules and grids). */
export function emitRulesAndGrids(
  lines: string[],
  rulesToEmit: readonly RuleToEmit[],
  baseCtx: CompileContext,
): void {
  for (const r of rulesToEmit) {
    lines.push(...compileRuleLines(r, baseCtx));
  }
}
