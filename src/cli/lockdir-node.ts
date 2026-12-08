import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  acquireLockdirSlot,
  type AcquireLockdirOptions,
  type LockdirHost,
  type LockdirLease,
} from '../core/lockdir.ts';

function isPidAliveNode(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/** Creates a Node `LockdirHost` backed by atomic `mkdirSync`, `process.kill(pid, 0)`, and timers. */
export function createNodeLockdirHost(): LockdirHost {
  return {
    currentPid: process.pid,
    mkdirExclusive(path: string): boolean {
      try {
        mkdirSync(path, { recursive: false });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw err;
      }
    },
    mkdirRecursive(path: string): void {
      mkdirSync(path, { recursive: true });
    },
    writeFileText(path: string, content: string): void {
      writeFileSync(path, content, 'utf8');
    },
    readFileText(path: string): string | null {
      if (!existsSync(path)) return null;
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    rmDirRecursive(path: string): void {
      rmSync(path, { recursive: true, force: true });
    },
    statMtimeMs(path: string): number | null {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    isPidAlive: isPidAliveNode,
    nowMs: () => Date.now(),
    sleepMs: (ms: number) => new Promise((res) => setTimeout(res, ms)),
  };
}

/** Resolves a deterministic per-workspace lock root directory under `os.tmpdir()`. */
export function resolveWorkspaceLockRoot(workspaceRoot: string, baseTmpDir = tmpdir()): string {
  const hash = createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 16);
  return join(baseTmpDir, `canon-locks-${hash}`);
}

/** Acquires a workspace lockdir slot for the duration of `fn`, always releasing in `finally`. */
export async function withWorkspaceLockSlot<T>(
  workspaceRoot: string,
  maxParallelSlots: number,
  fn: (lease: LockdirLease) => Promise<T>,
  options?: AcquireLockdirOptions & { readonly lockRootDir?: string },
): Promise<T> {
  const host = createNodeLockdirHost();
  const lockRoot = options?.lockRootDir ?? resolveWorkspaceLockRoot(workspaceRoot);
  const lease = await acquireLockdirSlot(lockRoot, maxParallelSlots, host, options);
  try {
    return await fn(lease);
  } finally {
    lease.release();
  }
}
