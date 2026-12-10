import { createHash } from 'node:crypto';

interface BunRuntimeLike {
  readonly hash?: (input: string) => number | bigint;
  readonly Glob?: new (pattern: string) => {
    scanSync(opts: { readonly cwd: string; readonly onlyFiles?: boolean; readonly dot?: boolean }): Iterable<string>;
  };
}

function getBunRuntime(): BunRuntimeLike | undefined {
  return (globalThis as { readonly Bun?: BunRuntimeLike }).Bun;
}

/** Returns `true` when executing on Bun. */
export function isBunRuntime(): boolean {
  return getBunRuntime() !== undefined;
}

/**
 * Computes a fast deterministic hex digest: uses native `Bun.hash` (Wyhash) on Bun,
 * falling back to Node `crypto.createHash('sha256')` on Node 22+.
 */
export function fastHashHex(input: string, length = 16): string {
  const bun = getBunRuntime();
  if (bun !== undefined && typeof bun.hash === 'function') {
    const h = bun.hash(input);
    const hex = typeof h === 'bigint' ? h.toString(16).padStart(16, '0') : h.toString(16).padStart(16, '0');
    if (length <= hex.length) return hex.slice(0, length);
  }
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}

/**
 * Scans files matching `pattern` under `cwd` using native `Bun.Glob` when running on Bun.
 * Returns `null` on Node so callers fall back to `node:fs` directory traversal.
 */
export function bunGlobFilesSync(cwd: string, pattern: string): string[] | null {
  const bun = getBunRuntime();
  if (bun === undefined || typeof bun.Glob !== 'function') return null;
  const glob = new bun.Glob(pattern);
  const out: string[] = [];
  for (const rel of glob.scanSync({ cwd, onlyFiles: true, dot: false })) {
    out.push(rel.replace(/\\/g, '/'));
  }
  return out;
}
