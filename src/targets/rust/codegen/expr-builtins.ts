/**
 * Rust builtin call emitters (`len`, `contains`, `abs`, `min`, `max`, string/set/map ops).
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { entityTableExpr } from './expr-collections.ts';

function roundingModeExpr(exprCode: string, ctx: RsCompileContext): string {
  useRuntime(ctx, 'CanonRoundingMode');
  return `match ${exprCode}.ordinal() { 1 => CanonRoundingMode::HalfUp, 2 => CanonRoundingMode::HalfDown, 3 => CanonRoundingMode::Floor, 4 => CanonRoundingMode::Ceil, 5 => CanonRoundingMode::Trunc, _ => CanonRoundingMode::HalfEven }`;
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
    case 'some': {
      const v = a(0);
      return `Some(${args[0]?.kind === 'local' ? `${v}.clone()` : v})`;
    }
    case 'none':
      return 'None';
    case 'ok': {
      const v = a(0);
      return `Ok(${args[0]?.kind === 'local' ? `${v}.clone()` : v})`;
    }
    case 'err': {
      const v = a(0);
      return `Err(${args[0]?.kind === 'local' ? `${v}.clone()` : v})`;
    }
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
    case 'interval_of':
      useRuntime(ctx, 'CanonInterval');
      return `CanonInterval::new(${a(0)}, ${a(1)}).expect(${rsStrLit('invalid interval')})`;
    case 'interval_is_empty':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _i = ${a(0)}; _i.lo == _i.hi }`;
    case 'interval_overlaps':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _a = ${a(0)}; let _b = ${a(1)}; _a.lo != _a.hi && _b.lo != _b.hi && _a.lo < _b.hi && _b.lo < _a.hi }`;
    case 'interval_contains_elem':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _i = ${a(0)}; let _x = ${a(1)}; _i.lo <= _x && _x < _i.hi }`;
    case 'interval_contains':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _o = ${a(0)}; let _i = ${a(1)}; _o.lo <= _i.lo && _i.hi <= _o.hi }`;
    case 'interval_adjacent':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _a = ${a(0)}; let _b = ${a(1)}; _a.adjacent(&_b) }`;
    case 'interval_intersect':
      useRuntime(ctx, 'CanonInterval');
      return `{ let _a = ${a(0)}; let _b = ${a(1)}; let _lo = _a.lo.max(_b.lo); let _hi = _a.hi.min(_b.hi); if _lo < _hi { Some(CanonInterval::new(_lo, _hi).unwrap()) } else { None } }`;
    case 'interval_span': {
      useRuntime(ctx, 'CanonInterval');
      const argU = unwrapType(args[0]!.type);
      const elemU = argU.kind === 'interval' ? unwrapType(argU.elem) : undefined;
      if (elemU?.kind === 'timestamp') {
        useRuntime(ctx, 'CanonDuration');
        return `{ let _i = ${a(0)}; CanonDuration { total_millis: (_i.hi.epoch_nanos - _i.lo.epoch_nanos).div_euclid(1_000_000) } }`;
      }
      if (elemU?.kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        return `{ let _i = ${a(0)}; _i.hi.sub_dec(_i.lo, ${elemU.precision}u8, ${elemU.scale}u8).unwrap() }`;
      }
      return `{ let _i = ${a(0)}; _i.hi - _i.lo }`;
    }
    case 'interval_start':
    case 'lo':
      useRuntime(ctx, 'CanonInterval');
      return `(${a(0)}).lo.clone()`;
    case 'interval_end':
    case 'hi':
      useRuntime(ctx, 'CanonInterval');
      return `(${a(0)}).hi.clone()`;
    case 'timestamp_of':
      useRuntime(ctx, 'CanonTimestamp');
      return `CanonTimestamp::from_epoch_millis((${a(0)}) as i128)`;
    case 'duration_of':
      useRuntime(ctx, 'CanonDuration');
      return `CanonDuration { total_millis: (${a(0)}) as i128 }`;
    case 'ticks_of': {
      const argU = unwrapType(args[0]!.type);
      if (argU.kind === 'timestamp') {
        useRuntime(ctx, 'CanonTimestamp');
        return `((${a(0)}).to_epoch_millis() as ${ctx.intType})`;
      }
      useRuntime(ctx, 'CanonDuration');
      return `((${a(0)}).total_millis as ${ctx.intType})`;
    }
    case 'next_seq': {
      const arg0 = args[0];
      if (arg0 && arg0.kind === 'state_field') {
        const sVar = `_seq_${rsSnakeName(arg0.field)}`;
        return `{ let _s = ${sVar}; ${sVar} += 1; _s }`;
      }
      return undefined;
    }
    case 'scan_all': {
      const arg0 = args[0];
      if (arg0 && arg0.kind === 'type_ref') {
        const tbl = entityTableExpr(arg0.area, arg0.name, ctx);
        if (tbl !== undefined) return `${tbl}.keys().cloned().collect::<BTreeSet<_>>()`;
      }
      return 'BTreeSet::new()';
    }
    case 'is_live': {
      const arg0 = args[0];
      const eu = arg0 ? unwrapType(arg0.type) : undefined;
      if (eu?.kind === 'entity') {
        const tbl = entityTableExpr(eu.area, eu.name, ctx);
        if (tbl !== undefined) return `${tbl}.contains_key(&(${a(0)}))`;
      }
      return 'false';
    }
    case 'lookup_by_key':
    case 'lookup_by_unique': {
      const arg0 = args[0];
      if (arg0 && arg0.kind === 'type_ref') {
        const tbl = entityTableExpr(arg0.area, arg0.name, ctx);
        if (tbl !== undefined) return `${tbl}.get(&(${a(1)})).map(|_| ${a(1)}.clone())`;
      }
      void typeKey;
      return 'None';
    }
    case 'scan_by_index': {
      const arg0 = args[0];
      if (arg0 && arg0.kind === 'type_ref') {
        const tbl = entityTableExpr(arg0.area, arg0.name, ctx);
        if (tbl !== undefined) return `${tbl}.keys().cloned().collect::<Vec<_>>()`;
      }
      return 'Vec::new()';
    }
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
    case 'bytes_empty':
      return 'Vec::<u8>::new()';
    case 'byte_len':
      return `(${a(0)}.len() as ${ctx.intType})`;
    case 'bytes_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_from_hex(&${a(0)}).expect(${rsStrLit('invalid hex literal')})`;
    case 'bytes_from_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_from_hex(&${a(0)})`;
    case 'bytes_to_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_to_hex(&${a(0)})`;
    case 'bytes_concat':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_concat(&${a(0)}, &${a(1)})`;
    case 'bytes_slice':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_slice(&${a(0)}, (${a(1)}) as i64, (${a(2)}) as i64)`;
    case 'declassify':
      return a(0);
    default:
      return undefined;
  }
}
