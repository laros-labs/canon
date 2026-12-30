import {
  TargetRegistry,
  type CanonConfig,
  type CanonTargetPlugin,
  type TargetCacheContext,
} from '../../core/emitter-sdk.ts';
import { analyzePythonBoundaries, analyzePythonCodeSurface, analyzePythonHygiene, analyzePythonReuse } from './analyzer.ts';
import { pythonFamilyEmitter, type PyFamilyCompileOptions } from './family.ts';
import { resolvePythonTargetConfig, type PythonTargetConfig } from './py-exec.ts';

export { resolvePythonTargetConfig, type PythonTargetConfig };

/**
 * Built-in Python target plugin encapsulating unified family codegen (`pythonFamilyEmitter`),
 * stdlib `ast` boundary & schema inspection, hygiene, and structural surface diffs.
 */
export const pythonTargetPlugin: CanonTargetPlugin<PyFamilyCompileOptions> = {
  id: 'python',
  aliases: ['py'],
  description: 'Python 3.12+ family codegen, stdlib AST boundaries, Pydantic/Enum schemas, and hygiene',
  emitter: pythonFamilyEmitter,
  runtime: {
    bindsQualifier: 'python',
    sourceExtensions: ['.py'],
    skipDirs: ['__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache'],
    supportsLiveTests: true,
    supportsAdapters: true,
    supportsWorkflows: true,
    supportsConcurrency: true,
  },
  validateConfig(config: CanonConfig): void {
    resolvePythonTargetConfig(config);
  },
  cacheInputFingerprint(ctx: TargetCacheContext): readonly string[] {
    return [
      `python.target:${JSON.stringify(ctx.config.targets.python ?? null)}`,
      `python.py_target:${JSON.stringify(ctx.config.targets.py ?? null)}`,
      `python.codegen:${JSON.stringify(ctx.config.codegen.python ?? null)}`,
    ];
  },
  analyzeBoundaries: analyzePythonBoundaries,
  analyzeHygiene: analyzePythonHygiene,
  analyzeCodeSurface: analyzePythonCodeSurface,
  analyzeReuse: analyzePythonReuse,
};

export function createPythonTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(pythonTargetPlugin);
}
