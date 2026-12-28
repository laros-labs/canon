/**
 * `<area>.commands.canon.ts` emitter for Canon's TypeScript StorePort codegen (`ts-store`).
 *
 * Generated strictly from ghost-stripped IR (`stripGhostIr(lowerProgram(program))`).
 * Emits `SimultaneousBatchBuilder`, `pub query` (accepting `port | tx`), and
 * `pub action` (running inside `port.transact(...)`), honoring `resolvedAccessPath`,
 * `next_seq`, `terminal`, `for each in`, `refuse when`, `requires`, and `next(...)`.
 */

import type { ProgramEnv } from '../../../core/env.ts';
import { buildProgramExternDepPlan, externsParamTypeTs, getAreaExternDepPlan } from '../../../core/glue/extern-deps.ts';
import { getOrLowerArea } from '../../../core/ir/lower.ts';
import { planTransaction } from '../../../core/ir/plan-transaction.ts';
import type { TransactionPlan } from '../../../core/ir/plan-types.ts';
import type { IrAction, IrExpr, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { enumOrderCmpFnExpr, lookupEnumOrder } from '../shared/emit-value.ts';
import { typeKey } from './names.ts';
import { collectStoreExternImportLines, emitStoreExternPrelude, makeStoreCmdCtx } from './store-pat-emit.ts';
import { cloneCmdCtx, collectStoreReachable, compilePatCondition, emitBatchBuilder, emitStoreEffects, vIdent } from './store-batch-emit.ts';
import { findStoreEntityPlan, txCmpCallExpr, txCmpFnExpr } from './store-combinators-emit.ts';
import { compileAccessPathRowsExpr, compileStoreExpr as compileExpr } from './store-expr-emit.ts';
import {
  camelIdent,
  pascalIdent,
  storeEntityKeyType,
  storeEntityRowType,
  storeIntUsesBigInt,
  storeTypeToTS,
  type StoreAreaPlan,
} from './store-types.ts';

function emitQueryFn(
  lines: string[],
  q: IrQuery,
  plan: StoreAreaPlan,
  txPlan: TransactionPlan,
  isExported: boolean,
  program: ProgramEnv,
): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = q.params.map(p => {
    const vn = vIdent(p.name);
    vars.set(p.name, vn);
    varTypes.set(p.name, p.type);
    return `${vn}: ${storeTypeToTS(p.type, plan)}`;
  });
  const paramNames = q.params.map(p => vIdent(p.name));
  const extPlan = getAreaExternDepPlan(plan.area, program);
  const ownerAreas = extPlan.ownerAreasForDecl(q.name);
  const hasExt = ownerAreas.length > 0;
  const retTs = storeTypeToTS(q.returnType, plan);
  const outTs = q.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${storeTypeToTS(q.errorType, plan)}>` : retTs;
  const ctx = makeStoreCmdCtx(plan, txPlan, vars, varTypes, usesBigInt, program, extPlan, ownerAreas);
  const body: string[] = [];
  for (const req of q.requires)
    body.push(
      `  if (!(${compileExpr(req, ctx)})) throw new SpecPreconditionError(${JSON.stringify(`Precondition failed in query ${q.name}`)});`,
    );
  for (const pe of q.preEffects) {
    if (pe.kind === 'let_expr') {
      const vn = vIdent(pe.name);
      body.push(`  const ${vn} = ${compileExpr(pe.value, ctx)};`);
      vars.set(pe.name, vn);
      varTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'refuse') body.push(`  if (${compileExpr(pe.condition, ctx)}) return err(${compileExpr(pe.errorExpr, ctx)});`);
  }
  const retVal = q.returnExpr !== undefined ? compileExpr(q.returnExpr, ctx) : 'undefined';
  body.push(`  return ${q.errorType.kind !== 'never' ? `ok(${retVal})` : retVal};`);
  const qBodyText = body.join('\n');
  const qHelperParams = q.params.map((p, i) => {
    const vn = vIdent(p.name);
    const used = new RegExp(`\\b${vn}\\b`).test(qBodyText);
    return used ? paramDecls[i]! : `_${paramDecls[i]!}`;
  });
  const extParamDecl = hasExt ? `, _externs: ${externsParamTypeTs(ownerAreas)}` : '';
  lines.push(
    `async function _query_${camelIdent(q.name)}(_batch: SimultaneousBatchBuilder${qHelperParams.length > 0 ? ', ' + qHelperParams.join(', ') : ''}${extParamDecl}): Promise<${outTs}> {`,
  );
  lines.push(...body);
  lines.push('}', '');
  if (!isExported) return;
  const pubExtDecl = hasExt ? `, externs?: ${externsParamTypeTs(ownerAreas)}` : '';
  lines.push(
    `export async function ${camelIdent(q.name)}(portOrTx: ${plan.pascal}StorePort | ${plan.pascal}StoreTx${paramDecls.length > 0 ? ', ' + paramDecls.join(', ') : ''}${pubExtDecl}): Promise<${outTs}> {`,
  );
  if (hasExt) emitStoreExternPrelude(lines, 'query', plan.area.areaName, q.name, 'portOrTx', ownerAreas);
  const fwdExt = hasExt ? ', _externs' : '';
  lines.push(
    `  const _exec = (tx: ${plan.pascal}StoreTx): Promise<${outTs}> => _query_${camelIdent(q.name)}(new SimultaneousBatchBuilder(tx)${paramNames.length > 0 ? ', ' + paramNames.join(', ') : ''}${fwdExt});`,
  );
  lines.push(`  return "transact" in portOrTx ? portOrTx.transact(_exec) : _exec(portOrTx);`);
  lines.push('}', '');
}

function emitActionFn(lines: string[], act: IrAction, plan: StoreAreaPlan, txPlan: TransactionPlan, program: ProgramEnv): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = act.params.map(p => {
    const vn = vIdent(p.name);
    vars.set(p.name, vn);
    varTypes.set(p.name, p.type);
    return `${vn}: ${storeTypeToTS(p.type, plan)}`;
  });
  const extPlan = getAreaExternDepPlan(plan.area, program);
  const ownerAreas = extPlan.ownerAreasForDecl(act.name);
  const hasExt = ownerAreas.length > 0;
  const hasChoose = act.preEffects.some(pe => pe.kind === 'choose');
  const sigParams = hasChoose ? [...paramDecls, '_witnesses?: Readonly<Record<string, unknown>>'] : [...paramDecls];
  if (hasExt) sigParams.push(`externs?: ${externsParamTypeTs(ownerAreas)}`);
  const retTs = storeTypeToTS(act.returnType, plan);
  const outTs = act.errorType.kind !== 'never' ? `CanonResult<${retTs}, ${storeTypeToTS(act.errorType, plan)}>` : retTs;
  const ctx = makeStoreCmdCtx(plan, txPlan, vars, varTypes, usesBigInt, program, extPlan, ownerAreas);
  const bodyStart = lines.length;
  if (hasExt) emitStoreExternPrelude(lines, 'action', plan.area.areaName, act.name, 'port', ownerAreas);
  lines.push(`  return port.transact(async (tx: ${plan.pascal}StoreTx): Promise<${outTs}> => {`);
  lines.push('    const _batch = new SimultaneousBatchBuilder(tx);');
  for (const req of act.requires)
    lines.push(
      `    if (!(${compileExpr(req, ctx)})) throw new SpecPreconditionError(${JSON.stringify(`Precondition failed in action ${act.name}`)});`,
    );
  for (const pe of act.preEffects) {
    if (pe.kind === 'let_expr') {
      const vn = vIdent(pe.name);
      lines.push(`    const ${vn} = ${compileExpr(pe.value, ctx)};`);
      vars.set(pe.name, vn);
      varTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'create') {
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
      vars.set(pe.name, vn);
      varTypes.set(pe.name, pe.when !== undefined ? { kind: 'option', elem: pe.entityType } : pe.entityType);
    } else if (pe.kind === 'create_each') {
      const ent = plan.entitiesByName.get(pe.entityName);
      if (ent === undefined) continue;
      const vn = vIdent(pe.name);
      const iv = vIdent(pe.item);
      const rawIter = compileExpr(pe.iter, ctx);
      const iterCode = pe.collectionKind === 'set' ? `dedupSortBy(${rawIter}, _x => _x, ${txCmpFnExpr(pe.itemType, ctx)})` : rawIter;
      const sub = cloneCmdCtx(ctx, new Map([[pe.item, iv]]), new Map([[pe.item, pe.itemType]]));
      if (pe.collectionKind === 'set') {
        const keyTs = storeTypeToTS(pe.itemType, plan);
        const valTs = storeEntityKeyType(ent);
        lines.push(`    const ${vn}: (readonly [${keyTs}, ${valTs}])[] = [];`);
        lines.push(`    for (const ${iv} of ${iterCode}) {`);
        lines.push(`      const _row_${vn} = { ${pe.fields.map(f => `${f.name}: ${compileExpr(f.value, sub)}`).join(', ')} };`);
        lines.push(`      _batch.create${ent.pascal}(_row_${vn});`);
        lines.push(`      ${vn}.push([${iv}, _row_${vn}.${ent.keyField}] as const);`);
        lines.push(`    }`);
        lines.push(`    ${vn}.sort((_a, _b) => ${txCmpCallExpr(pe.itemType, '_a[0]', '_b[0]', ctx)});`);
      } else {
        lines.push(`    const ${vn}: (${storeEntityKeyType(ent)})[] = [];`);
        lines.push(`    for (const ${iv} of ${iterCode}) {`);
        lines.push(`      const _row_${vn} = { ${pe.fields.map(f => `${f.name}: ${compileExpr(f.value, sub)}`).join(', ')} };`);
        lines.push(`      _batch.create${ent.pascal}(_row_${vn});`);
        lines.push(`      ${vn}.push(_row_${vn}.${ent.keyField});`);
        lines.push(`    }`);
      }
      vars.set(pe.name, vn);
      varTypes.set(pe.name, pe.type);
    } else if (pe.kind === 'choose') {
      const choosePlan = txPlan.chooses.find(c => c.ownerKind === 'action' && c.ownerName === act.name && c.name === pe.name);
      if (choosePlan !== undefined && !choosePlan.hasDominatingBinding) {
        throw new Error(`Missing dominating binding for choose "${pe.name}" in action "${act.name}"`);
      }
      const vn = vIdent(pe.name);
      const bv = vIdent(pe.binderName);
      const cVar = `_cands_${vn}`;
      const itemTs = storeTypeToTS(pe.itemType, plan);
      const sub = cloneCmdCtx(ctx, new Map([[pe.binderName, bv]]), new Map([[pe.binderName, pe.itemType]]));
      let domainExpr = '[]';
      if (pe.domain.kind === 'in') {
        domainExpr = compileExpr(pe.domain.iter, ctx);
      } else {
        const du = unwrapType(pe.domain.domainType);
        if (du.kind === 'entity') {
          const info = findStoreEntityPlan(plan, du.area, du.name);
          if (info !== undefined)
            domainExpr = `(await _batch.listAll${info.depPrefix}${info.ent.pascal}()).map(_r => _r.${info.ent.keyField})`;
        } else if (du.kind === 'bool') {
          domainExpr = '[false, true]';
        } else {
          const ord = lookupEnumOrder(du, txPlan.enumOrders);
          if (ord !== undefined) domainExpr = JSON.stringify(ord.members);
        }
      }
      const cmpExpr =
        choosePlan?.orderBasis === 'order_canonical_entity_key'
          ? 'compareStoreValues'
          : txPlan.setOrderBasisFor(pe.itemType) === 'enum_order_declaration'
            ? enumOrderCmpFnExpr(pe.itemType, txPlan.enumOrders)
            : 'compareStoreValues';
      lines.push(`    const ${cVar}_raw: readonly (${itemTs})[] = ${domainExpr};`);
      if (pe.where !== undefined) {
        lines.push(`    const ${cVar}_filt: (${itemTs})[] = [];`);
        lines.push(`    for (const ${bv} of ${cVar}_raw) { if (${compileExpr(pe.where, sub)}) ${cVar}_filt.push(${bv}); }`);
        lines.push(`    const ${cVar} = dedupSortBy(${cVar}_filt, _x => _x, ${cmpExpr});`);
      } else {
        lines.push(`    const ${cVar} = dedupSortBy(${cVar}_raw, _x => _x, ${cmpExpr});`);
      }
      lines.push(
        `    const _hasW_${vn} = _witnesses !== undefined && Object.prototype.hasOwnProperty.call(_witnesses, ${JSON.stringify(pe.binderName)});`,
      );
      lines.push(`    let ${vn}: ${itemTs};`);
      lines.push(`    if (_hasW_${vn}) {`);
      lines.push(`      const _wVal_${vn} = _witnesses![${JSON.stringify(pe.binderName)}] as ${itemTs};`);
      lines.push(
        `      if (!${cVar}.some(_c => storeValuesEqual(_c, _wVal_${vn}))) throw new SpecPreconditionError(${JSON.stringify(`Invalid choose witness for "${pe.binderName}" in action "${act.name}"`)});`,
      );
      lines.push(`      ${vn} = _wVal_${vn};`);
      lines.push(`    } else if (${cVar}.length === 0) {`);
      lines.push(
        `      throw new SpecPreconditionError(${JSON.stringify(`Empty choose domain for "${pe.binderName}" in action "${act.name}"`)});`,
      );
      lines.push(`    } else {`);
      lines.push(`      ${vn} = ${cVar}[0]!;`);
      lines.push(`    }`);
      vars.set(pe.name, vn);
      varTypes.set(pe.name, pe.itemType);
      if (pe.binderName !== pe.name) {
        vars.set(pe.binderName, vn);
        varTypes.set(pe.binderName, pe.itemType);
      }
    } else if (pe.kind === 'refuse') {
      lines.push(`    if (${compileExpr(pe.condition, ctx)}) return err(${compileExpr(pe.errorExpr, ctx)});`);
    }
  }
  emitStoreEffects(lines, act.effects, ctx, '    ', compileExpr, compileAccessPathRowsExpr);
  lines.push('    if (_batch.hasChanges()) await tx.applyMutationBatch(await _batch.buildBatch());');
  const retVal = act.returnExpr !== undefined ? compileExpr(act.returnExpr, ctx) : 'undefined';
  lines.push(`    return ${act.errorType.kind !== 'never' ? `ok(${retVal})` : retVal};`);
  lines.push('  });');
  const actBodyText = lines.slice(bodyStart).join('\n');
  const prunedSigParams = sigParams.map((decl, i) => {
    if (i >= paramDecls.length) return decl;
    const vn = vIdent(act.params[i]!.name);
    return new RegExp(`\\b${vn}\\b`).test(actBodyText) ? decl : `_${decl}`;
  });
  lines.splice(
    bodyStart,
    0,
    `export async function ${camelIdent(act.name)}(port: ${plan.pascal}StorePort${prunedSigParams.length > 0 ? ', ' + prunedSigParams.join(', ') : ''}): Promise<${outTs}> {`,
  );
  lines.push('}', '');
}

function emitHelperRule(lines: string[], rule: IrRule, plan: StoreAreaPlan, txPlan: TransactionPlan, program: ProgramEnv): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const vars = new Map<string, string>();
  const varTypes = new Map<string, SemType>();
  const paramDecls = rule.params.map(p => {
    const vn = vIdent(p.name);
    vars.set(p.name, vn);
    varTypes.set(p.name, p.type);
    return `${vn}: ${storeTypeToTS(p.type, plan)}`;
  });
  const extPlan = buildProgramExternDepPlan(program).get(rule.area);
  const ownerAreas = extPlan?.ownerAreasForDecl(rule.name) ?? [];
  const ctx = makeStoreCmdCtx(plan, txPlan, vars, varTypes, usesBigInt, program, extPlan, ownerAreas);
  const ruleBodyStart = lines.length;
  if (rule.body.kind === 'expr') lines.push(`  return ${compileExpr(rule.body.expr, ctx)};`);
  else {
    for (const sk of rule.body.skips) {
      lines.push(`  if (${compileExpr(sk.condition, ctx)}) throw new Error(${JSON.stringify(`Skipped in ${rule.name}: ${sk.because}`)});`);
    }
    for (const br of rule.body.branches) {
      const patBindings = new Map<string, string>();
      const patBindTypes = new Map<string, SemType>();
      const condParts: string[] = [];
      if (br.patterns !== undefined) {
        for (let i = 0; i < br.patterns.length && i < rule.params.length; i++) {
          const p = rule.params[i]!;
          const vn = vars.get(p.name) ?? vIdent(p.name);
          const pc = compilePatCondition(br.patterns[i]!, vn, ctx, patBindings, patBindTypes, p.type);
          if (pc !== 'true') condParts.push(pc);
        }
      }
      const subCtx = patBindings.size > 0 ? cloneCmdCtx(ctx, patBindings, patBindTypes) : ctx;
      if (br.condition !== undefined) condParts.push(`(${compileExpr(br.condition, subCtx)})`);
      const outStmt =
        br.outcome.kind === 'expr'
          ? `return ${compileExpr(br.outcome.expr, subCtx)};`
          : `throw new Error(${JSON.stringify(br.outcome.question ?? 'Unresolved question hole')});`;
      if (condParts.length > 0) lines.push(`  if (${condParts.join(' && ')}) ${outStmt}`);
      else lines.push(`  ${outStmt}`);
    }
    if (rule.body.otherwise?.kind === 'expr') lines.push(`  return ${compileExpr(rule.body.otherwise.expr, ctx)};`);
    else if (rule.body.otherwise?.kind === 'hole')
      lines.push(`  throw new Error(${JSON.stringify(rule.body.otherwise.question ?? 'Unresolved question hole')});`);
    else lines.push('  throw new Error("Non-exhaustive rule");');
  }
  const ruleBodyText = lines.slice(ruleBodyStart).join('\n');
  const ruleParams = rule.params.map((p, i) => {
    const vn = vIdent(p.name);
    return new RegExp(`\\b${vn}\\b`).test(ruleBodyText) ? paramDecls[i]! : `_${paramDecls[i]!}`;
  });
  const extParamDecl = ownerAreas.length > 0 ? `, _externs: ${externsParamTypeTs(ownerAreas)}` : '';
  lines.splice(
    ruleBodyStart,
    0,
    `async function ${camelIdent(rule.name)}(_batch: SimultaneousBatchBuilder${ruleParams.length > 0 ? ', ' + ruleParams.join(', ') : ''}${extParamDecl}): Promise<${storeTypeToTS(rule.returnType, plan)}> {`,
  );
  lines.push('}', '');
}

function collectCrossAreaStoreRules(
  program: ProgramEnv,
  localAreaName: string,
  seedRules: readonly IrRule[],
  queries: readonly IrQuery[],
  actions: readonly IrAction[],
): readonly IrRule[] {
  const seen = new Set(seedRules.map(r => `${r.area}::${r.name}`));
  const out: IrRule[] = [];
  const queue: IrRule[] = [];
  const visitExpr = (e: IrExpr | undefined): void => {
    if (e === undefined) return;
    if (e.kind === 'call' && (e.target.kind === 'rule' || e.target.kind === 'grid')) {
      const targetArea = e.target.area ?? localAreaName;
      const key = `${targetArea}::${e.target.name}`;
      if (!seen.has(key) && targetArea !== localAreaName) {
        const depEnv = program.areas.get(targetArea);
        if (depEnv !== undefined) {
          const depIr = getOrLowerArea(depEnv, program);
          const found = depIr.rules.find(r => r.name === e.target.name && !r.isGhost);
          if (found !== undefined) {
            seen.add(key);
            out.push(found);
            queue.push(found);
          }
        }
      }
    }
    for (const v of Object.values(e)) {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== null && typeof item === 'object') {
            if ('kind' in item && typeof item.kind === 'string') visitExpr(item as IrExpr);
            else if ('value' in item && item.value !== null && typeof item.value === 'object' && 'kind' in item.value)
              visitExpr(item.value as IrExpr);
            else if ('expr' in item && item.expr !== null && typeof item.expr === 'object' && 'kind' in item.expr)
              visitExpr(item.expr as IrExpr);
          }
        }
      } else if (v !== null && typeof v === 'object' && 'kind' in v && typeof v.kind === 'string' && v !== e) {
        visitExpr(v as IrExpr);
      }
    }
  };
  const visitEffects = (effs: readonly unknown[]): void => {
    for (const eff of effs) {
      if (eff === null || typeof eff !== 'object') continue;
      for (const v of Object.values(eff)) {
        if (Array.isArray(v)) visitEffects(v);
        else if (v !== null && typeof v === 'object' && 'kind' in v && typeof v.kind === 'string') visitExpr(v as IrExpr);
      }
    }
  };
  for (const r of seedRules) queue.push(r);
  for (const q of queries) {
    for (const pe of q.preEffects) {
      if (pe.kind === 'let_expr') visitExpr(pe.value);
      else if (pe.kind === 'refuse') {
        visitExpr(pe.condition);
        visitExpr(pe.errorExpr);
      }
    }
    visitExpr(q.returnExpr);
  }
  for (const a of actions) {
    for (const pe of a.preEffects) {
      if (pe.kind === 'let_expr') visitExpr(pe.value);
      else if (pe.kind === 'refuse') {
        visitExpr(pe.condition);
        visitExpr(pe.errorExpr);
      }
    }
    visitEffects(a.effects);
    visitExpr(a.returnExpr);
  }
  while (queue.length > 0) {
    const r = queue.pop()!;
    if (r.body.kind === 'expr') visitExpr(r.body.expr);
    else {
      for (const sk of r.body.skips) visitExpr(sk.condition);
      for (const br of r.body.branches) {
        visitExpr(br.condition);
        if (br.outcome.kind === 'expr') visitExpr(br.outcome.expr);
      }
      if (r.body.otherwise?.kind === 'expr') visitExpr(r.body.otherwise.expr);
    }
  }
  return out;
}

export function emitStoreCommandsFile(
  plan: StoreAreaPlan,
  storeImportPath: string,
  runtimeImportPath: string,
  pubOnly: boolean,
  program: ProgramEnv,
): string {
  const txPlan = planTransaction(plan.area, program, plan.irArea);
  const pubActions = new Set<string>();
  const pubQueries = new Set<string>();
  for (const decl of plan.area.spec.decls) {
    if (decl.kind === 'ActionDecl' && decl.isPub) pubActions.add(decl.name.name);
    if (decl.kind === 'QueryDecl' && decl.isPub) pubQueries.add(decl.name.name);
  }
  const actions = pubOnly ? plan.irArea.actions.filter(a => pubActions.has(a.name)) : plan.irArea.actions;
  const queries = pubOnly ? plan.irArea.queries.filter(q => pubQueries.has(q.name)) : plan.irArea.queries;
  const exportedQueryNames = new Set(queries.map(q => q.name));
  const baseReachable = pubOnly
    ? collectStoreReachable(plan.irArea, actions, queries)
    : { rules: plan.irArea.rules.filter(r => !r.isGhost), queries: plan.irArea.queries };
  const crossRules = collectCrossAreaStoreRules(program, plan.area.areaName, baseReachable.rules, baseReachable.queries, actions);
  const reachable = { rules: [...baseReachable.rules, ...crossRules], queries: baseReachable.queries };

  const storeImports = new Set<string>([`${plan.pascal}MutationBatch`, `${plan.pascal}StorePort`, `${plan.pascal}StoreTx`]);
  if (plan.physicalStateFields.length > 0) storeImports.add(`${plan.pascal}StateRow`);
  for (const e of plan.entities) {
    storeImports.add(storeEntityKeyType(e));
    storeImports.add(storeEntityRowType(e));
  }
  for (const de of plan.depEntities) {
    const pfx = pascalIdent(de.area);
    storeImports.add(storeEntityKeyType(de, pfx));
    storeImports.add(storeEntityRowType(de, pfx));
  }
  const addAlias = (t: SemType): void => {
    if (t.kind === 'refined_alias') {
      const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
      if (n) storeImports.add(n);
      addAlias(t.base);
      return;
    }
    const u = unwrapType(t);
    if ((u.kind === 'record' && u.area && u.name) || u.kind === 'union') {
      const n = plan.tsNameByKey.get(typeKey(u.area!, u.name!));
      if (n) storeImports.add(n);
    }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') addAlias(u.elem);
    else if (u.kind === 'result') {
      addAlias(u.ok);
      addAlias(u.err);
    } else if (u.kind === 'map') {
      addAlias(u.key);
      addAlias(u.value);
    } else if (u.kind === 'tuple') for (const el of u.elems) addAlias(el);
  };
  for (const r of reachable.rules) {
    for (const p of r.params) addAlias(p.type);
    addAlias(r.returnType);
  }
  for (const q of reachable.queries) {
    for (const p of q.params) addAlias(p.type);
    addAlias(q.returnType);
    addAlias(q.errorType);
  }
  for (const a of actions) {
    for (const p of a.params) addAlias(p.type);
    addAlias(a.returnType);
    addAlias(a.errorType);
  }

  const bodyLines: string[] = [];
  emitBatchBuilder(bodyLines, plan, txPlan.enumOrders);
  for (const r of reachable.rules) emitHelperRule(bodyLines, r, plan, txPlan, program);
  for (const q of reachable.queries) emitQueryFn(bodyLines, q, plan, txPlan, exportedQueryNames.has(q.name), program);
  for (const a of actions) emitActionFn(bodyLines, a, plan, txPlan, program);
  const bodyText = bodyLines.join('\n').trimEnd() + '\n';

  const hasBody = (sym: string): boolean => new RegExp(`\\b${sym}\\b`).test(bodyText);
  const storeImportsUsed = [...storeImports].filter(hasBody);
  for (const extra of ['CanonOption', 'CanonResult']) {
    if (hasBody(extra)) storeImportsUsed.push(extra);
  }
  const hasLocalIndexes = plan.entities.some(e => e.indexes.length > 0);
  const rtCandidates = [
    'DuplicateEffectWriteError',
    'SpecPreconditionError',
    'SpecUniqueConstraintError',
    'compareStoreValues',
    'dedupSortBy',
    'err',
    'ok',
    'storeKeyTag',
    'storeValuesEqual',
    ...(hasLocalIndexes ? ['matchesRangeBound'] : []),
    'canonSome',
    'canonNone',
    'parseCanonDecimalLiteral',
    'addCanonDecimal',
    'subCanonDecimal',
    'mulCanonDecimal',
    'negCanonDecimal',
    'absCanonDecimal',
    'divCanonDecimal',
    'roundCanonDecimal',
    'fitCanonDecimal',
    'decimalFromInt',
    'sumCanonDecimals',
    'makeCanonDecimal',
    'bytesEmpty',
    'bytesHex',
    'bytesFromHex',
    'bytesToHex',
    'bytesConcat',
    'bytesSlice',
    'intervalOf',
    'intervalIsEmpty',
    'intervalOverlaps',
    'intervalContainsElem',
    'intervalContains',
    'intervalAdjacent',
    'intervalIntersect',
    'intervalSpanInt',
    'intervalSpanTimestamp',
    'intervalSpanDecimal',
  ];
  const CALL_ONLY_HELPERS = new Set(['ok', 'err', 'canonSome', 'canonNone']);
  const rtImports = rtCandidates.filter(sym => (CALL_ONLY_HELPERS.has(sym) ? new RegExp(`\\b${sym}\\(`).test(bodyText) : hasBody(sym)));
  const rtTypeExtras: string[] = [];
  if (hasBody('RangeBound')) rtTypeExtras.push('type RangeBound');
  const lines: string[] = [`// Generated by Canon — ${plan.area.areaName} StorePort commands (do not edit).`];
  if (storeImportsUsed.length > 0) {
    lines.push(`import type { ${storeImportsUsed.join(', ')} } from ${JSON.stringify(storeImportPath)};`);
  }
  if (rtImports.length > 0 || rtTypeExtras.length > 0) {
    lines.push(`import { ${[...rtImports, ...rtTypeExtras].join(', ')} } from ${JSON.stringify(runtimeImportPath)};`);
  }
  if (hasBody('CanonRoundingMode')) lines.push(`import type { CanonRoundingMode } from ${JSON.stringify(runtimeImportPath)};`);
  if (hasBody('CanonInterval')) lines.push(`import type { CanonInterval } from ${JSON.stringify(runtimeImportPath)};`);
  if (plan.usesDecimal && plan.decimalRuntime === 'metior' && hasBody('Dec')) {
    lines.push("import type { Dec } from '@laros/metior/decimal';");
  } else if (plan.usesDecimal && hasBody('CanonDecimal')) {
    lines.push(`import type { CanonDecimal } from ${JSON.stringify(runtimeImportPath)};`);
  }
  lines.push(...collectStoreExternImportLines(plan, program, bodyText));
  lines.push('');
  return lines.join('\n') + bodyText;
}
