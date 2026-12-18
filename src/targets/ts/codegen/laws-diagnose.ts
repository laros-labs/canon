import type { IrExpr } from '../../../core/ir/types.ts';
import {
  cloneCompileCtx,
  compareFnExprForType,
  hasIdentUsage,
  type CompileContext,
  type TemporalEntry,
} from './context.ts';
import { compileIrExpr } from './expr.ts';
import { vName } from './names.ts';

export { areaContainsHole, collectTemporalNodes, unwrapTopImplies } from '../../../core/ir/temporal.ts';

/** Emits `options` unpacking (`_seed`, `_numRuns`, `_hits`, `_cov`, `_adapter`, `_stats`) while respecting `--noUnusedLocals`. */
export function emitLawOptionsSetup(lines: string[], bodyText: string, defaultNumRuns: number): void {
  const needSeed = hasIdentUsage(bodyText, '_seed');
  const needRuns = hasIdentUsage(bodyText, '_numRuns');
  const needHits = hasIdentUsage(bodyText, '_hits');
  const needCov = hasIdentUsage(bodyText, '_cov');
  const needAdapter = hasIdentUsage(bodyText, '_adapter');
  const needStats = hasIdentUsage(bodyText, '_stats');
  if (needSeed) lines.push('  const _seed = options?.seed ?? 42;');
  if (needRuns) lines.push(`  const _numRuns = options?.numRuns ?? ${defaultNumRuns};`);
  if (needHits) lines.push('  const _hits = options?.hits;');
  if (needCov) lines.push('  const _cov = options?.cov;');
  if (needAdapter) lines.push('  const _adapter = options?.adapter;');
  if (needStats) lines.push('  const _stats = options?.stats;');
  if (!needSeed && !needRuns && !needHits && !needCov && !needAdapter && !needStats) {
    lines.push('  void options;');
  }
}

/** Wraps emitted law lines in an `_adapter` filter block when `adapters` is non-empty. */
export function emitWithAdapterGuard(
  lines: string[],
  adapters: readonly string[],
  indent: string,
  emitBody: (innerLines: string[], innerIndent: string) => void,
): void {
  if (adapters.length === 0) {
    emitBody(lines, indent);
    return;
  }
  const inner: string[] = [];
  emitBody(inner, indent + '  ');
  lines.push(`${indent}if (_adapter === undefined || ${JSON.stringify(adapters)}.includes(_adapter)) {`);
  lines.push(...inner);
  lines.push(`${indent}}`);
}

/**
 * Generates recursive `@label` diagnosis expression on `IrExpr` per DESIGN.md §8.1.
 * Evaluates only on a falsified law branch.
 */
export function compileDiagnoseIrExpr(expr: IrExpr, ctx: CompileContext): string {
  switch (expr.kind) {
    case 'paren':
      return compileDiagnoseIrExpr(expr.inner, ctx);
    case 'labeled': {
      const sub = compileDiagnoseIrExpr(expr.expr, ctx);
      const lbl = JSON.stringify(expr.label);
      const fallback = sub === 'null' ? lbl : `((${sub}) ?? ${lbl})`;
      return `(() => { if (${compileIrExpr(expr.expr, ctx)}) return null; return ${fallback}; })()`;
    }
    case 'binary': {
      if (expr.op === 'and') {
        const leftCond = compileIrExpr(expr.left, ctx);
        const leftDiag = compileDiagnoseIrExpr(expr.left, ctx);
        const rightCond = compileIrExpr(expr.right, ctx);
        const rightDiag = compileDiagnoseIrExpr(expr.right, ctx);
        if (leftDiag === 'null' && rightDiag === 'null') return 'null';
        return `(() => { if (!(${leftCond})) return ${leftDiag}; if (!(${rightCond})) return ${rightDiag}; return null; })()`;
      }
      if (expr.op === 'implies') {
        const antCond = compileIrExpr(expr.left, ctx);
        const consDiag = compileDiagnoseIrExpr(expr.right, ctx);
        if (consDiag === 'null') return 'null';
        return `((${antCond}) ? (${consDiag}) : null)`;
      }
      if (expr.op === 'or') {
        const leftCond = compileIrExpr(expr.left, ctx);
        const rightCond = compileIrExpr(expr.right, ctx);
        const leftDiag = compileDiagnoseIrExpr(expr.left, ctx);
        const rightDiag = compileDiagnoseIrExpr(expr.right, ctx);
        if (leftDiag === 'null' && rightDiag === 'null') return 'null';
        const merged =
          leftDiag === 'null' ? rightDiag : rightDiag === 'null' ? leftDiag : `((${leftDiag}) ?? (${rightDiag}))`;
        return `(() => { if (!(${leftCond}) && !(${rightCond})) return ${merged}; return null; })()`;
      }
      return 'null';
    }
    case 'unary':
      return 'null';
    case 'quantified': {
      if (expr.quantifier === 'all') {
        const itemVar = vName(expr.item);
        const subVars = new Map(ctx.vars);
        subVars.set(expr.item, itemVar);
        const subTypes = new Map(ctx.varTypes);
        subTypes.set(expr.item, expr.itemType);
        const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
        const iterCode = compileIrExpr(expr.iter, ctx);
        const sortedIter = `canonSort(${iterCode}, ${compareFnExprForType(expr.itemType, ctx)})`;
        const bodyCond = compileIrExpr(expr.body, subCtx);
        const bodyDiag = compileDiagnoseIrExpr(expr.body, subCtx);
        if (bodyDiag === 'null') return 'null';
        const voidItem = hasIdentUsage(`${bodyCond}\n${bodyDiag}`, itemVar) ? '' : `void ${itemVar}; `;
        return `(() => { for (const ${itemVar} of ${sortedIter}) { ${voidItem}if (!(${bodyCond})) return ${bodyDiag}; } return null; })()`;
      }
      return 'null';
    }
    case 'if': {
      const c = compileIrExpr(expr.cond, ctx);
      const td = compileDiagnoseIrExpr(expr.thenExpr, ctx);
      const ed = compileDiagnoseIrExpr(expr.elseExpr, ctx);
      if (td === 'null' && ed === 'null') return 'null';
      return `((${c}) ? (${td}) : (${ed}))`;
    }
    case 'let': {
      const valCode = compileIrExpr(expr.value, ctx);
      const vn = vName(expr.name);
      const subVars = new Map(ctx.vars);
      subVars.set(expr.name, vn);
      const subTypes = new Map(ctx.varTypes);
      subTypes.set(expr.name, expr.declaredType ?? expr.value.type);
      const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
      const diagBody = compileDiagnoseIrExpr(expr.body, subCtx);
      const voidUnused = hasIdentUsage(diagBody, vn) ? '' : ` void ${vn};`;
      return `(() => { const ${vn} = ${valCode};${voidUnused} return ${diagBody}; })()`;
    }
    default:
      return 'null';
  }
}

/** Emits `initLawMemory` and `advanceLawMemory` temporal register functions. */
export function emitTemporalMemoryFns(
  lines: string[],
  temporalEntries: readonly TemporalEntry[],
  baseCtx: CompileContext,
): void {
  lines.push('export function initLawMemory(s0: AreaOracleState): ReadonlyArray<boolean> {');
  if (temporalEntries.length === 0) {
    lines.push('  void s0;');
    lines.push('  return [];');
  } else {
    lines.push('  const mem: boolean[] = [];');
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', memVar: 'mem' });
    const pushes = temporalEntries.map((te) => `  mem.push(${compileIrExpr(te.arg, lCtx)});`);
    if (hasIdentUsage(pushes.join('\n'), 'ctx')) {
      lines.push('  const ctx: EvalCtx = { state: s0, mem };');
    } else {
      lines.push('  void s0;');
    }
    lines.push(...pushes);
    lines.push('  return mem;');
  }
  lines.push('}');
  lines.push('');
  lines.push('export function advanceLawMemory(prevReg: ReadonlyArray<boolean>, sNext: AreaOracleState): ReadonlyArray<boolean> {');
  if (temporalEntries.length === 0) {
    lines.push('  void sNext;');
    lines.push('  return prevReg;');
  } else {
    lines.push('  const mem: boolean[] = [];');
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', memVar: 'mem' });
    const pushes = temporalEntries.map((te) => {
      const curExpr = compileIrExpr(te.arg, lCtx);
      const op = te.op === 'once' ? '||' : '&&';
      return `  mem.push((prevReg[${te.slot}] ?? false) ${op} (${curExpr}));`;
    });
    if (hasIdentUsage(pushes.join('\n'), 'ctx')) {
      lines.push('  const ctx: EvalCtx = { state: sNext, mem };');
    } else {
      lines.push('  void sNext;');
    }
    lines.push(...pushes);
    lines.push('  return mem;');
  }
  lines.push('}');
  lines.push('');
}
