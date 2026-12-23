/**
 * Manifest `[codegen]` schema, validation, and naming helpers (`config-codegen.ts`).
 *
 * Pure module (zero `node:` / `bun:` imports).
 */

import {
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
  DEFAULT_PY_PYDANTIC_PUB_ONLY,
  DEFAULT_PY_STORE_FILE_SUFFIX,
  DEFAULT_PY_STORE_PUB_ONLY,
  DEFAULT_TS_ADAPTER_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_PUB_ONLY,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  DEFAULT_TS_STORE_FILE_SUFFIX,
  DEFAULT_TS_STORE_PUB_ONLY,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_ZOD_PUB_ONLY,
  dedupeTrimmedStrings,
  parseAreasTable,
  parseEnumPrefixesTable,
  parseImportsTable,
  parsePyAdapterCodegenConfig,
  parsePyPydanticCodegenConfig,
  parsePyStoreCodegenConfig,
  parseTsAdapterCodegenConfig,
  parseTsStoreCodegenConfig,
  parseTsZodCodegenConfig,
  validateSafeRelDir,
  type PyAdapterCodegenConfig,
  type PyPydanticCodegenConfig,
  type PyStoreCodegenConfig,
  type TsAdapterCodegenConfig,
  type TsStoreCodegenConfig,
  type TsZodCodegenConfig,
} from './config-codegen-schemas.ts';
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export {
  DEFAULT_PY_ADAPTER_FILE_SUFFIX,
  DEFAULT_PY_ADAPTER_PUB_ONLY,
  DEFAULT_PY_PYDANTIC_FILE_SUFFIX,
  DEFAULT_PY_PYDANTIC_PUB_ONLY,
  DEFAULT_PY_STORE_FILE_SUFFIX,
  DEFAULT_PY_STORE_PUB_ONLY,
  DEFAULT_TS_ADAPTER_FILE_SUFFIX,
  DEFAULT_TS_ADAPTER_PUB_ONLY,
  DEFAULT_TS_STORE_DECIMAL_RUNTIME,
  DEFAULT_TS_STORE_FILE_SUFFIX,
  DEFAULT_TS_STORE_PUB_ONLY,
  DEFAULT_TS_ZOD_FILE_SUFFIX,
  DEFAULT_TS_ZOD_PUB_ONLY,
  parsePyAdapterCodegenConfig,
  parsePyPydanticCodegenConfig,
  parsePyStoreCodegenConfig,
  parseTsAdapterCodegenConfig,
  parseTsStoreCodegenConfig,
  parseTsZodCodegenConfig,
  type PyAdapterCodegenConfig,
  type PyPydanticCodegenConfig,
  type PyStoreCodegenConfig,
  type TsAdapterCodegenConfig,
  type TsStoreCodegenConfig,
  type TsZodCodegenConfig,
};

export type TsAppSplitKind = 'types' | 'rules' | 'transitions' | 'machine';
export type TsAppRuntimeMode = 'shared' | 'inline';
export type TsAppFunctionCase = 'snake' | 'camel';
export type TsAppExportMode = 'auto' | 'pub_only';
export type TsAppUnusedPubMode = 'off' | 'warn' | 'error';
export type TsDecimalRuntime = 'builtin' | 'metior';

export interface TsAppCodegenConfig {
  readonly out_dir?: string;
  readonly runtime?: TsAppRuntimeMode;
  readonly split?: readonly TsAppSplitKind[];
  readonly function_case?: TsAppFunctionCase;
  readonly file_suffix?: string;
  readonly exports?: TsAppExportMode;
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
  readonly runtime_roots: readonly string[];
  readonly areas: Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly decimal_runtime?: TsDecimalRuntime;
}

export interface CodegenConfig {
  readonly ts_app?: TsAppCodegenConfig;
  readonly ts_zod?: TsZodCodegenConfig;
  readonly py_pydantic?: PyPydanticCodegenConfig;
  readonly ts_store?: TsStoreCodegenConfig;
  readonly py_store?: PyStoreCodegenConfig;
  readonly ts_adapter?: TsAdapterCodegenConfig;
  readonly py_adapter?: PyAdapterCodegenConfig;
}

export const DEFAULT_CODEGEN_CONFIG: CodegenConfig = {};
export const DEFAULT_TS_APP_SPLITS: readonly TsAppSplitKind[] = ['types', 'rules', 'transitions', 'machine'];
export const DEFAULT_TS_APP_FILE_SUFFIX = '.gen.ts';

const ALLOWED_CODEGEN_KEYS = new Set(['ts_app', 'ts_zod', 'py_pydantic', 'ts_store', 'py_store', 'ts_adapter', 'py_adapter']);
const ALLOWED_TS_APP_KEYS = new Set([
  'out_dir',
  'runtime',
  'split',
  'function_case',
  'file_suffix',
  'exports',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
  'runtime_roots',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'decimal_runtime',
]);
const VALID_SPLIT_KINDS = new Set<TsAppSplitKind>(DEFAULT_TS_APP_SPLITS);
const FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|mts|cts|tsx)$/;

/** Parses and validates the `[codegen]` table in `canon.toml`. */
export function parseManifestCodegenConfig(raw: TomlValue | undefined): CodegenConfig {
  if (raw === undefined) return DEFAULT_CODEGEN_CONFIG;
  const codegenT = asTable(raw, 'codegen');
  assertKnownKeys(codegenT, ALLOWED_CODEGEN_KEYS, 'codegen');
  const tsZod = codegenT.ts_zod !== undefined ? parseTsZodCodegenConfig(codegenT.ts_zod) : undefined;
  const pyPydantic = codegenT.py_pydantic !== undefined ? parsePyPydanticCodegenConfig(codegenT.py_pydantic) : undefined;
  const tsStore = codegenT.ts_store !== undefined ? parseTsStoreCodegenConfig(codegenT.ts_store) : undefined;
  const pyStore = codegenT.py_store !== undefined ? parsePyStoreCodegenConfig(codegenT.py_store) : undefined;
  const tsAdapter = codegenT.ts_adapter !== undefined ? parseTsAdapterCodegenConfig(codegenT.ts_adapter) : undefined;
  const pyAdapter = codegenT.py_adapter !== undefined ? parsePyAdapterCodegenConfig(codegenT.py_adapter) : undefined;
  const companionConfigs: Omit<CodegenConfig, 'ts_app'> = {
    ...(tsZod !== undefined ? { ts_zod: tsZod } : {}),
    ...(pyPydantic !== undefined ? { py_pydantic: pyPydantic } : {}),
    ...(tsStore !== undefined ? { ts_store: tsStore } : {}),
    ...(pyStore !== undefined ? { py_store: pyStore } : {}),
    ...(tsAdapter !== undefined ? { ts_adapter: tsAdapter } : {}),
    ...(pyAdapter !== undefined ? { py_adapter: pyAdapter } : {}),
  };
  if (codegenT.ts_app === undefined) {
    return companionConfigs;
  }

  const tsT = asTable(codegenT.ts_app, 'codegen.ts_app');
  assertKnownKeys(tsT, ALLOWED_TS_APP_KEYS, 'codegen.ts_app');

  const rawOutDir = readTomlScalar(tsT.out_dir, 'codegen.ts_app.out_dir', 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, 'codegen.ts_app.out_dir') : undefined;

  const rawRuntime = readTomlScalar(tsT.runtime, 'codegen.ts_app.runtime', 'opt_string');
  if (rawRuntime !== undefined && rawRuntime !== 'shared' && rawRuntime !== 'inline') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.runtime = ${JSON.stringify(rawRuntime)}": expected "shared" or "inline".`);
  }

  const rawFnCase = readTomlScalar(tsT.function_case, 'codegen.ts_app.function_case', 'opt_string');
  if (rawFnCase !== undefined && rawFnCase !== 'snake' && rawFnCase !== 'camel') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.function_case = ${JSON.stringify(rawFnCase)}": expected "snake" or "camel".`);
  }

  const rawFileSuffix = readTomlScalar(tsT.file_suffix, 'codegen.ts_app.file_suffix', 'opt_string');
  let fileSuffix: string | undefined;
  if (rawFileSuffix !== undefined) {
    const trimmed = rawFileSuffix.trim();
    if (trimmed.length === 0 || trimmed.includes('..') || !FILE_SUFFIX_RE.test(trimmed)) {
      throw new CanonConfigError(
        `Invalid "codegen.ts_app.file_suffix = ${JSON.stringify(rawFileSuffix)}": expected a multi-segment extension such as ".gen.ts" or ".canon.ts".`,
      );
    }
    fileSuffix = trimmed;
  }

  const runtimeRoots: string[] = [];
  if (tsT.runtime_roots !== undefined) {
    for (const rawRoot of asStringArray(tsT.runtime_roots, 'codegen.ts_app.runtime_roots', [])) {
      const cleanRoot = validateSafeRelDir(rawRoot, 'codegen.ts_app.runtime_roots');
      if (!runtimeRoots.includes(cleanRoot)) runtimeRoots.push(cleanRoot);
    }
  }

  let split: readonly TsAppSplitKind[] | undefined;
  if (tsT.split !== undefined) {
    const rawSplit = asStringArray(tsT.split, 'codegen.ts_app.split', []);
    if (rawSplit.length === 0) {
      throw new CanonConfigError('Expected "codegen.ts_app.split" to contain at least one split kind.');
    }
    const deduped: TsAppSplitKind[] = [];
    for (const s of rawSplit) {
      if (!VALID_SPLIT_KINDS.has(s as TsAppSplitKind)) {
        throw new CanonConfigError(`Invalid "codegen.ts_app.split" entry "${s}": expected types, rules, transitions, or machine.`);
      }
      if (!deduped.includes(s as TsAppSplitKind)) deduped.push(s as TsAppSplitKind);
    }
    split = deduped;
  }

  const areas = parseAreasTable(tsT.areas, 'codegen.ts_app.areas');
  const imports = parseImportsTable(tsT.imports, 'codegen.ts_app.imports');

  const rawIntMode = readTomlScalar(tsT.int, 'codegen.ts_app.int', 'opt_string');
  if (rawIntMode !== undefined && rawIntMode !== 'bigint' && rawIntMode !== 'number') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.int = ${JSON.stringify(rawIntMode)}": expected "bigint" or "number".`);
  }

  const rawExports = readTomlScalar(tsT.exports, 'codegen.ts_app.exports', 'opt_string');
  if (rawExports !== undefined && rawExports !== 'auto' && rawExports !== 'pub_only') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.exports = ${JSON.stringify(rawExports)}": expected "auto" or "pub_only".`);
  }

  const rawUnusedPub = readTomlScalar(tsT.unused_pub, 'codegen.ts_app.unused_pub', 'opt_string');
  if (rawUnusedPub !== undefined && rawUnusedPub !== 'off' && rawUnusedPub !== 'warn' && rawUnusedPub !== 'error') {
    throw new CanonConfigError(
      `Invalid "codegen.ts_app.unused_pub = ${JSON.stringify(rawUnusedPub)}": expected "off", "warn", or "error".`,
    );
  }

  const callerRoots: string[] | undefined =
    tsT.caller_roots !== undefined
      ? (() => {
          const roots: string[] = [];
          for (const rawRoot of asStringArray(tsT.caller_roots, 'codegen.ts_app.caller_roots', [])) {
            const cleanRoot = validateSafeRelDir(rawRoot, 'codegen.ts_app.caller_roots');
            if (!roots.includes(cleanRoot)) roots.push(cleanRoot);
          }
          return roots;
        })()
      : undefined;

  const unusedPubIgnoreAreas =
    tsT.unused_pub_ignore_areas !== undefined
      ? dedupeTrimmedStrings(
          asStringArray(tsT.unused_pub_ignore_areas, 'codegen.ts_app.unused_pub_ignore_areas', []),
          'codegen.ts_app.unused_pub_ignore_areas',
        )
      : undefined;
  const bigintTypes =
    tsT.bigint_types !== undefined
      ? dedupeTrimmedStrings(asStringArray(tsT.bigint_types, 'codegen.ts_app.bigint_types', []), 'codegen.ts_app.bigint_types')
      : [];
  const bigintAreas =
    tsT.bigint_areas !== undefined
      ? dedupeTrimmedStrings(asStringArray(tsT.bigint_areas, 'codegen.ts_app.bigint_areas', []), 'codegen.ts_app.bigint_areas')
      : [];
  const enumStripPrefix =
    tsT.enum_strip_prefix !== undefined
      ? readTomlScalar(tsT.enum_strip_prefix, 'codegen.ts_app.enum_strip_prefix', 'boolean', false)
      : undefined;

  const enumPrefixes = parseEnumPrefixesTable(tsT.enum_prefixes, 'codegen.ts_app.enum_prefixes');

  const rawDecimalRuntime = readTomlScalar(tsT.decimal_runtime, 'codegen.ts_app.decimal_runtime', 'opt_string');
  if (rawDecimalRuntime !== undefined && rawDecimalRuntime !== 'builtin' && rawDecimalRuntime !== 'metior') {
    throw new CanonConfigError(
      `Invalid "codegen.ts_app.decimal_runtime = ${JSON.stringify(rawDecimalRuntime)}": expected "builtin" or "metior".`,
    );
  }

  return {
    ts_app: {
      ...(outDir !== undefined ? { out_dir: outDir } : {}),
      ...(rawRuntime !== undefined ? { runtime: rawRuntime } : {}),
      ...(split !== undefined ? { split } : {}),
      ...(rawFnCase !== undefined ? { function_case: rawFnCase } : {}),
      ...(fileSuffix !== undefined ? { file_suffix: fileSuffix } : {}),
      ...(rawExports !== undefined ? { exports: rawExports } : {}),
      ...(callerRoots !== undefined ? { caller_roots: callerRoots } : {}),
      ...(rawUnusedPub !== undefined ? { unused_pub: rawUnusedPub } : {}),
      ...(unusedPubIgnoreAreas !== undefined ? { unused_pub_ignore_areas: unusedPubIgnoreAreas } : {}),
      runtime_roots: runtimeRoots,
      areas,
      imports,
      ...(rawIntMode !== undefined ? { int: rawIntMode } : {}),
      bigint_types: bigintTypes,
      bigint_areas: bigintAreas,
      ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
      enum_prefixes: enumPrefixes,
      ...(rawDecimalRuntime !== undefined ? { decimal_runtime: rawDecimalRuntime } : {}),
    },
    ...companionConfigs,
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
  const addCodegenCfg = (cfg: { readonly out_dir?: string; readonly areas: Readonly<Record<string, string>> } | undefined): void => {
    if (cfg === undefined) return;
    addDir(cfg.out_dir);
    for (const dir of Object.values(cfg.areas)) addDir(dir);
  };
  addCodegenCfg(config.codegen.ts_app);
  addCodegenCfg(config.codegen.ts_zod);
  addCodegenCfg(config.codegen.py_pydantic);
  addCodegenCfg(config.codegen.ts_store);
  addCodegenCfg(config.codegen.py_store);
  addCodegenCfg(config.codegen.ts_adapter);
  addCodegenCfg(config.codegen.py_adapter);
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
