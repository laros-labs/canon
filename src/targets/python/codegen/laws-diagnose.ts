import type { IrExpr, IrLaw } from '../../../core/ir/types.ts';
import { visitIrExpr } from '../../../core/ir/visit.ts';
import { flattenAndConjuncts } from '../../../core/law-coverage.ts';
import type { SemType } from '../../../core/types.ts';
import { clonePyCtx, nextPyTmp, pyCompareFnExprForType, pyVar, type PyCompileContext } from './context.ts';
import { compilePyExpr } from './expr.ts';

export interface PyQuantOpts {
  readonly law: IrLaw;
  readonly indent: string;
  readonly baseCtx: PyCompileContext;
  readonly prevCtxVar: string;
  readonly nextCtxVar: string;
  readonly stepMode: 'action' | 'query' | 'any_sample';
  readonly isStep?: boolean;
  readonly statesVar?: string;
}

export const unwrapTopImplies = (expr: IrExpr): { antecedent: IrExpr; consequent: IrExpr } | null => {
  let cur = expr;
  while (cur.kind === 'paren' || cur.kind === 'labeled') cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  return cur.kind === 'binary' && cur.op === 'implies' ? { antecedent: cur.left, consequent: cur.right } : null;
};

export const exprHasLabels = (expr: IrExpr): boolean => {
  let found = false;
  visitIrExpr(expr, n => {
    if (n.kind === 'labeled') {
      found = true;
      return false;
    }
  });
  return found;
};

const withVar = (ctx: PyCompileContext, name: string, vn: string, t: SemType): PyCompileContext => {
  const vars = new Map(ctx.vars);
  const varTypes = new Map(ctx.varTypes);
  vars.set(name, vn);
  varTypes.set(name, t);
  return clonePyCtx(ctx, { vars, varTypes });
};

export function emitDiagnoseFn(lines: string[], fnName: string, expr: IrExpr, ctx: PyCompileContext, pad: string): void {
  lines.push(`${pad}def ${fnName}() -> str | None:`);
  const emitNode = (e: IrExpr, c: PyCompileContext, p: string): void => {
    if (e.kind === 'paren') return emitNode(e.inner, c, p);
    if (e.kind === 'labeled') {
      lines.push(`${p}if not (${compilePyExpr(e.expr, c)}):`);
      if (exprHasLabels(e.expr)) {
        const sub = nextPyTmp(c, '_sub_lbl');
        lines.push(`${p}    def ${sub}() -> str | None:`);
        emitNode(e.expr, c, `${p}        `);
        lines.push(`${p}    return ${sub}() or ${JSON.stringify(e.label)}`);
      } else lines.push(`${p}    return ${JSON.stringify(e.label)}`);
      lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'and') {
      lines.push(`${p}if not (${compilePyExpr(e.left, c)}):`);
      emitNode(e.left, c, `${p}    `);
      lines.push(`${p}if not (${compilePyExpr(e.right, c)}):`);
      emitNode(e.right, c, `${p}    `);
      lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'implies') {
      lines.push(`${p}if ${compilePyExpr(e.left, c)}:`);
      emitNode(e.right, c, `${p}    `);
      lines.push(`${p}return None`);
    } else if (e.kind === 'binary' && e.op === 'or') {
      const s1 = nextPyTmp(c, '_or_l');
      const s2 = nextPyTmp(c, '_or_r');
      lines.push(`${p}if not (${compilePyExpr(e.left, c)}) and not (${compilePyExpr(e.right, c)}):`, `${p}    def ${s1}() -> str | None:`);
      emitNode(e.left, c, `${p}        `);
      lines.push(`${p}    def ${s2}() -> str | None:`);
      emitNode(e.right, c, `${p}        `);
      lines.push(`${p}    return ${s1}() or ${s2}()`, `${p}return None`);
    } else if (e.kind === 'quantified' && e.quantifier === 'all') {
      const iv = pyVar(e.item);
      const sc = withVar(c, e.item, iv, e.itemType);
      lines.push(
        `${p}for ${iv} in canon_sort(${compilePyExpr(e.iter, c)}, ${pyCompareFnExprForType(e.itemType, c)}):`,
        `${p}    if not (${compilePyExpr(e.body, sc)}):`,
      );
      emitNode(e.body, sc, `${p}        `);
      lines.push(`${p}return None`);
    } else if (e.kind === 'if') {
      lines.push(`${p}if ${compilePyExpr(e.cond, c)}:`);
      emitNode(e.thenExpr, c, `${p}    `);
      lines.push(`${p}else:`);
      emitNode(e.elseExpr, c, `${p}    `);
    } else if (e.kind === 'let') {
      const vn = pyVar(e.name);
      lines.push(`${p}${vn} = ${compilePyExpr(e.value, c)}`);
      emitNode(e.body, withVar(c, e.name, vn, e.declaredType ?? e.value.type), p);
    } else lines.push(`${p}return None`);
  };
  emitNode(expr, ctx, `${pad}    `);
}

export function emitLawBodyCheck(
  lines: string[],
  pad: string,
  opts: PyQuantOpts,
  prevCtxVar: string,
  nextCtxVar: string,
  vars: Map<string, string>,
  varTypes: Map<string, SemType>,
  witnessEntries: readonly string[],
): void {
  const { law, baseCtx } = opts;
  const lCtx = clonePyCtx(baseCtx, { ctxVar: prevCtxVar, nextCtxVar, memVar: 'mem', vars, varTypes });
  const whereCond = law.where !== undefined ? compilePyExpr(law.where, lCtx) : null;
  const topImp = unwrapTopImplies(law.body);
  const wEntries = [...new Set(witnessEntries)];
  if (opts.isStep === true && !wEntries.some(w => w.startsWith("'call'") || w.startsWith("'target'")))
    wEntries.push("'call': call", "'outcome': outcome");
  let labelExpr = 'None';
  if (exprHasLabels(law.body)) {
    const diagFn = nextPyTmp(baseCtx, '_diag');
    emitDiagnoseFn(lines, diagFn, law.body, lCtx, pad);
    labelExpr = `${diagFn}()`;
  }
  const failStmt = `return LawFailure(law=${JSON.stringify(law.name)}, label=${labelExpr}, witness={${wEntries.join(', ')}})`;
  const inner: string[] = [];
  if (law.mode !== 'reachable') inner.push(`${pad}    if _stats is not None: _stats['runs'] = _stats.get('runs', 0) + 1`);
  if (whereCond === null && topImp === null) inner.push(`${pad}    if not (${compilePyExpr(law.body, lCtx)}): ${failStmt}`);
  else {
    const conjuncts: readonly IrExpr[] = [
      ...(law.where !== undefined ? flattenAndConjuncts(law.where) : []),
      ...(topImp !== null ? flattenAndConjuncts(topImp.antecedent) : []),
    ];
    const conds = conjuncts.map(c => compilePyExpr(c, lCtx));
    const check = topImp !== null ? compilePyExpr(topImp.consequent, lCtx) : compilePyExpr(law.body, lCtx);
    const lawJson = JSON.stringify(law.name);
    const lc = nextPyTmp(baseCtx, '_lc');
    const zeros = `[${Array.from({ length: conds.length }, () => '0').join(', ')}]`;
    inner.push(
      `${pad}    ${lc} = _cov.setdefault(${lawJson}, {'attempts': 0, 'fullHits': 0, 'evals': ${zeros}, 'hits': ${zeros}}) if _cov is not None else None`,
    );
    inner.push(`${pad}    if ${lc} is not None: ${lc}['attempts'] += 1`);
    let curPad = `${pad}    `;
    for (let ci = 0; ci < conds.length; ci++) {
      inner.push(`${curPad}if ${lc} is not None: ${lc}['evals'][${ci}] += 1`);
      inner.push(`${curPad}if ${conds[ci]}:`);
      curPad += '    ';
      inner.push(`${curPad}if ${lc} is not None: ${lc}['hits'][${ci}] += 1`);
    }
    inner.push(`${curPad}if ${lc} is not None: ${lc}['fullHits'] += 1`);
    inner.push(`${curPad}if _hits is not None: _hits[${lawJson}] = _hits.get(${lawJson}, 0) + 1`);
    inner.push(`${curPad}if not (${check}): ${failStmt}`);
  }
  lines.push(
    `${pad}try:`,
    ...inner,
    `${pad}except SpecExecutionAbortError as _e:`,
    `${pad}    if not str(_e).startswith('Unresolved question hole ?'): raise`,
  );
}
