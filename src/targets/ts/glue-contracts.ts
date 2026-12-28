/**
 * Generated-contract path recognition and declaring-area inference helpers
 * for TypeScript Host Glue `E826` structural evidence.
 */

import { deriveAutoCodegenAreas } from '../../core/codegen-auto.ts';
import type { CanonConfig } from '../../core/config.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { isConventionalGeneratedFilePath, matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';

export interface ContractResolutionEnv {
  readonly config: CanonConfig;
  readonly program: ProgramEnv;
  readonly lockMap: ReadonlyMap<string, string> | null;
  readonly resolveModule: (importerRel: string, specifier: string) => string | null;
}

const GENERIC_CONTRACT_NAMES = new Set([
  'index',
  'ports',
  'port',
  'store',
  'stores',
  'types',
  'rules',
  'transitions',
  'machine',
  'zod',
  'zod-codec',
  'zod_codec',
  'codec',
  'codecs',
  'adapter',
  'adapters',
  'contracts',
  'contract',
  'schema',
  'schemas',
  'gen',
  'generated',
  'canon',
  'src',
  'lib',
  'app',
  'bridge',
  'envelope',
  'ffi',
  'surface',
]);

/** Collects normalized custom TypeScript generated file suffixes configured in `[codegen.ts]`. */
function collectConfiguredTsSuffixes(config: CanonConfig): readonly string[] {
  const tsCfg = config.codegen.ts;
  const out = new Set<string>([
    '.store.canon.ts',
    '.zod-codec.canon.ts',
    '.zod.canon.ts',
    '.ports.canon.ts',
    '.externs.canon.ts',
    '.adapter.canon.ts',
    '.canon.ts',
    '.canon.mts',
    '.canon.cts',
    '.gen.ts',
    '.gen.mts',
    '.gen.cts',
  ]);
  const add = (s: string | undefined): void => {
    if (s !== undefined && s.trim().length > 0) out.add(s.trim().toLowerCase());
  };
  add(tsCfg?.file_suffix);
  add(tsCfg?.zod_file_suffix);
  add(tsCfg?.zod_codec_file_suffix);
  add(tsCfg?.store_file_suffix);
  add(tsCfg?.adapter_file_suffix);
  return [...out].sort((a, b) => b.length - a.length);
}

function matchConfiguredAreaDir(normPath: string, config: CanonConfig, derivedTsAreas?: Readonly<Record<string, string>>): string | null {
  const areas = derivedTsAreas ?? config.codegen.ts?.areas;
  if (areas === undefined) return null;
  let bestArea: string | null = null;
  let bestLen = -1;
  for (const [areaName, rawDir] of Object.entries(areas)) {
    const clean = toPosixPath(rawDir.trim())
      .replace(/^(?:\.\/)+/, '')
      .replace(/\/+$/, '');
    if (clean.length === 0 || clean === '.') continue;
    if (matchesFolderPrefix(normPath, clean) && clean.length > bestLen) {
      bestArea = areaName;
      bestLen = clean.length;
    }
  }
  return bestArea;
}

function stripGeneratedSuffix(basename: string, suffixes: readonly string[]): string {
  const lower = basename.toLowerCase();
  for (const suf of suffixes) {
    if (lower.endsWith(suf) && basename.length > suf.length) {
      return basename.slice(0, basename.length - suf.length);
    }
  }
  return basename.replace(/\.(?:generated|gen|canon)\.(?:[cm]?ts)$/i, '').replace(/\.(?:[cm]?ts)$/i, '');
}

/** Checks whether a resolved workspace-relative path points to a generated Canon contract file. */
export function isGeneratedContractPath(normPath: string, env: ContractResolutionEnv): boolean {
  const clean = toPosixPath(normPath).replace(/^(?:\.\/)+/, '');
  if (env.lockMap !== null && env.lockMap.has(clean)) return true;
  if (isConventionalGeneratedFilePath(clean)) return true;
  const lower = clean.toLowerCase();
  for (const suf of collectConfiguredTsSuffixes(env.config)) {
    if (lower.endsWith(suf)) return true;
  }
  if (/\.(?:[a-z0-9_-]+\.)?canon\.(?:[cm]?ts)$/i.test(lower)) return true;
  const derivedAreas =
    env.config.codegen.ts?.auto_areas === true ? deriveAutoCodegenAreas(env.program, env.config.codegen.ts.areas) : undefined;
  return matchConfiguredAreaDir(clean, env.config, derivedAreas) !== null;
}

/** Infers the declaring Canon area for a resolved generated contract path. */
export function inferContractDeclaredArea(normPath: string, env: ContractResolutionEnv): string | null {
  const clean = toPosixPath(normPath).replace(/^(?:\.\/)+/, '');
  const derivedAreas =
    env.config.codegen.ts?.auto_areas === true ? deriveAutoCodegenAreas(env.program, env.config.codegen.ts.areas) : undefined;
  const cfgArea = matchConfiguredAreaDir(clean, env.config, derivedAreas);
  if (cfgArea !== null) return cfgArea;

  const segments = clean.split('/').filter(s => s.length > 0);
  if (segments.length === 0) return null;
  const suffixes = collectConfiguredTsSuffixes(env.config);
  const rawStem = stripGeneratedSuffix(segments[segments.length - 1]!, suffixes);
  const stemLower = rawStem.toLowerCase();
  const stemTrimmed = stemLower.replace(
    /(?:[._-](?:ports?|store|zod(?:-codec)?|codecs?|adapter|types?|rules?|transitions?|machine|contracts?|schemas?))+$/i,
    '',
  );

  const knownAreas = new Map<string, string>();
  for (const areaName of env.program.areas.keys()) {
    knownAreas.set(areaName.toLowerCase(), areaName);
  }

  if (knownAreas.has(stemLower)) return knownAreas.get(stemLower)!;
  if (stemTrimmed.length > 0 && knownAreas.has(stemTrimmed)) return knownAreas.get(stemTrimmed)!;

  for (let i = segments.length - 2; i >= 0; i--) {
    const segLower = segments[i]!.toLowerCase();
    if (knownAreas.has(segLower)) return knownAreas.get(segLower)!;
  }

  if (stemTrimmed.length > 0 && !GENERIC_CONTRACT_NAMES.has(stemTrimmed)) {
    return stemTrimmed;
  }
  if (stemLower.length > 0 && !GENERIC_CONTRACT_NAMES.has(stemLower)) {
    return stemLower;
  }
  for (let i = segments.length - 2; i >= 0; i--) {
    const segLower = segments[i]!.toLowerCase();
    if (!GENERIC_CONTRACT_NAMES.has(segLower)) return segLower;
  }
  return null;
}
