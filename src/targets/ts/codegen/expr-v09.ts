/**
 * Codegen compilers for Canon v0.9 expressions & builtins:
 * - `decimal` literals (builtin bigint vs metior `Dec`)
 * - `combinator` IR nodes (14 `list_*` combinators + stable `sortKeys` with `asc`/`desc` tuples)
 * - `list_take`, decimal builtins, interval builtins, `sum` on `Decimal`
 * - Ghost entity field stripping helper for production `ts-app` / `ts-zod` outputs
 */

import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrCombinatorExpr, IrDecimalExpr, IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { cloneCompileCtx, compareFnExprForType, hasIdentUsage, type CompileContext } from './context.ts';
import { PREC_LOWEST, type CompileExprFn } from './expr-binary.ts';
import { resolveTypeNameTS, vName } from './names.ts';

/** Returns `true` when `t` resolves to `Decimal(P, S)` (unwrapping refined aliases). */
export function isDecimalSemType(t: SemType): boolean {
  return unwrapType(t).kind === 'decimal';
}

/** Returns `true` when `t` resolves to `Interval<T>` (unwrapping refined aliases). */
export function isIntervalSemType(t: SemType): boolean {
  return unwrapType(t).kind === 'interval';
}

/** Extracts the decimal scale from `t`, or `0` if unavailable. */
export function decimalScaleOf(t: SemType): number {
  const u = unwrapType(t);
  return u.kind === 'decimal' ? u.scale : 0;
}

/** Compiles a lowered `decimal` literal IR expression into TS code. */
export function compileDecimalLiteralExpr(expr: IrDecimalExpr, ctx: CompileContext): string {
  if (ctx.decimalRuntime === 'metior') {
    return `parseCanonDecimalLiteral(${JSON.stringify(expr.raw)})`;
  }
  const norm = expr.mantissa === 0n ? '0n' : `${expr.mantissa}n`;
  return `makeCanonDecimal(${norm}, ${expr.scale})`;
}

/** Compiles a lowered `combinator` IR node (`list_map`, ..., `list_max_by`). */
export function compileCombinatorExpr(
  expr: IrCombinatorExpr,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
): string {
  const listCode = compileExpr(expr.list, ctx, PREC_LOWEST);
  const itemVar = vName(expr.itemParam);
  const itemTs = resolveTypeNameTS(expr.elemType, ctx);
  const subVars = new Map(ctx.vars);
  subVars.set(expr.itemParam, itemVar);
  const subTypes = new Map(ctx.varTypes);
  subTypes.set(expr.itemParam, expr.elemType);
  const itemCtx = cloneCompileCtx(ctx, { vars: subVars, varTypes: subTypes });
  const bodyCode = compileExpr(expr.body, itemCtx, PREC_LOWEST);
  const voidItem = hasIdentUsage(bodyCode, itemVar) ? '' : `void ${itemVar}; `;
  const itemLambda = `(${itemVar}: ${itemTs}) => { ${voidItem}return ${bodyCode}; }`;

  switch (expr.combinator) {
    case 'list_map':
      return `list_map(${listCode}, ${itemLambda})`;
    case 'list_filter':
      return `list_filter(${listCode}, ${itemLambda})`;
    case 'list_flat_map':
      return `list_flat_map(${listCode}, ${itemLambda})`;
    case 'list_fold': {
      const initCode = compileExpr(expr.init!, ctx, PREC_LOWEST);
      const accName = expr.accParam!;
      const accVar = vName(accName);
      const accT = expr.accType ?? expr.type;
      const accTs = resolveTypeNameTS(accT, ctx);
      const fVars = new Map(ctx.vars);
      fVars.set(accName, accVar);
      fVars.set(expr.itemParam, itemVar);
      const fTypes = new Map(ctx.varTypes);
      fTypes.set(accName, accT);
      fTypes.set(expr.itemParam, expr.elemType);
      const foldBody = compileExpr(expr.body, cloneCompileCtx(ctx, { vars: fVars, varTypes: fTypes }), PREC_LOWEST);
      const voidA = hasIdentUsage(foldBody, accVar) ? '' : `void ${accVar}; `;
      const voidI = hasIdentUsage(foldBody, itemVar) ? '' : `void ${itemVar}; `;
      return `list_fold<${itemTs}, ${accTs}>(${listCode}, ${initCode}, (${accVar}: ${accTs}, ${itemVar}: ${itemTs}): ${accTs} => { ${voidA}${voidI}return ${foldBody}; })`;
    }
    case 'list_any':
      return `list_any(${listCode}, ${itemLambda})`;
    case 'list_all':
      return `list_all(${listCode}, ${itemLambda})`;
    case 'list_count':
      return `list_count(${listCode}, ${itemLambda})`;
    case 'list_find': {
      const resU = unwrapType(expr.type);
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      const raw = `list_find(${listCode}, ${itemLambda})`;
      return boxed ? `((_f) => _f === null ? canonNone<${itemTs}>() : canonSome(_f))(${raw})` : raw;
    }
    case 'list_partition':
      return `list_partition(${listCode}, ${itemLambda})`;
    case 'list_dedup_by': {
      const keyT = expr.keyType ?? expr.body.type;
      const keyCmp = compareFnExprForType(keyT, ctx);
      return `list_dedup_by(${listCode}, ${itemLambda}, (_a, _b) => (${keyCmp})(_a, _b) === 0)`;
    }
    case 'list_group_by': {
      const keyT = expr.keyType ?? expr.body.type;
      const keyCmp = compareFnExprForType(keyT, ctx);
      return `list_group_by(${listCode}, ${itemLambda}, ${keyCmp})`;
    }
    case 'list_sort_by': {
      const keys =
        expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? expr.body.type, span: expr.span }];
      const keyChecks = keys.map((sk, idx) => {
        const kCodeA = compileExpr(sk.expr, cloneCompileCtx(ctx, { vars: new Map(ctx.vars).set(expr.itemParam, '_sa'), varTypes: new Map(ctx.varTypes).set(expr.itemParam, expr.elemType) }), PREC_LOWEST);
        const kCodeB = compileExpr(sk.expr, cloneCompileCtx(ctx, { vars: new Map(ctx.vars).set(expr.itemParam, '_sb'), varTypes: new Map(ctx.varTypes).set(expr.itemParam, expr.elemType) }), PREC_LOWEST);
        const cmpFn = compareFnExprForType(sk.keyType, ctx);
        const signed = sk.direction === 'desc' ? `-_c${idx}` : `_c${idx}`;
        return `{ const _c${idx} = (${cmpFn})(${kCodeA}, ${kCodeB}); if (_c${idx} !== 0) return ${signed}; }`;
      });
      const usesA = keyChecks.some(c => hasIdentUsage(c, '_sa'));
      const usesB = keyChecks.some(c => hasIdentUsage(c, '_sb'));
      const voids = `${usesA ? '' : 'void _sa; '}${usesB ? '' : 'void _sb; '}`;
      return `list_sort_by(${listCode}, (_sa: ${itemTs}, _sb: ${itemTs}): number => { ${voids}${keyChecks.join(' ')} return 0; })`;
    }
    case 'list_min_by':
    case 'list_max_by': {
      const keyT = expr.keyType ?? expr.body.type;
      const keyCmp = compareFnExprForType(keyT, ctx);
      const resU = unwrapType(expr.type);
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      const raw = `${expr.combinator}(${listCode}, ${itemLambda}, ${keyCmp})`;
      return boxed ? `((_m) => _m === null ? canonNone<${itemTs}>() : canonSome(_m))(${raw})` : raw;
    }
  }
}

/** Compiles Canon v0.9 builtin calls; returns `undefined` if unhandled. */
export function compileV09BuiltinCall(
  name: string,
  args: readonly IrExpr[],
  resultType: SemType,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
): string | undefined {
  const resU = unwrapType(resultType);
  switch (name) {
    case 'list_take':
      return `list_take(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'div_decimal':
      return `divCanonDecimal(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, Number(${compileExpr(args[2]!, ctx, PREC_LOWEST)}), ${compileExpr(args[3]!, ctx, PREC_LOWEST)} as CanonRoundingMode)`;
    case 'round_decimal':
      return `roundCanonDecimal(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, Number(${compileExpr(args[1]!, ctx, PREC_LOWEST)}), ${compileExpr(args[2]!, ctx, PREC_LOWEST)} as CanonRoundingMode)`;
    case 'fit_decimal':
      return `fitCanonDecimal(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, Number(${compileExpr(args[1]!, ctx, PREC_LOWEST)}), Number(${compileExpr(args[2]!, ctx, PREC_LOWEST)}))`;
    case 'decimal_from_int':
      return `decimalFromInt(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, Number(${compileExpr(args[1]!, ctx, PREC_LOWEST)}))`;
    case 'abs_decimal':
      return `absCanonDecimal(${compileExpr(args[0]!, ctx, PREC_LOWEST)})`;
    case 'interval_of': {
      const elT = resU.kind === 'interval' ? resU.elem : args[0]!.type;
      return `intervalOf(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elT, ctx)})`;
    }
    case 'interval_is_empty': {
      const iT = unwrapType(args[0]!.type);
      const elT = iT.kind === 'interval' ? iT.elem : { kind: 'error' as const };
      return `intervalIsEmpty(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elT, ctx)})`;
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent': {
      const iT = unwrapType(args[0]!.type);
      const elT = iT.kind === 'interval' ? iT.elem : { kind: 'error' as const };
      const fn =
        name === 'interval_overlaps'
          ? 'intervalOverlaps'
          : name === 'interval_contains'
            ? 'intervalContains'
            : 'intervalAdjacent';
      return `${fn}(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elT, ctx)})`;
    }
    case 'interval_contains_elem': {
      const iT = unwrapType(args[0]!.type);
      const elT = iT.kind === 'interval' ? iT.elem : args[1]!.type;
      return `intervalContainsElem(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elT, ctx)})`;
    }
    case 'interval_intersect': {
      const iT = unwrapType(args[0]!.type);
      const elT = iT.kind === 'interval' ? iT.elem : { kind: 'error' as const };
      const raw = `intervalIntersect(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elT, ctx)})`;
      const boxed = resU.kind === 'option' && needsBoxedOption(resU.elem);
      return boxed
        ? `((_iv) => _iv === null ? canonNone<${resolveTypeNameTS(resU.elem, ctx)}>() : canonSome(_iv))(${raw})`
        : raw;
    }
    case 'interval_span': {
      const iT = unwrapType(args[0]!.type);
      const eu = iT.kind === 'interval' ? unwrapType(iT.elem) : undefined;
      const arg = compileExpr(args[0]!, ctx, PREC_LOWEST);
      if (eu?.kind === 'decimal') return `intervalSpanDecimal(${arg})`;
      if (eu?.kind === 'timestamp') return `intervalSpanTimestamp(${arg})`;
      return `intervalSpanInt(${arg})`;
    }
    default:
      return undefined;
  }
}

/** Returns entity fields excluding ghost fields when `stripGhost` is enabled. */
export function visibleEntityFields<F extends { readonly isGhost?: boolean }>(
  fields: ReadonlyMap<string, F>,
  stripGhost: boolean,
): ReadonlyMap<string, F> {
  if (!stripGhost) return fields;
  const out = new Map<string, F>();
  for (const [k, v] of fields) {
    if (!v.isGhost) out.set(k, v);
  }
  return out;
}
