/**
 * General TypeScript adapter factory codegen (`<area>.adapter.canon.ts`).
 * Works for ANY Canon area — keyed or unkeyed, stateless or stateful, with or without ghost fields.
 */

import { codecForType, codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import type { TsAppCodegenConfig } from '../../../core/config-codegen.ts';
import { resolveWireFieldName, resolveWireMemberName, type CodecOptions } from '../../../core/config-codec.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrArea, IrQuery, IrStateField } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { collectAreaPubSurface } from './app-modular-pub.ts';
import { tsObjPropKey, tsTypePropKey } from './app-rewrite.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './names.ts';
import { pascalIdent, storeIntUsesBigInt, type TsStoreCodegenOptions } from './store-types.ts';

export const DEFAULT_TS_ADAPTER_FILE_SUFFIX = '.adapter.canon.ts';

export interface TsAdapterCodegenOptions {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
}

interface AdapterEntityPlan {
  readonly name: string;
  readonly pascal: string;
  readonly physicalFields: readonly { readonly name: string; readonly type: SemType }[];
  readonly ghostFields: readonly { readonly name: string; readonly type: SemType }[];
  readonly allFields: readonly { readonly name: string; readonly type: SemType; readonly isGhost: boolean }[];
}

interface AdapterEnumCodecPlan {
  readonly tsName: string;
  readonly canonMembers: readonly string[];
  readonly wireMembers: readonly string[];
  readonly renamed: boolean;
}

interface AdapterAreaPlan {
  readonly area: AreaEnv;
  readonly pascal: string;
  readonly atoms: readonly string[];
  readonly entities: readonly AdapterEntityPlan[];
  readonly physicalStateFields: readonly IrStateField[];
  readonly ghostStateFields: readonly IrStateField[];
  readonly hasGhostFields: boolean;
  readonly actions: readonly IrAction[];
  readonly queries: readonly IrQuery[];
  readonly tsNameByKey: ReadonlyMap<string, string>;
  readonly meta: AppCodecMeta;
  readonly cfg?: TsAdapterCodegenOptions;
  readonly enumCodecs: readonly AdapterEnumCodecPlan[];
  readonly referencedTypes: readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[];
}

function toCompatAppCfg(cfg?: TsAdapterCodegenOptions): TsAppCodegenConfig | undefined {
  if (cfg === undefined) return undefined;
  return {
    runtime_roots: [],
    areas: cfg.areas ?? {},
    imports: cfg.imports ?? {},
    ...(cfg.int !== undefined ? { int: cfg.int } : {}),
    ...(cfg.bigint_types !== undefined ? { bigint_types: cfg.bigint_types } : {}),
    ...(cfg.bigint_areas !== undefined ? { bigint_areas: cfg.bigint_areas } : {}),
    ...(cfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: cfg.enum_strip_prefix } : {}),
    ...(cfg.enum_prefixes !== undefined ? { enum_prefixes: cfg.enum_prefixes } : {}),
  };
}

function collectEntityPlan(ent: Extract<SemType, { kind: 'entity' }>): AdapterEntityPlan {
  const physicalFields: { readonly name: string; readonly type: SemType }[] = [];
  const ghostFields: { readonly name: string; readonly type: SemType }[] = [];
  const allFields: { readonly name: string; readonly type: SemType; readonly isGhost: boolean }[] = [];
  for (const [name, f] of ent.fields) {
    const isGhost = f.isGhost === true;
    allFields.push({ name, type: f.type, isGhost });
    if (isGhost) ghostFields.push({ name, type: f.type });
    else physicalFields.push({ name, type: f.type });
  }
  return { name: ent.name, pascal: pascalIdent(ent.name), physicalFields, ghostFields, allFields };
}

function adapterTypeToTS(t: SemType, plan: AdapterAreaPlan, ownerArea = plan.area.areaName, useLocalAliases = true, seenAlias?: string): string {
  const intTs = storeIntUsesBigInt(ownerArea, undefined, plan.cfg as TsStoreCodegenOptions | undefined) ? 'bigint' : 'number';
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    const n = useLocalAliases && k !== seenAlias ? plan.tsNameByKey.get(k) : undefined;
    return n ?? adapterTypeToTS(t.base, plan, t.area, useLocalAliases, seenAlias);
  }
  switch (t.kind) {
    case 'unit': return 'undefined';
    case 'bool': return 'boolean';
    case 'int': case 'timestamp': case 'duration': return intTs;
    case 'decimal': case 'string': case 'opaque': return 'string';
    case 'never': return 'never';
    case 'error': case 'type_param': case 'any_result': case 'state': return 'unknown';
    case 'interval': {
      const el = adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases);
      return `{ readonly start: ${el}; readonly end: ${el} }`;
    }
    case 'enum': case 'subset': case 'lattice': {
      const opts = t.kind === 'subset' ? codecForType(t, plan.meta) : codecForTypeEntry(t.area, t.name, plan.meta);
      const mems = wireEnumMembers(t, opts);
      return mems.length > 0 ? mems.map(m => JSON.stringify(m)).join(' | ') : 'never';
    }
    case 'refined': return t.base === 'int' ? intTs : 'string';
    case 'tuple': return `readonly [${t.elems.map(el => adapterTypeToTS(el, plan, ownerArea, useLocalAliases)).join(', ')}]`;
    case 'record': {
      if (useLocalAliases && t.area !== undefined && t.name !== undefined && typeKey(t.area, t.name) !== seenAlias) {
        const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
        if (n !== undefined) return n;
      }
      const rOpts = t.area !== undefined && t.name !== undefined ? codecForTypeEntry(t.area, t.name, plan.meta) : plan.meta.byAreaName?.get(ownerArea) ?? plan.meta.areaCodec;
      const fs = [...t.fields.entries()].map(([fn, ft]) => `readonly ${tsTypePropKey(resolveWireFieldName(fn, rOpts))}: ${adapterTypeToTS(ft, plan, t.area ?? ownerArea, useLocalAliases)}`);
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
          const ps = nf.map(f => `readonly ${tsTypePropKey(sanitizeIdent(f.name))}: ${adapterTypeToTS(f.type, plan, t.area, useLocalAliases)}`);
          return `{ readonly kind: ${JSON.stringify(vn)}${ps.length > 0 ? '; ' + ps.join('; ') : ''} }`;
        }
        if (argTs.length === 0) return `{ readonly kind: ${JSON.stringify(vn)} }`;
        return `{ readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${argTs.map(a => adapterTypeToTS(a, plan, t.area, useLocalAliases)).join(', ')}] }`;
      });
      return branches.length > 0 ? branches.join(' | ') : 'never';
    }
    case 'entity': case 'atom': return `EntityHandle<${JSON.stringify(t.name)}>`;
    case 'option': {
      const el = adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases);
      return needsBoxedOption(t.elem) ? `AdapterOption<${el}>` : `${el} | null`;
    }
    case 'result': return `AdapterResult<${adapterTypeToTS(t.ok, plan, ownerArea, useLocalAliases)}, ${adapterTypeToTS(t.err, plan, ownerArea, useLocalAliases)}>`;
    case 'list': return `readonly (${adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases)})[]`;
    case 'set': return `ReadonlySet<${adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases)}>`;
    case 'map': return `ReadonlyMap<${adapterTypeToTS(t.key, plan, ownerArea, useLocalAliases)}, ${adapterTypeToTS(t.value, plan, ownerArea, useLocalAliases)}>`;
  }
}

function collectReferencedTypes(
  area: AreaEnv,
  irArea: IrArea,
  actions: readonly IrAction[],
  queries: readonly IrQuery[],
  tsNameByKey: ReadonlyMap<string, string>,
  meta: AppCodecMeta,
  entities: readonly AdapterEntityPlan[],
): { readonly referencedTypes: readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[]; readonly enumCodecs: readonly AdapterEnumCodecPlan[] } {
  const refOut = new Map<string, { readonly tsName: string; readonly key: string; readonly sem: SemType }>();
  const enumOut = new Map<string, AdapterEnumCodecPlan>();
  const walk = (t: SemType, seen = new Set<string>()): void => {
    if (t.kind === 'refined_alias') {
      const k = typeKey(t.area, t.name);
      if (seen.has(k)) return;
      seen.add(k);
      const n = tsNameByKey.get(k);
      if (n !== undefined && !refOut.has(n)) refOut.set(n, { tsName: n, key: k, sem: t });
      return walk(t.base, seen);
    }
    const u = unwrapType(t);
    if (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice') {
      const k = typeKey(u.area, u.name);
      if (!enumOut.has(k)) {
        const opts: CodecOptions = u.kind === 'subset' ? codecForType(u, meta) : codecForTypeEntry(u.area, u.name, meta);
        const wireMembers = u.members.map(m => resolveWireMemberName(m, opts));
        enumOut.set(k, { tsName: tsNameByKey.get(k) ?? sanitizeIdent(u.name), canonMembers: u.members, wireMembers, renamed: wireMembers.some((wm, i) => wm !== u.members[i]) });
      }
      return;
    }
    if ((u.kind === 'record' && u.area !== undefined && u.name !== undefined) || u.kind === 'union') {
      const k = typeKey(u.area!, u.name!);
      if (seen.has(k)) return;
      seen.add(k);
      const n = tsNameByKey.get(k);
      if (n !== undefined && !refOut.has(n)) refOut.set(n, { tsName: n, key: k, sem: u });
      if (u.kind === 'record') for (const ft of u.fields.values()) walk(ft, seen);
      else for (const [vn, ats] of u.variants) for (const ft of u.namedVariants?.get(vn)?.map(f => f.type) ?? ats) walk(ft, seen);
      return;
    }
    if (u.kind === 'option' || u.kind === 'list' || u.kind === 'set' || u.kind === 'interval') return walk(u.elem, seen);
    if (u.kind === 'result') { walk(u.ok, seen); return walk(u.err, seen); }
    if (u.kind === 'map') { walk(u.key, seen); return walk(u.value, seen); }
    if (u.kind === 'tuple') for (const el of u.elems) walk(el, seen);
  };
  for (const e of entities) for (const f of e.allFields) walk(f.type);
  for (const sf of irArea.stateFields) walk(sf.type);
  for (const c of [...actions, ...queries]) {
    for (const p of c.params) walk(p.type);
    walk(c.returnType);
    walk(c.errorType);
  }
  for (const td of area.types.values()) if (td.area === area.areaName) walk(td.semType);
  return { referencedTypes: [...refOut.values()], enumCodecs: [...enumOut.values()] };
}

function buildAreaPlan(area: AreaEnv, fullIrArea: IrArea, program: ProgramEnv, manifestCodec: CodecOptions | undefined, cfg: TsAdapterCodegenOptions | undefined): AdapterAreaPlan {
  const pubOnly = cfg?.pub_only === true;
  const pubSurface = collectAreaPubSurface(area);
  const actions = pubOnly ? fullIrArea.actions.filter(a => pubSurface.pubActions.has(a.name)) : fullIrArea.actions;
  const queries = pubOnly ? fullIrArea.queries.filter(q => pubSurface.pubQueries.has(q.name)) : fullIrArea.queries;
  const atoms: string[] = [];
  const entities: AdapterEntityPlan[] = [];
  for (const td of area.types.values()) {
    if (td.area !== area.areaName) continue;
    const u = unwrapType(td.semType);
    if (u.kind === 'atom') atoms.push(u.name);
    else if (u.kind === 'entity') entities.push(collectEntityPlan(u));
  }
  const physicalStateFields = fullIrArea.stateFields.filter(sf => sf.isGhost !== true);
  const ghostStateFields = fullIrArea.stateFields.filter(sf => sf.isGhost === true);
  const hasGhostFields = ghostStateFields.length > 0 || entities.some(e => e.ghostFields.length > 0);
  const tables = buildNameTables(area, program, fullIrArea);
  const meta = resolveAreaAppCodec(area, manifestCodec, 'typescript', program, toCompatAppCfg(cfg));
  const { referencedTypes, enumCodecs } = collectReferencedTypes(area, fullIrArea, actions, queries, tables.tsNameByKey, meta, entities);
  return { area, pascal: pascalIdent(area.areaName), atoms, entities, physicalStateFields, ghostStateFields, hasGhostFields, actions, queries, tsNameByKey: tables.tsNameByKey, meta, ...(cfg !== undefined ? { cfg } : {}), enumCodecs, referencedTypes };
}

function formatArgs(params: readonly { readonly name: string; readonly type: SemType }[], plan: AdapterAreaPlan): string {
  return params.map(p => `readonly ${p.name}: ${adapterTypeToTS(p.type, plan)}`).join('; ');
}

function formatOutcomeType(c: { readonly returnType: SemType; readonly errorType: SemType }, plan: AdapterAreaPlan): string {
  const retTs = adapterTypeToTS(c.returnType, plan);
  return c.errorType.kind !== 'never' ? `AdapterResult<${retTs}, ${adapterTypeToTS(c.errorType, plan)}>` : retTs;
}

const PREAMBLE_TEXT = `export type EntityHandle<Kind extends string = string> = \`\${Kind}#\${number}\`;
export type AdapterOption<T> = { readonly tag: "none" } | { readonly tag: "some"; readonly value: T };
export type AdapterResult<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly value: E };
export interface InitHandles { bind(handle: EntityHandle, realId: string): void; toReal(handle: EntityHandle): string; toSpec(kind: string, realId: string): EntityHandle | undefined; }
export interface StepHandles { toReal(handle: EntityHandle): string; toSpec(kind: string, realId: string): EntityHandle | undefined; created<K extends string>(kind: K, realId: string): EntityHandle<K>; chose<T>(varName: string, realValue: T): void; }
export type QueryHandles = Pick<StepHandles, "toReal" | "toSpec">;
export interface AdapterCapabilities { readonly concurrency: boolean; readonly hydrate: boolean; readonly query: boolean; }
export interface ReplayRunResult<ActionOutcome = unknown, Projected = unknown> { readonly outcomes: readonly ActionOutcome[]; readonly projection: Projected; }
export interface ReplayTwiceResult<ActionOutcome = unknown, Projected = unknown> { readonly matches: boolean; readonly first: ReplayRunResult<ActionOutcome, Projected>; readonly second: ReplayRunResult<ActionOutcome, Projected>; }`;

const RUNTIME_HELPERS_TEXT = `function _canonKey(value: unknown): string {
  if (typeof value === "bigint") return \`bigint:\${value.toString()}\`;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return \`[\${value.map(_canonKey).join(",")}]\`;
  if (value instanceof Set) return \`Set([\${[...value].map(_canonKey).sort().join(",")}])\`;
  if (value instanceof Map) return \`Map({\${[...value.entries()].map(([k, v]) => \`\${_canonKey(k)}=>\${_canonKey(v)}\`).sort().join(",")}})\`;
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return \`{\${Object.keys(rec).sort().map(k => \`\${JSON.stringify(k)}:\${_canonKey(rec[k])}\`).join(",")}}\`;
  }
  return String(value);
}
function _createLocalHandleTable(): InitHandles & StepHandles & QueryHandles {
  const specToReal = new Map<string, string>();
  const realToSpec = new Map<string, EntityHandle>();
  const cursors = new Map<string, number>();
  const bind = (handle: EntityHandle, realId: string): void => {
    const kind = handle.split("#")[0] ?? handle;
    specToReal.set(handle, realId);
    realToSpec.set(\`\${kind}\\0\${realId}\`, handle);
  };
  return {
    bind,
    toReal: h => specToReal.get(h) ?? h,
    toSpec: (kind, realId) => realToSpec.get(\`\${kind}\\0\${realId}\`),
    created<K extends string>(kind: K, realId: string): EntityHandle<K> {
      const next = cursors.get(kind) ?? 1;
      cursors.set(kind, next + 1);
      const h = \`\${kind}#\${next}\` as EntityHandle<K>;
      bind(h, realId);
      return h;
    },
    chose() {},
  };
}`;

function emitTypesAndRows(lines: string[], plan: AdapterAreaPlan): void {
  for (const rt of plan.referencedTypes) lines.push(`export type ${rt.tsName} = ${adapterTypeToTS(rt.sem, plan, plan.area.areaName, true, rt.key)};`);
  const renamedEnums = plan.enumCodecs.filter(e => e.renamed);
  if (renamedEnums.length > 0) {
    lines.push(`export const ${plan.pascal}WireCodec = {`);
    for (const ec of renamedEnums) {
      const toW = ec.canonMembers.map((cm, i) => `${tsObjPropKey(cm)}: ${JSON.stringify(ec.wireMembers[i]!)}`).join(', ');
      const toC = ec.wireMembers.map((wm, i) => `${tsObjPropKey(wm)}: ${JSON.stringify(ec.canonMembers[i]!)}`).join(', ');
      lines.push(`  ${ec.tsName}: { toWire: Object.freeze({ ${toW} }) as Readonly<Record<string, string>>, toDomain: Object.freeze({ ${toC} }) as Readonly<Record<string, string>> },`);
    }
    lines.push('} as const;');
  }
  for (const e of plan.entities) {
    lines.push(`export interface ${e.pascal}PhysicalRow { ${e.physicalFields.map(f => `readonly ${f.name}: ${adapterTypeToTS(f.type, plan)}`).join('; ')} }`);
    if (e.ghostFields.length > 0) {
      lines.push(`export interface ${e.pascal}GhostFields { ${e.ghostFields.map(gf => `readonly ${gf.name}: ${adapterTypeToTS(gf.type, plan)}`).join('; ')} }`);
      lines.push(`export type ${e.pascal}OracleRow = ${e.pascal}PhysicalRow & ${e.pascal}GhostFields;`);
    } else {
      lines.push(`export type ${e.pascal}OracleRow = ${e.pascal}PhysicalRow;`);
    }
  }
  lines.push(`export interface ${plan.pascal}Atoms { ${plan.atoms.map(a => `readonly ${a}: readonly EntityHandle<${JSON.stringify(a)}>[]`).join('; ')} }`);
  lines.push(plan.physicalStateFields.length > 0
    ? `export interface ${plan.pascal}PhysicalState { ${plan.physicalStateFields.map(sf => `readonly ${sf.name}: ${adapterTypeToTS(sf.type, plan)}`).join('; ')} }`
    : `export type ${plan.pascal}PhysicalState = Record<string, never>;`);
  if (plan.ghostStateFields.length > 0) {
    lines.push(`export interface ${plan.pascal}StateGhostFields { ${plan.ghostStateFields.map(gf => `readonly ${gf.name}: ${adapterTypeToTS(gf.type, plan)}`).join('; ')} }`);
    lines.push(plan.physicalStateFields.length > 0
      ? `export type ${plan.pascal}StateRow = ${plan.pascal}PhysicalState & ${plan.pascal}StateGhostFields;`
      : `export type ${plan.pascal}StateRow = ${plan.pascal}StateGhostFields;`);
  } else {
    lines.push(`export type ${plan.pascal}StateRow = ${plan.pascal}PhysicalState;`);
  }
  const rawEnts = plan.entities.map(e => `readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}PhysicalRow>`).join('; ');
  const projEnts = plan.entities.map(e => `readonly ${e.name}: ReadonlyMap<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>`).join('; ');
  lines.push(`export interface ${plan.pascal}RawProjection { readonly entities: { ${rawEnts} }; readonly state: ${plan.pascal}PhysicalState; }`);
  lines.push(`export interface ${plan.pascal}ProjectedState { readonly entities: { ${projEnts} }; readonly state: ${plan.pascal}StateRow; }`);
  lines.push(`export interface ${plan.pascal}OracleState extends ${plan.pascal}ProjectedState { readonly atoms: ${plan.pascal}Atoms; readonly imported?: Readonly<Record<string, unknown>>; }`);
}

function emitCallAndHookTypes(lines: string[], plan: AdapterAreaPlan): void {
  if (plan.actions.length === 0) {
    lines.push(`export type ${plan.pascal}ActionCall = never;`, `export type ${plan.pascal}ActionOutcome = never;`);
  } else {
    lines.push(`export type ${plan.pascal}ActionCall =\n${plan.actions.map(a => `  | { readonly action: ${JSON.stringify(a.name)}; readonly args: { ${formatArgs(a.params, plan)} } }`).join('\n')};`);
    lines.push(`export type ${plan.pascal}ActionOutcome =\n${plan.actions.map(a => `  | { readonly action: ${JSON.stringify(a.name)}; readonly result: ${formatOutcomeType(a, plan)} }`).join('\n')};`);
  }
  if (plan.queries.length > 0) {
    lines.push(`export type ${plan.pascal}QueryCall =\n${plan.queries.map(q => `  | { readonly query: ${JSON.stringify(q.name)}; readonly args: { ${formatArgs(q.params, plan)} } }`).join('\n')};`);
    lines.push(`export type ${plan.pascal}QueryOutcome =\n${plan.queries.map(q => `  | { readonly query: ${JSON.stringify(q.name)}; readonly result: ${formatOutcomeType(q, plan)} }`).join('\n')};`);
  }
  if (plan.hasGhostFields) {
    lines.push(`export interface ${plan.pascal}GhostWitnesses<RawAudit = unknown> {`);
    for (const e of plan.entities) {
      if (e.ghostFields.length > 0) {
        lines.push(`  read${e.pascal}Ghost(row: ${e.pascal}PhysicalRow, handle: EntityHandle<${JSON.stringify(e.name)}>, audit?: RawAudit): ${e.pascal}GhostFields | Promise<${e.pascal}GhostFields>;`);
      }
    }
    if (plan.ghostStateFields.length > 0) {
      lines.push(plan.physicalStateFields.length > 0
        ? `  readStateGhost(state: ${plan.pascal}PhysicalState, audit?: RawAudit): ${plan.pascal}StateGhostFields | Promise<${plan.pascal}StateGhostFields>;`
        : `  readStateGhost(audit?: RawAudit): ${plan.pascal}StateGhostFields | Promise<${plan.pascal}StateGhostFields>;`);
    }
    lines.push('}');
  }
  const projectReturn = plan.hasGhostFields ? `${plan.pascal}RawProjection` : `${plan.pascal}ProjectedState`;
  lines.push(`export interface ${plan.pascal}AdapterHooks<Driver, RawAudit = unknown> {`);
  lines.push(`  readonly name?: string;`, `  init(worldSeed?: number, atoms?: ${plan.pascal}Atoms, handles?: InitHandles): Driver | Promise<Driver>;`, `  hydrate?(driver: Driver, state: ${plan.pascal}ProjectedState, handles: InitHandles): void | Promise<void>;`);
  lines.push(`  readonly actions: { ${plan.actions.map(a => `readonly ${tsTypePropKey(a.name)}: (driver: Driver, args: { ${formatArgs(a.params, plan)} }, handles: StepHandles) => ${formatOutcomeType(a, plan)} | Promise<${formatOutcomeType(a, plan)}>`).join('; ')} };`);
  if (plan.queries.length > 0) {
    lines.push(`  readonly queries?: { ${plan.queries.map(q => `readonly ${tsTypePropKey(q.name)}: (driver: Driver, args: { ${formatArgs(q.params, plan)} }, handles: QueryHandles) => ${formatOutcomeType(q, plan)} | Promise<${formatOutcomeType(q, plan)}>`).join('; ')} };`);
  }
  lines.push(`  project(driver: Driver, handles: QueryHandles, audit?: RawAudit): ${projectReturn} | Promise<${projectReturn}>;`);
  lines.push(`  teardown?(driver: Driver): void | Promise<void>;`, `  readonly capabilities?: Partial<AdapterCapabilities>;`, `  readonly supportsEnvActions?: boolean;`);
  if (plan.hasGhostFields) lines.push(`  readonly ghostWitnesses: ${plan.pascal}GhostWitnesses<RawAudit>;`);
  lines.push('}');
}

function emitFactoryAndReplay(lines: string[], plan: AdapterAreaPlan): void {
  const qCall = plan.queries.length > 0 ? `${plan.pascal}QueryCall` : 'never';
  const qOut = plan.queries.length > 0 ? `${plan.pascal}QueryOutcome` : 'never';
  lines.push(`export interface ${plan.pascal}SpecAdapter<Driver, RawAudit = unknown> {`);
  lines.push(`  readonly name: string; readonly supportsEnvActions?: boolean; readonly capabilities: AdapterCapabilities;`);
  lines.push(`  init(atoms: ${plan.pascal}Atoms, handles: InitHandles, imported?: Readonly<Record<string, unknown>>, worldSeed?: number): Promise<Driver>;`);
  lines.push(`  step(driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome>;`);
  lines.push(`  apply(driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome>;`);
  if (plan.queries.length > 0) lines.push(`  query?(driver: Driver, call: ${qCall}, handles: QueryHandles): Promise<${qOut}>;`);
  lines.push(`  project(driver: Driver, handles: QueryHandles, audit?: RawAudit): Promise<${plan.pascal}ProjectedState>;`);
  lines.push(`  hydrate?(state: ${plan.pascal}OracleState, handles: InitHandles): Promise<Driver>; teardown?(driver: Driver): Promise<void>;`);
  lines.push('}', RUNTIME_HELPERS_TEXT);
  lines.push(`export function create${plan.pascal}SpecAdapter<Driver, RawAudit = unknown>(hooks: ${plan.pascal}AdapterHooks<Driver, RawAudit>): ${plan.pascal}SpecAdapter<Driver, RawAudit> {`);
  lines.push(`  const capabilities: AdapterCapabilities = { concurrency: hooks.capabilities?.concurrency ?? false, hydrate: hooks.capabilities?.hydrate ?? (hooks.hydrate !== undefined), query: hooks.capabilities?.query ?? (${plan.queries.length > 0 ? 'hooks.queries !== undefined' : 'false'}) };`);
  if (plan.actions.length === 0) {
    lines.push(`  const dispatch = async (driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome> => { void driver; void handles; return call; };`);
  } else {
    const cases = plan.actions.map(a => `      case ${JSON.stringify(a.name)}: return { action: ${JSON.stringify(a.name)}, result: await hooks.actions[${JSON.stringify(a.name)}](driver, call.args, handles) };`).join('\n');
    lines.push(`  const dispatch = async (driver: Driver, call: ${plan.pascal}ActionCall, handles: StepHandles): Promise<${plan.pascal}ActionOutcome> => {\n    switch (call.action) {\n${cases}\n    }\n  };`);
  }
  lines.push(`  const _bindAtoms = (atoms: object, handles: InitHandles): void => {
    for (const list of Object.values(atoms)) if (Array.isArray(list)) for (const h of list) {
      if (typeof h !== "string") continue;
      const kind = h.split("#")[0] ?? h;
      let alreadyBound = false;
      try {
        const real = handles.toReal(h as EntityHandle);
        if (typeof real === "string" && real.length > 0 && handles.toSpec(kind, real) === h) alreadyBound = true;
      } catch {
        alreadyBound = false;
      }
      if (!alreadyBound) handles.bind(h as EntityHandle, h);
    }
  };`);
  lines.push(`  return {\n    name: hooks.name ?? ${JSON.stringify(`${plan.area.areaName}-adapter`)},\n    ...(hooks.supportsEnvActions !== undefined ? { supportsEnvActions: hooks.supportsEnvActions } : {}),\n    capabilities,\n    async init(atoms, handles, _imported, worldSeed) {`);
  lines.push(`      const driver = await hooks.init(worldSeed, atoms, handles);\n      _bindAtoms(atoms, handles);\n      return driver;\n    },\n    step: dispatch,\n    apply: dispatch,`);
  if (plan.queries.length > 0) {
    const qCases = plan.queries.map(q => `          case ${JSON.stringify(q.name)}: return { query: ${JSON.stringify(q.name)}, result: await hooks.queries![${JSON.stringify(q.name)}](driver, call.args, handles) };`).join('\n');
    lines.push(`    ...(hooks.queries !== undefined ? { async query(driver: Driver, call: ${qCall}, handles: QueryHandles): Promise<${qOut}> { switch (call.query) {\n${qCases}\n        } } } : {}),`);
  }
  if (plan.hasGhostFields) {
    lines.push(`    async project(driver, handles, audit) {\n      const raw = await hooks.project(driver, handles, audit);`);
    for (const e of plan.entities) {
      lines.push(`      const ent_${e.name} = new Map<EntityHandle<${JSON.stringify(e.name)}>, ${e.pascal}OracleRow>();`);
      lines.push(e.ghostFields.length > 0
        ? `      for (const [h, row] of raw.entities.${e.name}) ent_${e.name}.set(h, { ...row, ...(await hooks.ghostWitnesses.read${e.pascal}Ghost(row, h, audit)) });`
        : `      for (const [h, row] of raw.entities.${e.name}) ent_${e.name}.set(h, { ...row });`);
    }
    const stExpr = plan.ghostStateFields.length > 0
      ? (plan.physicalStateFields.length > 0 ? `{ ...raw.state, ...(await hooks.ghostWitnesses.readStateGhost(raw.state, audit)) }` : `await hooks.ghostWitnesses.readStateGhost(audit)`)
      : `raw.state`;
    lines.push(`      return { entities: { ${plan.entities.map(e => `${e.name}: ent_${e.name}`).join(', ')} }, state: ${stExpr} };\n    },`);
  } else {
    lines.push(`    async project(driver, handles, audit) { return await hooks.project(driver, handles, audit); },`);
  }
  lines.push(`    ...(hooks.hydrate !== undefined ? { async hydrate(state: ${plan.pascal}OracleState, handles: InitHandles): Promise<Driver> { const driver = await hooks.init(undefined, state.atoms, handles); _bindAtoms(state.atoms, handles); await hooks.hydrate!(driver, { entities: state.entities, state: state.state }, handles); return driver; } } : {}),`);
  lines.push(`    ...(hooks.teardown !== undefined ? { async teardown(driver: Driver): Promise<void> { await hooks.teardown!(driver); } } : {}),`);
  lines.push(`  };\n}`);
  lines.push(`export async function replayTraceTwice<Driver, ActionCall, ActionOutcome, Projected = unknown, Atoms = Record<string, readonly EntityHandle[]>>(
  adapter: { init(atoms: Atoms, handles: InitHandles, imported?: Readonly<Record<string, unknown>>, worldSeed?: number): Promise<Driver>; apply(driver: Driver, call: ActionCall, handles: StepHandles): Promise<ActionOutcome>; project(driver: Driver, handles: QueryHandles): Promise<Projected>; teardown?(driver: Driver): Promise<void>; },
  steps: readonly ActionCall[],
  initSeed?: number,
  atoms?: Atoms,
): Promise<ReplayTwiceResult<ActionOutcome, Projected>> {
  const runOnce = async (): Promise<ReplayRunResult<ActionOutcome, Projected>> => {
    const handles = _createLocalHandleTable();
    const driver = await adapter.init((atoms ?? {}) as Atoms, handles, undefined, initSeed);
    try {
      const outcomes: ActionOutcome[] = [];
      for (const step of steps) outcomes.push(await adapter.apply(driver, step, handles));
      return { outcomes, projection: await adapter.project(driver, handles) };
    } finally {
      if (adapter.teardown !== undefined) await adapter.teardown(driver);
    }
  };
  const first = await runOnce();
  const second = await runOnce();
  return { matches: _canonKey(first) === _canonKey(second), first, second };
}`);
}

/** Emits `<area>.adapter.canon.ts` for a single Canon area (keyed or unkeyed, ghost or non-ghost). */
export function emitGeneralAdapterFile(area: AreaEnv, fullIrArea: IrArea, program: ProgramEnv, manifestCodec: CodecOptions | undefined, cfg: TsAdapterCodegenOptions | undefined): string {
  const plan = buildAreaPlan(area, fullIrArea, program, manifestCodec, cfg);
  const lines: string[] = [`// Generated by Canon — ${plan.area.areaName} General SpecAdapter Factory (do not edit).`, PREAMBLE_TEXT];
  emitTypesAndRows(lines, plan);
  emitCallAndHookTypes(lines, plan);
  emitFactoryAndReplay(lines, plan);
  return lines.join('\n').trimEnd() + '\n';
}
