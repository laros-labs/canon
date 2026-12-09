import type { CanonConfig } from '../../core/config.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import {
  analyzePythonBoundaries,
  analyzePythonCodeSurface,
  analyzePythonHygiene,
  analyzePythonReuse,
} from './analyzer.ts';
import { pythonOracleEmitter } from './emitter.ts';
import { resolvePythonTargetConfig, type PythonTargetConfig } from './py-exec.ts';

export { resolvePythonTargetConfig, type PythonTargetConfig };

/**
 * Built-in Python target plugin encapsulating codegen (`pythonOracleEmitter`),
 * stdlib `ast` boundary & schema inspection, hygiene, and structural surface diffs.
 */
export const pythonTargetPlugin: CanonTargetPlugin = {
  id: 'python',
  aliases: ['py', 'py-oracle'],
  description: 'Python 3.12+ oracle codegen, stdlib AST boundaries, Pydantic/Enum schemas, and hygiene',
  emitter: pythonOracleEmitter,
  validateConfig(config: CanonConfig): void {
    resolvePythonTargetConfig(config);
  },
  analyzeBoundaries: analyzePythonBoundaries,
  analyzeHygiene: analyzePythonHygiene,
  analyzeCodeSurface: analyzePythonCodeSurface,
  analyzeReuse: analyzePythonReuse,
};

export function createPythonTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(pythonTargetPlugin);
}
