import type { Expr } from '../ast.ts';
import { extractNonNoneVarNames } from '../expr.ts';
import { containsNeverType, unwrapType, type SemType } from '../types.ts';
import type { LowerContext } from './lower-expr.ts';
import { lowerV09BuiltinCall } from './lower-v09.ts';
import type { IrExpr } from './types.ts';
import { optionDepth } from './unify.ts';

const SIMPLE_BUILTINS: Record<
  string,
  readonly [argKind: 'bool' | 'string' | 'int' | undefined, retKind: 'bool' | 'int' | 'string' | 'timestamp' | 'duration']
> = {
  is_ok: [undefined, 'bool'],
  is_err: [undefined, 'bool'],
  is_some: [undefined, 'bool'],
  is_none: [undefined, 'bool'],
  is_empty: [undefined, 'bool'],
  live: [undefined, 'bool'],
  unchanged: [undefined, 'bool'],
  disjoint: [undefined, 'bool'],
  subset_of: [undefined, 'bool'],
  once: ['bool', 'bool'],
  historically: ['bool', 'bool'],
  contains: ['string', 'bool'],
  starts_with: ['string', 'bool'],
  ends_with: ['string', 'bool'],
  concat_str: ['string', 'string'],
  int_to_str: ['int', 'string'],
  trim: ['string', 'string'],
  lower_ascii: ['string', 'string'],
  upper_ascii: ['string', 'string'],
  size: [undefined, 'int'],
  count: [undefined, 'int'],
  len: [undefined, 'int'],
  timestamp_of: ['int', 'timestamp'],
  duration_of: ['int', 'duration'],
  ticks_of: [undefined, 'int'],
};

export function lowerBuiltinCall<C>(
  name: string,
  rawArgs: readonly Expr[],
  ctx: C,
  lowerExpr: (e: Expr, c: C, h?: SemType) => IrExpr,
  expectedHint?: SemType,
): { readonly args: readonly IrExpr[]; readonly type: SemType } {
  const v09 = lowerV09BuiltinCall(name, rawArgs, ctx, lowerExpr, expectedHint);
  if (v09 !== null) return v09;
  const sig = SIMPLE_BUILTINS[name];
  if (sig !== undefined) {
    return { args: rawArgs.map(a => lowerExpr(a, ctx, sig[0] !== undefined ? { kind: sig[0] } : undefined)), type: { kind: sig[1] } };
  }
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  switch (name) {
    case 'some': {
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, hintU?.kind === 'option' ? hintU.elem : undefined) : undefined;
      return { args: a0 !== undefined ? [a0] : [], type: { kind: 'option', elem: a0?.type ?? { kind: 'never' } } };
    }
    case 'ok':
    case 'err': {
      const isOk = name === 'ok';
      const a0 =
        rawArgs[0] !== undefined
          ? lowerExpr(rawArgs[0], ctx, hintU?.kind === 'result' ? (isOk ? hintU.ok : hintU.err) : undefined)
          : undefined;
      const t = a0?.type ?? { kind: 'never' as const };
      const other = hintU?.kind === 'result' ? (isOk ? hintU.err : hintU.ok) : { kind: 'never' as const };
      return { args: a0 !== undefined ? [a0] : [], type: { kind: 'result', ok: isOk ? t : other, err: isOk ? other : t } };
    }
    case 'bottom':
    case 'top':
    case 'instances': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const t0 = args[0]?.type;
      return {
        args,
        type: name === 'instances' ? { kind: 'set', elem: t0 ?? { kind: 'error' } } : (t0 ?? expectedHint ?? { kind: 'error' }),
      };
    }
    case 'min':
    case 'max':
    case 'join':
    case 'meet':
    case 'concat': {
      if (rawArgs.length === 0)
        return { args: [], type: name === 'concat' ? { kind: 'list', elem: { kind: 'never' } } : (expectedHint ?? { kind: 'error' }) };
      const a0 = lowerExpr(rawArgs[0]!, ctx, expectedHint);
      return { args: [a0, ...rawArgs.slice(1).map(a => lowerExpr(a, ctx, a0.type))], type: a0.type };
    }
    case 'min_of':
    case 'max_of':
    case 'join_of':
    case 'meet_of': {
      if (rawArgs.length === 0) return { args: [], type: expectedHint ?? { kind: 'error' } };
      const a0 = lowerExpr(rawArgs[0]!, ctx);
      const col = unwrapType(a0.type);
      const elemT = col.kind === 'set' || col.kind === 'list' ? col.elem : expectedHint;
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, elemT) : undefined;
      return { args: a1 !== undefined ? [a0, a1] : [a0], type: elemT ?? a1?.type ?? { kind: 'error' } };
    }
    case 'union_all': {
      const colHint = hintU?.kind === 'set' ? ({ kind: 'set', elem: hintU } satisfies SemType) : undefined;
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, colHint) : undefined;
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      const elem = u?.kind === 'set' || u?.kind === 'list' ? u.elem : ({ kind: 'set', elem: { kind: 'never' } } satisfies SemType);
      return {
        args: a0 !== undefined ? [a0] : [],
        type: unwrapType(elem).kind === 'set' ? elem : { kind: 'set', elem: { kind: 'never' } },
      };
    }
    case 'to_set':
    case 'to_list': {
      const isSet = name === 'to_set';
      const argHint =
        hintU?.kind === (isSet ? 'set' : 'list') ? ({ kind: isSet ? 'list' : 'set', elem: hintU.elem } satisfies SemType) : undefined;
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, argHint) : undefined;
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      const elem = u?.kind === 'list' || u?.kind === 'set' ? u.elem : { kind: 'never' as const };
      return { args: a0 !== undefined ? [a0] : [], type: { kind: isSet ? 'set' : 'list', elem } };
    }
    case 'sum': {
      // Keep `sum([expr for x in set_expr where?])` direct in IR (no flattening) for Alloy bag sum.
      const elemHint: SemType = hintU?.kind === 'duration' ? { kind: 'duration' } : hintU?.kind === 'decimal' ? hintU : { kind: 'int' };
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, { kind: 'list', elem: elemHint }) : undefined;
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      const elemU = u !== undefined && (u.kind === 'set' || u.kind === 'list') ? unwrapType(u.elem) : undefined;
      if (elemU?.kind === 'decimal') {
        return { args: a0 !== undefined ? [a0] : [], type: { kind: 'decimal', precision: 38, scale: elemU.scale } };
      }
      if (elemU?.kind === 'never' && hintU?.kind === 'decimal') {
        return { args: a0 !== undefined ? [a0] : [], type: { kind: 'decimal', precision: 38, scale: hintU.scale } };
      }
      const retKind = elemU?.kind === 'duration' ? 'duration' : 'int';
      return { args: a0 !== undefined ? [a0] : [], type: { kind: retKind } };
    }
    case 'first':
    case 'last':
    case 'nth': {
      const argHint = hintU?.kind === 'option' ? ({ kind: 'list', elem: hintU.elem } satisfies SemType) : undefined;
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, argHint) : undefined;
      const args = a0 !== undefined ? [a0] : [];
      if (name === 'nth' && rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, { kind: 'int' }));
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      const elem = u?.kind === 'list' ? u.elem : { kind: 'error' as const };
      return { args, type: { kind: 'option', elem } };
    }
    case 'slice': {
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, hintU?.kind === 'list' ? expectedHint : undefined) : undefined;
      const args = a0 !== undefined ? [a0] : [];
      if (rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, { kind: 'int' }));
      if (rawArgs[2] !== undefined) args.push(lowerExpr(rawArgs[2], ctx, { kind: 'int' }));
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      return { args, type: { kind: 'list', elem: u?.kind === 'list' ? u.elem : { kind: 'never' } } };
    }
    case 'slice_str': {
      const args: IrExpr[] = [];
      if (rawArgs[0] !== undefined) args.push(lowerExpr(rawArgs[0], ctx, { kind: 'string' }));
      if (rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, { kind: 'int' }));
      if (rawArgs[2] !== undefined) args.push(lowerExpr(rawArgs[2], ctx, { kind: 'int' }));
      return { args, type: { kind: 'string' } };
    }
    case 'join_str': {
      const args: IrExpr[] = [];
      if (rawArgs[0] !== undefined) args.push(lowerExpr(rawArgs[0], ctx, { kind: 'list', elem: { kind: 'string' } }));
      if (rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, { kind: 'string' }));
      return { args, type: { kind: 'string' } };
    }
    case 'index_of_str': {
      const args: IrExpr[] = [];
      if (rawArgs[0] !== undefined) args.push(lowerExpr(rawArgs[0], ctx, { kind: 'string' }));
      if (rawArgs[1] !== undefined) args.push(lowerExpr(rawArgs[1], ctx, { kind: 'string' }));
      if (rawArgs[2] !== undefined) args.push(lowerExpr(rawArgs[2], ctx, { kind: 'int' }));
      return { args, type: { kind: 'option', elem: { kind: 'int' } } };
    }
    case 'flatten': {
      const argHint = hintU?.kind === 'list' ? ({ kind: 'list', elem: hintU } satisfies SemType) : undefined;
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, argHint) : undefined;
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      const inner = u?.kind === 'list' ? unwrapType(u.elem) : undefined;
      const elem = inner?.kind === 'list' ? inner.elem : { kind: 'never' as const };
      return { args: a0 !== undefined ? [a0] : [], type: { kind: 'list', elem } };
    }
    case 'get':
    case 'put':
    case 'remove':
    case 'keys':
    case 'values':
    case 'entries': {
      if (rawArgs.length === 0) {
        return {
          args: [],
          type:
            name === 'get'
              ? { kind: 'option', elem: { kind: 'error' } }
              : name === 'keys' || name === 'values'
                ? { kind: 'set', elem: { kind: 'never' } }
                : name === 'entries'
                  ? { kind: 'list', elem: { kind: 'tuple', elems: [{ kind: 'never' }, { kind: 'never' }] } }
                  : { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } },
        };
      }
      const a0 = lowerExpr(rawArgs[0]!, ctx, name === 'put' || name === 'remove' ? expectedHint : undefined);
      const mt = unwrapType(a0.type);
      const args: IrExpr[] = [a0];
      if (rawArgs[1] !== undefined) {
        const kHint = mt.kind === 'map' && mt.key.kind !== 'never' ? mt.key : undefined;
        args.push(lowerExpr(rawArgs[1], ctx, kHint));
      }
      if (rawArgs[2] !== undefined) {
        const vHint = mt.kind === 'map' && mt.value.kind !== 'never' ? mt.value : undefined;
        args.push(lowerExpr(rawArgs[2], ctx, vHint));
      }
      const effMapType: SemType =
        name === 'put' && mt.kind === 'map' && (mt.key.kind === 'never' || mt.value.kind === 'never')
          ? {
              kind: 'map',
              key: mt.key.kind === 'never' && args[1] !== undefined ? args[1].type : mt.key,
              value: mt.value.kind === 'never' && args[2] !== undefined ? args[2].type : mt.value,
            }
          : a0.type;
      const type: SemType =
        name === 'get'
          ? { kind: 'option', elem: mt.kind === 'map' ? mt.value : { kind: 'error' } }
          : name === 'keys'
            ? { kind: 'set', elem: mt.kind === 'map' ? mt.key : { kind: 'never' } }
            : name === 'values'
              ? { kind: 'set', elem: mt.kind === 'map' ? mt.value : { kind: 'never' } }
              : name === 'entries'
                ? {
                    kind: 'list',
                    elem:
                      mt.kind === 'map'
                        ? { kind: 'tuple', elems: [mt.key, mt.value] }
                        : { kind: 'tuple', elems: [{ kind: 'never' }, { kind: 'never' }] },
                  }
                : effMapType;
      return { args, type };
    }
    case 'unwrap_or': {
      if (rawArgs.length === 0) return { args: [], type: expectedHint ?? { kind: 'error' } };
      let a0 = lowerExpr(rawArgs[0]!, ctx);
      const ot = unwrapType(a0.type);
      const fbInitial = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, expectedHint) : undefined;
      const fbElemT = expectedHint ?? fbInitial?.type;
      const elemT =
        ot.kind === 'option' &&
        ot.elem.kind !== 'never' &&
        ot.elem.kind !== 'error' &&
        (fbElemT === undefined || optionDepth(ot.elem) >= optionDepth(fbElemT))
          ? ot.elem
          : fbElemT;
      if (elemT !== undefined && containsNeverType(a0.type)) {
        a0 = lowerExpr(rawArgs[0]!, ctx, { kind: 'option', elem: elemT });
      }
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, elemT) : undefined;
      return { args: a1 !== undefined ? [a0, a1] : [a0], type: elemT ?? { kind: 'error' } };
    }
    case 'map_empty':
      return { args: [], type: expectedHint ?? { kind: 'map', key: { kind: 'never' }, value: { kind: 'never' } } };
    case 'next':
    case 'at': {
      if (name === 'next') {
        const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, expectedHint) : undefined;
        return { args: a0 !== undefined ? [a0] : [], type: a0?.type ?? { kind: 'error' } };
      }
      const a0 = rawArgs[0] !== undefined ? lowerExpr(rawArgs[0], ctx, { kind: 'state' }) : undefined;
      const a1 = rawArgs[1] !== undefined ? lowerExpr(rawArgs[1], ctx, expectedHint) : undefined;
      return { args: [a0, a1].filter((x): x is IrExpr => x !== undefined), type: a1?.type ?? { kind: 'error' } };
    }
    default:
      return { args: rawArgs.map(a => lowerExpr(a, ctx)), type: expectedHint ?? { kind: 'error' } };
  }
}

/** Narrows `x != none` option locals from `whenExpr` into `unwrapOptionVars` so IR unwraps them on non-Option targets. */
export function withNonNoneUnwraps(ctx: LowerContext, whenExpr: Expr | undefined): LowerContext {
  if (whenExpr === undefined) return ctx;
  const names = extractNonNoneVarNames(whenExpr);
  if (names.length === 0) return ctx;
  const unwraps = new Map(ctx.unwrapOptionVars ?? []);
  for (const name of names) {
    const t = ctx.vars.get(name);
    if (t === undefined) continue;
    const u = unwrapType(t);
    if (u.kind === 'option') unwraps.set(name, { optType: t, elemType: u.elem });
  }
  return unwraps.size === (ctx.unwrapOptionVars?.size ?? 0) ? ctx : { ...ctx, unwrapOptionVars: unwraps };
}
