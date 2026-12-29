/**
 * Unified Option A `[codegen.ts]` and `[codegen.python]` manifest family schemas.
 *
 * Validates feature selections directly against `isTargetFeatureAllowed` from
 * the generated `canon_core` spec contract. Pure module (zero `node:` / `bun:` imports).
 */

import {
  DEFAULT_TS_APP_SPLITS,
  dedupeTrimmedStrings,
  parseAreasTable,
  parseEnumOption,
  parseEnumPrefixesTable,
  parseImportsTable,
  parsePySuffix,
  parseRelDirList,
  parseRsSuffix,
  parseTsSuffix,
  validateSafeRelDir,
  type TsAppSplitKind,
} from './config-codegen-schemas.ts';
import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { isTargetFeatureAllowed } from './ir/operation-inventory.ts';
import type { TargetFamily, TargetFeature } from './ir/plan-types.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

function parseSplitOption(t: Record<string, TomlValue>, section: string): readonly TsAppSplitKind[] | undefined {
  if (t.split === undefined) return undefined;
  const rawSplit = asStringArray(t.split, `${section}.split`, []);
  if (rawSplit.length === 0) {
    throw new CanonConfigError(`Expected "${section}.split" to contain at least one split kind.`);
  }
  const deduped: TsAppSplitKind[] = [];
  for (const s of rawSplit) {
    if (!VALID_SPLIT_KINDS.has(s as TsAppSplitKind)) {
      throw new CanonConfigError(`Invalid "${section}.split" entry "${s}": expected types, rules, transitions, or machine.`);
    }
    if (!deduped.includes(s as TsAppSplitKind)) deduped.push(s as TsAppSplitKind);
  }
  return deduped;
}

export type { TsAppSplitKind };
export type TsAppRuntimeMode = 'shared' | 'inline';
export type TsAppFunctionCase = 'snake' | 'camel';
export type TsAppExportMode = 'auto' | 'pub_only';
export type TsAppUnusedPubMode = 'off' | 'warn' | 'error';
export type TsDecimalRuntime = 'builtin' | 'metior';

export type TsZodCodecsMode = 'inline' | 'split' | 'none';
export const DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX = '.zod-codec.canon.ts';

export type TsFeatureName = 'app' | 'zod' | 'store' | 'oracle' | 'adapter' | 'port';
export type PyFeatureName = 'app' | 'pydantic' | 'store' | 'oracle' | 'adapter' | 'port';
export type RustFeatureName = 'app' | 'serde' | 'store' | 'oracle' | 'adapter' | 'port';

export const TS_FEATURE_NAMES: readonly TsFeatureName[] = Object.freeze(['app', 'zod', 'store', 'oracle', 'adapter', 'port']);
export const PY_FEATURE_NAMES: readonly PyFeatureName[] = Object.freeze(['app', 'pydantic', 'store', 'oracle', 'adapter', 'port']);
export const RUST_FEATURE_NAMES: readonly RustFeatureName[] = Object.freeze(['app', 'serde', 'store', 'oracle', 'adapter', 'port']);

const FEATURE_TO_TARGET_FEATURE: Readonly<Record<string, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  port: 'feat_app',
  zod: 'feat_zod',
  pydantic: 'feat_pydantic',
  serde: 'feat_serde',
  store: 'feat_store',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
});

export interface TsFamilyCodegenConfig {
  readonly features?: readonly TsFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly TsFeatureName[]>>;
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
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly auto_imports?: boolean;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly decimal_runtime?: TsDecimalRuntime;
  readonly zod_file_suffix?: string;
  readonly zod_codecs?: TsZodCodecsMode;
  readonly zod_codec_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
  readonly pub_only?: boolean;
  readonly wire_only?: boolean;
  readonly json_schema_ids?: boolean;
  readonly one_of?: boolean;
}

export interface PythonFamilyCodegenConfig {
  readonly features?: readonly PyFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly PyFeatureName[]>>;
  readonly out_dir?: string;
  readonly areas: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly pydantic_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
  readonly pub_only?: boolean;
  readonly wire_only?: boolean;
  readonly json_schema_ids?: boolean;
  readonly one_of?: boolean;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
}

export interface RustFamilyCodegenConfig {
  readonly features?: readonly RustFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly RustFeatureName[]>>;
  readonly out_dir?: string;
  readonly adapter_out_dir?: string;
  readonly runtime?: TsAppRuntimeMode;
  readonly runtime_roots?: readonly string[];
  readonly areas: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly file_suffix?: string;
  readonly serde_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly oracle_file_suffix?: string;
  readonly split?: readonly TsAppSplitKind[];
  readonly exports?: TsAppExportMode;
  readonly pub_only?: boolean;
  readonly wire_only?: boolean;
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
}

const VALID_SPLIT_KINDS = new Set<TsAppSplitKind>(DEFAULT_TS_APP_SPLITS);

const ALLOWED_TS_FAMILY_KEYS = new Set([
  'features',
  'area_features',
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
  'auto_areas',
  'auto_features',
  'auto_imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
  'decimal_runtime',
  'zod_file_suffix',
  'zod_codecs',
  'zod_codec_file_suffix',
  'store_file_suffix',
  'adapter_file_suffix',
  'adapter_out_dir',
  'pub_only',
  'wire_only',
  'json_schema_ids',
  'one_of',
]);

const ALLOWED_PYTHON_FAMILY_KEYS = new Set([
  'features',
  'area_features',
  'out_dir',
  'areas',
  'imports',
  'auto_areas',
  'auto_features',
  'pydantic_file_suffix',
  'store_file_suffix',
  'adapter_file_suffix',
  'adapter_out_dir',
  'pub_only',
  'wire_only',
  'json_schema_ids',
  'one_of',
  'enum_strip_prefix',
  'enum_prefixes',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
]);

const ALLOWED_RUST_FAMILY_KEYS = new Set([
  'features',
  'area_features',
  'out_dir',
  'adapter_out_dir',
  'runtime',
  'runtime_roots',
  'areas',
  'imports',
  'auto_areas',
  'auto_features',
  'file_suffix',
  'serde_file_suffix',
  'store_file_suffix',
  'adapter_file_suffix',
  'oracle_file_suffix',
  'split',
  'exports',
  'pub_only',
  'wire_only',
  'enum_strip_prefix',
  'enum_prefixes',
  'int',
  'bigint_types',
  'bigint_areas',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
]);

function readOptBool(t: Readonly<Record<string, TomlValue>>, section: string, key: string): boolean | undefined {
  return t[key] !== undefined ? readTomlScalar(t[key], `${section}.${key}`, 'boolean', false) : undefined;
}

function readOptRelDir(t: Readonly<Record<string, TomlValue>>, section: string, key: string): string | undefined {
  const raw = readTomlScalar(t[key], `${section}.${key}`, 'opt_string');
  return raw !== undefined ? validateSafeRelDir(raw, `${section}.${key}`) : undefined;
}

function parseFeatureList<F extends string>(
  raw: TomlValue | undefined,
  label: string,
  family: TargetFamily,
  allowedNames: readonly F[],
): readonly F[] | undefined {
  if (raw === undefined) return undefined;
  const items = asStringArray(raw, label, []);
  if (items.length === 0) {
    throw new CanonConfigError(`Expected "${label}" to contain at least one feature.`);
  }
  const deduped: F[] = [];
  for (const item of items) {
    const trimmed = item.trim();
    const mapped = Object.hasOwn(FEATURE_TO_TARGET_FEATURE, trimmed) ? FEATURE_TO_TARGET_FEATURE[trimmed] : undefined;
    if (mapped === undefined || !isTargetFeatureAllowed(family, mapped)) {
      throw new CanonConfigError(
        `Invalid "${label}" entry ${JSON.stringify(item)}: expected one of ${allowedNames.map(n => `"${n}"`).join(', ')}.`,
      );
    }
    if (!deduped.includes(trimmed as F)) deduped.push(trimmed as F);
  }
  return deduped;
}

/** Normalizes a target family's `area_features` table using `normalizeList`. */
export function normalizeFamilyAreaFeatures<F extends string>(
  raw: unknown,
  targetLabel: string,
  normalizeList: (value: unknown, label: string) => readonly F[],
): ReadonlyMap<string, readonly F[]> {
  const out = new Map<string, readonly F[]>();
  if (raw === undefined) return out;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${targetLabel} target "area_features" must be a table mapping area names to feature arrays`);
  }
  for (const [areaName, list] of Object.entries(raw as Record<string, unknown>)) {
    if (list === undefined) continue;
    out.set(areaName, normalizeList(list, `${targetLabel} target "area_features.${areaName}"`));
  }
  return out;
}

function parseAreaFeaturesTable<F extends string>(
  raw: TomlValue | undefined,
  section: string,
  family: TargetFamily,
  allowedNames: readonly F[],
): Readonly<Record<string, readonly F[]>> | undefined {
  if (raw === undefined) return undefined;
  const t = asTable(raw, section);
  const out: Record<string, readonly F[]> = Object.create(null) as Record<string, readonly F[]>;
  for (const [areaName, rawList] of Object.entries(t)) {
    const key = areaName.trim();
    if (key.length === 0) {
      throw new CanonConfigError(`Expected non-empty area name in "${section}".`);
    }
    out[key] = parseFeatureList(rawList, `${section}.${key}`, family, allowedNames)!;
  }
  return out;
}

/** Parses and validates `[codegen.ts]` in `canon.toml`. */
export function parseTsFamilyCodegenConfig(raw: TomlValue): TsFamilyCodegenConfig {
  const section = 'codegen.ts';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_TS_FAMILY_KEYS, section);

  const features = parseFeatureList(t.features, `${section}.features`, 'fam_ts', TS_FEATURE_NAMES);
  const areaFeatures = parseAreaFeaturesTable(t.area_features, `${section}.area_features`, 'fam_ts', TS_FEATURE_NAMES);
  const rawOutDir = readTomlScalar(t.out_dir, `${section}.out_dir`, 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, `${section}.out_dir`) : undefined;
  const runtime = parseEnumOption(t, section, 'runtime', ['shared', 'inline'] as const);
  const functionCase = parseEnumOption(t, section, 'function_case', ['snake', 'camel'] as const);
  const fileSuffix = parseTsSuffix(t.file_suffix, `${section}.file_suffix`, '".gen.ts" or ".canon.ts"');
  const exportsMode = parseEnumOption(t, section, 'exports', ['auto', 'pub_only'] as const);
  const unusedPub = parseEnumOption(t, section, 'unused_pub', ['off', 'warn', 'error'] as const);
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number'] as const);
  const decimalRuntime = parseEnumOption(t, section, 'decimal_runtime', ['builtin', 'metior'] as const);
  const zodFileSuffix = parseTsSuffix(t.zod_file_suffix, `${section}.zod_file_suffix`, '".zod.canon.ts"');
  const zodCodecs = parseEnumOption(t, section, 'zod_codecs', ['inline', 'split', 'none'] as const);
  const zodCodecFileSuffix = parseTsSuffix(t.zod_codec_file_suffix, `${section}.zod_codec_file_suffix`, '".zod-codec.canon.ts"');
  const storeFileSuffix = parseTsSuffix(t.store_file_suffix, `${section}.store_file_suffix`, '".store.canon.ts"');
  const adapterFileSuffix = parseTsSuffix(t.adapter_file_suffix, `${section}.adapter_file_suffix`, '".adapter.canon.ts"');
  const rawAdapterOutDir = readTomlScalar(t.adapter_out_dir, `${section}.adapter_out_dir`, 'opt_string');
  const adapterOutDir = rawAdapterOutDir !== undefined ? validateSafeRelDir(rawAdapterOutDir, `${section}.adapter_out_dir`) : undefined;

  const split = parseSplitOption(t, section);

  const runtimeRoots = parseRelDirList(t.runtime_roots, `${section}.runtime_roots`);
  const callerRoots = t.caller_roots !== undefined ? parseRelDirList(t.caller_roots, `${section}.caller_roots`) : undefined;
  const unusedPubIgnoreAreas =
    t.unused_pub_ignore_areas !== undefined
      ? dedupeTrimmedStrings(
          asStringArray(t.unused_pub_ignore_areas, `${section}.unused_pub_ignore_areas`, []),
          `${section}.unused_pub_ignore_areas`,
        )
      : undefined;
  const bigintTypes =
    t.bigint_types !== undefined
      ? dedupeTrimmedStrings(asStringArray(t.bigint_types, `${section}.bigint_types`, []), `${section}.bigint_types`)
      : [];
  const bigintAreas =
    t.bigint_areas !== undefined
      ? dedupeTrimmedStrings(asStringArray(t.bigint_areas, `${section}.bigint_areas`, []), `${section}.bigint_areas`)
      : [];
  const enumStripPrefix =
    t.enum_strip_prefix !== undefined ? readTomlScalar(t.enum_strip_prefix, `${section}.enum_strip_prefix`, 'boolean', false) : undefined;
  const pubOnly = t.pub_only !== undefined ? readTomlScalar(t.pub_only, `${section}.pub_only`, 'boolean', false) : undefined;
  const wireOnly = readOptBool(t, section, 'wire_only');
  const jsonSchemaIds =
    t.json_schema_ids !== undefined ? readTomlScalar(t.json_schema_ids, `${section}.json_schema_ids`, 'boolean', false) : undefined;
  const oneOf = t.one_of !== undefined ? readTomlScalar(t.one_of, `${section}.one_of`, 'boolean', false) : undefined;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = parseImportsTable(t.imports, `${section}.imports`);
  const autoAreas = readOptBool(t, section, 'auto_areas');
  const autoFeatures = readOptBool(t, section, 'auto_features');
  const autoImports = readOptBool(t, section, 'auto_imports');
  const enumPrefixes = parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`);

  return {
    ...(features !== undefined ? { features } : {}),
    ...(areaFeatures !== undefined ? { area_features: areaFeatures } : {}),
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(split !== undefined ? { split } : {}),
    ...(functionCase !== undefined ? { function_case: functionCase } : {}),
    ...(fileSuffix !== undefined ? { file_suffix: fileSuffix } : {}),
    ...(exportsMode !== undefined ? { exports: exportsMode } : {}),
    ...(callerRoots !== undefined ? { caller_roots: callerRoots } : {}),
    ...(unusedPub !== undefined ? { unused_pub: unusedPub } : {}),
    ...(unusedPubIgnoreAreas !== undefined ? { unused_pub_ignore_areas: unusedPubIgnoreAreas } : {}),
    runtime_roots: runtimeRoots,
    areas,
    imports,
    ...(autoAreas !== undefined ? { auto_areas: autoAreas } : {}),
    ...(autoFeatures !== undefined ? { auto_features: autoFeatures } : {}),
    ...(autoImports !== undefined ? { auto_imports: autoImports } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
    bigint_types: bigintTypes,
    bigint_areas: bigintAreas,
    ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
    enum_prefixes: enumPrefixes,
    ...(decimalRuntime !== undefined ? { decimal_runtime: decimalRuntime } : {}),
    ...(zodFileSuffix !== undefined ? { zod_file_suffix: zodFileSuffix } : {}),
    ...(zodCodecs !== undefined ? { zod_codecs: zodCodecs } : {}),
    ...(zodCodecFileSuffix !== undefined ? { zod_codec_file_suffix: zodCodecFileSuffix } : {}),
    ...(storeFileSuffix !== undefined ? { store_file_suffix: storeFileSuffix } : {}),
    ...(adapterFileSuffix !== undefined ? { adapter_file_suffix: adapterFileSuffix } : {}),
    ...(adapterOutDir !== undefined ? { adapter_out_dir: adapterOutDir } : {}),
    ...(pubOnly !== undefined ? { pub_only: pubOnly } : {}),
    ...(wireOnly !== undefined ? { wire_only: wireOnly } : {}),
    ...(jsonSchemaIds !== undefined ? { json_schema_ids: jsonSchemaIds } : {}),
    ...(oneOf !== undefined ? { one_of: oneOf } : {}),
  };
}

/** Parses and validates `[codegen.python]` in `canon.toml`. */
export function parsePythonFamilyCodegenConfig(raw: TomlValue): PythonFamilyCodegenConfig {
  const section = 'codegen.python';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_PYTHON_FAMILY_KEYS, section);

  const features = parseFeatureList(t.features, `${section}.features`, 'fam_python', PY_FEATURE_NAMES);
  const areaFeatures = parseAreaFeaturesTable(t.area_features, `${section}.area_features`, 'fam_python', PY_FEATURE_NAMES);
  const outDir = readOptRelDir(t, section, 'out_dir');
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = t.imports !== undefined ? parseImportsTable(t.imports, `${section}.imports`) : undefined;
  const autoAreas = readOptBool(t, section, 'auto_areas');
  const autoFeatures = readOptBool(t, section, 'auto_features');
  const pydanticFileSuffix = parsePySuffix(t.pydantic_file_suffix, `${section}.pydantic_file_suffix`, '"_pydantic_canon.py"');
  const storeFileSuffix = parsePySuffix(t.store_file_suffix, `${section}.store_file_suffix`, '"_store_canon.py"');
  const adapterFileSuffix = parsePySuffix(t.adapter_file_suffix, `${section}.adapter_file_suffix`, '"_adapter_canon.py"');
  const adapterOutDir = readOptRelDir(t, section, 'adapter_out_dir');
  const pubOnly = readOptBool(t, section, 'pub_only');
  const wireOnly = readOptBool(t, section, 'wire_only');
  const jsonSchemaIds = readOptBool(t, section, 'json_schema_ids');
  const oneOf = readOptBool(t, section, 'one_of');
  const enumStripPrefix = readOptBool(t, section, 'enum_strip_prefix');
  const enumPrefixes = t.enum_prefixes !== undefined ? parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`) : undefined;
  const callerRoots = t.caller_roots !== undefined ? parseRelDirList(t.caller_roots, `${section}.caller_roots`) : undefined;
  const unusedPub = parseEnumOption(t, section, 'unused_pub', ['off', 'warn', 'error'] as const);
  const unusedPubIgnoreAreas =
    t.unused_pub_ignore_areas !== undefined
      ? dedupeTrimmedStrings(
          asStringArray(t.unused_pub_ignore_areas, `${section}.unused_pub_ignore_areas`, []),
          `${section}.unused_pub_ignore_areas`,
        )
      : undefined;

  return {
    ...(features !== undefined ? { features } : {}),
    ...(areaFeatures !== undefined ? { area_features: areaFeatures } : {}),
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    areas,
    ...(imports !== undefined ? { imports } : {}),
    ...(autoAreas !== undefined ? { auto_areas: autoAreas } : {}),
    ...(autoFeatures !== undefined ? { auto_features: autoFeatures } : {}),
    ...(pydanticFileSuffix !== undefined ? { pydantic_file_suffix: pydanticFileSuffix } : {}),
    ...(storeFileSuffix !== undefined ? { store_file_suffix: storeFileSuffix } : {}),
    ...(adapterFileSuffix !== undefined ? { adapter_file_suffix: adapterFileSuffix } : {}),
    ...(adapterOutDir !== undefined ? { adapter_out_dir: adapterOutDir } : {}),
    ...(pubOnly !== undefined ? { pub_only: pubOnly } : {}),
    ...(wireOnly !== undefined ? { wire_only: wireOnly } : {}),
    ...(jsonSchemaIds !== undefined ? { json_schema_ids: jsonSchemaIds } : {}),
    ...(oneOf !== undefined ? { one_of: oneOf } : {}),
    ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
    ...(enumPrefixes !== undefined ? { enum_prefixes: enumPrefixes } : {}),
    ...(callerRoots !== undefined ? { caller_roots: callerRoots } : {}),
    ...(unusedPub !== undefined ? { unused_pub: unusedPub } : {}),
    ...(unusedPubIgnoreAreas !== undefined ? { unused_pub_ignore_areas: unusedPubIgnoreAreas } : {}),
  };
}

/** Parses and validates `[codegen.rust]` in `canon.toml`. */
export function parseRustFamilyCodegenConfig(raw: TomlValue): RustFamilyCodegenConfig {
  const section = 'codegen.rust';
  const t = asTable(raw, section);
  assertKnownKeys(t, ALLOWED_RUST_FAMILY_KEYS, section);

  const features = parseFeatureList(t.features, `${section}.features`, 'fam_rust', RUST_FEATURE_NAMES);
  const areaFeatures = parseAreaFeaturesTable(t.area_features, `${section}.area_features`, 'fam_rust', RUST_FEATURE_NAMES);
  const outDir = readOptRelDir(t, section, 'out_dir');
  const adapterOutDir = readOptRelDir(t, section, 'adapter_out_dir');
  const runtime = parseEnumOption(t, section, 'runtime', ['shared', 'inline'] as const);
  const runtimeRoots = t.runtime_roots !== undefined ? parseRelDirList(t.runtime_roots, `${section}.runtime_roots`) : undefined;
  const areas = parseAreasTable(t.areas, `${section}.areas`);
  const imports = t.imports !== undefined ? parseImportsTable(t.imports, `${section}.imports`) : undefined;
  const autoAreas = readOptBool(t, section, 'auto_areas');
  const autoFeatures = readOptBool(t, section, 'auto_features');
  const fileSuffix = parseRsSuffix(t.file_suffix, `${section}.file_suffix`, '".canon.rs"');
  const serdeFileSuffix = parseRsSuffix(t.serde_file_suffix, `${section}.serde_file_suffix`, '".serde.canon.rs"');
  const storeFileSuffix = parseRsSuffix(t.store_file_suffix, `${section}.store_file_suffix`, '".store.canon.rs"');
  const adapterFileSuffix = parseRsSuffix(t.adapter_file_suffix, `${section}.adapter_file_suffix`, '".adapter.canon.rs"');
  const oracleFileSuffix = parseRsSuffix(t.oracle_file_suffix, `${section}.oracle_file_suffix`, '".oracle.canon.rs"');
  const exportsMode = parseEnumOption(t, section, 'exports', ['auto', 'pub_only'] as const);
  const pubOnly = readOptBool(t, section, 'pub_only');
  const wireOnly = readOptBool(t, section, 'wire_only');
  const enumStripPrefix = readOptBool(t, section, 'enum_strip_prefix');
  const enumPrefixes = t.enum_prefixes !== undefined ? parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`) : undefined;
  const intMode = parseEnumOption(t, section, 'int', ['bigint', 'number'] as const);
  const bigintTypes =
    t.bigint_types !== undefined
      ? dedupeTrimmedStrings(asStringArray(t.bigint_types, `${section}.bigint_types`, []), `${section}.bigint_types`)
      : undefined;
  const bigintAreas =
    t.bigint_areas !== undefined
      ? dedupeTrimmedStrings(asStringArray(t.bigint_areas, `${section}.bigint_areas`, []), `${section}.bigint_areas`)
      : undefined;
  const callerRoots = t.caller_roots !== undefined ? parseRelDirList(t.caller_roots, `${section}.caller_roots`) : undefined;
  const unusedPub = parseEnumOption(t, section, 'unused_pub', ['off', 'warn', 'error'] as const);
  const unusedPubIgnoreAreas =
    t.unused_pub_ignore_areas !== undefined
      ? dedupeTrimmedStrings(
          asStringArray(t.unused_pub_ignore_areas, `${section}.unused_pub_ignore_areas`, []),
          `${section}.unused_pub_ignore_areas`,
        )
      : undefined;

  const split = parseSplitOption(t, section);

  return {
    ...(features !== undefined ? { features } : {}),
    ...(areaFeatures !== undefined ? { area_features: areaFeatures } : {}),
    ...(outDir !== undefined ? { out_dir: outDir } : {}),
    ...(adapterOutDir !== undefined ? { adapter_out_dir: adapterOutDir } : {}),
    ...(runtime !== undefined ? { runtime } : {}),
    ...(runtimeRoots !== undefined ? { runtime_roots: runtimeRoots } : {}),
    areas,
    ...(imports !== undefined ? { imports } : {}),
    ...(autoAreas !== undefined ? { auto_areas: autoAreas } : {}),
    ...(autoFeatures !== undefined ? { auto_features: autoFeatures } : {}),
    ...(fileSuffix !== undefined ? { file_suffix: fileSuffix } : {}),
    ...(serdeFileSuffix !== undefined ? { serde_file_suffix: serdeFileSuffix } : {}),
    ...(storeFileSuffix !== undefined ? { store_file_suffix: storeFileSuffix } : {}),
    ...(adapterFileSuffix !== undefined ? { adapter_file_suffix: adapterFileSuffix } : {}),
    ...(oracleFileSuffix !== undefined ? { oracle_file_suffix: oracleFileSuffix } : {}),
    ...(split !== undefined ? { split } : {}),
    ...(exportsMode !== undefined ? { exports: exportsMode } : {}),
    ...(pubOnly !== undefined ? { pub_only: pubOnly } : {}),
    ...(wireOnly !== undefined ? { wire_only: wireOnly } : {}),
    ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
    ...(enumPrefixes !== undefined ? { enum_prefixes: enumPrefixes } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
    ...(bigintTypes !== undefined ? { bigint_types: bigintTypes } : {}),
    ...(bigintAreas !== undefined ? { bigint_areas: bigintAreas } : {}),
    ...(callerRoots !== undefined ? { caller_roots: callerRoots } : {}),
    ...(unusedPub !== undefined ? { unused_pub: unusedPub } : {}),
    ...(unusedPubIgnoreAreas !== undefined ? { unused_pub_ignore_areas: unusedPubIgnoreAreas } : {}),
  };
}
