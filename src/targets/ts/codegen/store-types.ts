/**
 * Shared metadata, type lowering, runtime module, and `<area>.store.canon.ts`
 * emitter for Canon's TypeScript StorePort codegen (`ts-store`).
 */

import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrArea, IrStateField } from '../../../core/ir/types.ts';
import { compareCodePoints } from '../../../core/tokens.ts';
import { unwrapType, type EntityAcyclicInfo, type EntityIndexInfo, type SemEntityField, type SemType } from '../../../core/types.ts';
import { METIOR_TYPE_IMPORT_LINE } from './metior-runtime.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './names.ts';
import { collectStoreEnumOrdinals } from './store-combinators-emit.ts';
export { emitStoreRuntimeFile } from './store-runtime-emit.ts';

export const DEFAULT_TS_STORE_FILE_SUFFIX = '.store.canon.ts';
export const STORE_RUNTIME_FILE_NAME = '_store_runtime.canon.ts';

export interface TsStoreCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly decimal_runtime?: 'builtin' | 'metior';
}

export function resolveTsStoreConfig(options?: Readonly<Record<string, unknown>>): TsStoreCodegenOptions | undefined {
  return (options?.codegen as TsStoreCodegenOptions | undefined) ?? (options?.ts_store as TsStoreCodegenOptions | undefined);
}

export function pascalIdent(raw: string): string {
  const parts = sanitizeIdent(raw).split(/[^A-Za-z0-9]+|_+/g).filter(p => p.length > 0);
  if (parts.length === 0) return 'Item';
  return parts.map(p => p[0]!.toUpperCase() + p.slice(1)).join('');
}

export function camelIdent(raw: string): string {
  const p = pascalIdent(raw);
  return p[0]!.toLowerCase() + p.slice(1);
}

export function relativeImportPath(fromDir: string, toFile: string): string {
  const normFrom = fromDir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const normTo = toFile.replace(/\\/g, '/').replace(/^\/+/g, '');
  const fromParts = normFrom.length > 0 ? normFrom.split('/') : [];
  const toParts = normTo.split('/');
  let i = 0;
  while (i < fromParts.length && i < toParts.length - 1 && fromParts[i] === toParts[i]) i++;
  const ups = Array<string>(fromParts.length - i).fill('..');
  const rest = toParts.slice(i);
  const rel = [...ups, ...rest].join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

export function storeAreaDir(areaName: string, cfg?: TsStoreCodegenOptions, defaultOutDir = ''): string {
  return (cfg?.areas?.[areaName] ?? cfg?.out_dir ?? defaultOutDir).replace(/\\/g, '/').replace(/\/+$/g, '');
}

export function storeAreaFilePath(dir: string, areaName: string, suffix: string): string {
  return dir.length > 0 ? `${dir}/${areaName}${suffix}` : `${areaName}${suffix}`;
}

export function storeIntUsesBigInt(
  areaName: string,
  typeName: string | undefined,
  cfg?: TsStoreCodegenOptions,
): boolean {
  if (cfg?.int !== 'number') return true;
  if (cfg.bigint_areas?.includes(areaName)) return true;
  if (typeName !== undefined && cfg.bigint_types?.includes(typeName)) return true;
  return false;
}

export interface StoreEntityFieldPlan {
  readonly name: string;
  readonly sem: SemEntityField;
}

export interface StoreEntityPlan {
  readonly area: string;
  readonly name: string;
  readonly pascal: string;
  readonly keyField: string;
  readonly keyType: SemType;
  readonly allFields: readonly StoreEntityFieldPlan[];
  readonly physicalFields: readonly StoreEntityFieldPlan[];
  readonly ghostFields: readonly StoreEntityFieldPlan[];
  readonly indexes: readonly EntityIndexInfo[];
  readonly acyclics: readonly EntityAcyclicInfo[];
  readonly sem: Extract<SemType, { kind: 'entity' }>;
}

export interface StoreAreaPlan {
  readonly area: AreaEnv;
  readonly irArea: IrArea;
  readonly fullIrArea: IrArea;
  readonly pascal: string;
  readonly entities: readonly StoreEntityPlan[];
  readonly entitiesByName: ReadonlyMap<string, StoreEntityPlan>;
  readonly depEntities: readonly StoreEntityPlan[];
  readonly depEntitiesByKey: ReadonlyMap<string, StoreEntityPlan>;
  readonly depAreas: readonly string[];
  readonly physicalStateFields: readonly IrStateField[];
  readonly ghostStateFields: readonly IrStateField[];
  readonly allStateFields: readonly IrStateField[];
  readonly hasGhostFields: boolean;
  readonly usesDecimal: boolean;
  readonly usesInterval: boolean;
  readonly usesBoxedOption: boolean;
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly cfg?: TsStoreCodegenOptions;
  readonly decimalRuntime: 'builtin' | 'metior';
}

export const storeEntityKeyType = (e: StoreEntityPlan, depPrefix = ''): string => `${depPrefix}${e.pascal}Key`;
export const storeEntityRowType = (e: StoreEntityPlan, depPrefix = ''): string => `${depPrefix}${e.pascal}Row`;
export const storeIndexQueryType = (e: StoreEntityPlan, idxName: string, depPrefix = ''): string =>
  `${depPrefix}${e.pascal}${pascalIdent(idxName)}Query`;
export const storeGetByKeyMethod = (e: StoreEntityPlan, depPrefix = ''): string => `get${depPrefix}${e.pascal}ByKey`;
export const storeFindMethod = (e: StoreEntityPlan, idxName: string, depPrefix = ''): string =>
  `find${depPrefix}${e.pascal}${pascalIdent(idxName)}`;
export const storeListAllMethod = (e: StoreEntityPlan, depPrefix = ''): string => `listAll${depPrefix}${e.pascal}`;
export const storeTerminalMethod = (e: StoreEntityPlan, field: string, depPrefix = ''): string =>
  `resolve${depPrefix}${e.pascal}TerminalBy${pascalIdent(field)}`;

function buildEntityPlan(ent: Extract<SemType, { kind: 'entity' }>): StoreEntityPlan {
  const allFields: StoreEntityFieldPlan[] = [];
  const physicalFields: StoreEntityFieldPlan[] = [];
  const ghostFields: StoreEntityFieldPlan[] = [];
  for (const [fn, fd] of ent.fields) {
    const item: StoreEntityFieldPlan = { name: fn, sem: fd };
    allFields.push(item);
    if (fd.isGhost) ghostFields.push(item);
    else physicalFields.push(item);
  }
  const keyField = ent.keyField!;
  const keyType = ent.fields.get(keyField)!.type;
  return {
    area: ent.area,
    name: ent.name,
    pascal: pascalIdent(ent.name),
    keyField,
    keyType,
    allFields,
    physicalFields,
    ghostFields,
    indexes: ent.indexes ?? [],
    acyclics: ent.acyclics ?? [],
    sem: ent,
  };
}

function scanTypeFlags(
  t: SemType,
  out: { usesDecimal: boolean; usesInterval: boolean; usesBoxedOption: boolean },
  seen = new Set<string>(),
): void {
  const u = unwrapType(t);
  if (u.kind === 'decimal') {
    out.usesDecimal = true;
    return;
  }
  if (u.kind === 'interval') {
    out.usesInterval = true;
    scanTypeFlags(u.elem, out, seen);
    return;
  }
  if (u.kind === 'option') {
    if (needsBoxedOption(u.elem)) out.usesBoxedOption = true;
    scanTypeFlags(u.elem, out, seen);
    return;
  }
  if (u.kind === 'list' || u.kind === 'set') return scanTypeFlags(u.elem, out, seen);
  if (u.kind === 'result') {
    scanTypeFlags(u.ok, out, seen);
    scanTypeFlags(u.err, out, seen);
    return;
  }
  if (u.kind === 'map') {
    scanTypeFlags(u.key, out, seen);
    scanTypeFlags(u.value, out, seen);
    return;
  }
  if (u.kind === 'tuple') {
    for (const el of u.elems) scanTypeFlags(el, out, seen);
    return;
  }
  if (u.kind === 'record') {
    const k = u.area && u.name ? `r:${typeKey(u.area, u.name)}` : undefined;
    if (k && seen.has(k)) return;
    if (k) seen.add(k);
    for (const ft of u.fields.values()) scanTypeFlags(ft, out, seen);
    return;
  }
  if (u.kind === 'union') {
    const k = `u:${typeKey(u.area, u.name)}`;
    if (seen.has(k)) return;
    seen.add(k);
    for (const [vn, ats] of u.variants) {
      for (const ft of u.namedVariants?.get(vn)?.map(f => f.type) ?? ats) scanTypeFlags(ft, out, seen);
    }
  }
}

export function collectStoreAreaPlan(
  area: AreaEnv,
  irArea: IrArea,
  fullIrArea: IrArea,
  program: ProgramEnv,
  cfg?: TsStoreCodegenOptions,
): StoreAreaPlan {
  const entities: StoreEntityPlan[] = [];
  for (const td of area.types.values()) {
    if (td.area !== area.areaName) continue;
    const u = unwrapType(td.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) entities.push(buildEntityPlan(u));
  }
  const entitiesByName = new Map(entities.map(e => [e.name, e] as const));

  const depMap = new Map<string, StoreEntityPlan>();
  const depAreaSet = new Set<string>();
  for (const td of area.importedTypes.values()) {
    if (td.area === area.areaName) continue;
    const u = unwrapType(td.semType);
    if (u.kind === 'entity' && u.keyField !== undefined) {
      depMap.set(typeKey(u.area, u.name), buildEntityPlan(u));
      depAreaSet.add(u.area);
    }
  }
  const depEntities = [...depMap.values()].sort(
    (a, b) => compareCodePoints(a.area, b.area) || compareCodePoints(a.name, b.name),
  );
  const depAreas = [...depAreaSet].sort(compareCodePoints);

  const allStateFields = fullIrArea.stateFields;
  const physicalStateFields = allStateFields.filter(sf => !sf.isGhost);
  const ghostStateFields = allStateFields.filter(sf => sf.isGhost === true);
  const hasGhostFields =
    ghostStateFields.length > 0 || entities.some(e => e.ghostFields.length > 0);

  const flags = { usesDecimal: false, usesInterval: false, usesBoxedOption: false };
  for (const e of entities) {
    for (const f of e.allFields) scanTypeFlags(f.sem.type, flags);
  }
  for (const e of depEntities) {
    for (const f of e.physicalFields) scanTypeFlags(f.sem.type, flags);
  }
  for (const sf of allStateFields) scanTypeFlags(sf.type, flags);
  for (const a of irArea.actions) {
    for (const p of a.params) scanTypeFlags(p.type, flags);
    scanTypeFlags(a.returnType, flags);
    scanTypeFlags(a.errorType, flags);
  }
  for (const q of irArea.queries) {
    for (const p of q.params) scanTypeFlags(p.type, flags);
    scanTypeFlags(q.returnType, flags);
    scanTypeFlags(q.errorType, flags);
  }
  const tables = buildNameTables(area, program, irArea);
  return {
    area,
    irArea,
    fullIrArea,
    pascal: pascalIdent(area.areaName),
    entities,
    entitiesByName,
    depEntities,
    depEntitiesByKey: depMap,
    depAreas,
    physicalStateFields,
    ghostStateFields,
    allStateFields,
    hasGhostFields,
    usesDecimal: flags.usesDecimal,
    usesInterval: flags.usesInterval,
    usesBoxedOption: flags.usesBoxedOption,
    tsNameByKey: tables.tsNameByKey,
    ...(cfg !== undefined ? { cfg } : {}),
    decimalRuntime: cfg?.decimal_runtime ?? 'builtin',
  };
}

export function storeTypeToTS(
  t: SemType,
  plan: StoreAreaPlan,
  ownerArea = plan.area.areaName,
  useLocalAliases = true,
  seenAlias?: string,
): string {
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    if (useLocalAliases && k !== seenAlias) {
      const n = plan.tsNameByKey.get(k);
      if (n !== undefined) return n;
    }
    return storeTypeToTS(t.base, plan, t.area, useLocalAliases, seenAlias);
  }
  switch (t.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return 'boolean';
    case 'int':
    case 'timestamp':
    case 'duration':
      return storeIntUsesBigInt(ownerArea, undefined, plan.cfg) ? 'bigint' : 'number';
    case 'decimal':
      return plan.decimalRuntime === 'metior' ? 'Dec' : 'CanonDecimal';
    case 'interval':
      return `CanonInterval<${storeTypeToTS(t.elem, plan, ownerArea, useLocalAliases)}>`;
    case 'string':
      return 'string';
    case 'never':
      return 'never';
    case 'error':
    case 'type_param':
    case 'any_result':
    case 'state':
      return 'unknown';
    case 'opaque':
      return plan.tsNameByKey.get(typeKey(t.area, t.name)) ?? sanitizeIdent(t.name);
    case 'enum':
    case 'subset':
    case 'lattice':
      return t.members.length > 0 ? t.members.map(m => JSON.stringify(m)).join(' | ') : 'never';
    case 'refined':
      return t.base === 'int'
        ? (storeIntUsesBigInt(ownerArea, undefined, plan.cfg) ? 'bigint' : 'number')
        : 'string';
    case 'tuple':
      return `readonly [${t.elems.map(el => storeTypeToTS(el, plan, ownerArea, useLocalAliases)).join(', ')}]`;
    case 'record': {
      if (useLocalAliases && t.area !== undefined && t.name !== undefined && typeKey(t.area, t.name) !== seenAlias) {
        const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
        if (n !== undefined) return n;
      }
      const fs = [...t.fields.entries()].map(
        ([fn, ft]) => `readonly ${sanitizeIdent(fn)}: ${storeTypeToTS(ft, plan, t.area ?? ownerArea, useLocalAliases)}`,
      );
      return fs.length > 0 ? `{ ${fs.join('; ')} }` : 'Record<string, never>';
    }
    case 'union': {
      if (useLocalAliases && typeKey(t.area, t.name) !== seenAlias) {
        const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
        if (n !== undefined) return n;
      }
      const branches = [...t.variants.entries()].map(([vn, argTs]) => {
        const nf = t.namedVariants?.get(vn);
        if (nf !== undefined) {
          const ps = nf.map(f => `readonly ${sanitizeIdent(f.name)}: ${storeTypeToTS(f.type, plan, t.area, useLocalAliases)}`);
          return `{ readonly kind: ${JSON.stringify(vn)}${ps.length > 0 ? '; ' + ps.join('; ') : ''} }`;
        }
        if (argTs.length === 0) return `{ readonly kind: ${JSON.stringify(vn)} }`;
        return `{ readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${argTs.map(a => storeTypeToTS(a, plan, t.area, useLocalAliases)).join(', ')}] }`;
      });
      return branches.length > 0 ? branches.join(' | ') : 'never';
    }
    case 'entity':
    case 'atom': {
      if (t.kind === 'entity' && t.keyField !== undefined) {
        if (t.area === plan.area.areaName) {
          const local = plan.entitiesByName.get(t.name);
          if (local !== undefined) return storeEntityKeyType(local);
        }
        const dep = plan.depEntitiesByKey.get(typeKey(t.area, t.name));
        if (dep !== undefined) return storeEntityKeyType(dep, pascalIdent(dep.area));
        const kf = t.fields.get(t.keyField);
        if (kf !== undefined) return storeTypeToTS(kf.type, plan, t.area, false);
      }
      return `string`;
    }
    case 'option':
      return needsBoxedOption(t.elem)
        ? `CanonOption<${storeTypeToTS(t.elem, plan, ownerArea, useLocalAliases)}>`
        : `${storeTypeToTS(t.elem, plan, ownerArea, useLocalAliases)} | null`;
    case 'result':
      return `CanonResult<${storeTypeToTS(t.ok, plan, ownerArea, useLocalAliases)}, ${storeTypeToTS(t.err, plan, ownerArea, useLocalAliases)}>`;
    case 'list':
    case 'set':
      return `readonly (${storeTypeToTS(t.elem, plan, ownerArea, useLocalAliases)})[]`;
    case 'map':
      return `readonly (readonly [${storeTypeToTS(t.key, plan, ownerArea, useLocalAliases)}, ${storeTypeToTS(t.value, plan, ownerArea, useLocalAliases)}])[]`;
  }
}

export function isScalarStoreKeyType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'string' || u.kind === 'int' || u.kind === 'bool' || u.kind === 'timestamp' || u.kind === 'duration' || u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice';
}

export function isOrdFieldType(t: SemType): boolean {
  const u = unwrapType(t);
  return u.kind === 'int' || u.kind === 'decimal' || u.kind === 'timestamp' || u.kind === 'duration' || u.kind === 'string' || u.kind === 'bool' || u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice' || u.kind === 'tuple' || u.kind === 'entity';
}

function collectReferencedAliasTypes(plan: StoreAreaPlan): readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[] {
  const out = new Map<string, { readonly tsName: string; readonly key: string; readonly sem: SemType }>();
  const walk = (t: SemType, seen = new Set<string>()): void => {
    if (t.kind === 'refined_alias') {
      const k = typeKey(t.area, t.name);
      if (seen.has(k)) return;
      seen.add(k);
      const n = plan.tsNameByKey.get(k);
      if (n !== undefined && !out.has(n)) out.set(n, { tsName: n, key: k, sem: t });
      walk(t.base, seen);
      return;
    }
    const u = unwrapType(t);
    if ((u.kind === 'record' && u.area !== undefined && u.name !== undefined) || u.kind === 'union') {
      const k = typeKey(u.area!, u.name!);
      if (seen.has(k)) return;
      seen.add(k);
      const n = plan.tsNameByKey.get(k);
      if (n !== undefined && !out.has(n)) out.set(n, { tsName: n, key: k, sem: u });
      if (u.kind === 'record') for (const ft of u.fields.values()) walk(ft, seen);
      else for (const [vn, ats] of u.variants) for (const ft of u.namedVariants?.get(vn)?.map(f => f.type) ?? ats) walk(ft, seen);
      return;
    }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') return walk(u.elem, seen);
    if (u.kind === 'result') { walk(u.ok, seen); walk(u.err, seen); return; }
    if (u.kind === 'map') { walk(u.key, seen); walk(u.value, seen); return; }
    if (u.kind === 'tuple') for (const el of u.elems) walk(el, seen);
  };
  for (const e of plan.entities) for (const f of e.physicalFields) walk(f.sem.type);
  for (const sf of plan.physicalStateFields) walk(sf.type);
  for (const a of plan.irArea.actions) {
    for (const p of a.params) walk(p.type);
    walk(a.returnType);
    walk(a.errorType);
  }
  for (const q of plan.irArea.queries) {
    for (const p of q.params) walk(p.type);
    walk(q.returnType);
    walk(q.errorType);
  }
  return [...out.values()];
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
    branches.push(`{ ${[...base, `readonly ${lastName}?: never`, `readonly in: readonly (${lastTs})[]`, 'readonly range?: never'].join('; ')} }`);
    if (isOrdFieldType(lastSem)) {
      branches.push(`{ ${[...base, `readonly ${lastName}?: never`, 'readonly in?: never', `readonly range: RangeBound<${lastTs}>`].join('; ')} }`);
    }
  }
  lines.push(`export type ${qName} =`);
  for (const br of branches) lines.push(`  | ${br}`);
  lines[lines.length - 1] += ';';
}

export function emitStorePortFile(
  plan: StoreAreaPlan,
  runtimeImportPath: string,
  depImportPaths: ReadonlyMap<string, string>,
): string {
  const lines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} StorePort declarations (do not edit).`,
    `import type { CanonInterval, CanonOption, CanonResult, RangeBound } from ${JSON.stringify(runtimeImportPath)};`,
    `export { SpecPreconditionError, SpecUniqueConstraintError, DuplicateEffectWriteError, type RangeBound, type CanonResult, type CanonOption } from ${JSON.stringify(runtimeImportPath)};`,
  ];
  if (plan.usesDecimal && plan.decimalRuntime === 'metior') {
    lines.push(METIOR_TYPE_IMPORT_LINE);
  } else if (plan.usesDecimal) {
    lines.push(`import type { CanonDecimal } from ${JSON.stringify(runtimeImportPath)};`);
  }
  if (!plan.usesInterval) lines[1] = lines[1]!.replace('CanonInterval, ', '');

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
  const enumOrds = collectStoreEnumOrdinals(plan);
  for (const eo of enumOrds) {
    lines.push(`export const ${eo.constName}: Readonly<Record<string, number>> = { ${eo.members.map((m, i) => `${JSON.stringify(m)}: ${i}`).join(', ')} };`);
  }
  if (enumOrds.length > 0) lines.push('');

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
    lines.push(`    readonly updates: readonly { readonly key: ${kT}; readonly before: ${rT}; readonly patch: Partial<Omit<${rT}, ${JSON.stringify(e.keyField)}>>; readonly after: ${rT} }[];`);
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
      lines.push(`  ${storeFindMethod(de, idx.name, prefix)}(query: ${storeIndexQueryType(de, idx.name, prefix)}): Promise<readonly ${rT}[]>;`);
    }
    lines.push(`  ${storeListAllMethod(de, prefix)}(): Promise<readonly ${rT}[]>;`);
    for (const ac of de.acyclics) {
      lines.push(`  ${storeTerminalMethod(de, ac.field, prefix)}(keys: readonly (${kT})[], maxHops: number): Promise<readonly { readonly start: ${kT}; readonly terminal: ${kT} | null }[]>;`);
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
      lines.push(`  ${storeTerminalMethod(e, ac.field, e.area === plan.area.areaName ? '' : pascalIdent(e.area))}(keys: readonly (${kT})[], maxHops: number): Promise<readonly { readonly start: ${kT}; readonly terminal: ${kT} | null }[]>;`);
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
  return lines.join('\n').trimEnd() + '\n';
}
