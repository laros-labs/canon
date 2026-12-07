import type { IrExpr } from '../ir/types.ts';
import {
  cloneCompileCtx,
  compareFnExprForType,
  type CompileContext,
  type TemporalEntry,
} from './context.ts';
import { compileIrExpr } from './expr.ts';
import { vName } from './names.ts';

/** Collects `once`/`historically` temporal sub-expressions and assigns slot indices. */
export function collectTemporalNodes(
  expr: IrExpr,
  entries: TemporalEntry[],
  argSlotMap: Map<IrExpr, number>,
): void {
  switch (expr.kind) {
    case 'paren':
      collectTemporalNodes(expr.inner, entries, argSlotMap);
      return;
    case 'labeled':
      collectTemporalNodes(expr.expr, entries, argSlotMap);
      return;
    case 'unary':
      collectTemporalNodes(expr.operand, entries, argSlotMap);
      return;
    case 'binary':
      collectTemporalNodes(expr.left, entries, argSlotMap);
      collectTemporalNodes(expr.right, entries, argSlotMap);
      return;
    case 'field':
      collectTemporalNodes(expr.target, entries, argSlotMap);
      return;
    case 'record_update':
      collectTemporalNodes(expr.target, entries, argSlotMap);
      for (const f of expr.fields) collectTemporalNodes(f.value, entries, argSlotMap);
      return;
    case 'record_lit':
      for (const f of expr.fields) collectTemporalNodes(f.value, entries, argSlotMap);
      return;
    case 'set_lit':
    case 'list_lit':
      for (const el of expr.elements) collectTemporalNodes(el, entries, argSlotMap);
      return;
    case 'map_of':
      for (const e of expr.entries) {
        collectTemporalNodes(e.key, entries, argSlotMap);
        collectTemporalNodes(e.value, entries, argSlotMap);
      }
      return;
    case 'list_comp':
      collectTemporalNodes(expr.expr, entries, argSlotMap);
      collectTemporalNodes(expr.iter, entries, argSlotMap);
      if (expr.where !== undefined) collectTemporalNodes(expr.where, entries, argSlotMap);
      return;
    case 'quantified':
      collectTemporalNodes(expr.iter, entries, argSlotMap);
      collectTemporalNodes(expr.body, entries, argSlotMap);
      return;
    case 'if':
      collectTemporalNodes(expr.cond, entries, argSlotMap);
      collectTemporalNodes(expr.thenExpr, entries, argSlotMap);
      collectTemporalNodes(expr.elseExpr, entries, argSlotMap);
      return;
    case 'let':
      collectTemporalNodes(expr.value, entries, argSlotMap);
      collectTemporalNodes(expr.body, entries, argSlotMap);
      return;
    case 'match':
      collectTemporalNodes(expr.scrutinee, entries, argSlotMap);
      for (const a of expr.arms) collectTemporalNodes(a.expr, entries, argSlotMap);
      return;
    case 'builtin':
    case 'call': {
      const name =
        expr.kind === 'builtin'
          ? expr.name
          : expr.target.kind === 'builtin'
            ? expr.target.name
            : '';
      if ((name === 'once' || name === 'historically') && expr.args.length === 1) {
        const arg = expr.args[0]!;
        collectTemporalNodes(arg, entries, argSlotMap);
        const slot = entries.length;
        entries.push({ slot, op: name, arg });
        argSlotMap.set(arg, slot);
        return;
      }
      for (const a of expr.args) collectTemporalNodes(a, entries, argSlotMap);
      return;
    }
    default:
      return;
  }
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
        return `(() => { for (const ${itemVar} of ${sortedIter}) { if (!(${bodyCond})) return ${bodyDiag}; } return null; })()`;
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
      return `(() => { const ${vn} = ${valCode}; return ${compileDiagnoseIrExpr(expr.body, subCtx)}; })()`;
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
    lines.push('  const ctx: EvalCtx = { state: s0, mem };');
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', memVar: 'mem' });
    for (const te of temporalEntries) {
      lines.push(`  mem.push(${compileIrExpr(te.arg, lCtx)});`);
    }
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
    lines.push('  const ctx: EvalCtx = { state: sNext, mem };');
    const lCtx = cloneCompileCtx(baseCtx, { ctxVar: 'ctx', memVar: 'mem' });
    for (const te of temporalEntries) {
      const curExpr = compileIrExpr(te.arg, lCtx);
      const op = te.op === 'once' ? '||' : '&&';
      lines.push(`  mem.push((prevReg[${te.slot}] ?? false) ${op} (${curExpr}));`);
    }
    lines.push('  return mem;');
  }
  lines.push('}');
  lines.push('');
}
