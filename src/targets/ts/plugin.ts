import ts from 'typescript';
import { CanonConfigError, type CanonConfig } from '../../core/config.ts';
import { TargetRegistry, type CanonTargetPlugin } from '../../core/target.ts';
import type { TomlValue } from '../../core/toml.ts';
import { analyzeTsBoundaries } from './boundaries.ts';
import { tsOracleEmitter } from './emitter.ts';
import { analyzeTsCodeSurface, analyzeTsHygiene } from './hygiene.ts';
import { analyzeTsReuse } from './reuse-check.ts';

export const RESERVED_TS_TARGET_KEYS = ['test_runner'] as const;

export interface TsTargetConfig {
  readonly tsconfig: string | readonly string[];
  /** @remarks Reserved for external test-framework wrappers; `canon test` executes Canon's built-in runner. */
  readonly test_runner: 'bun' | 'vitest' | 'node';
}

const ALLOWED_TS_TARGET_KEYS = new Set(['tsconfig', 'test_runner']);

function parseTsconfigField(val: TomlValue | undefined, keyPath: string): string | readonly string[] {
  if (val === undefined) return 'tsconfig.json';
  if (typeof val === 'string' && val.trim().length > 0) return val;
  if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === 'string' && x.trim().length > 0)) {
    return val as readonly string[];
  }
  throw new CanonConfigError(`Expected "${keyPath}" to be a non-empty string or array of non-empty strings.`);
}

/** Validates and resolves `[targets.typescript]` / `[targets.ts]` settings from `config`. */
export function resolveTsTargetConfig(config: CanonConfig): TsTargetConfig {
  const merged: Record<string, TomlValue> = {};
  for (const key of ['typescript', 'ts'] as const) {
    const tbl = config.targets[key];
    if (tbl === undefined) continue;
    for (const [k, v] of Object.entries(tbl)) {
      if (!ALLOWED_TS_TARGET_KEYS.has(k)) {
        throw new CanonConfigError(`Unknown canon.toml key "targets.${key}.${k}".`);
      }
      merged[k] = v;
    }
  }
  const tsconfig = parseTsconfigField(merged.tsconfig, 'targets.typescript.tsconfig');
  const rawRunner = merged.test_runner ?? 'bun';
  if (rawRunner !== 'bun' && rawRunner !== 'vitest' && rawRunner !== 'node') {
    throw new CanonConfigError(
      `Invalid "targets.typescript.test_runner": expected "bun", "vitest", or "node", got "${String(rawRunner)}".`,
    );
  }
  return { tsconfig, test_runner: rawRunner };
}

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
  },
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
