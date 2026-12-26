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
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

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

const LEGACY_SECTION_HINTS: Readonly<Record<string, { readonly section: string; readonly feature: string }>> = Object.freeze({
  ts_app: { section: '[codegen.ts]', feature: 'app' },
  ts_zod: { section: '[codegen.ts]', feature: 'zod' },
  ts_store: { section: '[codegen.ts]', feature: 'store' },
  ts_adapter: { section: '[codegen.ts]', feature: 'adapter' },
  py_app: { section: '[codegen.python]', feature: 'app' },
  py_pydantic: { section: '[codegen.python]', feature: 'pydantic' },
  py_store: { section: '[codegen.python]', feature: 'store' },
  py_adapter: { section: '[codegen.python]', feature: 'adapter' },
  rs_app: { section: '[codegen.rust]', feature: 'app' },
  rs_serde: { section: '[codegen.rust]', feature: 'serde' },
  rs_store: { section: '[codegen.rust]', feature: 'store' },
  rs_adapter: { section: '[codegen.rust]', feature: 'adapter' },
});

/** Parses and validates the `[codegen]` table in `canon.toml` under Option A (`ts` / `python` / `rust`). */
export function parseManifestCodegenConfig(raw: TomlValue | undefined): CodegenConfig {
  if (raw === undefined) return DEFAULT_CODEGEN_CONFIG;
  const codegenT = asTable(raw, 'codegen');
  for (const key of Object.keys(codegenT)) {
    if (Object.hasOwn(LEGACY_SECTION_HINTS, key)) {
      const hint = LEGACY_SECTION_HINTS[key]!;
      throw new CanonConfigError(
        `Legacy manifest section "[codegen.${key}]" is no longer supported. Use ${hint.section} with features = ["${hint.feature}"] instead.`,
      );
    }
  }
  assertKnownKeys(codegenT, ALLOWED_CODEGEN_KEYS, 'codegen');
  const ts = codegenT.ts !== undefined ? parseTsFamilyCodegenConfig(codegenT.ts) : undefined;
  const python = codegenT.python !== undefined ? parsePythonFamilyCodegenConfig(codegenT.python) : undefined;
  const rust = codegenT.rust !== undefined ? parseRustFamilyCodegenConfig(codegenT.rust) : undefined;
  return {
    ...(ts !== undefined ? { ts } : {}),
    ...(python !== undefined ? { python } : {}),
    ...(rust !== undefined ? { rust } : {}),
  };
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

/** Collects normalized relative output directory prefixes configured for generated code. */
export function collectCodegenOutputDirs(config: {
  readonly project: { readonly gen_dir: string };
  readonly codegen: CodegenConfig;
}): readonly string[] {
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
  addFamilyCfg(config.codegen.python);
  addFamilyCfg(config.codegen.rust);
  return [...dirs].sort();
}

/** Converts a `snake_case` Canon symbol name to `camelCase` while keeping leading/trailing `_` intact. */
export function toCamelFunctionName(name: string): string {
  const lead = name.match(/^_+/)?.[0] ?? '';
  const trail = name.slice(lead.length).match(/_+$/)?.[0] ?? '';
  const core = name.slice(lead.length, name.length - trail.length);
  if (core.length === 0) return name;
  const camel = core.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return `${lead}${camel}${trail}`;
}
