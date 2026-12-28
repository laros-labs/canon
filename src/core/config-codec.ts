import { resolveBytesEncoding } from './canon_core.rules.canon.ts';
import type { BytesEncoding } from './canon_core.types.canon.ts';
import { CanonConfigError, isTomlTable, type TomlValue } from './toml.ts';
import {
  extractRawCodecOpts,
  parseAstCodecOpts,
  validateAreaCodecOptsKeys,
  validateAstCodecOptsKeys,
  VALID_CODEC_TOP_LEVEL_KEYS,
  VALID_CODEC_VARIANT_KEYS,
} from './config-codec-parse.ts';

export {
  extractRawCodecOpts,
  parseAstCodecOpts,
  validateAreaCodecOptsKeys,
  validateAstCodecOptsKeys,
  VALID_CODEC_TOP_LEVEL_KEYS,
  VALID_CODEC_VARIANT_KEYS,
};

export type CodecFieldCase = 'preserve' | 'camel';
export type CodecOptionMode = 'null' | 'undefined' | 'omit' | 'nullish';
export type CodecFieldOptionMode = 'null' | 'undefined' | 'omit' | 'nullish';
export type CodecIntMode = 'bigint' | 'number';
export type CodecWireMode = 'string' | 'bytes';
export type CodecBytesEncoding = 'base64' | 'base64url' | 'hex' | 'raw';
export type CodecUnionStyle = 'tagged' | 'external' | 'untagged_exclusive' | 'untagged';
export type CodecExtraKeysMode = 'reject' | 'strip' | 'passthrough';
export type CodecDecimalMode = 'string' | 'number';
export type CodecTemporalMode = 'iso_string' | 'epoch_ms' | 'temporal_api';
export type CodecJsonSchemaMode = 'best_effort' | 'strict';
export type CodecJsonSchemaRecursionMode = 'unroll' | 'cyclic_ref';

export interface ManifestCodecConfig {
  readonly field_case: CodecFieldCase;
  readonly option: CodecOptionMode;
  readonly int: CodecIntMode;
  readonly decimal?: CodecDecimalMode;
  readonly temporal?: CodecTemporalMode;
  readonly bytes_encoding?: CodecBytesEncoding;
  readonly json_schema?: CodecJsonSchemaMode;
  readonly json_schema_recursion?: CodecJsonSchemaRecursionMode;
}

export interface CodecVariantConfig {
  readonly tag_field: string;
  readonly tag: string | boolean;
  readonly fields?: readonly string[];
  readonly field_map?: Readonly<Record<string, string>>;
  readonly field_options?: Readonly<Record<string, CodecFieldOptionMode>>;
  readonly field_case?: CodecFieldCase;
  readonly option?: CodecOptionMode;
  readonly extra_keys?: CodecExtraKeysMode;
  readonly temporal?: CodecTemporalMode;
  readonly decimal?: CodecDecimalMode;
  readonly wire?: CodecWireMode;
}

export interface CodecOptions {
  readonly field_case?: CodecFieldCase;
  readonly fields?: Readonly<Record<string, string>>;
  readonly wire?: CodecWireMode;
  readonly option?: CodecOptionMode;
  readonly field_options?: Readonly<Record<string, CodecFieldOptionMode>>;
  readonly int?: CodecIntMode;
  readonly timestamp_int?: CodecIntMode;
  readonly duration_int?: CodecIntMode;
  readonly variants?: Readonly<Record<string, CodecVariantConfig>>;
  readonly enum_variants?: Readonly<Record<string, string>>;
  readonly union_style?: CodecUnionStyle;
  readonly tag_field?: string;
  readonly content_field?: string;
  readonly strip_prefix?: string;
  readonly extra_keys?: CodecExtraKeysMode;
  readonly wire_require_defaults?: boolean;
  readonly decimal?: CodecDecimalMode;
  readonly temporal?: CodecTemporalMode;
  readonly bytes_encoding?: CodecBytesEncoding;
  readonly json_schema?: CodecJsonSchemaMode;
  readonly json_schema_recursion?: CodecJsonSchemaRecursionMode;
}

export const DEFAULT_CODEC_CONFIG: ManifestCodecConfig = { field_case: 'preserve', option: 'null', int: 'number' };

const ALLOWED_CODEC_KEYS = new Set([
  'field_case',
  'option',
  'int',
  'decimal',
  'temporal',
  'bytes_encoding',
  'json_schema',
  'json_schema_recursion',
]);

/** Parses the optional `[codec]` table from `canon.toml`. */
export function parseManifestCodecConfig(rawVal: TomlValue | undefined): ManifestCodecConfig {
  if (rawVal === undefined) return DEFAULT_CODEC_CONFIG;
  if (!isTomlTable(rawVal)) {
    throw new CanonConfigError('Expected [codec] to be a TOML table.');
  }
  for (const key of Object.keys(rawVal)) {
    if (!ALLOWED_CODEC_KEYS.has(key)) {
      throw new CanonConfigError(`Unknown canon.toml key "codec.${key}".`);
    }
  }
  const fieldCase = rawVal.field_case ?? DEFAULT_CODEC_CONFIG.field_case;
  if (fieldCase !== 'preserve' && fieldCase !== 'camel') {
    throw new CanonConfigError('Invalid "codec.field_case": expected "preserve" or "camel".');
  }
  const option = rawVal.option ?? DEFAULT_CODEC_CONFIG.option;
  if (option !== 'null' && option !== 'undefined' && option !== 'omit' && option !== 'nullish') {
    throw new CanonConfigError('Invalid "codec.option": expected "null", "undefined", "omit", or "nullish".');
  }
  const intMode = rawVal.int ?? DEFAULT_CODEC_CONFIG.int;
  if (intMode !== 'bigint' && intMode !== 'number') {
    throw new CanonConfigError('Invalid "codec.int": expected "bigint" or "number".');
  }
  const decimal = rawVal.decimal;
  if (decimal !== undefined && decimal !== 'string' && decimal !== 'number') {
    throw new CanonConfigError('Invalid "codec.decimal": expected "string" or "number".');
  }
  const temporal = rawVal.temporal;
  if (temporal !== undefined && temporal !== 'iso_string' && temporal !== 'epoch_ms' && temporal !== 'temporal_api') {
    throw new CanonConfigError('Invalid "codec.temporal": expected "iso_string", "epoch_ms", or "temporal_api".');
  }
  const bytesEncoding = rawVal.bytes_encoding;
  if (
    bytesEncoding !== undefined &&
    bytesEncoding !== 'base64' &&
    bytesEncoding !== 'base64url' &&
    bytesEncoding !== 'hex' &&
    bytesEncoding !== 'raw'
  ) {
    throw new CanonConfigError('Invalid "codec.bytes_encoding": expected "base64", "base64url", "hex", or "raw".');
  }
  const jsonSchema = rawVal.json_schema;
  if (jsonSchema !== undefined && jsonSchema !== 'best_effort' && jsonSchema !== 'strict') {
    throw new CanonConfigError('Invalid "codec.json_schema": expected "best_effort" or "strict".');
  }
  const jsonSchemaRecursion = rawVal.json_schema_recursion;
  if (jsonSchemaRecursion !== undefined && jsonSchemaRecursion !== 'unroll' && jsonSchemaRecursion !== 'cyclic_ref') {
    throw new CanonConfigError('Invalid "codec.json_schema_recursion": expected "unroll" or "cyclic_ref".');
  }
  return {
    field_case: fieldCase,
    option,
    int: intMode,
    ...(decimal !== undefined ? { decimal } : {}),
    ...(temporal !== undefined ? { temporal } : {}),
    ...(bytesEncoding !== undefined ? { bytes_encoding: bytesEncoding } : {}),
    ...(jsonSchema !== undefined ? { json_schema: jsonSchema } : {}),
    ...(jsonSchemaRecursion !== undefined ? { json_schema_recursion: jsonSchemaRecursion } : {}),
  };
}

/** Converts a Canon `snake_case` field name to `camelCase`. */
export function snakeToCamel(name: string): string {
  return name.replace(/(?!^)_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

const BYTES_ENCODING_SPEC: Readonly<Record<CodecBytesEncoding, BytesEncoding>> = {
  base64: 'bytes_base64',
  base64url: 'bytes_base64url',
  hex: 'bytes_hex',
  raw: 'bytes_raw',
};

const BYTES_ENCODING_OUT: Readonly<Record<BytesEncoding, CodecBytesEncoding>> = {
  bytes_base64: 'base64',
  bytes_base64url: 'base64url',
  bytes_hex: 'hex',
  bytes_raw: 'raw',
};

/** Resolves effective `Bytes` wire encoding via `resolve_bytes_encoding`. */
export function resolveCodecBytesEncoding(opts?: {
  readonly bytes_encoding?: CodecBytesEncoding;
  readonly wire?: CodecWireMode;
}): CodecBytesEncoding {
  const spec: BytesEncoding | null = opts?.bytes_encoding !== undefined ? BYTES_ENCODING_SPEC[opts.bytes_encoding] : null;
  return BYTES_ENCODING_OUT[resolveBytesEncoding(spec, opts?.wire === 'bytes')];
}

/** Resolves the TypeScript wire field name for a Canon record field using `CodecOptions`. */
export function resolveWireFieldName(
  canonField: string,
  opts?: { readonly field_case?: CodecFieldCase; readonly fields?: Readonly<Record<string, string>> },
): string {
  if (opts?.fields !== undefined && Object.prototype.hasOwnProperty.call(opts.fields, canonField)) {
    return opts.fields[canonField]!;
  }
  return opts?.field_case === 'camel' ? snakeToCamel(canonField) : canonField;
}

/** Resolves the TypeScript wire string literal for a Canon enum/lattice/subset member using `CodecOptions`. */
export function resolveWireMemberName(canonMember: string, opts?: { readonly enum_variants?: Readonly<Record<string, string>> }): string {
  if (opts?.enum_variants !== undefined && Object.prototype.hasOwnProperty.call(opts.enum_variants, canonMember)) {
    return opts.enum_variants[canonMember]!;
  }
  return canonMember;
}

/** Reverse-maps a TypeScript wire string literal back to a Canon enum/lattice/subset member name. */
export function resolveCanonMemberName(
  wireMember: string,
  canonMembers: readonly string[],
  opts?: { readonly enum_variants?: Readonly<Record<string, string>> },
): string {
  for (const m of canonMembers) {
    if (resolveWireMemberName(m, opts) === wireMember) return m;
  }
  return wireMember;
}

/** Resolves the wire option encoding mode (`"null" | "undefined" | "omit" | "nullish"`) for a record field. */
export function resolveFieldOptionMode(canonField: string, wireField: string, opts?: CodecOptions): CodecFieldOptionMode {
  if (opts?.field_options !== undefined) {
    if (Object.prototype.hasOwnProperty.call(opts.field_options, canonField)) {
      return opts.field_options[canonField]!;
    }
    if (Object.prototype.hasOwnProperty.call(opts.field_options, wireField)) {
      return opts.field_options[wireField]!;
    }
  }
  return opts?.option ?? 'null';
}

/**
 * Merges variant-level codec overrides (`opts.variants?.[variantName]`) over base `CodecOptions`.
 * When `fieldNames` is supplied, positional `vCfg.fields` entries map by index into `CodecOptions.fields`.
 */
export function resolveVariantCodecOptions(opts: CodecOptions, variantName: string, fieldNames?: readonly string[]): CodecOptions {
  const vCfg = opts.variants?.[variantName];
  if (vCfg === undefined) return opts;
  let mergedFields: Record<string, string> | undefined = opts.fields !== undefined ? { ...opts.fields } : undefined;
  if (vCfg.fields !== undefined && fieldNames !== undefined) {
    mergedFields = mergedFields ?? {};
    for (let i = 0; i < fieldNames.length; i += 1) {
      const override = vCfg.fields[i];
      if (override !== undefined) mergedFields[fieldNames[i]!] = override;
    }
  }
  if (vCfg.field_map !== undefined) {
    mergedFields = { ...(mergedFields ?? {}), ...vCfg.field_map };
  }
  const hasOverride =
    mergedFields !== undefined ||
    vCfg.field_options !== undefined ||
    vCfg.field_case !== undefined ||
    vCfg.option !== undefined ||
    vCfg.extra_keys !== undefined ||
    vCfg.temporal !== undefined ||
    vCfg.decimal !== undefined ||
    vCfg.wire !== undefined;
  if (!hasOverride) return opts;
  return {
    ...opts,
    ...(mergedFields !== undefined ? { fields: mergedFields } : {}),
    ...(vCfg.field_options !== undefined ? { field_options: { ...(opts.field_options ?? {}), ...vCfg.field_options } } : {}),
    ...(vCfg.field_case !== undefined ? { field_case: vCfg.field_case } : {}),
    ...(vCfg.option !== undefined ? { option: vCfg.option } : {}),
    ...(vCfg.extra_keys !== undefined ? { extra_keys: vCfg.extra_keys } : {}),
    ...(vCfg.temporal !== undefined ? { temporal: vCfg.temporal } : {}),
    ...(vCfg.decimal !== undefined ? { decimal: vCfg.decimal } : {}),
    ...(vCfg.wire !== undefined ? { wire: vCfg.wire } : {}),
  };
}

/** Resolves the wire tag literal for a union variant under `variants` / `strip_prefix`. */
export function resolveUnionVariantWireTag(
  variantName: string,
  opts?: { readonly variants?: Readonly<Record<string, CodecVariantConfig>>; readonly strip_prefix?: string },
): string | boolean {
  const explicit = opts?.variants?.[variantName]?.tag;
  if (explicit !== undefined) return explicit;
  if (opts?.strip_prefix !== undefined && opts.strip_prefix.length > 0 && variantName.startsWith(opts.strip_prefix)) {
    const stripped = variantName.slice(opts.strip_prefix.length);
    if (stripped.length > 0) return stripped;
  }
  return variantName;
}

/** Merges ordered `CodecOptions` layers (later layers override earlier layers). */
export function mergeCodecOptions(...layers: readonly (CodecOptions | undefined)[]): CodecOptions {
  let field_case: CodecFieldCase | undefined;
  let option: CodecOptionMode | undefined;
  let field_options: Record<string, CodecFieldOptionMode> | undefined;
  let intMode: CodecIntMode | undefined;
  let timestampInt: CodecIntMode | undefined;
  let durationInt: CodecIntMode | undefined;
  let wire: CodecWireMode | undefined;
  let fields: Record<string, string> | undefined;
  let variants: Record<string, CodecVariantConfig> | undefined;
  let enum_variants: Record<string, string> | undefined;
  let union_style: CodecUnionStyle | undefined;
  let tag_field: string | undefined;
  let content_field: string | undefined;
  let strip_prefix: string | undefined;
  let extra_keys: CodecExtraKeysMode | undefined;
  let wire_require_defaults: boolean | undefined;
  let decimal: CodecDecimalMode | undefined;
  let temporal: CodecTemporalMode | undefined;
  let bytes_encoding: CodecBytesEncoding | undefined;
  let json_schema: CodecJsonSchemaMode | undefined;
  let json_schema_recursion: CodecJsonSchemaRecursionMode | undefined;

  for (const layer of layers) {
    if (layer === undefined) continue;
    if (layer.field_case !== undefined) field_case = layer.field_case;
    if (layer.option !== undefined) option = layer.option;
    if (layer.field_options !== undefined) field_options = { ...(field_options ?? {}), ...layer.field_options };
    if (layer.int !== undefined) intMode = layer.int;
    if (layer.timestamp_int !== undefined) timestampInt = layer.timestamp_int;
    if (layer.duration_int !== undefined) durationInt = layer.duration_int;
    if (layer.wire !== undefined) wire = layer.wire;
    if (layer.fields !== undefined) fields = { ...(fields ?? {}), ...layer.fields };
    if (layer.variants !== undefined) variants = { ...(variants ?? {}), ...layer.variants };
    if (layer.enum_variants !== undefined) enum_variants = { ...(enum_variants ?? {}), ...layer.enum_variants };
    if (layer.union_style !== undefined) union_style = layer.union_style;
    if (layer.tag_field !== undefined) tag_field = layer.tag_field;
    if (layer.content_field !== undefined) content_field = layer.content_field;
    if (layer.strip_prefix !== undefined) strip_prefix = layer.strip_prefix;
    if (layer.extra_keys !== undefined) extra_keys = layer.extra_keys;
    if (layer.wire_require_defaults !== undefined) wire_require_defaults = layer.wire_require_defaults;
    if (layer.decimal !== undefined) decimal = layer.decimal;
    if (layer.temporal !== undefined) temporal = layer.temporal;
    if (layer.bytes_encoding !== undefined) bytes_encoding = layer.bytes_encoding;
    if (layer.json_schema !== undefined) json_schema = layer.json_schema;
    if (layer.json_schema_recursion !== undefined) json_schema_recursion = layer.json_schema_recursion;
  }
  return {
    ...(field_case !== undefined ? { field_case } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(wire !== undefined ? { wire } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(field_options !== undefined ? { field_options } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
    ...(timestampInt !== undefined ? { timestamp_int: timestampInt } : {}),
    ...(durationInt !== undefined ? { duration_int: durationInt } : {}),
    ...(variants !== undefined ? { variants } : {}),
    ...(enum_variants !== undefined ? { enum_variants } : {}),
    ...(union_style !== undefined ? { union_style } : {}),
    ...(tag_field !== undefined ? { tag_field } : {}),
    ...(content_field !== undefined ? { content_field } : {}),
    ...(strip_prefix !== undefined ? { strip_prefix } : {}),
    ...(extra_keys !== undefined ? { extra_keys } : {}),
    ...(wire_require_defaults !== undefined ? { wire_require_defaults } : {}),
    ...(decimal !== undefined ? { decimal } : {}),
    ...(temporal !== undefined ? { temporal } : {}),
    ...(bytes_encoding !== undefined ? { bytes_encoding } : {}),
    ...(json_schema !== undefined ? { json_schema } : {}),
    ...(json_schema_recursion !== undefined ? { json_schema_recursion } : {}),
  };
}

/** Returns expected member/field/variant names for a `SemType` during `binds schema` inspection. */
export function schemaExpectedMemberNames(semType: {
  readonly kind: string;
  readonly members?: readonly string[];
  readonly fields?: ReadonlyMap<string, unknown>;
  readonly variants?: ReadonlyMap<string, unknown>;
}): readonly string[] {
  if ((semType.kind === 'enum' || semType.kind === 'lattice' || semType.kind === 'subset') && semType.members !== undefined) {
    return semType.members;
  }
  if (semType.kind === 'record' && semType.fields !== undefined) return [...semType.fields.keys()];
  if (semType.kind === 'union' && semType.variants !== undefined) return [...semType.variants.keys()];
  return [];
}
