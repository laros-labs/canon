/**
 * Unified JavaScript target family emitter (`id: 'js'`, aliases: `['javascript', 'jsdoc']`).
 *
 * Intentionally free of `typescript` imports to respect `canon.toml` boundary rules;
 * delegates full TS-family compilation + AST-driven JSDoc lowering to `src/targets/ts/js-emit-helper.ts`.
 */

import {
  collectCodegenOutputDirs,
  collectJsGeneratedSuffixes,
  JS_FEATURE_NAMES,
  resolveEffectiveJsCodegenConfig,
  type CanonEmitter,
  type EmitProgramInput,
  type EmitterResolveContext,
  type JsFamilyCodegenConfig,
} from '../../core/emitter-sdk.ts';
import { resolveScriptEmitterOptions } from '../ts/family-glue.ts';
import {
  compileJsFamily,
  emitJsFromBundle,
  emitJsFromProgram,
  normalizeJsFeatures,
  type JsFamilyCompileOptions,
  type JsFeatureName,
} from '../ts/js-emit-helper.ts';

export { compileJsFamily, emitJsFromBundle, emitJsFromProgram, type JsFamilyCompileOptions, type JsFeatureName };

/** Unified built-in JavaScript (ESM + JSDoc) target family emitter (Canon 1.0). */
export const jsFamilyEmitter: CanonEmitter<JsFamilyCompileOptions> = {
  id: 'js',
  aliases: ['javascript', 'jsdoc'],
  kind: 'emitter_language',
  manifestKey: 'js',
  description: 'Unified ESM JavaScript + JSDoc target family (features: app, validator, store, port, oracle, adapter)',
  features: {
    supported: JS_FEATURE_NAMES,
    defaults: ['app'],
    autoDerive: true,
  },
  isConfigured(config): boolean {
    return config.codegen.js !== undefined;
  },
  resolveOptions(ctx: EmitterResolveContext) {
    return resolveScriptEmitterOptions<JsFeatureName, JsFamilyCompileOptions>({
      emitter: jsFamilyEmitter,
      ctx,
      rawCfg: ctx.config.codegen.js,
      effCfg: resolveEffectiveJsCodegenConfig(ctx.config, ctx.program, ctx.packageJsonFiles),
      normalize: raw => normalizeJsFeatures(raw),
    });
  },
  getOutputDirs(options, program) {
    const cfg = options.codegen as JsFamilyCodegenConfig | undefined;
    if (cfg === undefined) return options.defaultOutDir ? [options.defaultOutDir] : [];
    return collectCodegenOutputDirs({ project: { gen_dir: '' }, codegen: { js: cfg } }, program).filter(d => d.length > 0);
  },
  getGeneratedSuffixes(options) {
    return collectJsGeneratedSuffixes(options.codegen as JsFamilyCodegenConfig | undefined);
  },
  emitProgram(input: EmitProgramInput<JsFamilyCompileOptions>) {
    return emitJsFromBundle(input.bundle, input.options);
  },
};
