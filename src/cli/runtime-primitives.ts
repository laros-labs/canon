import { createHash } from 'node:crypto';

interface BunRuntimeLike {
  readonly CryptoHasher?: new (alg: string) => {
    update(input: string): { digest(enc: 'hex'): string };
  };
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
 * Computes a deterministic SHA-256 hex digest prefix that is bit-for-bit identical across
 * Bun (`Bun.CryptoHasher`) and Node 22+ (`crypto.createHash('sha256')`).
 */
export function fastHashHex(input: string, length = 16): string {
  const bun = getBunRuntime();
  if (bun !== undefined && typeof bun.CryptoHasher === 'function') {
    return new bun.CryptoHasher('sha256').update(input).digest('hex').slice(0, length);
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
