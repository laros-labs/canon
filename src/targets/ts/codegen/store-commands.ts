/**
 * `<area>.commands.canon.ts` emitter for Canon's TypeScript StorePort codegen (`ts-store`).
 *
 * Generated strictly from ghost-stripped IR (`stripGhostIr(lowerProgram(program))`).
 * Emits `SimultaneousBatchBuilder`, `pub query` (accepting `port | tx`), and
 * `pub action` (running inside `port.transact(...)`), honoring `resolvedAccessPath`,
 * `next_seq`, `terminal`, `for each in`, `refuse when`, `requires`, and `next(...)`.
 */

import { DEFAULT_ACYCLIC_HOPS } from '../../../core/checker/store-plan.ts';
import type { IrAction, IrExpr, IrQuery, IrRule, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent, typeKey } from './names.ts';
import {
  cloneCmdCtx,
  compilePatCondition,
  emitBatchBuilder,
  emitStoreEffects,
  vIdent,
  type CmdCtx,
} from './store-batch-emit.ts';
import {
  collectStoreEnumOrdinals,
  compileStoreCombinator,
  compileStoreMapOf,
  storeCmpCallExpr,
  storeCmpFnExpr,
} from './store-combinators-emit.ts';
import {
  camelIdent,
  pascalIdent,
  storeEntityKeyType,
  storeEntityRowType,
  storeIntUsesBigInt,
  storeTypeToTS,
  type StoreAreaPlan,
  type StoreEntityPlan,
} from './store-types.ts';

function nextTemp(ctx: CmdCtx, pfx = '_t'): string {
  ctx.tmp.value++;
  return `${pfx}${ctx.tmp.value}`;
}

function findEntityPlan(plan: StoreAreaPlan, area: string, entity: string): { readonly ent: StoreEntityPlan; readonly depPrefix: string } | undefined {
  if (area === plan.area.areaName) {
    const local = plan.entitiesByName.get(entity);
    return local !== undefined ? { ent: local, depPrefix: '' } : undefined;
  }
  const dep = plan.depEntitiesByKey.get(typeKey(area, entity));
  return dep !== undefined ? { ent: dep, depPrefix: pascalIdent(dep.area) } : undefined;
}

function intLit(n: bigint | number, usesBigInt: boolean): string {
  return usesBigInt ? `${BigInt(n)}n` : `${Number(n)}`;
}

function isDecimalType(t: SemType): boolean {
  return unwrapType(t).kind === 'decimal';
}

function compileAccessPathRowsExpr(ap: ResolvedAccessPath, ctx: CmdCtx): string {
  const info = findEntityPlan(ctx.plan, ap.area, ap.entity);
  if (info === undefined) return '[]';
  const { ent, depPrefix } = info;
  const tag = `${depPrefix}${ent.pascal}`;
  switch (ap.kind) {
    case 'by_key':
      return `(await _batch.get${tag}ByKey([${compileExpr(ap.keyExpr, ctx)}]))`;
    case 'by_keys':
      return `(await _batch.get${tag}ByKey(${compileExpr(ap.keysExpr, ctx)}))`;
    case 'scan_all':
      return `(await _batch.listAll${tag}())`;
    case 'by_index': {
      const idx = ent.indexes.find(i => i.name === ap.indexName);
      if (idx === undefined) return `(await _batch.listAll${tag}())`;
      const prefix = ap.eqPrefix.length + (ap.inField !== undefined || ap.rangeField !== undefined ? 1 : 0);
      const props: string[] = [`prefix: ${JSON.stringify(String(prefix))}`];
      for (const eq of ap.eqPrefix) props.push(`${eq.field}: ${compileExpr(eq.expr, ctx)}`);
      if (ap.inField !== undefined) props.push(`in: ${compileExpr(ap.inField.expr, ctx)}`);
      if (ap.rangeField !== undefined) {
        const rb: string[] = [];
        if (ap.rangeField.lower !== undefined) rb.push(`lower: { op: ${JSON.stringify(ap.rangeField.lower.op)}, value: ${compileExpr(ap.rangeField.lower.expr, ctx)} }`);
        if (ap.rangeField.upper !== undefined) rb.push(`upper: { op: ${JSON.stringify(ap.rangeField.upper.op)}, value: ${compileExpr(ap.rangeField.upper.expr, ctx)} }`);
        props.push(`range: { ${rb.join(', ')} }`);
      }
      return `(await _batch.find${tag}${pascalIdent(ap.indexName)}({ ${props.join(', ')} }))`;
    }
  }
}

function compileBuiltin(name: string, args: readonly IrExpr[], resultType: SemType, ctx: CmdCtx): string {
  const resU = unwrapType(resultType);
  switch (name) {
    case 'next_seq': {
      const a0 = args[0];
      if (a0 !== undefined && a0.kind === 'state_field') return `(await _batch.nextSeq(${JSON.stringify(a0.field)}))`;
      throw new Error('next_seq target must be a state field');
    }
    case 'scan_all': {
      const a0 = args[0];
      const u = a0 !== undefined ? unwrapType(a0.type) : undefined;
      if (u?.kind === 'entity') {
        const info = findEntityPlan(ctx.plan, u.area, u.name);
        if (info !== undefined) return `(await _batch.listAll${info.depPrefix}${info.ent.pascal}()).map(_r => _r.${info.ent.keyField})`;
      }
      return '[]';
    }
    case 'some': return compileExpr(args[0]!, ctx);
    case 'ok': return `ok(${compileExpr(args[0]!, ctx)})`;
    case 'err': return `err(${compileExpr(args[0]!, ctx)})`;
    case 'is_ok': return `(${compileExpr(args[0]!, ctx)}).ok`;
    case 'is_err': return `!(${compileExpr(args[0]!, ctx)}).ok`;
    case 'size':
    case 'count':
      return ctx.usesBigInt ? `BigInt((${compileExpr(args[0]!, ctx)}).length)` : `(${compileExpr(args[0]!, ctx)}).length`;
    case 'len': {
      const at = unwrapType(args[0]!.type);
      const inner = at.kind === 'string' ? `[...(${compileExpr(args[0]!, ctx)})].length` : `(${compileExpr(args[0]!, ctx)}).length`;
      return ctx.usesBigInt ? `BigInt(${inner})` : inner;
    }
    case 'is_empty': return `((${compileExpr(args[0]!, ctx)}).length === 0)`;
    case 'contains': return `(${compileExpr(args[0]!, ctx)}).some(_el => storeValuesEqual(_el, ${compileExpr(args[1]!, ctx)}))`;
    case 'concat': return `[...(${compileExpr(args[0]!, ctx)}), ...(${compileExpr(args[1]!, ctx)})]`;
    case 'to_set': return `dedupSortBy(${compileExpr(args[0]!, ctx)}, _x => _x)`;
    case 'to_list':
      return unwrapType(args[0]!.type).kind === 'set' ? `dedupSortBy(${compileExpr(args[0]!, ctx)}, _x => _x)` : compileExpr(args[0]!, ctx);
    case 'first': return `((_xs) => _xs.length > 0 ? _xs[0]! : null)(${compileExpr(args[0]!, ctx)})`;
    case 'last': return `((_xs) => _xs.length > 0 ? _xs[_xs.length - 1]! : null)(${compileExpr(args[0]!, ctx)})`;
    case 'list_take': {
      const nCode = ctx.usesBigInt ? `Number(${compileExpr(args[1]!, ctx)})` : compileExpr(args[1]!, ctx);
      return `(${compileExpr(args[0]!, ctx)}).slice(0, Math.max(0, ${nCode}))`;
    }
    case 'unwrap_or': return `(${compileExpr(args[0]!, ctx)} ?? ${compileExpr(args[1]!, ctx)})`;
    case 'min': return `((_a, _b) => ${storeCmpCallExpr(args[0]!.type, '_a', '_b', ctx.plan)} <= 0 ? _a : _b)(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'max': return `((_a, _b) => ${storeCmpCallExpr(args[0]!.type, '_a', '_b', ctx.plan)} >= 0 ? _a : _b)(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)})`;
    case 'sum':
      return resU.kind === 'decimal'
        ? `sumCanonDecimals(${compileExpr(args[0]!, ctx)}, ${resU.scale})`
        : `(${compileExpr(args[0]!, ctx)}).reduce((_a, _b) => _a + _b, ${intLit(0, ctx.usesBigInt)})`;
    case 'next': return compileExpr(args[0]!, cloneCmdCtx(ctx, undefined, undefined, true));
    case 'round_decimal':
    case 'round':
      return `roundCanonDecimal(${compileExpr(args[0]!, ctx)}, Number(${compileExpr(args[1]!, ctx)}), ${compileExpr(args[2]!, ctx)} as CanonRoundingMode)`;
    case 'div_decimal':
    case 'div':
      return `divCanonDecimal(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, Number(${compileExpr(args[2]!, ctx)}), ${compileExpr(args[3]!, ctx)} as CanonRoundingMode)`;
    case 'fit_decimal':
      return `fitCanonDecimal(${compileExpr(args[0]!, ctx)}, Number(${compileExpr(args[1]!, ctx)}), Number(${compileExpr(args[2]!, ctx)}))`;
    case 'decimal_from_int':
      return `decimalFromInt(BigInt(${compileExpr(args[0]!, ctx)}), Number(${compileExpr(args[1]!, ctx)}))`;
    case 'abs_decimal':
      return `absCanonDecimal(${compileExpr(args[0]!, ctx)})`;
    case 'abs':
      return isDecimalType(args[0]!.type) ? `absCanonDecimal(${compileExpr(args[0]!, ctx)})` : `((_n) => _n < ${intLit(0, ctx.usesBigInt)} ? -_n : _n)(${compileExpr(args[0]!, ctx)})`;
    case 'neg':
      return isDecimalType(args[0]!.type) ? `negCanonDecimal(${compileExpr(args[0]!, ctx)})` : `(-(${compileExpr(args[0]!, ctx)}))`;
    case 'interval_of': {
      const elT = resU.kind === 'interval' ? resU.elem : args[0]!.type;
      return `intervalOf(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(elT, ctx.plan)})`;
    }
    case 'interval_is_empty': {
      const iT = unwrapType(args[0]!.type);
      return `intervalIsEmpty(${compileExpr(args[0]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_overlaps':
    case 'interval_contains':
    case 'interval_adjacent': {
      const iT = unwrapType(args[0]!.type);
      const fn = name === 'interval_overlaps' ? 'intervalOverlaps' : name === 'interval_contains' ? 'intervalContains' : 'intervalAdjacent';
      return `${fn}(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_contains_elem': {
      const iT = unwrapType(args[0]!.type);
      return `intervalContainsElem(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[1]!.type, ctx.plan)})`;
    }
    case 'interval_intersect': {
      const iT = unwrapType(args[0]!.type);
      return `intervalIntersect(${compileExpr(args[0]!, ctx)}, ${compileExpr(args[1]!, ctx)}, ${storeCmpFnExpr(iT.kind === 'interval' ? iT.elem : args[0]!.type, ctx.plan)})`;
    }
    case 'interval_span': {
      const iT = unwrapType(args[0]!.type);
      const eu = iT.kind === 'interval' ? unwrapType(iT.elem) : undefined;
      const arg = compileExpr(args[0]!, ctx);
      if (eu?.kind === 'decimal') return `intervalSpanDecimal(${arg})`;
      if (eu?.kind === 'timestamp') return `intervalSpanTimestamp(${arg})`;
      return `intervalSpanInt({ start: BigInt((${arg}).start), end: BigInt((${arg}).end) })`;
    }
    case 'subset_of':
      return `(${compileExpr(args[0]!, ctx)}).every(_x => (${compileExpr(args[1]!, ctx)}).some(_y => storeValuesEqual(_x, _y)))`;
    default: return 'undefined';
  }
}

function compileExpr(expr: IrExpr, ctx: CmdCtx): string {
  switch (expr.kind) {
    case 'unit': return 'undefined';
    case 'bool': return expr.value ? 'true' : 'false';
    case 'int': return intLit(expr.value, ctx.usesBigInt);
    case 'decimal':
      return ctx.plan.decimalRuntime === 'metior'
        ? `parseCanonDecimalLiteral(${JSON.stringify(expr.raw)})`
        : `makeCanonDecimal(${expr.mantissa === 0n ? '0n' : `${expr.mantissa}n`}, ${expr.scale})`;
    case 'string': return JSON.stringify(expr.value);
    case 'none': return 'null';
    case 'paren': return `(${compileExpr(expr.inner, ctx)})`;
    case 'labeled': return compileExpr(expr.expr, ctx);
    case 'local': return ctx.vars.get(expr.name) ?? vIdent(expr.name);
    case 'self': return ctx.vars.get('self') ?? 'v_self';
    case 'state_field':
      return ctx.inNext ? `(await _batch.getAfterState()).${expr.field}` : `(await _batch.readState()).${expr.field}`;
    case 'field': {
      if (expr.targetKind === 'entity' && expr.targetArea !== undefined && expr.targetName !== undefined) {
        const info = findEntityPlan(ctx.plan, expr.targetArea, expr.targetName);
        if (info !== undefined) {
          const kExpr = compileExpr(expr.target, ctx);
          if (expr.field === info.ent.keyField && !ctx.inNext) return `(${kExpr})`;
          const getter = ctx.inNext && info.depPrefix === '' ? `getAfter${info.ent.pascal}Row` : `get${info.depPrefix}${info.ent.pascal}Row`;
          return `(await _batch.${getter}(${kExpr}))!.${expr.field}`;
        }
      }
      return `(${compileExpr(expr.target, ctx)}).${expr.field}`;
    }
    case 'tuple_proj': return `(${compileExpr(expr.target, ctx)})[${expr.index}]`;
    case 'record_lit': return `{ ${expr.fields.map(f => `${f.name}: ${compileExpr(f.value, ctx)}`).join(', ')} }`;
    case 'record_update': return `{ ...(${compileExpr(expr.target, ctx)}), ${expr.fields.map(f => `${f.name}: ${compileExpr(f.value, ctx)}`).join(', ')} }`;
    case 'list_lit': return `[${expr.elements.map(e => compileExpr(e, ctx)).join(', ')}]`;
    case 'set_lit': return `dedupSortBy([${expr.elements.map(e => compileExpr(e, ctx)).join(', ')}], _x => _x)`;
    case 'tuple_lit': return `([${expr.elements.map(e => compileExpr(e, ctx)).join(', ')}] as const)`;
    case 'ctor_ref':
      return expr.ctorKind === 'union_nullary'
        ? `{ kind: ${JSON.stringify(expr.memberOrVariant)} as const }`
        : `(${JSON.stringify(expr.memberOrVariant)} as const)`;
    case 'unary':
      if (expr.op === 'not') return `!(${compileExpr(expr.operand, ctx)})`;
      return isDecimalType(expr.operand.type) ? `negCanonDecimal(${compileExpr(expr.operand, ctx)})` : `-(${compileExpr(expr.operand, ctx)})`;
    case 'binary': {
      const l = compileExpr(expr.left, ctx);
      const r = compileExpr(expr.right, ctx);
      const isDec = isDecimalType(expr.leftType) && isDecimalType(expr.rightType);
      switch (expr.op) {
        case '==': return `storeValuesEqual(${l}, ${r})`;
        case '!=': return `!storeValuesEqual(${l}, ${r})`;
        case '<': return `(${storeCmpCallExpr(expr.leftType, l, r, ctx.plan)} < 0)`;
        case '<=': return `(${storeCmpCallExpr(expr.leftType, l, r, ctx.plan)} <= 0)`;
        case '>': return `(${storeCmpCallExpr(expr.leftType, l, r, ctx.plan)} > 0)`;
        case '>=': return `(${storeCmpCallExpr(expr.leftType, l, r, ctx.plan)} >= 0)`;
        case 'and': return `((${l}) && (${r}))`;
        case 'or': return `((${l}) || (${r}))`;
        case 'implies': return `(!(${l}) || (${r}))`;
        case '+': return isDec ? `addCanonDecimal(${l}, ${r})` : `((${l}) + (${r}))`;
        case '-': return isDec ? `subCanonDecimal(${l}, ${r})` : `((${l}) - (${r}))`;
        case '*': return isDec ? `mulCanonDecimal(${l}, ${r})` : `((${l}) * (${r}))`;
        case 'div': return ctx.usesBigInt ? `((${l}) / (${r}))` : `Math.trunc((${l}) / (${r}))`;
        case 'mod': return `((${l}) % (${r}))`;
        case 'in': return `(${r}).some(_el => storeValuesEqual(${l}, _el))`;
        case 'not in': return `!(${r}).some(_el => storeValuesEqual(${l}, _el))`;
        case 'union': return `dedupSortBy([...(${l}), ...(${r})], _x => _x)`;
        case 'inter': return `dedupSortBy((${l}).filter(_x => (${r}).some(_y => storeValuesEqual(_x, _y))), _x => _x)`;
        case 'diff': return `dedupSortBy((${l}).filter(_x => !(${r}).some(_y => storeValuesEqual(_x, _y))), _x => _x)`;
        case '..': return `Array.from({ length: Math.max(0, Number((${r}) - (${l})) + 1) }, (_, _i) => (${l}) + ${ctx.usesBigInt ? 'BigInt(_i)' : '_i'})`;
      }
      break;
    }
    case 'if':
      return `((${compileExpr(expr.cond, ctx)}) ? (${compileExpr(expr.thenExpr, ctx)}) : (${compileExpr(expr.elseExpr, ctx)}))`;
    case 'let': {
      const bn = vIdent(expr.name);
      const val = compileExpr(expr.value, ctx);
      const sub = cloneCmdCtx(ctx, new Map([[expr.name, bn]]), new Map([[expr.name, expr.value.type]]));
      return `(await (async () => { const ${bn} = ${val}; return ${compileExpr(expr.body, sub)}; })())`;
    }
    case 'match': {
      const sv = nextTemp(ctx, '_m');
      const arms = expr.arms.map(arm => {
        const b = new Map<string, string>();
        const bt = new Map<string, SemType>();
        const cond = compilePatCondition(arm.pattern, sv, ctx, b, bt);
        return `if (${cond}) return ${compileExpr(arm.expr, cloneCmdCtx(ctx, b, bt))};`;
      });
      return `(await (async () => { const ${sv} = ${compileExpr(expr.scrutinee, ctx)}; ${arms.join(' ')} throw new Error("Non-exhaustive match"); })())`;
    }
    case 'terminal': {
      const iu = unwrapType(expr.itemType);
      const step = expr.step.kind === 'paren' ? expr.step.inner : expr.step;
      if (iu.kind === 'entity' && step.kind === 'field') {
        const info = findEntityPlan(ctx.plan, iu.area, iu.name);
        if (info !== undefined) {
          const ac = info.ent.acyclics.find(a => a.field === step.field);
          const hops = expr.maxHops ?? ac?.maxHops ?? DEFAULT_ACYCLIC_HOPS;
          return `(await _batch.resolve${info.depPrefix}${info.ent.pascal}By${pascalIdent(step.field)}(${compileExpr(expr.start, ctx)}, ${hops}))`;
        }
      }
      return 'null';
    }
    case 'set_comp':
    case 'list_comp': {
      const iv = vIdent(expr.item);
      const outVar = nextTemp(ctx, '_out');
      const sub = cloneCmdCtx(ctx, new Map([[expr.item, iv]]), new Map([[expr.item, expr.itemType]]));
      const finalExpr = expr.kind === 'set_comp' ? `dedupSortBy(${outVar}, _x => _x)` : outVar;
      if (expr.resolvedAccessPath !== undefined) {
        const ap = expr.resolvedAccessPath;
        const keyF = findEntityPlan(ctx.plan, ap.area, ap.entity)?.ent.keyField ?? 'id';
        const filterExpr = ap.residualFilter !== undefined ? compileExpr(ap.residualFilter, sub) : 'true';
        return `(await (async () => { const ${outVar}: (${storeTypeToTS(expr.expr.type, ctx.plan)})[] = []; for (const _row of ${compileAccessPathRowsExpr(ap, ctx)}) { const ${iv} = _row.${keyF}; if (${filterExpr}) ${outVar}.push(${compileExpr(expr.expr, sub)}); } return ${finalExpr}; })())`;
      }
      const whereCode = expr.where !== undefined ? compileExpr(expr.where, sub) : 'true';
      return `(await (async () => { const ${outVar}: (${storeTypeToTS(expr.expr.type, ctx.plan)})[] = []; for (const ${iv} of ${compileExpr(expr.iter, ctx)}) { if (${whereCode}) ${outVar}.push(${compileExpr(expr.expr, sub)}); } return ${finalExpr}; })())`;
    }
    case 'quantified': {
      const iv = vIdent(expr.item);
      const sub = cloneCmdCtx(ctx, new Map([[expr.item, iv]]), new Map([[expr.item, expr.itemType]]));
      const isAll = expr.quantifier === 'all';
      if (expr.resolvedAccessPath !== undefined) {
        const ap = expr.resolvedAccessPath;
        const keyF = findEntityPlan(ctx.plan, ap.area, ap.entity)?.ent.keyField ?? 'id';
        const filterExpr = ap.residualFilter !== undefined ? compileExpr(ap.residualFilter, sub) : 'true';
        const bodyExpr = compileExpr(expr.body, sub);
        const test = isAll ? `if (${filterExpr} && !(${bodyExpr})) return false;` : `if (${filterExpr} && (${bodyExpr})) return true;`;
        return `(await (async () => { for (const _row of ${compileAccessPathRowsExpr(ap, ctx)}) { const ${iv} = _row.${keyF}; ${test} } return ${isAll}; })())`;
      }
      const bodyExpr = compileExpr(expr.body, sub);
      const test = isAll ? `if (!(${bodyExpr})) return false;` : `if (${bodyExpr}) return true;`;
      return `(await (async () => { for (const ${iv} of ${compileExpr(expr.iter, ctx)}) { ${test} } return ${isAll}; })())`;
    }
    case 'map_of':
      return compileStoreMapOf(
        expr,
        ctx,
        nextTemp,
        compileExpr,
        (ap, c) => (ap !== undefined ? compileAccessPathRowsExpr(ap, c) : '[]'),
        (p, area, ent) => findEntityPlan(p, area, ent)?.ent.keyField ?? 'id',
      );
    case 'combinator':
      return compileStoreCombinator(expr, ctx, nextTemp, intLit, compileExpr);
    case 'builtin': return compileBuiltin(expr.name, expr.args, expr.type, ctx);
    case 'call': {
      if (expr.target.kind === 'builtin') return compileBuiltin(expr.target.name, expr.args, expr.type, ctx);
      const argsCode = expr.args.map(a => compileExpr(a, ctx));
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') {
        return `(await ${camelIdent(expr.target.name)}(_batch${argsCode.length > 0 ? ', ' + argsCode.join(', ') : ''}))`;
      }
      if (expr.target.kind === 'union_variant') {
        return argsCode.length === 0 ? `{ kind: ${JSON.stringify(expr.target.name)} as const }` : `{ kind: ${JSON.stringify(expr.target.name)} as const, args: [${argsCode.join(', ')}] as const }`;
      }
      return `${sanitizeIdent(expr.target.name)}(${argsCode.join(', ')})`;
    }
    default: return 'undefined';
  }
}

function emitQueryFn(lines: string[], q: IrQuery, plan: StoreAreaPlan): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = q.params.map(p => { const vn = vIdent(p.name); vars.set(p.name, vn); varTypes.set(p.name, p.type); return `${vn}: ${storeTypeToTS(p.type, plan)}`; });
  const retTs = storeTypeToTS(q.returnType, plan);
  const outTs = q.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${storeTypeToTS(q.errorType, plan)}>` : retTs;
  const ctx: CmdCtx = { plan, vars, varTypes, inNext: false, usesBigInt, tmp: { value: 0 } };
  lines.push(`export async function ${camelIdent(q.name)}(portOrTx: ${plan.pascal}StorePort | ${plan.pascal}StoreTx${paramDecls.length > 0 ? ', ' + paramDecls.join(', ') : ''}): Promise<${outTs}> {`);
  lines.push(`  const _exec = async (tx: ${plan.pascal}StoreTx): Promise<${outTs}> => {`);
  lines.push('    const _batch = new SimultaneousBatchBuilder(tx);');
  for (const req of q.requires) lines.push(`    if (!(${compileExpr(req, ctx)})) throw new SpecPreconditionError(${JSON.stringify(`Precondition failed in query ${q.name}`)});`);
  for (const pe of q.preEffects) {
    if (pe.kind === 'let_expr') { const vn = vIdent(pe.name); lines.push(`    const ${vn} = ${compileExpr(pe.value, ctx)};`); vars.set(pe.name, vn); varTypes.set(pe.name, pe.type); }
    else if (pe.kind === 'refuse') lines.push(`    if (${compileExpr(pe.condition, ctx)}) return err(${compileExpr(pe.errorExpr, ctx)});`);
  }
  const retVal = q.returnExpr !== undefined ? compileExpr(q.returnExpr, ctx) : 'undefined';
  lines.push(`    return ${q.errorType.kind !== 'never' ? `ok(${retVal})` : retVal};`);
  lines.push('  };');
  lines.push(`  return "transact" in portOrTx ? portOrTx.transact(_exec) : _exec(portOrTx);`);
  lines.push('}', '');
}

function emitActionFn(lines: string[], act: IrAction, plan: StoreAreaPlan): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = act.params.map(p => { const vn = vIdent(p.name); vars.set(p.name, vn); varTypes.set(p.name, p.type); return `${vn}: ${storeTypeToTS(p.type, plan)}`; });
  const retTs = storeTypeToTS(act.returnType, plan);
  const outTs = act.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${storeTypeToTS(act.errorType, plan)}>` : retTs;
  const ctx: CmdCtx = { plan, vars, varTypes, inNext: false, usesBigInt, tmp: { value: 0 } };
  lines.push(`export async function ${camelIdent(act.name)}(port: ${plan.pascal}StorePort${paramDecls.length > 0 ? ', ' + paramDecls.join(', ') : ''}): Promise<${outTs}> {`);
  lines.push(`  return port.transact(async (tx: ${plan.pascal}StoreTx): Promise<${outTs}> => {`);
  lines.push('    const _batch = new SimultaneousBatchBuilder(tx);');
  for (const req of act.requires) lines.push(`    if (!(${compileExpr(req, ctx)})) throw new SpecPreconditionError(${JSON.stringify(`Precondition failed in action ${act.name}`)});`);
  for (const pe of act.preEffects) {
    if (pe.kind === 'let_expr') { const vn = vIdent(pe.name); lines.push(`    const ${vn} = ${compileExpr(pe.value, ctx)};`); vars.set(pe.name, vn); varTypes.set(pe.name, pe.type); }
    else if (pe.kind === 'create') {
      const ent = plan.entitiesByName.get(pe.entityName);
      if (ent === undefined) continue;
      const vn = vIdent(pe.name);
      if (pe.when !== undefined) {
        lines.push(`    let ${vn}: ${storeEntityKeyType(ent)} | null = null;`);
        lines.push(`    if (${compileExpr(pe.when, ctx)}) {`);
        lines.push(`      const _row_${vn} = { ${pe.fields.map(f => `${f.name}: ${compileExpr(f.value, ctx)}`).join(', ')} };`);
        lines.push(`      _batch.create${ent.pascal}(_row_${vn});`);
        lines.push(`      ${vn} = _row_${vn}.${ent.keyField};`);
        lines.push(`    }`);
      } else {
        lines.push(`    const _row_${vn} = { ${pe.fields.map(f => `${f.name}: ${compileExpr(f.value, ctx)}`).join(', ')} };`);
        lines.push(`    const ${vn} = _row_${vn}.${ent.keyField};`);
        lines.push(`    _batch.create${ent.pascal}(_row_${vn});`);
      }
      vars.set(pe.name, vn); varTypes.set(pe.name, pe.when !== undefined ? { kind: 'option', elem: pe.entityType } : pe.entityType);
    } else if (pe.kind === 'create_each') {
      const ent = plan.entitiesByName.get(pe.entityName);
      if (ent === undefined) continue;
      const vn = vIdent(pe.name);
      const iv = vIdent(pe.item);
      const rawIter = compileExpr(pe.iter, ctx);
      const iterCode = pe.collectionKind === 'set' ? `dedupSortBy(${rawIter}, _x => _x)` : rawIter;
      const sub = cloneCmdCtx(ctx, new Map([[pe.item, iv]]), new Map([[pe.item, pe.itemType]]));
      lines.push(`    const ${vn}: (${storeEntityKeyType(ent)})[] = [];`);
      lines.push(`    for (const ${iv} of ${iterCode}) {`);
      lines.push(`      const _row_${vn} = { ${pe.fields.map(f => `${f.name}: ${compileExpr(f.value, sub)}`).join(', ')} };`);
      lines.push(`      _batch.create${ent.pascal}(_row_${vn});`);
      lines.push(`      ${vn}.push(_row_${vn}.${ent.keyField});`);
      lines.push(`    }`);
      vars.set(pe.name, vn); varTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'refuse') {
      lines.push(`    if (${compileExpr(pe.condition, ctx)}) return err(${compileExpr(pe.errorExpr, ctx)});`);
    }
  }
  emitStoreEffects(lines, act.effects, ctx, '    ', compileExpr, compileAccessPathRowsExpr);
  lines.push('    if (_batch.hasChanges()) await tx.applyMutationBatch(await _batch.buildBatch());');
  const retVal = act.returnExpr !== undefined ? compileExpr(act.returnExpr, ctx) : 'undefined';
  lines.push(`    return ${act.errorType.kind !== 'never' ? `ok(${retVal})` : retVal};`);
  lines.push('  });');
  lines.push('}', '');
}

function emitHelperRule(lines: string[], rule: IrRule, plan: StoreAreaPlan): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = rule.params.map(p => { const vn = vIdent(p.name); vars.set(p.name, vn); varTypes.set(p.name, p.type); return `${vn}: ${storeTypeToTS(p.type, plan)}`; });
  const ctx: CmdCtx = { plan, vars, varTypes, inNext: false, usesBigInt, tmp: { value: 0 } };
  lines.push(`async function ${camelIdent(rule.name)}(_batch: SimultaneousBatchBuilder${paramDecls.length > 0 ? ', ' + paramDecls.join(', ') : ''}): Promise<${storeTypeToTS(rule.returnType, plan)}> {`);
  if (rule.body.kind === 'expr') lines.push(`  return ${compileExpr(rule.body.expr, ctx)};`);
  else {
    for (const br of rule.body.branches) {
      if (br.outcome.kind !== 'expr') continue;
      if (br.condition !== undefined) lines.push(`  if (${compileExpr(br.condition, ctx)}) return ${compileExpr(br.outcome.expr, ctx)};`);
      else lines.push(`  return ${compileExpr(br.outcome.expr, ctx)};`);
    }
    if (rule.body.otherwise?.kind === 'expr') lines.push(`  return ${compileExpr(rule.body.otherwise.expr, ctx)};`);
    else lines.push('  throw new Error("Non-exhaustive rule");');
  }
  lines.push('}', '');
}

export function emitStoreCommandsFile(plan: StoreAreaPlan, storeImportPath: string, runtimeImportPath: string, pubOnly: boolean): string {
  const pubActions = new Set<string>();
  const pubQueries = new Set<string>();
  for (const decl of plan.area.spec.decls) {
    if (decl.kind === 'ActionDecl' && decl.isPub) pubActions.add(decl.name.name);
    if (decl.kind === 'QueryDecl' && decl.isPub) pubQueries.add(decl.name.name);
  }
  const actions = pubOnly ? plan.irArea.actions.filter(a => pubActions.has(a.name)) : plan.irArea.actions;
  const queries = pubOnly ? plan.irArea.queries.filter(q => pubQueries.has(q.name)) : plan.irArea.queries;

  const storeImports = new Set<string>([`${plan.pascal}MutationBatch`, `${plan.pascal}StorePort`, `${plan.pascal}StoreTx`]);
  if (plan.physicalStateFields.length > 0) storeImports.add(`${plan.pascal}StateRow`);
  for (const e of plan.entities) { storeImports.add(storeEntityKeyType(e)); storeImports.add(storeEntityRowType(e)); }
  for (const de of plan.depEntities) {
    const pfx = pascalIdent(de.area);
    storeImports.add(storeEntityKeyType(de, pfx));
    storeImports.add(storeEntityRowType(de, pfx));
  }
  const addAlias = (t: SemType): void => {
    if (t.kind === 'refined_alias') { const n = plan.tsNameByKey.get(typeKey(t.area, t.name)); if (n) storeImports.add(n); addAlias(t.base); return; }
    const u = unwrapType(t);
    if ((u.kind === 'record' && u.area && u.name) || u.kind === 'union') { const n = plan.tsNameByKey.get(typeKey(u.area!, u.name!)); if (n) storeImports.add(n); }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') addAlias(u.elem);
    else if (u.kind === 'result') { addAlias(u.ok); addAlias(u.err); }
    else if (u.kind === 'map') { addAlias(u.key); addAlias(u.value); }
    else if (u.kind === 'tuple') for (const el of u.elems) addAlias(el);
  };
  for (const q of queries) { for (const p of q.params) addAlias(p.type); addAlias(q.returnType); addAlias(q.errorType); }
  for (const a of actions) { for (const p of a.params) addAlias(p.type); addAlias(a.returnType); addAlias(a.errorType); }

  const rtImports = ['DuplicateEffectWriteError', 'SpecPreconditionError', 'compareStoreValues', 'dedupSortBy', 'err', 'ok', 'storeKeyTag', 'storeValuesEqual'];
  if (plan.usesDecimal) {
    rtImports.push('parseCanonDecimalLiteral', 'addCanonDecimal', 'subCanonDecimal', 'mulCanonDecimal', 'negCanonDecimal', 'absCanonDecimal', 'divCanonDecimal', 'roundCanonDecimal', 'fitCanonDecimal', 'decimalFromInt', 'sumCanonDecimals');
    if (plan.decimalRuntime === 'builtin') rtImports.push('makeCanonDecimal');
  }
  if (plan.usesInterval) {
    rtImports.push('intervalOf', 'intervalIsEmpty', 'intervalOverlaps', 'intervalContainsElem', 'intervalContains', 'intervalAdjacent', 'intervalIntersect', 'intervalSpanInt', 'intervalSpanTimestamp');
    if (plan.usesDecimal) rtImports.push('intervalSpanDecimal');
  }
  const lines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} StorePort commands (do not edit).`,
    `import type { ${[...storeImports].join(', ')}, CanonResult } from ${JSON.stringify(storeImportPath)};`,
    `import { ${rtImports.join(', ')} } from ${JSON.stringify(runtimeImportPath)};`,
  ];
  const ordConsts = collectStoreEnumOrdinals(plan).map(o => o.constName);
  if (ordConsts.length > 0) lines.push(`import { ${ordConsts.join(', ')} } from ${JSON.stringify(storeImportPath)};`);
  if (plan.usesDecimal) lines.push(`import type { CanonRoundingMode } from ${JSON.stringify(runtimeImportPath)};`);
  if (plan.usesInterval) lines.push(`import type { CanonInterval } from ${JSON.stringify(runtimeImportPath)};`);
  if (plan.usesDecimal && plan.decimalRuntime === 'metior') lines.push("import type { Dec } from '@laros/metior/decimal';");
  else if (plan.usesDecimal) lines.push(`import type { CanonDecimal } from ${JSON.stringify(runtimeImportPath)};`);
  lines.push('');

  emitBatchBuilder(lines, plan);
  for (const r of plan.irArea.rules) if (!r.isGhost) emitHelperRule(lines, r, plan);
  for (const q of queries) emitQueryFn(lines, q, plan);
  for (const a of actions) emitActionFn(lines, a, plan);
  return lines.join('\n').trimEnd() + '\n';
}
