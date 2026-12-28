/**
 * `<area>.store.canon.ts` declaration emitter extracted from `store-types.ts`.
 */

import type { EntityIndexInfo, SemType } from '../../../core/types.ts';
import { METIOR_TYPE_IMPORT_LINE } from './metior-runtime.ts';
import {
  isOrdFieldType,
  pascalIdent,
  storeEntityKeyType,
  storeEntityRowType,
  storeFindMethod,
  storeGetByKeyMethod,
  storeIndexQueryType,
  storeListAllMethod,
  storeTerminalMethod,
  storeTypeToTS,
  walkNominalSemTypes,
  type StoreAreaPlan,
  type StoreEntityPlan,
} from './store-types.ts';

function collectReferencedAliasTypes(
  plan: StoreAreaPlan,
): readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[] {
  const roots: SemType[] = [];
  for (const e of plan.entities) for (const f of e.physicalFields) roots.push(f.sem.type);
  for (const sf of plan.physicalStateFields) roots.push(sf.type);
  for (const c of [...plan.irArea.actions, ...plan.irArea.queries]) {
    for (const p of c.params) roots.push(p.type);
    roots.push(c.returnType, c.errorType);
  }
  return walkNominalSemTypes(roots, plan.tsNameByKey);
}

function emitIndexQueryTypeLines(lines: string[], e: StoreEntityPlan, idx: EntityIndexInfo, plan: StoreAreaPlan): void {
  const qName = storeIndexQueryType(e, idx.name);
  const branches: string[] = [];
  for (let p = 1; p <= idx.fields.length; p++) {
    const prefixCols = idx.fields.slice(0, p);
    const eqPrefixProps = prefixCols.slice(0, p - 1).map(fn => {
      const ft = storeTypeToTS(e.sem.fields.get(fn)!.type, plan);
      return `readonly ${fn}: ${ft}`;
    });
    const lastName = prefixCols[p - 1]!;
    const lastSem = e.sem.fields.get(lastName)!.type;
    const lastTs = storeTypeToTS(lastSem, plan);
    const base = [`readonly prefix: ${JSON.stringify(String(p))}`, ...eqPrefixProps];
    branches.push(`{ ${[...base, `readonly ${lastName}: ${lastTs}`, 'readonly in?: never', 'readonly range?: never'].join('; ')} }`);
    branches.push(
      `{ ${[...base, `readonly ${lastName}?: never`, `readonly in: readonly (${lastTs})[]`, 'readonly range?: never'].join('; ')} }`,
    );
    if (isOrdFieldType(lastSem)) {
      branches.push(
        `{ ${[...base, `readonly ${lastName}?: never`, 'readonly in?: never', `readonly range: RangeBound<${lastTs}>`].join('; ')} }`,
      );
    }
  }
  lines.push(`export type ${qName} =`);
  for (const br of branches) lines.push(`  | ${br}`);
  lines[lines.length - 1] += ';';
}

export function emitStorePortFile(plan: StoreAreaPlan, runtimeImportPath: string, depImportPaths: ReadonlyMap<string, string>): string {
  const lines: string[] = [];

  for (const depArea of plan.depAreas) {
    const depPath = depImportPaths.get(depArea);
    if (depPath === undefined) continue;
    const prefix = pascalIdent(depArea);
    const imports: string[] = [];
    for (const de of plan.depEntities) {
      if (de.area !== depArea) continue;
      imports.push(`${storeEntityKeyType(de)} as ${storeEntityKeyType(de, prefix)}`);
      imports.push(`${storeEntityRowType(de)} as ${storeEntityRowType(de, prefix)}`);
      for (const idx of de.indexes) {
        imports.push(`${storeIndexQueryType(de, idx.name)} as ${storeIndexQueryType(de, idx.name, prefix)}`);
      }
    }
    if (imports.length > 0) {
      lines.push(`import type { ${imports.join(', ')} } from ${JSON.stringify(depPath)};`);
      const reExports = imports.map(imp => imp.split(' as ')[1]!).filter(Boolean);
      lines.push(`export type { ${reExports.join(', ')} };`);
    }
  }
  lines.push('');

  const refTypes = collectReferencedAliasTypes(plan);
  for (const rt of refTypes) {
    lines.push(`export type ${rt.tsName} = ${storeTypeToTS(rt.sem, plan, plan.area.areaName, true, rt.key)};`);
  }
  if (refTypes.length > 0) lines.push('');

  for (const e of plan.entities) {
    lines.push(`export type ${storeEntityKeyType(e)} = ${storeTypeToTS(e.keyType, plan)};`);
    lines.push(`export interface ${storeEntityRowType(e)} {`);
    for (const f of e.physicalFields) {
      lines.push(`  readonly ${f.name}: ${storeTypeToTS(f.sem.type, plan)};`);
    }
    lines.push('}');
    for (const idx of e.indexes) emitIndexQueryTypeLines(lines, e, idx, plan);
    lines.push('');
  }

  if (plan.physicalStateFields.length > 0) {
    lines.push(`export interface ${plan.pascal}StateRow {`);
    for (const sf of plan.physicalStateFields) {
      lines.push(`  readonly ${sf.name}: ${storeTypeToTS(sf.type, plan)};`);
    }
    lines.push('}', '');
  }

  lines.push(`export interface ${plan.pascal}MutationBatch {`);
  for (const e of plan.entities) {
    const kT = storeEntityKeyType(e);
    const rT = storeEntityRowType(e);
    lines.push(`  readonly ${e.name}?: {`);
    lines.push(`    readonly creates: readonly ${rT}[];`);
    lines.push(
      `    readonly updates: readonly { readonly key: ${kT}; readonly before: ${rT}; readonly patch: Partial<Omit<${rT}, ${JSON.stringify(e.keyField)}>>; readonly after: ${rT} }[];`,
    );
    lines.push(`    readonly deletes: readonly { readonly key: ${kT}; readonly before: ${rT} }[];`);
    lines.push('  };');
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push(`  readonly statePatch?: { readonly before: ${plan.pascal}StateRow; readonly after: ${plan.pascal}StateRow };`);
  }
  lines.push('}', '');

  lines.push(`export interface ${plan.pascal}StoreTx {`);
  for (const de of plan.depEntities) {
    const prefix = pascalIdent(de.area);
    const kT = storeEntityKeyType(de, prefix);
    const rT = storeEntityRowType(de, prefix);
    lines.push(`  ${storeGetByKeyMethod(de, prefix)}(keys: readonly (${kT})[]): Promise<readonly ${rT}[]>;`);
    for (const idx of de.indexes) {
      lines.push(
        `  ${storeFindMethod(de, idx.name, prefix)}(query: ${storeIndexQueryType(de, idx.name, prefix)}): Promise<readonly ${rT}[]>;`,
      );
    }
    lines.push(`  ${storeListAllMethod(de, prefix)}(): Promise<readonly ${rT}[]>;`);
    for (const ac of de.acyclics) {
      lines.push(
        `  ${storeTerminalMethod(de, ac.field, prefix)}(keys: readonly (${kT})[], maxHops: number): Promise<readonly { readonly start: ${kT}; readonly terminal: ${kT} | null }[]>;`,
      );
    }
  }
  for (const e of plan.entities) {
    const kT = storeEntityKeyType(e);
    const rT = storeEntityRowType(e);
    lines.push(`  ${storeGetByKeyMethod(e)}(keys: readonly (${kT})[]): Promise<readonly ${rT}[]>;`);
    for (const idx of e.indexes) {
      lines.push(`  ${storeFindMethod(e, idx.name)}(query: ${storeIndexQueryType(e, idx.name)}): Promise<readonly ${rT}[]>;`);
    }
    lines.push(`  ${storeListAllMethod(e)}(): Promise<readonly ${rT}[]>;`);
    for (const ac of e.acyclics) {
      lines.push(
        `  ${storeTerminalMethod(e, ac.field, e.area === plan.area.areaName ? '' : pascalIdent(e.area))}(keys: readonly (${kT})[], maxHops: number): Promise<readonly { readonly start: ${kT}; readonly terminal: ${kT} | null }[]>;`,
      );
    }
  }
  if (plan.physicalStateFields.length > 0) {
    lines.push(`  readState(): Promise<${plan.pascal}StateRow>;`);
  }
  lines.push(`  applyMutationBatch(batch: ${plan.pascal}MutationBatch): Promise<void>;`);
  lines.push('}', '');

  lines.push(`export interface ${plan.pascal}StorePort {`);
  lines.push(`  transact<R>(fn: (tx: ${plan.pascal}StoreTx) => Promise<R>): Promise<R>;`);
  lines.push('}');
  const bodyText = lines.join('\n').trimEnd() + '\n';
  const usedRtTypes = ['CanonInterval', 'CanonOption', 'CanonResult', 'RangeBound'].filter(sym =>
    new RegExp(`\\b${sym}\\b`).test(bodyText),
  );
  if (plan.usesDecimal && plan.decimalRuntime !== 'metior' && /\bCanonDecimal\b/.test(bodyText)) {
    usedRtTypes.push('CanonDecimal');
  }
  const headerLines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} StorePort declarations (do not edit).`,
  ];
  if (usedRtTypes.length > 0) {
    headerLines.push(`import type { ${usedRtTypes.join(', ')} } from ${JSON.stringify(runtimeImportPath)};`);
  }
  headerLines.push(
    `export { SpecPreconditionError, SpecUniqueConstraintError, DuplicateEffectWriteError, type RangeBound, type CanonResult, type CanonOption } from ${JSON.stringify(runtimeImportPath)};`,
  );
  if (plan.usesDecimal && plan.decimalRuntime === 'metior' && /\bDec\b/.test(bodyText)) {
    headerLines.push(METIOR_TYPE_IMPORT_LINE);
  }
  return headerLines.join('\n') + '\n' + bodyText;
}
