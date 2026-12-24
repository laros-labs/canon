/**
 * Helper emitters split out of `store-commands.ts` (`SimultaneousBatchBuilder`,
 * effect lowering, and pattern condition compilation).
 */

import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrArea, IrEffect, IrExpr, IrPat, IrPreEffect, IrQuery, IrRule, ResolvedAccessPath } from '../../../core/ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../../../core/ir/visit.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent } from './names.ts';
import {
  pascalIdent,
  storeEntityKeyType,
  storeEntityRowType,
  storeFindMethod,
  storeGetByKeyMethod,
  storeIntUsesBigInt,
  storeListAllMethod,
  storeTerminalMethod,
  type StoreAreaPlan,
} from './store-types.ts';

export interface CmdCtx {
  readonly plan: StoreAreaPlan;
  readonly vars: ReadonlyMap<string, string>;
  readonly varTypes: ReadonlyMap<string, SemType>;
  readonly inNext: boolean;
  readonly usesBigInt: boolean;
  readonly tmp: { value: number };
}

export function vIdent(name: string): string {
  return `v_${sanitizeIdent(name)}`;
}

export function cloneCmdCtx(
  ctx: CmdCtx,
  extraVars?: ReadonlyMap<string, string>,
  extraTypes?: ReadonlyMap<string, SemType>,
  inNext?: boolean,
): CmdCtx {
  const vars = extraVars ? new Map([...ctx.vars, ...extraVars]) : ctx.vars;
  const varTypes = extraTypes ? new Map([...ctx.varTypes, ...extraTypes]) : ctx.varTypes;
  return { ...ctx, vars, varTypes, inNext: inNext ?? ctx.inNext };
}

export function compilePatCondition(
  pat: IrPat,
  scrutVar: string,
  ctx: CmdCtx,
  bindings: Map<string, string>,
  bindTypes: Map<string, SemType>,
  scrutType?: SemType,
): string {
  const scrutU = scrutType !== undefined ? unwrapType(scrutType) : undefined;
  const isBoxedOpt = scrutU?.kind === 'option' && needsBoxedOption(scrutU.elem);
  switch (pat.kind) {
    case 'wildcard':
      return 'true';
    case 'paren':
      return compilePatCondition(pat.inner, scrutVar, ctx, bindings, bindTypes, scrutType);
    case 'bool':
      return `(${scrutVar} === ${pat.value ? 'true' : 'false'})`;
    case 'none':
      return isBoxedOpt ? `(${scrutVar}.tag === "none")` : `(${scrutVar} === null)`;
    case 'binder':
      bindings.set(pat.name, scrutVar);
      bindTypes.set(pat.name, pat.type);
      return 'true';
    case 'some':
      return isBoxedOpt
        ? `(${scrutVar}.tag === "some" && ${compilePatCondition(pat.inner, `(${scrutVar}).value`, ctx, bindings, bindTypes, scrutU.elem)})`
        : `(${scrutVar} !== null && ${compilePatCondition(pat.inner, scrutVar, ctx, bindings, bindTypes, scrutU?.kind === 'option' ? scrutU.elem : undefined)})`;
    case 'ok':
    case 'err': {
      const want = pat.kind === 'ok' ? 'true' : 'false';
      return `((${scrutVar}).ok === ${want} && ${compilePatCondition(pat.inner, `(${scrutVar}).value`, ctx, bindings, bindTypes)})`;
    }
    case 'variant': {
      if (pat.targetKind === 'enum') return `(${scrutVar} === ${JSON.stringify(pat.variantName)})`;
      const argsCond = pat.args.map((a, i) => compilePatCondition(a, `(${scrutVar}).args[${i}]`, ctx, bindings, bindTypes));
      return [`((${scrutVar}).kind === ${JSON.stringify(pat.variantName)})`, ...argsCond].join(' && ');
    }
    case 'tuple': {
      const parts = pat.elements.map((el, i) => compilePatCondition(el, `(${scrutVar})[${i}]`, ctx, bindings, bindTypes));
      return parts.length > 0 ? `(${parts.join(' && ')})` : 'true';
    }
    case 'record': {
      const parts = pat.fieldPats.map(fp => compilePatCondition(fp.pattern, `(${scrutVar}).${fp.name}`, ctx, bindings, bindTypes));
      return parts.length > 0 ? `(${parts.join(' && ')})` : 'true';
    }
    case 'any_of': {
      const parts = pat.items.map(it => compilePatCondition(it, scrutVar, ctx, bindings, bindTypes));
      return parts.length > 0 ? `(${parts.join(' || ')})` : 'false';
    }
    case 'set': {
      const want = JSON.stringify(pat.items);
      return `((_s: readonly unknown[], _w: readonly string[]) => { const _a = dedupSortBy(Array.isArray(_s) ? _s : Array.from(_s as Iterable<unknown>), _x => _x); return _a.length === _w.length && _w.every(_x => _a.some(_y => storeValuesEqual(_y, _x))); })(${scrutVar}, ${want})`;
    }
    case 'in_subset': {
      const su = unwrapType(pat.subset);
      const mems = su.kind === 'subset' ? su.members : [];
      return `(${JSON.stringify(mems)}.includes(${scrutVar}))`;
    }
  }
}

export function emitStoreEffects(
  lines: string[],
  effects: readonly IrEffect[],
  ctx: CmdCtx,
  pad: string,
  compileExprFn: (e: IrExpr, c: CmdCtx) => string,
  compileAccessPathFn: (ap: ResolvedAccessPath, c: CmdCtx) => string,
): void {
  const isEntitySetExpr = (e: IrExpr): boolean => {
    const u = unwrapType(e.type);
    return u.kind === 'set' && unwrapType(u.elem).kind === 'entity';
  };
  for (const eff of effects) {
    switch (eff.kind) {
      case 'ghost_block':
        continue;
      case 'assign_state':
        lines.push(`${pad}await _batch.assignState(${JSON.stringify(eff.field)}, ${compileExprFn(eff.value, ctx)});`);
        break;
      case 'assign_entity': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const target = ctx.vars.get(eff.targetVar) ?? vIdent(eff.targetVar);
        lines.push(`${pad}await _batch.assign${ent.pascal}Field(${target}, ${JSON.stringify(eff.field)}, ${compileExprFn(eff.value, ctx)});`);
        break;
      }
      case 'destroy': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const target = ctx.vars.get(eff.targetVar) ?? vIdent(eff.targetVar);
        lines.push(`${pad}await _batch.delete${ent.pascal}(${target});`);
        break;
      }
      case 'block': {
        lines.push(`${pad}{`);
        const bVars = new Map(ctx.vars);
        const bTypes = new Map(ctx.varTypes);
        for (const b of eff.bindings) {
          const bn = vIdent(b.name);
          lines.push(`${pad}  const ${bn} = ${compileExprFn(b.value, cloneCmdCtx(ctx, bVars, bTypes))};`);
          bVars.set(b.name, bn);
          bTypes.set(b.name, b.type);
        }
        emitStoreEffects(lines, eff.effects, cloneCmdCtx(ctx, bVars, bTypes), pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'if':
        lines.push(`${pad}if (${compileExprFn(eff.condition, ctx)}) {`);
        emitStoreEffects(lines, eff.thenEffects, ctx, pad + '  ', compileExprFn, compileAccessPathFn);
        if (eff.elseEffects !== undefined) {
          lines.push(`${pad}} else {`);
          emitStoreEffects(lines, eff.elseEffects, ctx, pad + '  ', compileExprFn, compileAccessPathFn);
        }
        lines.push(`${pad}}`);
        break;
      case 'for_each': {
        const ent = ctx.plan.entitiesByName.get(eff.entityName);
        if (ent === undefined) break;
        const iv = vIdent(eff.item);
        const rowsExpr = eff.resolvedAccessPath !== undefined
          ? compileAccessPathFn(eff.resolvedAccessPath, ctx)
          : `(await _batch.listAll${ent.pascal}())`;
        const sub = cloneCmdCtx(ctx, new Map([[eff.item, iv]]), new Map([[eff.item, eff.entityType]]));
        const filterExpr = eff.resolvedAccessPath?.residualFilter !== undefined
          ? compileExprFn(eff.resolvedAccessPath.residualFilter, sub)
          : eff.resolvedAccessPath === undefined && eff.where !== undefined
            ? compileExprFn(eff.where, sub)
            : null;
        lines.push(`${pad}for (const _row of ${rowsExpr}) {`);
        lines.push(`${pad}  const ${iv} = _row.${ent.keyField};`);
        if (filterExpr !== null) lines.push(`${pad}  if (!(${filterExpr})) continue;`);
        emitStoreEffects(lines, eff.effects, sub, pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each_in': {
        const iv = vIdent(eff.item);
        const rawIter = compileExprFn(eff.iter, ctx);
        const iterExpr = isEntitySetExpr(eff.iter) ? `dedupSortBy(${rawIter}, _x => _x)` : rawIter;
        const sub = cloneCmdCtx(ctx, new Map([[eff.item, iv]]), new Map([[eff.item, eff.itemType]]));
        lines.push(`${pad}for (const ${iv} of ${iterExpr}) {`);
        emitStoreEffects(lines, eff.effects, sub, pad + '  ', compileExprFn, compileAccessPathFn);
        lines.push(`${pad}}`);
        break;
      }
      case 'hole':
        lines.push(`${pad}throw new Error(${JSON.stringify(eff.question ?? 'Unresolved question hole')});`);
        break;
    }
  }
}

export function collectStoreReachable(
  irArea: IrArea,
  rootActions: readonly IrAction[],
  rootQueries: readonly IrQuery[],
): { readonly rules: readonly IrRule[]; readonly queries: readonly IrQuery[] } {
  const rulesByName = new Map(irArea.rules.filter(r => !r.isGhost).map(r => [r.name, r] as const));
  const queriesByName = new Map(irArea.queries.map(q => [q.name, q] as const));
  const needRules = new Set<string>();
  const needQueries = new Set<string>();
  const queue: (
    | { readonly kind: 'rule'; readonly rule: IrRule }
    | { readonly kind: 'query'; readonly query: IrQuery }
  )[] = [];
  const onNode = (node: IrExpr): void => {
    if (node.kind !== 'call') return;
    if ((node.target.kind === 'rule' || node.target.kind === 'grid') && rulesByName.has(node.target.name) && !needRules.has(node.target.name)) {
      needRules.add(node.target.name);
      queue.push({ kind: 'rule', rule: rulesByName.get(node.target.name)! });
    } else if (node.target.kind === 'query' && queriesByName.has(node.target.name) && !needQueries.has(node.target.name)) {
      needQueries.add(node.target.name);
      queue.push({ kind: 'query', query: queriesByName.get(node.target.name)! });
    }
  };
  const walkPre = (pes: readonly IrPreEffect[]): void => {
    for (const pe of pes) {
      if (pe.kind === 'let_expr') visitIrExpr(pe.value, onNode);
      else if (pe.kind === 'refuse') { visitIrExpr(pe.condition, onNode); visitIrExpr(pe.errorExpr, onNode); }
      else if (pe.kind === 'create') {
        if (pe.when !== undefined) visitIrExpr(pe.when, onNode);
        for (const f of pe.fields) visitIrExpr(f.value, onNode);
      } else if (pe.kind === 'create_each') {
        visitIrExpr(pe.iter, onNode);
        for (const f of pe.fields) visitIrExpr(f.value, onNode);
      } else if (pe.kind === 'choose') {
        if (pe.domain.kind === 'in') visitIrExpr(pe.domain.iter, onNode);
        if (pe.where !== undefined) visitIrExpr(pe.where, onNode);
      }
    }
  };
  for (const q of rootQueries) {
    needQueries.add(q.name);
    queue.push({ kind: 'query', query: q });
  }
  for (const a of rootActions) {
    for (const req of a.requires) visitIrExpr(req, onNode);
    walkPre(a.preEffects);
    for (const eff of a.effects) visitIrEffect(eff, onNode);
    if (a.returnExpr !== undefined) visitIrExpr(a.returnExpr, onNode);
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.kind === 'query') {
      for (const req of cur.query.requires) visitIrExpr(req, onNode);
      walkPre(cur.query.preEffects);
      if (cur.query.returnExpr !== undefined) visitIrExpr(cur.query.returnExpr, onNode);
    } else if (cur.rule.body.kind === 'expr') {
      visitIrExpr(cur.rule.body.expr, onNode);
    } else {
      for (const sk of cur.rule.body.skips) visitIrExpr(sk.condition, onNode);
      for (const br of cur.rule.body.branches) {
        if (br.condition !== undefined) visitIrExpr(br.condition, onNode);
        visitIrOutcome(br.outcome, onNode);
      }
      if (cur.rule.body.otherwise !== undefined) visitIrOutcome(cur.rule.body.otherwise, onNode);
    }
  }
  return {
    rules: irArea.rules.filter(r => !r.isGhost && needRules.has(r.name)),
    queries: irArea.queries.filter(q => needQueries.has(q.name)),
  };
}

export function emitBatchBuilder(lines: string[], plan: StoreAreaPlan): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const oneLit = usesBigInt ? '1n' : '1';
  lines.push(`class SimultaneousBatchBuilder {`);
  lines.push(`  readonly tx: ${plan.pascal}StoreTx;`);
  for (const e of [...plan.entities.map(ent => ({ ent, depPrefix: '' })), ...plan.depEntities.map(ent => ({ ent, depPrefix: pascalIdent(ent.area) }))]) {
    const tag = `${e.depPrefix}${e.ent.pascal}`;
    lines.push(`  private readonly _cache_${tag} = new Map<string, ${storeEntityRowType(e.ent, e.depPrefix)}>();`);
  }
  for (const e of plan.entities) {
    const kT = storeEntityKeyType(e);
    const rT = storeEntityRowType(e);
    lines.push(`  private readonly _creates_${e.pascal} = new Map<string, ${rT}>();`);
    lines.push(`  private readonly _updates_${e.pascal} = new Map<string, { readonly key: ${kT}; readonly before: ${rT}; patch: Partial<Omit<${rT}, ${JSON.stringify(e.keyField)}>>; after: ${rT} }>();`);
    lines.push(`  private readonly _deletes_${e.pascal} = new Map<string, { readonly key: ${kT}; readonly before: ${rT} }>();`);
    lines.push(`  private readonly _deletedCreated_${e.pascal} = new Set<string>();`);
  }
  lines.push('  private readonly _writtenFields = new Set<string>();');
  if (plan.physicalStateFields.length > 0) {
    lines.push(`  private _stateSnap: ${plan.pascal}StateRow | undefined;`);
    lines.push(`  private _statePatch: Partial<${plan.pascal}StateRow> = {};`);
    lines.push('  private readonly _stateWritten = new Set<string>();');
    lines.push(`  private readonly _seqOffsets = new Map<string, ${usesBigInt ? 'bigint' : 'number'}>();`);
  }
  lines.push(`  constructor(tx: ${plan.pascal}StoreTx) { this.tx = tx; }`, '');

  for (const item of [...plan.entities.map(ent => ({ ent, depPrefix: '', isLocal: true })), ...plan.depEntities.map(ent => ({ ent, depPrefix: pascalIdent(ent.area), isLocal: false }))]) {
    const { ent, depPrefix, isLocal } = item;
    const tag = `${depPrefix}${ent.pascal}`;
    const kT = storeEntityKeyType(ent, depPrefix);
    const rT = storeEntityRowType(ent, depPrefix);
    lines.push(`  private _seed_${tag}(rows: readonly ${rT}[]): readonly ${rT}[] {`);
    lines.push(`    return rows.map(r => { const t = storeKeyTag(r.${ent.keyField}); if (!this._cache_${tag}.has(t)) this._cache_${tag}.set(t, r); return this._cache_${tag}.get(t)!; });`);
    lines.push('  }');
    lines.push(`  async get${tag}ByKey(keys: readonly (${kT})[]): Promise<readonly ${rT}[]> {`);
    if (isLocal) {
      lines.push(`    const missing = keys.filter(k => { const t = storeKeyTag(k); return !this._creates_${ent.pascal}.has(t) && !this._cache_${tag}.has(t); });`);
    } else {
      lines.push(`    const missing = keys.filter(k => !this._cache_${tag}.has(storeKeyTag(k)));`);
    }
    lines.push(`    if (missing.length > 0) this._seed_${tag}(await this.tx.${storeGetByKeyMethod(ent, depPrefix)}(missing));`);
    lines.push(`    const out: ${rT}[] = [];`);
    lines.push(`    const seen = new Set<string>();`);
    if (isLocal) {
      lines.push(`    for (const k of keys) { const t = storeKeyTag(k); if (seen.has(t)) continue; seen.add(t); const r = this._creates_${ent.pascal}.get(t) ?? this._cache_${tag}.get(t); if (r !== undefined) out.push(r); }`);
    } else {
      lines.push(`    for (const k of keys) { const t = storeKeyTag(k); if (seen.has(t)) continue; seen.add(t); const r = this._cache_${tag}.get(t); if (r !== undefined) out.push(r); }`);
    }
    lines.push(`    out.sort((a, b) => compareStoreValues(a.${ent.keyField}, b.${ent.keyField}));`);
    lines.push(`    return out;`);
    lines.push('  }');
    lines.push(`  async get${tag}Row(key: ${kT}): Promise<${rT} | undefined> {`);
    lines.push(`    const rows = await this.get${tag}ByKey([key]);`);
    lines.push(`    return rows[0];`);
    lines.push('  }');
    for (const idx of ent.indexes) {
      lines.push(`  async find${tag}${pascalIdent(idx.name)}(query: Parameters<${plan.pascal}StoreTx[${JSON.stringify(storeFindMethod(ent, idx.name, depPrefix))}]>[0]): Promise<readonly ${rT}[]> {`);
      lines.push(`    return this._seed_${tag}(await this.tx.${storeFindMethod(ent, idx.name, depPrefix)}(query));`);
      lines.push('  }');
    }
    lines.push(`  async listAll${tag}(): Promise<readonly ${rT}[]> {`);
    lines.push(`    return this._seed_${tag}(await this.tx.${storeListAllMethod(ent, depPrefix)}());`);
    lines.push('  }');
    for (const ac of ent.acyclics) {
      lines.push(`  async resolve${tag}By${pascalIdent(ac.field)}(start: ${kT}, maxHops: number): Promise<${kT} | null> {`);
      lines.push(`    const res = await this.tx.${storeTerminalMethod(ent, ac.field, depPrefix)}([start], maxHops);`);
      lines.push(`    return res[0]?.terminal ?? null;`);
      lines.push('  }');
    }
    if (isLocal) {
      lines.push(`  async getAfter${ent.pascal}Row(key: ${kT}): Promise<${rT} | undefined> {`);
      lines.push(`    const kt = storeKeyTag(key);`);
      lines.push(`    if (this._deletes_${ent.pascal}.has(kt) || this._deletedCreated_${ent.pascal}.has(kt)) return undefined;`);
      lines.push(`    const u = this._updates_${ent.pascal}.get(kt);`);
      lines.push(`    if (u !== undefined) return u.after;`);
      lines.push(`    const c = this._creates_${ent.pascal}.get(kt);`);
      lines.push(`    if (c !== undefined) return c;`);
      lines.push(`    return this.get${ent.pascal}Row(key);`);
      lines.push('  }');
      lines.push(`  create${ent.pascal}(row: ${rT}): void {`);
      lines.push(`    const kt = storeKeyTag(row.${ent.keyField});`);
      lines.push(`    if (this._creates_${ent.pascal}.has(kt)) throw new SpecUniqueConstraintError(\`Duplicate ${ent.name} key \${kt}\`);`);
      lines.push(`    this._deletedCreated_${ent.pascal}.delete(kt);`);
      lines.push(`    this._creates_${ent.pascal}.set(kt, row);`);
      lines.push('  }');
      lines.push(`  async assign${ent.pascal}Field<K extends Exclude<keyof ${rT}, ${JSON.stringify(ent.keyField)}>>(key: ${kT}, field: K, value: ${rT}[K]): Promise<void> {`);
      lines.push(`    const kt = storeKeyTag(key);`);
      lines.push(`    const wk = \`${ent.name}\\0\${kt}\\0\${String(field)}\`;`);
      lines.push(`    if (this._writtenFields.has(wk)) throw new DuplicateEffectWriteError(\`Duplicate write to ${ent.name}.\${String(field)} for key \${kt}\`);`);
      lines.push(`    this._writtenFields.add(wk);`);
      lines.push(`    const staged = this._creates_${ent.pascal}.get(kt);`);
      lines.push(`    if (staged !== undefined) { this._creates_${ent.pascal}.set(kt, { ...staged, [field]: value } as ${rT}); return; }`);
      lines.push(`    const before = (await this.get${ent.pascal}Row(key))!;`);
      lines.push(`    const cur = this._updates_${ent.pascal}.get(kt);`);
      lines.push(`    const patch = { ...(cur?.patch ?? {}), [field]: value } as Partial<Omit<${rT}, ${JSON.stringify(ent.keyField)}>>;`);
      lines.push(`    const after = { ...(cur?.after ?? before), [field]: value } as ${rT};`);
      lines.push(`    this._updates_${ent.pascal}.set(kt, { key, before, patch, after });`);
      lines.push('  }');
      lines.push(`  async delete${ent.pascal}(key: ${kT}): Promise<void> {`);
      lines.push(`    const kt = storeKeyTag(key);`);
      lines.push(`    if (this._creates_${ent.pascal}.has(kt)) { this._creates_${ent.pascal}.delete(kt); this._deletedCreated_${ent.pascal}.add(kt); return; }`);
      lines.push(`    const before = (await this.get${ent.pascal}Row(key))!;`);
      lines.push(`    this._deletes_${ent.pascal}.set(kt, { key, before });`);
      lines.push('  }');
    }
  }

  if (plan.physicalStateFields.length > 0) {
    lines.push(`  async readState(): Promise<${plan.pascal}StateRow> {`);
    lines.push('    if (this._stateSnap === undefined) this._stateSnap = await this.tx.readState();');
    lines.push('    return this._stateSnap;');
    lines.push('  }');
    lines.push(`  async assignState<K extends keyof ${plan.pascal}StateRow>(field: K, value: ${plan.pascal}StateRow[K]): Promise<void> {`);
    lines.push('    const fn = String(field);');
    lines.push('    if (this._stateWritten.has(fn) || this._seqOffsets.has(fn)) throw new DuplicateEffectWriteError(`Duplicate write to state.${fn}`);');
    lines.push('    this._stateWritten.add(fn);');
    lines.push('    this._statePatch = { ...this._statePatch, [field]: value };');
    lines.push('  }');
    lines.push(`  async nextSeq<K extends keyof ${plan.pascal}StateRow>(field: K): Promise<${usesBigInt ? 'bigint' : 'number'}> {`);
    lines.push('    const fn = String(field);');
    lines.push('    if (this._stateWritten.has(fn)) throw new DuplicateEffectWriteError(`Duplicate write to state.${fn} (combined with next_seq)`);');
    lines.push('    const pre = await this.readState();');
    lines.push(`    const base = pre[field] as ${usesBigInt ? 'bigint' : 'number'};`);
    lines.push(`    const off = this._seqOffsets.get(fn) ?? ${usesBigInt ? '0n' : '0'};`);
    lines.push(`    this._seqOffsets.set(fn, off + ${oneLit});`);
    lines.push('    return base + off;');
    lines.push('  }');
    lines.push(`  async getAfterState(): Promise<${plan.pascal}StateRow> {`);
    lines.push('    const pre = await this.readState();');
    const seqLines = plan.physicalStateFields
      .filter(sf => {
        const u = unwrapType(sf.type);
        return u.kind === 'int' || (u.kind === 'refined' && u.base === 'int');
      })
      .map(sf => `...(this._seqOffsets.has(${JSON.stringify(sf.name)}) ? { ${sf.name}: pre.${sf.name} + this._seqOffsets.get(${JSON.stringify(sf.name)})! } : {})`);
    lines.push(`    return { ...pre, ...this._statePatch, ${seqLines.join(', ')} };`);
    lines.push('  }');
  }

  lines.push('  hasChanges(): boolean {');
  const checks = plan.entities.map(e => `this._creates_${e.pascal}.size > 0 || this._updates_${e.pascal}.size > 0 || this._deletes_${e.pascal}.size > 0`);
  if (plan.physicalStateFields.length > 0) checks.push('this._stateWritten.size > 0 || this._seqOffsets.size > 0');
  lines.push(`    return ${checks.length > 0 ? checks.join(' || ') : 'false'};`);
  lines.push('  }');
  lines.push(`  async buildBatch(): Promise<${plan.pascal}MutationBatch> {`);
  for (const e of plan.entities) {
    lines.push(`    for (const _kt of this._creates_${e.pascal}.keys()) {`);
    lines.push(`      if (!this._deletes_${e.pascal}.has(_kt) && this._cache_${e.pascal}.has(_kt)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name} key \${_kt}\`);`);
    lines.push('    }');
    for (const idx of e.indexes.filter(i => i.kind === 'unique')) {
      const sVar = `_seen_${e.pascal}_${sanitizeIdent(idx.name)}`;
      const tupleExpr = `[${idx.fields.map(f => `_eff.${f}`).join(', ')}]`;
      lines.push(`    { const ${sVar} = new Set<string>();`);
      lines.push(`      for (const [_ek, _er] of this._cache_${e.pascal}) { if (this._deletes_${e.pascal}.has(_ek)) continue; const _eff = this._updates_${e.pascal}.get(_ek)?.after ?? _er; const _ut = storeKeyTag(${tupleExpr}); if (${sVar}.has(_ut)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name}.${idx.name} unique value \${_ut}\`); ${sVar}.add(_ut); }`);
      lines.push(`      for (const _eff of this._creates_${e.pascal}.values()) { const _ut = storeKeyTag(${tupleExpr}); if (${sVar}.has(_ut)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name}.${idx.name} unique value \${_ut}\`); ${sVar}.add(_ut); }`);
      lines.push('    }');
    }
  }
  const parts: string[] = [];
  for (const e of plan.entities) {
    parts.push(`      ${e.name}: { creates: [...this._creates_${e.pascal}.values()], updates: [...this._updates_${e.pascal}.values()], deletes: [...this._deletes_${e.pascal}.values()] },`);
  }
  if (plan.physicalStateFields.length > 0) {
    parts.push('      ...(this._stateWritten.size > 0 || this._seqOffsets.size > 0 ? { statePatch: { before: await this.readState(), after: await this.getAfterState() } } : {}),');
  }
  lines.push('    return {');
  lines.push(...parts);
  lines.push('    };');
  lines.push('  }');
  lines.push('}', '');
}
