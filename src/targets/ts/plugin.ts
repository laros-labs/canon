import { tsOracleEmitter } from '../../core/codegen.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';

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
