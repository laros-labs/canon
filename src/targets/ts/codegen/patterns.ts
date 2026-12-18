import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrPat } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

export interface PatternBinding {
  readonly name: string;
  readonly expr: string;
  readonly type: SemType;
}

export interface PatternMatchCode {
  readonly cond: string;
  readonly bindings: readonly PatternBinding[];
}

function wrapOrForAnd(cond: string): string {
  return cond.includes(' || ') || cond.includes(' ? ') ? `(${cond})` : cond;
}

export function joinPatternAnd(conds: readonly string[]): string {
  if (conds.length === 0) return 'true';
  if (conds.length === 1) return conds[0]!;
  return conds.map(wrapOrForAnd).join(' && ');
}

function isSimplePatExpr(expr: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*$/.test(expr);
}

/** Compiles a lowered `IrPat` into a boolean guard expression and binder extractions. */
export function compilePatternCheck(
  pat: IrPat,
  scrExpr: string,
  ctx: CompileContext,
): PatternMatchCode {
  const u = unwrapType(pat.type);
  switch (pat.kind) {
    case 'wildcard':
      return { cond: 'true', bindings: [] };
    case 'bool': {
      const safeScr = isSimplePatExpr(scrExpr) ? scrExpr : `(${scrExpr})`;
      return { cond: pat.value ? scrExpr : `!${safeScr}`, bindings: [] };
    }
    case 'none':
      return {
        cond:
          u.kind === 'option' && needsBoxedOption(u.elem)
            ? `(${scrExpr} as { readonly tag: string }).tag === 'none'`
            : `${scrExpr} === null`,
        bindings: [],
      };
    case 'paren':
      return compilePatternCheck(pat.inner, scrExpr, ctx);
    case 'in_subset': {
      const subU = unwrapType(pat.subset);
      if (subU.kind === 'subset' || subU.kind === 'enum') {
        const subName = ctx.tsNameByKey.get(typeKey(subU.area, subU.name)) ?? sanitizeIdent(subU.name);
        return { cond: `is_${subName}(${scrExpr})`, bindings: [] };
      }
      return { cond: 'false', bindings: [] };
    }
    case 'binder': {
      if (pat.subset !== undefined) {
        const subU = unwrapType(pat.subset);
        if (subU.kind === 'subset' || subU.kind === 'enum') {
          const subName = ctx.tsNameByKey.get(typeKey(subU.area, subU.name)) ?? sanitizeIdent(subU.name);
          return {
            cond: `is_${subName}(${scrExpr})`,
            bindings: [{ name: pat.name, expr: `(${scrExpr} as ${subName})`, type: pat.subset }],
          };
        }
      }
      return {
        cond: 'true',
        bindings: [{ name: pat.name, expr: scrExpr, type: pat.type }],
      };
    }
    case 'some': {
      if (u.kind === 'option' && needsBoxedOption(u.elem)) {
        const valExpr = `(${scrExpr} as { readonly tag: 'some'; readonly value: ${resolveTypeNameTS(u.elem, ctx)} }).value`;
        const inner = compilePatternCheck(pat.inner, valExpr, ctx);
        const tagCheck = `(${scrExpr} as { readonly tag: string }).tag === 'some'`;
        return {
          cond: inner.cond === 'true' ? tagCheck : joinPatternAnd([tagCheck, inner.cond]),
          bindings: inner.bindings,
        };
      }
      const narrowedScr = isSimplePatExpr(scrExpr) ? scrExpr : `(${scrExpr})!`;
      const inner = compilePatternCheck(pat.inner, narrowedScr, ctx);
      return {
        cond: inner.cond === 'true' ? `${scrExpr} !== null` : joinPatternAnd([`${scrExpr} !== null`, inner.cond]),
        bindings: inner.bindings,
      };
    }
    case 'ok': {
      const inner = compilePatternCheck(pat.inner, `${scrExpr}.value`, ctx);
      return {
        cond: inner.cond === 'true' ? `${scrExpr}.ok` : joinPatternAnd([`${scrExpr}.ok`, inner.cond]),
        bindings: inner.bindings,
      };
    }
    case 'err': {
      const inner = compilePatternCheck(pat.inner, `${scrExpr}.value`, ctx);
      return {
        cond: inner.cond === 'true' ? `!${scrExpr}.ok` : joinPatternAnd([`!${scrExpr}.ok`, inner.cond]),
        bindings: inner.bindings,
      };
    }
    case 'tuple': {
      const bindings: PatternMatchCode['bindings'][number][] = [];
      const conds: string[] = [];
      pat.elements.forEach((el, idx) => {
        const sub = compilePatternCheck(el, `${scrExpr}[${idx}]`, ctx);
        if (sub.cond !== 'true') conds.push(sub.cond);
        bindings.push(...sub.bindings);
      });
      return { cond: joinPatternAnd(conds), bindings };
    }
    case 'set': {
      if (pat.items.length === 0) {
        return { cond: `${scrExpr}.length === 0`, bindings: [] };
      }
      const cmp = compareFnExprForType(pat.elemType, ctx);
      const members = pat.items.map((i) => `${JSON.stringify(i)} as const`);
      return {
        cond: `canonEq(${scrExpr}, canonSort([${members.join(', ')}], ${cmp}))`,
        bindings: [],
      };
    }
    case 'record': {
      const conds: string[] = [];
      const bindings: PatternBinding[] = [];
      for (const fp of pat.fieldPats) {
        const sub = compilePatternCheck(fp.pattern, `${scrExpr}.${fp.name}`, ctx);
        if (sub.cond !== 'true') conds.push(sub.cond);
        bindings.push(...sub.bindings);
      }
      return { cond: joinPatternAnd(conds), bindings };
    }
    case 'variant': {
      if (pat.targetKind === 'enum') {
        return { cond: `(${scrExpr} as string) === ${JSON.stringify(pat.variantName)}`, bindings: [] };
      }
      if (pat.targetKind === 'union') {
        const unionTs =
          u.kind === 'union'
            ? resolveTypeNameTS(u, ctx)
            : pat.typeName !== undefined
              ? (ctx.tsNameByKey.get(typeKey(ctx.area.areaName, pat.typeName)) ?? sanitizeIdent(pat.typeName))
              : 'never';
        const conds: string[] = [`(${scrExpr} as { readonly kind: string }).kind === ${JSON.stringify(pat.variantName)}`];
        const bindings: PatternBinding[] = [];
        for (let i = 0; i < pat.args.length; i++) {
          const argExpr = `(${scrExpr} as ${unionTs} as Extract<${unionTs}, { kind: ${JSON.stringify(pat.variantName)} }>).args[${i}]`;
          const sub = compilePatternCheck(pat.args[i]!, argExpr, ctx);
          if (sub.cond !== 'true') conds.push(sub.cond);
          bindings.push(...sub.bindings);
        }
        return { cond: joinPatternAnd(conds), bindings };
      }
      if (pat.args.length === 0) {
        return {
          cond: `(typeof ${scrExpr} === 'string' ? ${scrExpr} === ${JSON.stringify(pat.variantName)} : (${scrExpr} as { kind: string }).kind === ${JSON.stringify(pat.variantName)})`,
          bindings: [],
        };
      }
      return { cond: 'false', bindings: [] };
    }
    case 'any_of': {
      const subResults = pat.items.map((item) => compilePatternCheck(item, scrExpr, ctx));
      const binderNames = subResults[0]?.bindings.map((b) => b.name) ?? [];
      const cond = subResults.map((r) => r.cond).join(' || ');
      if (binderNames.length === 0) {
        return { cond, bindings: [] };
      }
      const bindings = binderNames.map((bn, idx) => {
        let exprCode = subResults[subResults.length - 1]!.bindings.find((b) => b.name === bn)!.expr;
        for (let i = subResults.length - 2; i >= 0; i--) {
          const b = subResults[i]!.bindings.find((entry) => entry.name === bn)!;
          exprCode = `(${subResults[i]!.cond} ? ${b.expr} : ${exprCode})`;
        }
        return { name: bn, expr: exprCode, type: subResults[0]!.bindings[idx]!.type };
      });
      return { cond, bindings };
    }
  }
}
