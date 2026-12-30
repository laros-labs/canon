/**
 * General TypeScript adapter factory codegen (`<area>.adapter.canon.ts`).
 * Works for ANY Canon area — keyed or unkeyed, stateless or stateful, with or without ghost fields.
 */

import { codecForType, codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers, type AppCodecMeta } from '../../../core/app-codec.ts';
import { resolveEnumWireBijection } from '../../../core/ir/adapter-enum-plan.ts';
import { extractRawCodecOpts, parseAstCodecOpts, type CodecOptions } from '../../../core/config-codec.ts';
import type { TsFamilyCodegenConfig } from '../../../core/config-codegen.ts';
import { clauseMatchesTarget } from '../../../core/target.ts';
import type { AreaEnv, ProgramEnv } from '../../../core/env.ts';
import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import type { IrAction, IrArea, IrQuery } from '../../../core/ir/types.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import {
  ADAPTER_PREAMBLE_TEXT,
  emitAdapterTypesAndHooks,
  emitFactoryAndReplay,
  type AdapterAreaPlan,
  type AdapterEntityPlan,
  type AdapterEnumCodecPlan,
} from './adapter-factory-emit.ts';
import { collectAreaPubSurface } from './app-modular-pub.ts';
import { tsTypePropKey } from './app-rewrite.ts';
import { buildNameTables, sanitizeIdent, typeKey } from './names.ts';
import { pascalIdent, storeIntUsesBigInt, walkNominalSemTypes, type TsStoreCodegenOptions } from './store-types.ts';

export const DEFAULT_TS_ADAPTER_FILE_SUFFIX = '.adapter.canon.ts';

export interface TsAdapterCodegenOptions {
  readonly out_dir?: string;
  readonly exports?: 'auto' | 'pub_only';
  readonly file_suffix?: string;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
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

function adapterTypeToTS(
  t: SemType,
  plan: AdapterAreaPlan,
  ownerArea = plan.area.areaName,
  useLocalAliases = true,
  seenAlias?: string,
): string {
  const intTs = storeIntUsesBigInt(ownerArea, undefined, plan.cfg as TsStoreCodegenOptions | undefined) ? 'bigint' : 'number';
  if (t.kind === 'refined_alias') {
    const k = typeKey(t.area, t.name);
    const n = useLocalAliases && k !== seenAlias ? plan.tsNameByKey.get(k) : undefined;
    return n ?? adapterTypeToTS(t.base, plan, t.area, useLocalAliases, seenAlias);
  }
  switch (t.kind) {
    case 'unit':
      return 'undefined';
    case 'bool':
      return 'boolean';
    case 'int':
    case 'timestamp':
    case 'duration':
      return intTs;
    case 'decimal':
    case 'string':
    case 'opaque':
      return 'string';
    case 'bytes':
      return 'Uint8Array';
    case 'never':
      return 'never';
    case 'error':
    case 'type_param':
    case 'any_result':
    case 'state':
      return 'unknown';
    case 'interval': {
      const el = adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases);
      return `{ readonly start: ${el}; readonly end: ${el} }`;
    }
    case 'enum':
    case 'subset':
    case 'lattice': {
      const opts = t.kind === 'subset' ? codecForType(t, plan.meta) : codecForTypeEntry(t.area, t.name, plan.meta);
      const mems = wireEnumMembers(t, opts);
      return mems.length > 0 ? mems.map(m => JSON.stringify(m)).join(' | ') : 'never';
    }
    case 'refined':
      return t.base === 'int' ? intTs : 'string';
    case 'tuple':
      return `readonly [${t.elems.map(el => adapterTypeToTS(el, plan, ownerArea, useLocalAliases)).join(', ')}]`;
    case 'record': {
      if (useLocalAliases && t.area !== undefined && t.name !== undefined && typeKey(t.area, t.name) !== seenAlias) {
        const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
        if (n !== undefined) return n;
      }
      const fs = [...t.fields.entries()].map(
        ([fn, ft]) => `readonly ${tsTypePropKey(sanitizeIdent(fn))}: ${adapterTypeToTS(ft, plan, t.area ?? ownerArea, useLocalAliases)}`,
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
          const ps = nf.map(
            f => `readonly ${tsTypePropKey(sanitizeIdent(f.name))}: ${adapterTypeToTS(f.type, plan, t.area, useLocalAliases)}`,
          );
          return `{ readonly kind: ${JSON.stringify(vn)}${ps.length > 0 ? '; ' + ps.join('; ') : ''} }`;
        }
        if (argTs.length === 0) return `{ readonly kind: ${JSON.stringify(vn)} }`;
        return `{ readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${argTs.map(a => adapterTypeToTS(a, plan, t.area, useLocalAliases)).join(', ')}] }`;
      });
      return branches.length > 0 ? branches.join(' | ') : 'never';
    }
    case 'entity':
    case 'atom':
      return `EntityHandle<${JSON.stringify(t.name)}>`;
    case 'option': {
      const el = adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases);
      return needsBoxedOption(t.elem) ? `AdapterOption<${el}>` : `${el} | null`;
    }
    case 'result':
      return `AdapterResult<${adapterTypeToTS(t.ok, plan, ownerArea, useLocalAliases)}, ${adapterTypeToTS(t.err, plan, ownerArea, useLocalAliases)}>`;
    case 'list':
      return `readonly (${adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases)})[]`;
    case 'set':
      return `readonly (${adapterTypeToTS(t.elem, plan, ownerArea, useLocalAliases)})[]`;
    case 'map':
      return `readonly (readonly [${adapterTypeToTS(t.key, plan, ownerArea, useLocalAliases)}, ${adapterTypeToTS(t.value, plan, ownerArea, useLocalAliases)}])[]`;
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
): {
  readonly referencedTypes: readonly { readonly tsName: string; readonly key: string; readonly sem: SemType }[];
  readonly enumCodecs: readonly AdapterEnumCodecPlan[];
} {
  const enumOut = new Map<string, AdapterEnumCodecPlan>();
  const roots: SemType[] = [];
  for (const e of entities) for (const f of e.allFields) roots.push(f.type);
  for (const sf of irArea.stateFields) roots.push(sf.type);
  for (const c of [...actions, ...queries]) {
    for (const p of c.params) roots.push(p.type);
    roots.push(c.returnType, c.errorType);
  }
  for (const td of area.types.values()) if (td.area === area.areaName) roots.push(td.semType);
  const referencedTypes = walkNominalSemTypes(roots, tsNameByKey, (u, k) => {
    if (enumOut.has(k)) return;
    const bij = resolveEnumWireBijection(u, meta);
    enumOut.set(k, {
      key: k,
      tsName: tsNameByKey.get(k) ?? sanitizeIdent(u.name),
      canonMembers: bij.canonMembers,
      wireMembers: bij.wireMembers,
      renamed: bij.renamed,
    });
  });
  return { referencedTypes, enumCodecs: [...enumOut.values()] };
}

function resolveBoundAdapterInt(
  area: AreaEnv,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): 'bigint' | 'number' | undefined {
  for (const clause of area.header.clauses) {
    if (clause.kind !== 'binds_adapter') continue;
    if (!clauseMatchesTarget(clause.forTarget?.name, targetFlavor)) continue;
    const parsed = parseAstCodecOpts(extractRawCodecOpts(clause));
    if (parsed.int === 'number' || parsed.int === 'bigint') return parsed.int;
  }
  return undefined;
}

function buildAreaPlan(
  area: AreaEnv,
  fullIrArea: IrArea,
  program: ProgramEnv,
  manifestCodec: CodecOptions | undefined,
  cfg: TsAdapterCodegenOptions | undefined,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): AdapterAreaPlan {
  const pubOnly = cfg?.exports === 'pub_only';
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
  const meta = resolveAreaAppCodec(area, manifestCodec, targetFlavor, program, cfg as TsFamilyCodegenConfig | undefined);
  const { referencedTypes, enumCodecs } = collectReferencedTypes(area, fullIrArea, actions, queries, tables.tsNameByKey, meta, entities);
  const effectiveInt = resolveBoundAdapterInt(area, targetFlavor) ?? cfg?.int ?? manifestCodec?.int;
  const effectiveCfg: TsAdapterCodegenOptions | undefined =
    cfg !== undefined || effectiveInt !== undefined
      ? { ...(cfg ?? {}), ...(effectiveInt !== undefined ? { int: effectiveInt } : {}) }
      : undefined;
  return {
    area,
    pascal: pascalIdent(area.areaName),
    atoms,
    entities,
    physicalStateFields,
    ghostStateFields,
    hasGhostFields,
    actions,
    queries,
    tsNameByKey: tables.tsNameByKey,
    meta,
    ...(effectiveCfg !== undefined ? { cfg: effectiveCfg } : {}),
    enumCodecs,
    referencedTypes,
  };
}

/** Emits `<area>.adapter.canon.ts` for a single Canon area (keyed or unkeyed, ghost or non-ghost). */
export function emitGeneralAdapterFile(
  area: AreaEnv,
  fullIrArea: IrArea,
  program: ProgramEnv,
  manifestCodec: CodecOptions | undefined,
  cfg: TsAdapterCodegenOptions | undefined,
  targetFlavor: 'typescript' | 'javascript' = 'typescript',
): string {
  const plan = buildAreaPlan(area, fullIrArea, program, manifestCodec, cfg, targetFlavor);
  const lines: string[] = [
    `// Generated by Canon — ${plan.area.areaName} General SpecAdapter Factory (do not edit).`,
    ADAPTER_PREAMBLE_TEXT,
  ];
  emitAdapterTypesAndHooks(lines, plan, adapterTypeToTS);
  emitFactoryAndReplay(lines, plan);
  return lines.join('\n').trimEnd() + '\n';
}
