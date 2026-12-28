import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { toPosixPath } from '../../core/paths.ts';

const SKIP_WORKSPACE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'target']);

/**
 * Discovers root and workspace sub-package `package.json` files on disk.
 *
 * Intentionally avoids importing `typescript` so CLI modules (such as
 * `src/cli/check-cache.ts`) can run cleanly when `node_modules/typescript` is absent.
 */
export function collectDiskPackageJsonFiles(workspaceRoot: string, extraRoots?: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  if (!workspaceRoot || !existsSync(workspaceRoot)) return found;
  const tryRead = (relDir: string): string | null => {
    const abs = relDir ? pathJoin(workspaceRoot, relDir, 'package.json') : pathJoin(workspaceRoot, 'package.json');
    if (!existsSync(abs)) return null;
    try {
      const content = readFileSync(abs, 'utf8');
      found.set(relDir ? `${relDir}/package.json` : 'package.json', content);
      return content;
    } catch {
      return null;
    }
  };

  const scanRoots = new Set(['packages', 'apps', 'shells', 'tooling']);
  if (extraRoots !== undefined) {
    for (const r of extraRoots) {
      const clean = toPosixPath(r).replace(/^\.\//, '').split('*')[0]?.replace(/\/+$/, '');
      if (clean) scanRoots.add(clean);
    }
  }
  const rootRaw = tryRead('');
  if (rootRaw !== null) {
    try {
      const rootPkg = JSON.parse(rootRaw) as { workspaces?: string[] | { packages?: string[] } };
      const ws = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : (rootPkg.workspaces?.packages ?? []);
      for (const pat of ws) {
        const clean = toPosixPath(pat).replace(/^\.\//, '');
        const base = clean.split('*')[0]?.replace(/\/$/, '');
        if (base) scanRoots.add(base);
      }
    } catch {
      // Ignore malformed root package.json
    }
  }

  const visitedRealDirs = new Set<string>();
  const scanDir = (relDir: string): void => {
    const absDir = pathJoin(workspaceRoot, relDir);
    if (!existsSync(absDir)) return;
    let realKey = absDir;
    try {
      realKey = realpathSync(absDir);
    } catch {
      // Fall back to joined path when realpath fails
    }
    if (visitedRealDirs.has(realKey)) return;
    visitedRealDirs.add(realKey);
    try {
      for (const entry of readdirSync(absDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || SKIP_WORKSPACE_DIRS.has(entry.name)) continue;
        const childRel = `${relDir}/${entry.name}`;
        tryRead(childRel);
        scanDir(childRel);
      }
    } catch {
      // Ignore unreadable directories
    }
  };
  for (const root of scanRoots) {
    tryRead(root);
    scanDir(root);
  }
  return found;
}
