import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { flattenGeneratedLock, GENERATED_LOCK_REL_PATH, parseGeneratedLock } from '../core/generated-lock.ts';

/**
 * Loads flattened `(posixRelPath -> sha256)` entries from `canon.lock.json`, or `null` if absent.
 * Shared across TS, Python, and Rust target hygiene/boundary analyzers (zero `typescript` imports).
 */
export function loadWorkspaceGeneratedLockMap(workspaceRoot: string): ReadonlyMap<string, string> | null {
  if (workspaceRoot.trim().length === 0) return null;
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (!existsSync(lockPath)) return null;
  try {
    const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
    return parsed === null ? new Map() : flattenGeneratedLock(parsed);
  } catch {
    return new Map();
  }
}
