/**
 * Manifest `[codegen.ts_zod]`, `[codegen.py_pydantic]`, `[codegen.ts_store]`, `[codegen.py_store]`,
 * `[codegen.ts_adapter]`, and `[codegen.py_adapter]` schemas and validators.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlTable, type TomlValue } from './toml.ts';

export interface TsZodCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly types_import_suffix?: string;
  readonly wire_only?: boolean;
  readonly decimal_runtime?: 'builtin' | 'metior';
}

export interface PyPydanticCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly wire_uuid?: 'str' | 'native';
}

export interface TsStoreCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly decimal_runtime?: 'builtin' | 'metior';
}

export interface PyStoreCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
}

export interface TsAdapterCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
}

export interface PyAdapterCodegenConfig {
  readonly out_dir?: string;
  readonly pub_only?: boolean;
  readonly file_suffix?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
}

export const DEFAULT_TS_ZOD_PUB_ONLY = true;
export const DEFAULT_TS_ZOD_FILE_SUFFIX = '.zod.canon.ts';
export const DEFAULT_PY_PYDANTIC_PUB_ONLY = true;
export const DEFAULT_PY_PYDANTIC_FILE_SUFFIX = '_pydantic_canon.py';
export const DEFAULT_TS_STORE_PUB_ONLY = true;
export const DEFAULT_TS_STORE_FILE_SUFFIX = '.store.canon.ts';
export const DEFAULT_TS_STORE_DECIMAL_RUNTIME = 'builtin' as const;
export const DEFAULT_PY_STORE_PUB_ONLY = true;
export const DEFAULT_PY_STORE_FILE_SUFFIX = '_store_canon.py';
export const DEFAULT_TS_ADAPTER_PUB_ONLY = false;
export const DEFAULT_TS_ADAPTER_FILE_SUFFIX = '.adapter.canon.ts';
export const DEFAULT_PY_ADAPTER_PUB_ONLY = false;
export const DEFAULT_PY_ADAPTER_FILE_SUFFIX = '_adapter_canon.py';

const ALLOWED_TS_ZOD_KEYS = new Set([
  'out_dir',
  'pub_only',
  'file_suffix',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'types_import_suffix',
  'wire_only',
  'decimal_runtime',
]);

const ALLOWED_PY_PYDANTIC_KEYS = new Set([
  'out_dir',
  'pub_only',
  'file_suffix',
  'areas',
  'int',
  'enum_strip_prefix',
  'enum_prefixes',
  'wire_uuid',
]);

const ALLOWED_TS_STORE_KEYS = new Set([
  'out_dir',
  'pub_only',
  'file_suffix',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'decimal_runtime',
]);

const ALLOWED_PY_STORE_KEYS = new Set([
  'out_dir',
  'pub_only',
  'file_suffix',
  'areas',
  'int',
]);

const ALLOWED_TS_ADAPTER_KEYS = new Set([
  'out_dir',
  'pub_only',
  'file_suffix',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
]);

const TS_FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|mts|cts|tsx)$/;
const TS_IMPORT_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|mts|cts|tsx|js|mjs|cjs)$/;
const PY_FILE_SUFFIX_RE = /^[A-Za-z0-9_]+\.py$/;

export function validateSafeRelDir(raw: string, keyPath: string): string {
  const trimmed = raw.trim();
  const clean = toPosixPath(trimmed).replace(/\/+$/, '');
  if (trimmed.length === 0 || raw.includes('\0') || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
    throw new CanonConfigError(`Invalid "${keyPath}": expected a non-empty relative path.`);
  }
  const segs = clean.split('/').filter(s => s.length > 0 && s !== '.');
  if (segs.length === 0) {
    throw new CanonConfigError(`Invalid "${keyPath}": expected a non-empty subdirectory path.`);
  }
  if (segs.includes('..')) {
    throw new CanonConfigError(`Invalid "${keyPath}": relative path cannot contain "..".`);
  }
  return segs.join('/');
}

export function dedupeTrimmedStrings(vals: readonly string[], keyPath: string): string[] {
  const out: string[] = [];
  for (const v of vals) {
    const t = v.trim();
    if (t.length === 0) throw new CanonConfigError(`Expected non-empty entry in "${keyPath}".`);
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

export function parseAreasTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, dirVal] of Object.entries(table)) {
    if (typeof dirVal !== 'string') {
      throw new CanonConfigError(`Expected "${keyPath}.${areaName}" to be a string.`);
    }
    out[areaName] = validateSafeRelDir(dirVal, `${keyPath}.${areaName}`);
  }
  return out;
}

export function parseImportsTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, specVal] of Object.entries(table)) {
    if (typeof specVal !== 'string' || specVal.trim().length === 0) {
      throw new CanonConfigError(`Expected "${keyPath}.${areaName}" to be a non-empty string.`);
    }
    out[areaName] = specVal.trim().replace(/\/+$/, '');
  }
  return out;
}

export function parseEnumPrefixesTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [enumName, prefVal] of Object.entries(table)) {
    if (typeof prefVal !== 'string') {
      throw new CanonConfigError(`Expected "${keyPath}.${enumName}" to be a string.`);
    }
    out[enumName] = prefVal;
  }
  return out;
}

function parseEnumOption<T extends string>(
  table: TomlTable,
  section: string,
  key: string,
  allowed: readonly [T, T],
): T | undefined {
  const raw = readTomlScalar(table[key], `${section}.${key}`, 'opt_string');
  if (raw === undefined) return undefined;
  if (raw === allowed[0]) return allowed[0];
  if (raw === allowed[1]) return allowed[1];
  throw new CanonConfigError(`Invalid "${section}.${key} = ${JSON.stringify(raw)}": expected "${allowed[0]}" or "${allowed[1]}".`);
}

function parseTsSuffix(raw: string | undefined, keyPath: string, re: RegExp, example: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes('..') || !re.test(trimmed)) {
    throw new CanonConfigError(`Invalid "${keyPath} = ${JSON.stringify(raw)}": expected a suffix such as ${example}.`);
  }
  return trimmed;
}

function parsePySuffix(raw: string | undefined, keyPath: string, fallback: string, example: string): string {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !PY_FILE_SUFFIX_RE.test(trimmed)) {
    throw new CanonConfigError(`Invalid "${keyPath} = ${JSON.stringify(raw)}": expected a Python suffix such as ${example}.`);
  }
  return trimmed;
}

function parseBigintSelection(
  table: TomlTable,
  section: string,
): { readonly bigint_types: string[]; readonly bigint_areas: string[] } {
  return {
    bigint_types:
      table.bigint_types !== undefined
        ? dedupeTrimmedStrings(asStringArray(table.bigint_types, `${section}.bigint_types`, []), `${section}.bigint_types`)
        : [],
    bigint_areas:
      table.bigint_areas !== undefined
        ? dedupeTrimmedStrings(asStringArray(table.bigint_areas, `${section}.bigint_areas`, []), `${section}.bigint_areas`)
        : [],
  };
}

/** Parses and validates `[codegen.ts_zod]` in `canon.toml`. */
export function parseTsZodCodegenConfig(raw: TomlValue): TsZodCodegenConfig {
  const section = 'codegen.ts_zod';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_TS_ZOD_KEYS, section);

  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const pubOnly = readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', DEFAULT_TS_ZOD_PUB_ONLY);
  const rawSuffix = readTomlScalar(t.file_suffix, `${section}.file_suffix`, 'opt_string');
  const fileSuffix = parseTsSuffix(rawSuffix, `${section}.file_suffix`, TS_FILE_SUFFIX_RE, '".zod.canon.ts"') ?? DEFAULT_TS_ZOD_FILE_SUFFIX;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = parseImportsTable(t.imports, `${section}.imports`);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number']);
  const { bigint_types: bigintTypes, bigint_areas: bigintAreas } = parseBigintSelection(t, section);
  const enumStripPrefix =
    t.enum_strip_prefix !== undefined ? readTomlScalar(t.enum_strip_prefix, `${section}.enum_strip_prefix`, 'boolean', false) : undefined;
  const enumPrefixes = parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`);
  const rawTypesImportSuffix = readTomlScalar(t.types_import_suffix, `${section}.types_import_suffix`, 'opt_string');
  const typesImportSuffix = parseTsSuffix(
    rawTypesImportSuffix,
    `${section}.types_import_suffix`,
    TS_IMPORT_SUFFIX_RE,
    '".types.canon.ts" or ".types.canon.js"',
  );
  const wireOnly = t.wire_only !== undefined ? readTomlScalar(t.wire_only, `${section}.wire_only`, 'boolean', false) : undefined;
  const rawDecimalRuntime = parseEnumOption(t, section, 'decimal_runtime', ['builtin', 'metior']);

  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    pub_only: pubOnly,
    file_suffix: fileSuffix,
    areas,
    imports,
    ...(intMode !== undefined ? { int: intMode } : {}),
    bigint_types: bigintTypes,
    bigint_areas: bigintAreas,
    ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
    enum_prefixes: enumPrefixes,
    ...(typesImportSuffix !== undefined ? { types_import_suffix: typesImportSuffix } : {}),
    ...(wireOnly !== undefined ? { wire_only: wireOnly } : {}),
    ...(rawDecimalRuntime !== undefined ? { decimal_runtime: rawDecimalRuntime } : {}),
  };
}

/** Parses and validates `[codegen.py_pydantic]` in `canon.toml`. */
export function parsePyPydanticCodegenConfig(raw: TomlValue): PyPydanticCodegenConfig {
  const section = 'codegen.py_pydantic';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_PY_PYDANTIC_KEYS, section);

  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const pubOnly = readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', DEFAULT_PY_PYDANTIC_PUB_ONLY);
  const rawSuffix = readTomlScalar(t.file_suffix, `${section}.file_suffix`, 'opt_string');
  const fileSuffix = parsePySuffix(rawSuffix, `${section}.file_suffix`, DEFAULT_PY_PYDANTIC_FILE_SUFFIX, '"_pydantic_canon.py"');
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number']);
  const enumStripPrefix =
    t.enum_strip_prefix !== undefined ? readTomlScalar(t.enum_strip_prefix, `${section}.enum_strip_prefix`, 'boolean', false) : undefined;
  const enumPrefixes = parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`);
  const rawWireUuid = parseEnumOption(t, section, 'wire_uuid', ['str', 'native']);

  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    pub_only: pubOnly,
    file_suffix: fileSuffix,
    areas,
    ...(intMode !== undefined ? { int: intMode } : {}),
    ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
    enum_prefixes: enumPrefixes,
    ...(rawWireUuid !== undefined ? { wire_uuid: rawWireUuid } : {}),
  };
}

/** Parses and validates `[codegen.ts_store]` in `canon.toml`. */
export function parseTsStoreCodegenConfig(raw: TomlValue): TsStoreCodegenConfig {
  const section = 'codegen.ts_store';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_TS_STORE_KEYS, section);

  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const pubOnly = readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', DEFAULT_TS_STORE_PUB_ONLY);
  const rawSuffix = readTomlScalar(t.file_suffix, `${section}.file_suffix`, 'opt_string');
  const fileSuffix =
    parseTsSuffix(rawSuffix, `${section}.file_suffix`, TS_FILE_SUFFIX_RE, '".store.canon.ts"') ?? DEFAULT_TS_STORE_FILE_SUFFIX;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = parseImportsTable(t.imports, `${section}.imports`);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number']);
  const { bigint_types: bigintTypes, bigint_areas: bigintAreas } = parseBigintSelection(t, section);
  const decimalRuntime = parseEnumOption(t, section, 'decimal_runtime', ['builtin', 'metior']) ?? DEFAULT_TS_STORE_DECIMAL_RUNTIME;

  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    pub_only: pubOnly,
    file_suffix: fileSuffix,
    areas,
    imports,
    ...(intMode !== undefined ? { int: intMode } : {}),
    bigint_types: bigintTypes,
    bigint_areas: bigintAreas,
    decimal_runtime: decimalRuntime,
  };
}

function parsePySimpleCodegenConfig(
  raw: TomlValue,
  section: string,
  defaultPubOnly: boolean,
  defaultSuffix: string,
  suffixExample: string,
): PyStoreCodegenConfig {
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_PY_STORE_KEYS, section);

  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const pubOnly = readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', defaultPubOnly);
  const rawSuffix = readTomlScalar(t.file_suffix, `${section}.file_suffix`, 'opt_string');
  const fileSuffix = parsePySuffix(rawSuffix, `${section}.file_suffix`, defaultSuffix, suffixExample);
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number']);

  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    pub_only: pubOnly,
    file_suffix: fileSuffix,
    areas,
    ...(intMode !== undefined ? { int: intMode } : {}),
  };
}

/** Parses and validates `[codegen.py_store]` in `canon.toml`. */
export function parsePyStoreCodegenConfig(raw: TomlValue): PyStoreCodegenConfig {
  return parsePySimpleCodegenConfig(raw, 'codegen.py_store', DEFAULT_PY_STORE_PUB_ONLY, DEFAULT_PY_STORE_FILE_SUFFIX, '"_store_canon.py"');
}

/** Parses and validates `[codegen.ts_adapter]` in `canon.toml`. */
export function parseTsAdapterCodegenConfig(raw: TomlValue): TsAdapterCodegenConfig {
  const section = 'codegen.ts_adapter';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_TS_ADAPTER_KEYS, section);

  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const pubOnly = readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', DEFAULT_TS_ADAPTER_PUB_ONLY);
  const rawSuffix = readTomlScalar(t.file_suffix, `${section}.file_suffix`, 'opt_string');
  const fileSuffix =
    parseTsSuffix(rawSuffix, `${section}.file_suffix`, TS_FILE_SUFFIX_RE, '".adapter.canon.ts"') ?? DEFAULT_TS_ADAPTER_FILE_SUFFIX;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = parseImportsTable(t.imports, `${section}.imports`);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number']);
  const { bigint_types: bigintTypes, bigint_areas: bigintAreas } = parseBigintSelection(t, section);

  return {
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    pub_only: pubOnly,
    file_suffix: fileSuffix,
    areas,
    imports,
    ...(intMode !== undefined ? { int: intMode } : {}),
    bigint_types: bigintTypes,
    bigint_areas: bigintAreas,
  };
}

/** Parses and validates `[codegen.py_adapter]` in `canon.toml`. */
export function parsePyAdapterCodegenConfig(raw: TomlValue): PyAdapterCodegenConfig {
  return parsePySimpleCodegenConfig(
    raw,
    'codegen.py_adapter',
    DEFAULT_PY_ADAPTER_PUB_ONLY,
    DEFAULT_PY_ADAPTER_FILE_SUFFIX,
    '"_adapter_canon.py"',
  );
}
