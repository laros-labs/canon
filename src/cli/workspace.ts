import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, posix as pathPosix, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_CANON_CONFIG,
  parseCanonConfig,
  type CanonConfig,
  type ChangedSourceFile,
  type SourceFileInput,
} from '../core/index.ts';
import { toPosixPath } from '../core/paths.ts';

function toPosixRel(p: string): string {
  const clean = toPosixPath(p).replace(/\/+$/, '');
  return clean === '.' ? '' : clean;
}

export type CliWorkspaceConfig =
  | {
      readonly ok: true;
      readonly config: CanonConfig;
      readonly hasConfigFile: boolean;
      readonly configFileName: string;
      readonly workspaceRoot: string;
      readonly restArgs: readonly string[];
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly isConfigParseError: boolean;
      readonly workspaceRoot: string;
      readonly restArgs: readonly string[];
    };

/**
 * Extracts `--config <path>` from CLI args and loads `canon.toml` (falling back
 * to {@link DEFAULT_CANON_CONFIG} if absent unless `--config` was explicitly passed).
 */
export function resolveCliWorkspaceConfig(args: readonly string[], cwd: string): CliWorkspaceConfig {
  let explicitPath: string | undefined;
  let flagError: string | undefined;
  const skipIndexes = new Set<number>();

  try {
    const parsed = parseArgs({
      args: [...args],
      options: { config: { type: 'string' } },
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
    for (const tok of parsed.tokens) {
      if (tok.kind !== 'option' || tok.name !== 'config') continue;
      skipIndexes.add(tok.index);
      const val = typeof tok.value === 'string' ? tok.value : '';
      if (val.length === 0) {
        flagError ??= '"--config=" requires a non-empty file path';
      } else if (!tok.inlineValue && val.startsWith('-')) {
        flagError ??= '"--config" requires a file path';
      } else {
        if (!tok.inlineValue) skipIndexes.add(tok.index + 1);
        explicitPath = val;
      }
    }
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_')) {
      flagError ??= '"--config" requires a file path';
    } else {
      throw err;
    }
  }

  const restArgs = args.filter((_, idx) => !skipIndexes.has(idx));

  const fail = (error: string, isConfigParseError = false, workspaceRoot = cwd): CliWorkspaceConfig => ({
    ok: false,
    error,
    isConfigParseError,
    workspaceRoot,
    restArgs,
  });

  if (flagError !== undefined) return fail(flagError);

  const targetPath = explicitPath !== undefined ? resolve(cwd, explicitPath) : resolve(cwd, 'canon.toml');
  const configFileName = explicitPath !== undefined ? toPosixPath(explicitPath).split('/').pop() || 'canon.toml' : 'canon.toml';
  if (!existsSync(targetPath)) {
    if (explicitPath !== undefined) return fail(`Config file not found: "${explicitPath}"`);
    return { ok: true, config: DEFAULT_CANON_CONFIG, hasConfigFile: false, configFileName, workspaceRoot: cwd, restArgs };
  }

  const workspaceRoot = dirname(targetPath);
  try {
    const config = parseCanonConfig(readFileSync(targetPath, 'utf8'));
    return { ok: true, config, hasConfigFile: true, configFileName, workspaceRoot, restArgs };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`Failed to parse config "${targetPath}": ${msg}`, true, workspaceRoot);
  }
}

/** Recursively discovers sorted `.canon` files inside `specsDir` relative to `cwd`. */
export function discoverCanonFiles(cwd: string, specsDir: string): string[] {
  const root = resolve(cwd, specsDir);
  if (!existsSync(root)) return [];
  const out: string[] = [];

  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      if (entry.isDirectory()) walk(abs, rel);
      else if (entry.isFile() && entry.name.endsWith('.canon')) out.push(rel);
    }
  };

  walk(root, toPosixRel(specsDir));
  return out;
}

const PYTHON_SKIP_DIRS = new Set(['.venv', 'venv', '__pycache__', '.pytest_cache', '.hypothesis', '.mypy_cache', '.ruff_cache']);

/** Returns `true` when `targetId` selects the built-in Python target plugin. */
export function isPythonTargetId(targetId: string): boolean {
  return targetId === 'python' || targetId === 'py' || targetId === 'py-oracle';
}

function isTargetSourcePath(filePath: string, isPython: boolean): boolean {
  if (isPython) return filePath.endsWith('.py');
  return /\.(ts|tsx|mts|cts)$/.test(filePath) && !filePath.endsWith('.d.ts');
}

function shouldSkipTargetDir(name: string, isPython: boolean): boolean {
  if (
    name === 'node_modules' ||
    name === '.git' ||
    name === 'dist' ||
    name === '.canon' ||
    name.startsWith('.tmp-')
  ) {
    return true;
  }
  return isPython && PYTHON_SKIP_DIRS.has(name);
}

/**
 * Walks target-language workspace source files (`.ts`/`.tsx`/`.mts`/`.cts` for TS, `.py` for Python),
 * skipping dependency/cache directories and generated oracle output (`gen_dir`).
 */
export function collectWorkspaceTargetFiles(cwd: string, genDir: string, targetId: string): SourceFileInput[] {
  const isPython = isPythonTargetId(targetId);
  const out: SourceFileInput[] = [];
  const skipPrefix = toPosixRel(genDir);

  const walk = (absDir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldSkipTargetDir(entry.name, isPython)) continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      if (skipPrefix !== '' && (rel === skipPrefix || rel.startsWith(`${skipPrefix}/`))) continue;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile() && isTargetSourcePath(entry.name, isPython)) {
        try {
          out.push({ path: rel, content: readFileSync(abs, 'utf8') });
        } catch {
          // Ignore unreadable transient files.
        }
      }
    }
  };

  walk(cwd, '');
  return out;
}

/**
 * Walks TypeScript workspace source files (`.ts`, `.tsx`, `.mts`, `.cts`),
 * skipping `node_modules`, `.git`, `dist`, and generated oracle output (`gen_dir`).
 */
export function collectWorkspaceTsFiles(cwd: string, genDir: string): SourceFileInput[] {
  return collectWorkspaceTargetFiles(cwd, genDir, 'ts');
}

export function runGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (proc.error) return { ok: false, stdout: '', stderr: proc.error.message };
  return { ok: proc.status === 0, stdout: proc.stdout ?? '', stderr: (proc.stderr ?? '').trim() };
}

export function resolveGitTopLevel(cwd: string): string | null {
  const res = runGit(cwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) return null;
  const top = res.stdout.trim();
  if (top.length === 0) return null;
  try {
    return realpathSync(top);
  } catch {
    return resolve(top);
  }
}

function toRepoRelativePrefix(cwd: string, repoRoot: string, subDir: string): string {
  let realCwd = resolve(cwd);
  try {
    realCwd = realpathSync(realCwd);
  } catch {
    // keep resolved cwd
  }
  const absTarget = resolve(realCwd, subDir);
  let realTarget = absTarget;
  try {
    realTarget = realpathSync(absTarget);
  } catch {
    // Directory may not exist yet at HEAD or cwd.
  }
  return toPosixRel(relative(repoRoot, realTarget));
}

function fromRepoRelToCwd(cwd: string, repoRoot: string, repoRel: string): string {
  let realCwd = resolve(cwd);
  try {
    realCwd = realpathSync(realCwd);
  } catch {
    // keep resolved
  }
  return toPosixRel(relative(realCwd, join(repoRoot, repoRel)));
}

/** Reads `canon.toml` from git revision `<ref>` when present, or returns `fallbackConfig`. */
export function readGitCanonConfig(
  cwd: string,
  ref: string,
  fallbackConfig: CanonConfig,
  configFileName = 'canon.toml',
): { readonly ok: true; readonly config: CanonConfig } | { readonly ok: false; readonly error: string } {
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const repoRel = toRepoRelativePrefix(cwd, repoRoot, configFileName);
  const tree = runGit(repoRoot, ['ls-tree', '-z', '--name-only', ref, repoRel]);
  if (!tree.ok) return { ok: false, error: `Failed to inspect git ref "${ref}": ${tree.stderr}` };
  if (tree.stdout.trim().length === 0) return { ok: true, config: fallbackConfig };
  const show = runGit(repoRoot, ['show', `${ref}:${repoRel}`]);
  if (!show.ok) return { ok: false, error: `Failed to read "${repoRel}" at "${ref}": ${show.stderr}` };
  try {
    return { ok: true, config: parseCanonConfig(show.stdout) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid "${repoRel}" at "${ref}": ${msg}` };
  }
}

/**
 * Lists and reads `.canon` files at a git revision `<ref>` scoped to `specsDir`
 * even when invoked from a subdirectory or when `specsDir = "."`.
 */
export function readGitCanonSpecs(
  cwd: string,
  ref: string,
  specsDir: string,
): { readonly files: readonly SourceFileInput[]; readonly errors: readonly string[] } {
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const tree = runGit(repoRoot, ['ls-tree', '-r', '-z', '--name-only', ref]);
  if (!tree.ok) return { files: [], errors: [`Failed to list tree at "${ref}": ${tree.stderr}`] };
  const allPaths = tree.stdout.split('\0').filter((p) => p.length > 0 && p.endsWith('.canon'));
  const cleanDir = toRepoRelativePrefix(cwd, repoRoot, toPosixRel(specsDir) || '.');
  const selected = cleanDir !== '' ? allPaths.filter((p) => p.startsWith(`${cleanDir}/`)) : allPaths;

  const files: SourceFileInput[] = [];
  const errors: string[] = [];
  for (const repoRel of selected.sort()) {
    const show = runGit(repoRoot, ['show', `${ref}:${repoRel}`]);
    if (show.ok) files.push({ path: fromRepoRelToCwd(cwd, repoRoot, repoRel), content: show.stdout });
    else errors.push(`Failed to read "${repoRel}" at "${ref}": ${show.stderr}`);
  }
  return { files, errors };
}

export interface GitStatusChange {
  readonly status: string;
  readonly oldRepoRel?: string;
  readonly repoRel: string;
}

/** Parses `git diff --name-status -M -z` output, preserving both endpoints for renames (`R*`) and copies (`C*`). */
export function parseGitNameStatusZ(raw: string): GitStatusChange[] {
  const parts = raw.split('\0');
  const out: GitStatusChange[] = [];
  for (let i = 0; i < parts.length;) {
    const st = parts[i++] ?? '';
    if (st.length === 0) continue;
    if (st.startsWith('R') || st.startsWith('C')) {
      const oldRepoRel = parts[i++] ?? '';
      const repoRel = parts[i++] ?? '';
      if (repoRel.length > 0) {
        out.push({ status: st, ...(oldRepoRel.length > 0 ? { oldRepoRel } : {}), repoRel });
      }
    } else {
      const repoRel = parts[i++] ?? '';
      if (repoRel.length > 0) out.push({ status: st, repoRel });
    }
  }
  return out;
}

/**
 * Collects changed target-language files between `<baseRef>` and the working tree
 * (including untracked files) for structural code-surface analysis, supporting renames.
 */
export function readChangedTargetFiles(
  cwd: string,
  baseRef: string,
  genDir: string,
  targetId: string,
): ChangedSourceFile[] {
  const isPython = isPythonTargetId(targetId);
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const diffRes = runGit(repoRoot, ['diff', '--name-status', '-M', '-z', baseRef]);
  const untrackedRes = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);

  const byRepoRel = new Map<string, string | undefined>();
  for (const ch of parseGitNameStatusZ(diffRes.stdout)) {
    if (isTargetSourcePath(ch.repoRel, isPython)) {
      byRepoRel.set(ch.repoRel, ch.oldRepoRel);
    }
  }
  for (const p of untrackedRes.stdout.split('\0')) {
    if (p.length > 0 && isTargetSourcePath(p, isPython) && !byRepoRel.has(p)) {
      byRepoRel.set(p, undefined);
    }
  }

  const skipPrefix = toRepoRelativePrefix(cwd, repoRoot, toPosixRel(genDir) || '.');
  const changed: ChangedSourceFile[] = [];
  for (const repoRel of [...byRepoRel.keys()].sort()) {
    const oldRepoRel = byRepoRel.get(repoRel);
    if (repoRel === '.canon' || repoRel.startsWith('.canon/')) continue;
    if (isPython && repoRel.split('/').some((seg) => PYTHON_SKIP_DIRS.has(seg))) continue;
    if (skipPrefix !== '' && (repoRel === skipPrefix || repoRel.startsWith(`${skipPrefix}/`))) continue;
    const wsRel = fromRepoRelToCwd(cwd, repoRoot, repoRel);
    if (wsRel === '.canon' || wsRel.startsWith('.canon/')) continue;
    const baseShow = runGit(repoRoot, ['show', `${baseRef}:${oldRepoRel ?? repoRel}`]);
    const abs = join(repoRoot, repoRel);
    let headContent: string | undefined;
    if (existsSync(abs)) {
      try {
        if (statSync(abs).isFile()) headContent = readFileSync(abs, 'utf8');
      } catch {
        headContent = undefined;
      }
    }
    const prevWsRel = oldRepoRel !== undefined ? fromRepoRelToCwd(cwd, repoRoot, oldRepoRel) : undefined;
    changed.push({
      path: wsRel,
      ...(prevWsRel !== undefined && prevWsRel !== wsRel ? { previousPath: prevWsRel } : {}),
      ...(baseShow.ok ? { baseContent: baseShow.stdout } : {}),
      ...(headContent !== undefined ? { headContent } : {}),
    });
  }
  return changed;
}

/**
 * Collects changed `.ts`/`.tsx`/`.mts`/`.cts` files between `<baseRef>` and the working tree
 * (including untracked files) for structural code-surface analysis, supporting subdirectories.
 */
export function readChangedTsFiles(cwd: string, baseRef: string, genDir: string): ChangedSourceFile[] {
  return readChangedTargetFiles(cwd, baseRef, genDir, 'ts');
}
