/**
 * Zero-dependency `<area>.inmemory.canon.ts` emitter for Canon's TypeScript
 * StorePort codegen (`ts-store`).
 */

import type { ProgramEnv } from '../../../core/env.ts';
import {
  externGuardFactoryTs,
  externGuardWrapExpr,
  externInterfaceName,
  externsParamTypeTs,
  getAreaExternDepPlan,
} from '../../../core/glue/extern-deps.ts';
import { planTransaction } from '../../../core/ir/plan-transaction.ts';
import { emitCanonValueToTs } from '../shared/emit-value.ts';
import { emitInMemoryPostConstraints, emitStoreIndexFilterLines } from './store-post-constraints.ts';
import {
  camelIdent,
  pascalIdent,
  storeEntityKeyType,
  storeEntityRowType,
  storeFindMethod,
  storeGetByKeyMethod,
  storeIndexQueryType,
  storeIntUsesBigInt,
  storeListAllMethod,
  storeTerminalMethod,
  type StoreAreaPlan,
} from './store-types.ts';

export function emitInMemoryStoreFile(
  plan: StoreAreaPlan,
  storeImportPath: string,
  runtimeImportPath: string,
  depInMemoryImports: ReadonlyMap<string, string>,
  program: ProgramEnv,
): string {
  const storeTypes: string[] = [`${plan.pascal}MutationBatch`, `${plan.pascal}StorePort`, `${plan.pascal}StoreTx`];
  if (plan.physicalStateFields.length > 0) storeTypes.push(`${plan.pascal}StateRow`);
  for (const e of plan.entities) {
    storeTypes.push(storeEntityKeyType(e), storeEntityRowType(e));
    for (const idx of e.indexes) storeTypes.push(storeIndexQueryType(e, idx.name));
  }

  const rtNeeds = new Set<string>([
    'SpecUniqueConstraintError',
    'compareStoreValues',
    'matchesRangeBound',
    'storeKeyTag',
    'storeValuesEqual',
  ]);
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  const txPlan = planTransaction(plan.area, program);
  let defaultStateFields: string[] | null = null;
  let defaultStateError = 'Default state requires explicit initialState';
  if (plan.physicalStateFields.length > 0) {
    const initRtNeeds = new Set<string>();
    const emitted: string[] = [];
    let failed = false;
    for (const sf of plan.physicalStateFields) {
      const entry = txPlan.stateInitializers.find(e => e.ownerKind === 'state' && e.fieldName === sf.name);
      if (entry === undefined || entry.status !== 'ok' || entry.value === undefined) {
        defaultStateError = entry?.error
          ? `Default state requires explicit initialState (${sf.name}): ${entry.error}`
          : `Default state requires explicit initialState (${sf.name})`;
        failed = true;
        break;
      }
      emitted.push(
        `    ${sf.name}: ${emitCanonValueToTs(entry.value, sf.type, {
          usesBigInt,
          decimalRuntime: plan.decimalRuntime,
          enumOrders: txPlan.enumOrders,
          rtNeeds: initRtNeeds,
        })},`,
      );
    }
    if (!failed) {
      defaultStateFields = emitted;
      for (const n of initRtNeeds) rtNeeds.add(n);
    }
  }
  const bodyLines: string[] = [];
  const extPlan = getAreaExternDepPlan(plan.area, program);
  const storeExtOwners = extPlan.storeOwnerAreas;
  const hasStoreExt = storeExtOwners.length > 0;
  for (const owner of storeExtOwners) {
    bodyLines.push(
      `import { type ${externInterfaceName(owner)}, ${externGuardFactoryTs(owner)} } from ${JSON.stringify(`./${owner}.externs.canon.ts`)};`,
    );
  }
  for (const depArea of plan.depAreas) {
    const depPath = depInMemoryImports.get(depArea);
    if (depPath !== undefined) {
      bodyLines.push(`import type { InMemory${pascalIdent(depArea)}StorePort } from ${JSON.stringify(depPath)};`);
    }
  }
  const lines: string[] = [];
  lines.push(
    '',
    'export class SpecAcyclicConstraintError extends Error {',
    '  constructor(message: string) { super(message); this.name = "SpecAcyclicConstraintError"; }',
    '}',
    'export class SpecForeignKeyConstraintError extends Error {',
    '  constructor(message: string) { super(message); this.name = "SpecForeignKeyConstraintError"; }',
    '}',
    '',
  );

  const snapName = `${plan.pascal}InMemorySnapshot`;
  lines.push(`export interface ${snapName} {`);
  for (const e of plan.entities) {
    lines.push(`  readonly ${e.name}: readonly ${storeEntityRowType(e)}[];`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push(`  readonly state: ${plan.pascal}StateRow;`);
  }
  lines.push('}', '');

  if (plan.depAreas.length > 0) {
    lines.push(`export interface InMemory${plan.pascal}Deps {`);
    for (const depArea of plan.depAreas) {
      lines.push(`  readonly ${depArea}?: InMemory${pascalIdent(depArea)}StorePort;`);
    }
    lines.push('}', '');
  }

  if (plan.physicalStateFields.length > 0) {
    lines.push(`function _default${plan.pascal}State(): ${plan.pascal}StateRow {`);
    if (defaultStateFields === null) {
      lines.push(`  throw new Error(${JSON.stringify(defaultStateError)});`);
    } else {
      lines.push('  return {');
      lines.push(...defaultStateFields);
      lines.push('  };');
    }
    lines.push('}', '');
  }

  lines.push(`export class InMemory${plan.pascal}StorePort implements ${plan.pascal}StorePort {`);
  for (const e of plan.entities) {
    lines.push(`  private _${e.name} = new Map<string, ${storeEntityRowType(e)}>();`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push(`  private _state: ${plan.pascal}StateRow;`);
  }
  if (plan.depAreas.length > 0) {
    lines.push(`  private readonly _deps: InMemory${plan.pascal}Deps;`);
  }
  if (hasStoreExt) {
    lines.push(`  readonly externs: ${externsParamTypeTs(storeExtOwners)};`);
  }
  lines.push('  private _mutex: Promise<void> = Promise.resolve();');
  lines.push('');

  if (hasStoreExt) {
    const optFields: string[] = [`readonly externs: ${externsParamTypeTs(storeExtOwners)}`];
    if (plan.physicalStateFields.length > 0) optFields.push(`readonly initialState?: ${plan.pascal}StateRow`);
    if (plan.depAreas.length > 0) optFields.push(`readonly deps?: InMemory${plan.pascal}Deps`);
    lines.push(`  constructor(options: { ${optFields.join('; ')} }) {`);
    if (plan.physicalStateFields.length > 0)
      lines.push(`    this._state = { ...(options.initialState ?? _default${plan.pascal}State()) };`);
    if (plan.depAreas.length > 0) lines.push('    this._deps = options.deps ?? {};');
    lines.push(`    this.externs = ${externGuardWrapExpr('options.externs', storeExtOwners, 'ts')};`);
    lines.push('  }', '');
  } else {
    const ctorArgs: string[] = [];
    if (plan.physicalStateFields.length > 0) ctorArgs.push(`initialState: ${plan.pascal}StateRow = _default${plan.pascal}State()`);
    if (plan.depAreas.length > 0) ctorArgs.push(`deps: InMemory${plan.pascal}Deps = {}`);
    lines.push(`  constructor(${ctorArgs.join(', ')}) {`);
    if (plan.physicalStateFields.length > 0) lines.push('    this._state = { ...initialState };');
    if (plan.depAreas.length > 0) lines.push('    this._deps = deps;');
    lines.push('  }', '');
  }

  lines.push(`  snapshot(): ${snapName} {`);
  lines.push('    return {');
  for (const e of plan.entities) {
    lines.push(
      `      ${e.name}: [...this._${e.name}.values()].sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField})).map(r => ({ ...r })),`,
    );
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('      state: { ...this._state },');
  }
  lines.push('    };');
  lines.push('  }', '');

  lines.push(`  restore(${plan.entities.length === 0 && plan.physicalStateFields.length === 0 ? '_snap' : 'snap'}: ${snapName}): void {`);
  for (const e of plan.entities) {
    lines.push(`    this._${e.name} = new Map<string, ${storeEntityRowType(e)}>();`);
    lines.push(`    for (const row of snap.${e.name}) this._${e.name}.set(storeKeyTag(row.${e.keyField}), { ...row });`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('    this._state = { ...snap.state };');
  }
  lines.push('  }', '');

  lines.push(`  inspectRaw(): ${snapName} { return this.snapshot(); }`, '');

  lines.push(`  async transact<R>(fn: (tx: ${plan.pascal}StoreTx) => Promise<R>): Promise<R> {`);
  lines.push('    let release!: () => void;');
  lines.push('    const gate = new Promise<void>(resolve => { release = resolve; });');
  lines.push('    const prev = this._mutex;');
  lines.push('    this._mutex = prev.then(() => gate);');
  lines.push('    await prev;');
  lines.push('    try {');
  lines.push('      const snap = this.snapshot();');
  for (const e of plan.entities) {
    lines.push(`      const tbl_${e.name} = new Map<string, ${storeEntityRowType(e)}>();`);
    lines.push(`      for (const r of snap.${e.name}) tbl_${e.name}.set(storeKeyTag(r.${e.keyField}), { ...r });`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('      let curState: ' + `${plan.pascal}StateRow = { ...snap.state };`);
  }
  lines.push('      let committed = false;');
  for (const e of plan.entities) {
    lines.push(`      const next_${e.name} = new Map<string, ${storeEntityRowType(e)}>();`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push(`      let nextState: ${plan.pascal}StateRow = curState;`);
  }
  if (plan.depAreas.length > 0) {
    lines.push(`      const _txDeps = this._deps;`);
  }

  lines.push(`      const tx: ${plan.pascal}StoreTx = {`);
  for (const de of plan.depEntities) {
    const depProp = `_txDeps.${de.area}`;
    const prefix = pascalIdent(de.area);
    lines.push(`        async ${storeGetByKeyMethod(de, prefix)}(keys) {`);
    lines.push(`          const d = ${depProp}; if (!d) return [];`);
    lines.push(`          return d.transact(dtx => dtx.${storeGetByKeyMethod(de)}(keys));`);
    lines.push('        },');
    for (const idx of de.indexes) {
      lines.push(`        async ${storeFindMethod(de, idx.name, prefix)}(query) {`);
      lines.push(`          const d = ${depProp}; if (!d) return [];`);
      lines.push(`          return d.transact(dtx => dtx.${storeFindMethod(de, idx.name)}(query));`);
      lines.push('        },');
    }
    lines.push(`        async ${storeListAllMethod(de, prefix)}() {`);
    lines.push(`          const d = ${depProp}; if (!d) return [];`);
    lines.push(`          return d.transact(dtx => dtx.${storeListAllMethod(de)}());`);
    lines.push('        },');
    for (const ac of de.acyclics) {
      lines.push(`        async ${storeTerminalMethod(de, ac.field, prefix)}(keys, maxHops) {`);
      lines.push(`          const d = ${depProp}; if (!d) return keys.map(k => ({ start: k, terminal: null }));`);
      lines.push(`          return d.transact(dtx => dtx.${storeTerminalMethod(de, ac.field)}(keys, maxHops));`);
      lines.push('        },');
    }
  }

  for (const e of plan.entities) {
    const kT = storeEntityKeyType(e);
    lines.push(`        async ${storeGetByKeyMethod(e)}(keys) {`);
    lines.push(`          const out: ${storeEntityRowType(e)}[] = [];`);
    lines.push(`          const seen = new Set<string>();`);
    lines.push(`          for (const k of keys) {`);
    lines.push(`            const tag = storeKeyTag(k);`);
    lines.push(`            if (seen.has(tag)) continue;`);
    lines.push(`            seen.add(tag);`);
    lines.push(`            const row = tbl_${e.name}.get(tag);`);
    lines.push(`            if (row !== undefined) out.push({ ...row });`);
    lines.push(`          }`);
    lines.push(`          out.sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField}));`);
    lines.push(`          return out;`);
    lines.push('        },');

    for (const idx of e.indexes) {
      lines.push(`        async ${storeFindMethod(e, idx.name)}(query) {`);
      emitStoreIndexFilterLines(lines, e, idx.fields, txPlan.enumOrders, `tbl_${e.name}.values()`, '          ');
      lines.push('        },');
    }

    lines.push(`        async ${storeListAllMethod(e)}() {`);
    lines.push(
      `          return [...tbl_${e.name}.values()].sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField})).map(r => ({ ...r }));`,
    );
    lines.push('        },');

    for (const ac of e.acyclics) {
      lines.push(`        async ${storeTerminalMethod(e, ac.field)}(keys, maxHops) {`);
      lines.push(`          const out: { readonly start: ${kT}; readonly terminal: ${kT} | null }[] = [];`);
      lines.push(`          for (const start of keys) {`);
      lines.push(`            let cur: ${kT} = start;`);
      lines.push(`            const visited = new Set<string>([storeKeyTag(cur)]);`);
      lines.push(`            let resolved: ${kT} | null = null;`);
      lines.push(`            for (let steps = 0; ; steps++) {`);
      lines.push(`              const row = tbl_${e.name}.get(storeKeyTag(cur));`);
      lines.push(`              if (row === undefined) { resolved = null; break; }`);
      lines.push(`              const nxt = row.${ac.field};`);
      lines.push(`              if (nxt === null) { resolved = cur; break; }`);
      lines.push(`              const nxtTag = storeKeyTag(nxt);`);
      lines.push(`              if (steps >= maxHops || visited.has(nxtTag)) { resolved = null; break; }`);
      lines.push(`              visited.add(nxtTag);`);
      lines.push(`              cur = nxt;`);
      lines.push(`            }`);
      lines.push(`            out.push({ start, terminal: resolved });`);
      lines.push(`          }`);
      lines.push(`          return out;`);
      lines.push('        },');
    }
  }

  if (plan.physicalStateFields.length > 0) {
    lines.push('        async readState() { return { ...curState }; },');
  }

  lines.push(
    `        async applyMutationBatch(${plan.entities.length === 0 && plan.physicalStateFields.length === 0 ? '_batch' : 'batch'}) {`,
  );
  for (const e of plan.entities) {
    lines.push(`          next_${e.name}.clear();`);
    lines.push(`          for (const [k, v] of tbl_${e.name}) next_${e.name}.set(k, { ...v });`);
    lines.push(`          const m_${e.name} = batch.${e.name};`);
    lines.push(`          if (m_${e.name} !== undefined) {`);
    lines.push(`            for (const del of m_${e.name}.deletes) next_${e.name}.delete(storeKeyTag(del.key));`);
    lines.push(`            for (const upd of m_${e.name}.updates) {`);
    lines.push(`              const tag = storeKeyTag(upd.key);`);
    lines.push(`              const cur = next_${e.name}.get(tag);`);
    lines.push(`              if (cur !== undefined) next_${e.name}.set(tag, { ...cur, ...upd.after });`);
    lines.push(`            }`);
    lines.push(`            for (const cr of m_${e.name}.creates) {`);
    lines.push(`              const tag = storeKeyTag(cr.${e.keyField});`);
    lines.push(
      `              if (next_${e.name}.has(tag)) throw new SpecUniqueConstraintError(\`Duplicate primary key for ${e.name}: \${tag}\`);`,
    );
    lines.push(`              next_${e.name}.set(tag, { ...cr });`);
    lines.push(`            }`);
    for (const idx of e.indexes) {
      if (idx.kind !== 'unique') continue;
      const uVar = `seen_${e.name}_${camelIdent(idx.name)}`;
      const tupleExpr = `[${idx.fields.map(f => `r.${f}`).join(', ')}]`;
      lines.push(`            const ${uVar} = new Set<string>();`);
      lines.push(`            for (const r of next_${e.name}.values()) {`);
      lines.push(`              const ut = storeKeyTag(${tupleExpr});`);
      lines.push(
        `              if (${uVar}.has(ut)) throw new SpecUniqueConstraintError(\`Unique constraint violation on ${e.name}.${idx.name}: \${ut}\`);`,
      );
      lines.push(`              ${uVar}.add(ut);`);
      lines.push(`            }`);
    }
    lines.push(`          }`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('          nextState = batch.statePatch !== undefined ? { ...batch.statePatch.after } : { ...curState };');
  }
  emitInMemoryPostConstraints(lines, plan);
  lines.push('          committed = true;');
  lines.push('        },');
  lines.push('      };');
  lines.push(
    '      const _txSym = Symbol.for("canon.activeTxContext");',
    '      const _txGlob = globalThis as Record<symbol, { run<X>(f: () => X): X; enter(): void; exit(): void; isActive(): boolean } | undefined>;',
    '      let _txCtx = _txGlob[_txSym];',
    '      if (_txCtx === undefined) {',
    '        let _als: { getStore(): { depth: number } | undefined; run<X>(s: { depth: number }, f: () => X): X } | undefined;',
    '        try {',
    '          const _bm = (globalThis as { process?: { getBuiltinModule?: (m: string) => unknown } }).process?.getBuiltinModule;',
    '          const _ah = _bm ? (_bm("node:async_hooks") as { AsyncLocalStorage?: new () => { getStore(): { depth: number } | undefined; run<X>(s: { depth: number }, f: () => X): X } }) : undefined;',
    '          if (_ah?.AsyncLocalStorage) _als = new _ah.AsyncLocalStorage();',
    '        } catch { _als = undefined; }',
    '        let _fbDepth = 0;',
    '        _txCtx = {',
    '          run<X>(f: () => X): X {',
    '            if (_als) return _als.run({ depth: (_als.getStore()?.depth ?? 0) + 1 }, f);',
    '            _fbDepth += 1;',
    '            try {',
    '              const _r = f();',
    '              if (_r instanceof Promise) return _r.finally(() => { if (_fbDepth > 0) _fbDepth -= 1; }) as X;',
    '              if (_fbDepth > 0) _fbDepth -= 1;',
    '              return _r;',
    '            } catch (_e) { if (_fbDepth > 0) _fbDepth -= 1; throw _e; }',
    '          },',
    '          enter() { const s = _als?.getStore(); if (s) s.depth += 1; else _fbDepth += 1; },',
    '          exit() { const s = _als?.getStore(); if (s) { if (s.depth > 0) s.depth -= 1; } else if (_fbDepth > 0) _fbDepth -= 1; },',
    '          isActive() { return ((_als?.getStore()?.depth ?? 0) > 0) || _fbDepth > 0; },',
    '        };',
    '        _txGlob[_txSym] = _txCtx;',
    '      }',
    '      const result = await _txCtx.run(() => fn(tx));',
  );
  lines.push('      if (committed) {');
  for (const e of plan.entities) {
    lines.push(`        this._${e.name} = next_${e.name};`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('        this._state = nextState;');
  }
  lines.push('      }');
  lines.push('      return result;');
  lines.push('    } finally {');
  lines.push('      release();');
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  const bodyText = lines.join('\n').trimEnd() + '\n';
  const storeTypesUsed = [...new Set(storeTypes)].filter(sym => new RegExp(`\\b${sym}\\b`).test(bodyText));
  const rtValuesUsed = [...rtNeeds].filter(sym => new RegExp(`\\b${sym}\\b`).test(bodyText));
  const usesRangeBound = /\bRangeBound\b/.test(bodyText);
  const headerLines: string[] = [`// Generated by Canon — ${plan.area.areaName} InMemory StorePort (do not edit).`];
  if (storeTypesUsed.length > 0) {
    headerLines.push(`import type { ${storeTypesUsed.join(', ')} } from ${JSON.stringify(storeImportPath)};`);
  }
  if (rtValuesUsed.length > 0 || usesRangeBound) {
    headerLines.push(
      `import { ${[...rtValuesUsed, ...(usesRangeBound ? ['type RangeBound'] : [])].join(', ')} } from ${JSON.stringify(runtimeImportPath)};`,
    );
  }
  headerLines.push(...bodyLines);
  return headerLines.join('\n') + '\n' + bodyText;
}
