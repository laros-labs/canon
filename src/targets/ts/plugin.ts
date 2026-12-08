import ts from 'typescript';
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
  if (typeof (ts as unknown as { createSourceFile?: unknown })?.createSourceFile !== 'function') {
    const ver = (ts as unknown as { version?: string })?.version ?? 'unknown';
    throw new Error(
      `Loaded TypeScript (${ver}) lacks the in-process compiler API (ts.createSourceFile); @laros/canon requires TypeScript 5.x.`,
    );
  }
  return new TargetRegistry().register(tsTargetPlugin);
}
