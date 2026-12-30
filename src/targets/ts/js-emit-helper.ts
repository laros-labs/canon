/**
 * TypeScript-backed transpilation helper for the `--target js` (`javascript` / `jsdoc`)
 * target family.
 *
 * Imports Core symbols exclusively from `../../core/emitter-sdk.ts`. Compiles the
 * universal `ts` family feature matrix (`app`, `validator`, `store`, `port`,
 * `oracle`, `adapter`) via the shared `EmitterProgramBundle` and lowers the batch
 * into strict-`checkJs` pure ESM `.canon.js` modules with JSDoc annotations.
 */

import type { JsFeature } from '../canon_targets.types.canon.ts';
import {
  buildEmitterProgramBundle,
  JS_FEATURE_NAMES,
  normalizeFamilyAreaFeatures,
  resolveEffectiveJsCodegenConfig,
  type CodecOptions,
  type EmitterProgramBundle,
  type EmittedFile,
  type JsFamilyCodegenConfig,
  type JsFeatureName,
  type ProgramEnv,
  type TargetFeature,
} from '../../core/emitter-sdk.ts';
import { emitTsFamilyFromBundle, type TsFeature } from './family.ts';
import { normalizeScriptTargetFeatures } from './family-glue.ts';
import { transpileTsBatchToJsWithJsDoc } from './js-jsdoc-ast.ts';
import { mapTsPathToJsPath, type JsPathMapping } from './js-jsdoc-types.ts';

export type { JsFeatureName };

const DEFAULT_JS_SUFFIX = '.canon.js';
const DEFAULT_JS_ZOD_SUFFIX = '.zod.canon.js';
const DEFAULT_JS_ZOD_CODEC_SUFFIX = '.zod-codec.canon.js';
const DEFAULT_JS_STORE_SUFFIX = '.store.canon.js';
const DEFAULT_JS_ADAPTER_SUFFIX = '.adapter.canon.js';
const DEFAULT_TS_ZOD_SUFFIX = '.zod.canon.ts';
const DEFAULT_TS_ZOD_CODEC_SUFFIX = '.zod-codec.canon.ts';
const DEFAULT_TS_STORE_SUFFIX = '.store.canon.ts';
const DEFAULT_TS_ADAPTER_SUFFIX = '.adapter.canon.ts';

export interface JsFamilyCompileOptions {
  readonly features?: readonly JsFeatureName[];
  readonly area_features?: Readonly<Record<string, readonly JsFeatureName[]>>;
  readonly codec?: CodecOptions;
  readonly defaultOutDir?: string;
  readonly skipRuntimeShake?: boolean;
  readonly codegen?: Readonly<Record<string, unknown>>;
  readonly packageJsonFiles?: ReadonlyMap<string, string>;
}

const JS_FEATURE_TO_CORE: Readonly<Record<JsFeatureName, TargetFeature>> = Object.freeze({
  app: 'feat_app',
  validator: 'feat_validator',
  store: 'feat_store',
  port: 'feat_port',
  oracle: 'feat_oracle',
  adapter: 'feat_adapter',
});

const JS_ESM_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(js|mjs)$/;

function validateJsSuffix(raw: string, keyName: string): string {
  if (!JS_ESM_SUFFIX_RE.test(raw)) {
    throw new Error(`Invalid JavaScript "${keyName}" ${JSON.stringify(raw)}: expected an ESM suffix ending in ".js" or ".mjs" (e.g. ".canon.js").`);
  }
  return raw;
}

function deriveTempTsSuffix(jsSuffix: string): string {
  return jsSuffix.replace(/\.(js|mjs)$/i, '.ts');
}

function extractJsExt(jsSuffix: string): '.js' | '.mjs' {
  const m = /\.(mjs|js)$/i.exec(jsSuffix);
  return m?.[1]?.toLowerCase() === 'mjs' ? '.mjs' : '.js';
}

export const JS_FEATURE_TO_SPEC: Readonly<Record<JsFeatureName, JsFeature>> = Object.freeze({
  app: 'js_feat_app',
  validator: 'js_feat_validator',
  store: 'js_feat_store',
  port: 'js_feat_port',
  oracle: 'js_feat_oracle',
  adapter: 'js_feat_adapter',
});

export function normalizeJsFeatures(raw: unknown, label = 'JavaScript target "features"'): readonly JsFeatureName[] {
  return normalizeScriptTargetFeatures({
    family: 'fam_js',
    targetName: 'js',
    displayName: 'JavaScript',
    featureOrder: JS_FEATURE_NAMES,
    featureToCore: JS_FEATURE_TO_CORE,
    raw,
    label,
  });
}

function buildSuffixMapping(rawCodegen: Partial<JsFamilyCodegenConfig>): {
  readonly tsSuffix: string;
  readonly tsZodSuffix: string;
  readonly tsZodCodecSuffix: string;
  readonly tsStoreSuffix: string;
  readonly tsAdapterSuffix: string;
  readonly defaultJsExt: '.js' | '.mjs';
  readonly suffixPairs: readonly (readonly [string, string])[];
} {
  const jsSuffix =
    typeof rawCodegen.file_suffix === 'string' && rawCodegen.file_suffix.length > 0
      ? validateJsSuffix(rawCodegen.file_suffix, 'file_suffix')
      : DEFAULT_JS_SUFFIX;
  const defaultJsExt = extractJsExt(jsSuffix);
  const jsZodSuffix =
    typeof rawCodegen.validator_file_suffix === 'string' && rawCodegen.validator_file_suffix.length > 0
      ? validateJsSuffix(rawCodegen.validator_file_suffix, 'validator_file_suffix')
      : DEFAULT_JS_ZOD_SUFFIX;
  const jsZodCodecSuffix =
    typeof rawCodegen.zod_codec_file_suffix === 'string' && rawCodegen.zod_codec_file_suffix.length > 0
      ? validateJsSuffix(rawCodegen.zod_codec_file_suffix, 'zod_codec_file_suffix')
      : DEFAULT_JS_ZOD_CODEC_SUFFIX;
  const jsStoreSuffix =
    typeof rawCodegen.store_file_suffix === 'string' && rawCodegen.store_file_suffix.length > 0
      ? validateJsSuffix(rawCodegen.store_file_suffix, 'store_file_suffix')
      : DEFAULT_JS_STORE_SUFFIX;
  const jsAdapterSuffix =
    typeof rawCodegen.adapter_file_suffix === 'string' && rawCodegen.adapter_file_suffix.length > 0
      ? validateJsSuffix(rawCodegen.adapter_file_suffix, 'adapter_file_suffix')
      : DEFAULT_JS_ADAPTER_SUFFIX;

  const tsSuffix = deriveTempTsSuffix(jsSuffix);
  const tsZodSuffix = deriveTempTsSuffix(jsZodSuffix);
  const tsZodCodecSuffix = deriveTempTsSuffix(jsZodCodecSuffix);
  const tsStoreSuffix = deriveTempTsSuffix(jsStoreSuffix);
  const tsAdapterSuffix = deriveTempTsSuffix(jsAdapterSuffix);

  const pairs: (readonly [string, string])[] = [
    [tsZodCodecSuffix, jsZodCodecSuffix],
    [DEFAULT_TS_ZOD_CODEC_SUFFIX, jsZodCodecSuffix],
    [tsZodSuffix, jsZodSuffix],
    [DEFAULT_TS_ZOD_SUFFIX, jsZodSuffix],
    [tsStoreSuffix, jsStoreSuffix],
    [DEFAULT_TS_STORE_SUFFIX, jsStoreSuffix],
    [tsAdapterSuffix, jsAdapterSuffix],
    [DEFAULT_TS_ADAPTER_SUFFIX, jsAdapterSuffix],
    ['.commands.canon.ts', `.commands${jsSuffix}`],
    ['.inmemory.canon.ts', `.inmemory${jsSuffix}`],
    ['.adapter-hooks.canon.ts', `.adapter-hooks${jsSuffix}`],
    ['_store_runtime.canon.ts', `_store_runtime${jsSuffix}`],
    ['.ports.canon.ts', `.ports${jsSuffix}`],
    ['.externs.canon.ts', `.externs${jsSuffix}`],
    ['.workflows.canon.ts', `.workflows${jsSuffix}`],
    ['.oracle.gen.ts', `.oracle.gen${defaultJsExt}`],
    [tsSuffix, jsSuffix],
    ['.canon.ts', jsSuffix],
  ];
  pairs.sort((a, b) => b[0].length - a[0].length);

  return { tsSuffix, tsZodSuffix, tsZodCodecSuffix, tsStoreSuffix, tsAdapterSuffix, defaultJsExt, suffixPairs: pairs };
}

/** Transpiles a single generated TypeScript file into ESM JavaScript with JSDoc annotations. */
export function transpileTsToJsWithJsDoc(
  tsCode: string,
  tsFilePath: string,
  tsSuffix: string,
  jsSuffix: string,
): { readonly path: string; readonly content: string } {
  const defaultJsExt = extractJsExt(jsSuffix);
  const mapping: JsPathMapping = {
    tsToJs: new Map(),
    suffixPairs: [[tsSuffix, jsSuffix]],
    defaultJsExt,
  };
  return transpileTsBatchToJsWithJsDoc([{ path: tsFilePath, content: tsCode }], mapping)[0]!;
}

/** Emits the `js` family directly from a pre-lowered `EmitterProgramBundle`. */
export function emitJsFromBundle(
  bundle: EmitterProgramBundle,
  options?: JsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const opts = (options ?? {}) as Readonly<Record<string, unknown>>;
  const rawCodegen = (
    typeof opts.codegen === 'object' && opts.codegen !== null && !Array.isArray(opts.codegen) ? opts.codegen : {}
  ) as Partial<JsFamilyCodegenConfig>;

  const defaultFeatures = normalizeJsFeatures(opts.features ?? rawCodegen.features);
  const pkgFiles = opts.packageJsonFiles instanceof Map ? (opts.packageJsonFiles as ReadonlyMap<string, string>) : undefined;
  const effectiveCfg = resolveEffectiveJsCodegenConfig(
    {
      codegen: {
        js: {
          ...rawCodegen,
          file_suffix: rawCodegen.file_suffix ?? DEFAULT_JS_SUFFIX,
          areas: rawCodegen.areas ?? {},
          features: defaultFeatures,
          ...(opts.area_features !== undefined
            ? { area_features: opts.area_features as Readonly<Record<string, readonly JsFeatureName[]>> }
            : {}),
        },
      },
    },
    bundle.program,
    pkgFiles,
  )!;

  const effectiveAreaFeatures: Record<string, readonly TsFeature[]> = {};
  const areaOverrides = normalizeFamilyAreaFeatures(effectiveCfg.area_features, 'JavaScript', normalizeJsFeatures);
  for (const [areaName, list] of areaOverrides.entries()) {
    effectiveAreaFeatures[areaName] = list;
  }

  const sm = buildSuffixMapping(effectiveCfg);
  const defaultOutDir = typeof opts.defaultOutDir === 'string' ? opts.defaultOutDir : '';
  const codec = (opts.codec as CodecOptions | undefined) ?? bundle.codec;

  const tsCodegen: Record<string, unknown> = {
    features: defaultFeatures,
    ...(Object.keys(effectiveAreaFeatures).length > 0 ? { area_features: effectiveAreaFeatures } : {}),
    file_suffix: sm.tsSuffix,
    validator_file_suffix: sm.tsZodSuffix,
    zod_codec_file_suffix: sm.tsZodCodecSuffix,
    store_file_suffix: sm.tsStoreSuffix,
    adapter_file_suffix: sm.tsAdapterSuffix,
    split: effectiveCfg.split ?? ['types', 'rules', 'transitions', 'machine'],
    runtime: effectiveCfg.runtime ?? 'shared',
    exports: effectiveCfg.exports ?? 'auto',
    function_case: effectiveCfg.function_case ?? 'camel',
    areas: effectiveCfg.areas,
    ...(effectiveCfg.out_dir !== undefined ? { out_dir: effectiveCfg.out_dir } : {}),
    ...(effectiveCfg.adapter_out_dir !== undefined ? { adapter_out_dir: effectiveCfg.adapter_out_dir } : {}),
    ...(effectiveCfg.runtime_roots !== undefined ? { runtime_roots: effectiveCfg.runtime_roots } : {}),
    ...(effectiveCfg.imports !== undefined ? { imports: effectiveCfg.imports } : {}),
    ...(effectiveCfg.caller_roots !== undefined ? { caller_roots: effectiveCfg.caller_roots } : {}),
    ...(effectiveCfg.unused_pub !== undefined ? { unused_pub: effectiveCfg.unused_pub } : {}),
    ...(effectiveCfg.unused_pub_ignore_areas !== undefined ? { unused_pub_ignore_areas: effectiveCfg.unused_pub_ignore_areas } : {}),
    ...(effectiveCfg.int !== undefined ? { int: effectiveCfg.int } : {}),
    ...(effectiveCfg.bigint_types !== undefined ? { bigint_types: effectiveCfg.bigint_types } : {}),
    ...(effectiveCfg.bigint_areas !== undefined ? { bigint_areas: effectiveCfg.bigint_areas } : {}),
    ...(effectiveCfg.enum_strip_prefix !== undefined ? { enum_strip_prefix: effectiveCfg.enum_strip_prefix } : {}),
    ...(effectiveCfg.enum_prefixes !== undefined ? { enum_prefixes: effectiveCfg.enum_prefixes } : {}),
    ...(effectiveCfg.decimal_runtime !== undefined ? { decimal_runtime: effectiveCfg.decimal_runtime } : {}),
    ...(effectiveCfg.zod_codecs !== undefined ? { zod_codecs: effectiveCfg.zod_codecs } : {}),
    ...(effectiveCfg.wire_only !== undefined ? { wire_only: effectiveCfg.wire_only } : {}),
    ...(effectiveCfg.json_schema_ids !== undefined ? { json_schema_ids: effectiveCfg.json_schema_ids } : {}),
    ...(effectiveCfg.one_of !== undefined ? { one_of: effectiveCfg.one_of } : {}),
  };

  const tsFiles = emitTsFamilyFromBundle(bundle, {
    features: defaultFeatures,
    ...(Object.keys(effectiveAreaFeatures).length > 0 ? { area_features: effectiveAreaFeatures } : {}),
    defaultOutDir,
    targetFlavor: 'javascript',
    ...(codec !== undefined ? { codec } : {}),
    codegen: tsCodegen,
    ...(opts.skipRuntimeShake === true ? { skipRuntimeShake: true } : {}),
    ...(pkgFiles !== undefined ? { packageJsonFiles: pkgFiles } : {}),
  });

  const preliminaryMapping: JsPathMapping = {
    tsToJs: new Map(),
    suffixPairs: sm.suffixPairs,
    defaultJsExt: sm.defaultJsExt,
  };
  const tsToJs = new Map<string, string>();
  for (const f of tsFiles) {
    tsToJs.set(f.path, mapTsPathToJsPath(f.path, preliminaryMapping));
  }
  return transpileTsBatchToJsWithJsDoc(tsFiles, {
    tsToJs,
    suffixPairs: sm.suffixPairs,
    defaultJsExt: sm.defaultJsExt,
  });
}

/** Convenience wrapper lowering `program` into a bundle and emitting the `js` family. */
export function emitJsFromProgram(
  program: ProgramEnv,
  options?: JsFamilyCompileOptions | Readonly<Record<string, unknown>>,
): readonly EmittedFile[] {
  const codec = (options as Readonly<Record<string, unknown>> | undefined)?.codec as CodecOptions | undefined;
  return emitJsFromBundle(buildEmitterProgramBundle(program, codec, 'js'), options);
}

/** Alias exported for family symmetry with `compileTsFamily` / `compilePythonFamily` / `compileRustFamily`. */
export const compileJsFamily = emitJsFromProgram;
