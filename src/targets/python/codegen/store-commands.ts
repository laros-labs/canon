import type { ProgramEnv } from '../../../core/env.ts';
import type { IrAction, IrEffect, IrExpr, IrPreEffect, IrQuery, IrRule, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { collectPyStoreReachable, compilePatternCondPy, emitBatchBuilderClass, PY_STORE_COMMANDS_RUNTIME } from './store-commands-runtime.ts';
import { entityKeyStr, pySafeIdent, pyStoreType, toPascal, toSnake, type StoreAreaMeta, type StoreEntityMeta } from './store-types.ts';

interface CmdCtx {
  readonly meta: StoreAreaMeta;
  readonly program: ProgramEnv;
  readonly helperNameByKey: ReadonlyMap<string, string>;
  readonly vars: ReadonlyMap<string, string>;
  readonly knownRows: ReadonlyMap<string, { readonly ent: StoreEntityMeta; readonly rowVar: string }>;
  readonly tmp: { n: number };
  readonly inNext: boolean;
  readonly stateVar: string;
}

const nextTmp = (ctx: CmdCtx, prefix = '_t'): string => `${prefix}${++ctx.tmp.n}`;
const withVar = (ctx: CmdCtx, name: string, pyName: string): CmdCtx => ({ ...ctx, vars: new Map(ctx.vars).set(name, pyName) });
const withRow = (ctx: CmdCtx, name: string, pyName: string, ent: StoreEntityMeta, rowVar: string): CmdCtx => ({
  ...ctx,
  vars: new Map(ctx.vars).set(name, pyName),
  knownRows: new Map(ctx.knownRows).set(name, { ent, rowVar }),
});
const tupleLit = (els: readonly string[]): string => (els.length === 0 ? '()' : els.length === 1 ? `(${els[0]!},)` : `(${els.join(', ')})`);
const lookupEnt = (meta: StoreAreaMeta, area: string, name: string) => meta.allEntitiesByKey.get(entityKeyStr(area, name));
const isPubDecl = (meta: StoreAreaMeta, kind: 'ActionDecl' | 'QueryDecl', name: string) =>
  meta.area.spec.decls.some(d => d.kind === kind && d.name.name === name && d.isPub === true);

function ordMapForType(t: SemType, ctx: CmdCtx): string | null {
  const u = unwrapType(t);
  if (u.kind === 'enum' || u.kind === 'lattice') {
    const pyName = ctx.helperNameByKey.get(entityKeyStr(u.area, u.name));
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  if (u.kind === 'subset') {
    const pyName = ctx.helperNameByKey.get(entityKeyStr(u.parentEnum.area, u.parentEnum.name));
    return pyName !== undefined ? `${pyName}_ORDINAL` : null;
  }
  return null;
}

function emitAccessPathFetch(lines: string[], pad: string, ap: ResolvedAccessPath, ctx: CmdCtx): { rowsVar: string; ent: StoreEntityMeta | undefined } {
  const ent = lookupEnt(ctx.meta, ap.area, ap.entity), rowsVar = nextTmp(ctx, '_rows');
  if (ent === undefined) { lines.push(`${pad}${rowsVar}: list[Any] = []`); return { rowsVar, ent: undefined }; }
  const keyAttr = pySafeIdent(ent.keyField), ck = JSON.stringify(entityKeyStr(ent.area, ent.name));
  if (ap.kind === 'by_key') {
    const kExpr = compileExprAsync(lines, pad, ap.keyExpr, ctx), kVar = nextTmp(ctx, '_k'), rVar = nextTmp(ctx, '_r');
    lines.push(`${pad}${kVar} = ${kExpr}`, `${pad}${rVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kVar}, lambda _kv=${kVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${ck})`, `${pad}${rowsVar} = [${rVar}] if ${rVar} is not None else []`);
    return { rowsVar, ent };
  }
  if (ap.kind === 'by_keys') {
    const ksExpr = compileExprAsync(lines, pad, ap.keysExpr, ctx), kVar = nextTmp(ctx, '_k'), rVar = nextTmp(ctx, '_r');
    lines.push(`${pad}${rowsVar}: list[Any] = []`, `${pad}for ${kVar} in _canon_to_list(${ksExpr}):`, `${pad}    ${rVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kVar}, lambda _kv=${kVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${ck})`, `${pad}    if ${rVar} is not None: ${rowsVar}.append(${rVar})`);
    return { rowsVar, ent };
  }
  if (ap.kind === 'by_index') {
    const idx = ent.indexes.find(i => i.name === ap.indexName);
    if (idx !== undefined) {
      const kwargs = ap.eqPrefix.map(eq => `${pySafeIdent(eq.field)}=${compileExprAsync(lines, pad, eq.expr, ctx)}`);
      if (ap.inField !== undefined) kwargs.push(`${pySafeIdent(ap.inField.field)}_in=tuple(${compileExprAsync(lines, pad, ap.inField.expr, ctx)})`);
      if (ap.rangeField !== undefined) {
        const lb = ap.rangeField.lower ? `(${JSON.stringify(ap.rangeField.lower.op)}, ${compileExprAsync(lines, pad, ap.rangeField.lower.expr, ctx)})` : 'None';
        const ub = ap.rangeField.upper ? `(${JSON.stringify(ap.rangeField.upper.op)}, ${compileExprAsync(lines, pad, ap.rangeField.upper.expr, ctx)})` : 'None';
        kwargs.push(`${pySafeIdent(ap.rangeField.field)}_range=RangeBound(lower=${lb}, upper=${ub})`);
      }
      const rawVar = nextTmp(ctx, '_raw');
      lines.push(`${pad}${rawVar} = await _tx.${idx.methodName}(${idx.queryClass}(${kwargs.join(', ')}))`, `${pad}for _cr in ${rawVar}: _batch.cache_row(${ck}, _cr.${keyAttr}, _cr)`, `${pad}${rowsVar} = list(${rawVar})`);
      return { rowsVar, ent };
    }
  }
  const rawVar = nextTmp(ctx, '_raw');
  lines.push(`${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`, `${pad}for _cr in ${rawVar}: _batch.cache_row(${ck}, _cr.${keyAttr}, _cr)`, `${pad}${rowsVar} = list(${rawVar})`);
  return { rowsVar, ent };
}

function compileBuiltinAsync(lines: string[], pad: string, name: string, args: readonly IrExpr[], ctx: CmdCtx, ap?: ResolvedAccessPath): string {
  const c = (e: IrExpr) => compileExprAsync(lines, pad, e, ctx);
  switch (name) {
    case 'next_seq':
      if (args[0]?.kind === 'state_field') { const tmp = nextTmp(ctx, '_seq'); lines.push(`${pad}${tmp} = await _batch.next_seq(${JSON.stringify(args[0].field)})`); return tmp; }
      throw new Error('next_seq target must be a state field');
    case 'next': return args[0] !== undefined ? compileExprAsync(lines, pad, args[0], { ...ctx, inNext: true }) : 'None';
    case 'some': case '__unwrap_some': return args[0] !== undefined ? c(args[0]) : 'None';
    case 'ok': return `{"ok": True, "value": ${args[0] !== undefined ? c(args[0]) : 'None'}}`;
    case 'err': return `{"ok": False, "value": ${args[0] !== undefined ? c(args[0]) : 'None'}}`;
    case 'is_ok': return `(isinstance(_r := (${c(args[0]!)}), dict) and _r.get("ok") is True)`;
    case 'is_err': return `(isinstance(_r := (${c(args[0]!)}), dict) and _r.get("ok") is False)`;
    case 'unwrap_or': { const tv = nextTmp(ctx, '_opt'); lines.push(`${pad}${tv} = ${c(args[0]!)}`); return `(${tv} if ${tv} is not None else (${c(args[1]!)}))`; }
    case 'to_set': { const om = ordMapForType(args[0]!.type, ctx); return `_canon_to_set(${c(args[0]!)}${om !== null ? `, ${om}` : ''})`; }
    case 'to_list': { const a0u = unwrapType(args[0]!.type); const om = a0u.kind === 'set' ? ordMapForType(a0u.elem, ctx) : null; return `_canon_to_list(${c(args[0]!)}${om !== null ? `, ${om}` : ''})`; }
    case 'size': case 'count': case 'len': return `len(${c(args[0]!)})`;
    case 'is_empty': return `(len(${c(args[0]!)}) == 0)`;
    case 'sum': {
      const colU = unwrapType(args[0]!.type), elU = colU.kind === 'set' || colU.kind === 'list' ? unwrapType(colU.elem) : undefined;
      return elU?.kind === 'decimal' ? `_canon_sum_decimal(${c(args[0]!)}, ${elU.scale})` : `sum(${c(args[0]!)}, 0)`;
    }
    case 'first': { const tv = nextTmp(ctx, '_xs'); lines.push(`${pad}${tv} = ${c(args[0]!)}`); return `(${tv}[0] if len(${tv}) > 0 else None)`; }
    case 'last': { const tv = nextTmp(ctx, '_xs'); lines.push(`${pad}${tv} = ${c(args[0]!)}`); return `(${tv}[-1] if len(${tv}) > 0 else None)`; }
    case 'nth': { const tv = nextTmp(ctx, '_xs'), iv = nextTmp(ctx, '_idx'); lines.push(`${pad}${tv} = ${c(args[0]!)}`, `${pad}${iv} = ${c(args[1]!)}`); return `(${tv}[${iv}] if 0 <= ${iv} < len(${tv}) else None)`; }
    case 'slice': return `(${c(args[0]!)})[max(0, ${c(args[1]!)}):max(0, ${c(args[2]!)})]`;
    case 'flatten': return `tuple(_y for _x in (${c(args[0]!)}) for _y in _x)`;
    case 'union_all': return `_canon_to_set(_y for _x in (${c(args[0]!)}) for _y in _x)`;
    case 'disjoint': return `(not any(_x in (${c(args[1]!)}) for _x in (${c(args[0]!)})))`;
    case 'subset_of': return `all(_x in (${c(args[1]!)}) for _x in (${c(args[0]!)}))`;
    case 'contains': return `((${c(args[1]!)}) in (${c(args[0]!)}))`;
    case 'starts_with': return `(${c(args[0]!)}).startswith(${c(args[1]!)})`;
    case 'ends_with': return `(${c(args[0]!)}).endswith(${c(args[1]!)})`;
    case 'concat': return `(tuple(${c(args[0]!)}) + tuple(${c(args[1]!)}))`;
    case 'concat_str': return `((${c(args[0]!)}) + (${c(args[1]!)}))`;
    case 'trim': return `(${c(args[0]!)}).strip()`;
    case 'lower_ascii': return `(${c(args[0]!)}).lower()`;
    case 'upper_ascii': return `(${c(args[0]!)}).upper()`;
    case 'timestamp_of': case 'duration_of': case 'ticks_of': return c(args[0]!);
    case 'abs': return unwrapType(args[0]!.type).kind === 'decimal' ? `_canon_abs_decimal(${c(args[0]!)})` : `abs(${c(args[0]!)})`;
    case 'neg': return unwrapType(args[0]!.type).kind === 'decimal' ? `_canon_neg_decimal(${c(args[0]!)})` : `(-(${c(args[0]!)}))`;
    case 'min': return `min(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'max': return `max(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'min_of': case 'max_of': {
      const fn = name === 'min_of' ? 'min' : 'max', tv = nextTmp(ctx, '_xs'), om = ordMapForType(args[1]!.type, ctx);
      lines.push(`${pad}${tv} = ${c(args[0]!)}`);
      return `(${fn}(${tv}${om !== null ? `, key=lambda _x: ${om}[_x]` : ''}) if len(${tv}) > 0 else (${c(args[1]!)}))`;
    }
    case 'list_take': return `tuple((${c(args[0]!)})[:max(0, ${c(args[1]!)})])`;
    case 'round_decimal': return `_canon_round_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'div_decimal': return `_canon_div_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)}, ${c(args[3]!)})`;
    case 'fit_decimal': return `_canon_fit_decimal(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'decimal_from_int': return `_canon_decimal_from_int(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'abs_decimal': return `_canon_abs_decimal(${c(args[0]!)})`;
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
      const argStr = args.map(a => c(a)).join(', ');
      return `_${name}(${argStr}${om !== null ? `, ${om}` : ''})`;
    }
    case 'interval_span': return `_interval_span(${c(args[0]!)})`;
    case 'map_empty': return '()';
    case 'get': return `_map_get(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'put': return `_map_put(${c(args[0]!)}, ${c(args[1]!)}, ${c(args[2]!)})`;
    case 'remove': return `_map_remove(${c(args[0]!)}, ${c(args[1]!)})`;
    case 'keys': return `_canon_to_set(_k for _k, _ in (${c(args[0]!)}))`;
    case 'values': return `_canon_to_set(_v for _, _v in (${c(args[0]!)}))`;
    case 'entries': return c(args[0]!);
    case 'scan_all': case 'instances': {
      if (ap !== undefined) {
        const { rowsVar, ent } = emitAccessPathFetch(lines, pad, ap, ctx);
        return `tuple(_r.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'} for _r in ${rowsVar})`;
      }
      const argU = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      const ent = argU?.kind === 'entity' ? lookupEnt(ctx.meta, argU.area, argU.name) : undefined;
      if (ent === undefined) return '()';
      const rawVar = nextTmp(ctx, '_raw'), keyAttr = pySafeIdent(ent.keyField);
      lines.push(`${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`, `${pad}for _cr in ${rawVar}: _batch.cache_row(${JSON.stringify(entityKeyStr(ent.area, ent.name))}, _cr.${keyAttr}, _cr)`);
      return `tuple(_r.${keyAttr} for _r in ${rawVar})`;
    }
    case 'live': {
      const argU = args[0] !== undefined ? unwrapType(args[0].type) : undefined;
      const ent = argU?.kind === 'entity' ? lookupEnt(ctx.meta, argU.area, argU.name) : undefined;
      if (ent === undefined) return 'False';
      const kv = c(args[0]!), rv = nextTmp(ctx, '_live');
      lines.push(`${pad}${rv} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kv}, lambda _kv=${kv}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`);
      return `(${rv} is not None)`;
    }
    default: throw new Error(`Unsupported builtin "${name}" in StorePort codegen`);
  }
}

function emitIndexedLoop(
  lines: string[], pad: string, item: string, ap: ResolvedAccessPath | undefined, iter: IrExpr, where: IrExpr | undefined, ctx: CmdCtx,
): { readonly subCtx: CmdCtx; readonly bodyPad: string } {
  const bodyPad = `${pad}    `;
  if (ap !== undefined) {
    const { rowsVar, ent } = emitAccessPathFetch(lines, pad, ap, ctx);
    const rowVar = nextTmp(ctx, '_row'), keyVar = nextTmp(ctx, `_${pySafeIdent(item)}`);
    const subCtx = ent !== undefined ? withRow(ctx, item, keyVar, ent, rowVar) : withVar(ctx, item, keyVar);
    lines.push(`${pad}for ${rowVar} in ${rowsVar}:`, `${bodyPad}${keyVar} = ${rowVar}.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'}`);
    if (ap.residualFilter !== undefined) lines.push(`${bodyPad}if not (${compileExprAsync(lines, bodyPad, ap.residualFilter, subCtx)}): continue`);
    return { subCtx, bodyPad };
  }
  const iterCode = compileExprAsync(lines, pad, iter, ctx), itVar = nextTmp(ctx, `_${pySafeIdent(item)}`), subCtx = withVar(ctx, item, itVar);
  lines.push(`${pad}for ${itVar} in _canon_to_list(${iterCode}):`);
  if (where !== undefined) lines.push(`${bodyPad}if not (${compileExprAsync(lines, bodyPad, where, subCtx)}): continue`);
  return { subCtx, bodyPad };
}

function compileCombinatorAsync(lines: string[], pad: string, expr: Extract<IrExpr, { kind: 'combinator' }>, ctx: CmdCtx): string {
  const xsCode = compileExprAsync(lines, pad, expr.list, ctx), itVar = nextTmp(ctx, `_${pySafeIdent(expr.itemParam)}`);
  const subCtx = withVar(ctx, expr.itemParam, itVar), outVar = nextTmp(ctx, '_cb'), bPad = `${pad}    `;
  const kind = expr.combinator;
  if (kind === 'list_fold') {
    const accVar = nextTmp(ctx, `_${pySafeIdent(expr.accParam ?? 'acc')}`);
    lines.push(`${pad}${accVar} = ${compileExprAsync(lines, pad, expr.init!, ctx)}`, `${pad}for ${itVar} in (${xsCode}):`);
    lines.push(`${bPad}${accVar} = ${compileExprAsync(lines, bPad, expr.body, withVar(subCtx, expr.accParam ?? 'acc', accVar))}`);
    return accVar;
  }
  if (kind === 'list_partition') {
    const y = nextTmp(ctx, '_yes'), n = nextTmp(ctx, '_no');
    lines.push(`${pad}${y}: list[Any] = []; ${n}: list[Any] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    lines.push(`${bPad}(${y} if (${compileExprAsync(lines, bPad, expr.body, subCtx)}) else ${n}).append(${itVar})`);
    return `(tuple(${y}), tuple(${n}))`;
  }
  if (kind === 'list_dedup_by') {
    const seen = nextTmp(ctx, '_seen');
    lines.push(`${pad}${seen}: set[Any] = set(); ${outVar}: list[Any] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    const kv = compileExprAsync(lines, bPad, expr.body, subCtx);
    lines.push(`${bPad}if ${kv} not in ${seen}: ${seen}.add(${kv}); ${outVar}.append(${itVar})`);
    return `tuple(${outVar})`;
  }
  if (kind === 'list_group_by') {
    const grp = nextTmp(ctx, '_grp');
    lines.push(`${pad}${grp}: dict[Any, list[Any]] = {}`, `${pad}for ${itVar} in (${xsCode}):`);
    lines.push(`${bPad}${grp}.setdefault(${compileExprAsync(lines, bPad, expr.body, subCtx)}, []).append(${itVar})`);
    return `tuple((k, tuple(${grp}[k])) for k in sorted(${grp}.keys()))`;
  }
  if (kind === 'list_sort_by') {
    const pairs = nextTmp(ctx, '_sp'), specs = expr.sortKeys ?? [{ direction: 'asc' as const, expr: expr.body, keyType: expr.keyType ?? { kind: 'error' as const }, span: expr.span }];
    lines.push(`${pad}${pairs}: list[tuple[Any, Any]] = []`, `${pad}for ${itVar} in (${xsCode}):`);
    const parts = specs.map(sk => {
      const k = compileExprAsync(lines, bPad, sk.expr, subCtx);
      const om = ordMapForType(sk.keyType, ctx);
      const ordK = om !== null ? `${om}[${k}]` : k;
      return sk.direction === 'desc' ? `_DescKey(${ordK})` : ordK;
    });
    lines.push(`${bPad}${pairs}.append((${tupleLit(parts)}, ${itVar}))`);
    return `tuple(_it for _, _it in sorted(${pairs}, key=lambda _p: _p[0]))`;
  }
  if (kind === 'list_min_by' || kind === 'list_max_by') {
    const bk = nextTmp(ctx, '_bk'), hasV = nextTmp(ctx, '_has'), om = ordMapForType(expr.keyType ?? expr.body.type, ctx);
    lines.push(`${pad}${hasV} = False; ${outVar}: Any = None; ${bk}: Any = None`, `${pad}for ${itVar} in (${xsCode}):`);
    const kv = compileExprAsync(lines, bPad, expr.body, subCtx);
    const cmpVal = om !== null ? `${om}[${kv}]` : kv;
    const bestVal = om !== null ? `${om}[${bk}]` : bk;
    lines.push(`${bPad}if not ${hasV} or (${cmpVal}) ${kind === 'list_max_by' ? '>' : '<'} (${bestVal}): ${hasV} = True; ${outVar} = ${itVar}; ${bk} = ${kv}`);
    return outVar;
  }
  const init = kind === 'list_all' ? 'True' : kind === 'list_any' ? 'False' : kind === 'list_count' ? '0' : kind === 'list_find' ? 'None' : '[]';
  lines.push(`${pad}${outVar}: Any = ${init}`, `${pad}for ${itVar} in (${xsCode}):`);
  const bv = compileExprAsync(lines, bPad, expr.body, subCtx);
  const step = kind === 'list_map' ? `${outVar}.append(${bv})` : kind === 'list_flat_map' ? `${outVar}.extend(${bv})`
    : kind === 'list_filter' ? `if (${bv}): ${outVar}.append(${itVar})` : kind === 'list_count' ? `if (${bv}): ${outVar} += 1`
    : kind === 'list_find' ? `if (${bv}): ${outVar} = ${itVar}; break`
    : kind === 'list_all' ? `if not (${bv}): ${outVar} = False; break` : `if (${bv}): ${outVar} = True; break`;
  lines.push(`${bPad}${step}`);
  return kind === 'list_map' || kind === 'list_filter' || kind === 'list_flat_map' ? `tuple(${outVar})` : outVar;
}

function compileExprAsync(lines: string[], pad: string, expr: IrExpr, ctx: CmdCtx): string {
  switch (expr.kind) {
    case 'unit': case 'none': return 'None';
    case 'bool': return expr.value ? 'True' : 'False';
    case 'int': return `${expr.value}`;
    case 'decimal': return `Decimal(${JSON.stringify(expr.raw)})`;
    case 'string': return JSON.stringify(expr.value);
    case 'paren': return `(${compileExprAsync(lines, pad, expr.inner, ctx)})`;
    case 'labeled': return compileExprAsync(lines, pad, expr.expr, ctx);
    case 'local': return ctx.vars.get(expr.name) ?? pySafeIdent(`v_${expr.name}`);
    case 'self': return ctx.vars.get('self') ?? 'v_self';
    case 'state_field': {
      const v = nextTmp(ctx, ctx.inNext ? '_nst' : '_st');
      lines.push(ctx.inNext ? `${pad}${v} = _batch.read_after_state(${ctx.stateVar})` : `${pad}${v} = await _batch.read_state()`);
      return `${v}.${pySafeIdent(expr.field)}`;
    }
    case 'field': {
      if (expr.targetKind === 'entity' && expr.targetName !== undefined) {
        const ent = lookupEnt(ctx.meta, expr.targetArea ?? ctx.meta.area.areaName, expr.targetName);
        if (ent !== undefined) {
          const fAttr = pySafeIdent(expr.field);
          if (!ctx.inNext && expr.target.kind === 'local') {
            const known = ctx.knownRows.get(expr.target.name);
            if (known !== undefined && known.ent.area === ent.area && known.ent.name === ent.name) return `${known.rowVar}.${fAttr}`;
          }
          const keyExpr = compileExprAsync(lines, pad, expr.target, ctx), rVar = nextTmp(ctx, '_row');
          lines.push(`${pad}${rVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyExpr}, lambda _kv=${keyExpr}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`);
          if (ctx.inNext) { const aVar = nextTmp(ctx, '_arow'); lines.push(`${pad}${aVar} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${keyExpr}, ${rVar})`); return `${aVar}.${fAttr}`; }
          return `${rVar}.${fAttr}`;
        }
      }
      return `(${compileExprAsync(lines, pad, expr.target, ctx)}).${pySafeIdent(expr.field)}`;
    }
    case 'tuple_proj': return `(${compileExprAsync(lines, pad, expr.target, ctx)})[${expr.index}]`;
    case 'record_lit': {
      const u = unwrapType(expr.type);
      const cls = u.kind === 'record' && u.name !== undefined && u.area !== undefined ? ctx.helperNameByKey.get(entityKeyStr(u.area, u.name)) : undefined;
      return cls !== undefined
        ? `${cls}(${expr.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')})`
        : `{${expr.fields.map(f => `${JSON.stringify(f.name)}: ${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')}}`;
    }
    case 'record_update': return `_dc_replace(${compileExprAsync(lines, pad, expr.target, ctx)}, ${expr.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')})`;
    case 'list_lit': case 'tuple_lit': return tupleLit(expr.elements.map(e => compileExprAsync(lines, pad, e, ctx)));
    case 'set_lit': {
      const su = unwrapType(expr.type), om = su.kind === 'set' ? ordMapForType(su.elem, ctx) : null;
      return expr.elements.length === 0 ? '()' : `_canon_to_set(${tupleLit(expr.elements.map(e => compileExprAsync(lines, pad, e, ctx)))}${om !== null ? `, ${om}` : ''})`;
    }
    case 'unary': {
      const o = compileExprAsync(lines, pad, expr.operand, ctx);
      if (expr.op === 'not') return `(not (${o}))`;
      return unwrapType(expr.operand.type).kind === 'decimal' ? `_canon_neg_decimal(${o})` : `(-(${o}))`;
    }
    case 'binary': {
      if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
        const resVar = nextTmp(ctx, '_b'), l = compileExprAsync(lines, pad, expr.left, ctx), init = expr.op === 'and' ? 'False' : 'True', cond = expr.op === 'or' ? `not (${l})` : `(${l})`;
        lines.push(`${pad}${resVar} = ${init}`, `${pad}if ${cond}:`);
        lines.push(`${pad}    ${resVar} = bool(${compileExprAsync(lines, `${pad}    `, expr.right, ctx)})`);
        return resVar;
      }
      const l = compileExprAsync(lines, pad, expr.left, ctx), r = compileExprAsync(lines, pad, expr.right, ctx);
      if (expr.op === 'div') return `_div_int(${l}, ${r})`;
      if (expr.op === 'mod') return `_mod_int(${l}, ${r})`;
      if (expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff') {
        const lu = unwrapType(expr.leftType), om = lu.kind === 'set' || lu.kind === 'list' ? ordMapForType(lu.elem, ctx) : null, os = om !== null ? `, ${om}` : '';
        return expr.op === 'union' ? `_canon_to_set(tuple(${l}) + tuple(${r})${os})` : `_canon_to_set(_x for _x in (${l}) if _x ${expr.op === 'inter' ? 'in' : 'not in'} (${r})${os})`;
      }
      if (expr.op === '..') return '()';
      if (expr.op === '+' || expr.op === '-' || expr.op === '*') {
        if (unwrapType(expr.leftType).kind === 'decimal' || unwrapType(expr.rightType).kind === 'decimal') {
          const fn = expr.op === '+' ? '_canon_add_decimal' : expr.op === '-' ? '_canon_sub_decimal' : '_canon_mul_decimal';
          return `${fn}(${l}, ${r})`;
        }
      }
      if (expr.op === '<' || expr.op === '<=' || expr.op === '>' || expr.op === '>=') {
        const om = ordMapForType(expr.leftType, ctx) ?? ordMapForType(expr.rightType, ctx);
        if (om !== null) return `(${om}[${l}] ${expr.op} ${om}[${r}])`;
      }
      return `((${l}) ${expr.op} (${r}))`;
    }
    case 'if': {
      const resVar = nextTmp(ctx, '_if'), cond = compileExprAsync(lines, pad, expr.cond, ctx);
      lines.push(`${pad}${resVar}: Any = None`, `${pad}if (${cond}):`);
      lines.push(`${pad}    ${resVar} = ${compileExprAsync(lines, `${pad}    `, expr.thenExpr, ctx)}`, `${pad}else:`);
      lines.push(`${pad}    ${resVar} = ${compileExprAsync(lines, `${pad}    `, expr.elseExpr, ctx)}`);
      return resVar;
    }
    case 'let': {
      const lv = nextTmp(ctx, `_${pySafeIdent(expr.name)}`);
      lines.push(`${pad}${lv} = ${compileExprAsync(lines, pad, expr.value, ctx)}`);
      return compileExprAsync(lines, pad, expr.body, withVar(ctx, expr.name, lv));
    }
    case 'match': {
      const scrVar = nextTmp(ctx, '_m'), resVar = nextTmp(ctx, '_mr');
      lines.push(`${pad}${scrVar} = ${compileExprAsync(lines, pad, expr.scrutinee, ctx)}`, `${pad}${resVar}: Any = None`);
      for (let i = 0; i < expr.arms.length; i++) {
        const arm = expr.arms[i]!, bindings = new Map<string, string>(), cond = compilePatternCondPy(arm.pattern, scrVar, bindings);
        lines.push(`${pad}${i === 0 ? 'if' : 'elif'} ${cond}:`);
        let subCtx = ctx;
        for (const [bn, be] of bindings) { const bv = nextTmp(ctx, `_${pySafeIdent(bn)}`); lines.push(`${pad}    ${bv} = ${be}`); subCtx = withVar(subCtx, bn, bv); }
        lines.push(`${pad}    ${resVar} = ${compileExprAsync(lines, `${pad}    `, arm.expr, subCtx)}`);
      }
      return resVar;
    }
    case 'terminal': {
      const startCode = compileExprAsync(lines, pad, expr.start, ctx), itemU = unwrapType(expr.itemType);
      const step = expr.step.kind === 'paren' ? expr.step.inner : expr.step, resVar = nextTmp(ctx, '_term');
      if (itemU.kind === 'entity' && step.kind === 'field') {
        const ent = lookupEnt(ctx.meta, itemU.area, itemU.name), ac = ent?.acyclics.find(a => a.field === step.field);
        if (ent !== undefined && ac !== undefined) {
          lines.push(`${pad}${resVar} = None if (${startCode}) is None else (await _tx.${ac.methodName}((${startCode},), ${expr.maxHops ?? ac.maxHops})).get(${startCode})`);
          return resVar;
        }
      }
      lines.push(`${pad}${resVar} = ${startCode}`);
      return resVar;
    }
    case 'set_comp': case 'list_comp': {
      const outVar = nextTmp(ctx, '_comp');
      lines.push(`${pad}${outVar}: list[Any] = []`);
      const { subCtx, bodyPad } = emitIndexedLoop(lines, pad, expr.item, expr.resolvedAccessPath, expr.iter, expr.where, ctx);
      lines.push(`${bodyPad}${outVar}.append(${compileExprAsync(lines, bodyPad, expr.expr, subCtx)})`);
      return expr.kind === 'set_comp' ? `_canon_to_set(${outVar}${ordMapForType(expr.expr.type, ctx) !== null ? `, ${ordMapForType(expr.expr.type, ctx)}` : ''})` : `tuple(${outVar})`;
    }
    case 'quantified': {
      const resVar = nextTmp(ctx, '_q'), isAll = expr.quantifier === 'all';
      lines.push(`${pad}${resVar} = ${isAll ? 'True' : 'False'}`);
      const { subCtx, bodyPad } = emitIndexedLoop(lines, pad, expr.item, expr.resolvedAccessPath, expr.iter, undefined, ctx);
      const bc = compileExprAsync(lines, bodyPad, expr.body, subCtx);
      lines.push(isAll ? `${bodyPad}if not (${bc}): ${resVar} = False; break` : `${bodyPad}if (${bc}): ${resVar} = True; break`);
      return resVar;
    }
    case 'map_of': {
      const entriesVar = nextTmp(ctx, '_mp');
      lines.push(`${pad}${entriesVar}: dict[Any, Any] = {}`);
      if (expr.comp !== undefined) {
        const c = expr.comp, { subCtx, bodyPad } = emitIndexedLoop(lines, pad, c.item, c.resolvedAccessPath, c.iter, c.where, ctx);
        const mk = compileExprAsync(lines, bodyPad, c.key, subCtx), mv = compileExprAsync(lines, bodyPad, c.value, subCtx);
        lines.push(`${bodyPad}${entriesVar}[${mk}] = ${mv}`);
      } else {
        for (const e of expr.entries) lines.push(`${pad}${entriesVar}[${compileExprAsync(lines, pad, e.key, ctx)}] = ${compileExprAsync(lines, pad, e.value, ctx)}`);
      }
      return `tuple((k, ${entriesVar}[k]) for k in sorted(${entriesVar}.keys()))`;
    }
    case 'combinator': return compileCombinatorAsync(lines, pad, expr, ctx);
    case 'builtin': return compileBuiltinAsync(lines, pad, expr.name, expr.args, ctx, expr.resolvedAccessPath);
    case 'call':
      if (expr.target.kind === 'builtin') return compileBuiltinAsync(lines, pad, expr.target.name, expr.args, ctx);
      if (expr.target.kind === 'union_variant') {
        const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx));
        return av.length === 0 ? `CanonVariant(kind=${JSON.stringify(expr.target.name)})` : `CanonVariant(kind=${JSON.stringify(expr.target.name)}, args=${tupleLit(av)})`;
      }
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') {
        const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx)), resVar = nextTmp(ctx, '_call');
        lines.push(`${pad}${resVar} = await ${expr.target.kind === 'query' ? '_query_' : '_rule_'}${toSnake(expr.target.name)}(_batch${av.length > 0 ? ', ' + av.join(', ') : ''})`);
        return resVar;
      }
      return 'None';
    case 'ctor_ref':
      return expr.ctorKind === 'enum' || expr.ctorKind === 'lattice' ? JSON.stringify(expr.memberOrVariant) : `CanonVariant(kind=${JSON.stringify(expr.memberOrVariant)})`;
    default: return 'None';
  }
}

function emitPreEffects(lines: string[], pad: string, preEffects: readonly IrPreEffect[], ctx: CmdCtx): CmdCtx {
  let c = ctx;
  for (const pe of preEffects) {
    if (pe.kind === 'let_expr') {
      const vn = nextTmp(c, `_${pySafeIdent(pe.name)}`);
      lines.push(`${pad}${vn} = ${compileExprAsync(lines, pad, pe.value, c)}`);
      c = withVar(c, pe.name, vn);
    } else if (pe.kind === 'refuse') {
      lines.push(`${pad}if (${compileExprAsync(lines, pad, pe.condition, c)}):`);
      lines.push(`${pad}    return {"ok": False, "value": ${compileExprAsync(lines, `${pad}    `, pe.errorExpr, c)}}`);
    } else if (pe.kind === 'create') {
      const ent = lookupEnt(c.meta, pe.entityArea, pe.entityName);
      if (ent === undefined) continue;
      const vn = nextTmp(c, `_${pySafeIdent(pe.name)}`), emitC = (p: string): void => {
        const rowVar = nextTmp(c, '_crow'), keyAttr = pySafeIdent(ent.keyField);
        lines.push(`${p}${rowVar} = ${ent.rowClass}(${pe.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, p, f.value, c)}`).join(', ')})`, `${p}_batch.stage_create(${JSON.stringify(ent.name)}, ${rowVar}.${keyAttr}, ${rowVar})`, `${p}${vn} = ${rowVar}.${keyAttr}`);
      };
      if (pe.when !== undefined) { lines.push(`${pad}${vn}: Any = None`, `${pad}if (${compileExprAsync(lines, pad, pe.when, c)}):`); emitC(`${pad}    `); }
      else emitC(pad);
      c = withVar(c, pe.name, vn);
    } else if (pe.kind === 'create_each') {
      const ent = lookupEnt(c.meta, c.meta.area.areaName, pe.entityName);
      if (ent === undefined) continue;
      const vn = nextTmp(c, `_${pySafeIdent(pe.name)}`), itemVar = nextTmp(c, `_${pySafeIdent(pe.item)}`), bufVar = nextTmp(c, '_ce');
      const loopCtx = withVar(c, pe.item, itemVar), keyAttr = pySafeIdent(ent.keyField), rowVar = nextTmp(c, '_crow');
      lines.push(`${pad}${bufVar}: list[Any] = []`, `${pad}for ${itemVar} in _canon_to_list(${compileExprAsync(lines, pad, pe.iter, c)}):`);
      lines.push(
        `${pad}    ${rowVar} = ${ent.rowClass}(${pe.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, `${pad}    `, f.value, loopCtx)}`).join(', ')})`,
        `${pad}    _batch.stage_create(${JSON.stringify(ent.name)}, ${rowVar}.${keyAttr}, ${rowVar})`,
        pe.collectionKind === 'set' ? `${pad}    ${bufVar}.append((${itemVar}, ${rowVar}.${keyAttr}))` : `${pad}    ${bufVar}.append(${rowVar}.${keyAttr})`,
      );
      const ceOm = ordMapForType(pe.itemType, c);
      lines.push(pe.collectionKind === 'set' ? `${pad}${vn} = tuple(sorted(${bufVar}, key=lambda _p: ${ceOm !== null ? `${ceOm}[_p[0]]` : '_p[0]'}))` : `${pad}${vn} = tuple(${bufVar})`);
      c = withVar(c, pe.name, vn);
    }
  }
  return c;
}

function emitEffects(lines: string[], pad: string, effects: readonly IrEffect[], ctx: CmdCtx): void {
  for (const eff of effects) {
    if (eff.kind === 'ghost_block') continue;
    if (eff.kind === 'assign_state') lines.push(`${pad}_batch.stage_state(${JSON.stringify(pySafeIdent(eff.field))}, ${compileExprAsync(lines, pad, eff.value, ctx)})`);
    else if (eff.kind === 'assign_entity') {
      const ent = lookupEnt(ctx.meta, ctx.meta.area.areaName, eff.entityName), keyVar = ctx.vars.get(eff.targetVar) ?? pySafeIdent(`v_${eff.targetVar}`), val = compileExprAsync(lines, pad, eff.value, ctx);
      if (ent !== undefined) {
        const known = ctx.knownRows.get(eff.targetVar);
        if (known !== undefined && known.ent.name === ent.name) lines.push(`${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${known.rowVar})`);
        else { const bVar = nextTmp(ctx, '_before'); lines.push(`${pad}${bVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyVar}, lambda _kv=${keyVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`, `${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${bVar})`); }
      }
    } else if (eff.kind === 'destroy') {
      const ent = lookupEnt(ctx.meta, ctx.meta.area.areaName, eff.entityName), keyVar = ctx.vars.get(eff.targetVar) ?? pySafeIdent(`v_${eff.targetVar}`);
      if (ent !== undefined) { const bVar = nextTmp(ctx, '_before'); lines.push(`${pad}${bVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyVar}, lambda _kv=${keyVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`, `${pad}_batch.stage_delete(${JSON.stringify(ent.name)}, ${keyVar}, ${bVar})`); }
    } else if (eff.kind === 'block') {
      let bc = ctx;
      for (const b of eff.bindings) { const bn = nextTmp(bc, `_${pySafeIdent(b.name)}`); lines.push(`${pad}${bn} = ${compileExprAsync(lines, pad, b.value, bc)}`); bc = withVar(bc, b.name, bn); }
      emitEffects(lines, pad, eff.effects, bc);
    } else if (eff.kind === 'if') {
      lines.push(`${pad}if (${compileExprAsync(lines, pad, eff.condition, ctx)}):`);
      emitEffects(lines, `${pad}    `, eff.thenEffects, ctx);
      if (eff.elseEffects !== undefined && eff.elseEffects.length > 0) { lines.push(`${pad}else:`); emitEffects(lines, `${pad}    `, eff.elseEffects, ctx); }
    } else if (eff.kind === 'for_each' && eff.resolvedAccessPath !== undefined) {
      const { rowsVar, ent } = emitAccessPathFetch(lines, pad, eff.resolvedAccessPath, ctx), rowVar = nextTmp(ctx, '_row'), keyVar = nextTmp(ctx, `_${pySafeIdent(eff.item)}`);
      const subCtx = ent !== undefined ? withRow(ctx, eff.item, keyVar, ent, rowVar) : withVar(ctx, eff.item, keyVar);
      lines.push(`${pad}for ${rowVar} in ${rowsVar}:`, `${pad}    ${keyVar} = ${rowVar}.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'}`);
      if (eff.resolvedAccessPath.residualFilter !== undefined) lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, eff.resolvedAccessPath.residualFilter, subCtx)}): continue`);
      emitEffects(lines, `${pad}    `, eff.effects, subCtx);
    } else if (eff.kind === 'for_each_in') {
      const iterCode = compileExprAsync(lines, pad, eff.iter, ctx), itVar = nextTmp(ctx, `_${pySafeIdent(eff.item)}`), rawIter = nextTmp(ctx, '_iter');
      lines.push(`${pad}${rawIter} = ${iterCode}`, `${pad}if isinstance(${rawIter}, (set, frozenset)): ${rawIter} = sorted(${rawIter})`, `${pad}for ${itVar} in ${rawIter}:`);
      emitEffects(lines, `${pad}    `, eff.effects, withVar(ctx, eff.item, itVar));
    }
  }
}

function emitRuleHelper(lines: string[], r: IrRule, ctx0: CmdCtx): void {
  const paramStr = ['_batch: SimultaneousBatchBuilder', ...r.params.map(p => `${pySafeIdent(`v_${p.name}`)}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`)].join(', ');
  lines.push(`async def _rule_${toSnake(r.name)}(${paramStr}) -> Any:`, '    _tx = _batch.tx', '    _pre_state = await _batch.read_state()');
  let ctx = ctx0;
  for (const p of r.params) ctx = withVar(ctx, p.name, pySafeIdent(`v_${p.name}`));
  if (r.body.kind === 'expr') { lines.push(`    return ${compileExprAsync(lines, '    ', r.body.expr, ctx)}`, ''); return; }
  for (const br of r.body.branches) {
    if (br.condition !== undefined) {
      lines.push(`    if (${compileExprAsync(lines, '    ', br.condition, ctx)}):`);
      lines.push(br.outcome.kind === 'expr' ? `        return ${compileExprAsync(lines, '        ', br.outcome.expr, ctx)}` : '        raise SpecPreconditionError("Unresolved hole")');
    }
  }
  lines.push(r.body.otherwise?.kind === 'expr' ? `    return ${compileExprAsync(lines, '    ', r.body.otherwise.expr, ctx)}` : '    return None', '');
}

function emitQuery(lines: string[], q: IrQuery, fnName: string, ctx0: CmdCtx, isExported: boolean): void {
  const pNames = q.params.map(p => pySafeIdent(`v_${p.name}`)), pDecls = q.params.map((p, i) => `${pNames[i]!}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`);
  const impl = `_query_${fnName}`;
  lines.push(`async def ${impl}(_batch: SimultaneousBatchBuilder${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}) -> Any:`, '    _tx = _batch.tx', '    _pre_state = await _batch.read_state()');
  let ctx = ctx0;
  for (let i = 0; i < q.params.length; i++) ctx = withVar(ctx, q.params[i]!.name, pNames[i]!);
  for (const req of q.requires) lines.push(`    if not (${compileExprAsync(lines, '    ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in query ${q.name}`)})`);
  ctx = emitPreEffects(lines, '    ', q.preEffects, ctx);
  const ret = q.returnExpr !== undefined ? compileExprAsync(lines, '    ', q.returnExpr, ctx) : 'None';
  lines.push(q.errorType.kind !== 'never' ? `    return {"ok": True, "value": ${ret}}` : `    return ${ret}`, '');
  if (!isExported) return;
  lines.push(`async def ${fnName}(port_or_tx: ${ctx0.meta.pascalArea}StorePort | ${ctx0.meta.pascalArea}StoreTx${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}) -> Any:`,
    '    if hasattr(port_or_tx, "transact"):',
    `        return await port_or_tx.transact(lambda _t: ${impl}(SimultaneousBatchBuilder(_t)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''}))`,
    `    return await ${impl}(SimultaneousBatchBuilder(port_or_tx)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''})`, '');
}

function emitAction(lines: string[], a: IrAction, fnName: string, ctx0: CmdCtx): void {
  const pNames = a.params.map(p => pySafeIdent(`v_${p.name}`)), pDecls = a.params.map((p, i) => `${pNames[i]!}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`);
  lines.push(`async def ${fnName}(port: ${ctx0.meta.pascalArea}StorePort${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}) -> Any:`,
    `    async def _run(_tx: ${ctx0.meta.pascalArea}StoreTx) -> Any:`, '        _batch = SimultaneousBatchBuilder(_tx)', '        _pre_state = await _batch.read_state()');
  let ctx = ctx0;
  for (let i = 0; i < a.params.length; i++) ctx = withVar(ctx, a.params[i]!.name, pNames[i]!);
  for (const req of a.requires) lines.push(`        if not (${compileExprAsync(lines, '        ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in action ${a.name}`)})`);
  ctx = emitPreEffects(lines, '        ', a.preEffects, ctx);
  emitEffects(lines, '        ', a.effects, ctx);
  const ret = a.returnExpr !== undefined ? compileExprAsync(lines, '        ', a.returnExpr, ctx) : 'None';
  lines.push('        if _batch.has_mutations():', '            await _tx.apply_mutation_batch(_batch.build_batch())',
    a.errorType.kind !== 'never' ? `        return {"ok": True, "value": ${ret}}` : `        return ${ret}`, '    return await port.transact(_run)', '');
}

/** Emits `<area>_commands_canon.py` (StorePort async commands & queries with SimultaneousBatchBuilder). */
export function emitStoreCommandsPy(meta: StoreAreaMeta, program: ProgramEnv, pubOnly = true): string {
  const helperNameByKey = new Map(meta.helperTypes.map(h => [h.key, h.pyName] as const));
  const imports = [...new Set([
    'CanonInterval', 'CanonVariant', 'DuplicateEffectWriteError', 'RangeBound', 'SpecPreconditionError', 'SpecUniqueConstraintError',
    meta.stateRowClass, `${meta.pascalArea}MutationBatch`, `${meta.pascalArea}StorePort`, `${meta.pascalArea}StoreTx`,
    ...meta.depEntities.flatMap(e => [e.rowClass, ...e.indexes.map(i => i.queryClass)]),
    ...meta.localEntities.flatMap(e => [e.rowClass, `${toPascal(e.name)}Create`, `${toPascal(e.name)}Update`, `${toPascal(e.name)}Delete`, ...e.indexes.map(i => i.queryClass)]),
    ...meta.helperTypes.filter(h => h.sem.kind === 'record').map(h => h.pyName),
    ...meta.helperTypes.filter(h => h.sem.kind === 'enum' || h.sem.kind === 'lattice' || h.sem.kind === 'subset').map(h => `${h.pyName}_ORDINAL`),
  ])];
  const lines: string[] = [
    `# Generated by Canon py-store emitter — do not edit.`,
    `# Area: ${meta.area.areaName} (StorePort async commands & queries)`,
    'from __future__ import annotations', '',
    'from dataclasses import replace as _dc_replace',
    'from decimal import Context as _DecContext, Decimal, InvalidOperation as _DecInvalidOp, ROUND_CEILING, ROUND_DOWN, ROUND_FLOOR, ROUND_HALF_DOWN, ROUND_HALF_EVEN, ROUND_HALF_UP, localcontext as _localcontext',
    'from typing import Any, Awaitable, Callable', '',
    'try:', `    from .${meta.storeModuleName} import (`, ...imports.map(n => `        ${n},`), '    )',
    'except ImportError:', `    from ${meta.storeModuleName} import (`, ...imports.map(n => `        ${n},`), '    )',
    PY_STORE_COMMANDS_RUNTIME,
  ];
  emitBatchBuilderClass(lines, meta);
  const mkCtx = (): CmdCtx => ({ meta, program, helperNameByKey, vars: new Map(), knownRows: new Map(), tmp: { n: 0 }, inNext: false, stateVar: '_pre_state' });
  const exported: string[] = [];
  const expQueries = meta.irArea.queries.filter(q => !pubOnly || isPubDecl(meta, 'QueryDecl', q.name));
  const expActions = meta.irArea.actions.filter(a => !pubOnly || isPubDecl(meta, 'ActionDecl', a.name));
  const expQNames = new Set(expQueries.map(q => q.name));
  const reachable = pubOnly ? collectPyStoreReachable(meta.irArea, expActions, expQueries) : { rules: meta.irArea.rules.filter(r => !r.isGhost), queries: meta.irArea.queries };
  for (const r of reachable.rules) emitRuleHelper(lines, r, mkCtx());
  for (const q of reachable.queries) { const fn = toSnake(q.name), isExp = expQNames.has(q.name); if (isExp) exported.push(fn); emitQuery(lines, q, fn, mkCtx(), isExp); }
  for (const a of expActions) { const fn = toSnake(a.name); exported.push(fn); emitAction(lines, a, fn, mkCtx()); }
  lines.push(`__all__ = [${exported.map(s => JSON.stringify(s)).join(', ')}]`, '');
  return lines.join('\n');
}
