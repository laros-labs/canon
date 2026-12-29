/**
 * Manifest `[codegen]` schema, validation, and naming helpers (`config-codegen.ts`).
 *
 * Option A unified target families only: `[codegen.ts]` and `[codegen.python]`.
 * Pure module (zero `node:` / `bun:` imports).
 */

import {
  DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX,
  PY_FEATURE_NAMES,
  RUST_FEATURE_NAMES,
  TS_FEATURE_NAMES,
  parsePythonFamilyCodegenConfig,
  parseRustFamilyCodegenConfig,
  parseTsFamilyCodegenConfig,
  type PyFeatureName,
  type PythonFamilyCodegenConfig,
  type RustFamilyCodegenConfig,
  type RustFeatureName,
  type TsAppExportMode,
  type TsAppFunctionCase,
  type TsAppRuntimeMode,
  type TsAppSplitKind,
  type TsAppUnusedPubMode,
  type TsDecimalRuntime,
  type TsFamilyCodegenConfig,
  type TsFeatureName,
  type TsZodCodecsMode,
} from './config-codegen-family.ts';
import {
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
  DEFAULT_PY_PYDANTIC_PUB_ONLY,
  DEFAULT_PY_STORE_FILE_SUFFIX,
  DEFAULT_PY_STORE_PUB_ONLY,
  DEFAULT_RS_ADAPTER_FILE_SUFFIX,
  DEFAULT_RS_FILE_SUFFIX,
  DEFAULT_RS_ORACLE_FILE_SUFFIX,
  DEFAULT_RS_SERDE_FILE_SUFFIX,
  DEFAULT_RS_STORE_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_PUB_ONLY,
  DEFAULT_TS_APP_FILE_SUFFIX,
  DEFAULT_TS_APP_SPLITS,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  DEFAULT_TS_STORE_FILE_SUFFIX,
  DEFAULT_TS_STORE_PUB_ONLY,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_ZOD_PUB_ONLY,
} from './config-codegen-schemas.ts';
import { asTable, assertKnownKeys } from './config-sections.ts';
import { resolveEffectivePythonCodegenConfig, resolveEffectiveRustCodegenConfig, resolveEffectiveTsAreas } from './codegen-auto.ts';
import type { ProgramEnv } from './env.ts';
import { toCamelFunctionName } from './naming.ts';
import { toPosixPath } from './paths.ts';
import { type TomlValue } from './toml.ts';

export {
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
  DEFAULT_PY_PYDANTIC_PUB_ONLY,
  DEFAULT_PY_STORE_FILE_SUFFIX,
  DEFAULT_PY_STORE_PUB_ONLY,
  DEFAULT_RS_ADAPTER_FILE_SUFFIX,
  DEFAULT_RS_FILE_SUFFIX,
  DEFAULT_RS_ORACLE_FILE_SUFFIX,
  DEFAULT_RS_SERDE_FILE_SUFFIX,
  DEFAULT_RS_STORE_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_PUB_ONLY,
  DEFAULT_TS_APP_FILE_SUFFIX,
  DEFAULT_TS_APP_SPLITS,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  DEFAULT_TS_STORE_FILE_SUFFIX,
  DEFAULT_TS_STORE_PUB_ONLY,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX,
  DEFAULT_TS_ZOD_PUB_ONLY,
  PY_FEATURE_NAMES,
  RUST_FEATURE_NAMES,
  TS_FEATURE_NAMES,
  parsePythonFamilyCodegenConfig,
  parseRustFamilyCodegenConfig,
  parseTsFamilyCodegenConfig,
  type PyFeatureName,
  type PythonFamilyCodegenConfig,
  type RustFamilyCodegenConfig,
  type RustFeatureName,
  type TsAppExportMode,
  type TsAppFunctionCase,
  type TsAppRuntimeMode,
  type TsAppSplitKind,
  type TsAppUnusedPubMode,
  type TsDecimalRuntime,
  type TsFamilyCodegenConfig,
  type TsFeatureName,
  type TsZodCodecsMode,
};

export interface CodegenConfig {
  readonly ts?: TsFamilyCodegenConfig;
  readonly python?: PythonFamilyCodegenConfig;
  readonly rust?: RustFamilyCodegenConfig;
}

export const DEFAULT_CODEGEN_CONFIG: CodegenConfig = {};

const ALLOWED_CODEGEN_KEYS = new Set(['ts', 'python', 'rust']);

/** Parses and validates the `[codegen]` table in `canon.toml` under Option A (`ts` / `python` / `rust`). */
export function parseManifestCodegenConfig(raw: TomlValue | undefined): CodegenConfig {
  if (raw === undefined) return DEFAULT_CODEGEN_CONFIG;
  const codegenT = asTable(raw, 'codegen');
  assertKnownKeys(codegenT, ALLOWED_CODEGEN_KEYS, 'codegen');
  const ts = codegenT.ts !== undefined ? parseTsFamilyCodegenConfig(codegenT.ts) : undefined;
  const python = codegenT.python !== undefined ? parsePythonFamilyCodegenConfig(codegenT.python) : undefined;
  const rust = codegenT.rust !== undefined ? parseRustFamilyCodegenConfig(codegenT.rust) : undefined;
  return { ...(ts !== undefined ? { ts } : {}), ...(python !== undefined ? { python } : {}), ...(rust !== undefined ? { rust } : {}) };
}

/** Computes wire enum variant overrides by stripping an explicit prefix or an unambiguous common `prefix_`. */
export function computeStrippedEnumVariants(
  members: readonly string[],
  explicitPrefix?: string,
  autoStrip = false,
): Readonly<Record<string, string>> {
  if (members.length === 0) return {};
  let prefix = '';
  if (explicitPrefix !== undefined) {
    if (explicitPrefix === '') return {};
    prefix = explicitPrefix;
  } else if (autoStrip && members.length >= 2) {
    let common = members[0]!;
    for (let i = 1; i < members.length && common.length > 0; i++) {
      const m = members[i]!;
      let j = 0;
      while (j < common.length && j < m.length && common[j] === m[j]) j++;
      common = common.slice(0, j);
    }
    const lastUnderscore = common.lastIndexOf('_');
    if (lastUnderscore < 0) return {};
    prefix = common.slice(0, lastUnderscore + 1);
  }
  if (prefix.length === 0) return {};

  const stripped = members.map(m => (m.startsWith(prefix) ? m.slice(prefix.length) : m));
  if (stripped.some(s => s.length === 0)) return {};
  if (new Set(stripped).size !== members.length) return {};

  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let i = 0; i < members.length; i++) {
    if (stripped[i] !== members[i]) out[members[i]!] = stripped[i]!;
  }
  return out;
}

/** Resolves the shared `_runtime` output folder for an area using longest matching `runtime_roots` prefix. */
export function resolveTsAppRuntimeDir(areaOutDir: string, runtimeRoots: readonly string[]): string {
  const cleanOut = toPosixPath(areaOutDir.trim()).replace(/\/+$/, '');
  let best = '';
  for (const root of runtimeRoots) {
    const cleanRoot = toPosixPath(root.trim()).replace(/\/+$/, '');
    if (cleanRoot.length > best.length && (cleanOut === cleanRoot || cleanOut.startsWith(`${cleanRoot}/`))) {
      best = cleanRoot;
    }
  }
  return best.length > 0 ? best : areaOutDir;
}

/** Canonical generated TypeScript companion module kinds emitted under `[codegen.ts]`. */
export const TS_GENERATED_COMPANION_KINDS = Object.freeze([
  'rules',
  'transitions',
  'contract',
  'machine',
  'types',
  'ports',
  'externs',
] as const);

/** Collects normalized custom TypeScript generated file suffixes configured in `[codegen.ts]`. */
export function collectTsGeneratedSuffixes(tsCfg?: TsFamilyCodegenConfig): readonly string[] {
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

/** Collects normalized relative output directory prefixes configured for generated code (including `auto_areas`). */
export function collectCodegenOutputDirs(
  config: { readonly project: { readonly gen_dir: string }; readonly codegen: CodegenConfig },
  programOrDerivedTsAreas?: ProgramEnv | Readonly<Record<string, string>>,
): readonly string[] {
  const dirs = new Set<string>();
  const addDir = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const norm = toPosixPath(raw.trim()).replace(/\/+$/, '');
    if (norm.length > 0 && norm !== '.') dirs.add(norm);
  };
  addDir(config.project.gen_dir);
  const addFamilyCfg = (cfg: { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>> } | undefined): void => {
    if (cfg === undefined) return;
    addDir(cfg.out_dir);
    for (const dir of Object.values(cfg.areas)) addDir(dir);
  };
  addFamilyCfg(config.codegen.ts);
  const prog =
    programOrDerivedTsAreas !== undefined && 'areaOrder' in programOrDerivedTsAreas && Array.isArray(programOrDerivedTsAreas.areaOrder)
      ? (programOrDerivedTsAreas as ProgramEnv)
      : undefined;
  const derivedTsAreas =
    programOrDerivedTsAreas === undefined
      ? undefined
      : prog !== undefined
        ? resolveEffectiveTsAreas(config, prog)
        : (programOrDerivedTsAreas as Readonly<Record<string, string>>);
  if (derivedTsAreas !== undefined) {
    for (const dir of Object.values(derivedTsAreas)) addDir(dir);
  }
  addFamilyCfg(prog !== undefined ? resolveEffectivePythonCodegenConfig(config.codegen.python, prog) : config.codegen.python);
  addFamilyCfg(prog !== undefined ? resolveEffectiveRustCodegenConfig(config.codegen.rust, prog) : config.codegen.rust);
  return [...dirs].sort();
}

export { toCamelFunctionName };
