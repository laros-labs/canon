/**
 * Rust builtin call emitters (`len`, `contains`, `abs`, `min`, `max`, string/set/map/list/interval ops).
 */

import { typeKey } from '../../../core/ir/name-tables.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { nextTmp, rsPascalName, rsSnakeName, rsStrLit, useRuntime, type RsCompileContext } from './context.ts';
import { entityTableExpr } from './expr-collections.ts';
import {
  emitEmptyMapExpr,
  emitOwnedRustExpr,
  isConcreteRsType,
  isUnconstrainedEmptyCollection,
  isUnconstrainedMapEmpty,
} from './expr-ownership.ts';
import { rsType } from './types-state.ts';

function emptyTypedExpr(kind: 'map' | 'set' | 'vec'): string {
  if (kind === 'map') return 'BTreeMap::<(), ()>::new()';
  if (kind === 'set') return 'BTreeSet::<()>::new()';
  return 'Vec::<((), ())>::new()';
}

function roundingModeExpr(exprCode: string, ctx: RsCompileContext): string {
  useRuntime(ctx, 'CanonRoundingMode');
  return `match (${exprCode}).ordinal() { 1 => CanonRoundingMode::HalfUp, 2 => CanonRoundingMode::HalfDown, 3 => CanonRoundingMode::Floor, 4 => CanonRoundingMode::Ceil, 5 => CanonRoundingMode::Trunc, _ => CanonRoundingMode::HalfEven }`;
}

function latticeBoundsExpr(kind: 'BOTTOM' | 'TOP', arg0: IrExpr | undefined, ctx: RsCompileContext): string | undefined {
  if (!arg0) return undefined;
  const u = unwrapType(arg0.type);
  if (u.kind === 'lattice') {
    const rsName = ctx.rsNameByKey.get(typeKey(u.area, u.name)) ?? rsPascalName(u.name);
    return `${rsName}::${kind}`;
  }
  if (arg0.kind === 'type_ref') {
    const rsName = ctx.rsNameByKey.get(typeKey(arg0.area, arg0.name)) ?? rsPascalName(arg0.name);
    return `${rsName}::${kind}`;
  }
  return undefined;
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
  const owned = (i: number) => emitOwnedRustExpr(args[i]!, emit, ctx);
  switch (name) {
    case 'len': {
      const emp = isUnconstrainedEmptyCollection(args[0]!);
      if (emp !== undefined) return `(${emptyTypedExpr(emp)}.len() as ${ctx.intType})`;
      const argU = unwrapType(args[0]!.type);
      if (argU.kind === 'string' || (argU.kind === 'refined' && argU.base === 'string') || argU.kind === 'atom' || argU.kind === 'entity') {
        return `((${a(0)}).chars().count() as ${ctx.intType})`;
      }
      return `((${a(0)}).len() as ${ctx.intType})`;
    }
    case 'count':
    case 'size': {
      const emp = isUnconstrainedEmptyCollection(args[0]!);
      if (emp !== undefined) return `(${emptyTypedExpr(emp)}.len() as ${ctx.intType})`;
      return `((${a(0)}).len() as ${ctx.intType})`;
    }
    case 'is_empty': {
      const emp = isUnconstrainedEmptyCollection(args[0]!);
      if (emp !== undefined) return `${emptyTypedExpr(emp)}.is_empty()`;
      return `(${a(0)}).is_empty()`;
    }
    case 'abs':
      return `(${a(0)}).abs()`;
    case 'min':
      return `std::cmp::min(${a(0)}, ${a(1)})`;
    case 'max':
      return `std::cmp::max(${a(0)}, ${a(1)})`;
    case 'contains':
      return `(${a(0)}).contains(&(${a(1)}))`;
    case 'has':
      return unwrapType(args[0]!.type).kind === 'map'
        ? `(${a(0)}).contains_key(&(${a(1)}))`
        : `(${a(0)}).contains(&(${a(1)}))`;
    case 'starts_with':
      return `(${a(0)}).starts_with((${a(1)}).as_str())`;
    case 'ends_with':
      return `(${a(0)}).ends_with((${a(1)}).as_str())`;
    case 'lower_ascii':
    case 'to_lower':
      return `(${a(0)}).to_ascii_lowercase()`;
    case 'upper_ascii':
    case 'to_upper':
      return `(${a(0)}).to_ascii_uppercase()`;
    case 'trim':
      return `(${a(0)}).trim().to_string()`;
    case 'concat': {
      const lEmpty = isUnconstrainedEmptyCollection(args[0]!) === 'vec';
      const rEmpty = isUnconstrainedEmptyCollection(args[1]!) === 'vec';
      if (lEmpty && rEmpty) {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'list' && isConcreteRsType(resU.elem)
          ? `Vec::<${rsType(resU.elem, ctx)}>::new()`
          : 'Vec::new()';
      }
      if (lEmpty) return owned(1);
      if (rEmpty) return owned(0);
      const tmp = nextTmp(ctx, '_vec');
      return `{ let mut ${tmp} = (${a(0)}).clone(); ${tmp}.extend((${a(1)}).iter().cloned()); ${tmp} }`;
    }
    case 'concat_str':
      return `format!("{}{}", ${a(0)}, ${a(1)})`;
    case 'to_string':
      return `format!("{}", ${a(0)})`;
    case 'some':
      return `Some(${owned(0)})`;
    case 'none': {
      const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
      if (resU?.kind === 'option' && isConcreteRsType(resU.elem)) {
        return `Option::<${rsType(resU.elem, ctx)}>::None`;
      }
      return 'None';
    }
    case 'ok':
      return `Ok(${owned(0)})`;
    case 'err':
      return `Err(${owned(0)})`;
    case 'is_ok':
      return `(${a(0)}).is_ok()`;
    case 'is_err':
      return `(${a(0)}).is_err()`;
    case '__unwrap_some':
      return `(${a(0)}).clone().expect(${rsStrLit('__unwrap_some expects non-none Option')})`;
    case 'not':
      return `(!(${a(0)}))`;
    case 'map_empty':
      return emitEmptyMapExpr(resultType, rsType, ctx);
    case 'get':
      return `(${a(0)}).get(&(${a(1)})).cloned()`;
    case 'put': {
      const tmp = nextTmp(ctx, '_map');
      return `{ let mut ${tmp} = (${a(0)}).clone(); ${tmp}.insert(${owned(1)}, ${owned(2)}); ${tmp} }`;
    }
    case 'remove': {
      const tmp = nextTmp(ctx, '_map');
      return `{ let mut ${tmp} = (${a(0)}).clone(); ${tmp}.remove(&(${a(1)})); ${tmp} }`;
    }
    case 'keys':
    case 'values': {
      if (isUnconstrainedMapEmpty(args[0]!)) {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'set' && isConcreteRsType(resU.elem)
          ? `BTreeSet::<${rsType(resU.elem, ctx)}>::new()`
          : 'BTreeSet::new()';
      }
      const method = name === 'keys' ? 'keys' : 'values';
      return `(${a(0)}).${method}().cloned().collect::<BTreeSet<_>>()`;
    }
    case 'entries':
      if (isUnconstrainedMapEmpty(args[0]!)) {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        const elemU = resU?.kind === 'list' ? unwrapType(resU.elem) : undefined;
        if (elemU?.kind === 'tuple' && elemU.elems.length === 2 && isConcreteRsType(elemU.elems[0]!) && isConcreteRsType(elemU.elems[1]!)) {
          return `Vec::<(${rsType(elemU.elems[0]!, ctx)}, ${rsType(elemU.elems[1]!, ctx)})>::new()`;
        }
        return 'Vec::new()';
      }
      return `(${a(0)}).iter().map(|(_k, _v)| (_k.clone(), _v.clone())).collect::<Vec<_>>()`;
    case 'union':
      return `(${a(0)}).union(&(${a(1)})).cloned().collect::<BTreeSet<_>>()`;
    case 'intersect':
      return `(${a(0)}).intersection(&(${a(1)})).cloned().collect::<BTreeSet<_>>()`;
    case 'diff':
      return `(${a(0)}).difference(&(${a(1)})).cloned().collect::<BTreeSet<_>>()`;
    case 'subset_of':
      return `(${a(0)}).is_subset(&(${a(1)}))`;
    case 'disjoint':
      return `(${a(0)}).is_disjoint(&(${a(1)}))`;
    case 'union_all': {
      if (isUnconstrainedEmptyCollection(args[0]!) !== undefined) {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'set' && isConcreteRsType(resU.elem)
          ? `BTreeSet::<${rsType(resU.elem, ctx)}>::new()`
          : 'BTreeSet::new()';
      }
      return `(${a(0)}).iter().flat_map(|_s| _s.iter().cloned()).collect::<BTreeSet<_>>()`;
    }
    case 'nth': {
      if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'option' && isConcreteRsType(resU.elem)
          ? `Option::<${rsType(resU.elem, ctx)}>::None`
          : 'None';
      }
      const idx = nextTmp(ctx, '_idx');
      return `{ let ${idx} = (${a(1)}); if ${idx} < 0 { None } else { (${a(0)}).get(${idx} as usize).cloned() } }`;
    }
    case 'slice': {
      if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'list' && isConcreteRsType(resU.elem)
          ? `Vec::<${rsType(resU.elem, ctx)}>::new()`
          : 'Vec::new()';
      }
      const xs = nextTmp(ctx, '_xs');
      const s = nextTmp(ctx, '_s');
      const e = nextTmp(ctx, '_e');
      return `{ let ${xs} = &(${a(0)}); let ${s} = ((${a(1)}).max(0) as usize).min(${xs}.len()); let ${e} = ((${a(2)}).max(0) as usize).min(${xs}.len()); if ${s} >= ${e} { Vec::new() } else { ${xs}[${s}..${e}].to_vec() } }`;
    }
    case 'flatten': {
      if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'list' && isConcreteRsType(resU.elem)
          ? `Vec::<${rsType(resU.elem, ctx)}>::new()`
          : 'Vec::new()';
      }
      return `(${a(0)}).iter().flat_map(|_x| _x.iter().cloned()).collect::<Vec<_>>()`;
    }
    case 'bottom':
      return latticeBoundsExpr('BOTTOM', args[0], ctx);
    case 'top':
      return latticeBoundsExpr('TOP', args[0], ctx);
    case 'fst':
      return `(${a(0)}).0.clone()`;
    case 'snd':
      return `(${a(0)}).1.clone()`;
    case 'interval':
    case 'interval_of':
      useRuntime(ctx, 'CanonInterval');
      return `CanonInterval::new(${owned(0)}, ${owned(1)}).expect(${rsStrLit('invalid interval')})`;
    case 'interval_is_empty': {
      useRuntime(ctx, 'CanonInterval');
      const iv = nextTmp(ctx, '_i');
      return `{ let ${iv} = &(${a(0)}); ${iv}.lo == ${iv}.hi }`;
    }
    case 'interval_overlaps': {
      useRuntime(ctx, 'CanonInterval');
      const ia = nextTmp(ctx, '_a');
      const ib = nextTmp(ctx, '_b');
      return `{ let ${ia} = &(${a(0)}); let ${ib} = &(${a(1)}); ${ia}.lo != ${ia}.hi && ${ib}.lo != ${ib}.hi && ${ia}.lo < ${ib}.hi && ${ib}.lo < ${ia}.hi }`;
    }
    case 'interval_contains_elem': {
      useRuntime(ctx, 'CanonInterval');
      const iv = nextTmp(ctx, '_i');
      const x = nextTmp(ctx, '_x');
      return `{ let ${iv} = &(${a(0)}); let ${x} = ${owned(1)}; ${iv}.lo <= ${x} && ${x} < ${iv}.hi }`;
    }
    case 'interval_contains': {
      useRuntime(ctx, 'CanonInterval');
      const io = nextTmp(ctx, '_o');
      const ii = nextTmp(ctx, '_i');
      return `{ let ${io} = &(${a(0)}); let ${ii} = &(${a(1)}); ${io}.lo <= ${ii}.lo && ${ii}.hi <= ${io}.hi }`;
    }
    case 'interval_adjacent': {
      useRuntime(ctx, 'CanonInterval');
      const ia = nextTmp(ctx, '_a');
      const ib = nextTmp(ctx, '_b');
      return `{ let ${ia} = &(${a(0)}); let ${ib} = &(${a(1)}); ${ia}.adjacent(${ib}) }`;
    }
    case 'interval_intersect': {
      useRuntime(ctx, 'CanonInterval');
      const ia = nextTmp(ctx, '_a');
      const ib = nextTmp(ctx, '_b');
      const lo = nextTmp(ctx, '_lo');
      const hi = nextTmp(ctx, '_hi');
      return `{ let ${ia} = &(${a(0)}); let ${ib} = &(${a(1)}); let ${lo} = ${ia}.lo.clone().max(${ib}.lo.clone()); let ${hi} = ${ia}.hi.clone().min(${ib}.hi.clone()); if ${lo} < ${hi} { Some(CanonInterval::new(${lo}, ${hi}).unwrap()) } else { None } }`;
    }
    case 'interval_span': {
      useRuntime(ctx, 'CanonInterval');
      const iv = nextTmp(ctx, '_i');
      const argU = unwrapType(args[0]!.type);
      const elemU = argU.kind === 'interval' ? unwrapType(argU.elem) : undefined;
      if (elemU?.kind === 'timestamp') {
        useRuntime(ctx, 'CanonDuration');
        return `{ let ${iv} = &(${a(0)}); CanonDuration { total_millis: (${iv}.hi.epoch_nanos - ${iv}.lo.epoch_nanos).div_euclid(1_000_000) } }`;
      }
      if (elemU?.kind === 'decimal') {
        useRuntime(ctx, 'CanonDecimal');
        return `{ let ${iv} = &(${a(0)}); ${iv}.hi.clone().sub_dec(${iv}.lo.clone(), ${elemU.precision}u8, ${elemU.scale}u8).unwrap() }`;
      }
      return `{ let ${iv} = &(${a(0)}); ${iv}.hi.clone() - ${iv}.lo.clone() }`;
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
    case 'live':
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
        if (tbl !== undefined) return `${tbl}.get(&(${a(1)})).map(|_| (${a(1)}).clone())`;
      }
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
    case 'abs_decimal': {
      useRuntime(ctx, 'CanonDecimal');
      const d = nextTmp(ctx, '_d');
      return `{ let ${d} = (${a(0)}).clone(); CanonDecimal::new(${d}.mantissa.abs(), ${d}.scale).unwrap() }`;
    }
    case 'round_decimal':
      useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
      return `(${a(0)}).round_to((${a(1)}) as u8, ${roundingModeExpr(a(2), ctx)}).unwrap()`;
    case 'div_decimal': {
      const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
      const prec = resU?.kind === 'decimal' ? resU.precision : 38;
      useRuntime(ctx, 'CanonDecimal', 'CanonRoundingMode');
      return `(${a(0)}).div_dec(${owned(1)}, ${prec}u8, (${a(2)}) as u8, ${roundingModeExpr(a(3), ctx)}).unwrap()`;
    }
    case 'list_take': {
      if (isUnconstrainedEmptyCollection(args[0]!) === 'vec') {
        const resU = resultType !== undefined ? unwrapType(resultType) : undefined;
        return resU?.kind === 'list' && isConcreteRsType(resU.elem)
          ? `Vec::<${rsType(resU.elem, ctx)}>::new()`
          : 'Vec::new()';
      }
      return `(${a(0)}).iter().cloned().take((${a(1)}).max(0) as usize).collect::<Vec<_>>()`;
    }
    case 'bytes_empty':
      return 'Vec::<u8>::new()';
    case 'byte_len':
      return `((${a(0)}).len() as ${ctx.intType})`;
    case 'bytes_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_from_hex(&(${a(0)})).expect(${rsStrLit('invalid hex literal')})`;
    case 'bytes_from_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_from_hex(&(${a(0)}))`;
    case 'bytes_to_hex':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_to_hex(&(${a(0)}))`;
    case 'bytes_concat':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_concat(&(${a(0)}), &(${a(1)}))`;
    case 'bytes_slice':
      useRuntime(ctx, 'CanonBytes');
      return `bytes_slice(&(${a(0)}), (${a(1)}) as i64, (${a(2)}) as i64)`;
    case 'declassify':
      return owned(0);
    default:
      return undefined;
  }
}
