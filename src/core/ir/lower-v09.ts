import type { Expr } from '../ast.ts';
import { checkCompositeDecimalFoldClosure } from '../checker/combinators.ts';
import { someSemType } from '../type-walk.ts';
import {
  asDecimalType,
  decimalFromIntPrecision,
  decimalLiteralPrecision,
  extractConstBigInt,
  isDecimalType,
  isValidDecimalParams,
  MAX_DECIMAL_PRECISION,
} from '../checker/decimal-check.ts';
import { extractConstInt } from '../env.ts';
import { pow10 } from '../eval/decimal.ts';
import { isSubtype, lub, unwrapType, type SemType } from '../types.ts';
import type { LowerContext } from './lower-expr.ts';
import type { IrCombinatorExpr, IrCombinatorKind, IrDecimalExpr, IrSortKeyComponent } from './types-v09.ts';
import type { IrExpr } from './types.ts';

export const IR_COMBINATOR_NAMES: ReadonlySet<string> = new Set<IrCombinatorKind>([
  'list_map',
  'list_filter',
  'list_flat_map',
  'list_fold',
  'list_any',
  'list_all',
  'list_count',
  'list_find',
  'list_partition',
  'list_dedup_by',
  'list_group_by',
  'list_sort_by',
  'list_min_by',
  'list_max_by',
]);

export function lowerDecimalLit(expr: Extract<Expr, { kind: 'decimal' }>, expectedHint?: SemType): IrDecimalExpr {
  const hintU = expectedHint !== undefined ? unwrapType(expectedHint) : undefined;
  let mantissa = BigInt(expr.unscaled);
  let scale = expr.scale;
  let precision = decimalLiteralPrecision(expr.unscaled, expr.scale);
  if (hintU?.kind === 'decimal' && hintU.scale >= expr.scale) {
    mantissa *= pow10(hintU.scale - expr.scale);
    scale = hintU.scale;
    precision = hintU.precision;
  }
  return { kind: 'decimal', raw: expr.raw, mantissa, scale, type: { kind: 'decimal', precision, scale }, span: expr.span };
}

function unwrapLambda(expr: Expr): Extract<Expr, { kind: 'lambda' }> | null {
  let cur = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur.kind === 'lambda' ? cur : null;
}

function lowerSortKeyPart(
  expr: Expr,
  bodyCtx: LowerContext,
  lowerExpr: (e: Expr, c: LowerContext, h?: SemType) => IrExpr,
): IrSortKeyComponent {
  let cur: Expr = expr;
  while (cur.kind === 'paren') cur = cur.inner;
  let direction: 'asc' | 'desc' = 'asc';
  let inner: Expr = cur;
  if (
    cur.kind === 'call' &&
    cur.callee.kind === 'ref' &&
    cur.callee.name.segments.length === 1 &&
    (cur.callee.name.segments[0]!.name === 'asc' || cur.callee.name.segments[0]!.name === 'desc') &&
    cur.args.length === 1
  ) {
    direction = cur.callee.name.segments[0]!.name as 'asc' | 'desc';
    inner = cur.args[0]!;
  }
  const irInner = lowerExpr(inner, bodyCtx);
  return { direction, expr: irInner, keyType: irInner.type, span: expr.span };
}

export function tryLowerCombinator(
  name: string,
  args: readonly Expr[],
  span: Expr['span'],
  ctx: LowerContext,
  lowerExpr: (e: Expr, c: LowerContext, h?: SemType) => IrExpr,
  subCtx: (c: LowerContext, extra: ReadonlyMap<string, SemType>) => LowerContext,
  expectedHint?: SemType,
): IrCombinatorExpr | null {
  if (!IR_COMBINATOR_NAMES.has(name)) return null;
  const comb = name as IrCombinatorKind;
  if (args.length === 0) return null;

  const listHint =
    comb === 'list_filter' || comb === 'list_sort_by' || comb === 'list_dedup_by'
      ? expectedHint !== undefined && unwrapType(expectedHint).kind === 'list'
        ? expectedHint
        : undefined
      : undefined;
  const list = lowerExpr(args[0]!, ctx, listHint);
  const listU = unwrapType(list.type);
  const elemType: SemType = listU.kind === 'list' ? listU.elem : { kind: 'error' };

  if (comb === 'list_fold') {
    const init =
      args[1] !== undefined ? lowerExpr(args[1], ctx, expectedHint) : { kind: 'unit' as const, type: { kind: 'error' as const }, span };
    const lam = args[2] !== undefined ? unwrapLambda(args[2]) : null;
    const accParam = lam?.params[0]?.name.name ?? '_acc';
    const itemParam = lam?.params[1]?.name.name ?? '_x';
    const bodyCtx = subCtx(
      ctx,
      new Map<string, SemType>([
        [accParam, init.type],
        [itemParam, elemType],
      ]),
    );
    const bodyHint = someSemType(init.type, isDecimalType, { unwrap: true }) ? undefined : init.type;
    let body = lam !== null ? lowerExpr(lam.body, bodyCtx, bodyHint) : { kind: 'unit' as const, type: { kind: 'error' as const }, span };
    const foldClosure = checkCompositeDecimalFoldClosure(init.type, body.type);
    let outType: SemType;
    if (foldClosure.kind !== 'ok') {
      outType = { kind: 'error' };
    } else if (init.type.kind !== 'error' && body.type.kind !== 'error' && !isSubtype(body.type, init.type)) {
      outType = lub(init.type, body.type) ?? init.type;
    } else {
      outType = init.type.kind !== 'error' ? init.type : body.type;
    }
    if (lam !== null && outType.kind !== 'error') {
      let curAcc: SemType = outType;
      for (let iter = 0; iter < 8; iter++) {
        if (isSubtype(curAcc, init.type) && isSubtype(init.type, curAcc)) break;
        const widenedCtx = subCtx(
          ctx,
          new Map<string, SemType>([
            [accParam, curAcc],
            [itemParam, elemType],
          ]),
        );
        const recheckHint = someSemType(curAcc, isDecimalType, { unwrap: true }) ? undefined : curAcc;
        body = lowerExpr(lam.body, widenedCtx, recheckHint);
        if (checkCompositeDecimalFoldClosure(curAcc, body.type).kind !== 'ok') {
          curAcc = { kind: 'error' };
          break;
        }
        if (body.type.kind === 'error' || isSubtype(body.type, curAcc)) break;
        const nextAcc = lub(curAcc, body.type);
        if (nextAcc === null || (isSubtype(nextAcc, curAcc) && isSubtype(curAcc, nextAcc))) break;
        curAcc = nextAcc;
      }
      outType = curAcc;
    }
    return { kind: 'combinator', combinator: comb, list, elemType, init, accParam, accType: outType, itemParam, body, type: outType, span };
  }

  const lam = args[1] !== undefined ? unwrapLambda(args[1]) : null;
  const itemParam = lam?.params[0]?.name.name ?? '_x';
  const bodyCtx = subCtx(ctx, new Map<string, SemType>([[itemParam, elemType]]));

  if (comb === 'list_sort_by') {
    let rawBody = lam?.body ?? args[0]!;
    while (rawBody.kind === 'paren') rawBody = rawBody.inner;
    const sortKeys: IrSortKeyComponent[] =
      rawBody.kind === 'tuple_lit'
        ? rawBody.elements.map(el => lowerSortKeyPart(el, bodyCtx, lowerExpr))
        : [lowerSortKeyPart(rawBody, bodyCtx, lowerExpr)];
    const firstKey = sortKeys[0]!;
    return {
      kind: 'combinator',
      combinator: comb,
      list,
      elemType,
      itemParam,
      body: firstKey.expr,
      sortKeys,
      keyType: sortKeys.length === 1 ? firstKey.keyType : { kind: 'tuple', elems: sortKeys.map(k => k.keyType) },
      type: { kind: 'list', elem: elemType },
      span,
    };
  }

  const bodyHint: SemType | undefined =
    comb === 'list_filter' ||
    comb === 'list_any' ||
    comb === 'list_all' ||
    comb === 'list_count' ||
    comb === 'list_find' ||
    comb === 'list_partition'
      ? { kind: 'bool' }
      : undefined;
  const body = lam !== null ? lowerExpr(lam.body, bodyCtx, bodyHint) : { kind: 'unit' as const, type: { kind: 'error' as const }, span };

  let type: SemType;
  let keyType: SemType | undefined;
  switch (comb) {
    case 'list_map':
      type = { kind: 'list', elem: body.type };
      break;
    case 'list_filter':
      type = { kind: 'list', elem: elemType };
      break;
    case 'list_flat_map':
      type = unwrapType(body.type).kind === 'list' ? body.type : { kind: 'list', elem: { kind: 'error' } };
      break;
    case 'list_any':
    case 'list_all':
      type = { kind: 'bool' };
      break;
    case 'list_count':
      type = { kind: 'int' };
      break;
    case 'list_find':
    case 'list_min_by':
    case 'list_max_by':
      type = { kind: 'option', elem: elemType };
      if (comb !== 'list_find') keyType = body.type;
      break;
    case 'list_partition':
      type = {
        kind: 'tuple',
        elems: [
          { kind: 'list', elem: elemType },
          { kind: 'list', elem: elemType },
        ],
      };
      break;
    case 'list_dedup_by':
      keyType = body.type;
      type = { kind: 'list', elem: elemType };
      break;
    case 'list_group_by':
      keyType = body.type;
      type = { kind: 'map', key: body.type, value: { kind: 'list', elem: elemType } };
      break;
  }

  return {
    kind: 'combinator',
    combinator: comb,
    list,
    elemType,
    itemParam,
    body,
    ...(keyType !== undefined ? { keyType } : {}),
    type,
    span,
  };
}

export function resolveTerminalAcyclicMaxHops(item: string, itemType: SemType, step: IrExpr): number | undefined {
  let cur = step;
  while (cur.kind === 'paren' || cur.kind === 'labeled') {
    cur = cur.kind === 'paren' ? cur.inner : cur.expr;
  }
  if (cur.kind !== 'field' || cur.target.kind !== 'local' || cur.target.name !== item) return undefined;
  const u = unwrapType(itemType);
  if (u.kind !== 'entity' || u.acyclics === undefined) return undefined;
  const match = u.acyclics.find(a => a.field === cur.field);
  return match?.maxHops;
}

export function tryLowerTrack3SpecialCall(
  name: string,
  rawArgs: readonly Expr[],
  span: Expr['span'],
  ctx: LowerContext,
  lowerExpr: (e: Expr, c: LowerContext, h?: SemType) => IrExpr,
): IrExpr | null {
  if (name === 'next_seq') {
    const args = rawArgs.map(a => lowerExpr(a, ctx, { kind: 'int' }));
    return { kind: 'builtin', name: 'next_seq', args, type: { kind: 'int' }, span };
  }
  if (name === 'scan_all') {
    const args = rawArgs.map(a => lowerExpr(a, ctx));
    const t0 = args[0]?.type;
    return { kind: 'builtin', name: 'scan_all', args, type: { kind: 'set', elem: t0 ?? { kind: 'error' } }, span };
  }
  return null;
}

export function lowerV09BuiltinCall<C>(
  name: string,
  rawArgs: readonly Expr[],
  ctx: C,
  lowerExpr: (e: Expr, c: C, h?: SemType) => IrExpr,
  expectedHint?: SemType,
): { readonly args: readonly IrExpr[]; readonly type: SemType } | null {
  switch (name) {
    case 'list_take': {
      const args = rawArgs.map((a, i) => lowerExpr(a, ctx, i === 1 ? { kind: 'int' } : expectedHint));
      return { args, type: args[0]?.type ?? expectedHint ?? { kind: 'error' } };
    }
    case 'div_decimal': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const nd = args[0] !== undefined ? asDecimalType(args[0].type) : null;
      const dd = args[1] !== undefined ? asDecimalType(args[1].type) : null;
      const scale = rawArgs[2] !== undefined ? extractConstInt(rawArgs[2]) : null;
      const precision =
        nd !== null && dd !== null && scale !== null
          ? Math.min(MAX_DECIMAL_PRECISION, Math.max(1, nd.precision - nd.scale + dd.scale + scale + 1))
          : MAX_DECIMAL_PRECISION;
      return {
        args,
        type: scale !== null && scale >= 0 && scale <= MAX_DECIMAL_PRECISION ? { kind: 'decimal', precision, scale } : { kind: 'error' },
      };
    }
    case 'round_decimal': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const vd = args[0] !== undefined ? asDecimalType(args[0].type) : null;
      const scale = rawArgs[1] !== undefined ? extractConstInt(rawArgs[1]) : null;
      if (vd === null || scale === null || scale < 0 || scale > MAX_DECIMAL_PRECISION) return { args, type: { kind: 'error' } };
      const precision = Math.min(MAX_DECIMAL_PRECISION, Math.max(1, vd.precision - vd.scale + scale + 1));
      return { args, type: { kind: 'decimal', precision, scale } };
    }
    case 'fit_decimal': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const p = rawArgs[1] !== undefined ? extractConstInt(rawArgs[1]) : null;
      const s = rawArgs[2] !== undefined ? extractConstInt(rawArgs[2]) : null;
      if (p === null || s === null || !isValidDecimalParams(p, s)) return { args, type: { kind: 'error' } };
      return { args, type: { kind: 'result', ok: { kind: 'decimal', precision: p, scale: s }, err: { kind: 'string' } } };
    }
    case 'decimal_from_int': {
      const args = rawArgs.map((a, i) => lowerExpr(a, ctx, i === 0 ? { kind: 'int' } : undefined));
      const scale = rawArgs[1] !== undefined ? extractConstInt(rawArgs[1]) : null;
      if (scale === null || scale < 0 || scale > MAX_DECIMAL_PRECISION) return { args, type: { kind: 'error' } };
      const constVal = rawArgs[0] !== undefined ? extractConstBigInt(rawArgs[0]) : null;
      const precision = decimalFromIntPrecision(constVal, scale);
      return { args, type: { kind: 'decimal', precision, scale } };
    }
    case 'abs_decimal': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      return { args, type: args[0]?.type ?? { kind: 'error' } };
    }
    case 'interval_of': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const t0 = args[0]?.type ?? { kind: 'error' as const };
      const u0 = unwrapType(t0);
      const elem = u0.kind === 'refined' ? { kind: u0.base } : t0;
      return { args, type: { kind: 'interval', elem } };
    }
    case 'interval_is_empty':
    case 'interval_overlaps':
    case 'interval_contains_elem':
    case 'interval_contains':
    case 'interval_adjacent':
      return { args: rawArgs.map(a => lowerExpr(a, ctx)), type: { kind: 'bool' } };
    case 'interval_intersect': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      return { args, type: { kind: 'option', elem: args[0]?.type ?? { kind: 'error' } } };
    }
    case 'interval_span': {
      const args = rawArgs.map(a => lowerExpr(a, ctx));
      const it = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      if (it?.kind === 'interval') {
        const eu = unwrapType(it.elem);
        if (eu.kind === 'int' || (eu.kind === 'refined' && eu.base === 'int')) return { args, type: { kind: 'int' } };
        if (eu.kind === 'timestamp') return { args, type: { kind: 'duration' } };
        if (eu.kind === 'decimal')
          return { args, type: { kind: 'decimal', precision: Math.min(MAX_DECIMAL_PRECISION, eu.precision + 1), scale: eu.scale } };
      }
      return { args, type: expectedHint ?? { kind: 'error' } };
    }
    default:
      return null;
  }
}
