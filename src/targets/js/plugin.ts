/**
 * Built-in JavaScript (`javascript` / `js` / `jsdoc`) target plugin.
 *
 * Intentionally free of `typescript` imports to respect `canon.toml` boundary rules;
 * delegates AST-backed `allowJs`/`checkJs` analysis, hygiene, code-surface diff,
 * and reuse checks to `src/targets/ts/`.
 */

import { TargetRegistry, type CanonConfig, type CanonTargetPlugin } from '../../core/emitter-sdk.ts';
import {
  analyzeJsBoundaries,
  analyzeJsCodeSurface,
  analyzeJsHygiene,
  analyzeJsReuse,
  resolveJsTargetConfig,
  type JsTargetConfig,
} from '../ts/js-plugin-bridge.ts';
import { buildScriptCacheFingerprint } from '../ts/family-glue.ts';
import { jsFamilyEmitter, type JsFamilyCompileOptions } from './family.ts';

export { resolveJsTargetConfig, type JsTargetConfig };

/**
 * Built-in JavaScript target plugin pairing `jsFamilyEmitter` with runtime
 * capabilities, cache fingerprinting, `checkJs` boundaries, hygiene, and surface diffs.
 */
export const jsTargetPlugin: CanonTargetPlugin<JsFamilyCompileOptions> = {
  id: 'javascript',
  aliases: ['js', 'jsdoc'],
  description: 'ESM JavaScript + JSDoc family codegen, checkJs boundaries, Zod schema checks, and code hygiene',
  emitter: jsFamilyEmitter,
  runtime: {
    bindsQualifier: 'javascript',
    sourceExtensions: ['.js', '.mjs', '.cjs', '.jsx'],
    skipDirs: ['node_modules', 'dist', '.git'],
    supportsLiveTests: true,
    supportsAdapters: true,
    supportsWorkflows: true,
    supportsConcurrency: true,
  },
  cacheInputFingerprint: ctx => buildScriptCacheFingerprint(ctx, 'javascript', 'js'),
  validateConfig(config: CanonConfig): void {
    resolveJsTargetConfig(config);
  },
  analyzeBoundaries: analyzeJsBoundaries,
  analyzeHygiene: analyzeJsHygiene,
  analyzeCodeSurface: analyzeJsCodeSurface,
  analyzeReuse: analyzeJsReuse,
};

export function createJsTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(jsTargetPlugin);
}
