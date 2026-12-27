import {
  DEFAULT_CODEC_CONFIG,
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveUnionVariantWireTag,
  resolveWireMemberName,
  type CodecOptions,
} from './config-codec.ts';
import { computeStrippedEnumVariants, type TsFamilyCodegenConfig } from './config-codegen.ts';
import { isExternalArea, type AreaEnv, type ProgramEnv } from './env.ts';
import { typeKey } from './ir/name-tables.ts';
import { clauseMatchesTarget } from './target.ts';
import { unwrapType, type SemType } from './types.ts';

export interface AppCodecMeta {
  readonly areaCodec: CodecOptions;
  readonly byTypeName: ReadonlyMap<string, CodecOptions>;
  readonly localAreaName?: string;
  readonly byAreaName?: ReadonlyMap<string, CodecOptions>;
  readonly area?: AreaEnv;
  readonly program?: ProgramEnv;
}

function areaMergedCodec(area: AreaEnv, manifestCodec: CodecOptions | undefined): CodecOptions {
  const areaClause = area.header.clauses.find(c => c.kind === 'codec');
  return mergeCodecOptions(manifestCodec, parseAstCodecOpts(extractRawCodecOpts(areaClause)));
}

function tsAppAreaCodec(area: AreaEnv, manifestCodec: CodecOptions | undefined, tsAppCfg?: TsFamilyCodegenConfig): CodecOptions {
  const effectiveManifest = isExternalArea(area) ? (area.depManifestCodec ?? DEFAULT_CODEC_CONFIG) : manifestCodec;
  const manifestWithGlobalInt =
    !isExternalArea(area) && tsAppCfg?.int !== undefined
      ? mergeCodecOptions(effectiveManifest, { int: tsAppCfg.int })
      : effectiveManifest;
  const base = areaMergedCodec(area, manifestWithGlobalInt);
  if (tsAppCfg === undefined || isExternalArea(area)) return base;
  const bigintAreas = tsAppCfg.bigint_areas ?? [];
  const bigintTypes = tsAppCfg.bigint_types ?? [];
  const override: CodecOptions = {
    ...(bigintAreas.includes(area.areaName) ? { int: 'bigint' as const } : {}),
    ...(bigintTypes.includes('Timestamp') ? { timestamp_int: 'bigint' as const } : {}),
    ...(bigintTypes.includes('Duration') ? { duration_int: 'bigint' as const } : {}),
  };
  return mergeCodecOptions(base, override);
}

function isIdentityPreservingBigintTarget(t: SemType): boolean {
  return t.kind === 'refined_alias' || t.kind === 'record' || t.kind === 'union' || t.kind === 'entity' || t.kind === 'atom';
}

/** Rejects `bigint_types` entries targeting plain or range-refined aliases whose identity is erased. */
export function validateTsAppBigintTypes(program: ProgramEnv, tsAppCfg?: TsFamilyCodegenConfig): void {
  const configured = tsAppCfg?.bigint_types;
  if (configured === undefined || configured.length === 0) return;
  const bigintTypes = new Set(configured);
  for (const a of program.areaOrder) {
    for (const t of a.types.values()) {
      const key = `${a.areaName}::${t.name}`;
      if (!bigintTypes.has(key) && !bigintTypes.has(t.name)) continue;
      if (!isIdentityPreservingBigintTarget(t.semType)) {
        throw new Error(
          `[codegen.ts].bigint_types entry "${bigintTypes.has(key) ? key : t.name}" targets a plain or range-refined alias ("${t.name}"), whose alias identity is erased at usage sites. Use a \`where\`-refined alias, \`bigint_areas\`, or \`int = "bigint"\` instead.`,
        );
      }
    }
  }
}

/** Resolves effective `[codec]` + area `codec with { ... }` + per-type `binds schema` + `[codegen.ts]` codec options. */
export function resolveAreaAppCodec(
  area: AreaEnv,
  manifestCodec?: CodecOptions,
  targetId = 'typescript',
  program?: ProgramEnv,
  tsAppCfg?: TsFamilyCodegenConfig,
): AppCodecMeta {
  const areaCodec = tsAppAreaCodec(area, manifestCodec, tsAppCfg);
  const byTypeName = new Map<string, CodecOptions>();
  const byAreaName = new Map<string, CodecOptions>();
  const allAreas: AreaEnv[] = [];
  const seenAreas = new Set<string>();
  for (const a of program !== undefined ? [area, ...program.areaOrder] : [area]) {
    if (seenAreas.has(a.areaName)) continue;
    seenAreas.add(a.areaName);
    allAreas.push(a);
    const owningCodec = tsAppAreaCodec(a, manifestCodec, tsAppCfg);
    byAreaName.set(a.areaName, owningCodec);
    for (const t of a.types.values()) {
      if (t.codecOpts !== undefined) {
        byTypeName.set(`${a.areaName}::${t.name}`, mergeCodecOptions(owningCodec, parseAstCodecOpts(t.codecOpts)));
      }
    }
    for (const c of a.header.clauses) {
      if (c.kind !== 'binds_schema' || !clauseMatchesTarget(c.forTarget?.name, targetId)) continue;
      const raw = extractRawCodecOpts(c);
      if (raw !== undefined) {
        const key = `${a.areaName}::${c.target.name.name}`;
        const base = byTypeName.get(key) ?? owningCodec;
        byTypeName.set(key, mergeCodecOptions(base, parseAstCodecOpts(raw)));
      }
    }
  }
  if (tsAppCfg !== undefined) {
    const bigintTypes = new Set(tsAppCfg.bigint_types ?? []);
    const enumPrefixes = tsAppCfg.enum_prefixes ?? {};
    const autoStrip = tsAppCfg.enum_strip_prefix === true;
    for (const a of allAreas) {
      if (isExternalArea(a)) continue;
      const owningCodec = byAreaName.get(a.areaName) ?? areaCodec;
      for (const t of a.types.values()) {
        const key = `${a.areaName}::${t.name}`;
        const cur = byTypeName.get(key) ?? owningCodec;
        let next = cur;
        const u = unwrapType(t.semType);
        if ((u.kind === 'enum' && u.intValues === undefined) || u.kind === 'lattice') {
          const hasExplicitVariant = cur.enum_variants !== undefined && u.members.some(m => Object.hasOwn(cur.enum_variants!, m));
          if (!hasExplicitVariant) {
            const explicitPrefix = Object.hasOwn(enumPrefixes, key)
              ? enumPrefixes[key]
              : Object.hasOwn(enumPrefixes, t.name)
                ? enumPrefixes[t.name]
                : undefined;
            const stripped = computeStrippedEnumVariants(u.members, explicitPrefix, autoStrip);
            if (Object.keys(stripped).length > 0) {
              next = { ...next, enum_variants: { ...stripped, ...next.enum_variants } };
            }
          }
        }
        if ((bigintTypes.has(key) || bigintTypes.has(t.name)) && isIdentityPreservingBigintTarget(t.semType)) {
          next = { ...next, int: 'bigint' };
        }
        if (next !== cur) byTypeName.set(key, next);
      }
    }
  }
  for (const a of allAreas) {
    const owningCodec = byAreaName.get(a.areaName) ?? areaCodec;
    for (const t of a.types.values()) {
      const u = unwrapType(t.semType);
      if (u.kind !== 'subset') continue;
      const parentOpts = byTypeName.get(`${u.parentEnum.area}::${u.parentEnum.name}`) ?? byAreaName.get(u.parentEnum.area);
      if (parentOpts?.enum_variants === undefined) continue;
      const key = `${a.areaName}::${t.name}`;
      const cur = byTypeName.get(key) ?? owningCodec;
      byTypeName.set(key, { ...cur, enum_variants: { ...parentOpts.enum_variants, ...cur.enum_variants } });
    }
  }
  return { areaCodec, byTypeName, localAreaName: area.areaName, byAreaName, area, ...(program !== undefined ? { program } : {}) };
}

/** Resolves codec options for a (possibly imported) `area::type` entry, falling back to the owning area codec. */
export function codecForTypeEntry(
  areaName: string,
  typeName: string,
  meta: AppCodecMeta,
  fallback: CodecOptions = meta.areaCodec,
): CodecOptions {
  return (
    meta.byTypeName.get(`${areaName}::${typeName}`) ??
    (meta.localAreaName !== undefined && areaName !== meta.localAreaName ? meta.byAreaName?.get(areaName) : undefined) ??
    fallback
  );
}

/** Returns per-type codec options or falls back to parent enum / owning area / `fallback`. */
export function codecForType(t: SemType, meta: AppCodecMeta, fallback: CodecOptions = meta.areaCodec): CodecOptions {
  if (t.kind === 'subset') {
    const direct = meta.byTypeName.get(`${t.area}::${t.name}`);
    if (direct !== undefined) return direct;
    const parent = meta.byTypeName.get(`${t.parentEnum.area}::${t.parentEnum.name}`) ?? meta.byAreaName?.get(t.parentEnum.area);
    if (parent !== undefined) return parent;
    return codecForTypeEntry(t.area, t.name, meta, fallback);
  }
  if ('area' in t && typeof t.area === 'string' && 'name' in t && typeof t.name === 'string') {
    return codecForTypeEntry(t.area, t.name, meta, fallback);
  }
  return fallback;
}

/** Returns wire enum member names after applying `enum_variants` mapping. */
export function wireEnumMembers(t: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>, opts: CodecOptions): readonly string[] {
  return t.members.map(m => resolveWireMemberName(m, opts));
}

/** Converts an area name (snake_case or kebab-case) to PascalCase for contract symbol prefixes. */
export function pascalAreaName(areaName: string): string {
  return (
    areaName
      .split(/[^A-Za-z0-9]+/)
      .filter(p => p.length > 0)
      .map(p => p.charAt(0).toUpperCase() + p.slice(1))
      .join('') || 'Area'
  );
}

/** Disambiguates emitted wire type names that collide with public contract symbol names. */
export function disambiguateAppContractTypeNames<
  T extends { readonly areaName: string; readonly origName: string; readonly tsName: string },
>(
  orderedTypes: readonly T[],
  reserved: ReadonlySet<string>,
): { readonly orderedTypes: readonly T[]; readonly nameByKey: Map<string, string> } {
  const used = new Set<string>(reserved);
  const nameByKey = new Map<string, string>();
  for (const td of orderedTypes) {
    let wName = td.tsName;
    if (used.has(wName)) {
      wName = `${td.tsName}_Type`;
      while (used.has(wName)) wName = `${wName}_`;
    }
    used.add(wName);
    nameByKey.set(`${td.areaName}::${td.origName}`, wName);
  }
  const remapped = orderedTypes.map(td => ({ ...td, tsName: nameByKey.get(`${td.areaName}::${td.origName}`) ?? td.tsName }));
  return { orderedTypes: remapped, nameByKey };
}

/** Collects `rec ... depth N` limits by type key (`area::Name`) across `[area, ...program.areaOrder]`. */
export function collectRecMaxDepthByKey(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const a of [area, ...program.areaOrder]) {
    for (const d of a.spec.decls) {
      if (d.kind === 'TypeDecl' || d.kind === 'RecordDecl') {
        const depth = a.types.get(d.name.name)?.maxDepth ?? d.maxDepth?.value;
        if (depth !== undefined) out.set(typeKey(a.areaName, d.name.name), depth);
      }
    }
  }
  return out;
}

/** Returns `true` when `t` reaches `targetKey` (`area::Name`) through any composite or named `SemType` descendant. */
export function semTypeContainsTarget(t: SemType, targetKey: string, seen: Set<string> = new Set()): boolean {
  if (t.kind === 'refined_alias') return typeKey(t.area, t.name) === targetKey || semTypeContainsTarget(t.base, targetKey, seen);
  const u = unwrapType(t);
  if ('area' in u && 'name' in u && typeof u.area === 'string' && typeof u.name === 'string') {
    const k = typeKey(u.area, u.name);
    if (k === targetKey) return true;
    if (seen.has(k)) return false;
    seen.add(k);
  }
  switch (u.kind) {
    case 'option':
    case 'list':
    case 'set':
      return semTypeContainsTarget(u.elem, targetKey, seen);
    case 'result':
      return semTypeContainsTarget(u.ok, targetKey, seen) || semTypeContainsTarget(u.err, targetKey, seen);
    case 'tuple':
      return u.elems.some(e => semTypeContainsTarget(e, targetKey, seen));
    case 'map':
      return semTypeContainsTarget(u.key, targetKey, seen) || semTypeContainsTarget(u.value, targetKey, seen);
    case 'record':
      return [...u.fields.values()].some(ft => semTypeContainsTarget(ft, targetKey, seen));
    case 'union':
      return [...u.variants.entries()].some(([vn, ats]) =>
        (u.namedVariants?.get(vn)?.map(f => f.type) ?? ats).some(a => semTypeContainsTarget(a, targetKey, seen)),
      );
    default:
      return false;
  }
}

/** Computes union wire tag field and literal tag using legacy defaults when no named variants or tag options are set. */
export function resolveUnionTagMeta(
  vn: string,
  unionHasNamed: boolean,
  opts: CodecOptions,
): { readonly tagField: string; readonly wireTag: string | boolean } {
  const vCfg = opts.variants?.[vn];
  const useNewTag = vCfg !== undefined || unionHasNamed || opts.tag_field !== undefined || opts.strip_prefix !== undefined;
  return {
    tagField: (vCfg?.tag_field ? vCfg.tag_field : undefined) ?? (useNewTag ? (opts.tag_field ?? 'tag') : 'kind'),
    wireTag: vCfg?.tag ?? (useNewTag ? resolveUnionVariantWireTag(vn, opts) : vn),
  };
}

/** Creates a memoized per-area lookup over `program.areas` for external dependency export tables. */
export function createDepAreaExportLookup<T>(
  program: ProgramEnv,
  compute: (depArea: AreaEnv, program: ProgramEnv) => T,
): (areaName: string) => T | undefined {
  const cache = new Map<string, T>();
  return areaName => {
    const existing = cache.get(areaName);
    if (existing !== undefined) return existing;
    const depArea = program.areas.get(areaName);
    if (depArea === undefined) return undefined;
    const computed = compute(depArea, program);
    cache.set(areaName, computed);
    return computed;
  };
}
