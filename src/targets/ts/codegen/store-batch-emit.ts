/**
 * Helper emitters split out of `store-commands.ts` (`SimultaneousBatchBuilder`,
 * effect lowering, and pattern condition compilation).
 */

import type { EnumOrderDescriptor } from '../../../core/ir/plan-types.ts';
import type { IrAction, IrArea, IrExpr, IrPreEffect, IrQuery, IrRule } from '../../../core/ir/types.ts';
import { visitIrEffect, visitIrExpr, visitIrOutcome } from '../../../core/ir/visit.ts';
import { unwrapType } from '../../../core/types.ts';
import { sanitizeIdent } from './names.ts';
export { cloneCmdCtx, compilePatCondition, emitStoreEffects, vIdent, type CmdCtx } from './store-pat-emit.ts';
import { emitStoreIndexFilterLines } from './store-post-constraints.ts';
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

export function collectStoreReachable(
  irArea: IrArea,
  rootActions: readonly IrAction[],
  rootQueries: readonly IrQuery[],
): { readonly rules: readonly IrRule[]; readonly queries: readonly IrQuery[] } {
  const rulesByName = new Map(irArea.rules.filter(r => !r.isGhost).map(r => [r.name, r] as const));
  const queriesByName = new Map(irArea.queries.map(q => [q.name, q] as const));
  const needRules = new Set<string>();
  const needQueries = new Set<string>();
  const queue: ({ readonly kind: 'rule'; readonly rule: IrRule } | { readonly kind: 'query'; readonly query: IrQuery })[] = [];
  const onNode = (node: IrExpr): void => {
    if (node.kind !== 'call') return;
    if (
      (node.target.kind === 'rule' || node.target.kind === 'grid') &&
      rulesByName.has(node.target.name) &&
      !needRules.has(node.target.name)
    ) {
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
      else if (pe.kind === 'refuse') {
        visitIrExpr(pe.condition, onNode);
        visitIrExpr(pe.errorExpr, onNode);
      } else if (pe.kind === 'create') {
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

export function emitBatchBuilder(
  lines: string[],
  plan: StoreAreaPlan,
  enumOrders: ReadonlyMap<string, EnumOrderDescriptor> = new Map(),
): void {
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const oneLit = usesBigInt ? '1n' : '1';
  lines.push(`class SimultaneousBatchBuilder {`);
  lines.push(`  readonly tx: ${plan.pascal}StoreTx;`);
  lines.push(`  private readonly _root: SimultaneousBatchBuilder;`);
  lines.push(`  private readonly _inNext: boolean;`);
  for (const e of [
    ...plan.entities.map(ent => ({ ent, depPrefix: '' })),
    ...plan.depEntities.map(ent => ({ ent, depPrefix: pascalIdent(ent.area) })),
  ]) {
    const tag = `${e.depPrefix}${e.ent.pascal}`;
    lines.push(`  private readonly _cache_${tag} = new Map<string, ${storeEntityRowType(e.ent, e.depPrefix)}>();`);
  }
  for (const e of plan.entities) {
    const kT = storeEntityKeyType(e);
    const rT = storeEntityRowType(e);
    lines.push(`  private readonly _creates_${e.pascal} = new Map<string, ${rT}>();`);
    lines.push(
      `  private readonly _updates_${e.pascal} = new Map<string, { readonly key: ${kT}; readonly before: ${rT}; patch: Partial<Omit<${rT}, ${JSON.stringify(e.keyField)}>>; after: ${rT} }>();`,
    );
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
  lines.push(`  constructor(tx: ${plan.pascal}StoreTx, root?: SimultaneousBatchBuilder, inNext = false) {`);
  lines.push(`    this.tx = tx;`);
  lines.push(`    this._root = root ?? this;`);
  lines.push(`    this._inNext = inNext;`);
  lines.push(`  }`);
  lines.push(`  asAfter(): SimultaneousBatchBuilder {`);
  lines.push(`    return this._inNext ? this : new SimultaneousBatchBuilder(this.tx, this._root, true);`);
  lines.push(`  }`, '');

  for (const item of [
    ...plan.entities.map(ent => ({ ent, depPrefix: '', isLocal: true })),
    ...plan.depEntities.map(ent => ({ ent, depPrefix: pascalIdent(ent.area), isLocal: false })),
  ]) {
    const { ent, depPrefix, isLocal } = item;
    const tag = `${depPrefix}${ent.pascal}`;
    const kT = storeEntityKeyType(ent, depPrefix);
    const rT = storeEntityRowType(ent, depPrefix);
    lines.push(`  private _seed_${tag}(rows: readonly ${rT}[]): readonly ${rT}[] {`);
    lines.push(
      `    return rows.map(r => { const t = storeKeyTag(r.${ent.keyField}); if (!this._cache_${tag}.has(t)) this._cache_${tag}.set(t, r); return this._cache_${tag}.get(t)!; });`,
    );
    lines.push('  }');
    lines.push(`  async get${tag}ByKey(keys: readonly (${kT})[]): Promise<readonly ${rT}[]> {`);
    if (isLocal) {
      lines.push(`    if (this._inNext) return this._root.getAfter${ent.pascal}ByKey(keys);`);
    }
    lines.push(`    const missing = keys.filter(k => !this._cache_${tag}.has(storeKeyTag(k)));`);
    lines.push(`    if (missing.length > 0) this._seed_${tag}(await this.tx.${storeGetByKeyMethod(ent, depPrefix)}(missing));`);
    lines.push(`    const out: ${rT}[] = [];`);
    lines.push(`    const seen = new Set<string>();`);
    lines.push(
      `    for (const k of keys) { const t = storeKeyTag(k); if (seen.has(t)) continue; seen.add(t); const r = this._cache_${tag}.get(t); if (r !== undefined) out.push(r); }`,
    );
    lines.push(`    out.sort((a, b) => compareStoreValues(a.${ent.keyField}, b.${ent.keyField}));`);
    lines.push(`    return out;`);
    lines.push('  }');
    lines.push(`  async get${tag}Row(key: ${kT}): Promise<${rT} | undefined> {`);
    if (isLocal) lines.push(`    if (this._inNext) return this._root.getAfter${ent.pascal}Row(key);`);
    lines.push(`    const rows = await this.get${tag}ByKey([key]);`);
    lines.push(`    return rows[0];`);
    lines.push('  }');
    if (isLocal) {
      lines.push(`  async get${ent.pascal}FieldRow(key: ${kT}): Promise<${rT} | undefined> {`);
      lines.push(`    if (this._inNext) return this._root.getAfter${ent.pascal}Row(key);`);
      lines.push(`    return (await this.get${ent.pascal}Row(key)) ?? this._creates_${ent.pascal}.get(storeKeyTag(key));`);
      lines.push('  }');
    }
    for (const idx of ent.indexes) {
      lines.push(
        `  async find${tag}${pascalIdent(idx.name)}(query: Parameters<${plan.pascal}StoreTx[${JSON.stringify(storeFindMethod(ent, idx.name, depPrefix))}]>[0]): Promise<readonly ${rT}[]> {`,
      );
      if (isLocal) {
        lines.push(`    if (this._inNext) {`);
        lines.push(`      const _afterRows = await this._root.listAfterAll${ent.pascal}();`);
        emitStoreIndexFilterLines(lines, ent, idx.fields, enumOrders, '_afterRows', '      ');
        lines.push(`    }`);
      }
      lines.push(`    return this._seed_${tag}(await this.tx.${storeFindMethod(ent, idx.name, depPrefix)}(query));`);
      lines.push('  }');
    }
    lines.push(`  async listAll${tag}(): Promise<readonly ${rT}[]> {`);
    if (isLocal) lines.push(`    if (this._inNext) return this._root.listAfterAll${ent.pascal}();`);
    lines.push(`    return this._seed_${tag}(await this.tx.${storeListAllMethod(ent, depPrefix)}());`);
    lines.push('  }');
    for (const ac of ent.acyclics) {
      lines.push(`  async resolve${tag}By${pascalIdent(ac.field)}(start: ${kT}, maxHops: number): Promise<${kT} | null> {`);
      if (isLocal)
        lines.push(`    if (this._inNext) return this._root.resolveAfter${ent.pascal}By${pascalIdent(ac.field)}(start, maxHops);`);
      lines.push(`    const res = await this.tx.${storeTerminalMethod(ent, ac.field, depPrefix)}([start], maxHops);`);
      lines.push(`    return res[0]?.terminal ?? null;`);
      lines.push('  }');
    }
    if (isLocal) {
      lines.push(`  async getAfter${ent.pascal}Row(key: ${kT}): Promise<${rT} | undefined> {`);
      lines.push(`    if (this._inNext) return this._root.getAfter${ent.pascal}Row(key);`);
      lines.push(`    const kt = storeKeyTag(key);`);
      lines.push(`    const c = this._creates_${ent.pascal}.get(kt);`);
      lines.push(`    if (c !== undefined) return c;`);
      lines.push(`    if (this._deletes_${ent.pascal}.has(kt) || this._deletedCreated_${ent.pascal}.has(kt)) return undefined;`);
      lines.push(`    const u = this._updates_${ent.pascal}.get(kt);`);
      lines.push(`    if (u !== undefined) return u.after;`);
      lines.push(`    return this.get${ent.pascal}Row(key);`);
      lines.push('  }');
      lines.push(`  async getAfter${ent.pascal}ByKey(keys: readonly (${kT})[]): Promise<readonly ${rT}[]> {`);
      lines.push(`    const preRows = await this.get${ent.pascal}ByKey(keys);`);
      lines.push(`    const preByTag = new Map<string, ${rT}>();`);
      lines.push(`    for (const r of preRows) preByTag.set(storeKeyTag(r.${ent.keyField}), r);`);
      lines.push(`    const out: ${rT}[] = [];`);
      lines.push(`    const seen = new Set<string>();`);
      lines.push(`    for (const k of keys) {`);
      lines.push(`      const kt = storeKeyTag(k);`);
      lines.push(`      if (seen.has(kt)) continue;`);
      lines.push(`      seen.add(kt);`);
      lines.push(`      const c = this._creates_${ent.pascal}.get(kt);`);
      lines.push(`      if (c !== undefined) { out.push(c); continue; }`);
      lines.push(`      if (this._deletes_${ent.pascal}.has(kt) || this._deletedCreated_${ent.pascal}.has(kt)) continue;`);
      lines.push(`      const u = this._updates_${ent.pascal}.get(kt);`);
      lines.push(`      if (u !== undefined) { out.push(u.after); continue; }`);
      lines.push(`      const p = preByTag.get(kt);`);
      lines.push(`      if (p !== undefined) out.push(p);`);
      lines.push(`    }`);
      lines.push(`    out.sort((a, b) => compareStoreValues(a.${ent.keyField}, b.${ent.keyField}));`);
      lines.push(`    return out;`);
      lines.push('  }');
      lines.push(`  async listAfterAll${ent.pascal}(): Promise<readonly ${rT}[]> {`);
      lines.push(`    const base = await this.listAll${ent.pascal}();`);
      lines.push(`    const byKey = new Map<string, ${rT}>();`);
      lines.push(`    for (const r of base) {`);
      lines.push(`      const kt = storeKeyTag(r.${ent.keyField});`);
      lines.push(`      if (this._deletes_${ent.pascal}.has(kt)) continue;`);
      lines.push(`      byKey.set(kt, this._updates_${ent.pascal}.get(kt)?.after ?? r);`);
      lines.push(`    }`);
      lines.push(`    for (const [kt, r] of this._creates_${ent.pascal}) byKey.set(kt, r);`);
      lines.push(`    return [...byKey.values()].sort((a, b) => compareStoreValues(a.${ent.keyField}, b.${ent.keyField}));`);
      lines.push('  }');
      for (const ac of ent.acyclics) {
        lines.push(`  async resolveAfter${ent.pascal}By${pascalIdent(ac.field)}(start: ${kT}, maxHops: number): Promise<${kT} | null> {`);
        lines.push(`    let cur: ${kT} = start;`);
        lines.push(`    const visited = new Set<string>([storeKeyTag(cur)]);`);
        lines.push(`    for (let steps = 0; ; steps++) {`);
        lines.push(`      const row = await this.getAfter${ent.pascal}Row(cur);`);
        lines.push(`      if (row === undefined) return null;`);
        lines.push(`      const nxt = row.${ac.field};`);
        lines.push(`      if (nxt === null) return cur;`);
        lines.push(`      const nxtTag = storeKeyTag(nxt);`);
        lines.push(`      if (steps >= maxHops || visited.has(nxtTag)) return null;`);
        lines.push(`      visited.add(nxtTag);`);
        lines.push(`      cur = nxt;`);
        lines.push(`    }`);
        lines.push('  }');
      }
      lines.push(`  create${ent.pascal}(row: ${rT}): void {`);
      lines.push(`    const kt = storeKeyTag(row.${ent.keyField});`);
      lines.push(`    if (this._creates_${ent.pascal}.has(kt)) throw new SpecUniqueConstraintError(\`Duplicate ${ent.name} key \${kt}\`);`);
      lines.push(`    this._deletedCreated_${ent.pascal}.delete(kt);`);
      lines.push(`    this._creates_${ent.pascal}.set(kt, row);`);
      lines.push('  }');
      lines.push(
        `  async assign${ent.pascal}Field<K extends Exclude<keyof ${rT}, ${JSON.stringify(ent.keyField)}>>(key: ${kT}, field: K, value: ${rT}[K]): Promise<void> {`,
      );
      lines.push(`    const kt = storeKeyTag(key);`);
      lines.push(`    const wk = \`${ent.name}\\0\${kt}\\0\${String(field)}\`;`);
      lines.push(
        `    if (this._writtenFields.has(wk)) throw new DuplicateEffectWriteError(\`Duplicate write to ${ent.name}.\${String(field)} for key \${kt}\`);`,
      );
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
      lines.push(`    const before = await this.get${ent.pascal}Row(key);`);
      lines.push(`    if (before !== undefined) {`);
      lines.push(`      this._deletes_${ent.pascal}.set(kt, { key, before });`);
      lines.push(`      return;`);
      lines.push(`    }`);
      lines.push(`    if (this._creates_${ent.pascal}.has(kt)) {`);
      lines.push(`      this._creates_${ent.pascal}.delete(kt);`);
      lines.push(`      this._deletedCreated_${ent.pascal}.add(kt);`);
      lines.push(`    }`);
      lines.push('  }');
    }
  }

  if (plan.physicalStateFields.length > 0) {
    lines.push(`  async readState(): Promise<${plan.pascal}StateRow> {`);
    lines.push('    if (this._inNext) return this._root.getAfterState();');
    lines.push('    if (this._stateSnap === undefined) this._stateSnap = await this.tx.readState();');
    lines.push('    return this._stateSnap;');
    lines.push('  }');
    lines.push(`  async assignState<K extends keyof ${plan.pascal}StateRow>(field: K, value: ${plan.pascal}StateRow[K]): Promise<void> {`);
    lines.push('    const fn = String(field);');
    lines.push(
      '    if (this._stateWritten.has(fn) || this._seqOffsets.has(fn)) throw new DuplicateEffectWriteError(`Duplicate write to state.${fn}`);',
    );
    lines.push('    this._stateWritten.add(fn);');
    lines.push('    this._statePatch = { ...this._statePatch, [field]: value };');
    lines.push('  }');
    lines.push(`  async nextSeq<K extends keyof ${plan.pascal}StateRow>(field: K): Promise<${usesBigInt ? 'bigint' : 'number'}> {`);
    lines.push('    const fn = String(field);');
    lines.push(
      '    if (this._stateWritten.has(fn)) throw new DuplicateEffectWriteError(`Duplicate write to state.${fn} (combined with next_seq)`);',
    );
    lines.push('    const pre = await this.readState();');
    lines.push('    const base = pre[field];');
    lines.push(
      `    if (typeof base !== ${usesBigInt ? "'bigint'" : "'number'"}) throw new TypeError(\`state.\${fn} is not ${usesBigInt ? 'bigint' : 'number'}\`);`,
    );
    lines.push(`    const off = this._seqOffsets.get(fn) ?? ${usesBigInt ? '0n' : '0'};`);
    lines.push(`    this._seqOffsets.set(fn, off + ${oneLit});`);
    lines.push('    return base + off;');
    lines.push('  }');
    lines.push(`  async getAfterState(): Promise<${plan.pascal}StateRow> {`);
    lines.push('    if (this._inNext) return this._root.getAfterState();');
    lines.push('    const pre = await this.readState();');
    const seqLines = plan.physicalStateFields
      .filter(sf => {
        const u = unwrapType(sf.type);
        return u.kind === 'int' || (u.kind === 'refined' && u.base === 'int');
      })
      .map(
        sf =>
          `...(this._seqOffsets.has(${JSON.stringify(sf.name)}) ? { ${sf.name}: pre.${sf.name} + this._seqOffsets.get(${JSON.stringify(sf.name)})! } : {})`,
      );
    lines.push(`    return { ...pre, ...this._statePatch, ${seqLines.join(', ')} };`);
    lines.push('  }');
  }

  lines.push('  hasChanges(): boolean {');
  const checks = plan.entities.map(
    e => `this._creates_${e.pascal}.size > 0 || this._updates_${e.pascal}.size > 0 || this._deletes_${e.pascal}.size > 0`,
  );
  if (plan.physicalStateFields.length > 0) checks.push('this._stateWritten.size > 0 || this._seqOffsets.size > 0');
  lines.push(`    return ${checks.length > 0 ? checks.join(' || ') : 'false'};`);
  lines.push('  }');
  lines.push(`  async buildBatch(): Promise<${plan.pascal}MutationBatch> {`);
  for (const e of plan.entities) {
    lines.push(`    for (const _kt of this._creates_${e.pascal}.keys()) {`);
    lines.push(
      `      if (!this._deletes_${e.pascal}.has(_kt) && this._cache_${e.pascal}.has(_kt)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name} key \${_kt}\`);`,
    );
    lines.push('    }');
    for (const idx of e.indexes.filter(i => i.kind === 'unique')) {
      const sVar = `_seen_${e.pascal}_${sanitizeIdent(idx.name)}`;
      const tupleExpr = `[${idx.fields.map(f => `_eff.${f}`).join(', ')}]`;
      lines.push(`    { const ${sVar} = new Set<string>();`);
      lines.push(
        `      for (const [_ek, _er] of this._cache_${e.pascal}) { if (this._deletes_${e.pascal}.has(_ek)) continue; const _eff = this._updates_${e.pascal}.get(_ek)?.after ?? _er; const _ut = storeKeyTag(${tupleExpr}); if (${sVar}.has(_ut)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name}.${idx.name} unique value \${_ut}\`); ${sVar}.add(_ut); }`,
      );
      lines.push(
        `      for (const _eff of this._creates_${e.pascal}.values()) { const _ut = storeKeyTag(${tupleExpr}); if (${sVar}.has(_ut)) throw new SpecUniqueConstraintError(\`Duplicate ${e.name}.${idx.name} unique value \${_ut}\`); ${sVar}.add(_ut); }`,
      );
      lines.push('    }');
    }
  }
  const parts: string[] = [];
  for (const e of plan.entities) {
    parts.push(
      `      ${e.name}: { creates: [...this._creates_${e.pascal}.values()], updates: [...this._updates_${e.pascal}.values()], deletes: [...this._deletes_${e.pascal}.values()] },`,
    );
  }
  if (plan.physicalStateFields.length > 0) {
    parts.push(
      '      ...(this._stateWritten.size > 0 || this._seqOffsets.size > 0 ? { statePatch: { before: await this.readState(), after: await this.getAfterState() } } : {}),',
    );
  }
  lines.push('    return {');
  lines.push(...parts);
  lines.push('    };');
  lines.push('  }');
  lines.push('}', '');
}
