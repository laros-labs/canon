import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { compareFnExprForType, type CompileContext } from './context.ts';
import { PREC_ADD, PREC_LOWEST, PREC_POSTFIX, PREC_UNARY, wrapPrec, type CompileExprFn } from './expr-binary.ts';
import { resolveTypeNameTS, sanitizeIdent, typeKey } from './names.ts';

function optionUnpackType(resultType: SemType, colExpr?: IrExpr): { readonly boxed: boolean } {
  const resU = unwrapType(resultType);
  let elemT = resU.kind === 'option' ? resU.elem : ({ kind: 'never' } as const);
  if (elemT.kind === 'never' && colExpr !== undefined) {
    const colU = unwrapType(colExpr.type);
    if (colU.kind === 'list') elemT = colU.elem;
  }
  const boxed = elemT.kind !== 'never' && elemT.kind !== 'error' && needsBoxedOption(elemT);
  return { boxed };
}

/** Compiles Wave 2 v0.6 built-in calls into TS expressions; returns `undefined` if unhandled. */
export function compileV06BuiltinCall(
  name: string,
  args: readonly IrExpr[],
  resultType: SemType,
  ctx: CompileContext,
  compileExpr: CompileExprFn,
  parentPrec = PREC_LOWEST,
): string | undefined {
  const resU = unwrapType(resultType);
  switch (name) {
    case 'join':
    case 'meet': {
      const arg0U = unwrapType(args[0]!.type);
      const lt = arg0U.kind === 'lattice' ? arg0U : resU;
      const a = compileExpr(args[0]!, ctx);
      const b = compileExpr(args[1]!, ctx);
      if (lt.kind !== 'lattice') return a;
      const tsName = ctx.tsNameByKey.get(typeKey(lt.area, lt.name)) ?? sanitizeIdent(lt.name);
      if ((name === 'join' ? lt.joinMatrix : lt.meetMatrix) !== undefined) {
        const mat = name === 'join' ? `LATTICE_JOIN_${tsName}` : `LATTICE_MEET_${tsName}`;
        return `MEMBERS_${tsName}[${mat}[ORDINAL_${tsName}[${a}]]![ORDINAL_${tsName}[${b}]]!]!`;
      }
      const op = name === 'join' ? '>=' : '<=';
      return `((_x: ${tsName}, _y: ${tsName}) => ORDINAL_${tsName}[_x] ${op} ORDINAL_${tsName}[_y] ? _x : _y)(${a}, ${b})`;
    }
    case 'join_of':
    case 'meet_of': {
      const colU = unwrapType(args[0]!.type);
      const candT = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : resU;
      const lt = candT.kind === 'lattice' ? candT : resU;
      const xs = compileExpr(args[0]!, ctx, PREC_LOWEST);
      const df = compileExpr(args[1]!, ctx, PREC_LOWEST);
      if (lt.kind !== 'lattice') return df;
      const tsName = ctx.tsNameByKey.get(typeKey(lt.area, lt.name)) ?? sanitizeIdent(lt.name);
      const hasMat = (name === 'join_of' ? lt.joinMatrix : lt.meetMatrix) !== undefined;
      const mat = name === 'join_of' ? `LATTICE_JOIN_${tsName}` : `LATTICE_MEET_${tsName}`;
      const op = name === 'join_of' ? '>=' : '<=';
      const step = hasMat
        ? `MEMBERS_${tsName}[${mat}[ORDINAL_${tsName}[_acc]]![ORDINAL_${tsName}[_xs[_i]!]]!]!`
        : `(ORDINAL_${tsName}[_acc] ${op} ORDINAL_${tsName}[_xs[_i]!] ? _acc : _xs[_i]!)`;
      return `((_xs: readonly ${tsName}[]) => { if (_xs.length === 0) return ${df}; let _acc: ${tsName} = _xs[0]!; for (let _i = 1; _i < _xs.length; _i++) _acc = ${step}; return _acc; })(${xs})`;
    }
    case 'count':
      return `BigInt(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.length)`;
    case 'union_all': {
      const elemT = resU.kind === 'set' ? resU.elem : ({ kind: 'never' } as const);
      return `canonSort(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.flatMap((_s) => _s), ${compareFnExprForType(elemT, ctx)})`;
    }
    case 'disjoint': {
      const a = compileExpr(args[0]!, ctx, PREC_POSTFIX);
      const b = compileExpr(args[1]!, ctx, PREC_POSTFIX);
      return wrapPrec(`!${a}.some((_x) => ${b}.some((_y) => canonEq(_x, _y)))`, PREC_UNARY, parentPrec);
    }
    case 'subset_of':
      return `setSubset(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'to_set': {
      const elemT = resU.kind === 'set' ? resU.elem : ({ kind: 'never' } as const);
      return `canonSort(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(elemT, ctx)})`;
    }
    case 'to_list': {
      const colU = unwrapType(args[0]!.type);
      if (colU.kind === 'set') {
        return `canonSort(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compareFnExprForType(colU.elem, ctx)})`;
      }
      return compileExpr(args[0]!, ctx, parentPrec);
    }
    case 'sum': {
      if (resU.kind === 'decimal') {
        return `sumCanonDecimals(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${resU.scale})`;
      }
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.reduce((_a, _b) => _a + _b, 0n)`;
    }
    case 'first':
    case 'last': {
      const { boxed } = optionUnpackType(resultType, args[0]);
      const xsCode = compileExpr(args[0]!, ctx, PREC_LOWEST);
      const xsT = resolveTypeNameTS(args[0]!.type, ctx);
      const pick = name === 'first' ? '_xs[0]!' : '_xs[_xs.length - 1]!';
      return boxed
        ? `((_xs: ${xsT}) => _xs.length > 0 ? canonSome(${pick}) : canonNone())(${xsCode})`
        : `((_xs: ${xsT}) => _xs.length > 0 ? ${pick} : null)(${xsCode})`;
    }
    case 'nth': {
      const { boxed } = optionUnpackType(resultType, args[0]);
      const xsCode = compileExpr(args[0]!, ctx, PREC_LOWEST);
      const idxCode = compileExpr(args[1]!, ctx, PREC_LOWEST);
      const xsT = resolveTypeNameTS(args[0]!.type, ctx);
      const hit = boxed ? 'canonSome(_xs[Number(_i)]!)' : '_xs[Number(_i)]!';
      const miss = boxed ? 'canonNone()' : 'null';
      return `((_xs: ${xsT}, _i: bigint) => _i >= 0n && _i < BigInt(_xs.length) ? ${hit} : ${miss})(${xsCode}, ${idxCode})`;
    }
    case 'slice': {
      const xs = compileExpr(args[0]!, ctx, PREC_POSTFIX);
      const s = compileExpr(args[1]!, ctx, PREC_LOWEST);
      const e = compileExpr(args[2]!, ctx, PREC_LOWEST);
      return `${xs}.slice(Math.max(0, Number(${s})), Math.max(0, Number(${e})))`;
    }
    case 'flatten':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.flat()`;
    case 'starts_with':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.startsWith(${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'ends_with':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.endsWith(${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'concat_str':
      return wrapPrec(`${compileExpr(args[0]!, ctx, PREC_ADD)} + ${compileExpr(args[1]!, ctx, PREC_ADD + 1)}`, PREC_ADD, parentPrec);
    case 'int_to_str':
      return `String(${compileExpr(args[0]!, ctx, PREC_LOWEST)})`;
    case 'slice_str':
      return `canonSliceStr(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${compileExpr(args[2]!, ctx, PREC_LOWEST)})`;
    case 'join_str':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.join(${compileExpr(args[1]!, ctx, PREC_LOWEST)})`;
    case 'index_of_str':
      return `canonIndexOfStr(${compileExpr(args[0]!, ctx, PREC_LOWEST)}, ${compileExpr(args[1]!, ctx, PREC_LOWEST)}, ${args[2] !== undefined ? compileExpr(args[2], ctx, PREC_LOWEST) : '0n'})`;
    case 'trim':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.trim()`;
    case 'lower_ascii':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.toLowerCase()`;
    case 'upper_ascii':
      return `${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.toUpperCase()`;
    case 'timestamp_of':
    case 'duration_of':
    case 'ticks_of':
      return compileExpr(args[0]!, ctx, parentPrec);
    case 'value_of': {
      const et = unwrapType(args[0]!.type);
      if ((et.kind === 'enum' || et.kind === 'subset' || et.kind === 'lattice') && et.intValues !== undefined) {
        const argCode = compileExpr(args[0]!, ctx, PREC_LOWEST);
        const tbl = `({ ${et.members.map(m => `${JSON.stringify(m)}: ${et.intValues!.get(m)!}n`).join(', ')} } as Readonly<Record<string, bigint>>)`;
        return `${tbl}[${argCode}]!`;
      }
      return compileExpr(args[0]!, ctx, parentPrec);
    }
    case 'values': {
      const mt = unwrapType(args[0]!.type);
      const valT = mt.kind === 'map' ? mt.value : ({ kind: 'error' } as const);
      return `canonSort(${compileExpr(args[0]!, ctx, PREC_POSTFIX)}.map(([, _v]) => _v), ${compareFnExprForType(valT, ctx)})`;
    }
    case 'entries':
      return compileExpr(args[0]!, ctx, parentPrec);
    default:
      return undefined;
  }
}
