import type { IrExpr, IrMatchArm, IrPat } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { cloneCompileCtx, hasIdentUsage, nextTmp, type CompileContext } from './context.ts';
import { PREC_ATOM, PREC_LOWEST, PREC_POSTFIX, type CompileExprFn } from './expr-binary.ts';
import { resolveTypeNameTS, vName } from './names.ts';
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

function patBindsVar(p: IrPat, targetVn: string): boolean {
  const u = unwrapIrPat(p);
  switch (u.kind) {
    case 'binder':
      return vName(u.name) === targetVn;
    case 'some':
    case 'ok':
    case 'err':
      return patBindsVar(u.inner, targetVn);
    case 'tuple':
      return u.elements.some((el) => patBindsVar(el, targetVn));
    case 'record':
      return u.fieldPats.some((fp) => patBindsVar(fp.pattern, targetVn));
    case 'variant':
      return u.args.some((a) => patBindsVar(a, targetVn));
    case 'any_of':
      return u.items.some((it) => patBindsVar(it, targetVn));
    default:
      return false;
  }
}

/** Compiles a `match` expression into statements using `onArmExpr` for each branch outcome. */
export function compileMatchStatements(
  expr: Extract<IrExpr, { kind: 'match' }>,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
  pad: string,
  onArmExpr: (armExpr: IrExpr, armCtx: CompileContext, armPad: string) => string,
  topLevel = false,
): readonly string[] {
  const sw = extractSwitchableMatch(expr.arms);
  const canReuseIdent = expr.scrutinee.kind === 'local' || expr.scrutinee.kind === 'self';
  const scrCandidate = canReuseIdent ? compileExpr(expr.scrutinee, ctx, PREC_ATOM) : '';
  const simpleLocal = canReuseIdent && (sw !== null || !expr.arms.some((a) => patBindsVar(a.pattern, scrCandidate)));
  const scrVar = simpleLocal ? scrCandidate : nextTmp(ctx, '_m');
  const isUnionScr = unwrapType(expr.scrutinee.type).kind === 'union';
  const scrCode = simpleLocal
    ? scrVar
    : compileExpr(expr.scrutinee, ctx, sw === null && isUnionScr ? PREC_POSTFIX : PREC_LOWEST);
  if (sw !== null) {
    const scrKind = unwrapType(expr.scrutinee.type).kind;
    const needsWiden = !topLevel || !simpleLocal || scrKind === 'subset';
    const widenType =
      needsWiden && (scrKind === 'enum' || scrKind === 'lattice' || scrKind === 'subset')
        ? 'string'
        : needsWiden && scrKind === 'bool'
          ? 'boolean'
          : null;
    const swExpr =
      widenType !== null
        ? (simpleLocal ? `${scrCode} as ${widenType}` : `(${scrCode}) as ${widenType}`)
        : scrCode;
    const out: string[] = [`${pad}switch (${swExpr}) {`];
    for (const c of sw.cases) {
      const body = onArmExpr(c.expr, ctx, `${pad}    `);
      const trimmed = body.trimStart();
      if (!body.includes('\n') && !trimmed.startsWith('const ') && !trimmed.startsWith('{')) {
        const labels = c.labels.map((lb) => `case ${lb}:`).join(' ');
        out.push(`${pad}  ${labels} ${body.trim()}`);
      } else {
        for (let i = 0; i < c.labels.length; i++) {
          out.push(i === c.labels.length - 1 ? `${pad}  case ${c.labels[i]}: {` : `${pad}  case ${c.labels[i]}:`);
        }
        out.push(body, `${pad}  }`);
      }
    }
    if (sw.defaultExpr !== undefined) {
      const body = onArmExpr(sw.defaultExpr, ctx, `${pad}    `);
      const trimmed = body.trimStart();
      if (!body.includes('\n') && !trimmed.startsWith('const ') && !trimmed.startsWith('{')) {
        out.push(`${pad}  default: ${body.trim()}`);
      } else {
        out.push(`${pad}  default: {`, body, `${pad}  }`);
      }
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
    const inlinePassthrough = matched.cond === 'true' && pendingLets.length === 0;
    const armPad = inlinePassthrough ? pad : `${pad}  `;
    const rhsStmt = onArmExpr(arm.expr, subCtx, armPad);
    const lets = pendingLets
      .filter((l) => hasIdentUsage(rhsStmt, l.vn))
      .map((l) => `const ${l.vn} = ${l.expr};`);
    if (rhsStmt.includes('\n')) {
      const letLines = lets.map((l) => `${armPad}${l}`);
      if (matched.cond === 'true') {
        if (lets.length > 0) branchLines.push(`${pad}{`, ...letLines, rhsStmt, `${pad}}`);
        else branchLines.push(rhsStmt);
      } else {
        branchLines.push(`${pad}if (${matched.cond}) {`, ...letLines, rhsStmt, `${pad}}`);
      }
    } else {
      const body = lets.length > 0 ? `${lets.join(' ')} ${rhsStmt.trim()}` : rhsStmt.trim();
      if (matched.cond === 'true') {
        branchLines.push(lets.length > 0 ? `${pad}{ ${body} }` : `${pad}${body}`);
      } else {
        branchLines.push(`${pad}if (${matched.cond}) { ${body} }`);
      }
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
  const scrRhs = isUnionScr ? `${scrCode} as ${resolveTypeNameTS(expr.scrutinee.type, ctx)}` : scrCode;
  return [`${pad}const ${scrVar} = ${scrRhs};`, ...branchLines];
}
