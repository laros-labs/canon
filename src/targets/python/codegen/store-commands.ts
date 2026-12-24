import type { ProgramEnv } from '../../../core/env.ts';
import { getEnumOrder } from '../../../core/ir/plan-execution.ts';
import { planTransaction } from '../../../core/ir/plan-transaction.ts';
import type { IrAction, IrEffect, IrExpr, IrPreEffect, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { emitBatchBuilderClass } from './store-batch-builder.ts';
import {
  compileBuiltinAsync,
  compileCombinatorAsync,
  emitAccessPathFetch,
  emitIndexedLoop,
  lookupEnt,
  nextTmp,
  ordMapForType,
  tupleLit,
  withRow,
  withVar,
  wrapGenExpr,
  type CmdCtx,
} from './store-commands-expr.ts';
import { collectPyStoreReachable, compilePatternCondPy, PY_STORE_COMMANDS_RUNTIME } from './store-commands-runtime.ts';
import { entityKeyStr, pySafeIdent, pyStoreType, toPascal, toSnake, type StoreAreaMeta } from './store-types.ts';

const isPubDecl = (meta: StoreAreaMeta, kind: 'ActionDecl' | 'QueryDecl', name: string) =>
  meta.area.spec.decls.some(d => d.kind === kind && d.name.name === name && d.isPub === true);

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
        if (expr.op === 'union') return `_canon_to_set(tuple(${l}) + tuple(${r})${os})`;
        const gen = `_x for _x in (${l}) if _x ${expr.op === 'inter' ? 'in' : 'not in'} (${r})`;
        return `_canon_to_set(${wrapGenExpr(gen, ctx)}${os})`;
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
        const arm = expr.arms[i]!, bindings = new Map<string, string>(), cond = compilePatternCondPy(arm.pattern, scrVar, bindings, ctx.txPlan);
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
      const { subCtx, bodyPad } = emitIndexedLoop(lines, pad, expr.item, expr.resolvedAccessPath, expr.iter, expr.where, ctx, compileExprAsync);
      lines.push(`${bodyPad}${outVar}.append(${compileExprAsync(lines, bodyPad, expr.expr, subCtx)})`);
      const om = ordMapForType(expr.expr.type, ctx);
      return expr.kind === 'set_comp' ? `_canon_to_set(${outVar}${om !== null ? `, ${om}` : ''})` : `tuple(${outVar})`;
    }
    case 'quantified': {
      const resVar = nextTmp(ctx, '_q'), isAll = expr.quantifier === 'all';
      lines.push(`${pad}${resVar} = ${isAll ? 'True' : 'False'}`);
      const { subCtx, bodyPad } = emitIndexedLoop(lines, pad, expr.item, expr.resolvedAccessPath, expr.iter, undefined, ctx, compileExprAsync);
      const bc = compileExprAsync(lines, bodyPad, expr.body, subCtx);
      lines.push(isAll ? `${bodyPad}if not (${bc}): ${resVar} = False; break` : `${bodyPad}if (${bc}): ${resVar} = True; break`);
      return resVar;
    }
    case 'map_of': {
      const entriesVar = nextTmp(ctx, '_mp');
      lines.push(`${pad}${entriesVar}: dict[Any, Any] = {}`);
      if (expr.comp !== undefined) {
        const c = expr.comp, { subCtx, bodyPad } = emitIndexedLoop(lines, pad, c.item, c.resolvedAccessPath, c.iter, c.where, ctx, compileExprAsync);
        const mk = compileExprAsync(lines, bodyPad, c.key, subCtx), mv = compileExprAsync(lines, bodyPad, c.value, subCtx);
        lines.push(`${bodyPad}${entriesVar}[${mk}] = ${mv}`);
      } else {
        for (const e of expr.entries) lines.push(`${pad}${entriesVar}[${compileExprAsync(lines, pad, e.key, ctx)}] = ${compileExprAsync(lines, pad, e.value, ctx)}`);
      }
      return `tuple((k, ${entriesVar}[k]) for k in sorted(${entriesVar}.keys()))`;
    }
    case 'combinator': return compileCombinatorAsync(lines, pad, expr, ctx, compileExprAsync);
    case 'builtin': return compileBuiltinAsync(lines, pad, expr.name, expr.args, ctx, compileExprAsync, expr.resolvedAccessPath);
    case 'call':
      if (expr.target.kind === 'builtin') return compileBuiltinAsync(lines, pad, expr.target.name, expr.args, ctx, compileExprAsync);
      if (expr.target.kind === 'union_variant') {
        const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx));
        const u = unwrapType(expr.type);
        const unionType = u.kind === 'union' ? u : undefined;
        const named = unionType?.namedVariants?.get(expr.target.name);
        if (ctx.txPlan.variantAccessModeFor(unionType, expr.target.name) === 'access_by_field_name' && named !== undefined) {
          const pairs = [`"tag": ${JSON.stringify(expr.target.name)}`, ...named.map((nf, i) => `${JSON.stringify(nf.name)}: ${av[i] ?? 'None'}`)];
          return `{${pairs.join(', ')}}`;
        }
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

function emitChoosePreEffect(lines: string[], pad: string, pe: Extract<IrPreEffect, { kind: 'choose' }>, c: CmdCtx): CmdCtx {
  const cPlan = c.txPlan.chooses.find(p => p.ownerName === c.ownerName && p.name === pe.name && p.binderName === pe.binderName);
  if (cPlan !== undefined && !cPlan.hasDominatingBinding) {
    throw new Error(`Choose "${pe.binderName}" in ${c.ownerName} lacks a dominating binding (choose_reject_missing_binding).`);
  }
  const candsVar = nextTmp(c, '_cands');
  const itemVar = nextTmp(c, `_${pySafeIdent(pe.binderName)}`);
  lines.push(`${pad}${candsVar}: list[Any] = []`);
  if (pe.domain.kind === 'in') {
    const iterCode = compileExprAsync(lines, pad, pe.domain.iter, c);
    lines.push(`${pad}for ${itemVar} in _canon_to_list(${iterCode}):`);
    if (pe.where !== undefined) lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
    lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
  } else {
    const du = unwrapType(pe.domain.domainType);
    if (du.kind === 'entity') {
      const ent = lookupEnt(c.meta, du.area, du.name);
      if (ent !== undefined) {
        const rawVar = nextTmp(c, '_raw'), rowVar = nextTmp(c, '_row'), keyAttr = pySafeIdent(ent.keyField);
        lines.push(`${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`, `${pad}for _cr in ${rawVar}: _batch.cache_row(${JSON.stringify(entityKeyStr(ent.area, ent.name))}, _cr.${keyAttr}, _cr)`, `${pad}for ${rowVar} in ${rawVar}:`, `${pad}    ${itemVar} = ${rowVar}.${keyAttr}`);
        if (pe.where !== undefined) lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withRow(c, pe.binderName, itemVar, ent, rowVar))}): continue`);
        lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
      }
    } else if (du.kind === 'enum' || du.kind === 'lattice' || du.kind === 'subset') {
      const desc = getEnumOrder(c.txPlan.enumOrders, du.area, du.name);
      const mems = desc !== undefined ? desc.members : du.members;
      lines.push(`${pad}for ${itemVar} in ${tupleLit(mems.map(m => JSON.stringify(m)))}:`);
      if (pe.where !== undefined) lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
      lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
    } else if (du.kind === 'bool') {
      lines.push(`${pad}for ${itemVar} in (False, True):`);
      if (pe.where !== undefined) lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
      lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
    }
  }
  const om = cPlan?.orderBasis === 'order_canonical_entity_key' ? null : ordMapForType(pe.itemType, c);
  const okVar = nextTmp(c, '_cok'), chosenVar = nextTmp(c, `_${pySafeIdent(pe.binderName)}_chosen`);
  const bk = JSON.stringify(pe.binderName);
  const hw = c.hasWitnessesVar ? `(witnesses is not None and ${bk} in witnesses)` : 'False';
  const wv = c.hasWitnessesVar ? `(witnesses[${bk}] if witnesses is not None and ${bk} in witnesses else None)` : 'None';
  lines.push(`${pad}${okVar}, ${chosenVar} = _canon_choose_select(${candsVar}, ${om ?? 'None'}, ${hw}, ${wv})`, `${pad}if not ${okVar}: raise SpecPreconditionError(${JSON.stringify(`Action ${c.ownerName} disabled: empty choose domain for '${pe.binderName}'`)})`);
  const next = withVar(c, pe.binderName, chosenVar);
  return pe.name !== pe.binderName ? withVar(next, pe.name, chosenVar) : next;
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
    } else if (pe.kind === 'choose') {
      c = emitChoosePreEffect(lines, pad, pe, c);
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
      lines.push(`${pad}    ${rowVar} = ${ent.rowClass}(${pe.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, `${pad}    `, f.value, loopCtx)}`).join(', ')})`, `${pad}    _batch.stage_create(${JSON.stringify(ent.name)}, ${rowVar}.${keyAttr}, ${rowVar})`, pe.collectionKind === 'set' ? `${pad}    ${bufVar}.append((${itemVar}, ${rowVar}.${keyAttr}))` : `${pad}    ${bufVar}.append(${rowVar}.${keyAttr})`);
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
      if (ent === undefined) continue;
      const known = ctx.knownRows.get(eff.targetVar);
      if (known !== undefined && known.ent.name === ent.name) lines.push(`${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${known.rowVar})`);
      else { const bVar = nextTmp(ctx, '_before'); lines.push(`${pad}${bVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyVar}, lambda _kv=${keyVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`, `${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${bVar})`); }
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
      const { rowsVar, ent } = emitAccessPathFetch(lines, pad, eff.resolvedAccessPath, ctx, compileExprAsync), rowVar = nextTmp(ctx, '_row'), keyVar = nextTmp(ctx, `_${pySafeIdent(eff.item)}`);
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
  let ctx: CmdCtx = { ...ctx0, ownerName: r.name };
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
  let ctx: CmdCtx = { ...ctx0, ownerName: q.name };
  for (let i = 0; i < q.params.length; i++) ctx = withVar(ctx, q.params[i]!.name, pNames[i]!);
  for (const req of q.requires) lines.push(`    if not (${compileExprAsync(lines, '    ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in query ${q.name}`)})`);
  ctx = emitPreEffects(lines, '    ', q.preEffects, ctx);
  const ret = q.returnExpr !== undefined ? compileExprAsync(lines, '    ', q.returnExpr, ctx) : 'None';
  lines.push(q.errorType.kind !== 'never' ? `    return {"ok": True, "value": ${ret}}` : `    return ${ret}`, '');
  if (!isExported) return;
  lines.push(`async def ${fnName}(port_or_tx: ${ctx0.meta.pascalArea}StorePort | ${ctx0.meta.pascalArea}StoreTx${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}) -> Any:`, '    if hasattr(port_or_tx, "transact"):', `        return await port_or_tx.transact(lambda _t: ${impl}(SimultaneousBatchBuilder(_t)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''}))`, `    return await ${impl}(SimultaneousBatchBuilder(port_or_tx)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''})`, '');
}

function emitAction(lines: string[], a: IrAction, fnName: string, ctx0: CmdCtx): void {
  const pNames = a.params.map(p => pySafeIdent(`v_${p.name}`)), pDecls = a.params.map((p, i) => `${pNames[i]!}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`);
  const hasChoose = a.hasChoose || a.preEffects.some(pe => pe.kind === 'choose');
  const sigTail = `${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}${hasChoose ? ', *, witnesses: dict[str, Any] | None = None' : ''}`;
  lines.push(`async def ${fnName}(port: ${ctx0.meta.pascalArea}StorePort${sigTail}) -> Any:`, `    async def _run(_tx: ${ctx0.meta.pascalArea}StoreTx) -> Any:`, '        _batch = SimultaneousBatchBuilder(_tx)', '        _pre_state = await _batch.read_state()');
  let ctx: CmdCtx = { ...ctx0, ownerName: a.name, hasWitnessesVar: hasChoose };
  for (let i = 0; i < a.params.length; i++) ctx = withVar(ctx, a.params[i]!.name, pNames[i]!);
  for (const req of a.requires) lines.push(`        if not (${compileExprAsync(lines, '        ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in action ${a.name}`)})`);
  ctx = emitPreEffects(lines, '        ', a.preEffects, ctx);
  emitEffects(lines, '        ', a.effects, ctx);
  const ret = a.returnExpr !== undefined ? compileExprAsync(lines, '        ', a.returnExpr, ctx) : 'None';
  lines.push('        if _batch.has_mutations():', '            await _tx.apply_mutation_batch(_batch.build_batch())', a.errorType.kind !== 'never' ? `        return {"ok": True, "value": ${ret}}` : `        return ${ret}`, '    return await port.transact(_run)', '');
}

/** Emits `<area>_commands_canon.py` (StorePort async commands & queries driven by Core `TransactionPlan`). */
export function emitStoreCommandsPy(meta: StoreAreaMeta, program: ProgramEnv, pubOnly = true): string {
  const txPlan = planTransaction(meta.area, program, meta.irArea);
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
    `# Generated by Canon py-store emitter — do not edit.`, `# Area: ${meta.area.areaName} (StorePort async commands & queries)`,
    'from __future__ import annotations', '', 'from dataclasses import replace as _dc_replace',
    'from decimal import Context as _DecContext, Decimal, InvalidOperation as _DecInvalidOp, ROUND_CEILING, ROUND_DOWN, ROUND_FLOOR, ROUND_HALF_DOWN, ROUND_HALF_EVEN, ROUND_HALF_UP, localcontext as _localcontext',
    'from typing import Any, Awaitable, Callable', '',
    'try:', `    from .${meta.storeModuleName} import (`, ...imports.map(n => `        ${n},`), '    )',
    'except ImportError:', `    from ${meta.storeModuleName} import (`, ...imports.map(n => `        ${n},`), '    )',
    PY_STORE_COMMANDS_RUNTIME,
  ];
  emitBatchBuilderClass(lines, meta);
  const mkCtx = (): CmdCtx => ({ meta, program, txPlan, ownerName: meta.area.areaName, helperNameByKey, vars: new Map(), knownRows: new Map(), tmp: { n: 0 }, inNext: false, stateVar: '_pre_state', hasWitnessesVar: false });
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
