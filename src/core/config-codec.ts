import type { CodecOpts, Expr, FieldInit } from './ast.ts';
import { CanonConfigError, isTomlTable, type TomlValue } from './toml.ts';

export type CodecFieldCase = 'preserve' | 'camel';
export type CodecOptionMode = 'null' | 'undefined';
export type CodecIntMode = 'bigint' | 'number';
export type CodecWireMode = 'string' | 'bytes';

export interface ManifestCodecConfig {
  readonly field_case: CodecFieldCase;
  readonly option: CodecOptionMode;
  readonly int: CodecIntMode;
}

export interface CodecVariantConfig {
  readonly tag_field: string;
  readonly tag: string | boolean;
  readonly fields?: readonly string[];
}

export interface CodecOptions {
  readonly field_case?: CodecFieldCase;
  readonly fields?: Readonly<Record<string, string>>;
  readonly wire?: CodecWireMode;
  readonly option?: CodecOptionMode;
  readonly int?: CodecIntMode;
  readonly variants?: Readonly<Record<string, CodecVariantConfig>>;
}

export const DEFAULT_CODEC_CONFIG: ManifestCodecConfig = {
  field_case: 'preserve',
  option: 'null',
  int: 'bigint',
};

const ALLOWED_CODEC_KEYS = new Set(['field_case', 'option', 'int']);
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
  if (option !== 'null' && option !== 'undefined') {
    throw new CanonConfigError('Invalid "codec.option": expected "null" or "undefined".');
  }
  const intMode = rawVal.int ?? DEFAULT_CODEC_CONFIG.int;
  if (intMode !== 'bigint' && intMode !== 'number') {
    throw new CanonConfigError('Invalid "codec.int": expected "bigint" or "number".');
  }
  return { field_case: fieldCase, option, int: intMode };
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

function unwrapExpr(e: Expr): Expr {
  let cur = e;
  while (cur.kind === 'paren') cur = cur.inner;
  return cur;
}

function asStrLit(e: Expr): string | undefined {
  const u = unwrapExpr(e);
  return u.kind === 'string' ? u.value : undefined;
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

function parseVariantConfigMap(e: Expr): Readonly<Record<string, CodecVariantConfig>> | undefined {
  const u = unwrapExpr(e);
  if (u.kind !== 'record_lit') return undefined;
  const out: Record<string, CodecVariantConfig> = {};
  for (const vf of u.fields) {
    if (UNSAFE_KEYS.has(vf.name.name)) continue;
    const vu = unwrapExpr(vf.value);
    if (vu.kind !== 'record_lit') continue;
    let tagField: string | undefined;
    let tag: string | boolean | undefined;
    let fields: string[] | undefined;
    for (const sub of vu.fields) {
      if (sub.name.name === 'tag_field') tagField = asStrLit(sub.value);
      else if (sub.name.name === 'tag') tag = asStrOrBoolLit(sub.value);
      else if (sub.name.name === 'fields') {
        const lu = unwrapExpr(sub.value);
        if (lu.kind === 'list_lit') {
          const parsed = lu.elements.map(asStrLit).filter((s): s is string => s !== undefined);
          if (parsed.length === lu.elements.length) fields = parsed;
        }
      }
    }
    if (tagField !== undefined && tag !== undefined) {
      out[vf.name.name] = {
        tag_field: tagField,
        tag,
        ...(fields !== undefined ? { fields } : {}),
      };
    }
  }
  return out;
}

/** Parses an AST `CodecOpts` (`with { ... }`) node into structured `CodecOptions`. */
export function parseAstCodecOpts(opts: CodecOpts | undefined): CodecOptions {
  if (opts === undefined) return {};
  let field_case: CodecFieldCase | undefined;
  let option: CodecOptionMode | undefined;
  let intMode: CodecIntMode | undefined;
  let wire: CodecWireMode | undefined;
  let fields: Readonly<Record<string, string>> | undefined;
  let variants: Readonly<Record<string, CodecVariantConfig>> | undefined;

  for (const f of opts.fields) {
    switch (f.name.name) {
      case 'field_case': {
        const v = asStrLit(f.value);
        if (v === 'preserve' || v === 'camel') field_case = v;
        break;
      }
      case 'option': {
        const v = asStrLit(f.value);
        if (v === 'null' || v === 'undefined') option = v;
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
      case 'variants':
        variants = parseVariantConfigMap(f.value);
        break;
    }
  }
  return {
    ...(field_case !== undefined ? { field_case } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(wire !== undefined ? { wire } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
    ...(variants !== undefined ? { variants } : {}),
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
  let intMode: CodecIntMode | undefined;
  let wire: CodecWireMode | undefined;
  let fields: Record<string, string> | undefined;
  let variants: Record<string, CodecVariantConfig> | undefined;

  for (const layer of layers) {
    if (layer === undefined) continue;
    if (layer.field_case !== undefined) field_case = layer.field_case;
    if (layer.option !== undefined) option = layer.option;
    if (layer.int !== undefined) intMode = layer.int;
    if (layer.wire !== undefined) wire = layer.wire;
    if (layer.fields !== undefined) fields = { ...(fields ?? {}), ...layer.fields };
    if (layer.variants !== undefined) variants = { ...(variants ?? {}), ...layer.variants };
  }
  return {
    ...(field_case !== undefined ? { field_case } : {}),
    ...(fields !== undefined ? { fields } : {}),
    ...(wire !== undefined ? { wire } : {}),
    ...(option !== undefined ? { option } : {}),
    ...(intMode !== undefined ? { int: intMode } : {}),
    ...(variants !== undefined ? { variants } : {}),
  };
}
