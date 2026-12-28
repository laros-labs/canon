import type { ProgramEnv } from '../../../core/env.ts';
import {
  buildProgramExternDepPlan,
  buildPyExternImportLines,
  externGuardWrapExpr,
  externsParamTypePy,
  getAreaExternDepPlan,
} from '../../../core/glue/extern-deps.ts';
import { lowerProgram } from '../../../core/ir/lower.ts';
import { getEnumOrder } from '../../../core/ir/plan-execution.ts';
import { planTransaction } from '../../../core/ir/plan-transaction.ts';
import { collectStoreReachableCallables, storeRuleHelperStem } from '../../../core/ir/store-reach.ts';
import { stripGhostIr } from '../../../core/ir/strip-ghost.ts';
import type { IrAction, IrEffect, IrPreEffect, IrProgram, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { unwrapType } from '../../../core/types.ts';
import { emitBatchBuilderClass } from './store-batch-builder.ts';
import { compileExprAsync } from './store-commands-expr-ast.ts';
import { emitAccessPathFetch, lookupEnt, nextTmp, ordMapForType, tupleLit, withRow, withVar, type CmdCtx } from './store-commands-expr.ts';
import { compilePatternCondPy, PY_STORE_COMMANDS_RUNTIME } from './store-commands-runtime.ts';
import { entityKeyStr, pySafeIdent, pyStoreType, toPascal, toSnake, type StoreAreaMeta } from './store-types.ts';

const isPubDecl = (meta: StoreAreaMeta, kind: 'ActionDecl' | 'QueryDecl', name: string) =>
  meta.area.spec.decls.some(d => d.kind === kind && d.name.name === name && d.isPub === true);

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
    if (pe.where !== undefined)
      lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
    lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
  } else {
    const du = unwrapType(pe.domain.domainType);
    if (du.kind === 'entity') {
      const ent = lookupEnt(c.meta, du.area, du.name);
      if (ent !== undefined) {
        const rawVar = nextTmp(c, '_raw'),
          rowVar = nextTmp(c, '_row'),
          keyAttr = pySafeIdent(ent.keyField);
        lines.push(
          `${pad}${rawVar} = await _tx.list_all_${ent.methodPrefix}()`,
          `${pad}for _cr in ${rawVar}: _batch.cache_row(${JSON.stringify(entityKeyStr(ent.area, ent.name))}, _cr.${keyAttr}, _cr)`,
          `${pad}for ${rowVar} in ${rawVar}:`,
          `${pad}    ${itemVar} = ${rowVar}.${keyAttr}`,
        );
        if (pe.where !== undefined)
          lines.push(
            `${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withRow(c, pe.binderName, itemVar, ent, rowVar))}): continue`,
          );
        lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
      }
    } else if (du.kind === 'enum' || du.kind === 'lattice' || du.kind === 'subset') {
      const desc = getEnumOrder(c.txPlan.enumOrders, du.area, du.name);
      const mems = desc !== undefined ? desc.members : du.members;
      lines.push(`${pad}for ${itemVar} in ${tupleLit(mems.map(m => JSON.stringify(m)))}:`);
      if (pe.where !== undefined)
        lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
      lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
    } else if (du.kind === 'bool') {
      lines.push(`${pad}for ${itemVar} in (False, True):`);
      if (pe.where !== undefined)
        lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, pe.where, withVar(c, pe.binderName, itemVar))}): continue`);
      lines.push(`${pad}    ${candsVar}.append(${itemVar})`);
    }
  }
  const om = cPlan?.orderBasis === 'order_canonical_entity_key' ? null : ordMapForType(pe.itemType, c);
  const okVar = nextTmp(c, '_cok'),
    chosenVar = nextTmp(c, `_${pySafeIdent(pe.binderName)}_chosen`);
  const bk = JSON.stringify(pe.binderName);
  const hw = c.hasWitnessesVar ? `(witnesses is not None and ${bk} in witnesses)` : 'False';
  const wv = c.hasWitnessesVar ? `(witnesses[${bk}] if witnesses is not None and ${bk} in witnesses else None)` : 'None';
  lines.push(
    `${pad}${okVar}, ${chosenVar} = _canon_choose_select(${candsVar}, ${om ?? 'None'}, ${hw}, ${wv})`,
    `${pad}if not ${okVar}: raise SpecPreconditionError(${JSON.stringify(`Action ${c.ownerName} disabled: empty choose domain for '${pe.binderName}'`)})`,
  );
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
      const vn = nextTmp(c, `_${pySafeIdent(pe.name)}`),
        rowVar = nextTmp(c, '_crow'),
        keyAttr = pySafeIdent(ent.keyField),
        emitC = (p: string): void => {
          lines.push(
            `${p}${rowVar} = ${ent.rowClass}(${pe.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, p, f.value, c)}`).join(', ')})`,
            `${p}_batch.stage_create(${JSON.stringify(ent.name)}, ${rowVar}.${keyAttr}, ${rowVar})`,
            `${p}${vn} = ${rowVar}.${keyAttr}`,
          );
        };
      if (pe.when !== undefined) {
        lines.push(`${pad}${vn}: Any = None`, `${pad}if (${compileExprAsync(lines, pad, pe.when, c)}):`);
        emitC(`${pad}    `);
        c = withVar(c, pe.name, vn);
      } else {
        emitC(pad);
        c = withRow(c, pe.name, vn, ent, rowVar);
      }
    } else if (pe.kind === 'create_each') {
      const ent = lookupEnt(c.meta, c.meta.area.areaName, pe.entityName);
      if (ent === undefined) continue;
      const vn = nextTmp(c, `_${pySafeIdent(pe.name)}`),
        itemVar = nextTmp(c, `_${pySafeIdent(pe.item)}`),
        bufVar = nextTmp(c, '_ce');
      const loopCtx = withVar(c, pe.item, itemVar),
        keyAttr = pySafeIdent(ent.keyField),
        rowVar = nextTmp(c, '_crow');
      lines.push(`${pad}${bufVar}: list[Any] = []`, `${pad}for ${itemVar} in _canon_to_list(${compileExprAsync(lines, pad, pe.iter, c)}):`);
      lines.push(
        `${pad}    ${rowVar} = ${ent.rowClass}(${pe.fields.map(f => `${pySafeIdent(f.name)}=${compileExprAsync(lines, `${pad}    `, f.value, loopCtx)}`).join(', ')})`,
        `${pad}    _batch.stage_create(${JSON.stringify(ent.name)}, ${rowVar}.${keyAttr}, ${rowVar})`,
        pe.collectionKind === 'set'
          ? `${pad}    ${bufVar}.append((${itemVar}, ${rowVar}.${keyAttr}))`
          : `${pad}    ${bufVar}.append(${rowVar}.${keyAttr})`,
      );
      const ceOm = ordMapForType(pe.itemType, c);
      lines.push(
        pe.collectionKind === 'set'
          ? `${pad}${vn} = tuple(sorted(${bufVar}, key=lambda _p: _canon_sem_key(_p[0]${ceOm !== null ? `, ${ceOm}` : ''})))`
          : `${pad}${vn} = tuple(${bufVar})`,
      );
      c = withVar(c, pe.name, vn);
    }
  }
  return c;
}

function emitEffects(lines: string[], pad: string, effects: readonly IrEffect[], ctx: CmdCtx): void {
  for (const eff of effects) {
    if (eff.kind === 'ghost_block') continue;
    if (eff.kind === 'assign_state')
      lines.push(`${pad}_batch.stage_state(${JSON.stringify(pySafeIdent(eff.field))}, ${compileExprAsync(lines, pad, eff.value, ctx)})`);
    else if (eff.kind === 'assign_entity') {
      const ent = lookupEnt(ctx.meta, ctx.meta.area.areaName, eff.entityName),
        keyVar = ctx.vars.get(eff.targetVar) ?? pySafeIdent(`v_${eff.targetVar}`),
        val = compileExprAsync(lines, pad, eff.value, ctx);
      if (ent === undefined) continue;
      const known = ctx.knownRows.get(eff.targetVar);
      if (known !== undefined && known.ent.name === ent.name)
        lines.push(
          `${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${known.rowVar})`,
        );
      else {
        const bVar = nextTmp(ctx, '_before');
        lines.push(
          `${pad}${bVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyVar}, lambda _kv=${keyVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`,
          `${pad}_batch.stage_update(${JSON.stringify(ent.name)}, ${keyVar}, ${JSON.stringify(pySafeIdent(eff.field))}, ${val}, ${bVar})`,
        );
      }
    } else if (eff.kind === 'destroy') {
      const ent = lookupEnt(ctx.meta, ctx.meta.area.areaName, eff.entityName),
        keyVar = ctx.vars.get(eff.targetVar) ?? pySafeIdent(`v_${eff.targetVar}`);
      if (ent !== undefined) {
        const bVar = nextTmp(ctx, '_before');
        lines.push(
          `${pad}${bVar} = await _batch.read_entity(${JSON.stringify(ent.name)}, ${keyVar}, lambda _kv=${keyVar}: _tx.get_${ent.methodPrefix}_by_key(_kv), cache_key=${JSON.stringify(entityKeyStr(ent.area, ent.name))})`,
          `${pad}_batch.stage_delete(${JSON.stringify(ent.name)}, ${keyVar}, ${bVar})`,
        );
      }
    } else if (eff.kind === 'block') {
      let bc = ctx;
      for (const b of eff.bindings) {
        const bn = nextTmp(bc, `_${pySafeIdent(b.name)}`);
        lines.push(`${pad}${bn} = ${compileExprAsync(lines, pad, b.value, bc)}`);
        bc = withVar(bc, b.name, bn);
      }
      emitEffects(lines, pad, eff.effects, bc);
    } else if (eff.kind === 'if') {
      lines.push(`${pad}if (${compileExprAsync(lines, pad, eff.condition, ctx)}):`);
      emitEffects(lines, `${pad}    `, eff.thenEffects, ctx);
      if (eff.elseEffects !== undefined && eff.elseEffects.length > 0) {
        lines.push(`${pad}else:`);
        emitEffects(lines, `${pad}    `, eff.elseEffects, ctx);
      }
    } else if (eff.kind === 'for_each' && eff.resolvedAccessPath !== undefined) {
      const { rowsVar, ent } = emitAccessPathFetch(lines, pad, eff.resolvedAccessPath, ctx, compileExprAsync),
        rowVar = nextTmp(ctx, '_row'),
        keyVar = nextTmp(ctx, `_${pySafeIdent(eff.item)}`);
      const subCtx = ent !== undefined ? withRow(ctx, eff.item, keyVar, ent, rowVar) : withVar(ctx, eff.item, keyVar);
      lines.push(
        `${pad}for ${rowVar} in ${rowsVar}:`,
        `${pad}    ${keyVar} = ${rowVar}.${ent !== undefined ? pySafeIdent(ent.keyField) : 'id'}`,
      );
      if (eff.resolvedAccessPath.residualFilter !== undefined)
        lines.push(`${pad}    if not (${compileExprAsync(lines, `${pad}    `, eff.resolvedAccessPath.residualFilter, subCtx)}): continue`);
      emitEffects(lines, `${pad}    `, eff.effects, subCtx);
    } else if (eff.kind === 'for_each_in') {
      const iterCode = compileExprAsync(lines, pad, eff.iter, ctx),
        itVar = nextTmp(ctx, `_${pySafeIdent(eff.item)}`),
        rawIter = nextTmp(ctx, '_iter'),
        om = ordMapForType(eff.itemType, ctx);
      lines.push(
        `${pad}${rawIter} = ${iterCode}`,
        `${pad}if isinstance(${rawIter}, (set, frozenset)): ${rawIter} = sorted(${rawIter}, key=lambda _x: _canon_sem_key(_x${om !== null ? `, ${om}` : ''}))`,
        `${pad}for ${itVar} in ${rawIter}:`,
      );
      emitEffects(lines, `${pad}    `, eff.effects, withVar(ctx, eff.item, itVar));
    }
  }
}

function emitRuleHelper(lines: string[], r: IrRule, ctx0: CmdCtx): void {
  const ownerAreas = buildProgramExternDepPlan(ctx0.program).get(r.area)?.ownerAreasForDecl(r.name) ?? [];
  const hasExt = ownerAreas.length > 0;
  const paramStr = [
    '_batch: SimultaneousBatchBuilder',
    ...r.params.map(p => `${pySafeIdent(`v_${p.name}`)}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`),
  ].join(', ');
  const extKwParam = hasExt ? `, _externs: ${externsParamTypePy(ownerAreas)} | None = None` : '';
  const ruleStem = storeRuleHelperStem(ctx0.meta.irArea.areaName, r);
  lines.push(
    `async def _rule_${toSnake(ruleStem)}(${paramStr}, *, _in_next: bool = False${extKwParam}) -> Any:`,
    '    _tx = _batch.tx',
    '    _pre_state = await _batch.read_state()',
  );
  let ctx: CmdCtx = {
    ...ctx0,
    ownerName: r.name,
    dynamicInNext: true,
    ...(hasExt ? { externVar: '_externs', externOwners: ownerAreas } : {}),
  };
  for (const p of r.params) ctx = withVar(ctx, p.name, pySafeIdent(`v_${p.name}`));
  if (r.body.kind === 'expr') {
    lines.push(`    return ${compileExprAsync(lines, '    ', r.body.expr, ctx)}`, '');
    return;
  }
  for (const sk of r.body.skips) {
    lines.push(
      `    if (${compileExprAsync(lines, '    ', sk.condition, ctx)}):`,
      `        raise SpecPreconditionError(${JSON.stringify(`${r.sourceKind} "${r.name}" hit a skipped input.`)})`,
    );
  }
  for (const br of r.body.branches) {
    const bindings = new Map<string, string>();
    const patConds: string[] = [];
    if (br.patterns !== undefined) {
      for (let i = 0; i < br.patterns.length; i++) {
        const pVar = pySafeIdent(`v_${r.params[i]!.name}`);
        const cond = compilePatternCondPy(br.patterns[i]!, pVar, bindings, ctx.txPlan);
        if (cond !== 'True') patConds.push(cond);
      }
    }
    const emitOutcome = (p: string, brCtx: CmdCtx): void => {
      lines.push(
        br.outcome.kind === 'expr'
          ? `${p}return ${compileExprAsync(lines, p, br.outcome.expr, brCtx)}`
          : `${p}raise SpecPreconditionError("Unresolved hole")`,
      );
    };
    const emitBodyWithBindings = (p: string): void => {
      let brCtx = ctx;
      for (const [bn, be] of bindings) {
        const bv = nextTmp(brCtx, `_${pySafeIdent(bn)}`);
        lines.push(`${p}${bv} = ${be}`);
        brCtx = withVar(brCtx, bn, bv);
      }
      if (br.condition !== undefined) {
        lines.push(`${p}if (${compileExprAsync(lines, p, br.condition, brCtx)}):`);
        emitOutcome(`${p}    `, brCtx);
      } else {
        emitOutcome(p, brCtx);
      }
    };
    if (patConds.length > 0) {
      lines.push(`    if (${patConds.join(' and ')}):`);
      emitBodyWithBindings('        ');
    } else {
      emitBodyWithBindings('    ');
    }
  }
  lines.push(
    r.body.otherwise?.kind === 'expr' ? `    return ${compileExprAsync(lines, '    ', r.body.otherwise.expr, ctx)}` : '    return None',
    '',
  );
}

function emitQuery(lines: string[], q: IrQuery, fnName: string, ctx0: CmdCtx, isExported: boolean): void {
  const ownerAreas = buildProgramExternDepPlan(ctx0.program).get(q.area)?.ownerAreasForDecl(q.name) ?? [];
  const hasExt = ownerAreas.length > 0;
  const pNames = q.params.map(p => pySafeIdent(`v_${p.name}`)),
    pDecls = q.params.map((p, i) => `${pNames[i]!}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`);
  const impl = `_query_${fnName}`;
  const extKwParam = hasExt ? `, _externs: ${externsParamTypePy(ownerAreas)} | None = None` : '';
  lines.push(
    `async def ${impl}(_batch: SimultaneousBatchBuilder${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}, *, _in_next: bool = False${extKwParam}) -> Any:`,
    '    _tx = _batch.tx',
    '    _pre_state = await _batch.read_state()',
  );
  let ctx: CmdCtx = {
    ...ctx0,
    ownerName: q.name,
    dynamicInNext: true,
    ...(hasExt ? { externVar: '_externs', externOwners: ownerAreas } : {}),
  };
  for (let i = 0; i < q.params.length; i++) ctx = withVar(ctx, q.params[i]!.name, pNames[i]!);
  for (const req of q.requires)
    lines.push(
      `    if not (${compileExprAsync(lines, '    ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in query ${q.name}`)})`,
    );
  ctx = emitPreEffects(lines, '    ', q.preEffects, ctx);
  const ret = q.returnExpr !== undefined ? compileExprAsync(lines, '    ', q.returnExpr, ctx) : 'None';
  lines.push(q.errorType.kind !== 'never' ? `    return {"ok": True, "value": ${ret}}` : `    return ${ret}`, '');
  if (!isExported) return;
  const pubExtKw = hasExt ? `, *, externs: ${externsParamTypePy(ownerAreas)} | None = None` : '';
  const extPass = hasExt ? ', _externs=_externs' : '';
  lines.push(
    `async def ${fnName}(port_or_tx: ${ctx0.meta.pascalArea}StorePort | ${ctx0.meta.pascalArea}StoreTx${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}${pubExtKw}) -> Any:`,
    ...(hasExt
      ? [
          '    _raw_ext = externs if externs is not None else getattr(port_or_tx, "externs", None)',
          `    if _raw_ext is None: raise SpecPreconditionError(${JSON.stringify(`E821: Missing required externs for query ${ctx0.meta.area.areaName}.${q.name}.`)})`,
          `    _externs = ${externGuardWrapExpr('_raw_ext', ownerAreas, 'python')}`,
        ]
      : []),
    '    if hasattr(port_or_tx, "transact"):',
    `        return await port_or_tx.transact(lambda _t: ${impl}(SimultaneousBatchBuilder(_t)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''}${extPass}))`,
    `    return await ${impl}(SimultaneousBatchBuilder(port_or_tx)${pNames.length > 0 ? ', ' + pNames.join(', ') : ''}${extPass})`,
    '',
  );
}

function emitAction(lines: string[], a: IrAction, fnName: string, ctx0: CmdCtx): void {
  const ownerAreas = buildProgramExternDepPlan(ctx0.program).get(a.area)?.ownerAreasForDecl(a.name) ?? [];
  const hasExt = ownerAreas.length > 0;
  const pNames = a.params.map(p => pySafeIdent(`v_${p.name}`)),
    pDecls = a.params.map((p, i) => `${pNames[i]!}: ${pyStoreType(p.type, ctx0.program, ctx0.helperNameByKey, 'physical')}`);
  const hasChoose = a.hasChoose || a.preEffects.some(pe => pe.kind === 'choose');
  const kwParts: string[] = [];
  if (hasChoose) kwParts.push('witnesses: dict[str, Any] | None = None');
  if (hasExt) kwParts.push(`externs: ${externsParamTypePy(ownerAreas)} | None = None`);
  const sigTail = `${pDecls.length > 0 ? ', ' + pDecls.join(', ') : ''}${kwParts.length > 0 ? ', *, ' + kwParts.join(', ') : ''}`;
  lines.push(
    `async def ${fnName}(port: ${ctx0.meta.pascalArea}StorePort${sigTail}) -> Any:`,
    ...(hasExt
      ? [
          '    _raw_ext = externs if externs is not None else getattr(port, "externs", None)',
          `    if _raw_ext is None: raise SpecPreconditionError(${JSON.stringify(`E821: Missing required externs for action ${ctx0.meta.area.areaName}.${a.name}.`)})`,
          `    _externs = ${externGuardWrapExpr('_raw_ext', ownerAreas, 'python')}`,
        ]
      : []),
    `    async def _run(_tx: ${ctx0.meta.pascalArea}StoreTx) -> Any:`,
    '        _batch = SimultaneousBatchBuilder(_tx)',
    '        _pre_state = await _batch.read_state()',
  );
  let ctx: CmdCtx = {
    ...ctx0,
    ownerName: a.name,
    hasWitnessesVar: hasChoose,
    ...(hasExt ? { externVar: '_externs', externOwners: ownerAreas } : {}),
  };
  for (let i = 0; i < a.params.length; i++) ctx = withVar(ctx, a.params[i]!.name, pNames[i]!);
  for (const req of a.requires)
    lines.push(
      `        if not (${compileExprAsync(lines, '        ', req, ctx)}): raise SpecPreconditionError(${JSON.stringify(`Precondition failed in action ${a.name}`)})`,
    );
  ctx = emitPreEffects(lines, '        ', a.preEffects, ctx);
  emitEffects(lines, '        ', a.effects, ctx);
  const ret = a.returnExpr !== undefined ? compileExprAsync(lines, '        ', a.returnExpr, ctx) : 'None';
  lines.push(
    '        if _batch.has_mutations():',
    '            await _tx.apply_mutation_batch(_batch.build_batch())',
    a.errorType.kind !== 'never' ? `        return {"ok": True, "value": ${ret}}` : `        return ${ret}`,
    '    return await port.transact(_run)',
    '',
  );
}

/** Emits `<area>_commands_canon.py` (StorePort async commands & queries driven by Core `TransactionPlan`). */
export function emitStoreCommandsPy(meta: StoreAreaMeta, program: ProgramEnv, pubOnly = true, strippedProgram?: IrProgram): string {
  const txPlan = planTransaction(meta.area, program, meta.irArea);
  const helperNameByKey = new Map(meta.helperTypes.map(h => [h.key, h.pyName] as const));
  const imports = [
    ...new Set([
      'CanonInterval',
      'CanonVariant',
      'DuplicateEffectWriteError',
      'RangeBound',
      'SpecPreconditionError',
      'SpecUniqueConstraintError',
      meta.stateRowClass,
      `${meta.pascalArea}MutationBatch`,
      `${meta.pascalArea}StorePort`,
      `${meta.pascalArea}StoreTx`,
      ...meta.depEntities.flatMap(e => [e.rowClass, ...e.indexes.map(i => i.queryClass)]),
      ...meta.localEntities.flatMap(e => [
        e.rowClass,
        `${toPascal(e.name)}Create`,
        `${toPascal(e.name)}Update`,
        `${toPascal(e.name)}Delete`,
        ...e.indexes.map(i => i.queryClass),
      ]),
      ...meta.helperTypes.filter(h => h.sem.kind === 'record').map(h => h.pyName),
      ...meta.helperTypes
        .filter(h => h.sem.kind === 'enum' || h.sem.kind === 'lattice' || h.sem.kind === 'subset')
        .flatMap(h => {
          const syms = [`${h.pyName}_ORDINAL`];
          if (h.sem.kind === 'lattice') {
            syms.push(`${h.pyName}_MEMBERS`);
            if (h.sem.members.length > 0) syms.push(`${h.pyName}_BOTTOM`);
            if (h.sem.joinMatrix !== undefined) syms.push(`${h.pyName}_JOIN`);
            if (h.sem.meetMatrix !== undefined) syms.push(`${h.pyName}_MEET`);
          }
          return syms;
        }),
    ]),
  ];
  const lines: string[] = [
    `# Generated by Canon py-store emitter — do not edit.`,
    `# Area: ${meta.area.areaName} (StorePort async commands & queries)`,
    'from __future__ import annotations',
    '',
    'from dataclasses import replace as _dc_replace',
    'from decimal import Context as _DecContext, Decimal, InvalidOperation as _DecInvalidOp, ROUND_CEILING, ROUND_DOWN, ROUND_FLOOR, ROUND_HALF_DOWN, ROUND_HALF_EVEN, ROUND_HALF_UP, localcontext as _localcontext',
    'from typing import Any, Awaitable, Callable',
    '',
    'try:',
    `    from .${meta.storeModuleName} import (`,
    ...imports.map(n => `        ${n},`),
    '    )',
    'except ImportError:',
    `    from ${meta.storeModuleName} import (`,
    ...imports.map(n => `        ${n},`),
    '    )',
    PY_STORE_COMMANDS_RUNTIME,
  ];
  emitBatchBuilderClass(lines, meta);
  const mkCtx = (): CmdCtx => ({
    meta,
    program,
    txPlan,
    ownerName: meta.area.areaName,
    helperNameByKey,
    vars: new Map(),
    knownRows: new Map(),
    tmp: { n: 0 },
    inNext: false,
    stateVar: '_pre_state',
    hasWitnessesVar: false,
  });
  const exported: string[] = [];
  const expQueries = meta.irArea.queries.filter(q => !pubOnly || isPubDecl(meta, 'QueryDecl', q.name));
  const expActions = meta.irArea.actions.filter(a => !pubOnly || isPubDecl(meta, 'ActionDecl', a.name));
  const expQNames = new Set(expQueries.map(q => q.name));
  const irProgram = strippedProgram ?? stripGhostIr(lowerProgram(program));
  const reachable = collectStoreReachableCallables(meta.irArea, irProgram, { rootActions: expActions, rootQueries: expQueries });
  const emitRules = pubOnly
    ? reachable.rules.map(rr => rr.rule)
    : [
        ...meta.irArea.rules.filter(r => !r.isGhost),
        ...reachable.rules.filter(rr => rr.rule.area !== meta.irArea.areaName).map(rr => rr.rule),
      ];
  const emitQueries = pubOnly ? reachable.queries : meta.irArea.queries;
  const bodyLines: string[] = [];
  for (const r of emitRules) emitRuleHelper(bodyLines, r, mkCtx());
  for (const q of emitQueries) {
    const fn = toSnake(q.name),
      isExp = expQNames.has(q.name);
    if (isExp) exported.push(fn);
    emitQuery(bodyLines, q, fn, mkCtx(), isExp);
  }
  for (const a of expActions) {
    const fn = toSnake(a.name);
    exported.push(fn);
    emitAction(bodyLines, a, fn, mkCtx());
  }
  const extPlan = getAreaExternDepPlan(meta.area, program);
  if (extPlan.hasAnyExtern) {
    lines.push(...buildPyExternImportLines(extPlan.allOwnerAreas, bodyLines.join('\n')));
  }
  lines.push(...bodyLines);
  lines.push(`__all__ = [${exported.map(s => JSON.stringify(s)).join(', ')}]`, '');
  return lines.join('\n');
}
