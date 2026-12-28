import { buildProgramExternDepPlan, externCallTargetExpr, externPassArgExpr } from '../../../core/glue/extern-deps.ts';
import { storeRuleHelperStem } from '../../../core/ir/store-reach.ts';
import type { IrExpr } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import {
  compileBuiltinAsync,
  compileCombinatorAsync,
  emitIndexedLoop,
  lookupEnt,
  nextTmp,
  ordMapForType,
  tupleLit,
  withVar,
  wrapGenExpr,
  type CmdCtx,
} from './store-commands-expr.ts';
import { compilePatternCondPy } from './store-commands-runtime.ts';
import { entityKeyStr, pySafeIdent, toSnake } from './store-types.ts';

/** Compiles an async IR expression inside a Python StorePort command, query, or rule body. */
export function compileExprAsync(lines: string[], pad: string, expr: IrExpr, ctx: CmdCtx): string {
  switch (expr.kind) {
    case 'unit':
    case 'none':
      return 'None';
    case 'bool':
      return expr.value ? 'True' : 'False';
    case 'int':
      return `${expr.value}`;
    case 'decimal':
      return `Decimal(${JSON.stringify(expr.raw)})`;
    case 'string':
      return JSON.stringify(expr.value);
    case 'paren':
      return `(${compileExprAsync(lines, pad, expr.inner, ctx)})`;
    case 'labeled':
      return compileExprAsync(lines, pad, expr.expr, ctx);
    case 'local':
      return ctx.vars.get(expr.name) ?? pySafeIdent(`v_${expr.name}`);
    case 'self':
      return ctx.vars.get('self') ?? 'v_self';
    case 'state_field': {
      const v = nextTmp(ctx, ctx.inNext ? '_nst' : '_st');
      lines.push(
        ctx.inNext
          ? `${pad}${v} = _batch.read_after_state(${ctx.stateVar})`
          : ctx.dynamicInNext
            ? `${pad}${v} = _batch.read_after_state(${ctx.stateVar}) if _in_next else await _batch.read_state()`
            : `${pad}${v} = await _batch.read_state()`,
      );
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
          const keyExpr = compileExprAsync(lines, pad, expr.target, ctx),
            kVar = nextTmp(ctx, '_fk'),
            rVar = nextTmp(ctx, '_row');
          lines.push(
            `${pad}${kVar} = ${keyExpr}`,
            `${pad}${rVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${kVar}, lambda _kv=${kVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`,
          );
          if (ent.isLocal && ctx.inNext) {
            const aVar = nextTmp(ctx, '_arow');
            lines.push(`${pad}${aVar} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kVar}, ${rVar})`);
            return `${aVar}.${fAttr}`;
          }
          if (ent.isLocal && ctx.dynamicInNext) {
            lines.push(
              `${pad}if _in_next: ${rVar} = _batch.read_after_entity(${JSON.stringify(ent.name)}, ${kVar}, ${rVar})`,
              `${pad}elif ${rVar} is None: ${rVar} = _batch.get_created(${JSON.stringify(ent.name)}, ${kVar})`,
            );
            return `${rVar}.${fAttr}`;
          }
          if (ent.isLocal) {
            lines.push(`${pad}if ${rVar} is None: ${rVar} = _batch.get_created(${JSON.stringify(ent.name)}, ${kVar})`);
          }
          return `${rVar}.${fAttr}`;
        }
      }
      return `(${compileExprAsync(lines, pad, expr.target, ctx)}).${pySafeIdent(expr.field)}`;
    }
    case 'tuple_proj':
      return `(${compileExprAsync(lines, pad, expr.target, ctx)})[${expr.index}]`;
    case 'record_lit': {
      const u = unwrapType(expr.type);
      const cls =
        u.kind === 'record' && u.name !== undefined && u.area !== undefined
          ? ctx.helperNameByKey.get(entityKeyStr(u.area, u.name))
          : undefined;
      return cls !== undefined
        ? `${cls}(${expr.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')})`
        : `{${expr.fields.map(f => `${JSON.stringify(f.name)}: ${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')}}`;
    }
    case 'record_update':
      return `_dc_replace(${compileExprAsync(lines, pad, expr.target, ctx)}, ${expr.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, pad, f.value, ctx)}`).join(', ')})`;
    case 'list_lit':
    case 'tuple_lit':
      return tupleLit(expr.elements.map(e => compileExprAsync(lines, pad, e, ctx)));
    case 'set_lit': {
      const su = unwrapType(expr.type),
        om = su.kind === 'set' ? ordMapForType(su.elem, ctx) : null;
      return expr.elements.length === 0
        ? '()'
        : `_canon_to_set(${tupleLit(expr.elements.map(e => compileExprAsync(lines, pad, e, ctx)))}${om !== null ? `, ${om}` : ''})`;
    }
    case 'unary': {
      const o = compileExprAsync(lines, pad, expr.operand, ctx);
      if (expr.op === 'not') return `(not (${o}))`;
      return unwrapType(expr.operand.type).kind === 'decimal' ? `_canon_neg_decimal(${o})` : `(-(${o}))`;
    }
    case 'binary': {
      if (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies') {
        const resVar = nextTmp(ctx, '_b'),
          l = compileExprAsync(lines, pad, expr.left, ctx),
          init = expr.op === 'and' ? 'False' : 'True',
          cond = expr.op === 'or' ? `not (${l})` : `(${l})`;
        lines.push(`${pad}${resVar} = ${init}`, `${pad}if ${cond}:`);
        lines.push(`${pad}    ${resVar} = bool(${compileExprAsync(lines, `${pad}    `, expr.right, ctx)})`);
        return resVar;
      }
      const l = compileExprAsync(lines, pad, expr.left, ctx),
        r = compileExprAsync(lines, pad, expr.right, ctx);
      if (expr.op === 'div') return `_div_int(${l}, ${r})`;
      if (expr.op === 'mod') return `_mod_int(${l}, ${r})`;
      if (expr.op === 'union' || expr.op === 'inter' || expr.op === 'diff') {
        const lu = unwrapType(expr.leftType),
          om = lu.kind === 'set' || lu.kind === 'list' ? ordMapForType(lu.elem, ctx) : null,
          os = om !== null ? `, ${om}` : '';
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
      const resVar = nextTmp(ctx, '_if'),
        cond = compileExprAsync(lines, pad, expr.cond, ctx);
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
      const scrVar = nextTmp(ctx, '_m'),
        resVar = nextTmp(ctx, '_mr');
      lines.push(`${pad}${scrVar} = ${compileExprAsync(lines, pad, expr.scrutinee, ctx)}`, `${pad}${resVar}: Any = None`);
      for (let i = 0; i < expr.arms.length; i++) {
        const arm = expr.arms[i]!,
          bindings = new Map<string, string>(),
          cond = compilePatternCondPy(arm.pattern, scrVar, bindings, ctx.txPlan);
        lines.push(`${pad}${i === 0 ? 'if' : 'elif'} ${cond}:`);
        let subCtx = ctx;
        for (const [bn, be] of bindings) {
          const bv = nextTmp(ctx, `_${pySafeIdent(bn)}`);
          lines.push(`${pad}    ${bv} = ${be}`);
          subCtx = withVar(subCtx, bn, bv);
        }
        lines.push(`${pad}    ${resVar} = ${compileExprAsync(lines, `${pad}    `, arm.expr, subCtx)}`);
      }
      return resVar;
    }
    case 'terminal': {
      const startCode = compileExprAsync(lines, pad, expr.start, ctx),
        itemU = unwrapType(expr.itemType);
      const step = expr.step.kind === 'paren' ? expr.step.inner : expr.step,
        resVar = nextTmp(ctx, '_term');
      if (itemU.kind === 'entity' && step.kind === 'field') {
        const ent = lookupEnt(ctx.meta, itemU.area, itemU.name),
          ac = ent?.acyclics.find(a => a.field === step.field);
        if (ent !== undefined && ac !== undefined) {
          const sVar = nextTmp(ctx, '_ts');
          const mh = expr.maxHops ?? ac.maxHops;
          const postCall = `await _batch.read_after_terminal(${JSON.stringify(ent.name)}, ${JSON.stringify(pySafeIdent(ent.keyField))}, ${JSON.stringify(pySafeIdent(ac.field))}, ${sVar}, ${mh}, lambda: _tx.list_all_${ent.methodPrefix}())`;
          const preCall = `(await _tx.${ac.methodName}((${sVar},), ${mh})).get(${sVar})`;
          lines.push(`${pad}${sVar} = ${startCode}`);
          if (ent.isLocal && ctx.inNext) lines.push(`${pad}${resVar} = None if ${sVar} is None else ${postCall}`);
          else if (ent.isLocal && ctx.dynamicInNext)
            lines.push(`${pad}${resVar} = None if ${sVar} is None else (${postCall} if _in_next else ${preCall})`);
          else lines.push(`${pad}${resVar} = None if ${sVar} is None else ${preCall}`);
          return resVar;
        }
      }
      lines.push(`${pad}${resVar} = ${startCode}`);
      return resVar;
    }
    case 'set_comp':
    case 'list_comp': {
      const outVar = nextTmp(ctx, '_comp');
      lines.push(`${pad}${outVar}: list[Any] = []`);
      const { subCtx, bodyPad } = emitIndexedLoop(
        lines,
        pad,
        expr.item,
        expr.resolvedAccessPath,
        expr.iter,
        expr.where,
        ctx,
        compileExprAsync,
      );
      lines.push(`${bodyPad}${outVar}.append(${compileExprAsync(lines, bodyPad, expr.expr, subCtx)})`);
      const om = ordMapForType(expr.expr.type, ctx);
      return expr.kind === 'set_comp' ? `_canon_to_set(${outVar}${om !== null ? `, ${om}` : ''})` : `tuple(${outVar})`;
    }
    case 'quantified': {
      const resVar = nextTmp(ctx, '_q'),
        isAll = expr.quantifier === 'all';
      lines.push(`${pad}${resVar} = ${isAll ? 'True' : 'False'}`);
      const { subCtx, bodyPad } = emitIndexedLoop(
        lines,
        pad,
        expr.item,
        expr.resolvedAccessPath,
        expr.iter,
        undefined,
        ctx,
        compileExprAsync,
      );
      const bc = compileExprAsync(lines, bodyPad, expr.body, subCtx);
      lines.push(isAll ? `${bodyPad}if not (${bc}): ${resVar} = False; break` : `${bodyPad}if (${bc}): ${resVar} = True; break`);
      return resVar;
    }
    case 'map_of': {
      const mu = unwrapType(expr.type),
        om = mu.kind === 'map' ? ordMapForType(mu.key, ctx) : null,
        omArg = om !== null ? `, ${om}` : '',
        entriesVar = nextTmp(ctx, '_mp');
      lines.push(`${pad}${entriesVar}: dict[tuple[Any, ...], tuple[Any, Any]] = {}`);
      if (expr.comp !== undefined) {
        const c = expr.comp,
          { subCtx, bodyPad } = emitIndexedLoop(lines, pad, c.item, c.resolvedAccessPath, c.iter, c.where, ctx, compileExprAsync);
        const mk = compileExprAsync(lines, bodyPad, c.key, subCtx),
          mv = compileExprAsync(lines, bodyPad, c.value, subCtx),
          mkVar = nextTmp(ctx, '_mk');
        lines.push(`${bodyPad}${mkVar} = ${mk}`, `${bodyPad}${entriesVar}[_canon_sem_key(${mkVar}${omArg})] = (${mkVar}, ${mv})`);
      } else {
        for (const e of expr.entries) {
          const mkVar = nextTmp(ctx, '_mk');
          lines.push(
            `${pad}${mkVar} = ${compileExprAsync(lines, pad, e.key, ctx)}`,
            `${pad}${entriesVar}[_canon_sem_key(${mkVar}${omArg})] = (${mkVar}, ${compileExprAsync(lines, pad, e.value, ctx)})`,
          );
        }
      }
      return `tuple(${entriesVar}[_sk] for _sk in sorted(${entriesVar}.keys()))`;
    }
    case 'join_over': {
      const lt = unwrapType(expr.type);
      const itVar = nextTmp(ctx, `_${pySafeIdent(expr.item)}`);
      const subCtx = withVar(ctx, expr.item, itVar);
      const iterCode = compileExprAsync(lines, pad, expr.iter, ctx);
      const pyName = lt.kind === 'lattice' ? ctx.helperNameByKey.get(entityKeyStr(lt.area, lt.name)) : undefined;
      if (lt.kind !== 'lattice' || pyName === undefined || lt.members.length === 0) {
        return compileExprAsync(lines, pad, expr.body, subCtx);
      }
      const accVar = nextTmp(ctx, '_jo');
      lines.push(`${pad}${accVar} = ${pyName}_BOTTOM`, `${pad}for ${itVar} in _canon_to_list(${iterCode}):`);
      const bodyCode = compileExprAsync(lines, `${pad}    `, expr.body, subCtx);
      lines.push(
        lt.joinMatrix !== undefined
          ? `${pad}    ${accVar} = ${pyName}_MEMBERS[${pyName}_JOIN[${pyName}_ORDINAL[${accVar}]][${pyName}_ORDINAL[${bodyCode}]]]`
          : `${pad}    if ${pyName}_ORDINAL[${bodyCode}] > ${pyName}_ORDINAL[${accVar}]: ${accVar} = ${bodyCode}`,
      );
      return accVar;
    }
    case 'combinator':
      return compileCombinatorAsync(lines, pad, expr, ctx, compileExprAsync);
    case 'builtin':
      return compileBuiltinAsync(lines, pad, expr.name, expr.args, ctx, compileExprAsync, expr.resolvedAccessPath, expr.type);
    case 'call':
      if (expr.target.kind === 'builtin') {
        return compileBuiltinAsync(lines, pad, expr.target.name, expr.args, ctx, compileExprAsync, undefined, expr.type);
      }
      if (expr.target.kind === 'union_variant') {
        const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx));
        const u = unwrapType(expr.type);
        const unionType = u.kind === 'union' ? u : undefined;
        const named = unionType?.namedVariants?.get(expr.target.name);
        if (ctx.txPlan.variantAccessModeFor(unionType, expr.target.name) === 'access_by_field_name' && named !== undefined) {
          const pairs = [
            `"tag": ${JSON.stringify(expr.target.name)}`,
            ...named.map((nf, i) => `${JSON.stringify(nf.name)}: ${av[i] ?? 'None'}`),
          ];
          return `{${pairs.join(', ')}}`;
        }
        return av.length === 0
          ? `CanonVariant(kind=${JSON.stringify(expr.target.name)})`
          : `CanonVariant(kind=${JSON.stringify(expr.target.name)}, args=${tupleLit(av)})`;
      }
      if (expr.target.kind === 'binds_fn') {
        if (ctx.externVar !== undefined) {
          const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx));
          const ownerArea = expr.target.area ?? ctx.meta.irArea.areaName;
          const target = externCallTargetExpr(ctx.externVar, ownerArea, expr.target.name, ctx.externOwners ?? [ownerArea], 'python');
          const resVar = nextTmp(ctx, '_ext');
          lines.push(`${pad}${resVar} = ${target}(${av.join(', ')})`);
          const uRet = unwrapType(expr.type);
          if (uRet.kind === 'result') {
            return `({"ok": True, "value": ${resVar}["value"]} if ${resVar}.get("ok") is True else {"ok": False, "value": ${resVar}["error"]})`;
          }
          return resVar;
        }
        throw new Error(`External binds fn "${expr.target.name}" requires StorePort externs injection.`);
      }
      if (expr.target.kind === 'rule' || expr.target.kind === 'grid' || expr.target.kind === 'query') {
        const av = expr.args.map(a => compileExprAsync(lines, pad, a, ctx)),
          resVar = nextTmp(ctx, '_call'),
          nextKw = ctx.inNext ? ', _in_next=True' : ctx.dynamicInNext ? ', _in_next=_in_next' : '';
        const calleeArea = expr.target.area ?? ctx.meta.irArea.areaName;
        const calleeOwners = buildProgramExternDepPlan(ctx.program).get(calleeArea)?.ownerAreasForDecl(expr.target.name) ?? [];
        const extKw =
          calleeOwners.length > 0 && ctx.externVar !== undefined
            ? `, _externs=${externPassArgExpr(ctx.externVar, ctx.externOwners ?? [], calleeOwners, 'python')}`
            : '';
        const helperStem =
          expr.target.kind === 'query'
            ? `_query_${toSnake(expr.target.name)}`
            : `_rule_${toSnake(storeRuleHelperStem(ctx.meta.irArea.areaName, { area: calleeArea, name: expr.target.name }))}`;
        lines.push(`${pad}${resVar} = await ${helperStem}(_batch${av.length > 0 ? ', ' + av.join(', ') : ''}${nextKw}${extKw})`);
        return resVar;
      }
      return 'None';
    case 'ctor_ref':
      return expr.ctorKind === 'enum' || expr.ctorKind === 'lattice'
        ? JSON.stringify(expr.memberOrVariant)
        : `CanonVariant(kind=${JSON.stringify(expr.memberOrVariant)})`;
    default:
      return 'None';
  }
}
