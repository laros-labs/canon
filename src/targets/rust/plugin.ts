import { TargetRegistry, type CanonConfig, type CanonTargetPlugin, type TargetCacheContext } from '../../core/emitter-sdk.ts';
import {
  analyzeRustBoundaries,
  analyzeRustCodeSurface,
  analyzeRustHygiene,
  analyzeRustReuse,
  resolveRustTargetConfig,
  type RustTargetConfig,
} from './analyzer.ts';
import { rustFamilyEmitter, type RustFamilyCompileOptions } from './family.ts';

export { resolveRustTargetConfig, type RustTargetConfig };

function rustCacheInputFingerprint(ctx: TargetCacheContext): readonly string[] {
  const rsTarget = resolveRustTargetConfig(ctx.config);
  const rsCodegen = ctx.config.codegen.rust;
  return [
    'target:rust',
    `edition:${rsTarget.edition}`,
    `manifest:${rsTarget.cargo_manifest ?? ''}`,
    `crate:${rsTarget.crate_name ?? ''}`,
    `codegen_out:${rsCodegen?.out_dir ?? ''}`,
    `codegen_features:${(rsCodegen?.features ?? []).join(',')}`,
    `unused_pub:${rsCodegen?.unused_pub ?? ''}`,
  ];
}

/**
 * Built-in Rust (Edition 2024 only) target plugin pairing `rustFamilyEmitter`
 * with pure-TS AST boundary checks, hygiene, code surface diffs, and reuse checks.
 */
export const rustTargetPlugin: CanonTargetPlugin<RustFamilyCompileOptions> = {
  id: 'rust',
  aliases: ['rs'],
  description: 'Rust Edition 2024 static analyzer, module boundaries, Cargo.toml only_in, and hygiene',
  emitter: rustFamilyEmitter,
  runtime: {
    bindsQualifier: 'rust',
    sourceExtensions: ['.rs'],
    skipDirs: ['target'],
    supportsLiveTests: true,
    supportsAdapters: true,
    supportsWorkflows: true,
    supportsConcurrency: true,
  },
  validateConfig(config: CanonConfig): void {
    resolveRustTargetConfig(config);
  },
  analyzeBoundaries: analyzeRustBoundaries,
  analyzeHygiene: analyzeRustHygiene,
  analyzeCodeSurface: analyzeRustCodeSurface,
  analyzeReuse: analyzeRustReuse,
  cacheInputFingerprint: rustCacheInputFingerprint,
};

export function createRustTargetRegistry(): TargetRegistry {
  return new TargetRegistry().register(rustTargetPlugin);
}
