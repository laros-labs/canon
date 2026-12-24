import type { CodecOpts, Expr, FieldInit } from './ast.ts';
import { CanonConfigError, isTomlTable, type TomlValue } from './toml.ts';

export type CodecFieldCase = 'preserve' | 'camel';
export type CodecOptionMode = 'null' | 'undefined' | 'omit' | 'nullish';
export type CodecFieldOptionMode = 'null' | 'undefined' | 'omit' | 'nullish';
export type CodecIntMode = 'bigint' | 'number';
export type CodecWireMode = 'string' | 'bytes';
export type CodecUnionStyle = 'tagged' | 'external' | 'untagged_exclusive';
export type CodecExtraKeysMode = 'reject' | 'strip' | 'passthrough';
export type CodecDecimalMode = 'string' | 'number';
export type CodecTemporalMode = 'iso_string' | 'epoch_ms' | 'temporal_api';

export interface ManifestCodecConfig {
  readonly field_case: CodecFieldCase;
  readonly option: CodecOptionMode;
  readonly int: CodecIntMode;
  readonly decimal?: CodecDecimalMode;
  readonly temporal?: CodecTemporalMode;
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
}

export const DEFAULT_CODEC_CONFIG: ManifestCodecConfig = { field_case: 'preserve', option: 'null', int: 'number' };

const ALLOWED_CODEC_KEYS = new Set(['field_case', 'option', 'int', 'decimal', 'temporal']);
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
  return {
    field_case: fieldCase,
    option,
    int: intMode,
    ...(decimal !== undefined ? { decimal } : {}),
    ...(temporal !== undefined ? { temporal } : {}),
  };
}

/** Converts a Canon `snake_case` field name to `camelCase`. */
export function snakeToCamel(name: string): string {
  return name.replace(/(?!^)_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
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

function unwrapExpr(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function asStrLit(e: Expr): string | undefined {
  const u = unwrapExpr(e);
  return u.kind === 'string' ? u.value : undefined;
}

function asBoolLit(e: Expr): boolean | undefined {
  const u = unwrapExpr(e);
  return u.kind === 'bool' ? u.value : undefined;
}

/**
 * Merges variant-level codec overrides (`opts.variants?.[variantName]`) over base `CodecOptions`.
 * When `fieldNames` is supplied, positional `vCfg.fields` entries map by index into `CodecOptions.fields`.
 */
export function resolveVariantCodecOptions(
  opts: CodecOptions,
  variantName: string,
  fieldNames?: readonly string[],
): CodecOptions {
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
    vCfg.extra_keys !== undefined;
  if (!hasOverride) return opts;
  return {
    ...opts,
    ...(mergedFields !== undefined ? { fields: mergedFields } : {}),
    ...(vCfg.field_options !== undefined
      ? { field_options: { ...(opts.field_options ?? {}), ...vCfg.field_options } }
      : {}),
    ...(vCfg.field_case !== undefined ? { field_case: vCfg.field_case } : {}),
    ...(vCfg.option !== undefined ? { option: vCfg.option } : {}),
    ...(vCfg.extra_keys !== undefined ? { extra_keys: vCfg.extra_keys } : {}),
  };
}

/** Resolves the wire discriminator tag for a union variant, respecting `variants` and `strip_prefix`. */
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

function asStrOrBoolLit(e: Expr): string | boolean | undefined {
  const u = unwrapExpr(e);
  if (u.kind === 'string') return u.value;
  if (u.kind === 'bool') return u.value;
  return undefined;
}

function parseFieldStringMap(e: Expr): Readonly<Record<string, string>> | undefined {
  const u = unwrapExpr(e);
  if (u.kind !== 'record_lit') return undefined;
  const out: Record<string, string> = {};
  for (const f of u.fields) {
    if (UNSAFE_KEYS.has(f.name.name)) continue;
    const s = asStrLit(f.value);
    if (s !== undefined) out[f.name.name] = s;
  }
  return out;
}

function isFieldOptionMode(s: string): s is CodecFieldOptionMode {
  return s === 'null' || s === 'undefined' || s === 'omit' || s === 'nullish';
}

function parseFieldOptionMap(
  e: Expr,
): { readonly defaultOpt?: CodecOptionMode; readonly fieldOptions: Readonly<Record<string, CodecFieldOptionMode>> } | undefined {
  const u = unwrapExpr(e);
  if (u.kind !== 'record_lit') return undefined;
  let defaultOpt: CodecOptionMode | undefined;
  const fieldOptions: Record<string, CodecFieldOptionMode> = {};
  for (const f of u.fields) {
    if (UNSAFE_KEYS.has(f.name.name)) continue;
    const s = asStrLit(f.value);
    if (s === undefined || !isFieldOptionMode(s)) continue;
    if (f.name.name === 'default') {
      defaultOpt = s;
    } else {
      fieldOptions[f.name.name] = s;
    }
  }
  return { ...(defaultOpt !== undefined ? { defaultOpt } : {}), fieldOptions };
}

function parseVariantsOrEnumMap(
  e: Expr,
):
  | { readonly variants?: Readonly<Record<string, CodecVariantConfig>>; readonly enum_variants?: Readonly<Record<string, string>> }
  | undefined {
  const u = unwrapExpr(e);
  if (u.kind !== 'record_lit') return undefined;
  let defaultTagField: string | undefined;
  const rawVariants: Array<{
    readonly name: string;
    readonly tagField?: string;
    readonly tag?: string | boolean;
    readonly fields?: readonly string[];
    readonly field_map?: Readonly<Record<string, string>>;
    readonly field_options?: Readonly<Record<string, CodecFieldOptionMode>>;
    readonly field_case?: CodecFieldCase;
    readonly option?: CodecOptionMode;
    readonly extra_keys?: CodecExtraKeysMode;
  }> = [];
  const enumVariants: Record<string, string> = {};
  for (const vf of u.fields) {
    if (UNSAFE_KEYS.has(vf.name.name)) continue;
    const strVal = asStrLit(vf.value);
    if (strVal !== undefined) {
      if (vf.name.name === 'tag_field') {
        defaultTagField = strVal;
      } else {
        enumVariants[vf.name.name] = strVal;
      }
      continue;
    }
    const vu = unwrapExpr(vf.value);
    if (vu.kind !== 'record_lit') continue;
    let tagField: string | undefined;
    let tag: string | boolean | undefined;
    let fields: string[] | undefined;
    let field_map: Readonly<Record<string, string>> | undefined;
    let field_options: Readonly<Record<string, CodecFieldOptionMode>> | undefined;
    let field_case: CodecFieldCase | undefined;
    let option: CodecOptionMode | undefined;
    let extra_keys: CodecExtraKeysMode | undefined;
    for (const sub of vu.fields) {
      if (sub.name.name === 'tag_field') tagField = asStrLit(sub.value);
      else if (sub.name.name === 'tag') tag = asStrOrBoolLit(sub.value);
      else if (sub.name.name === 'fields') {
        const lu = unwrapExpr(sub.value);
        if (lu.kind === 'list_lit') {
          const parsed = lu.elements.map(asStrLit).filter((s): s is string => s !== undefined);
          if (parsed.length === lu.elements.length) fields = parsed;
        } else if (lu.kind === 'record_lit') {
          const mapped = parseFieldStringMap(lu);
          if (mapped !== undefined && Object.keys(mapped).length > 0) field_map = mapped;
        }
      } else if (sub.name.name === 'field_options') {
        const m = parseFieldOptionMap(sub.value);
        if (m !== undefined && Object.keys(m.fieldOptions).length > 0) field_options = m.fieldOptions;
      } else if (sub.name.name === 'field_case') {
        const v = asStrLit(sub.value);
        if (v === 'preserve' || v === 'camel') field_case = v;
      } else if (sub.name.name === 'option') {
        const v = asStrLit(sub.value);
        if (v === 'null' || v === 'undefined' || v === 'omit' || v === 'nullish') option = v;
      } else if (sub.name.name === 'extra_keys') {
        const v = asStrLit(sub.value);
        if (v === 'reject' || v === 'strip' || v === 'passthrough') extra_keys = v;
      }
    }
    if (
      tag !== undefined ||
      fields !== undefined ||
      field_map !== undefined ||
      field_options !== undefined ||
      field_case !== undefined ||
      option !== undefined ||
      extra_keys !== undefined
    ) {
      rawVariants.push({
        name: vf.name.name,
        ...(tagField !== undefined ? { tagField } : {}),
        ...(tag !== undefined ? { tag } : {}),
        ...(fields !== undefined ? { fields } : {}),
        ...(field_map !== undefined ? { field_map } : {}),
        ...(field_options !== undefined ? { field_options } : {}),
        ...(field_case !== undefined ? { field_case } : {}),
        ...(option !== undefined ? { option } : {}),
        ...(extra_keys !== undefined ? { extra_keys } : {}),
      });
    }
  }
  const variants: Record<string, CodecVariantConfig> = {};
  for (const rv of rawVariants) {
    const resolvedTagField = rv.tagField ?? defaultTagField ?? '';
    variants[rv.name] = {
      tag_field: resolvedTagField,
      tag: rv.tag ?? rv.name,
      ...(rv.fields !== undefined ? { fields: rv.fields } : {}),
      ...(rv.field_map !== undefined ? { field_map: rv.field_map } : {}),
      ...(rv.field_options !== undefined ? { field_options: rv.field_options } : {}),
      ...(rv.field_case !== undefined ? { field_case: rv.field_case } : {}),
      ...(rv.option !== undefined ? { option: rv.option } : {}),
      ...(rv.extra_keys !== undefined ? { extra_keys: rv.extra_keys } : {}),
    };
  }
  return {
    ...(Object.keys(variants).length > 0 ? { variants } : {}),
    ...(Object.keys(enumVariants).length > 0 ? { enum_variants: enumVariants } : {}),
  };
}

/** Parses an AST `CodecOpts` (`with { ... }`) node into structured `CodecOptions`. */
export function parseAstCodecOpts(opts: CodecOpts | undefined): CodecOptions {
  if (opts === undefined) return {};
  let field_case: CodecFieldCase | undefined;
  let option: CodecOptionMode | undefined;
  let field_options: Record<string, CodecFieldOptionMode> | undefined;
  let intMode: CodecIntMode | undefined;
  let wire: CodecWireMode | undefined;
  let fields: Readonly<Record<string, string>> | undefined;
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

  for (const f of opts.fields) {
    switch (f.name.name) {
      case 'field_case': {
        const v = asStrLit(f.value);
        if (v === 'preserve' || v === 'camel') field_case = v;
        break;
      }
      case 'option': {
        const v = asStrLit(f.value);
        if (v === 'null' || v === 'undefined' || v === 'omit' || v === 'nullish') {
          option = v;
        } else {
          const m = parseFieldOptionMap(f.value);
          if (m !== undefined) {
            if (m.defaultOpt !== undefined) option = m.defaultOpt;
            if (Object.keys(m.fieldOptions).length > 0) {
              field_options = { ...(field_options ?? {}), ...m.fieldOptions };
            }
          }
        }
        break;
      }
      case 'field_options': {
        const m = parseFieldOptionMap(f.value);
        if (m !== undefined && Object.keys(m.fieldOptions).length > 0) {
          field_options = { ...(field_options ?? {}), ...m.fieldOptions };
        }
        break;
      }
      case 'int': {
        const v = asStrLit(f.value);
        if (v === 'bigint' || v === 'number') intMode = v;
        break;
      }
      case 'wire': {
        const v = asStrLit(f.value);
        if (v === 'string' || v === 'bytes') wire = v;
        break;
      }
      case 'fields':
        fields = parseFieldStringMap(f.value);
        break;
      case 'variants': {
        const res = parseVariantsOrEnumMap(f.value);
        if (res?.variants !== undefined) variants = { ...(variants ?? {}), ...res.variants };
        if (res?.enum_variants !== undefined) enum_variants = { ...(enum_variants ?? {}), ...res.enum_variants };
        break;
      }
      case 'members':
      case 'enum_variants': {
        const m = parseFieldStringMap(f.value);
        if (m !== undefined) enum_variants = { ...(enum_variants ?? {}), ...m };
        break;
      }
      case 'union_style': {
        const v = asStrLit(f.value);
        if (v === 'tagged' || v === 'external' || v === 'untagged_exclusive') union_style = v;
        break;
      }
      case 'tag_field':
        tag_field = asStrLit(f.value);
        break;
      case 'content_field':
        content_field = asStrLit(f.value);
        break;
      case 'strip_prefix':
        strip_prefix = asStrLit(f.value);
        break;
      case 'extra_keys': {
        const v = asStrLit(f.value);
        if (v === 'reject' || v === 'strip' || v === 'passthrough') extra_keys = v;
        break;
      }
      case 'wire_require_defaults':
        wire_require_defaults = asBoolLit(f.value);
        break;
      case 'decimal': {
        const v = asStrLit(f.value);
        if (v === 'string' || v === 'number') decimal = v;
        break;
      }
      case 'temporal': {
        const v = asStrLit(f.value);
        if (v === 'iso_string' || v === 'epoch_ms' || v === 'temporal_api') temporal = v;
        break;
      }
    }
  }
  return {
    ...(field_case !== undefined ? { field_case } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(wire !== undefined ? { wire } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(field_options !== undefined ? { field_options } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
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
  };
}

/** Defensively extracts `CodecOpts` from an area `codec` or `binds_*` clause (supports pre/post Lane 1 AST). */
export function extractRawCodecOpts(node: unknown): CodecOpts | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const rec = node as { codecOpts?: CodecOpts; codec?: CodecOpts; opts?: CodecOpts; fields?: readonly FieldInit[] };
  if (rec.codecOpts !== undefined) return rec.codecOpts;
  if (rec.codec !== undefined) return rec.codec;
  if (rec.opts !== undefined) return rec.opts;
  if (Array.isArray(rec.fields)) return { fields: rec.fields, span: (node as { span: CodecOpts['span'] }).span };
  return undefined;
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
  };
}
