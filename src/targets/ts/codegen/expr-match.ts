import type { IrExpr, IrMatchArm, IrPat } from '../../../core/ir/types.ts';
import { cloneCompileCtx, hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { PREC_ATOM, PREC_LOWEST, type CompileExprFn } from './expr-binary.ts';
import { vName } from './names.ts';
import { compilePatternCheck } from './patterns.ts';

function unwrapIrPat(p: IrPat): IrPat {
  let cur = p;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function collectSimpleSwitchLabels(p: IrPat): readonly string[] | null {
  const u = unwrapIrPat(p);
  if (u.kind === 'variant' && u.targetKind === 'enum') return [JSON.stringify(u.variantName)];
  if (u.kind === 'bool') return [u.value ? 'true' : 'false'];
  if (u.kind === 'any_of') {
    const out: string[] = [];
    for (const item of u.items) {
      const sub = collectSimpleSwitchLabels(item);
      if (sub === null) return null;
      out.push(...sub);
    }
    return out.length > 0 ? out : null;
  }
  return null;
}

export interface SwitchableMatch {
  readonly cases: readonly { readonly labels: readonly string[]; readonly expr: IrExpr }[];
  readonly defaultExpr?: IrExpr;
}

/** Extracts JS `switch`-compatible enum/bool cases from `match` arms, or returns `null`. */
export function extractSwitchableMatch(arms: readonly IrMatchArm[]): SwitchableMatch | null {
  const cases: { readonly labels: readonly string[]; readonly expr: IrExpr }[] = [];
  const seen = new Set<string>();
  let defaultExpr: IrExpr | undefined;
  for (let i = 0; i < arms.length; i++) {
    const arm = arms[i]!;
    const u = unwrapIrPat(arm.pattern);
    if (u.kind === 'wildcard' && i === arms.length - 1) {
      defaultExpr = arm.expr;
      continue;
    }
    const labels = collectSimpleSwitchLabels(u);
    if (labels === null || labels.some((lb) => seen.has(lb))) return null;
    for (const lb of labels) seen.add(lb);
    cases.push({ labels, expr: arm.expr });
  }
  if (cases.length === 0) return null;
  return { cases, ...(defaultExpr !== undefined ? { defaultExpr } : {}) };
}

/** Compiles a `match` expression into statements using `onArmExpr` for each branch outcome. */
export function compileMatchStatements(
  expr: Extract<IrExpr, { kind: 'match' }>,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
  pad: string,
  onArmExpr: (armExpr: IrExpr, armCtx: CompileContext, armPad: string) => string,
): readonly string[] {
  const simpleLocal = expr.scrutinee.kind === 'local' || expr.scrutinee.kind === 'self';
  const scrVar = simpleLocal ? compileExpr(expr.scrutinee, ctx, PREC_ATOM) : nextTmp(ctx, '_m');
  const scrCode = simpleLocal ? scrVar : compileExpr(expr.scrutinee, ctx, PREC_LOWEST);
  const sw = extractSwitchableMatch(expr.arms);
  if (sw !== null) {
    const out: string[] = [`${pad}switch (${scrCode}) {`];
    for (const c of sw.cases) {
      const labels = c.labels.map((lb) => `case ${lb}:`).join(' ');
      out.push(`${pad}  ${labels} ${onArmExpr(c.expr, ctx, '')}`);
    }
    if (sw.defaultExpr !== undefined) {
      out.push(`${pad}  default: ${onArmExpr(sw.defaultExpr, ctx, '')}`);
    }
    out.push(`${pad}}`);
    if (sw.defaultExpr === undefined) {
      out.push(`${pad}throw new Error('Non-exhaustive match in oracle');`);
    }
    return out;
  }

  const branchLines: string[] = [];
  for (const arm of expr.arms) {
    const matched = compilePatternCheck(arm.pattern, scrVar, ctx);
    const subVars = new Map(ctx.vars);
    const subTypes = new Map(ctx.varTypes);
    const pendingLets: { readonly vn: string; readonly expr: string }[] = [];
    for (const b of matched.bindings) {
      const vn = vName(b.name);
      subVars.set(b.name, vn);
      subTypes.set(b.name, b.type);
      pendingLets.push({ vn, expr: b.expr });
    }
    const subCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
    const rhsStmt = onArmExpr(arm.expr, subCtx, '');
    const lets = pendingLets
      .filter((l) => hasIdentUsage(rhsStmt, l.vn))
      .map((l) => `const ${l.vn} = ${l.expr};`);
    const body = lets.length > 0 ? `${lets.join(' ')} ${rhsStmt}` : rhsStmt;
    if (matched.cond === 'true') {
      branchLines.push(`${pad}${body}`);
    } else {
      branchLines.push(`${pad}if (${matched.cond}) { ${body} }`);
    }
  }
  const lastArm = expr.arms[expr.arms.length - 1];
  const endsWithWildcard = lastArm !== undefined && unwrapIrPat(lastArm.pattern).kind === 'wildcard';
  if (!endsWithWildcard) {
    branchLines.push(`${pad}throw new Error('Non-exhaustive match in oracle');`);
  }
  if (simpleLocal) return branchLines;
  const bodyStr = branchLines.join('\n');
  if (!hasIdentUsage(bodyStr, scrVar)) {
    return [`${pad}void (${scrCode});`, ...branchLines];
  }
  return [`${pad}const ${scrVar} = ${scrCode};`, ...branchLines];
}
