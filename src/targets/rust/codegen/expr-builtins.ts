/**
 * Rust builtin call emitters (`len`, `contains`, `abs`, `min`, `max`, string/set/map ops).
 */

import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsStrLit, useRuntime, type RsCompileContext } from './context.ts';

function roundingModeExpr(exprCode: string, ctx: RsCompileContext): string {
  useRuntime(ctx, 'CanonRoundingMode');
  return `{ match ${exprCode}.ordinal() { 1 => CanonRoundingMode::HalfUp, 2 => CanonRoundingMode::HalfDown, 3 => CanonRoundingMode::Floor, 4 => CanonRoundingMode::Ceil, 5 => CanonRoundingMode::Trunc, _ => CanonRoundingMode::HalfEven } }`;
}

/** Emits a Rust expression for a Core `builtin` call, or returns `undefined` if unhandled. */
export function emitRustBuiltinCall(
  name: string,
  args: readonly IrExpr[],
  emit: (e: IrExpr, ctx: RsCompileContext) => string,
  ctx: RsCompileContext,
  resultType?: SemType,
): string | undefined {
  const a = (i: number) => emit(args[i]!, ctx);
  switch (name) {
    case 'len':
    case 'count':
    case 'size':
      return `(${a(0)}.len() as ${ctx.intType})`;
    case 'is_empty':
      return `${a(0)}.is_empty()`;
    case 'abs':
      return `${a(0)}.abs()`;
    case 'min':
      return `std::cmp::min(${a(0)}, ${a(1)})`;
    case 'max':
      return `std::cmp::max(${a(0)}, ${a(1)})`;
    case 'contains':
    case 'has':
      return `${a(0)}.contains(&${a(1)})`;
    case 'starts_with':
      return `${a(0)}.starts_with(${a(1)}.as_str())`;
    case 'ends_with':
      return `${a(0)}.ends_with(${a(1)}.as_str())`;
    case 'to_lower':
      return `${a(0)}.to_lowercase()`;
    case 'to_upper':
      return `${a(0)}.to_uppercase()`;
    case 'trim':
      return `${a(0)}.trim().to_string()`;
    case 'concat':
      return `format!("{}{}", ${a(0)}, ${a(1)})`;
    case 'to_string':
      return `format!("{}", ${a(0)})`;
    case 'some':
      return `Some(${a(0)})`;
    case 'none':
      return 'None';
    case 'ok':
      return `Ok(${a(0)})`;
    case 'err':
      return `Err(${a(0)})`;
    case 'not':
      return `(!${a(0)})`;
    case 'get':
      return `${a(0)}.get(&${a(1)}).cloned()`;
    case 'keys':
      return `${a(0)}.keys().cloned().collect::<BTreeSet<_>>()`;
    case 'values':
      return `${a(0)}.values().cloned().collect::<Vec<_>>()`;
    case 'union':
      return `${a(0)}.union(&${a(1)}).cloned().collect::<BTreeSet<_>>()`;
    case 'intersect':
      return `${a(0)}.intersection(&${a(1)}).cloned().collect::<BTreeSet<_>>()`;
    case 'diff':
      return `${a(0)}.difference(&${a(1)}).cloned().collect::<BTreeSet<_>>()`;
    case 'fst':
      return `${a(0)}.0.clone()`;
    case 'snd':
      return `${a(0)}.1.clone()`;
    case 'interval':
      return `CanonInterval::new(${a(0)}, ${a(1)}).expect(${rsStrLit('invalid interval')})`;
    case 'sum': {
      const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
      if (resU?.kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        return `CanonDecimal::sum_decimal(&(${a(0)}), ${resU.precision}u8, ${resU.scale}u8).unwrap()`;
      }
      return `(${a(0)}).iter().copied().sum::<${ctx.intType}>()`;
    }
    case 'fit_decimal':
      useRuntime(ctx, 'CanonDecimal');
      return `(${a(0)}).checked_precision((${a(1)}) as u8, (${a(2)}) as u8).map_err(|_e| _e.message)`;
    case 'decimal_from_int': {
      const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
      const prec = resU?.kind === 'decimal' ? resU.precision : 38;
      useRuntime(ctx, 'CanonDecimal');
      return `CanonDecimal::from_int((${a(0)}) as i128, ${prec}u8, (${a(1)}) as u8).unwrap()`;
    }
    case 'abs_decimal':
      useRuntime(ctx, 'CanonDecimal');
      return `{ let _d = ${a(0)}; CanonDecimal::new(_d.mantissa.abs(), _d.scale).unwrap() }`;
    case 'round_decimal':
      useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
      return `(${a(0)}).round_to((${a(1)}) as u8, ${roundingModeExpr(a(2), ctx)}).unwrap()`;
    case 'div_decimal': {
      const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
      const prec = resU?.kind === 'decimal' ? resU.precision : 38;
      useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
      return `(${a(0)}).div_dec(${a(1)}, ${prec}u8, (${a(2)}) as u8, ${roundingModeExpr(a(3), ctx)}).unwrap()`;
    }
    case 'list_take':
      return `(${a(0)}).into_iter().take((${a(1)}).max(0) as usize).collect::<Vec<_>>()`;
    default:
      return undefined;
  }
}
