/**
 * Pure OS-independent lockdir semaphore algorithm (`max_parallel_slots`) for Phase 7 (`v0.7`).
 *
 * Host filesystem and PID liveness primitives are injected via {@link LockdirHost}
 * so `src/core/**` stays free of `node:*` / `bun:*` imports.
 */

export interface LockdirHost {
  readonly currentPid: number;
  mkdirExclusive(path: string): boolean;
  mkdirRecursive(path: string): void;
  writeFileText(path: string, content: string): void;
  readFileText(path: string): string | null;
  rmDirRecursive(path: string): void;
  statMtimeMs(path: string): number | null;
  isPidAlive(pid: number): boolean;
  nowMs(): number;
  sleepMs(ms: number): Promise<void>;
}

export interface LockdirLease {
  readonly slotIndex: number;
  readonly slotPath: string;
  release(): void;
}

export interface AcquireLockdirOptions {
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly staleGraceMs?: number;
}

export class LockdirTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockdirTimeoutError';
  }
}

function tryReclaimStaleSlot(slotDir: string, host: LockdirHost, staleGraceMs: number): boolean {
  const pidText = host.readFileText(`${slotDir}/pid`);
  if (pidText !== null) {
    const trimmed = pidText.trim();
    const pid = Number(trimmed);
    if (Number.isInteger(pid) && pid > 0) {
      if (!host.isPidAlive(pid)) {
        host.rmDirRecursive(slotDir);
        return true;
      }
      return false;
    }
  }
  const mtimeMs = host.statMtimeMs(slotDir);
  if (mtimeMs !== null && host.nowMs() - mtimeMs >= staleGraceMs) {
    host.rmDirRecursive(slotDir);
    return true;
  }
  return false;
}

/**
 * Acquires one atomic lockdir slot in `[0, maxParallelSlots - 1]` under `lockRootDir`,
 * reclaiming stale locks owned by dead PIDs or abandoned incomplete lockdirs.
 */
export async function acquireLockdirSlot(
  lockRootDir: string,
  maxParallelSlots: number,
  host: LockdirHost,
  options?: AcquireLockdirOptions,
): Promise<LockdirLease> {
  const slots = Math.max(1, Math.floor(maxParallelSlots));
  const pollIntervalMs = Math.max(1, options?.pollIntervalMs ?? 25);
  const timeoutMs = Math.max(1, options?.timeoutMs ?? 60_000);
  const staleGraceMs = Math.max(1, options?.staleGraceMs ?? 2_000);
  const deadline = host.nowMs() + timeoutMs;

  host.mkdirRecursive(lockRootDir);

  while (true) {
    for (let i = 0; i < slots; i++) {
      const slotDir = `${lockRootDir}/slot-${i}.lock`;
      let acquired = host.mkdirExclusive(slotDir);
      if (!acquired && tryReclaimStaleSlot(slotDir, host, staleGraceMs)) {
        acquired = host.mkdirExclusive(slotDir);
      }
      if (acquired) {
        try {
          host.writeFileText(`${slotDir}/pid`, `${host.currentPid}\n`);
        } catch (err) {
          host.rmDirRecursive(slotDir);
          throw err;
        }
        let released = false;
        return {
          slotIndex: i,
          slotPath: slotDir,
          release: () => {
            if (released) return;
            released = true;
            host.rmDirRecursive(slotDir);
          },
        };
      }
    }

    if (host.nowMs() >= deadline) {
      throw new LockdirTimeoutError(
        `Timed out after ${timeoutMs}ms waiting for one of ${slots} canon test lockdir slot(s) in "${lockRootDir}".`,
      );
    }
    await host.sleepMs(pollIntervalMs);
  }
}
