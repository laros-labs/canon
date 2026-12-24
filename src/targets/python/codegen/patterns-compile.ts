import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrPat } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { pyCompareFnExprForType, pyFieldForType, pyIdent, pyTypeKey, type PyCompileContext } from './context.ts';

export interface PyCompiledPattern {
  readonly cond: string;
  readonly bindings: ReadonlyMap<string, { readonly expr: string; readonly type: SemType }>;
}

type BindingMap = Map<string, { readonly expr: string; readonly type: SemType }>;

function mergePatItems(items: readonly { readonly pat: IrPat; readonly expr: string }[], ctx: PyCompileContext): PyCompiledPattern {
  const conds: string[] = [];
  const bindings: BindingMap = new Map();
  for (const item of items) {
    const sub = compilePyPattern(item.pat, item.expr, ctx);
    if (sub.cond !== 'True') conds.push(sub.cond);
    for (const [k, v] of sub.bindings) bindings.set(k, v);
  }
  return { cond: conds.length === 0 ? 'True' : `(${conds.join(' and ')})`, bindings };
}

/** Compiles a lowered `IrPat` into a Python guard expression and variable extraction map. */
export function compilePyPattern(pat: IrPat, targetExpr: string, ctx: PyCompileContext): PyCompiledPattern {
  const u = unwrapType(pat.type);
  switch (pat.kind) {
    case 'wildcard':
      return { cond: 'True', bindings: new Map() };
    case 'bool':
      return { cond: `(isinstance(${targetExpr}, bool) and ${targetExpr} is ${pat.value ? 'True' : 'False'})`, bindings: new Map() };
    case 'none':
      return {
        cond: u.kind === 'option' && needsBoxedOption(u.elem) ? `isinstance(${targetExpr}, CanonNone)` : `(${targetExpr} is None)`,
        bindings: new Map(),
      };
    case 'paren':
      return compilePyPattern(pat.inner, targetExpr, ctx);
    case 'in_subset': {
      const s = unwrapType(pat.subset);
      return s.kind === 'subset' || s.kind === 'enum'
        ? { cond: `is_${ctx.pyNameByKey.get(pyTypeKey(s.area, s.name)) ?? pyIdent(s.name)}(${targetExpr})`, bindings: new Map() }
        : { cond: 'False', bindings: new Map() };
    }
    case 'binder': {
      const s = pat.subset !== undefined ? unwrapType(pat.subset) : undefined;
      if (s !== undefined && (s.kind === 'subset' || s.kind === 'enum')) {
        return {
          cond: `is_${ctx.pyNameByKey.get(pyTypeKey(s.area, s.name)) ?? pyIdent(s.name)}(${targetExpr})`,
          bindings: new Map([[pat.name, { expr: targetExpr, type: pat.subset! }]]),
        };
      }
      return { cond: 'True', bindings: new Map([[pat.name, { expr: targetExpr, type: pat.type }]]) };
    }
    case 'some': {
      const boxed = u.kind === 'option' && needsBoxedOption(u.elem);
      const inner = compilePyPattern(pat.inner, boxed ? `${targetExpr}.value` : targetExpr, ctx);
      const head = boxed ? `isinstance(${targetExpr}, CanonSome)` : `(${targetExpr} is not None)`;
      return { cond: inner.cond === 'True' ? head : `(${head} and ${inner.cond})`, bindings: inner.bindings };
    }
    case 'ok':
    case 'err': {
      const inner = compilePyPattern(pat.inner, `${targetExpr}.value`, ctx);
      const head = `(isinstance(${targetExpr}, CanonResult) and ${pat.kind === 'err' ? 'not ' : ''}${targetExpr}.ok)`;
      return { cond: inner.cond === 'True' ? head : `(${head} and ${inner.cond})`, bindings: inner.bindings };
    }
    case 'tuple':
      return mergePatItems(
        pat.elements.map((p, i) => ({ pat: p, expr: `${targetExpr}[${i}]` })),
        ctx,
      );
    case 'record':
      return mergePatItems(
        pat.fieldPats.map(fp => ({ pat: fp.pattern, expr: `${targetExpr}.${pyFieldForType(fp.name, pat.type)}` })),
        ctx,
      );
    case 'set': {
      if (pat.items.length === 0) return { cond: `(len(${targetExpr}) == 0)`, bindings: new Map() };
      const items = pat.items.map(i => JSON.stringify(i));
      const tup = items.length === 1 ? `(${items[0]!},)` : `(${items.join(', ')})`;
      return { cond: `canon_eq(${targetExpr}, canon_sort(${tup}, ${pyCompareFnExprForType(pat.elemType, ctx)}))`, bindings: new Map() };
    }
    case 'variant': {
      if (pat.targetKind === 'enum') {
        const pu = unwrapType(pat.type);
        const iv =
          (pu.kind === 'enum' || pu.kind === 'subset' || pu.kind === 'lattice') ? pu.intValues?.get(pat.variantName) : undefined;
        return iv !== undefined
          ? { cond: `(not isinstance(${targetExpr}, bool) and ${targetExpr} == ${iv})`, bindings: new Map() }
          : { cond: `(${targetExpr} == ${JSON.stringify(pat.variantName)})`, bindings: new Map() };
      }
      if (pat.targetKind === 'union') {
        const sub = mergePatItems(
          pat.args.map((a, i) => ({ pat: a, expr: `${targetExpr}.args[${i}]` })),
          ctx,
        );
        const head = `isinstance(${targetExpr}, CanonVariant) and ${targetExpr}.kind == ${JSON.stringify(pat.variantName)}`;
        return { cond: sub.cond === 'True' ? `(${head})` : `(${head} and ${sub.cond})`, bindings: sub.bindings };
      }
      if (pat.args.length === 0) {
        const vLit = JSON.stringify(pat.variantName);
        return {
          cond: `((isinstance(${targetExpr}, str) and ${targetExpr} == ${vLit}) or (isinstance(${targetExpr}, CanonVariant) and ${targetExpr}.kind == ${vLit}))`,
          bindings: new Map(),
        };
      }
      return { cond: 'False', bindings: new Map() };
    }
    case 'any_of': {
      const subs = pat.items.map(item => compilePyPattern(item, targetExpr, ctx));
      const bindings: BindingMap = new Map();
      for (const [bn, bInfo] of subs[0]?.bindings ?? []) {
        let exprCode = subs[subs.length - 1]!.bindings.get(bn)!.expr;
        for (let i = subs.length - 2; i >= 0; i--) exprCode = `(${subs[i]!.bindings.get(bn)!.expr} if (${subs[i]!.cond}) else ${exprCode})`;
        bindings.set(bn, { expr: exprCode, type: bInfo.type });
      }
      return { cond: `(${subs.map(r => r.cond).join(' or ')})`, bindings };
    }
  }
}
