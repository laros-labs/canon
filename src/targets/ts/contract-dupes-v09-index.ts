/**
 * Metadata index builder for v0.9 contract duplicate detection (`contract-dupes-v09.ts`).
 */

import { posix as pathPosix } from 'node:path';
import { codecForTypeEntry, resolveAreaAppCodec, wireEnumMembers, type AppCodecMeta } from '../../core/app-codec.ts';
import type { CanonConfig } from '../../core/config.ts';
import { resolveWireFieldName, type CodecOptions } from '../../core/config-codec.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { toPosixPath } from '../../core/paths.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { unwrapType } from '../../core/types.ts';
import { resolveUnionTagMeta } from './codegen/app-codec-wire.ts';
import { collectAreaPubSurface } from './codegen/app-modular-pub.ts';
import { sanitizeIdent, typeKey } from './codegen/names.ts';
import { membershipKey, type GeneratedContractIndex, type GeneratedFiniteContract } from './contract-index.ts';

const GENERATED_V09_SUFFIX_RE = /\.(?:zod|store|adapter|commands|inmemory|adapter-hooks|canon|gen)\.(?:ts|tsx|mts|cts)$/i;

export interface RecordContractMeta {
  readonly typeKey: string;
  readonly area: string;
  readonly name: string;
  readonly wireFields: readonly string[];
  readonly fieldSetKey: string;
}

export interface TaggedUnionContractMeta {
  readonly typeKey: string;
  readonly area: string;
  readonly name: string;
  readonly tagField: string;
  readonly wireTags: readonly string[];
  readonly tagSetKey: string;
}

export interface V09ContractMetaIndex {
  readonly recordsByFieldSet: ReadonlyMap<string, readonly RecordContractMeta[]>;
  readonly unionsByTagSet: ReadonlyMap<string, readonly TaggedUnionContractMeta[]>;
  readonly finiteByMembership: ReadonlyMap<string, readonly GeneratedFiniteContract[]>;
  readonly lattices: readonly GeneratedFiniteContract[];
  readonly boundSchemaExports: ReadonlySet<string>;
}

export function keyOfSorted(items: readonly string[]): string {
  return Array.from(new Set(items)).sort(compareCodePoints).join('\u0000');
}

function pushToMap<T>(map: Map<string, T[]>, key: string, item: T): void {
  const existing = map.get(key);
  if (existing !== undefined) existing.push(item);
  else map.set(key, [item]);
}

function normalizeBoundModulePath(areaFile: string, moduleSpec: string): string {
  const rawMod = moduleSpec.replace(/\\/g, '/');
  const isRel = rawMod.startsWith('./') || rawMod.startsWith('../');
  const cleanArea = toPosixPath(areaFile);
  const cleanMod = toPosixPath(moduleSpec);
  const joined = isRel ? pathPosix.join(pathPosix.dirname(cleanArea), rawMod) : cleanMod;
  return pathPosix.normalize(joined).replace(/^(?:\.\/)+/, '');
}

/** Returns true when `normPath` ends with a Canon-generated module suffix. */
export function isGeneratedV09Suffix(normPath: string): boolean {
  return GENERATED_V09_SUFFIX_RE.test(normPath);
}

/** Builds metadata for v0.9 record, tagged-union, lattice, enum, and `binds schema` checks. */
export function buildV09ContractMetaIndex(
  program: ProgramEnv,
  config: CanonConfig,
  finiteIndex: GeneratedContractIndex,
): V09ContractMetaIndex {
  const recordsByFieldSet = new Map<string, RecordContractMeta[]>();
  const unionsByTagSet = new Map<string, TaggedUnionContractMeta[]>();
  const fallbackFiniteByMembership = new Map<string, GeneratedFiniteContract[]>();
  const fallbackLattices: GeneratedFiniteContract[] = [];
  const boundSchemaExports = new Set<string>();
  const tsAppCfg = config.codegen.ts?.features?.includes('app') ? config.codegen.ts : undefined;
  const metaCache = new Map<string, AppCodecMeta>();

  const pubOnly = tsAppCfg?.exports === 'pub_only';
  for (const area of program.areaOrder) {
    for (const cl of area.header.clauses) {
      if (cl.kind !== 'binds_schema') continue;
      const modPath = normalizeBoundModulePath(area.file, cl.endpoint.module.value);
      boundSchemaExports.add(`${modPath}::${cl.endpoint.exportName.name}`);
    }
    const pubTypes = pubOnly ? collectAreaPubSurface(area).pubTypes : null;
    let areaMeta = metaCache.get(area.areaName);
    if (areaMeta === undefined) {
      areaMeta = resolveAreaAppCodec(area, config.codec, 'typescript', program, tsAppCfg);
      metaCache.set(area.areaName, areaMeta);
    }
    for (const td of area.types.values()) {
      if (td.area !== area.areaName || td.isAlias === true) continue;
      if (pubTypes !== null && !pubTypes.has(td.name)) continue;
      const u = unwrapType(td.semType);
      const opts: CodecOptions = codecForTypeEntry(td.area, td.name, areaMeta);
      if (u.kind === 'record' && u.fields.size >= 2) {
        const wireFields = [...u.fields.keys()].map(fn => resolveWireFieldName(fn, opts));
        const rec: RecordContractMeta = {
          typeKey: typeKey(td.area, td.name),
          area: td.area,
          name: td.name,
          wireFields,
          fieldSetKey: keyOfSorted(wireFields),
        };
        pushToMap(recordsByFieldSet, rec.fieldSetKey, rec);
      } else if (
        u.kind === 'union' &&
        u.variants.size >= 2 &&
        opts.union_style !== 'untagged_exclusive' &&
        opts.union_style !== 'untagged'
      ) {
        const entries = [...u.variants.entries()];
        const hasNamed = u.namedVariants !== undefined && u.namedVariants.size > 0;
        const tagMetas = entries.map(([vn]) => resolveUnionTagMeta(vn, hasNamed, opts));
        const tagField = tagMetas[0]!.tagField;
        if (tagMetas.every(tm => tm.tagField === tagField)) {
          const wireTags = tagMetas.map(tm => String(tm.wireTag));
          const uMeta: TaggedUnionContractMeta = {
            typeKey: typeKey(td.area, td.name),
            area: td.area,
            name: td.name,
            tagField,
            wireTags,
            tagSetKey: `${tagField}\u0001${keyOfSorted(wireTags)}`,
          };
          pushToMap(unionsByTagSet, uMeta.tagSetKey, uMeta);
          if (tagField !== 'kind') pushToMap(unionsByTagSet, `kind\u0001${keyOfSorted(wireTags)}`, uMeta);
        }
      } else if (finiteIndex.contracts.length === 0 && (u.kind === 'enum' || u.kind === 'subset' || u.kind === 'lattice')) {
        const mems = wireEnumMembers(u, opts);
        const mk = membershipKey(mems);
        const synth: GeneratedFiniteContract = {
          typeKey: typeKey(td.area, td.name),
          area: td.area,
          semanticName: td.name,
          generatedName: sanitizeIdent(td.name),
          kind: u.kind,
          members: mems,
          membershipKey: mk,
          orderedKey: mems.join('\u0000'),
          visibility: 'contract_exported',
          emissions: [],
          sourceFile: area.file,
        };
        pushToMap(fallbackFiniteByMembership, mk, synth);
        if (u.kind === 'lattice') fallbackLattices.push(synth);
      }
    }
  }

  const finiteByMembership = finiteIndex.contracts.length > 0 ? finiteIndex.byMembership : fallbackFiniteByMembership;
  const lattices = finiteIndex.contracts.length > 0 ? finiteIndex.contracts.filter(c => c.kind === 'lattice') : fallbackLattices;
  return { recordsByFieldSet, unionsByTagSet, finiteByMembership, lattices, boundSchemaExports };
}
