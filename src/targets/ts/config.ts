import { CanonConfigError, type CanonConfig } from '../../core/config.ts';
import type { TomlValue } from '../../core/toml.ts';

export const RESERVED_TS_TARGET_KEYS = [] as const;

/** Returns `true` when running inside Bun (which executes `.ts` imports natively). */
export function isRunningUnderBun(): boolean {
  return typeof process !== 'undefined' && process.versions !== undefined && 'bun' in process.versions;
}

export interface TsTargetConfig {
  readonly tsconfig: string | readonly string[];
  /** Subprocess runtime used to execute TypeScript `canon test` workers (`"bun"` or `"node"`). */
  readonly test_runner: 'bun' | 'vitest' | 'node';
  /** True when `canon.toml` explicitly configured `test_runner`. */
  readonly hasExplicitTestRunner: boolean;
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
  return { tsconfig, test_runner: rawRunner, hasExplicitTestRunner: merged.test_runner !== undefined };
}
