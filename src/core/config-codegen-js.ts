/**
 * Manifest `[codegen.js]` schema parser and defaults for the zero-build-step
 * ESM JavaScript + JSDoc target family (`js` / `javascript` / `jsdoc`).
 *
 * Delegates parsing to the unified table-driven family parser in `config-codegen-family.ts`.
 * Pure module (zero `node:*`, `bun:*`, or `typescript` imports).
 */

import {
  TS_FEATURE_NAMES,
  parseFamilyCodegenTable,
  type CodegenSharedDefaults,
  type FamilyParserSpec,
  type TsAppExportMode,
  type TsAppFunctionCase,
  type TsAppRuntimeMode,
  type TsAppSplitKind,
  type TsAppUnusedPubMode,
  type TsDecimalRuntime,
  type TsFeatureName,
  type TsZodCodecsMode,
} from './config-codegen-family.ts';
import { parseTargetSuffix } from './config-codegen-schemas.ts';
import type { TomlValue } from './toml.ts';

export type JsFeatureName = TsFeatureName;
export const JS_FEATURE_NAMES: readonly JsFeatureName[] = TS_FEATURE_NAMES;

export const DEFAULT_JS_FILE_SUFFIX = '.canon.js';
export const DEFAULT_JS_ZOD_FILE_SUFFIX = '.zod.canon.js';
export const DEFAULT_JS_ZOD_CODEC_FILE_SUFFIX = '.zod-codec.canon.js';
export const DEFAULT_JS_STORE_FILE_SUFFIX = '.store.canon.js';
export const DEFAULT_JS_ADAPTER_FILE_SUFFIX = '.adapter.canon.js';

export const JS_FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|mjs|cjs)$/;

export interface JsFamilyCodegenConfig {
  readonly features?: readonly JsFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly JsFeatureName[]>>;
  readonly out_dir?: string;
  readonly adapter_out_dir?: string;
  readonly runtime?: TsAppRuntimeMode;
  readonly runtime_roots?: readonly string[];
  readonly split?: readonly TsAppSplitKind[];
  readonly function_case?: TsAppFunctionCase;
  readonly file_suffix: string;
  readonly validator_file_suffix?: string;
  readonly zod_codecs?: TsZodCodecsMode;
  readonly zod_codec_file_suffix?: string;
  readonly store_file_suffix?: string;
  readonly adapter_file_suffix?: string;
  readonly exports?: TsAppExportMode;
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
  readonly areas: Readonly<Record<string, string>>;
  readonly imports?: Readonly<Record<string, string>>;
  readonly auto_areas?: boolean;
  readonly auto_features?: boolean;
  readonly auto_imports?: boolean;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
  readonly decimal_runtime?: TsDecimalRuntime;
  readonly wire_only?: boolean;
  readonly json_schema_ids?: boolean;
  readonly one_of?: boolean;
}

function parseJsSuffix(raw: TomlValue | undefined, keyPath: string, example: string): string | undefined {
  return parseTargetSuffix(raw, keyPath, JS_FILE_SUFFIX_RE, 'JS suffix', example, true);
}

const JS_FAMILY_SPEC: FamilyParserSpec = {
  section: 'codegen.js',
  family: 'fam_ts',
  allowedFeatures: JS_FEATURE_NAMES,
  boolKeys: ['auto_areas', 'auto_features', 'auto_imports', 'enum_strip_prefix', 'wire_only', 'json_schema_ids', 'one_of'],
  relDirKeys: ['out_dir', 'adapter_out_dir'],
  suffixParser: parseJsSuffix,
  suffixSpecs: [
    ['file_suffix', '".canon.js"'],
    ['validator_file_suffix', '".zod.canon.js"'],
    ['zod_codec_file_suffix', '".zod-codec.canon.js"'],
    ['store_file_suffix', '".store.canon.js"'],
    ['adapter_file_suffix', '".adapter.canon.js"'],
  ],
  enumSpecs: [
    ['runtime', ['shared', 'inline']],
    ['function_case', ['camel', 'snake']],
    ['zod_codecs', ['inline', 'split', 'none']],
    ['exports', ['auto', 'pub_only']],
    ['unused_pub', ['off', 'warn', 'error']],
    ['int', ['bigint', 'number']],
    ['decimal_runtime', ['builtin', 'metior']],
  ],
  stringListKeys: ['unused_pub_ignore_areas', 'bigint_types', 'bigint_areas'],
  relDirListKeys: ['runtime_roots', 'caller_roots'],
  hasSplit: true,
  defaultFileSuffix: DEFAULT_JS_FILE_SUFFIX,
};

/** Parses and validates `[codegen.js]` in `canon.toml`, inheriting optional `[codegen]` defaults. */
export function parseJsFamilyCodegenConfig(raw: TomlValue, shared?: CodegenSharedDefaults): JsFamilyCodegenConfig {
  return parseFamilyCodegenTable<JsFamilyCodegenConfig>(raw, JS_FAMILY_SPEC, shared);
}
