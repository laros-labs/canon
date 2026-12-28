/**
 * AST parser helpers for Canon `codec with { ... }` options
 * (split from `config-codec.ts` to keep files ≤ 400 lines).
 */

import type { CodecOpts, Expr, FieldInit } from './ast.ts';
import type { Diagnostic } from './diagnostics.ts';
import { addDiag, fileForSpan, type AreaEnv } from './env-state.ts';
import { unwrapParen } from './refinement-atoms.ts';
import type {
  CodecBytesEncoding,
  CodecDecimalMode,
  CodecExtraKeysMode,
  CodecFieldCase,
  CodecFieldOptionMode,
  CodecIntMode,
  CodecJsonSchemaMode,
  CodecJsonSchemaRecursionMode,
  CodecOptionMode,
  CodecOptions,
  CodecTemporalMode,
  CodecUnionStyle,
  CodecVariantConfig,
  CodecWireMode,
} from './config-codec.ts';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const VALID_CODEC_TOP_LEVEL_KEYS: readonly string[] = [
  'field_case',
  'option',
  'field_options',
  'int',
  'wire',
  'fields',
  'variants',
  'members',
  'enum_variants',
  'union_style',
  'tag_field',
  'content_field',
  'strip_prefix',
  'extra_keys',
  'wire_require_defaults',
  'decimal',
  'temporal',
  'bytes_encoding',
  'json_schema',
  'json_schema_recursion',
];
const VALID_CODEC_TOP_LEVEL_KEY_SET = new Set(VALID_CODEC_TOP_LEVEL_KEYS);

export const VALID_CODEC_VARIANT_KEYS: readonly string[] = [
  'tag_field',
  'tag',
  'fields',
  'field_map',
  'field_options',
  'field_case',
  'option',
  'extra_keys',
  'temporal',
  'decimal',
  'wire',
];
const VALID_CODEC_VARIANT_KEY_SET = new Set(VALID_CODEC_VARIANT_KEYS);

/** Emits `E337` diagnostics for unknown top-level or nested `variants.<V>` keys in `codec with { ... }`. */
export function validateAstCodecOptsKeys(opts: CodecOpts | undefined, area: AreaEnv, diags: Diagnostic[]): void {
  if (opts === undefined) return;
  const topList = VALID_CODEC_TOP_LEVEL_KEYS.join(', ');
  const varList = VALID_CODEC_VARIANT_KEYS.join(', ');
  for (const f of opts.fields) {
    const key = f.name.name;
    if (!VALID_CODEC_TOP_LEVEL_KEY_SET.has(key)) {
      addDiag(
        diags,
        'E337',
        fileForSpan(area, f.name.span),
        f.name.span,
        `Unknown codec option "${key}" in "codec with { ... }". Valid keys: ${topList}.`,
        { area: area.areaName },
      );
      continue;
    }
    if (key === 'variants') {
      const vu = unwrapParen(f.value);
      if (vu.kind !== 'record_lit') continue;
      for (const vf of vu.fields) {
        if (UNSAFE_KEYS.has(vf.name.name)) continue;
        const inner = unwrapParen(vf.value);
        if (inner.kind !== 'record_lit') continue;
        for (const sub of inner.fields) {
          if (!VALID_CODEC_VARIANT_KEY_SET.has(sub.name.name)) {
            addDiag(
              diags,
              'E337',
              fileForSpan(area, sub.name.span),
              sub.name.span,
              `Unknown variant codec option "${sub.name.name}" in "variants.${vf.name.name}". Valid keys: ${varList}.`,
              { area: area.areaName },
            );
          }
        }
      }
    }
  }
}

/** Validates every `codec with { ... }` clause in `area` (headers, `binds_*`, types, and views). */
export function validateAreaCodecOptsKeys(area: AreaEnv, diags: Diagnostic[]): void {
  for (const cl of area.header.clauses) {
    validateAstCodecOptsKeys(extractRawCodecOpts(cl), area, diags);
  }
  for (const t of area.types.values()) {
    validateAstCodecOptsKeys(t.codecOpts, area, diags);
  }
  if (area.views !== undefined) {
    for (const v of area.views.values()) {
      validateAstCodecOptsKeys(v.decl.codecOpts, area, diags);
    }
  }
}

function asStrLit(e: Expr): string | undefined {
  const u = unwrapParen(e);
  return u.kind === 'string' ? u.value : undefined;
}

function asBoolLit(e: Expr): boolean | undefined {
  const u = unwrapParen(e);
  return u.kind === 'bool' ? u.value : undefined;
}

function asStrOrBoolLit(e: Expr): string | boolean | undefined {
  const u = unwrapParen(e);
  if (u.kind === 'string') return u.value;
  if (u.kind === 'bool') return u.value;
  return undefined;
}

function parseFieldStringMap(e: Expr): Readonly<Record<string, string>> | undefined {
  const u = unwrapParen(e);
  if (u.kind !== 'record_lit') return undefined;
  const out: Record<string, string> = {};
  for (const f of u.fields) {
    if (UNSAFE_KEYS.has(f.name.name)) continue;
    const v = asStrLit(f.value);
    if (v !== undefined) out[f.name.name] = v;
  }
  return out;
}

function parseFieldOptionMap(
  e: Expr,
): { readonly defaultOpt?: CodecOptionMode; readonly fieldOptions: Readonly<Record<string, CodecFieldOptionMode>> } | undefined {
  const u = unwrapParen(e);
  if (u.kind !== 'record_lit') return undefined;
  let defaultOpt: CodecOptionMode | undefined;
  const fieldOptions: Record<string, CodecFieldOptionMode> = {};
  for (const f of u.fields) {
    if (UNSAFE_KEYS.has(f.name.name)) continue;
    const v = asStrLit(f.value);
    if (v === 'null' || v === 'undefined' || v === 'omit' || v === 'nullish') {
      if (f.name.name === 'default') defaultOpt = v;
      else fieldOptions[f.name.name] = v;
    }
  }
  return { ...(defaultOpt !== undefined ? { defaultOpt } : {}), fieldOptions };
}

function parseVariantsOrEnumMap(
  e: Expr,
):
  | { readonly variants?: Readonly<Record<string, CodecVariantConfig>>; readonly enum_variants?: Readonly<Record<string, string>> }
  | undefined {
  const u = unwrapParen(e);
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
    readonly temporal?: CodecTemporalMode;
    readonly decimal?: CodecDecimalMode;
    readonly wire?: CodecWireMode;
  }> = [];
  const enumVariants: Record<string, string> = {};
  for (const vf of u.fields) {
    if (UNSAFE_KEYS.has(vf.name.name)) continue;
    const strVal = asStrLit(vf.value);
    if (strVal !== undefined) {
      if (vf.name.name === 'tag_field') defaultTagField = strVal;
      else enumVariants[vf.name.name] = strVal;
      continue;
    }
    const vu = unwrapParen(vf.value);
    if (vu.kind !== 'record_lit') continue;
    let tagField: string | undefined;
    let tag: string | boolean | undefined;
    let fields: string[] | undefined;
    let field_map: Readonly<Record<string, string>> | undefined;
    let field_options: Readonly<Record<string, CodecFieldOptionMode>> | undefined;
    let field_case: CodecFieldCase | undefined;
    let option: CodecOptionMode | undefined;
    let extra_keys: CodecExtraKeysMode | undefined;
    let temporal: CodecTemporalMode | undefined;
    let decimal: CodecDecimalMode | undefined;
    let wire: CodecWireMode | undefined;
    for (const sub of vu.fields) {
      if (sub.name.name === 'tag_field') tagField = asStrLit(sub.value);
      else if (sub.name.name === 'tag') tag = asStrOrBoolLit(sub.value);
      else if (sub.name.name === 'fields') {
        const lu = unwrapParen(sub.value);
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
      } else if (sub.name.name === 'temporal') {
        const v = asStrLit(sub.value);
        if (v === 'iso_string' || v === 'epoch_ms' || v === 'temporal_api') temporal = v;
      } else if (sub.name.name === 'decimal') {
        const v = asStrLit(sub.value);
        if (v === 'string' || v === 'number') decimal = v;
      } else if (sub.name.name === 'wire') {
        const v = asStrLit(sub.value);
        if (v === 'string' || v === 'bytes') wire = v;
      }
    }
    if (
      tagField !== undefined ||
      tag !== undefined ||
      fields !== undefined ||
      field_map !== undefined ||
      field_options !== undefined ||
      field_case !== undefined ||
      option !== undefined ||
      extra_keys !== undefined ||
      temporal !== undefined ||
      decimal !== undefined ||
      wire !== undefined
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
        ...(temporal !== undefined ? { temporal } : {}),
        ...(decimal !== undefined ? { decimal } : {}),
        ...(wire !== undefined ? { wire } : {}),
      });
    }
  }
  const variants: Record<string, CodecVariantConfig> = {};
  for (const rv of rawVariants) {
    variants[rv.name] = {
      tag_field: rv.tagField ?? defaultTagField ?? '',
      tag: rv.tag ?? rv.name,
      ...(rv.fields !== undefined ? { fields: rv.fields } : {}),
      ...(rv.field_map !== undefined ? { field_map: rv.field_map } : {}),
      ...(rv.field_options !== undefined ? { field_options: rv.field_options } : {}),
      ...(rv.field_case !== undefined ? { field_case: rv.field_case } : {}),
      ...(rv.option !== undefined ? { option: rv.option } : {}),
      ...(rv.extra_keys !== undefined ? { extra_keys: rv.extra_keys } : {}),
      ...(rv.temporal !== undefined ? { temporal: rv.temporal } : {}),
      ...(rv.decimal !== undefined ? { decimal: rv.decimal } : {}),
      ...(rv.wire !== undefined ? { wire: rv.wire } : {}),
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
  let bytes_encoding: CodecBytesEncoding | undefined;
  let json_schema: CodecJsonSchemaMode | undefined;
  let json_schema_recursion: CodecJsonSchemaRecursionMode | undefined;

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
            if (Object.keys(m.fieldOptions).length > 0) field_options = { ...(field_options ?? {}), ...m.fieldOptions };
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
        if (v === 'tagged' || v === 'external' || v === 'untagged_exclusive' || v === 'untagged') union_style = v;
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
      case 'bytes_encoding': {
        const v = asStrLit(f.value);
        if (v === 'base64' || v === 'base64url' || v === 'hex' || v === 'raw') bytes_encoding = v;
        break;
      }
      case 'json_schema': {
        const v = asStrLit(f.value);
        if (v === 'best_effort' || v === 'strict') json_schema = v;
        break;
      }
      case 'json_schema_recursion': {
        const v = asStrLit(f.value);
        if (v === 'unroll' || v === 'cyclic_ref') json_schema_recursion = v;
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
    ...(bytes_encoding !== undefined ? { bytes_encoding } : {}),
    ...(json_schema !== undefined ? { json_schema } : {}),
    ...(json_schema_recursion !== undefined ? { json_schema_recursion } : {}),
  };
}

/** Defensively extracts `CodecOpts` from an area `codec` or `binds_*` clause. */
export function extractRawCodecOpts(node: unknown): CodecOpts | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const rec = node as { codecOpts?: CodecOpts; codec?: CodecOpts; opts?: CodecOpts; fields?: readonly FieldInit[] };
  if (rec.codecOpts !== undefined) return rec.codecOpts;
  if (rec.codec !== undefined) return rec.codec;
  if (rec.opts !== undefined) return rec.opts;
  if (Array.isArray(rec.fields)) return { fields: rec.fields, span: (node as { span: CodecOpts['span'] }).span };
  return undefined;
}
