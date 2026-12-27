import { createHash } from 'node:crypto';
import type { CanonConfig } from '../../core/config.ts';
import { isConventionalGeneratedFilePath, matchesFolderPrefix, toPosixPath } from '../../core/paths.ts';
import { loadWorkspaceGeneratedLockMap } from '../shared-lock.ts';
import { tsAppHygieneExempt, tsAppLockHygieneExempt } from './canon_typescript.rules.canon.ts';

export { loadWorkspaceGeneratedLockMap };

function normalizeLf(content: string): string {
  return content.replaceAll('\r\n', '\n');
}

/** Returns true when a TS file is verified by `canon.lock.json` (or legacy fallback when unlocked). */
export function isGeneratedHygieneExempt(
  normPath: string,
  content: string,
  config: CanonConfig,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): boolean {
  if (isConventionalGeneratedFilePath(normPath)) return true;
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
