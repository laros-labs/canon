import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanonConfig } from '../../core/config.ts';
import { flattenGeneratedLock, GENERATED_LOCK_REL_PATH, parseGeneratedLock } from '../../core/generated-lock.ts';
import { matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';
import { tsAppHygieneExempt, tsAppLockHygieneExempt } from './canon_typescript.rules.canon.ts';

function normalizeLf(content: string): string {
  return content.replaceAll('\r\n', '\n');
}

/** Loads flattened `(posixRelPath -> sha256)` entries from `canon.lock.json`, or `null` if absent. */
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

/** Returns true when a TS file is verified by `canon.lock.json` (or legacy fallback when unlocked). */
export function isGeneratedHygieneExempt(
  normPath: string,
  content: string,
  config: CanonConfig,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): boolean {
  const genDir = toPosixPath(config.project.gen_dir.trim())
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  const inGenDir = genDir.length > 0 && genDir !== '.' && matchesFolderPrefix(normPath, genDir);
  if (lockMap !== null) {
    const expectedHash = lockMap.get(normPath);
    const hashMatches =
      expectedHash !== undefined && createHash('sha256').update(normalizeLf(content), 'utf8').digest('hex') === expectedHash;
    return tsAppLockHygieneExempt(inGenDir, hashMatches);
  }
  if (inGenDir) return true;
  const tsApp = config.codegen.ts?.features?.includes('app') ? config.codegen.ts : undefined;
  const hasCustomLayout = tsApp?.file_suffix !== undefined || (tsApp?.runtime_roots.length ?? 0) > 0;
  if (hasCustomLayout) return false;
  return tsAppHygieneExempt(
    /\.gen\.(ts|tsx|mts|cts)$/i.test(normPath),
    codegenDirs.some(dir => matchesFolderPrefix(normPath, dir)),
  );
}
