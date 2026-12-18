import type { CanonConfig } from '../../core/config.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { RESERVED_TS_TARGET_KEYS, resolveTsTargetConfig, type TsTargetConfig } from './config.ts';
import { validateTsContractAllowlist } from './contract-index-ts.ts';
import { tsOracleEmitter } from './emitter.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';
import { assertTsAstBackendAvailable } from './ts-ast.ts';

export { RESERVED_TS_TARGET_KEYS, resolveTsTargetConfig, type TsTargetConfig };

/**
 * Built-in TypeScript target plugin encapsulating codegen (`tsOracleEmitter`),
 * boundary & schema checks, file hygiene, and AST structural surface diffs.
 */
export const tsTargetPlugin: CanonTargetPlugin = {
  id: 'typescript',
  aliases: ['ts', 'ts-oracle'],
  description: 'TypeScript oracle codegen, import boundaries, Zod schema checks, and code hygiene',
  emitter: tsOracleEmitter,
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
