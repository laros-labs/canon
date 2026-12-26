import type { CanonConfig } from '../../core/config.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import {
  analyzeRustBoundaries,
  analyzeRustCodeSurface,
  analyzeRustHygiene,
  analyzeRustReuse,
  resolveRustTargetConfig,
  type RustTargetConfig,
} from './analyzer.ts';

export { resolveRustTargetConfig, type RustTargetConfig };

/**
 * Built-in Rust (Edition 2024 only) target plugin encapsulating pure-TS AST boundary
 * checks, hygiene, code surface diffs, and reuse checks.
 */
export const rustTargetPlugin: CanonTargetPlugin = {
  id: 'rust',
  aliases: ['rs'],
  description: 'Rust Edition 2024 static analyzer, module boundaries, Cargo.toml only_in, and hygiene',
  validateConfig(config: CanonConfig): void {
    resolveRustTargetConfig(config);
  },
  analyzeBoundaries: analyzeRustBoundaries,
  analyzeHygiene: analyzeRustHygiene,
  analyzeCodeSurface: analyzeRustCodeSurface,
  analyzeReuse: analyzeRustReuse,
};

export function createRustTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(rustTargetPlugin);
}
