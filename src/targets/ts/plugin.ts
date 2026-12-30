import { TargetRegistry, type CanonTargetPlugin, type CanonConfig } from '../../core/emitter-sdk.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { resolveTsTargetConfig, type TsTargetConfig } from './config.ts';
import { validateTsContractAllowlist } from './contract-index-ts.ts';
import { tsFamilyEmitter, type TsFamilyCompileOptions } from './family.ts';
import { buildScriptCacheFingerprint } from './family-glue.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';
import { assertTsAstBackendAvailable } from './ts-ast.ts';

export { resolveTsTargetConfig, type TsTargetConfig };

/**
 * Built-in TypeScript target plugin pairing `tsFamilyEmitter` with runtime
 * capabilities, cache fingerprinting, import boundaries, hygiene, and AST surface diffs.
 */
export const tsTargetPlugin: CanonTargetPlugin<TsFamilyCompileOptions> = {
  id: 'typescript',
  aliases: ['ts'],
  description: 'TypeScript family codegen, import boundaries, Zod schema checks, and code hygiene',
  emitter: tsFamilyEmitter,
  runtime: {
    bindsQualifier: 'typescript',
    sourceExtensions: ['.ts', '.tsx', '.mts', '.cts'],
    skipDirs: ['node_modules', 'dist', '.git'],
    supportsLiveTests: true,
    supportsAdapters: true,
    supportsWorkflows: true,
    supportsConcurrency: true,
  },
  cacheInputFingerprint: ctx => buildScriptCacheFingerprint(ctx, 'typescript', 'ts'),
  validateConfig(config: CanonConfig): void {
    resolveTsTargetConfig(config);
    validateTsContractAllowlist(config);
  },
  analyzeBoundaries: analyzeTsBoundaries,
  analyzeHygiene: analyzeTsHygiene,
  analyzeCodeSurface: analyzeTsCodeSurface,
  analyzeReuse: analyzeTsReuse,
};

export function createDefaultTargetRegistry(): TargetRegistry {
  assertTsAstBackendAvailable();
  return new TargetRegistry().register(tsTargetPlugin);
}
