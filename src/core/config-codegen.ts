/**
 * Manifest `[codegen]` schema, validation, and naming helpers (`config-codegen.ts`).
 *
 * Option A unified target families only: `[codegen.ts]` and `[codegen.python]`.
 * Pure module (zero `node:` / `bun:` imports).
 */

import {
  CODEGEN_SHARED_DEFAULT_KEYS,
  DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX,
  PY_FEATURE_NAMES,
  RUST_FEATURE_NAMES,
  TS_FEATURE_NAMES,
  UNIVERSAL_FEATURE_NAMES,
  parseCodegenSharedDefaults,
  parsePythonFamilyCodegenConfig,
  parseRustFamilyCodegenConfig,
  parseTsFamilyCodegenConfig,
  type CodegenSharedDefaults,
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
  type UniversalFeatureName,
} from './config-codegen-family.ts';
import {
  DEFAULT_JS_ADAPTER_FILE_SUFFIX,
  DEFAULT_JS_FILE_SUFFIX,
  DEFAULT_JS_STORE_FILE_SUFFIX,
  DEFAULT_JS_ZOD_CODEC_FILE_SUFFIX,
  DEFAULT_JS_ZOD_FILE_SUFFIX,
  DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR,
  JS_FEATURE_NAMES,
  parseJsFamilyCodegenConfig,
  parseMarkdownCodegenConfig,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
  type MarkdownAudience,
  type MarkdownCodegenConfig,
  type MarkdownLangSetting,
  type MarkdownLangTarget,
  type MarkdownLayout,
} from './config-codegen-markdown.ts';
import {
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_APP_FILE_SUFFIX,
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
  parseAreasTable,
  parseEnumOption,
  validateSafeRelDir,
} from './config-codegen-schemas.ts';
import type { CodecJsonSchemaMode, CodecJsonSchemaRecursionMode } from './config-codec.ts';
import { asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import {
  resolveEffectiveJsCodegenConfig,
  resolveEffectivePythonCodegenConfig,
  resolveEffectiveRustCodegenConfig,
  resolveEffectiveTsAreas,
} from './codegen-auto.ts';
import type { ProgramEnv } from './env.ts';
import { toCamelFunctionName } from './naming.ts';
import { toPosixPath } from './paths.ts';
import { type TomlValue } from './toml.ts';

export {
  CODEGEN_SHARED_DEFAULT_KEYS,
  DEFAULT_JS_ADAPTER_FILE_SUFFIX,
  DEFAULT_JS_FILE_SUFFIX,
  DEFAULT_JS_STORE_FILE_SUFFIX,
  DEFAULT_JS_ZOD_CODEC_FILE_SUFFIX,
  DEFAULT_JS_ZOD_FILE_SUFFIX,
  DEFAULT_MARKDOWN_PACKAGE_DOCS_DIR,
  JS_FEATURE_NAMES,
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_APP_FILE_SUFFIX,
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
  UNIVERSAL_FEATURE_NAMES,
  parseCodegenSharedDefaults,
  parseJsFamilyCodegenConfig,
  parseMarkdownCodegenConfig,
  parsePythonFamilyCodegenConfig,
  parseRustFamilyCodegenConfig,
  parseTsFamilyCodegenConfig,
  type CodegenSharedDefaults,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
  type MarkdownAudience,
  type MarkdownCodegenConfig,
  type MarkdownLangSetting,
  type MarkdownLangTarget,
  type MarkdownLayout,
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
  type UniversalFeatureName,
};

export interface JsonSchemaCodegenConfig {
  readonly out_dir?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly json_schema?: CodecJsonSchemaMode;
  readonly json_schema_recursion?: CodecJsonSchemaRecursionMode;
}

const ALLOWED_JSON_SCHEMA_CODEGEN_KEYS = new Set(['out_dir', 'areas', 'json_schema', 'json_schema_recursion']);

/** Parses and validates `[codegen.json-schema]` in `canon.toml`. */
export function parseJsonSchemaCodegenConfig(raw: TomlValue): JsonSchemaCodegenConfig {
  const section = 'codegen.json-schema';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_JSON_SCHEMA_CODEGEN_KEYS, section);
  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const jsonSchema = parseEnumOption(t, section, 'json_schema', ['best_effort', 'strict'] as const);
  const jsonSchemaRecursion = parseEnumOption(t, section, 'json_schema_recursion', ['unroll', 'cyclic_ref'] as const);
  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    areas,
    ...(jsonSchema !== undefined ? { json_schema: jsonSchema } : {}),
    ...(jsonSchemaRecursion !== undefined ? { json_schema_recursion: jsonSchemaRecursion } : {}),
  };
}

export interface CodegenConfig {
  readonly defaults?: CodegenSharedDefaults;
  readonly ts?: TsFamilyCodegenConfig;
  readonly js?: JsFamilyCodegenConfig;
  readonly python?: PythonFamilyCodegenConfig;
  readonly rust?: RustFamilyCodegenConfig;
  readonly markdown?: MarkdownCodegenConfig;
  readonly json_schema?: JsonSchemaCodegenConfig;
  readonly custom?: Readonly<Record<string, Readonly<Record<string, TomlValue>>>>;
}

export const DEFAULT_CODEGEN_CONFIG: CodegenConfig = {};

export const BUILTIN_CODEGEN_KEYS: ReadonlySet<string> = new Set(['ts', 'js', 'python', 'rust', 'markdown', 'json-schema']);

/**
 * Parses and validates the `[codegen]` table in `canon.toml`.
 * Top-level shared default keys under `[codegen]` are validated and inherited into
 * built-in language target tables (`ts`, `js`, `python`, `rust`); additional
 * `[codegen.<custom>]` tables are preserved under `custom` for registered emitters.
 */
export function parseManifestCodegenConfig(raw: TomlValue | undefined): CodegenConfig {
  if (raw === undefined) return DEFAULT_CODEGEN_CONFIG;
  const codegenT = asTable(raw, 'codegen');
  const defaults = parseCodegenSharedDefaults(codegenT);
  const ts = codegenT.ts !== undefined ? parseTsFamilyCodegenConfig(codegenT.ts, defaults) : undefined;
  const js = codegenT.js !== undefined ? parseJsFamilyCodegenConfig(codegenT.js, defaults) : undefined;
  const python = codegenT.python !== undefined ? parsePythonFamilyCodegenConfig(codegenT.python, defaults) : undefined;
  const rust = codegenT.rust !== undefined ? parseRustFamilyCodegenConfig(codegenT.rust, defaults) : undefined;
  const markdown = codegenT.markdown !== undefined ? parseMarkdownCodegenConfig(codegenT.markdown) : undefined;
  const jsonSchema = codegenT['json-schema'] !== undefined ? parseJsonSchemaCodegenConfig(codegenT['json-schema']) : undefined;
  let custom: Record<string, Readonly<Record<string, TomlValue>>> | undefined;
  for (const [key, val] of Object.entries(codegenT)) {
    if (BUILTIN_CODEGEN_KEYS.has(key) || CODEGEN_SHARED_DEFAULT_KEYS.has(key)) continue;
    const subT = asTable(val, `codegen.${key}`);
    const cleanSub: Record<string, TomlValue> = Object.create(null) as Record<string, TomlValue>;
    for (const [k, v] of Object.entries(subT)) cleanSub[k] = v;
    if (custom === undefined) custom = Object.create(null) as Record<string, Readonly<Record<string, TomlValue>>>;
    custom[key] = cleanSub;
  }
  return {
    ...(defaults !== undefined ? { defaults } : {}),
    ...(ts !== undefined ? { ts } : {}),
    ...(js !== undefined ? { js } : {}),
    ...(python !== undefined ? { python } : {}),
    ...(rust !== undefined ? { rust } : {}),
    ...(markdown !== undefined ? { markdown } : {}),
    ...(jsonSchema !== undefined ? { json_schema: jsonSchema } : {}),
    ...(custom !== undefined ? { custom } : {}),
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

/** Canonical generated TypeScript companion module kinds emitted under `[codegen.ts]`. */
export const TS_GENERATED_COMPANION_KINDS = Object.freeze([
  'rules',
  'transitions',
  'contract',
  'machine',
  'types',
  'ports',
  'externs',
  'workflows',
] as const);

function collectFamilySuffixes(
  defaults: readonly string[],
  cfg?: {
    readonly file_suffix?: string;
    readonly validator_file_suffix?: string;
    readonly zod_codec_file_suffix?: string;
    readonly store_file_suffix?: string;
    readonly adapter_file_suffix?: string;
    readonly oracle_file_suffix?: string;
  },
): readonly string[] {
  const out = new Set<string>(defaults);
  for (const s of [
    cfg?.file_suffix,
    cfg?.validator_file_suffix,
    cfg?.zod_codec_file_suffix,
    cfg?.store_file_suffix,
    cfg?.adapter_file_suffix,
    cfg?.oracle_file_suffix,
  ]) {
    if (s !== undefined && s.trim().length > 0) out.add(s.trim().toLowerCase());
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Collects normalized custom TypeScript generated file suffixes configured in `[codegen.ts]`. */
export function collectTsGeneratedSuffixes(tsCfg?: TsFamilyCodegenConfig): readonly string[] {
  return collectFamilySuffixes(
    [
      '.store.canon.ts',
      '.zod-codec.canon.ts',
      '.zod.canon.ts',
      '.ports.canon.ts',
      '.externs.canon.ts',
      '.workflows.canon.ts',
      '.adapter.canon.ts',
      '.canon.ts',
      '.canon.mts',
      '.canon.cts',
      '.gen.ts',
      '.gen.mts',
      '.gen.cts',
    ],
    tsCfg,
  );
}

/** Collects normalized custom JavaScript generated file suffixes configured in `[codegen.js]`. */
export function collectJsGeneratedSuffixes(jsCfg?: JsFamilyCodegenConfig): readonly string[] {
  return collectFamilySuffixes(
    [
      '.store.canon.js',
      '.commands.canon.js',
      '.inmemory.canon.js',
      '.adapter-hooks.canon.js',
      '.zod-codec.canon.js',
      '.zod.canon.js',
      '.ports.canon.js',
      '.externs.canon.js',
      '.workflows.canon.js',
      '.adapter.canon.js',
      '.oracle.gen.js',
      '.canon.js',
      '.canon.mjs',
      '.canon.cjs',
      '.gen.js',
      '.gen.mjs',
      '.gen.cjs',
    ],
    jsCfg,
  );
}

/** Collects normalized Python generated file suffixes configured in `[codegen.python]`. */
export function collectPythonGeneratedSuffixes(pyCfg?: PythonFamilyCodegenConfig): readonly string[] {
  return collectFamilySuffixes(
    [
      '_adapter_hooks_canon.py',
      '_workflows_canon.py',
      '_pydantic_canon.py',
      '_inmemory_canon.py',
      '_commands_canon.py',
      '_externs_canon.py',
      '_adapter_canon.py',
      '_ports_canon.py',
      '_store_canon.py',
      '_oracle_gen.py',
      '_contract.py',
      '_canon.py',
      '_pydantic.py',
      '_store.py',
      '_adapter.py',
    ],
    pyCfg,
  );
}

/** Collects normalized Rust generated file suffixes configured in `[codegen.rust]`. */
export function collectRustGeneratedSuffixes(rsCfg?: RustFamilyCodegenConfig): readonly string[] {
  return collectFamilySuffixes(
    [
      '.workflows.canon.rs',
      '.serde.canon.rs',
      '.store.canon.rs',
      '.adapter.canon.rs',
      '.oracle.canon.rs',
      '.ports.canon.rs',
      '.externs.canon.rs',
      '_ports.canon.rs',
      '_externs.canon.rs',
      '_oracle.rs',
      '.canon.rs',
    ],
    rsCfg,
  );
}

/** Collects normalized generated file suffixes across all 4 built-in language families. */
export function collectGeneratedSuffixes(codegen?: CodegenConfig): readonly string[] {
  const out = new Set<string>([
    ...collectTsGeneratedSuffixes(codegen?.ts),
    ...collectJsGeneratedSuffixes(codegen?.js),
    ...collectPythonGeneratedSuffixes(codegen?.python),
    ...collectRustGeneratedSuffixes(codegen?.rust),
  ]);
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
  addFamilyCfg(prog !== undefined ? resolveEffectiveJsCodegenConfig({ codegen: config.codegen }, prog) : config.codegen.js);
  addFamilyCfg(config.codegen.json_schema);
  if (config.codegen.markdown !== undefined) {
    addDir(config.codegen.markdown.out_dir);
    addDir(config.codegen.markdown.user_out_dir);
    for (const dir of Object.values(config.codegen.markdown.areas)) addDir(dir);
    for (const dir of Object.values(config.codegen.markdown.user_areas)) addDir(dir);
  }
  return [...dirs].sort();
}

export { toCamelFunctionName };
