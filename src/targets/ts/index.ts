import { tsOracleEmitter } from '../../core/codegen.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';

export { analyzeTsBoundaries } from './boundaries.ts';
export { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
export { analyzeTsReuse } from './reuse-check.ts';
export { runConcurrencyTests } from './concurrency-runner.ts';
export { loadBoundExternalFns, runAreaLawTests } from './law-runners.ts';
export { importBoundExport, loadAreaBoundAdapters, writeAndLoadAreaOracle } from './oracle-loader.ts';
export { runAdapterModelTests } from './test-runner.ts';
export { runTwinAdapterTests } from './twin-runner.ts';
export type { AreaRunnerContext, LoadedBoundAdapter, SuiteRunSummary } from './runner-types.ts';

/**
 * Built-in TypeScript target plugin encapsulating codegen (`tsOracleEmitter`),
 * boundary & schema checks, file hygiene, and AST structural surface diffs.
 */
export const tsTargetPlugin: CanonTargetPlugin = {
  id: 'typescript',
  aliases: ['ts', 'ts-oracle'],
  description: 'TypeScript oracle codegen, import boundaries, Zod schema checks, and code hygiene',
  emitter: tsOracleEmitter,
  analyzeBoundaries: analyzeTsBoundaries,
  analyzeHygiene: analyzeTsHygiene,
  analyzeCodeSurface: analyzeTsCodeSurface,
  analyzeReuse: analyzeTsReuse,
};

export function createDefaultTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(tsTargetPlugin);
}
