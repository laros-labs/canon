/**
 * Zero-dependency `<area>.inmemory.canon.ts` emitter for Canon's TypeScript
 * StorePort codegen (`ts-store`).
 */

import type { ProgramEnv } from '../../../core/env.ts';
import { formatDecimal } from '../../../core/eval/decimal.ts';
import { evalIrExpr } from '../../../core/eval/ir-exec.ts';
import type { CanonValue } from '../../../core/eval/values.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { enumOrdinalConstForType, collectStoreEnumOrdinals, storeCmpCallExpr, storeCmpFnExpr } from './store-combinators-emit.ts';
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
  type StoreEntityPlan,
} from './store-types.ts';

function emitCanonValueToTs(
  val: CanonValue,
  semType: SemType,
  plan: StoreAreaPlan,
  usesBigInt: boolean,
  rtNeeds: Set<string>,
): string {
  const u = unwrapType(semType);
  const rec = (v: CanonValue, t: SemType): string => emitCanonValueToTs(v, t, plan, usesBigInt, rtNeeds);
  switch (val.kind) {
    case 'unit': return 'undefined';
    case 'bool': return val.value ? 'true' : 'false';
    case 'int': return usesBigInt ? `${val.value}n` : `${Number(val.value)}`;
    case 'timestamp':
    case 'duration': return usesBigInt ? `${val.ticks}n` : `${Number(val.ticks)}`;
    case 'decimal':
      if (plan.decimalRuntime === 'metior') {
        rtNeeds.add('parseCanonDecimalLiteral');
        return `parseCanonDecimalLiteral(${JSON.stringify(formatDecimal(val))})`;
      }
      rtNeeds.add('makeCanonDecimal');
      return `makeCanonDecimal(${val.mantissa === 0n ? '0n' : `${val.mantissa}n`}, ${val.scale})`;
    case 'string': return JSON.stringify(val.value);
    case 'enum':
    case 'lattice': return `(${JSON.stringify(val.member)} as const)`;
    case 'option': {
      const elemT: SemType = u.kind === 'option' ? u.elem : { kind: 'unit' };
      if (u.kind === 'option' && needsBoxedOption(elemT)) {
        if (val.value === null) { rtNeeds.add('canonNone'); return 'canonNone()'; }
        rtNeeds.add('canonSome');
        return `canonSome(${rec(val.value, elemT)})`;
      }
      return val.value === null ? 'null' : rec(val.value, elemT);
    }
    case 'result': {
      if (val.ok) { rtNeeds.add('ok'); return `ok(${rec(val.value, u.kind === 'result' ? u.ok : { kind: 'unit' })})`; }
      rtNeeds.add('err');
      return `err(${rec(val.value, u.kind === 'result' ? u.err : { kind: 'unit' })})`;
    }
    case 'list': {
      const elT: SemType = u.kind === 'list' ? u.elem : { kind: 'unit' };
      return `[${val.elements.map(el => rec(el, elT)).join(', ')}]`;
    }
    case 'tuple':
      return `([${val.elements.map((el, i) => rec(el, u.kind === 'tuple' ? (u.elems[i] ?? { kind: 'unit' }) : { kind: 'unit' })).join(', ')}] as const)`;
    case 'set': {
      rtNeeds.add('dedupSortBy');
      const elT: SemType = u.kind === 'set' ? u.elem : { kind: 'unit' };
      const cmp = u.kind === 'set' ? storeCmpFnExpr(elT, plan) : 'compareStoreValues';
      return `dedupSortBy([${val.elements.map(el => rec(el, elT)).join(', ')}], _x => _x, ${cmp})`;
    }
    case 'map': {
      const kT: SemType = u.kind === 'map' ? u.key : { kind: 'unit' };
      const vT: SemType = u.kind === 'map' ? u.value : { kind: 'unit' };
      const entries = val.entries.map(e => `[${rec(e.key, kT)}, ${rec(e.value, vT)}] as const`).join(', ');
      return `[${entries}].sort((_a, _b) => ${storeCmpCallExpr(kT, '_a[0]', '_b[0]', plan)})`;
    }
    case 'record': {
      const fields = val.fields.map(f => `${f.name}: ${rec(f.value, u.kind === 'record' ? (u.fields.get(f.name) ?? { kind: 'unit' }) : { kind: 'unit' })}`);
      return `{ ${fields.join(', ')} }`;
    }
    case 'interval': {
      const elT: SemType = u.kind === 'interval' ? u.elem : { kind: 'unit' };
      return `{ start: ${rec(val.start, elT)}, end: ${rec(val.end, elT)} }`;
    }
    case 'union': {
      if (u.kind === 'union') {
        const nf = u.namedVariants?.get(val.variant);
        if (nf !== undefined) {
          const props = [`kind: ${JSON.stringify(val.variant)} as const`, ...nf.map((f, i) => `${f.name}: ${rec(val.args[i]!, f.type)}`)];
          return `{ ${props.join(', ')} }`;
        }
        const argTs = u.variants.get(val.variant) ?? [];
        if (val.args.length === 0) return `{ kind: ${JSON.stringify(val.variant)} as const }`;
        const args = val.args.map((a, i) => rec(a, argTs[i] ?? { kind: 'unit' }));
        return `{ kind: ${JSON.stringify(val.variant)} as const, args: [${args.join(', ')}] as const }`;
      }
      if (val.args.length === 0) return `{ kind: ${JSON.stringify(val.variant)} as const }`;
      return `{ kind: ${JSON.stringify(val.variant)} as const, args: [${val.args.map(a => rec(a, { kind: 'unit' })).join(', ')}] as const }`;
    }
    default:
      throw new Error(`Unsupported evaluated state value kind "${val.kind}" in TS StorePort codegen`);
  }
}

function emitIndexMatcherBody(lines: string[], e: StoreEntityPlan, idxName: string, fields: readonly string[], isUnique: boolean, plan: StoreAreaPlan): void {
  void isUnique;
  lines.push(`        const out: ${storeEntityRowType(e)}[] = [];`);
  lines.push(`        const p = Number(query.prefix);`);
  lines.push(`        for (const row of table.values()) {`);
  lines.push(`          let ok = true;`);
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const prop = JSON.stringify(f);
    const fSem = e.sem.fields.get(f)?.type;
    const ordConst = fSem !== undefined ? enumOrdinalConstForType(fSem, plan) : undefined;
    const rangeCmpArg = ordConst !== undefined ? `, (_a, _b) => (${ordConst}[_a as string] ?? 0) - (${ordConst}[_b as string] ?? 0)` : '';
    lines.push(`          if (ok && p > ${i + 1}) {`);
    lines.push(`            const qv = (${prop} in query ? (query as { readonly ${f}?: unknown }).${f} : undefined);`);
    lines.push(`            if (!storeValuesEqual(row.${f}, qv)) ok = false;`);
    lines.push(`          }`);
    lines.push(`          if (ok && p === ${i + 1}) {`);
    lines.push(`            const rv = row.${f};`);
    lines.push(`            if ("in" in query && query.in !== undefined) {`);
    lines.push(`              if (!query.in.some(a => storeValuesEqual(rv, a))) ok = false;`);
    lines.push(`            } else if ("range" in query && query.range !== undefined) {`);
    lines.push(`              if (!matchesRangeBound(rv, query.range as RangeBound<unknown>${rangeCmpArg})) ok = false;`);
    lines.push(`            } else if (${prop} in query) {`);
    lines.push(`              const qv = (query as { readonly ${f}?: unknown }).${f};`);
    lines.push(`              if (!storeValuesEqual(rv, qv)) ok = false;`);
    lines.push(`            }`);
    lines.push(`          }`);
  }
  lines.push(`          if (ok) out.push(row);`);
  lines.push(`        }`);
  lines.push(`        out.sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField}));`);
  lines.push(`        return out;`);
  void idxName;
}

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

  const rtNeeds = new Set<string>(['SpecUniqueConstraintError', 'compareStoreValues', 'matchesRangeBound', 'storeKeyTag', 'storeValuesEqual']);
  const usesBigInt = storeIntUsesBigInt(plan.area.areaName, undefined, plan.cfg);
  let defaultStateFields: string[] | null = null;
  if (plan.physicalStateFields.length > 0) {
    const initRtNeeds = new Set<string>();
    try {
      defaultStateFields = plan.physicalStateFields.map(sf => {
        const val = evalIrExpr(sf.init, new Map(), plan.irArea, plan.area, program, undefined, 0, undefined, sf.type);
        return `    ${sf.name}: ${emitCanonValueToTs(val, sf.type, plan, usesBigInt, initRtNeeds)},`;
      });
      for (const n of initRtNeeds) rtNeeds.add(n);
    } catch {
      defaultStateFields = null;
    }
  }
  const lines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} InMemory StorePort (do not edit).`,
    `import type { ${storeTypes.join(', ')} } from ${JSON.stringify(storeImportPath)};`,
    `import { ${[...rtNeeds].join(', ')}, type RangeBound } from ${JSON.stringify(runtimeImportPath)};`,
  ];
  const ordConsts = collectStoreEnumOrdinals(plan).map(o => o.constName);
  if (ordConsts.length > 0) {
    lines.push(`import { ${ordConsts.join(', ')} } from ${JSON.stringify(storeImportPath)};`);
  }
  for (const depArea of plan.depAreas) {
    const depPath = depInMemoryImports.get(depArea);
    if (depPath !== undefined) {
      lines.push(`import type { InMemory${pascalIdent(depArea)}StorePort } from ${JSON.stringify(depPath)};`);
    }
  }
  lines.push('');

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
      lines.push('  throw new Error("Default state requires explicit initialState");');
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
  lines.push('  private _mutex: Promise<void> = Promise.resolve();');
  lines.push('');

  const ctorArgs: string[] = [];
  if (plan.physicalStateFields.length > 0) ctorArgs.push(`initialState: ${plan.pascal}StateRow = _default${plan.pascal}State()`);
  if (plan.depAreas.length > 0) ctorArgs.push(`deps: InMemory${plan.pascal}Deps = {}`);
  lines.push(`  constructor(${ctorArgs.join(', ')}) {`);
  if (plan.physicalStateFields.length > 0) lines.push('    this._state = { ...initialState };');
  if (plan.depAreas.length > 0) lines.push('    this._deps = deps;');
  lines.push('  }', '');

  lines.push(`  snapshot(): ${snapName} {`);
  lines.push('    return {');
  for (const e of plan.entities) {
    lines.push(`      ${e.name}: [...this._${e.name}.values()].sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField})).map(r => ({ ...r })),`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('      state: { ...this._state },');
  }
  lines.push('    };');
  lines.push('  }', '');

  lines.push(`  restore(snap: ${snapName}): void {`);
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
      lines.push(`          const table = tbl_${e.name};`);
      emitIndexMatcherBody(lines, e, idx.name, idx.fields, idx.kind === 'unique', plan);
      lines.push('        },');
    }

    lines.push(`        async ${storeListAllMethod(e)}() {`);
    lines.push(`          return [...tbl_${e.name}.values()].sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField})).map(r => ({ ...r }));`);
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

  lines.push(`        async applyMutationBatch(batch) {`);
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
    lines.push(`              if (next_${e.name}.has(tag)) throw new SpecUniqueConstraintError(\`Duplicate primary key for ${e.name}: \${tag}\`);`);
    lines.push(`              next_${e.name}.set(tag, { ...cr });`);
    lines.push(`            }`);
    for (const idx of e.indexes) {
      if (idx.kind !== 'unique') continue;
      const uVar = `seen_${e.name}_${camelIdent(idx.name)}`;
      const tupleExpr = `[${idx.fields.map(f => `r.${f}`).join(', ')}]`;
      lines.push(`            const ${uVar} = new Set<string>();`);
      lines.push(`            for (const r of next_${e.name}.values()) {`);
      lines.push(`              const ut = storeKeyTag(${tupleExpr});`);
      lines.push(`              if (${uVar}.has(ut)) throw new SpecUniqueConstraintError(\`Unique constraint violation on ${e.name}.${idx.name}: \${ut}\`);`);
      lines.push(`              ${uVar}.add(ut);`);
      lines.push(`            }`);
    }
    lines.push(`          }`);
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push('          nextState = batch.statePatch !== undefined ? { ...batch.statePatch.after } : { ...curState };');
  }
  lines.push('          committed = true;');
  lines.push('        },');
  lines.push('      };');
  lines.push('      const result = await fn(tx);');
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
  return lines.join('\n').trimEnd() + '\n';
}
