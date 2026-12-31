import { buildProgramExternDepPlan, externsParamTypeTs } from '../../../core/glue/extern-deps.ts';
import type { IrExpr, IrOutcome } from '../../../core/ir/types.ts';
import type { SemType } from '../../../core/types.ts';
import { cloneCompileCtx, formatAreaReaderCtxParam, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { compileMatchStatements } from './expr-match.ts';
import { tryCompileGridDecisionTree } from './grid-tree.ts';
import { callableKey, resolveTypeNameTS, vName, type RuleToEmit } from './names.ts';
import { compilePatternCheck, joinPatternAnd } from './patterns.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

/** Compiles a single lowered `IrRule` (rule or grid) into TypeScript lines. */
export function compileRuleLines(r: RuleToEmit, baseCtx: CompileContext): string[] {
  const lines: string[] = [];
  const ir = r.irRule;
  const isReader = baseCtx.isReaderByKey.get(callableKey(ir.area, ir.name)) ?? ir.purity === 'state_reader';
  const rVars = new Map<string, string>();
  const rTypes = new Map<string, SemType>();
  const paramDecls: string[] = isReader ? [formatAreaReaderCtxParam(ir.area, baseCtx)] : [];
  for (const p of ir.params) {
    const pn = vName(p.name);
    rVars.set(p.name, pn);
    rTypes.set(p.name, p.type);
    paramDecls.push(`${pn}: ${resolveTypeNameTS(p.type, baseCtx)}`);
  }
  const ownerAreas =
    baseCtx.externDepPlan !== undefined ? (buildProgramExternDepPlan(baseCtx.program).get(ir.area)?.ownerAreasForDecl(ir.name) ?? []) : [];
  if (ownerAreas.length > 0) {
    paramDecls.push(`_externs: ${externsParamTypeTs(ownerAreas)}`);
  }
  const isRecRule = ir.isRec === true && ir.maxDepth !== undefined;
  if (isRecRule) {
    paramDecls.push(`_rem: number = ${ir.maxDepth}`);
  }
  const rCtx = cloneCompileCtx(baseCtx, {
    ctxVar: 'ctx',
    vars: rVars,
    varTypes: rTypes,
    activeExternVar: ownerAreas.length > 0 ? '_externs' : undefined,
    activeExternOwners: ownerAreas.length > 0 ? ownerAreas : undefined,
    activeRecScc: isRecRule ? new Set((ir.recScc ?? [ir.name]).map(m => callableKey(ir.area, m))) : undefined,
  });
  const retTs = resolveTypeNameTS(ir.returnType, baseCtx);
  lines.push(`function ${r.fnName}(${paramDecls.join(', ')}): ${retTs} {`);
  if (isRecRule) {
    lines.push(`  if (_rem < 0) throw new RangeError(${JSON.stringify(`rec rule "${ir.name}" exceeded depth ${ir.maxDepth}`)});`);
  }

  const retRfCheck = compileRuntimeRefinementCheck('_ret', ir.returnType, `return of ${ir.name}`, baseCtx);
  const emitReturnExpr = (exprCode: string, pad: string): string => {
    const clean = retRfCheck === null && /^"(?:[^"\\]|\\.)*" as const$/.test(exprCode) ? exprCode.slice(0, -' as const'.length) : exprCode;
    return retRfCheck === null ? `${pad}return ${clean};` : `${pad}const _ret: ${retTs} = ${exprCode}; ${retRfCheck} return _ret;`;
  };
  const emitOutcome = (outcome: IrOutcome, evalCtx: CompileContext, pad: string): string =>
    outcome.kind === 'hole'
      ? `${pad}throw new Error('Unresolved question hole ? in ${ir.sourceKind} "${ir.name}"');`
      : emitReturnExpr(compileIrExpr(outcome.expr, evalCtx), pad);

  const hasTailStmt = (e: IrExpr, includeLet: boolean): boolean => {
    if (e.kind === 'paren') return hasTailStmt(e.inner, includeLet);
    if (e.kind === 'labeled') return hasTailStmt(e.expr, includeLet);
    if (e.kind === 'match') return true;
    if (e.kind === 'let') return includeLet || hasTailStmt(e.body, includeLet);
    if (e.kind === 'if') return hasTailStmt(e.thenExpr, includeLet) || hasTailStmt(e.elseExpr, includeLet);
    return false;
  };

  const buildReturnStmts = (expr: IrExpr, evalCtx: CompileContext, pad: string, topLevel: boolean, declaredVars: Set<string>): string[] => {
    const out: string[] = [];
    let cur: IrExpr = expr;
    let curCtx = evalCtx;
    const letLocals: { readonly vn: string; readonly afterIdx: number }[] = [];
    while (
      cur.kind === 'paren' ||
      cur.kind === 'labeled' ||
      (cur.kind === 'let' && retRfCheck === null && !declaredVars.has(vName(cur.name)))
    ) {
      if (cur.kind === 'paren') {
        cur = cur.inner;
        continue;
      }
      if (cur.kind === 'labeled') {
        cur = cur.expr;
        continue;
      }
      const valCode = compileIrExpr(cur.value, curCtx);
      const vn = vName(cur.name);
      declaredVars.add(vn);
      const rf =
        cur.needsRefinement && cur.declaredType !== undefined
          ? compileRuntimeRefinementCheck(vn, cur.declaredType, `let ${cur.name}`, curCtx)
          : null;
      const subVars = new Map(curCtx.vars);
      subVars.set(cur.name, vn);
      const subTypes = new Map(curCtx.varTypes);
      subTypes.set(cur.name, cur.declaredType ?? cur.value.type);
      const nextCtx = cloneCompileCtx(curCtx, { vars: subVars, varTypes: subTypes });
      const typeAnn = rf !== null && cur.declaredType !== undefined ? `: ${resolveTypeNameTS(cur.declaredType, curCtx)}` : '';
      out.push(`${pad}const ${vn}${typeAnn} = ${valCode};`);
      if (rf !== null) out.push(`${pad}${rf}`);
      letLocals.push({ vn, afterIdx: out.length });
      cur = cur.body;
      curCtx = nextCtx;
    }
    if (retRfCheck === null && cur.kind === 'if' && hasTailStmt(cur, true)) {
      const cond = compileIrExpr(cur.cond, curCtx);
      const thenLines = buildReturnStmts(cur.thenExpr, curCtx, `${pad}  `, false, new Set(declaredVars));
      const elseLines = buildReturnStmts(cur.elseExpr, curCtx, pad, false, declaredVars);
      if (thenLines.length === 1 && !thenLines[0]!.trimStart().startsWith('const ')) {
        out.push(`${pad}if (${cond}) { ${thenLines[0]!.trim()} }`);
      } else {
        out.push(`${pad}if (${cond}) {`, ...thenLines, `${pad}}`);
      }
      out.push(...elseLines);
    } else if (retRfCheck === null && cur.kind === 'match') {
      out.push(
        ...compileMatchStatements(
          cur,
          curCtx,
          compileIrExpr,
          pad,
          (rhs, armCtx, armPad) =>
            hasTailStmt(rhs, true)
              ? buildReturnStmts(rhs, armCtx, armPad || `${pad}    `, false, new Set(declaredVars)).join('\n')
              : emitReturnExpr(compileIrExpr(rhs, armCtx), ''),
          topLevel && letLocals.length === 0,
        ),
      );
    } else {
      out.push(emitReturnExpr(compileIrExpr(cur, curCtx), pad));
    }
    for (let i = letLocals.length - 1; i >= 0; i--) {
      const { vn, afterIdx } = letLocals[i]!;
      if (!hasIdentUsage(out.slice(afterIdx).join('\n'), vn)) out.splice(afterIdx, 0, `${pad}void ${vn};`);
    }
    return out;
  };

  if (ir.body.kind === 'expr') {
    lines.push(...buildReturnStmts(ir.body.expr, rCtx, '  ', true, new Set<string>(rVars.values())));
  } else {
    const treeLines = tryCompileGridDecisionTree(ir, rCtx, retRfCheck, emitOutcome, (e, evalCtx) => compileIrExpr(e, evalCtx));
    if (treeLines !== null) {
      lines.push(...treeLines);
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
        const guard = joinPatternAnd(condParts);
        const bodyStmt = emitOutcome(br.outcome, branchCtx, '');
        const letStmts = pendingLets.filter(l => hasIdentUsage(bodyStmt, l.bn)).map(l => `const ${l.bn} = ${l.expr};`);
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
      const ep = ['state: AreaOracleState', ...ir.params.map(p => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`)];
      const callArgs = ['{ state }', ...ir.params.map(p => vName(p.name))];
      lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
    } else {
      const ep = ir.params.map(p => `${vName(p.name)}: ${resolveTypeNameTS(p.type, baseCtx)}`);
      const callArgs = ir.params.map(p => vName(p.name));
      lines.push(`export function ${r.exportedName}(${ep.join(', ')}): ${retTs} { return ${r.fnName}(${callArgs.join(', ')}); }`);
    }
  }
  lines.push('');
  return lines;
}

/** Emits unified TypeScript functions and public wrappers for all lowered `IrRule`s (rules and grids). */
export function emitRulesAndGrids(lines: string[], rulesToEmit: readonly RuleToEmit[], baseCtx: CompileContext): void {
  for (const r of rulesToEmit) {
    lines.push(...compileRuleLines(r, baseCtx));
  }
}
