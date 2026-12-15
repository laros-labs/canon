import {
  extractRawCodecOpts,
  mergeCodecOptions,
  parseAstCodecOpts,
  resolveWireMemberName,
  type CodecOptions,
} from './config-codec.ts';
import type { AreaEnv, ProgramEnv } from './env.ts';
import { clauseMatchesTarget } from './target.ts';
import type { SemType } from './types.ts';

export interface AppCodecMeta {
  readonly areaCodec: CodecOptions;
  readonly byTypeName: ReadonlyMap<string, CodecOptions>;
  readonly localAreaName?: string;
  readonly byAreaName?: ReadonlyMap<string, CodecOptions>;
}

function areaMergedCodec(area: AreaEnv, manifestCodec: CodecOptions | undefined): CodecOptions {
  const areaClause = area.header.clauses.find((c) => c.kind === 'codec');
  return mergeCodecOptions(manifestCodec, parseAstCodecOpts(extractRawCodecOpts(areaClause)));
}

/** Resolves effective `[codec]` + area `codec with { ... }` + per-type `binds schema` codec options. */
export function resolveAreaAppCodec(
  area: AreaEnv,
  manifestCodec?: CodecOptions,
  targetId = 'typescript',
  program?: ProgramEnv,
): AppCodecMeta {
  const areaCodec = areaMergedCodec(area, manifestCodec);
  const byTypeName = new Map<string, CodecOptions>();
  const byAreaName = new Map<string, CodecOptions>();
  const seenAreas = new Set<string>();
  for (const a of program !== undefined ? [area, ...program.areaOrder] : [area]) {
    if (seenAreas.has(a.areaName)) continue;
    seenAreas.add(a.areaName);
    const owningCodec = areaMergedCodec(a, manifestCodec);
    byAreaName.set(a.areaName, owningCodec);
    for (const c of a.header.clauses) {
      if (c.kind !== 'binds_schema' || !clauseMatchesTarget(c.forTarget?.name, targetId)) continue;
      const raw = extractRawCodecOpts(c);
      if (raw !== undefined) {
        byTypeName.set(`${a.areaName}::${c.target.name.name}`, mergeCodecOptions(owningCodec, parseAstCodecOpts(raw)));
      }
    }
  }
  return { areaCodec, byTypeName, localAreaName: area.areaName, byAreaName };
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

/** Returns per-type codec options or falls back to `fallback` (defaulting to area codec). */
export function codecForType(
  t: SemType,
  meta: AppCodecMeta,
  fallback: CodecOptions = meta.areaCodec,
): CodecOptions {
  if ('area' in t && typeof t.area === 'string' && 'name' in t && typeof t.name === 'string') {
    return codecForTypeEntry(t.area, t.name, meta, fallback);
  }
  return fallback;
}

/** Returns wire enum member names after applying `enum_variants` mapping. */
export function wireEnumMembers(
  t: Extract<SemType, { kind: 'enum' | 'lattice' | 'subset' }>,
  opts: CodecOptions,
): readonly string[] {
  return t.members.map((m) => resolveWireMemberName(m, opts));
}

/** Converts an area name (snake_case or kebab-case) to PascalCase for contract symbol prefixes. */
export function pascalAreaName(areaName: string): string {
  return (
    areaName
      .split(/[^A-Za-z0-9]+/)
      .filter((p) => p.length > 0)
      .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
      .join('') || 'Area'
  );
}

/** Disambiguates emitted wire type names that collide with public contract symbol names. */
export function disambiguateAppContractTypeNames<T extends { readonly areaName: string; readonly origName: string; readonly tsName: string }>(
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
  const remapped = orderedTypes.map((td) => ({
    ...td,
    tsName: nameByKey.get(`${td.areaName}::${td.origName}`) ?? td.tsName,
  }));
  return { orderedTypes: remapped, nameByKey };
}
