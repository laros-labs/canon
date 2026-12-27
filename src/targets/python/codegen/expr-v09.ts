import { formatDecimal } from '../../../core/eval/decimal.ts';
import type { IrCombinatorExpr, IrDecimalExpr, IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { clonePyCtx, pyCompareFnExprForType, pyVar, type PyCompileContext } from './context.ts';
import { optionIsBoxed } from './expr-builtins.ts';

function subCtxWith(
  ctx: PyCompileContext,
  bindings: readonly (readonly [string, SemType])[],
): { readonly params: readonly string[]; readonly subCtx: PyCompileContext } {
  const vars = new Map(ctx.vars);
  const varTypes = new Map(ctx.varTypes);
  const params: string[] = [];
  for (const [name, ty] of bindings) {
    const vn = pyVar(name);
    vars.set(name, vn);
    varTypes.set(name, ty);
    params.push(vn);
  }
  return { params, subCtx: clonePyCtx(ctx, { vars, varTypes }) };
}

/** Compiles an `IrDecimalExpr` into an exact Python `Decimal` literal preserving lowered scale. */
export function compilePyDecimalLit(expr: IrDecimalExpr): string {
  const formatted = formatDecimal({ kind: 'decimal', mantissa: expr.mantissa, scale: expr.scale });
  return `_Decimal(${JSON.stringify(formatted)})`;
}

/** Compiles an `IrCombinatorExpr` (all 14 combinators) into a Python expression calling runtime helpers. */
export function compilePyCombinatorExpr(
  expr: IrCombinatorExpr,
  ctx: PyCompileContext,
  compileExpr: (e: IrExpr, c: PyCompileContext) => string,
): string {
  const xsCode = compileExpr(expr.list, ctx);
  if (expr.combinator === 'list_fold') {
    const initCode = compileExpr(expr.init!, ctx);
    const accName = expr.accParam ?? '_acc';
    const accType = expr.accType ?? expr.init?.type ?? { kind: 'error' as const };
    const { params, subCtx } = subCtxWith(ctx, [
      [accName, accType],
      [expr.itemParam, expr.elemType],
    ]);
    return `list_fold(${xsCode}, ${initCode}, lambda ${params[0]}, ${params[1]}: ${compileExpr(expr.body, subCtx)})`;
  }

  const { params, subCtx } = subCtxWith(ctx, [[expr.itemParam, expr.elemType]]);
  const itemVar = params[0]!;
  if (expr.combinator === 'list_sort_by') {
    const sortKeys = expr.sortKeys ?? [
      { direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? { kind: 'error' as const }, span: expr.span },
    ];
    const specs = sortKeys.map(sk => {
      const keyBody = compileExpr(sk.expr, subCtx);
      const cmpExpr = pyCompareFnExprForType(sk.keyType, ctx);
      return `(lambda ${itemVar}: ${keyBody}, ${JSON.stringify(sk.direction)}, ${cmpExpr})`;
    });
    return `list_sort_by(${xsCode}, (${specs.join(', ')}${specs.length === 1 ? ',' : ''}))`;
  }

  const lam = `lambda ${itemVar}: ${compileExpr(expr.body, subCtx)}`;
  switch (expr.combinator) {
    case 'list_map':
      return `list_map(${xsCode}, ${lam})`;
    case 'list_filter':
      return `list_filter(${xsCode}, ${lam})`;
    case 'list_flat_map':
      return `list_flat_map(${xsCode}, ${lam})`;
    case 'list_any':
      return `list_any(${xsCode}, ${lam})`;
    case 'list_all':
      return `list_all(${xsCode}, ${lam})`;
    case 'list_count':
      return `list_count(${xsCode}, ${lam})`;
    case 'list_find':
      return `list_find(${xsCode}, ${lam}, ${optionIsBoxed(expr.type, expr.list) ? 'True' : 'False'})`;
    case 'list_partition':
      return `list_partition(${xsCode}, ${lam})`;
    case 'list_dedup_by':
      return `list_dedup_by(${xsCode}, ${lam})`;
    case 'list_group_by': {
      const keyT = expr.keyType ?? expr.body.type;
      return `list_group_by(${xsCode}, ${lam}, ${pyCompareFnExprForType(keyT, ctx)})`;
    }
    case 'list_min_by': {
      const keyT = expr.keyType ?? expr.body.type;
      return `list_min_by(${xsCode}, ${lam}, ${pyCompareFnExprForType(keyT, ctx)}, ${optionIsBoxed(expr.type, expr.list) ? 'True' : 'False'})`;
    }
    case 'list_max_by': {
      const keyT = expr.keyType ?? expr.body.type;
      return `list_max_by(${xsCode}, ${lam}, ${pyCompareFnExprForType(keyT, ctx)}, ${optionIsBoxed(expr.type, expr.list) ? 'True' : 'False'})`;
    }
  }
}

/** Compiles Canon 0.9 builtin calls (Decimal, Interval, list_take) or returns `null` if not a v0.9 builtin. */
export function compilePyV09Builtin(
  name: string,
  args: readonly IrExpr[],
  ctx: PyCompileContext,
  compileExpr: (e: IrExpr, c: PyCompileContext) => string,
): string | null {
  switch (name) {
    case 'list_take':
      return `list_take(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'round_decimal':
      return `_canon_round_decimal(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)})`;
    case 'div_decimal':
      return `_canon_div_decimal(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)}, ${compileExpr(args[3]!, ctx)})`;
    case 'fit_decimal':
      return `_canon_fit_decimal(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)})`;
    case 'decimal_from_int':
      return `_canon_decimal_from_int(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'abs_decimal':
      return `_canon_abs_decimal(${compileExpr(args[0]!, ctx)})`;
    case 'interval_of': {
      const cmp = pyCompareFnExprForType(args[0]!.type, ctx);
      return `interval_of(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${cmp})`;
    }
    case 'interval_is_empty': {
      const iu = unwrapType(args[0]!.type);
      const cmp = iu.kind === 'interval' ? pyCompareFnExprForType(iu.elem, ctx) : 'canon_compare';
      return `interval_is_empty(${compileExpr(args[0]!, ctx)}, ${cmp})`;
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent':
    case 'interval_intersect': {
      const iu = unwrapType(args[0]!.type);
      const cmp = iu.kind === 'interval' ? pyCompareFnExprForType(iu.elem, ctx) : 'canon_compare';
      return `${name}(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${cmp})`;
    }
    case 'interval_contains_elem': {
      const iu = unwrapType(args[0]!.type);
      const cmp = iu.kind === 'interval' ? pyCompareFnExprForType(iu.elem, ctx) : 'canon_compare';
      return `interval_contains_elem(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${cmp})`;
    }
    case 'interval_span':
      return `interval_span(${compileExpr(args[0]!, ctx)})`;
    case 'bytes_hex':
      return `_canon_bytes_hex(${compileExpr(args[0]!, ctx)})`;
    case 'bytes_from_hex':
      return `_canon_bytes_from_hex(${compileExpr(args[0]!, ctx)})`;
    case 'bytes_to_hex':
      return `_canon_bytes_to_hex(${compileExpr(args[0]!, ctx)})`;
    case 'bytes_empty':
      return '_canon_bytes_empty()';
    case 'byte_len':
      return `len(${compileExpr(args[0]!, ctx)})`;
    case 'bytes_concat':
      return `_canon_bytes_concat(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'bytes_slice':
      return `_canon_bytes_slice(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)})`;
    case 'declassify':
      return compileExpr(args[0]!, ctx);
    default:
      return null;
  }
}
