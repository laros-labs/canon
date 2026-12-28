/**
 * Track 4B `<area>.adapter-hooks.canon.ts` emitter generated from UNSTRIPPED IR.
 *
 * Emits:
 * - `<Entity>GhostFields`, `<Entity>OracleRow` (entity refs typed as `EntityHandle<Kind>`)
 * - `<Area>StateGhostFields`, `<Area>OracleStateRow`
 * - `<Area>RawRows`, `<Area>OracleState`, `<Area>HandleBijection`
 * - Conditional `<Area>GhostWitnesses` (REQUIRED when >= 1 ghost field, OMITTED when 0)
 * - `create<Area>SpecAdapter(hooks)` preserving incoming `EntityHandle <-> EntityKey`
 *   bijection across `hydrate() -> project()`, recursively translating FKs across all
 *   container types, with topological FK + 2-phase null-then-link `hydrate()`.
 */

import { unwrapType } from '../../../core/types.ts';
import { adapterRequiresGhostWitness } from '../canon_typescript.rules.canon.ts';
import { emitHandleKeyMapExpr, oracleTypeToTS, type OracleMapNeeds } from './store-adapter-hooks-map.ts';
import { storeEntityKeyType, storeEntityRowType, type StoreAreaPlan, type StoreEntityPlan } from './store-types.ts';

function topoSortLocalEntities(entities: readonly StoreEntityPlan[]): readonly StoreEntityPlan[] {
  const byName = new Map(entities.map(e => [e.name, e] as const));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: StoreEntityPlan[] = [];
  const visit = (e: StoreEntityPlan): void => {
    if (visited.has(e.name) || visiting.has(e.name)) return;
    visiting.add(e.name);
    for (const f of e.physicalFields) {
      let ft = unwrapType(f.sem.type);
      if (ft.kind === 'option') ft = unwrapType(ft.elem);
      if (ft.kind === 'entity' && ft.area === e.area && ft.name !== e.name) {
        const target = byName.get(ft.name);
        if (target !== undefined) visit(target);
      }
    }
    visiting.delete(e.name);
    visited.add(e.name);
    ordered.push(e);
  };
  for (const e of entities) visit(e);
  return ordered;
}

export function emitAdapterHooksFile(plan: StoreAreaPlan, storeImportPath: string, runtimeImportPath: string): string {
  const needs: OracleMapNeeds = {
    storeTypeImports: new Set<string>([`${plan.pascal}StorePort`]),
    usesCanonOption: false,
    usesCanonResult: false,
    usesCanonInterval: false,
    usesBoxedOptRuntime: false,
    usesResultRuntime: false,
  };
  if (plan.physicalStateFields.length > 0) needs.storeTypeImports.add(`${plan.pascal}StateRow`);
  for (const e of plan.entities) {
    needs.storeTypeImports.add(storeEntityKeyType(e));
    needs.storeTypeImports.add(storeEntityRowType(e));
  }

  const bodyLines: string[] = [];
  bodyLines.push('export type EntityHandle<Kind extends string = string> = `${Kind}#${number}`;', '');

  for (const e of plan.entities) {
    if (e.ghostFields.length > 0) {
      bodyLines.push(`export interface ${e.pascal}GhostFields {`);
      for (const gf of e.ghostFields) {
        bodyLines.push(`  readonly ${gf.name}: ${oracleTypeToTS(gf.sem.type, plan, needs)};`);
      }
      bodyLines.push('}');
    }
    bodyLines.push(`export interface ${e.pascal}OracleRow {`);
    for (const f of e.allFields) {
      bodyLines.push(`  readonly ${f.name}: ${oracleTypeToTS(f.sem.type, plan, needs)};`);
    }
    bodyLines.push('}');
  }
  if (plan.entities.length > 0) bodyLines.push('');

  if (plan.allStateFields.length > 0) {
    if (plan.ghostStateFields.length > 0) {
      bodyLines.push(`export interface ${plan.pascal}StateGhostFields {`);
      for (const gf of plan.ghostStateFields) {
        bodyLines.push(`  readonly ${gf.name}: ${oracleTypeToTS(gf.type, plan, needs)};`);
      }
      bodyLines.push('}');
    }
    bodyLines.push(`export interface ${plan.pascal}OracleStateRow {`);
    for (const sf of plan.allStateFields) {
      bodyLines.push(`  readonly ${sf.name}: ${oracleTypeToTS(sf.type, plan, needs)};`);
    }
    bodyLines.push('}', '');
  }

  bodyLines.push(`export interface ${plan.pascal}RawRows {`);
  bodyLines.push('  readonly entities: {');
  for (const e of plan.entities) {
    bodyLines.push(`    readonly ${e.name}: readonly ${storeEntityRowType(e)}[];`);
  }
  bodyLines.push('  };');
  if (plan.physicalStateFields.length > 0) {
    bodyLines.push(`  readonly state: ${plan.pascal}StateRow;`);
  }
  bodyLines.push('}', '');

  bodyLines.push(`export interface ${plan.pascal}OracleState {`);
  bodyLines.push('  readonly entities: {');
  for (const e of plan.entities) {
    bodyLines.push(`    readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>;`);
  }
  bodyLines.push('  };');
  if (plan.allStateFields.length > 0) {
    bodyLines.push(`  readonly state: ${plan.pascal}OracleStateRow;`);
  }
  bodyLines.push('}', '');

  bodyLines.push(`export interface ${plan.pascal}HandleBijection {`);
  bodyLines.push('  readonly keyToHandle: {');
  for (const e of plan.entities) {
    bodyLines.push(`    readonly ${e.name}: ReadonlyMap<string, EntityHandle<${JSON.stringify(e.name)}>>;`);
  }
  bodyLines.push('  };');
  bodyLines.push('  readonly handleToKey: {');
  for (const e of plan.entities) {
    bodyLines.push(`    readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${storeEntityKeyType(e)}>;`);
  }
  bodyLines.push('  };');
  bodyLines.push('}', '');

  if (plan.hasGhostFields) {
    bodyLines.push(`export interface ${plan.pascal}GhostWitnesses<RawTxAudit = unknown> {`);
    for (const e of plan.entities) {
      if (e.ghostFields.length === 0) continue;
      bodyLines.push(`  read${e.pascal}Ghost(row: ${storeEntityRowType(e)}, audit?: RawTxAudit): Promise<${e.pascal}GhostFields>;`);
    }
    if (plan.ghostStateFields.length > 0) {
      if (plan.physicalStateFields.length > 0) {
        bodyLines.push(`  readStateGhost(state: ${plan.pascal}StateRow, audit?: RawTxAudit): Promise<${plan.pascal}StateGhostFields>;`);
      } else {
        bodyLines.push(`  readStateGhost(audit?: RawTxAudit): Promise<${plan.pascal}StateGhostFields>;`);
      }
    }
    bodyLines.push(`  seedGhostWitness?(entity: string, key: unknown, ghost: unknown): Promise<void>;`);
    bodyLines.push('}', '');
  }

  const needsGhostWitness = adapterRequiresGhostWitness(
    plan.entities.some(e => e.ghostFields.length > 0),
    plan.ghostStateFields.length > 0,
  );
  const auditTParam = plan.hasGhostFields ? '<RawTxAudit = unknown>' : '';
  const auditTArg = plan.hasGhostFields ? '<RawTxAudit>' : '';
  const projectSig = plan.hasGhostFields ? 'audit?: RawTxAudit' : '';

  bodyLines.push(`export interface ${plan.pascal}AdapterHooks${auditTParam} {`);
  bodyLines.push(`  readonly store: ${plan.pascal}StorePort;`);
  bodyLines.push(`  inspectPhysicalRows(): Promise<${plan.pascal}RawRows>;`);
  bodyLines.push(`  hydrateRows(rows: ${plan.pascal}RawRows): Promise<void>;`);
  if (needsGhostWitness) {
    bodyLines.push(`  readonly ghostWitnesses: ${plan.pascal}GhostWitnesses<RawTxAudit>;`);
  }
  bodyLines.push('}', '');

  const topo = topoSortLocalEntities(plan.entities);
  const selfFkEntities = topo.filter(e => e.acyclics.length > 0);

  bodyLines.push(`export interface ${plan.pascal}SpecAdapter${auditTParam} {`);
  bodyLines.push(`  readonly store: ${plan.pascal}StorePort;`);
  bodyLines.push(`  hydrate(oracle: ${plan.pascal}OracleState): Promise<${plan.pascal}HandleBijection>;`);
  bodyLines.push(
    `  project(${projectSig}): Promise<{ readonly state: ${plan.pascal}OracleState; readonly bijection: ${plan.pascal}HandleBijection }>;`,
  );
  bodyLines.push('}', '');

  if (selfFkEntities.length > 0) {
    bodyLines.push(
      `function _sortParentFirst<T>(rows: readonly T[], keyOf: (r: T) => unknown, parentsOf: (r: T) => readonly unknown[]): readonly T[] {`,
    );
    bodyLines.push('  const byKey = new Map<string, T>();');
    bodyLines.push('  for (const r of rows) byKey.set(storeKeyTag(keyOf(r)), r);');
    bodyLines.push('  const visited = new Set<string>();');
    bodyLines.push('  const visiting = new Set<string>();');
    bodyLines.push('  const out: T[] = [];');
    bodyLines.push('  const visit = (r: T): void => {');
    bodyLines.push('    const t = storeKeyTag(keyOf(r));');
    bodyLines.push('    if (visited.has(t) || visiting.has(t)) return;');
    bodyLines.push('    visiting.add(t);');
    bodyLines.push('    for (const p of parentsOf(r)) {');
    bodyLines.push('      if (p === null || p === undefined) continue;');
    bodyLines.push('      const pr = byKey.get(storeKeyTag(p));');
    bodyLines.push('      if (pr !== undefined) visit(pr);');
    bodyLines.push('    }');
    bodyLines.push('    visiting.delete(t);');
    bodyLines.push('    visited.add(t);');
    bodyLines.push('    out.push(r);');
    bodyLines.push('  };');
    bodyLines.push('  for (const r of rows) visit(r);');
    bodyLines.push('  return out;');
    bodyLines.push('}', '');
  }

  bodyLines.push(
    `export function create${plan.pascal}SpecAdapter${auditTParam}(hooks: ${plan.pascal}AdapterHooks${auditTArg}): ${plan.pascal}SpecAdapter${auditTArg} {`,
  );
  bodyLines.push('  let _k2h = {');
  for (const e of plan.entities) {
    bodyLines.push(`    ${e.name}: new Map<string, EntityHandle<${JSON.stringify(e.name)}>>(),`);
  }
  bodyLines.push('  };');
  bodyLines.push('  let _h2k = {');
  for (const e of plan.entities) {
    bodyLines.push(`    ${e.name}: new Map<EntityHandle<${JSON.stringify(e.name)}>, ${storeEntityKeyType(e)}>(),`);
  }
  bodyLines.push('  };');
  bodyLines.push(`  const _snapshotBijection = (): ${plan.pascal}HandleBijection => ({`);
  bodyLines.push(`    keyToHandle: { ${plan.entities.map(e => `${e.name}: new Map(_k2h.${e.name})`).join(', ')} },`);
  bodyLines.push(`    handleToKey: { ${plan.entities.map(e => `${e.name}: new Map(_h2k.${e.name})`).join(', ')} },`);
  bodyLines.push('  });');
  bodyLines.push('  return {');
  bodyLines.push('    store: hooks.store,');
  bodyLines.push(`    async hydrate(${plan.entities.length === 0 && plan.allStateFields.length === 0 ? '_oracle' : 'oracle'}) {`);
  bodyLines.push('      const k2h = {');
  for (const e of plan.entities) {
    bodyLines.push(`        ${e.name}: new Map<string, EntityHandle<${JSON.stringify(e.name)}>>(),`);
  }
  bodyLines.push('      };');
  bodyLines.push('      const h2k = {');
  for (const e of plan.entities) {
    bodyLines.push(`        ${e.name}: new Map<EntityHandle<${JSON.stringify(e.name)}>, ${storeEntityKeyType(e)}>(),`);
  }
  bodyLines.push('      };');
  for (const e of topo) {
    bodyLines.push(
      `      const entries_${e.name} = [...oracle.entities.${e.name}.entries()].sort((a, b) => compareStoreValues(a[1].${e.keyField}, b[1].${e.keyField}));`,
    );
    bodyLines.push(`      for (const [_h, _orow] of entries_${e.name}) {`);
    bodyLines.push(`        k2h.${e.name}.set(storeKeyTag(_orow.${e.keyField}), _h);`);
    bodyLines.push(`        h2k.${e.name}.set(_h, _orow.${e.keyField});`);
    bodyLines.push('      }');
  }
  bodyLines.push('      _k2h = k2h;');
  bodyLines.push('      _h2k = h2k;');
  for (const e of topo) {
    const mappedFields = e.physicalFields.map(f => {
      const m = emitHandleKeyMapExpr(`r.${f.name}`, f.sem.type, plan, 'handleToKey', 'h2k', needs);
      return `${f.name}: ${m}`;
    });
    bodyLines.push(
      `      const full_${e.name}: ${storeEntityRowType(e)}[] = entries_${e.name}.map(([, r]) => ({ ${mappedFields.join(', ')} }));`,
    );
  }
  if (plan.physicalStateFields.length > 0) {
    const mappedState = plan.physicalStateFields.map(sf => {
      const m = emitHandleKeyMapExpr(`oracle.state.${sf.name}`, sf.type, plan, 'handleToKey', 'h2k', needs);
      return `${sf.name}: ${m}`;
    });
    bodyLines.push(`      const physState: ${plan.pascal}StateRow = { ${mappedState.join(', ')} };`);
  }
  if (selfFkEntities.length > 0) {
    for (const e of topo) {
      if (e.acyclics.length === 0) {
        bodyLines.push(`      const phase1_${e.name} = full_${e.name};`);
      } else {
        const nullOverrides = e.acyclics.map(a => `${a.field}: null`).join(', ');
        bodyLines.push(`      const phase1_${e.name}: ${storeEntityRowType(e)}[] = full_${e.name}.map(r => ({ ...r, ${nullOverrides} }));`);
      }
    }
    bodyLines.push(`      const phase1Rows: ${plan.pascal}RawRows = {`);
    bodyLines.push(`        entities: { ${topo.map(e => `${e.name}: phase1_${e.name}`).join(', ')} },`);
    if (plan.physicalStateFields.length > 0) bodyLines.push('        state: physState,');
    bodyLines.push('      };');
    bodyLines.push('      await hooks.hydrateRows(phase1Rows);');
    for (const e of selfFkEntities) {
      const parentsArr = `[${e.acyclics.map(a => `r.${a.field}`).join(', ')}]`;
      bodyLines.push(
        `      const needsPhase2_${e.name} = full_${e.name}.some(r => ${e.acyclics.map(a => `r.${a.field} !== null`).join(' || ')});`,
      );
      bodyLines.push(`      const phase2_${e.name} = _sortParentFirst(full_${e.name}, r => r.${e.keyField}, r => ${parentsArr});`);
    }
    bodyLines.push(`      if (${selfFkEntities.map(e => `needsPhase2_${e.name}`).join(' || ')}) {`);
    bodyLines.push('        await hooks.hydrateRows({');
    bodyLines.push(
      `          entities: { ${topo.map(e => `${e.name}: ${e.acyclics.length > 0 ? `phase2_${e.name}` : `full_${e.name}`}`).join(', ')} },`,
    );
    if (plan.physicalStateFields.length > 0) bodyLines.push('          state: physState,');
    bodyLines.push('        });');
    bodyLines.push('      }');
  } else {
    bodyLines.push(`      const phase1Rows: ${plan.pascal}RawRows = {`);
    bodyLines.push(`        entities: { ${topo.map(e => `${e.name}: full_${e.name}`).join(', ')} },`);
    if (plan.physicalStateFields.length > 0) bodyLines.push('        state: physState,');
    bodyLines.push('      };');
    bodyLines.push('      await hooks.hydrateRows(phase1Rows);');
  }
  if (plan.hasGhostFields) {
    bodyLines.push('      if (hooks.ghostWitnesses.seedGhostWitness !== undefined) {');
    for (const e of topo) {
      if (e.ghostFields.length === 0) continue;
      bodyLines.push(`        for (const [, r] of entries_${e.name}) {`);
      bodyLines.push(
        `          await hooks.ghostWitnesses.seedGhostWitness(${JSON.stringify(e.name)}, r.${e.keyField}, { ${e.ghostFields.map(gf => `${gf.name}: r.${gf.name}`).join(', ')} });`,
      );
      bodyLines.push('        }');
    }
    if (plan.ghostStateFields.length > 0) {
      bodyLines.push(
        `        await hooks.ghostWitnesses.seedGhostWitness("__state__", "__state__", { ${plan.ghostStateFields.map(gf => `${gf.name}: oracle.state.${gf.name}`).join(', ')} });`,
      );
    }
    bodyLines.push('      }');
  }
  bodyLines.push('      return _snapshotBijection();');
  bodyLines.push('    },');

  const projectBodyStart = bodyLines.length;
  bodyLines.push('      const raw = await hooks.inspectPhysicalRows();');
  bodyLines.push('      const k2h = {');
  for (const e of plan.entities) {
    bodyLines.push(`        ${e.name}: new Map(_k2h.${e.name}),`);
  }
  bodyLines.push('      };');
  bodyLines.push('      const h2k = {');
  for (const e of plan.entities) {
    bodyLines.push(`        ${e.name}: new Map(_h2k.${e.name}),`);
  }
  bodyLines.push('      };');
  for (const e of plan.entities) {
    bodyLines.push(
      `      const sorted_${e.name} = [...raw.entities.${e.name}].sort((a, b) => compareStoreValues(a.${e.keyField}, b.${e.keyField}));`,
    );
    bodyLines.push(`      let _nextId_${e.name} = k2h.${e.name}.size + 1;`);
    bodyLines.push(`      for (const row of sorted_${e.name}) {`);
    bodyLines.push(`        const kt = storeKeyTag(row.${e.keyField});`);
    bodyLines.push(`        if (!k2h.${e.name}.has(kt)) {`);
    bodyLines.push(`          let cand = \`${e.name}#\${_nextId_${e.name}++}\` as EntityHandle<${JSON.stringify(e.name)}>;`);
    bodyLines.push(
      `          while (h2k.${e.name}.has(cand)) cand = \`${e.name}#\${_nextId_${e.name}++}\` as EntityHandle<${JSON.stringify(e.name)}>;`,
    );
    bodyLines.push(`          k2h.${e.name}.set(kt, cand);`);
    bodyLines.push(`          h2k.${e.name}.set(cand, row.${e.keyField});`);
    bodyLines.push('        }');
    bodyLines.push('      }');
  }
  bodyLines.push('      _k2h = k2h;');
  bodyLines.push('      _h2k = h2k;');
  for (const e of plan.entities) {
    bodyLines.push(`      const ent_${e.name} = new Map<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>();`);
    bodyLines.push(`      for (const row of sorted_${e.name}) {`);
    bodyLines.push(`        const h = k2h.${e.name}.get(storeKeyTag(row.${e.keyField}))!;`);
    const projFields = e.physicalFields.map(f => {
      const m = emitHandleKeyMapExpr(`row.${f.name}`, f.sem.type, plan, 'keyToHandle', 'k2h', needs);
      return `${f.name}: ${m}`;
    });
    if (e.ghostFields.length > 0) {
      bodyLines.push(`        const ghost = await hooks.ghostWitnesses.read${e.pascal}Ghost(row, audit);`);
      bodyLines.push(`        ent_${e.name}.set(h, { ${projFields.join(', ')}, ...ghost });`);
    } else {
      bodyLines.push(`        ent_${e.name}.set(h, { ${projFields.join(', ')} });`);
    }
    bodyLines.push('      }');
  }
  if (plan.allStateFields.length > 0) {
    const projStateFields = plan.physicalStateFields.map(sf => {
      const m = emitHandleKeyMapExpr(`raw.state.${sf.name}`, sf.type, plan, 'keyToHandle', 'k2h', needs);
      return `${sf.name}: ${m}`;
    });
    if (plan.ghostStateFields.length > 0) {
      if (plan.physicalStateFields.length > 0) {
        bodyLines.push('      const stateGhost = await hooks.ghostWitnesses.readStateGhost(raw.state, audit);');
        bodyLines.push(`      const oracleState: ${plan.pascal}OracleStateRow = { ${projStateFields.join(', ')}, ...stateGhost };`);
      } else {
        bodyLines.push(`      const oracleState: ${plan.pascal}OracleStateRow = await hooks.ghostWitnesses.readStateGhost(audit);`);
      }
    } else {
      bodyLines.push(`      const oracleState: ${plan.pascal}OracleStateRow = { ${projStateFields.join(', ')} };`);
    }
  }
  bodyLines.push('      return {');
  bodyLines.push('        state: {');
  bodyLines.push(`          entities: { ${plan.entities.map(e => `${e.name}: ent_${e.name}`).join(', ')} },`);
  if (plan.allStateFields.length > 0) bodyLines.push('          state: oracleState,');
  bodyLines.push('        },');
  bodyLines.push('        bijection: _snapshotBijection(),');
  bodyLines.push('      };');
  const projectBodyText = bodyLines.slice(projectBodyStart).join('\n');
  const projectParam = plan.hasGhostFields ? (/\baudit\b/.test(projectBodyText) ? 'audit' : '_audit') : '';
  bodyLines.splice(projectBodyStart, 0, `    async project(${projectParam}) {`);
  bodyLines.push('    },');
  bodyLines.push('  };');
  bodyLines.push('}');

  const bodyText = bodyLines.join('\n').trimEnd() + '\n';
  const hasBody = (sym: string): boolean => new RegExp(`\\b${sym}\\b`).test(bodyText);
  const storeTypeImportsUsed = [...needs.storeTypeImports].filter(hasBody);
  const rtValueImports = ['compareStoreValues', 'storeKeyTag', 'canonSome', 'canonNone', 'ok', 'err'].filter(sym =>
    sym === 'ok' || sym === 'err' || sym === 'canonSome' || sym === 'canonNone'
      ? new RegExp(`\\b${sym}\\(`).test(bodyText)
      : hasBody(sym),
  );
  const rtTypeImports = ['CanonOption', 'CanonResult', 'CanonInterval', 'CanonDecimal'].filter(
    sym => (sym !== 'CanonDecimal' || (plan.usesDecimal && plan.decimalRuntime !== 'metior')) && hasBody(sym),
  );

  const headerLines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} Adapter Hooks & Oracle Projection (Track 4B, do not edit).`,
    ...(storeTypeImportsUsed.length > 0
      ? [`import type { ${storeTypeImportsUsed.join(', ')} } from ${JSON.stringify(storeImportPath)};`]
      : []),
    ...(rtValueImports.length > 0 || rtTypeImports.length > 0
      ? [
          `import { ${[...rtValueImports, ...rtTypeImports.map(t => `type ${t}`)].join(', ')} } from ${JSON.stringify(runtimeImportPath)};`,
        ]
      : []),
  ];
  if (plan.usesDecimal && plan.decimalRuntime === 'metior' && hasBody('Dec')) {
    headerLines.push("import type { Dec } from '@laros/metior/decimal';");
  }
  headerLines.push('');
  return headerLines.join('\n') + bodyText;
}
