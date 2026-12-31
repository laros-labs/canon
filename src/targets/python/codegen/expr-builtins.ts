import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { optionDepth } from '../../../core/ir/unify.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { clonePyCtx, pyCompareFnExprForType, pyIdent, pyTypeKey, type PyCompileContext } from './context.ts';
import { compilePyV09Builtin } from './expr-v09.ts';

export function optionIsBoxed(resultType: SemType, colExpr?: IrExpr): boolean {
  const resU = unwrapType(resultType);
  let elemT: SemType = resU.kind === 'option' ? resU.elem : { kind: 'never' };
  if (elemT.kind === 'never' && colExpr !== undefined) {
    const colU = unwrapType(colExpr.type);
    if (colU.kind === 'list') elemT = colU.elem;
  }
  return elemT.kind !== 'never' && elemT.kind !== 'error' && needsBoxedOption(elemT);
}

function areaStateRoot(areaName: string, ctx: PyCompileContext): string {
  return areaName !== ctx.area.areaName ? `getattr(${ctx.ctxVar}.state.imported, ${JSON.stringify(areaName)})` : `${ctx.ctxVar}.state`;
}

/** Compiles a Canon builtin function call into a single valid Python 3.12+ expression. */
export function compilePyBuiltin(
  name: string,
  args: readonly IrExpr[],
  retType: SemType,
  ctx: PyCompileContext,
  compileExpr: (e: IrExpr, c: PyCompileContext) => string,
  callNode?: IrExpr,
): string {
  const v09 = compilePyV09Builtin(name, args, ctx, compileExpr);
  if (v09 !== null) return v09;
  const resU = unwrapType(retType);
  switch (name) {
    case 'some': {
      const a0 = args[0]!;
      const elemCode = compileExpr(a0, ctx);
      const boxed = (resU.kind === 'option' && needsBoxedOption(resU.elem)) || needsBoxedOption(a0.type);
      return boxed ? `canon_some(${elemCode})` : elemCode;
    }
    case 'ok':
      return `ok(${compileExpr(args[0]!, ctx)})`;
    case 'err':
      return `err(${compileExpr(args[0]!, ctx)})`;
    case 'is_ok':
      return `(lambda _r: _r.ok is True if isinstance(_r, CanonResult) else True)(${compileExpr(args[0]!, ctx)})`;
    case 'is_err':
      return `(lambda _r: _r.ok is not True if isinstance(_r, CanonResult) else False)(${compileExpr(args[0]!, ctx)})`;
    case 'is_some': {
      const a0 = args[0]!;
      const at = unwrapType(a0.type);
      const boxed = at.kind === 'option' && needsBoxedOption(at.elem);
      const code = compileExpr(a0, ctx);
      return boxed ? `isinstance(${code}, CanonSome)` : `(${code} is not None)`;
    }
    case 'is_none': {
      const a0 = args[0]!;
      const at = unwrapType(a0.type);
      const boxed = at.kind === 'option' && needsBoxedOption(at.elem);
      const code = compileExpr(a0, ctx);
      return boxed ? `isinstance(${code}, CanonNone)` : `(${code} is None)`;
    }
    case 'unwrap_or': {
      const ot = unwrapType(args[0]!.type);
      const elemT =
        ot.kind === 'option' && ot.elem.kind !== 'never' && ot.elem.kind !== 'error' && optionDepth(ot.elem) >= optionDepth(retType)
          ? ot.elem
          : retType;
      const boxed = elemT.kind !== 'error' && elemT.kind !== 'never' && needsBoxedOption(elemT);
      const optCode = compileExpr(args[0]!, ctx);
      const fbCode = compileExpr(args[1]!, ctx);
      return boxed
        ? `(lambda _o: _o.value if isinstance(_o, CanonSome) else (${fbCode}))(${optCode})`
        : `(lambda _o: _o if _o is not None else (${fbCode}))(${optCode})`;
    }
    case '__unwrap_some':
      return `(lambda _o: _o.value if isinstance(_o, CanonSome) else _o)(${compileExpr(args[0]!, ctx)})`;
    case 'bottom':
    case 'top': {
      const lt = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (lt?.kind === 'lattice' && lt.members.length > 0) {
        const idx = name === 'bottom' ? (lt.bottomOrdinal ?? 0) : (lt.topOrdinal ?? lt.members.length - 1);
        return JSON.stringify(lt.members[idx]!);
      }
      return 'None';
    }
    case 'join':
    case 'meet': {
      const arg0U = unwrapType(args[0]!.type);
      const lt = arg0U.kind === 'lattice' ? arg0U : resU;
      const a = compileExpr(args[0]!, ctx);
      const b = compileExpr(args[1]!, ctx);
      if (lt.kind !== 'lattice') return a;
      const pyName = ctx.pyNameByKey.get(pyTypeKey(lt.area, lt.name)) ?? pyIdent(lt.name);
      if ((name === 'join' ? lt.joinMatrix : lt.meetMatrix) !== undefined) {
        const mat = name === 'join' ? `LATTICE_JOIN_${pyName}` : `LATTICE_MEET_${pyName}`;
        return `MEMBERS_${pyName}[${mat}[ORDINAL_${pyName}[${a}]][ORDINAL_${pyName}[${b}]]]`;
      }
      const op = name === 'join' ? '>=' : '<=';
      return `(lambda _x, _y: _x if ORDINAL_${pyName}[_x] ${op} ORDINAL_${pyName}[_y] else _y)(${a}, ${b})`;
    }
    case 'join_of':
    case 'meet_of': {
      const colU = unwrapType(args[0]!.type);
      const candT = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : resU;
      const lt = candT.kind === 'lattice' ? candT : resU;
      const xs = compileExpr(args[0]!, ctx);
      const df = compileExpr(args[1]!, ctx);
      if (lt.kind !== 'lattice') return df;
      const pyName = ctx.pyNameByKey.get(pyTypeKey(lt.area, lt.name)) ?? pyIdent(lt.name);
      const hasMat = (name === 'join_of' ? lt.joinMatrix : lt.meetMatrix) !== undefined;
      if (hasMat) {
        const mat = name === 'join_of' ? `LATTICE_JOIN_${pyName}` : `LATTICE_MEET_${pyName}`;
        return `(lambda _xs: ([_acc := _xs[0]] + [(_acc := MEMBERS_${pyName}[${mat}[ORDINAL_${pyName}[_acc]][ORDINAL_${pyName}[_x]]]) for _x in _xs[1:]])[-1] if len(_xs) > 0 else (${df}))(${xs})`;
      }
      const pickFn = name === 'join_of' ? 'max' : 'min';
      return `(lambda _xs: ${pickFn}(_xs, key=lambda _x: ORDINAL_${pyName}[_x]) if len(_xs) > 0 else (${df}))(${xs})`;
    }
    case 'min':
    case 'max': {
      const lt = args[0]!.type.kind !== 'error' && args[0]!.type.kind !== 'never' ? args[0]!.type : retType;
      const cmp = pyCompareFnExprForType(lt, ctx);
      const a = compileExpr(args[0]!, ctx);
      const b = compileExpr(args[1]!, ctx);
      return name === 'min' ? `min_val(${a}, ${b}, ${cmp})` : `max_val(${a}, ${b}, ${cmp})`;
    }
    case 'min_of':
    case 'max_of': {
      const colT = unwrapType(args[0]!.type);
      const elemT = colT.kind === 'set' || colT.kind === 'list' ? colT.elem : retType;
      const cmp = pyCompareFnExprForType(elemT, ctx);
      const col = compileExpr(args[0]!, ctx);
      const def = compileExpr(args[1]!, ctx);
      return name === 'min_of' ? `min_of(${col}, lambda: (${def}), ${cmp})` : `max_of(${col}, lambda: (${def}), ${cmp})`;
    }
    case 'size':
    case 'count':
    case 'len':
      return `len(${compileExpr(args[0]!, ctx)})`;
    case 'is_empty':
      return `(len(${compileExpr(args[0]!, ctx)}) == 0)`;
    case 'union_all': {
      const elemT = resU.kind === 'set' ? resU.elem : ({ kind: 'never' } as const);
      return `canon_sort((_e for _s in (${compileExpr(args[0]!, ctx)}) for _e in _s), ${pyCompareFnExprForType(elemT, ctx)})`;
    }
    case 'disjoint':
      return `(not any(canon_eq(_x, _y) for _x in (${compileExpr(args[0]!, ctx)}) for _y in (${compileExpr(args[1]!, ctx)})))`;
    case 'subset_of':
      return `set_subset(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'to_set': {
      const elemT = resU.kind === 'set' ? resU.elem : ({ kind: 'never' } as const);
      return `canon_sort(${compileExpr(args[0]!, ctx)}, ${pyCompareFnExprForType(elemT, ctx)})`;
    }
    case 'to_list': {
      const colU = unwrapType(args[0]!.type);
      if (colU.kind === 'set') {
        return `_canon_to_list(${compileExpr(args[0]!, ctx)}, ${pyCompareFnExprForType(colU.elem, ctx)})`;
      }
      return `tuple(${compileExpr(args[0]!, ctx)})`;
    }
    case 'sum': {
      const colU = unwrapType(args[0]!.type);
      const elemU = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : undefined;
      if (elemU?.kind === 'decimal') {
        return `_canon_sum_decimal(${compileExpr(args[0]!, ctx)}, ${elemU.scale})`;
      }
      if (resU.kind === 'decimal') {
        return `_canon_sum_decimal(${compileExpr(args[0]!, ctx)}, ${resU.scale})`;
      }
      return `sum((${compileExpr(args[0]!, ctx)}), 0)`;
    }
    case 'first':
    case 'last': {
      const boxed = optionIsBoxed(retType, args[0]);
      const xsCode = compileExpr(args[0]!, ctx);
      const pick = name === 'first' ? '_xs[0]' : '_xs[-1]';
      return boxed
        ? `(lambda _xs: canon_some(${pick}) if len(_xs) > 0 else CANON_NONE)(${xsCode})`
        : `(lambda _xs: ${pick} if len(_xs) > 0 else None)(${xsCode})`;
    }
    case 'nth': {
      const boxed = optionIsBoxed(retType, args[0]);
      const xsCode = compileExpr(args[0]!, ctx);
      const idxCode = compileExpr(args[1]!, ctx);
      const hit = boxed ? 'canon_some(_xs[_i])' : '_xs[_i]';
      const miss = boxed ? 'CANON_NONE' : 'None';
      return `(lambda _xs, _i: ${hit} if 0 <= _i < len(_xs) else ${miss})(${xsCode}, ${idxCode})`;
    }
    case 'slice':
      return `(${compileExpr(args[0]!, ctx)})[max(0, ${compileExpr(args[1]!, ctx)}):max(0, ${compileExpr(args[2]!, ctx)})]`;
    case 'flatten':
      return `tuple(_y for _x in (${compileExpr(args[0]!, ctx)}) for _y in _x)`;
    case 'contains': {
      const at = unwrapType(args[0]!.type);
      const col = compileExpr(args[0]!, ctx);
      const needle = compileExpr(args[1]!, ctx);
      return at.kind === 'string' ? `((${needle}) in (${col}))` : `any(canon_eq(_c_el, (${needle})) for _c_el in (${col}))`;
    }
    case 'starts_with':
      return `(${compileExpr(args[0]!, ctx)}).startswith(${compileExpr(args[1]!, ctx)})`;
    case 'ends_with':
      return `(${compileExpr(args[0]!, ctx)}).endswith(${compileExpr(args[1]!, ctx)})`;
    case 'concat':
      return `(tuple(${compileExpr(args[0]!, ctx)}) + tuple(${compileExpr(args[1]!, ctx)}))`;
    case 'concat_str':
      return `((${compileExpr(args[0]!, ctx)}) + (${compileExpr(args[1]!, ctx)}))`;
    case 'int_to_str':
      return `str(${compileExpr(args[0]!, ctx)})`;
    case 'slice_str':
      return `canon_slice_str(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)})`;
    case 'join_str':
      return `(${compileExpr(args[1]!, ctx)}).join(${compileExpr(args[0]!, ctx)})`;
    case 'index_of_str':
      return `canon_index_of_str(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}${args[2] !== undefined ? `, ${compileExpr(args[2], ctx)}` : ''})`;
    case 'trim':
      return `(${compileExpr(args[0]!, ctx)}).strip()`;
    case 'lower_ascii':
      return `"".join(chr(ord(c) + 32) if 65 <= ord(c) <= 90 else c for c in (${compileExpr(args[0]!, ctx)}))`;
    case 'upper_ascii':
      return `"".join(chr(ord(c) - 32) if 97 <= ord(c) <= 122 else c for c in (${compileExpr(args[0]!, ctx)}))`;
    case 'timestamp_of':
    case 'duration_of':
    case 'ticks_of':
    case 'value_of':
      return `int(${compileExpr(args[0]!, ctx)})`;
    case 'get': {
      const mt = unwrapType(args[0]!.type);
      const valT = mt.kind === 'map' ? mt.value : undefined;
      const helper = valT !== undefined && needsBoxedOption(valT) ? 'map_get_opt' : 'map_get';
      return `${helper}(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    }
    case 'put': {
      const mt = unwrapType(args[0]!.type);
      const keyT = mt.kind === 'map' ? mt.key : ({ kind: 'error' } as const);
      return `map_put(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${compileExpr(args[2]!, ctx)}, ${pyCompareFnExprForType(keyT, ctx)})`;
    }
    case 'remove':
      return `map_remove(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'keys': {
      const mt = unwrapType(args[0]!.type);
      const keyT = mt.kind === 'map' ? mt.key : ({ kind: 'error' } as const);
      return `canon_sort((_k for _k, _ in (${compileExpr(args[0]!, ctx)})), ${pyCompareFnExprForType(keyT, ctx)})`;
    }
    case 'values': {
      const mt = unwrapType(args[0]!.type);
      const valT = mt.kind === 'map' ? mt.value : ({ kind: 'error' } as const);
      return `canon_sort((_v for _, _v in (${compileExpr(args[0]!, ctx)})), ${pyCompareFnExprForType(valT, ctx)})`;
    }
    case 'entries':
      return compileExpr(args[0]!, ctx);
    case 'map_empty':
    case 'map_of':
      return '()';
    case 'live': {
      const argT = unwrapType(args[0]!.type);
      const arg = compileExpr(args[0]!, ctx);
      if (argT.kind === 'entity') {
        return `((${arg}) in ${areaStateRoot(argT.area, ctx)}.entities[${JSON.stringify(argT.name)}])`;
      }
      return 'False';
    }
    case 'instances': {
      const u = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (u?.kind === 'entity') {
        return `canon_sort(tuple(${areaStateRoot(u.area, ctx)}.entities[${JSON.stringify(u.name)}].keys()), compare_handles)`;
      }
      if (u?.kind === 'atom') {
        return `${areaStateRoot(u.area, ctx)}.atoms[${JSON.stringify(u.name)}]`;
      }
      return '()';
    }
    case 'next':
      return compileExpr(args[0]!, clonePyCtx(ctx, { ctxVar: ctx.nextCtxVar ?? ctx.ctxVar }));
    case 'at': {
      const stateExpr = args[0];
      if (stateExpr !== undefined && stateExpr.kind === 'local') {
        const sVar = ctx.vars.get(stateExpr.name) ?? ctx.ctxVar;
        const nVar = ctx.vars.get(`__next_${stateExpr.name}`);
        return compileExpr(args[1]!, clonePyCtx(ctx, { ctxVar: sVar, ...(nVar !== undefined ? { nextCtxVar: nVar } : {}) }));
      }
      if (stateExpr !== undefined) {
        return compileExpr(args[1]!, clonePyCtx(ctx, { ctxVar: compileExpr(stateExpr, ctx) }));
      }
      return compileExpr(args[1]!, ctx);
    }
    case 'once':
    case 'historically': {
      const slot = (callNode !== undefined ? ctx.temporalSlots.get(callNode) : undefined) ?? ctx.temporalSlots.get(args[0]!);
      if (slot !== undefined) {
        return `${ctx.memVar ?? '_mem'}[${slot}]`;
      }
      return compileExpr(args[0]!, ctx);
    }
    case 'unchanged': {
      const nextVar = ctx.nextCtxVar ?? ctx.ctxVar;
      const nextCtx = clonePyCtx(ctx, { ctxVar: nextVar });
      const checks: string[] = [];
      for (const a of args) {
        if (a.kind === 'state_field') {
          const k = JSON.stringify(a.field);
          checks.push(`canon_eq(${areaStateRoot(a.area, ctx)}.state[${k}], ${areaStateRoot(a.area, nextCtx)}.state[${k}])`);
        } else if (a.kind === 'type_ref') {
          const u = unwrapType(a.type);
          if (u.kind === 'entity') {
            const ek = JSON.stringify(u.name);
            checks.push(
              `(lambda _p1, _p2: _p1.keys() == _p2.keys() and all(canon_eq(_p1[_h], _p2[_h]) for _h in _p1))(${areaStateRoot(u.area, ctx)}.entities[${ek}], ${areaStateRoot(u.area, nextCtx)}.entities[${ek}])`,
            );
          }
        } else {
          const at = unwrapType(a.type);
          if (at.kind === 'entity') {
            const code = compileExpr(a, ctx);
            const ek = JSON.stringify(at.name);
            checks.push(
              `canon_eq(${areaStateRoot(at.area, ctx)}.entities[${ek}].get(${code}), ${areaStateRoot(at.area, nextCtx)}.entities[${ek}].get(${code}))`,
            );
          }
        }
      }
      return checks.length === 0 ? 'True' : `(${checks.join(' and ')})`;
    }
    default:
      return 'None';
  }
}
