/**
 * Shared workspace `owns code` / `[code_areas]` / `[codegen.ts.areas]` source
 * file collector used by CLI coverage reporting, mutation testing, and the TS fuzzer.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { CanonConfig } from '../../core/config.ts';
import { mapFileToOwnsCodeAreas } from '../../core/coverage-summary.ts';
import type { ProgramEnv } from '../../core/env.ts';
import { matchesFolderPrefix, matchesGlobPattern, toPosixPath } from '../../core/paths.ts';

const OWNED_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|py|rs)$/i;
const SKIP_WALK_DIRS = new Set(['node_modules', '.git', '.canon', '.venv', 'venv', '__pycache__', 'target', 'dist']);

/** Collects non-generated, non-test owned source paths mapped to at least one active area. */
export function collectOwnedCodePaths(
  workspaceRoot: string,
  program: ProgramEnv,
  config: CanonConfig,
  activeAreas: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const genDir = config.project.gen_dir;
  const testPats = config.hygiene.test_patterns;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_WALK_DIRS.has(ent.name)) continue;
        const relDir = toPosixPath(relative(workspaceRoot, full));
        if (genDir.length > 0 && matchesFolderPrefix(relDir, genDir)) continue;
        walk(full);
        continue;
      }
      if (!ent.isFile() || !OWNED_SOURCE_EXT_RE.test(ent.name) || ent.name.endsWith('.d.ts')) continue;
      const rel = toPosixPath(relative(workspaceRoot, full));
      if (genDir.length > 0 && matchesFolderPrefix(rel, genDir)) continue;
      if (testPats.some(pat => matchesGlobPattern(rel, pat))) continue;
      const areas = mapFileToOwnsCodeAreas(rel, program, config).filter(a => activeAreas.has(a));
      if (areas.length === 0) continue;
      out.push(rel);
    }
  };
  walk(workspaceRoot);
  return out;
}

/** Collects non-generated, non-test owned source file contents for active areas. */
export function collectOwnedCodeSources(
  workspaceRoot: string,
  program: ProgramEnv,
  config: CanonConfig,
  activeAreas: ReadonlySet<string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of collectOwnedCodePaths(workspaceRoot, program, config, activeAreas)) {
    try {
      out.set(rel, readFileSync(join(workspaceRoot, rel), 'utf8'));
    } catch {
      // Skip unreadable files.
    }
  }
  return out;
}
