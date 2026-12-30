/**
 * Unified table-driven `[codegen]` shared defaults and target-family schemas
 * (`[codegen.ts]`, `[codegen.js]`, `[codegen.python]`, `[codegen.rust]`).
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

export type { TsAppSplitKind };
export type TsAppRuntimeMode = 'shared' | 'inline';
export type TsAppFunctionCase = 'snake' | 'camel';
export type TsAppExportMode = 'auto' | 'pub_only';
export type TsAppUnusedPubMode = 'off' | 'warn' | 'error';
export type TsDecimalRuntime = 'builtin' | 'metior';

export type TsZodCodecsMode = 'inline' | 'split' | 'none';
export const DEFAULT_TS_ZOD_CODEC_FILE_SUFFIX = '.zod-codec.canon.ts';

export type UniversalFeatureName = 'app' | 'validator' | 'store' | 'port' | 'oracle' | 'adapter';
export const UNIVERSAL_FEATURE_NAMES: readonly UniversalFeatureName[] = Object.freeze([
  'app',
  'validator',
  'store',
  'port',
  'oracle',
  'adapter',
]);

export type TsFeatureName = UniversalFeatureName;
export type PyFeatureName = UniversalFeatureName;
export type RustFeatureName = UniversalFeatureName;

export const TS_FEATURE_NAMES: readonly TsFeatureName[] = UNIVERSAL_FEATURE_NAMES;
export const PY_FEATURE_NAMES: readonly PyFeatureName[] = UNIVERSAL_FEATURE_NAMES;
export const RUST_FEATURE_NAMES: readonly RustFeatureName[] = UNIVERSAL_FEATURE_NAMES;

const VALID_SPLIT_KINDS = new Set<TsAppSplitKind>(DEFAULT_TS_APP_SPLITS);

const FEATURE_TO_TARGET_FEATURE: Readonly<Record<UniversalFeatureName, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  port: 'feat_port',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
});

/** Shared default options accepted directly under `[codegen]` and inherited by language target tables. */
export interface CodegenSharedDefaults {
  readonly out_dir?: string;
  readonly adapter_out_dir?: string;
  readonly features?: readonly UniversalFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly UniversalFeatureName[]>>;
  readonly areas?: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly auto_imports?: boolean;
  readonly exports?: TsAppExportMode;
  readonly wire_only?: boolean;
  readonly runtime?: TsAppRuntimeMode;
  readonly runtime_roots?: readonly string[];
  readonly split?: readonly TsAppSplitKind[];
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
}

export const CODEGEN_SHARED_DEFAULT_KEYS: ReadonlySet<string> = new Set([
  'out_dir',
  'adapter_out_dir',
  'features',
  'area_features',
  'areas',
  'imports',
  'auto_areas',
  'auto_features',
  'auto_imports',
  'exports',
  'wire_only',
  'runtime',
  'runtime_roots',
  'split',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
  'enum_strip_prefix',
  'enum_prefixes',
]);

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
  readonly validator_file_suffix?: string;
  readonly zod_codecs?: TsZodCodecsMode;
  readonly zod_codec_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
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
  readonly exports?: TsAppExportMode;
  readonly file_suffix?: string;
  readonly validator_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly adapter_out_dir?: string;
  readonly wire_only?: boolean;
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
  readonly validator_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly oracle_file_suffix?: string;
  readonly split?: readonly TsAppSplitKind[];
  readonly exports?: TsAppExportMode;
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

export function parseSplitOption(t: Record<string, TomlValue>, section: string): readonly TsAppSplitKind[] | undefined {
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

export function readOptBool(t: Readonly<Record<string, TomlValue>>, section: string, key: string): boolean | undefined {
  return t[key] !== undefined ? readTomlScalar(t[key], `${section}.${key}`, 'boolean', false) : undefined;
}

export function readOptRelDir(t: Readonly<Record<string, TomlValue>>, section: string, key: string): string | undefined {
  const raw = readTomlScalar(t[key], `${section}.${key}`, 'opt_string');
  return raw !== undefined ? validateSafeRelDir(raw, `${section}.${key}`) : undefined;
}

export function parseFeatureList<F extends string>(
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
    const mapped = Object.hasOwn(FEATURE_TO_TARGET_FEATURE, trimmed)
      ? FEATURE_TO_TARGET_FEATURE[trimmed as UniversalFeatureName]
      : undefined;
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

export function parseAreaFeaturesTable<F extends string>(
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

export interface FamilyParserSpec {
  readonly section: string;
  readonly family: TargetFamily;
  readonly allowedFeatures: readonly UniversalFeatureName[];
  readonly boolKeys: readonly string[];
  readonly relDirKeys: readonly string[];
  readonly suffixParser: (raw: TomlValue | undefined, keyPath: string, example: string) => string | undefined;
  readonly suffixSpecs: readonly (readonly [string, string])[];
  readonly enumSpecs: readonly (readonly [string, readonly string[]])[];
  readonly stringListKeys: readonly string[];
  readonly relDirListKeys: readonly string[];
  readonly hasSplit?: boolean;
  readonly defaultFileSuffix?: string;
  readonly alwaysEmptyArrays?: readonly string[];
  readonly alwaysEmptyMaps?: readonly string[];
}

function buildAllowedKeys(spec: FamilyParserSpec): ReadonlySet<string> {
  return new Set<string>([
    'features',
    'area_features',
    'areas',
    'imports',
    'enum_prefixes',
    ...(spec.hasSplit ? ['split'] : []),
    ...spec.boolKeys,
    ...spec.relDirKeys,
    ...spec.suffixSpecs.map(([k]) => k),
    ...spec.enumSpecs.map(([k]) => k),
    ...spec.stringListKeys,
    ...spec.relDirListKeys,
  ]);
}

function mergeRecordMaps<V>(
  base: Readonly<Record<string, V>> | undefined,
  override: Readonly<Record<string, V>> | undefined,
): Record<string, V> {
  const out: Record<string, V> = Object.create(null) as Record<string, V>;
  if (base !== undefined) {
    for (const [k, v] of Object.entries(base)) out[k] = v;
  }
  if (override !== undefined) {
    for (const [k, v] of Object.entries(override)) out[k] = v;
  }
  return out;
}

/**
 * Table-driven parser shared by `[codegen.ts]`, `[codegen.js]`, `[codegen.python]`,
 * and `[codegen.rust]`, applying optional inherited `[codegen]` top-level defaults.
 */
export function parseFamilyCodegenTable<T>(raw: TomlValue, spec: FamilyParserSpec, shared?: CodegenSharedDefaults): T {
  const { section, family, allowedFeatures } = spec;
  const t = asTable(raw, section);
  const allowedKeys = buildAllowedKeys(spec);
  assertKnownKeys(t, allowedKeys, section);

  const out: Record<string, unknown> = {};
  const assign = (key: string, value: unknown): void => {
    if (value !== undefined) out[key] = value;
  };
  const sharedVal = <K extends keyof CodegenSharedDefaults>(key: K): CodegenSharedDefaults[K] | undefined =>
    shared !== undefined && allowedKeys.has(key) ? shared[key] : undefined;

  const features = parseFeatureList(t.features, `${section}.features`, family, allowedFeatures) ?? sharedVal('features');
  assign('features', features);

  const ownAreaFeatures = parseAreaFeaturesTable(t.area_features, `${section}.area_features`, family, allowedFeatures);
  const sharedAreaFeatures = sharedVal('area_features');
  if (ownAreaFeatures !== undefined || sharedAreaFeatures !== undefined) {
    out.area_features = mergeRecordMaps(sharedAreaFeatures, ownAreaFeatures);
  }

  const ownAreas = parseAreasTable(t.areas, `${section}.areas`);
  out.areas = sharedVal('areas') !== undefined ? mergeRecordMaps(sharedVal('areas'), ownAreas) : ownAreas;

  const ownImports = t.imports !== undefined ? parseImportsTable(t.imports, `${section}.imports`) : undefined;
  const sharedImports = sharedVal('imports');
  if (ownImports !== undefined || sharedImports !== undefined) {
    out.imports = mergeRecordMaps(sharedImports, ownImports);
  } else if (spec.alwaysEmptyMaps?.includes('imports')) {
    out.imports = Object.create(null) as Record<string, string>;
  }

  const ownEnumPrefixes = t.enum_prefixes !== undefined ? parseEnumPrefixesTable(t.enum_prefixes, `${section}.enum_prefixes`) : undefined;
  const sharedEnumPrefixes = sharedVal('enum_prefixes');
  if (ownEnumPrefixes !== undefined || sharedEnumPrefixes !== undefined) {
    out.enum_prefixes = mergeRecordMaps(sharedEnumPrefixes, ownEnumPrefixes);
  } else if (spec.alwaysEmptyMaps?.includes('enum_prefixes')) {
    out.enum_prefixes = Object.create(null) as Record<string, string>;
  }

  if (spec.hasSplit) {
    assign('split', parseSplitOption(t, section) ?? sharedVal('split'));
  }

  for (const key of spec.boolKeys) {
    assign(key, readOptBool(t, section, key) ?? (sharedVal(key as keyof CodegenSharedDefaults) as boolean | undefined));
  }
  for (const key of spec.relDirKeys) {
    assign(key, readOptRelDir(t, section, key) ?? (sharedVal(key as keyof CodegenSharedDefaults) as string | undefined));
  }
  for (const [key, example] of spec.suffixSpecs) {
    const val = spec.suffixParser(t[key], `${section}.${key}`, example);
    if (val !== undefined) out[key] = val;
    else if (key === 'file_suffix' && spec.defaultFileSuffix !== undefined) out[key] = spec.defaultFileSuffix;
  }
  for (const [key, allowed] of spec.enumSpecs) {
    assign(key, parseEnumOption(t, section, key, allowed) ?? sharedVal(key as keyof CodegenSharedDefaults));
  }
  const assignListKeys = (keys: readonly string[], parseList: (rawVal: TomlValue, keyPath: string) => readonly string[]): void => {
    for (const key of keys) {
      if (t[key] !== undefined) {
        out[key] = parseList(t[key], `${section}.${key}`);
      } else {
        const inherited = sharedVal(key as keyof CodegenSharedDefaults);
        if (inherited !== undefined) out[key] = inherited;
        else if (spec.alwaysEmptyArrays?.includes(key)) out[key] = [];
      }
    }
  };
  assignListKeys(spec.relDirListKeys, (rawVal, keyPath) => parseRelDirList(rawVal, keyPath));
  assignListKeys(spec.stringListKeys, (rawVal, keyPath) => dedupeTrimmedStrings(asStringArray(rawVal, keyPath, []), keyPath));

  return out as T;
}

const SHARED_DEFAULTS_SPEC: FamilyParserSpec = {
  section: 'codegen',
  family: 'fam_ts',
  allowedFeatures: UNIVERSAL_FEATURE_NAMES,
  boolKeys: ['auto_areas', 'auto_features', 'auto_imports', 'wire_only', 'enum_strip_prefix'],
  relDirKeys: ['out_dir', 'adapter_out_dir'],
  suffixParser: () => undefined,
  suffixSpecs: [],
  enumSpecs: [
    ['runtime', ['shared', 'inline']],
    ['exports', ['auto', 'pub_only']],
    ['unused_pub', ['off', 'warn', 'error']],
  ],
  stringListKeys: ['unused_pub_ignore_areas'],
  relDirListKeys: ['runtime_roots', 'caller_roots'],
  hasSplit: true,
};

/** Parses and validates shared top-level default keys directly under `[codegen]`. */
export function parseCodegenSharedDefaults(rawTable: Readonly<Record<string, TomlValue>>): CodegenSharedDefaults | undefined {
  const picked: Record<string, TomlValue> = Object.create(null) as Record<string, TomlValue>;
  let count = 0;
  for (const [k, v] of Object.entries(rawTable)) {
    if (CODEGEN_SHARED_DEFAULT_KEYS.has(k)) {
      picked[k] = v;
      count++;
    }
  }
  if (count === 0) return undefined;
  const parsed = parseFamilyCodegenTable<CodegenSharedDefaults & { areas?: Readonly<Record<string, string>> }>(
    picked,
    SHARED_DEFAULTS_SPEC,
  );
  if (picked.areas === undefined) {
    const { areas: _drop, ...rest } = parsed;
    return rest;
  }
  return parsed;
}

const TS_FAMILY_SPEC: FamilyParserSpec = {
  section: 'codegen.ts',
  family: 'fam_ts',
  allowedFeatures: TS_FEATURE_NAMES,
  boolKeys: ['auto_areas', 'auto_features', 'auto_imports', 'enum_strip_prefix', 'wire_only', 'json_schema_ids', 'one_of'],
  relDirKeys: ['out_dir', 'adapter_out_dir'],
  suffixParser: parseTsSuffix,
  suffixSpecs: [
    ['file_suffix', '".canon.ts"'],
    ['validator_file_suffix', '".zod.canon.ts"'],
    ['zod_codec_file_suffix', '".zod-codec.canon.ts"'],
    ['store_file_suffix', '".store.canon.ts"'],
    ['adapter_file_suffix', '".adapter.canon.ts"'],
  ],
  enumSpecs: [
    ['runtime', ['shared', 'inline']],
    ['function_case', ['snake', 'camel']],
    ['exports', ['auto', 'pub_only']],
    ['unused_pub', ['off', 'warn', 'error']],
    ['int', ['bigint', 'number']],
    ['decimal_runtime', ['builtin', 'metior']],
    ['zod_codecs', ['inline', 'split', 'none']],
  ],
  stringListKeys: ['unused_pub_ignore_areas', 'bigint_types', 'bigint_areas'],
  relDirListKeys: ['runtime_roots', 'caller_roots'],
  hasSplit: true,
  alwaysEmptyArrays: ['runtime_roots', 'bigint_types', 'bigint_areas'],
  alwaysEmptyMaps: ['imports', 'enum_prefixes'],
};

const PYTHON_FAMILY_SPEC: FamilyParserSpec = {
  section: 'codegen.python',
  family: 'fam_python',
  allowedFeatures: PY_FEATURE_NAMES,
  boolKeys: ['auto_areas', 'auto_features', 'wire_only', 'enum_strip_prefix'],
  relDirKeys: ['out_dir', 'adapter_out_dir'],
  suffixParser: parsePySuffix,
  suffixSpecs: [
    ['file_suffix', '"_contract.py"'],
    ['validator_file_suffix', '"_pydantic_canon.py"'],
    ['store_file_suffix', '"_store_canon.py"'],
    ['adapter_file_suffix', '"_adapter_canon.py"'],
  ],
  enumSpecs: [
    ['exports', ['auto', 'pub_only']],
    ['unused_pub', ['off', 'warn', 'error']],
  ],
  stringListKeys: ['unused_pub_ignore_areas'],
  relDirListKeys: ['caller_roots'],
};

const RUST_FAMILY_SPEC: FamilyParserSpec = {
  section: 'codegen.rust',
  family: 'fam_rust',
  allowedFeatures: RUST_FEATURE_NAMES,
  boolKeys: ['auto_areas', 'auto_features', 'wire_only', 'enum_strip_prefix'],
  relDirKeys: ['out_dir', 'adapter_out_dir'],
  suffixParser: parseRsSuffix,
  suffixSpecs: [
    ['file_suffix', '".canon.rs"'],
    ['validator_file_suffix', '".serde.canon.rs"'],
    ['store_file_suffix', '".store.canon.rs"'],
    ['adapter_file_suffix', '".adapter.canon.rs"'],
    ['oracle_file_suffix', '".oracle.canon.rs"'],
  ],
  enumSpecs: [
    ['runtime', ['shared', 'inline']],
    ['exports', ['auto', 'pub_only']],
    ['unused_pub', ['off', 'warn', 'error']],
    ['int', ['bigint', 'number']],
  ],
  stringListKeys: ['unused_pub_ignore_areas', 'bigint_types', 'bigint_areas'],
  relDirListKeys: ['runtime_roots', 'caller_roots'],
  hasSplit: true,
};

/** Parses and validates `[codegen.ts]` in `canon.toml`. */
export function parseTsFamilyCodegenConfig(raw: TomlValue, shared?: CodegenSharedDefaults): TsFamilyCodegenConfig {
  return parseFamilyCodegenTable<TsFamilyCodegenConfig>(raw, TS_FAMILY_SPEC, shared);
}

/** Parses and validates `[codegen.python]` in `canon.toml`. */
export function parsePythonFamilyCodegenConfig(raw: TomlValue, shared?: CodegenSharedDefaults): PythonFamilyCodegenConfig {
  return parseFamilyCodegenTable<PythonFamilyCodegenConfig>(raw, PYTHON_FAMILY_SPEC, shared);
}

/** Parses and validates `[codegen.rust]` in `canon.toml`. */
export function parseRustFamilyCodegenConfig(raw: TomlValue, shared?: CodegenSharedDefaults): RustFamilyCodegenConfig {
  return parseFamilyCodegenTable<RustFamilyCodegenConfig>(raw, RUST_FAMILY_SPEC, shared);
}
