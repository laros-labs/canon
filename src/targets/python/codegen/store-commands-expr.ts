import type { ProgramEnv } from '../../../core/env.ts';
import type { TransactionPlan } from '../../../core/ir/plan-types.ts';
import type { IrExpr, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { enumOrdName } from '../shared/emit-value.ts';
import { entityKeyStr, pySafeIdent, type StoreAreaMeta, type StoreEntityMeta } from './store-types.ts';

export interface CmdCtx {
  readonly meta: StoreAreaMeta;
  readonly program: ProgramEnv;
  readonly txPlan: TransactionPlan;
  readonly ownerName: string;
  readonly helperNameByKey: ReadonlyMap<string, string>;
  readonly vars: ReadonlyMap<string, string>;
  readonly knownRows: ReadonlyMap<string, { readonly ent: StoreEntityMeta; readonly rowVar: string }>;
  readonly tmp: { n: number };
  readonly inNext: boolean;
  readonly dynamicInNext?: boolean;
  readonly stateVar: string;
  readonly hasWitnessesVar: boolean;
  readonly externVar?: string;
  readonly externOwners?: readonly string[];
}

export type ExprCompiler = (lines: string[], pad: string, expr: IrExpr, ctx: CmdCtx) => string;

export const nextTmp = (ctx: CmdCtx, prefix = '_t'): string => `${prefix}${++ctx.tmp.n}`;
export const withVar = (ctx: CmdCtx, name: string, pyName: string): CmdCtx => ({ ...ctx, vars: new Map(ctx.vars).set(name, pyName) });
export const withRow = (ctx: CmdCtx, name: string, pyName: string, ent: StoreEntityMeta, rowVar: string): CmdCtx => ({
  ...ctx,
  vars: new Map(ctx.vars).set(name, pyName),
  knownRows: new Map(ctx.knownRows).set(name, { ent, rowVar }),
});
export const tupleLit = (els: readonly string[]): string =>
  els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`;
export const lookupEnt = (meta: StoreAreaMeta, area: string, name: string) => meta.allEntitiesByKey.get(entityKeyStr(area, name));

/** Resolves the Python ordinal dict expression for enum/lattice/subset types via Core `TransactionPlan`. */
export function ordMapForType(t: SemType, ctx: CmdCtx): string | null {
  if (ctx.txPlan.setOrderBasisFor(t) !== 'enum_order_declaration') return null;
  return enumOrdName(t, ctx.helperNameByKey, ctx.txPlan.enumOrders);
}

/** Wraps a generator expression in parentheses when required by `txPlan.enumSetOpNeedsParens`. */
export function wrapGenExpr(gen: string, ctx: CmdCtx): string {
  return ctx.txPlan.enumSetOpNeedsParens(true, true) ? `(${gen})` : gen;
}

/** Emits a Python fetch sequence for a resolved StorePort access path. */
export function emitAccessPathFetch(
  lines: string[],
  pad: string,
  ap: ResolvedAccessPath,
  ctx: CmdCtx,
  compileExpr: ExprCompiler,
): { rowsVar: string; ent: StoreEntityMeta | undefined } {
  const ent = lookupEnt(ctx.meta, ap.area, ap.entity);
  const rowsVar = nextTmp(ctx, '_rows');
  if (ent === undefined) {
    lines.push(`${pad}${rowsVar}: list[Any] = []`);
    return { rowsVar, ent: undefined };
  }
  const keyAttr = pySafeIdent(ent.keyField);
  const ck = JSON.stringify(entityKeyStr(ent.area, ent.name));
  const nextMode = ent.isLocal ? (ctx.inNext ? 'always' : ctx.dynamicInNext ? 'dynamic' : 'never') : 'never';
  const emitEntityKeyRead = (p: string, kVar: string): string => {
    const rVar = nextTmp(ctx, '_r');
    lines.push(
      `${p}${rVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kVar}, lambda _kv=${kVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${ck})`,
    );
    if (nextMode === 'always') lines.push(`${p}${rVar} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kVar}, ${rVar})`);
    else if (nextMode === 'dynamic')
      lines.push(`${p}if _in_next: ${rVar} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kVar}, ${rVar})`);
    return rVar;
  };
  if (ap.kind === 'by_key') {
    const kExpr = compileExpr(lines, pad, ap.keyExpr, ctx);
    const kVar = nextTmp(ctx, '_k');
    lines.push(`${pad}${kVar} = ${kExpr}`);
    const rVar = emitEntityKeyRead(pad, kVar);
    lines.push(`${pad}${rowsVar} = [${rVar}] if ${rVar} is not None else []`);
    return { rowsVar, ent };
  }
  if (ap.kind === 'by_keys') {
    const ksExpr = compileExpr(lines, pad, ap.keysExpr, ctx);
    const kVar = nextTmp(ctx, '_k');
    lines.push(`${pad}${rowsVar}: list[Any] = []`, `${pad}for ${kVar} in _canon_to_list(${ksExpr}):`);
    const rVar = emitEntityKeyRead(`${pad}    `, kVar);
    lines.push(`${pad}    if ${rVar} is not None: ${rowsVar}.append(${rVar})`);
    return { rowsVar, ent };
  }
  if (ap.kind === 'by_index') {
    const idx = ent.indexes.find(i => i.name === ap.indexName);
    if (idx !== undefined) {
      const eqVals = ap.eqPrefix.map(eq => ({ field: eq.field, val: compileExpr(lines, pad, eq.expr, ctx) }));
      const inVal = ap.inField !== undefined ? { field: ap.inField.field, val: compileExpr(lines, pad, ap.inField.expr, ctx) } : undefined;
      const rngLower = ap.rangeField?.lower
        ? { op: ap.rangeField.lower.op, val: compileExpr(lines, pad, ap.rangeField.lower.expr, ctx) }
        : undefined;
      const rngUpper = ap.rangeField?.upper
        ? { op: ap.rangeField.upper.op, val: compileExpr(lines, pad, ap.rangeField.upper.expr, ctx) }
        : undefined;
      const emitOverlayIndexFilter = (p: string): void => {
        const rawVar = nextTmp(ctx, '_raw');
        const ovVar = nextTmp(ctx, '_ov');
        lines.push(
          `${p}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`,
          `${p}for _cr in ${rawVar}: _batch.cache_row(${ck}, _cr.${keyAttr}, _cr)`,
          `${p}${rowsVar} = []`,
          `${p}for ${ovVar} in _batch.overlay_rows(${JSON.stringify(ent.name)}, ${JSON.stringify(keyAttr)}, ${rawVar}):`,
        );
        for (const eq of eqVals) lines.push(`${p}    if ${ovVar}.${pySafeIdent(eq.field)} != (${eq.val}): continue`);
        if (inVal !== undefined) lines.push(`${p}    if ${ovVar}.${pySafeIdent(inVal.field)} not in (${inVal.val}): continue`);
        if (ap.rangeField !== undefined) {
          const colPy = pySafeIdent(ap.rangeField.field);
          const colMeta = ent.nonGhostFields.find(f => f.name === ap.rangeField!.field);
          const om = colMeta !== undefined ? ordMapForType(colMeta.field.type, ctx) : null;
          const lhs = om !== null ? `${om}[${ovVar}.${colPy}]` : `${ovVar}.${colPy}`;
          if (rngLower !== undefined) {
            const rhs = om !== null ? `${om}[${rngLower.val}]` : `(${rngLower.val})`;
            lines.push(`${p}    if not (${lhs} ${rngLower.op} ${rhs}): continue`);
          }
          if (rngUpper !== undefined) {
            const rhs = om !== null ? `${om}[${rngUpper.val}]` : `(${rngUpper.val})`;
            lines.push(`${p}    if not (${lhs} ${rngUpper.op} ${rhs}): continue`);
          }
        }
        lines.push(`${p}    ${rowsVar}.append(${ovVar})`);
      };
      const emitPreIndexFetch = (p: string): void => {
        const kwargs = eqVals.map(eq => `${pySafeIdent(eq.field)}=${eq.val}`);
        if (inVal !== undefined) kwargs.push(`${pySafeIdent(inVal.field)}_in=tuple(${inVal.val})`);
        if (ap.rangeField !== undefined) {
          const lb = rngLower !== undefined ? `(${JSON.stringify(rngLower.op)}, ${rngLower.val})` : 'None';
          const ub = rngUpper !== undefined ? `(${JSON.stringify(rngUpper.op)}, ${rngUpper.val})` : 'None';
          kwargs.push(`${pySafeIdent(ap.rangeField.field)}_range=RangeBound(lower=${lb}, upper=${ub})`);
        }
        const rawVar = nextTmp(ctx, '_raw');
        lines.push(
          `${p}${rawVar} = await _tx.${idx.methodName}(${idx.queryClass}(${kwargs.join(', ')}))`,
          `${p}for _cr in ${rawVar}: _batch.cache_row(${ck}, _cr.${keyAttr}, _cr)`,
          `${p}${rowsVar} = list(${rawVar})`,
        );
      };
      if (nextMode === 'always') emitOverlayIndexFilter(pad);
      else if (nextMode === 'dynamic') {
        lines.push(`${pad}if _in_next:`);
        emitOverlayIndexFilter(`${pad}    `);
        lines.push(`${pad}else:`);
        emitPreIndexFetch(`${pad}    `);
      } else emitPreIndexFetch(pad);
      return { rowsVar, ent };
    }
  }
  const rawVar = nextTmp(ctx, '_raw');
  lines.push(
    `${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`,
    `${pad}for _cr in ${rawVar}: _batch.cache_row(${ck}, _cr.${keyAttr}, _cr)`,
    nextMode === 'always'
      ? `${pad}${rowsVar} = _batch.overlay_rows(${JSON.stringify(ent.name)}, ${JSON.stringify(keyAttr)}, ${rawVar})`
      : nextMode === 'dynamic'
        ? `${pad}${rowsVar} = _batch.overlay_rows(${JSON.stringify(ent.name)}, ${JSON.stringify(keyAttr)}, ${rawVar}) if _in_next else list(${rawVar})`
        : `${pad}${rowsVar} = list(${rawVar})`,
  );
  return { rowsVar, ent };
}

/** Emits a loop over an indexed entity access path or an arbitrary iterable. */
export function emitIndexedLoop(
  lines: string[],
  pad: string,
  item: string,
  ap: ResolvedAccessPath | undefined,
  iter: IrExpr,
  where: IrExpr | undefined,
  ctx: CmdCtx,
  compileExpr: ExprCompiler,
): { readonly subCtx: CmdCtx; readonly bodyPad: string } {
  const bodyPad = `${pad}    `;
  if (ap !== undefined) {
    const { rowsVar, ent } = emitAccessPathFetch(lines, pad, ap, ctx, compileExpr);
    const rowVar = nextTmp(ctx, '_row');
    const keyVar = nextTmp(ctx, `_${pySafeIdent(item)}`);
    const subCtx = ent !== undefined ? withRow(ctx, item, keyVar, ent, rowVar) : withVar(ctx, item, keyVar);
    lines.push(
      `${pad}for ${rowVar} in ${rowsVar}:`,
      `${bodyPad}${keyVar} = ${rowVar}.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'}`,
    );
    if (ap.residualFilter !== undefined) {
      lines.push(`${bodyPad}if not (${compileExpr(lines, bodyPad, ap.residualFilter, subCtx)}): continue`);
    }
    return { subCtx, bodyPad };
  }
  const iterCode = compileExpr(lines, pad, iter, ctx);
  const itVar = nextTmp(ctx, `_${pySafeIdent(item)}`);
  const subCtx = withVar(ctx, item, itVar);
  lines.push(`${pad}for ${itVar} in _canon_to_list(${iterCode}):`);
  if (where !== undefined) lines.push(`${bodyPad}if not (${compileExpr(lines, bodyPad, where, subCtx)}): continue`);
  return { subCtx, bodyPad };
}

/** Compiles a builtin call inside an async StorePort command/query/rule body. */
export function compileBuiltinAsync(
  lines: string[],
  pad: string,
  name: string,
  args: readonly IrExpr[],
  ctx: CmdCtx,
  compileExpr: ExprCompiler,
  ap?: ResolvedAccessPath,
  resType?: SemType,
): string {
  const c = (e: IrExpr) => compileExpr(lines, pad, e, ctx);
  switch (name) {
    case 'next_seq':
      if (args[0]?.kind === 'state_field') {
        const tmp = nextTmp(ctx, '_seq');
        lines.push(`${pad}${tmp} = await _batch.next_seq(${JSON.stringify(args[0].field)})`);
        return tmp;
      }
      throw new Error('next_seq target must be a state field');
    case 'next':
      return args[0] !== undefined ? compileExpr(lines, pad, args[0], { ...ctx, inNext: true }) : 'None';
    case 'some':
    case '__unwrap_some':
      return args[0] !== undefined ? c(args[0]) : 'None';
    case 'ok':
      return `{"ok": True, "value": ${args[0] !== undefined ? c(args[0]) : 'None'}}`;
    case 'err':
      return `{"ok": False, "value": ${args[0] !== undefined ? c(args[0]) : 'None'}}`;
    case 'is_ok':
      return `(isinstance(_r := (${c(args[0]!)}), dict) and _r.get("ok") is True)`;
    case 'is_err':
      return `(isinstance(_r := (${c(args[0]!)}), dict) and _r.get("ok") is False)`;
    case 'unwrap_or': {
      const tv = nextTmp(ctx, '_opt');
      lines.push(`${pad}${tv} = ${c(args[0]!)}`);
      return `(${tv} if ${tv} is not None else (${c(args[1]!)}))`;
    }
    case 'to_set': {
      const a0u = unwrapType(args[0]!.type);
      const elemT = a0u.kind === 'list' || a0u.kind === 'set' ? a0u.elem : args[0]!.type;
      const om = ordMapForType(elemT, ctx);
      return `_canon_to_set(${c(args[0]!)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'to_list': {
      const a0u = unwrapType(args[0]!.type);
      const om = a0u.kind === 'set' ? ordMapForType(a0u.elem, ctx) : null;
      return `_canon_to_list(${c(args[0]!)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'size':
    case 'count':
    case 'len':
      return `len(${c(args[0]!)})`;
    case 'is_empty':
      return `(len(${c(args[0]!)}) == 0)`;
    case 'sum': {
      const colU = unwrapType(args[0]!.type),
        elU = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : undefined;
      return elU?.kind === 'decimal' ? `_canon_sum_decimal(${c(args[0]!)}, ${elU.scale})` : `sum(${c(args[0]!)}, 0)`;
    }
    case 'first': {
      const tv = nextTmp(ctx, '_xs');
      lines.push(`${pad}${tv} = ${c(args[0]!)}`);
      return `(${tv}[0] if len(${tv}) > 0 else None)`;
    }
    case 'last': {
      const tv = nextTmp(ctx, '_xs');
      lines.push(`${pad}${tv} = ${c(args[0]!)}`);
      return `(${tv}[-1] if len(${tv}) > 0 else None)`;
    }
    case 'nth': {
      const tv = nextTmp(ctx, '_xs'),
        iv = nextTmp(ctx, '_idx');
      lines.push(`${pad}${tv} = ${c(args[0]!)}`, `${pad}${iv} = ${c(args[1]!)}`);
      return `(${tv}[${iv}] if 0 <= ${iv} < len(${tv}) else None)`;
    }
    case 'slice':
      return `(${c(args[0]!)})[max(0, ${c(args[1]!)}):max(0, ${c(args[2]!)})]`;
    case 'flatten':
      return `tuple(_y for _x in (${c(args[0]!)}) for _y in _x)`;
    case 'union_all': {
      const outerU = unwrapType(args[0]!.type);
      const innerU = outerU.kind === 'list' || outerU.kind === 'set' ? unwrapType(outerU.elem) : undefined;
      const om = innerU !== undefined && (innerU.kind === 'list' || innerU.kind === 'set') ? ordMapForType(innerU.elem, ctx) : null;
      const gen = `_y for _x in (${c(args[0]!)}) for _y in _x`;
      return `_canon_to_set(${wrapGenExpr(gen, ctx)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'disjoint':
      return `(not any(_x in (${c(args[1]!)}) for _x in (${c(args[0]!)})))`;
    case 'subset_of':
      return `all(_x in (${c(args[1]!)}) for _x in (${c(args[0]!)}))`;
    case 'contains':
      return `((${c(args[1]!)}) in (${c(args[0]!)}))`;
    case 'starts_with':
      return `(${c(args[0]!)}).startswith(${c(args[1]!)})`;
    case 'ends_with':
      return `(${c(args[0]!)}).endswith(${c(args[1]!)})`;
    case 'concat':
      return `(tuple(${c(args[0]!)}) + tuple(${c(args[1]!)}))`;
    case 'concat_str':
      return `((${c(args[0]!)}) + (${c(args[1]!)}))`;
    case 'int_to_str':
      return `str(${c(args[0]!)})`;
    case 'join_str':
      return `(${c(args[1]!)}).join(${c(args[0]!)})`;
    case 'slice_str':
      return `(lambda _s, _st, _en: (lambda _lo: _s[_lo:max(_lo, min(_en, len(_s)))])(max(0, min(_st, len(_s)))))(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'index_of_str':
      return `(lambda _s, _sub, _f=0: (lambda _st: None if _st > len(_s) else (_st if _sub == "" else (lambda _i: None if _i < 0 else _i)(_s.find(_sub, _st))))(max(0, _f)))(${args.map(a => c(a)).join(', ')})`;
    case 'trim':
      return `(${c(args[0]!)}).strip()`;
    case 'lower_ascii':
      return `(${c(args[0]!)}).lower()`;
    case 'upper_ascii':
      return `(${c(args[0]!)}).upper()`;
    case 'timestamp_of':
    case 'duration_of':
    case 'ticks_of':
      return c(args[0]!);
    case 'abs':
      return unwrapType(args[0]!.type).kind === 'decimal' ? `_canon_abs_decimal(${c(args[0]!)})` : `abs(${c(args[0]!)})`;
    case 'neg':
      return unwrapType(args[0]!.type).kind === 'decimal' ? `_canon_neg_decimal(${c(args[0]!)})` : `(-(${c(args[0]!)}))`;
    case 'min':
    case 'max': {
      const om = ordMapForType(args[0]!.type, ctx) ?? ordMapForType(args[1]!.type, ctx);
      return om !== null ? `${name}(${c(args[0]!)}, ${c(args[1]!)}, key=lambda _x: ${om}[_x])` : `${name}(${c(args[0]!)}, ${c(args[1]!)})`;
    }
    case 'min_of':
    case 'max_of': {
      const fn = name === 'min_of' ? 'min' : 'max',
        tv = nextTmp(ctx, '_xs'),
        om = ordMapForType(args[1]!.type, ctx);
      lines.push(`${pad}${tv} = ${c(args[0]!)}`);
      return `(${fn}(${tv}${om !== null ? `, key=lambda _x: ${om}[_x]` : ''}) if len(${tv}) > 0 else (${c(args[1]!)}))`;
    }
    case 'list_take':
      return `tuple((${c(args[0]!)})[:max(0, ${c(args[1]!)})])`;
    case 'round_decimal':
      return `_canon_round_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'div_decimal':
      return `_canon_div_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)}, ${c(args[3]!)})`;
    case 'fit_decimal':
      return `_canon_fit_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'decimal_from_int':
      return `_canon_decimal_from_int(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'join':
    case 'meet': {
      const resU = resType !== undefined ? unwrapType(resType) : { kind: 'never' as const };
      const arg0U = unwrapType(args[0]!.type);
      const lt = arg0U.kind === 'lattice' ? arg0U : resU;
      const a = c(args[0]!);
      const b = c(args[1]!);
      if (lt.kind !== 'lattice') return a;
      const pyName = ctx.helperNameByKey.get(entityKeyStr(lt.area, lt.name));
      if (pyName === undefined) return a;
      if ((name === 'join' ? lt.joinMatrix : lt.meetMatrix) !== undefined) {
        const mat = name === 'join' ? `${pyName}_JOIN` : `${pyName}_MEET`;
        return `${pyName}_MEMBERS[${mat}[${pyName}_ORDINAL[${a}]][${pyName}_ORDINAL[${b}]]]`;
      }
      const op = name === 'join' ? '>=' : '<=';
      return `(lambda _x, _y: _x if ${pyName}_ORDINAL[_x] ${op} ${pyName}_ORDINAL[_y] else _y)(${a}, ${b})`;
    }
    case 'join_of':
    case 'meet_of': {
      const resU = resType !== undefined ? unwrapType(resType) : { kind: 'never' as const };
      const colU = unwrapType(args[0]!.type);
      const candT = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : resU;
      const lt = candT.kind === 'lattice' ? candT : resU;
      const xs = c(args[0]!);
      const df = c(args[1]!);
      if (lt.kind !== 'lattice') return df;
      const pyName = ctx.helperNameByKey.get(entityKeyStr(lt.area, lt.name));
      if (pyName === undefined) return df;
      if ((name === 'join_of' ? lt.joinMatrix : lt.meetMatrix) !== undefined) {
        const mat = name === 'join_of' ? `${pyName}_JOIN` : `${pyName}_MEET`;
        return `(lambda _xs: ([_acc := _xs[0]] + [(_acc := ${pyName}_MEMBERS[${mat}[${pyName}_ORDINAL[_acc]][${pyName}_ORDINAL[_x]]]) for _x in _xs[1:]])[-1] if len(_xs) > 0 else (${df}))(_canon_to_list(${xs}))`;
      }
      const pickFn = name === 'join_of' ? 'max' : 'min';
      return `(lambda _xs: ${pickFn}(_xs, key=lambda _x: ${pyName}_ORDINAL[_x]) if len(_xs) > 0 else (${df}))(_canon_to_list(${xs}))`;
    }
    case 'abs_decimal':
      return `_canon_abs_decimal(${c(args[0]!)})`;
    case 'interval_of': {
      const om = ordMapForType(args[0]!.type, ctx);
      return `_interval_of(${c(args[0]!)}, ${c(args[1]!)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'interval_is_empty':
    case 'interval_overlaps':
    case 'interval_contains_elem':
    case 'interval_contains':
    case 'interval_adjacent':
    case 'interval_intersect': {
      const iu = unwrapType(args[0]!.type);
      const om = iu.kind === 'interval' ? ordMapForType(iu.elem, ctx) : null;
      return `_${name}(${args.map(a => c(a)).join(', ')}${om !== null ? `, ${om}` : ''})`;
    }
    case 'interval_span':
      return `_interval_span(${c(args[0]!)})`;
    case 'map_empty':
      return '()';
    case 'get':
      return `_map_get(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'put': {
      const mu = unwrapType(args[0]!.type);
      const om = mu.kind === 'map' ? ordMapForType(mu.key, ctx) : ordMapForType(args[1]!.type, ctx);
      return `_map_put(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'remove':
      return `_map_remove(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'keys': {
      const mu = unwrapType(args[0]!.type),
        om = mu.kind === 'map' ? ordMapForType(mu.key, ctx) : null;
      return `_canon_to_set(${wrapGenExpr(`_k for _k, _ in (${c(args[0]!)})`, ctx)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'values': {
      const mu = unwrapType(args[0]!.type),
        om = mu.kind === 'map' ? ordMapForType(mu.value, ctx) : null;
      return `_canon_to_set(${wrapGenExpr(`_v for _, _v in (${c(args[0]!)})`, ctx)}${om !== null ? `, ${om}` : ''})`;
    }
    case 'entries':
      return c(args[0]!);
    case 'bytes_hex':
      return `_canon_bytes_hex(${c(args[0]!)})`;
    case 'bytes_from_hex':
      return `_canon_bytes_from_hex(${c(args[0]!)})`;
    case 'bytes_to_hex':
      return `bytes(${c(args[0]!)}).hex()`;
    case 'bytes_empty':
      return 'b""';
    case 'byte_len':
      return `len(${c(args[0]!)})`;
    case 'bytes_concat':
      return `(bytes(${c(args[0]!)}) + bytes(${c(args[1]!)}))`;
    case 'bytes_slice':
      return `bytes(${c(args[0]!)})[max(0, int(${c(args[1]!)})):max(0, int(${c(args[2]!)}))]`;
    case 'scan_all':
    case 'instances': {
      if (ap !== undefined) {
        const { rowsVar, ent } = emitAccessPathFetch(lines, pad, ap, ctx, compileExpr);
        return `tuple(_r.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'} for _r in ${rowsVar})`;
      }
      const argU = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      const ent = argU?.kind === 'entity' ? lookupEnt(ctx.meta, argU.area, argU.name) : undefined;
      if (ent === undefined) return '()';
      const rawVar = nextTmp(ctx, '_raw'),
        keyAttr = pySafeIdent(ent.keyField);
      lines.push(
        `${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`,
        `${pad}for _cr in ${rawVar}: _batch.cache_row(${JSON.stringify(entityKeyStr(ent.area, ent.name))}, _cr.${keyAttr}, _cr)`,
      );
      if (ent.isLocal && ctx.inNext) {
        lines.push(`${pad}${rawVar} = _batch.overlay_rows(${JSON.stringify(ent.name)}, ${JSON.stringify(keyAttr)}, ${rawVar})`);
      } else if (ent.isLocal && ctx.dynamicInNext) {
        lines.push(
          `${pad}if _in_next: ${rawVar} = _batch.overlay_rows(${JSON.stringify(ent.name)}, ${JSON.stringify(keyAttr)}, ${rawVar})`,
        );
      }
      return `tuple(_r.${keyAttr} for _r in ${rawVar})`;
    }
    case 'live': {
      const argU = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      const ent = argU?.kind === 'entity' ? lookupEnt(ctx.meta, argU.area, argU.name) : undefined;
      if (ent === undefined) return 'False';
      const kv = nextTmp(ctx, '_lk'),
        rv = nextTmp(ctx, '_live');
      lines.push(
        `${pad}${kv} = ${c(args[0]!)}`,
        `${pad}${rv} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kv}, lambda _kv=${kv}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`,
      );
      if (ent.isLocal && ctx.inNext) {
        lines.push(`${pad}${rv} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kv}, ${rv})`);
      } else if (ent.isLocal && ctx.dynamicInNext) {
        lines.push(`${pad}if _in_next: ${rv} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kv}, ${rv})`);
      }
      return `(${rv} is not None)`;
    }
    default:
      throw new Error(`Unsupported builtin "${name}" in StorePort codegen`);
  }
}

/** Compiles a `list_*` combinator expression inside an async StorePort body. */
export function compileCombinatorAsync(
  lines: string[],
  pad: string,
  expr: Extract<IrExpr, { kind: 'combinator' }>,
  ctx: CmdCtx,
  compileExpr: ExprCompiler,
): string {
  const xsCode = compileExpr(lines, pad, expr.list, ctx),
    itVar = nextTmp(ctx, `_${pySafeIdent(expr.itemParam)}`);
  const subCtx = withVar(ctx, expr.itemParam, itVar),
    outVar = nextTmp(ctx, '_cb'),
    bPad = `${pad}    `;
  const kind = expr.combinator;
  if (kind === 'list_fold') {
    const accVar = nextTmp(ctx, `_${pySafeIdent(expr.accParam ?? 'acc')}`);
    lines.push(`${pad}${accVar} = ${compileExpr(lines, pad, expr.init!, ctx)}`, `${pad}for ${itVar} in (${xsCode}):`);
    lines.push(`${bPad}${accVar} = ${compileExpr(lines, bPad, expr.body, withVar(subCtx, expr.accParam ?? 'acc', accVar))}`);
    return accVar;
  }
  if (kind === 'list_partition') {
    const y = nextTmp(ctx, '_yes'),
      n = nextTmp(ctx, '_no');
    lines.push(`${pad}${y}: list[Any] = []; ${n}: list[Any] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    lines.push(`${bPad}(${y} if (${compileExpr(lines, bPad, expr.body, subCtx)}) else ${n}).append(${itVar})`);
    return `(tuple(${y}), tuple(${n}))`;
  }
  if (kind === 'list_dedup_by') {
    const seen = nextTmp(ctx, '_seen'),
      dk = nextTmp(ctx, '_dk');
    lines.push(`${pad}${seen}: set[tuple[Any, ...]] = set(); ${outVar}: list[Any] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    const kv = compileExpr(lines, bPad, expr.body, subCtx);
    lines.push(`${bPad}${dk} = _canon_sem_key(${kv})`, `${bPad}if ${dk} not in ${seen}: ${seen}.add(${dk}); ${outVar}.append(${itVar})`);
    return `tuple(${outVar})`;
  }
  if (kind === 'list_group_by') {
    const grp = nextTmp(ctx, '_grp'),
      gkeys = nextTmp(ctx, '_gk'),
      om = ordMapForType(expr.keyType ?? expr.body.type, ctx),
      omArg = om !== null ? `, ${om}` : '';
    lines.push(
      `${pad}${grp}: dict[tuple[Any, ...], list[Any]] = {}; ${gkeys}: dict[tuple[Any, ...], Any] = {}`,
      `${pad}for ${itVar} in (${xsCode}):`,
    );
    const kv = compileExpr(lines, bPad, expr.body, subCtx),
      kval = nextTmp(ctx, '_k'),
      ks = nextTmp(ctx, '_ks');
    lines.push(
      `${bPad}${kval} = ${kv}; ${ks} = _canon_sem_key(${kval}${omArg})`,
      `${bPad}if ${ks} not in ${gkeys}: ${gkeys}[${ks}] = ${kval}`,
      `${bPad}${grp}.setdefault(${ks}, []).append(${itVar})`,
    );
    return `tuple((${gkeys}[_sk], tuple(${grp}[_sk])) for _sk in sorted(${grp}.keys()))`;
  }
  if (kind === 'list_sort_by') {
    const pairs = nextTmp(ctx, '_sp'),
      specs = expr.sortKeys ?? [
        { direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? { kind: 'error' as const }, span: expr.span },
      ];
    lines.push(`${pad}${pairs}: list[tuple[Any, Any]] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    const parts = specs.map(sk => {
      const k = compileExpr(lines, bPad, sk.expr, subCtx),
        om = ordMapForType(sk.keyType, ctx);
      const ordK = om !== null ? `${om}[${k}]` : k;
      return sk.direction === 'desc' ? `_DescKey(${ordK})` : ordK;
    });
    lines.push(`${bPad}${pairs}.append((${tupleLit(parts)}, ${itVar}))`);
    return `tuple(_it for _, _it in sorted(${pairs}, key=lambda _p: _p[0]))`;
  }
  if (kind === 'list_min_by' || kind === 'list_max_by') {
    const bk = nextTmp(ctx, '_bk'),
      hasV = nextTmp(ctx, '_has'),
      om = ordMapForType(expr.keyType ?? expr.body.type, ctx);
    lines.push(`${pad}${hasV} = False; ${outVar}: Any = None; ${bk}: Any = None`, `${pad}for ${itVar} in (${xsCode}):`);
    const kv = compileExpr(lines, bPad, expr.body, subCtx);
    const cmpVal = om !== null ? `${om}[${kv}]` : kv,
      bestVal = om !== null ? `${om}[${bk}]` : bk;
    lines.push(
      `${bPad}if not ${hasV} or (${cmpVal}) ${kind === 'list_max_by' ? '>' : '<'} (${bestVal}): ${hasV} = True; ${outVar} = ${itVar}; ${bk} = ${kv}`,
    );
    return outVar;
  }
  const init =
    kind === 'list_all' ? 'True' : kind === 'list_any' ? 'False' : kind === 'list_count' ? '0' : kind === 'list_find' ? 'None' : '[]';
  lines.push(`${pad}${outVar}: Any = ${init}`, `${pad}for ${itVar} in (${xsCode}):`);
  const bv = compileExpr(lines, bPad, expr.body, subCtx);
  const step =
    kind === 'list_map'
      ? `${outVar}.append(${bv})`
      : kind === 'list_flat_map'
        ? `${outVar}.extend(${bv})`
        : kind === 'list_filter'
          ? `if (${bv}): ${outVar}.append(${itVar})`
          : kind === 'list_count'
            ? `if (${bv}): ${outVar} += 1`
            : kind === 'list_find'
              ? `if (${bv}): ${outVar} = ${itVar}; break`
              : kind === 'list_all'
                ? `if not (${bv}): ${outVar} = False; break`
                : `if (${bv}): ${outVar} = True; break`;
  lines.push(`${bPad}${step}`);
  return kind === 'list_map' || kind === 'list_filter' || kind === 'list_flat_map' ? `tuple(${outVar})` : outVar;
}
