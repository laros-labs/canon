/**
 * Expression and access-path compilation helpers extracted from `store-commands.ts`.
 */

import { isDecimalType } from '../../../core/checker/decimal-check.ts';
import { DEFAULT_ACYCLIC_HOPS } from '../../../core/checker/store-plan.ts';
import { buildProgramExternDepPlan, externCallTargetExpr, externMethodCamel, externPassArgExpr } from '../../../core/glue/extern-deps.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrExpr, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent } from './names.ts';
import { cloneCmdCtx, compilePatCondition, vIdent, type CmdCtx } from './store-pat-emit.ts';
import {
  compileStoreBuiltin,
  compileStoreCombinator,
  compileStoreMapOf,
  emitStoreLatticeBinaryStep,
  findStoreEntityPlan,
  txCmpCallExpr,
  txCmpFnExpr,
} from './store-combinators-emit.ts';
import { camelIdent, pascalIdent, storeTypeToTS } from './store-types.ts';

function nextTemp(ctx: CmdCtx, pfx = '_t'): string {
  ctx.tmp.value++;
  return `${pfx}${ctx.tmp.value}`;
}

function intLit(n: bigint | number, usesBigInt: boolean): string {
  return usesBigInt ? `${BigInt(n)}n` : `${Number(n)}`;
}

export function compileAccessPathRowsExpr(ap: ResolvedAccessPath, ctx: CmdCtx): string {
  const info = findStoreEntityPlan(ctx.plan, ap.area, ap.entity);
  if (info === undefined) return '[]';
  const { ent, depPrefix } = info;
  const tag = `${depPrefix}${ent.pascal}`;
  switch (ap.kind) {
    case 'by_key':
      return `(await _batch.get${tag}ByKey([${compileStoreExpr(ap.keyExpr, ctx)}]))`;
    case 'by_keys':
      return `(await _batch.get${tag}ByKey(${compileStoreExpr(ap.keysExpr, ctx)}))`;
    case 'scan_all':
      return `(await _batch.listAll${tag}())`;
    case 'by_index': {
      const idx = ent.indexes.find(i => i.name === ap.indexName);
      if (idx === undefined) return `(await _batch.listAll${tag}())`;
      const prefix = ap.eqPrefix.length + (ap.inField !== undefined || ap.rangeField !== undefined ? 1 : 0);
      const props: string[] = [`prefix: ${JSON.stringify(String(prefix))}`];
      for (const eq of ap.eqPrefix) props.push(`${eq.field}: ${compileStoreExpr(eq.expr, ctx)}`);
      if (ap.inField !== undefined) props.push(`in: ${compileStoreExpr(ap.inField.expr, ctx)}`);
      if (ap.rangeField !== undefined) {
        const rb: string[] = [];
        if (ap.rangeField.lower !== undefined)
          rb.push(`lower: { op: ${JSON.stringify(ap.rangeField.lower.op)}, value: ${compileStoreExpr(ap.rangeField.lower.expr, ctx)} }`);
        if (ap.rangeField.upper !== undefined)
          rb.push(`upper: { op: ${JSON.stringify(ap.rangeField.upper.op)}, value: ${compileStoreExpr(ap.rangeField.upper.expr, ctx)} }`);
        props.push(`range: { ${rb.join(', ')} }`);
      }
      return `(await _batch.find${tag}${pascalIdent(ap.indexName)}({ ${props.join(', ')} }))`;
    }
  }
}

function compileBuiltin(name: string, args: readonly IrExpr[], resultType: SemType, ctx: CmdCtx): string {
  return compileStoreBuiltin(name, args, resultType, ctx, compileStoreExpr, intLit);
}

/** Compiles an IR expression into async TypeScript StorePort code. */
export function compileStoreExpr(expr: IrExpr, ctx: CmdCtx): string {
  switch (expr.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return expr.value ? 'true' : 'false';
    case 'int':
      return intLit(expr.value, ctx.usesBigInt);
    case 'decimal':
      return ctx.plan.decimalRuntime === 'metior'
        ? `parseCanonDecimalLiteral(${JSON.stringify(expr.raw)})`
        : `makeCanonDecimal(${expr.mantissa === 0n ? '0n' : `${expr.mantissa}n`}, ${expr.scale})`;
    case 'string':
      return JSON.stringify(expr.value);
    case 'none': {
      const u = unwrapType(expr.type);
      return u.kind === 'option' && needsBoxedOption(u.elem) ? 'canonNone()' : 'null';
    }
    case 'paren':
      return `(${compileStoreExpr(expr.inner, ctx)})`;
    case 'labeled':
      return compileStoreExpr(expr.expr, ctx);
    case 'local':
      return ctx.vars.get(expr.name) ?? vIdent(expr.name);
    case 'self':
      return ctx.vars.get('self') ?? 'v_self';
    case 'state_field':
      return ctx.inNext ? `(await _batch.getAfterState()).${expr.field}` : `(await _batch.readState()).${expr.field}`;
    case 'field': {
      if (expr.targetKind === 'entity' && expr.targetArea !== undefined && expr.targetName !== undefined) {
        const info = findStoreEntityPlan(ctx.plan, expr.targetArea, expr.targetName);
        if (info !== undefined) {
          const kExpr = compileStoreExpr(expr.target, ctx);
          if (expr.field === info.ent.keyField && !ctx.inNext) return `(${kExpr})`;
          const getter =
            info.depPrefix === ''
              ? ctx.inNext
                ? `getAfter${info.ent.pascal}Row`
                : `get${info.ent.pascal}FieldRow`
              : `get${info.depPrefix}${info.ent.pascal}Row`;
          return `(await _batch.${getter}(${kExpr}))!.${expr.field}`;
        }
      }
      return `(${compileStoreExpr(expr.target, ctx)}).${expr.field}`;
    }
    case 'tuple_proj':
      return `(${compileStoreExpr(expr.target, ctx)})[${expr.index}]`;
    case 'record_lit':
      return `{ ${expr.fields.map(f => `${f.name}: ${compileStoreExpr(f.value, ctx)}`).join(', ')} }`;
    case 'record_update':
      return `{ ...(${compileStoreExpr(expr.target, ctx)}), ${expr.fields.map(f => `${f.name}: ${compileStoreExpr(f.value, ctx)}`).join(', ')} }`;
    case 'list_lit':
      return `[${expr.elements.map(e => compileStoreExpr(e, ctx)).join(', ')}]`;
    case 'set_lit': {
      const su = unwrapType(expr.type);
      const cmp = su.kind === 'set' ? txCmpFnExpr(su.elem, ctx) : 'compareStoreValues';
      return `dedupSortBy([${expr.elements.map(e => compileStoreExpr(e, ctx)).join(', ')}], _x => _x, ${cmp})`;
    }
    case 'tuple_lit':
      return `([${expr.elements.map(e => compileStoreExpr(e, ctx)).join(', ')}] as const)`;
    case 'ctor_ref':
      return expr.ctorKind === 'union_nullary'
        ? `{ kind: ${JSON.stringify(expr.memberOrVariant)} as const }`
        : `(${JSON.stringify(expr.memberOrVariant)} as const)`;
    case 'unary':
      if (expr.op === 'not') return `!(${compileStoreExpr(expr.operand, ctx)})`;
      return isDecimalType(expr.operand.type)
        ? `negCanonDecimal(${compileStoreExpr(expr.operand, ctx)})`
        : `-(${compileStoreExpr(expr.operand, ctx)})`;
    case 'binary': {
      const l = compileStoreExpr(expr.left, ctx);
      const r = compileStoreExpr(expr.right, ctx);
      const isDec = isDecimalType(expr.leftType) && isDecimalType(expr.rightType);
      switch (expr.op) {
        case '==':
          return `storeValuesEqual(${l}, ${r})`;
        case '!=':
          return `!storeValuesEqual(${l}, ${r})`;
        case '<':
          return `(${txCmpCallExpr(expr.leftType, l, r, ctx)} < 0)`;
        case '<=':
          return `(${txCmpCallExpr(expr.leftType, l, r, ctx)} <= 0)`;
        case '>':
          return `(${txCmpCallExpr(expr.leftType, l, r, ctx)} > 0)`;
        case '>=':
          return `(${txCmpCallExpr(expr.leftType, l, r, ctx)} >= 0)`;
        case 'and':
          return `((${l}) && (${r}))`;
        case 'or':
          return `((${l}) || (${r}))`;
        case 'implies':
          return `(!(${l}) || (${r}))`;
        case '+':
          return isDec ? `addCanonDecimal(${l}, ${r})` : `((${l}) + (${r}))`;
        case '-':
          return isDec ? `subCanonDecimal(${l}, ${r})` : `((${l}) - (${r}))`;
        case '*':
          return isDec ? `mulCanonDecimal(${l}, ${r})` : `((${l}) * (${r}))`;
        case 'div':
          return ctx.usesBigInt ? `((${l}) / (${r}))` : `Math.trunc((${l}) / (${r}))`;
        case 'mod':
          return `((${l}) % (${r}))`;
        case 'in':
          return `((_lv: unknown, _rv: readonly unknown[]) => _rv.some(_el => storeValuesEqual(_lv, _el)))(${l}, ${r})`;
        case 'not in':
          return `((_lv: unknown, _rv: readonly unknown[]) => !_rv.some(_el => storeValuesEqual(_lv, _el)))(${l}, ${r})`;
        case 'union': {
          const lu = unwrapType(expr.leftType);
          const cmp = lu.kind === 'set' || lu.kind === 'list' ? txCmpFnExpr(lu.elem, ctx) : 'compareStoreValues';
          return `dedupSortBy([...(${l}), ...(${r})], _x => _x, ${cmp})`;
        }
        case 'inter':
        case 'diff': {
          const lu = unwrapType(expr.leftType);
          const elTs = lu.kind === 'set' || lu.kind === 'list' ? storeTypeToTS(lu.elem, ctx.plan) : 'unknown';
          const cmp = lu.kind === 'set' || lu.kind === 'list' ? txCmpFnExpr(lu.elem, ctx) : 'compareStoreValues';
          const neg = expr.op === 'diff' ? '!' : '';
          return `((_lv: readonly (${elTs})[], _rv: readonly unknown[]) => dedupSortBy(_lv.filter(_x => ${neg}_rv.some(_y => storeValuesEqual(_x, _y))), _x => _x, ${cmp}))(${l}, ${r})`;
        }
        case '..': {
          const numT = ctx.usesBigInt ? 'bigint' : 'number';
          return `((_lv: ${numT}, _rv: ${numT}) => Array.from({ length: Math.max(0, Number(_rv - _lv) + 1) }, (_, _i) => _lv + ${ctx.usesBigInt ? 'BigInt(_i)' : '_i'}))(${l}, ${r})`;
        }
      }
      break;
    }
    case 'if':
      return `((${compileStoreExpr(expr.cond, ctx)}) ? (${compileStoreExpr(expr.thenExpr, ctx)}) : (${compileStoreExpr(expr.elseExpr, ctx)}))`;
    case 'let': {
      const bn = vIdent(expr.name);
      const val = compileStoreExpr(expr.value, ctx);
      const sub = cloneCmdCtx(ctx, new Map([[expr.name, bn]]), new Map([[expr.name, expr.value.type]]));
      return `(await (async () => { const ${bn} = ${val}; return ${compileStoreExpr(expr.body, sub)}; })())`;
    }
    case 'match': {
      const sv = nextTemp(ctx, '_m');
      const arms = expr.arms.map(arm => {
        const b = new Map<string, string>();
        const bt = new Map<string, SemType>();
        const cond = compilePatCondition(arm.pattern, sv, ctx, b, bt, expr.scrutinee.type);
        return `if (${cond}) return ${compileStoreExpr(arm.expr, cloneCmdCtx(ctx, b, bt))};`;
      });
      return `(await (async () => { const ${sv} = ${compileStoreExpr(expr.scrutinee, ctx)}; ${arms.join(' ')} throw new Error("Non-exhaustive match"); })())`;
    }
    case 'terminal': {
      const iu = unwrapType(expr.itemType);
      const step = expr.step.kind === 'paren' ? expr.step.inner : expr.step;
      if (iu.kind === 'entity' && step.kind === 'field') {
        const info = findStoreEntityPlan(ctx.plan, iu.area, iu.name);
        if (info !== undefined) {
          const ac = info.ent.acyclics.find(a => a.field === step.field);
          const hops = expr.maxHops ?? ac?.maxHops ?? DEFAULT_ACYCLIC_HOPS;
          return `(await _batch.resolve${info.depPrefix}${info.ent.pascal}By${pascalIdent(step.field)}(${compileStoreExpr(expr.start, ctx)}, ${hops}))`;
        }
      }
      return 'null';
    }
    case 'set_comp':
    case 'list_comp': {
      const iv = vIdent(expr.item);
      const outVar = nextTemp(ctx, '_out');
      const sub = cloneCmdCtx(ctx, new Map([[expr.item, iv]]), new Map([[expr.item, expr.itemType]]));
      const finalExpr = expr.kind === 'set_comp' ? `dedupSortBy(${outVar}, _x => _x, ${txCmpFnExpr(expr.expr.type, ctx)})` : outVar;
      if (expr.resolvedAccessPath !== undefined) {
        const ap = expr.resolvedAccessPath;
        const keyF = findStoreEntityPlan(ctx.plan, ap.area, ap.entity)?.ent.keyField ?? 'id';
        const filterExpr = ap.residualFilter !== undefined ? compileStoreExpr(ap.residualFilter, sub) : 'true';
        return `(await (async () => { const ${outVar}: (${storeTypeToTS(expr.expr.type, ctx.plan)})[] = []; for (const _row of ${compileAccessPathRowsExpr(ap, ctx)}) { const ${iv} = _row.${keyF}; if (${filterExpr}) ${outVar}.push(${compileStoreExpr(expr.expr, sub)}); } return ${finalExpr}; })())`;
      }
      const whereCode = expr.where !== undefined ? compileStoreExpr(expr.where, sub) : 'true';
      return `(await (async () => { const ${outVar}: (${storeTypeToTS(expr.expr.type, ctx.plan)})[] = []; for (const ${iv} of ${compileStoreExpr(expr.iter, ctx)}) { if (${whereCode}) ${outVar}.push(${compileStoreExpr(expr.expr, sub)}); } return ${finalExpr}; })())`;
    }
    case 'quantified': {
      const iv = vIdent(expr.item);
      const sub = cloneCmdCtx(ctx, new Map([[expr.item, iv]]), new Map([[expr.item, expr.itemType]]));
      const isAll = expr.quantifier === 'all';
      if (expr.resolvedAccessPath !== undefined) {
        const ap = expr.resolvedAccessPath;
        const keyF = findStoreEntityPlan(ctx.plan, ap.area, ap.entity)?.ent.keyField ?? 'id';
        const filterExpr = ap.residualFilter !== undefined ? compileStoreExpr(ap.residualFilter, sub) : 'true';
        const bodyExpr = compileStoreExpr(expr.body, sub);
        const test = isAll ? `if (${filterExpr} && !(${bodyExpr})) return false;` : `if (${filterExpr} && (${bodyExpr})) return true;`;
        return `(await (async () => { for (const _row of ${compileAccessPathRowsExpr(ap, ctx)}) { const ${iv} = _row.${keyF}; ${test} } return ${isAll}; })())`;
      }
      const bodyExpr = compileStoreExpr(expr.body, sub);
      const test = isAll ? `if (!(${bodyExpr})) return false;` : `if (${bodyExpr}) return true;`;
      return `(await (async () => { for (const ${iv} of ${compileStoreExpr(expr.iter, ctx)}) { ${test} } return ${isAll}; })())`;
    }
    case 'map_of':
      return compileStoreMapOf(
        expr,
        ctx,
        nextTemp,
        compileStoreExpr,
        (ap, c) => (ap !== undefined ? compileAccessPathRowsExpr(ap, c) : '[]'),
        (p, area, ent) => findStoreEntityPlan(p, area, ent)?.ent.keyField ?? 'id',
      );
    case 'join_over': {
      const iv = vIdent(expr.item);
      const sub = cloneCmdCtx(ctx, new Map([[expr.item, iv]]), new Map([[expr.item, expr.itemType]]));
      const lt = unwrapType(expr.type);
      const bodyCode = compileStoreExpr(expr.body, sub);
      if (lt.kind !== 'lattice') return bodyCode;
      const bottom = lt.members[lt.bottomOrdinal ?? 0] ?? lt.members[0] ?? '';
      const ltUnion = lt.members.map(m => JSON.stringify(m)).join(' | ');
      const step = emitStoreLatticeBinaryStep(lt, 'join', '_acc', bodyCode);
      return `(await (async (): Promise<${ltUnion}> => { let _acc: ${ltUnion} = ${JSON.stringify(bottom)}; for (const ${iv} of ${compileStoreExpr(expr.iter, ctx)}) { _acc = ${step}; } return _acc; })())`;
    }
    case 'combinator':
      return compileStoreCombinator(expr, ctx, nextTemp, intLit, compileStoreExpr);
    case 'builtin':
      return compileBuiltin(expr.name, expr.args, expr.type, ctx);
    case 'call': {
      if (expr.target.kind === 'builtin') return compileBuiltin(expr.target.name, expr.args, expr.type, ctx);
      const argsCode = expr.args.map(a => compileStoreExpr(a, ctx));
      if (expr.target.kind === 'binds_fn') {
        if (ctx.externVar !== undefined) {
          const ownerArea = expr.target.area ?? ctx.plan.area.areaName;
          const target = externCallTargetExpr(
            ctx.externVar,
            ownerArea,
            externMethodCamel(expr.target.name),
            ctx.externOwners ?? [ownerArea],
            'ts',
          );
          const convertedArgs = argsCode.map((ac, i) =>
            unwrapType(expr.args[i]!.type).kind === 'decimal' ? `formatCanonDecimal(${ac})` : ac,
          );
          const uRet = unwrapType(expr.type);
          const rawCall = `${target}(${convertedArgs.join(', ')})`;
          if (uRet.kind === 'decimal') return `parseCanonDecimalLiteral(${rawCall})`;
          if (uRet.kind === 'result') {
            return `((_r) => _r.ok ? { ok: true as const, value: _r.value } : { ok: false as const, value: _r.value })(${rawCall})`;
          }
          if (uRet.kind === 'option') {
            return `((_o) => _o === null ? { tag: "none" as const } : { tag: "some" as const, value: _o })(${rawCall})`;
          }
          return rawCall;
        }
        throw new Error(`External binds fn "${expr.target.name}" requires StorePort externs injection.`);
      }
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') {
        const cArea = expr.target.area ?? ctx.plan.area.areaName;
        const cOwners =
          ctx.program !== undefined ? (buildProgramExternDepPlan(ctx.program).get(cArea)?.ownerAreasForDecl(expr.target.name) ?? []) : [];
        const extArg =
          cOwners.length > 0 && ctx.externVar !== undefined
            ? ', ' + externPassArgExpr(ctx.externVar, ctx.externOwners ?? [], cOwners, 'ts')
            : '';
        const calleeFn = expr.target.kind === 'query' ? `_query_${camelIdent(expr.target.name)}` : camelIdent(expr.target.name);
        return `(await ${calleeFn}(_batch${argsCode.length > 0 ? ', ' + argsCode.join(', ') : ''}${extArg}))`;
      }
      if (expr.target.kind === 'union_variant') {
        const resU = unwrapType(expr.type);
        const uDef = resU.kind === 'union' ? resU : undefined;
        const accessMode = ctx.txPlan.variantAccessModeFor(uDef, expr.target.name);
        if (accessMode === 'access_by_field_name') {
          const nf = uDef?.namedVariants?.get(expr.target.name) ?? [];
          const props = [
            `kind: ${JSON.stringify(expr.target.name)} as const`,
            ...nf.map((f, i) => `${sanitizeIdent(f.name)}: ${argsCode[i]}`),
          ];
          return `{ ${props.join(', ')} }`;
        }
        return argsCode.length === 0
          ? `{ kind: ${JSON.stringify(expr.target.name)} as const }`
          : `{ kind: ${JSON.stringify(expr.target.name)} as const, args: [${argsCode.join(', ')}] as const }`;
      }
      return `${sanitizeIdent(expr.target.name)}(${argsCode.join(', ')})`;
    }
    default:
      return 'undefined';
  }
}
