import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, posix as pathPosix, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  DEFAULT_CANON_CONFIG,
  parseCanonConfig,
  type CanonConfig,
  type CanonDependencyEntry,
  type CanonTargetPlugin,
  type ChangedSourceFile,
  type SourceFileInput,
} from '../core/index.ts';
import { toPosixPath } from '../core/paths.ts';
import { configSectionInherits } from './canon_cli_workspace.rules.canon.ts';
import { resolveInheritedDepEntry } from './canon_cli.rules.canon.ts';
import { stampDependenciesDeclaredInDir } from './dependencies.ts';
import { bunGlobFilesSync } from './runtime-primitives.ts';
import { findWorkspaceRootManifest, resolveMemberExtendsConfig } from './workspace-members.ts';
import {
  listGitTreeBlobs,
  parseGitNameStatusZ,
  readGitBlobsBatch,
  readGitCanonConfig as readGitCanonConfigRaw,
  runGit,
  type GitStatusChange,
  type GitTreeBlobEntry,
} from './git-batch.ts';

export { parseGitNameStatusZ, runGit, type GitStatusChange };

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

  let targetPath = explicitPath !== undefined ? resolve(cwd, explicitPath) : resolve(cwd, 'canon.toml');
  const configFileName = explicitPath !== undefined ? toPosixPath(explicitPath).split('/').pop() || 'canon.toml' : 'canon.toml';
  if (!existsSync(targetPath)) {
    if (explicitPath !== undefined) return fail(`Config file not found: "${explicitPath}"`);
    const ancestorConfig = findNearestAncestorCanonToml(cwd);
    if (ancestorConfig === null) {
      return { ok: true, config: DEFAULT_CANON_CONFIG, hasConfigFile: false, configFileName, workspaceRoot: cwd, restArgs };
    }
    targetPath = ancestorConfig;
  }

function resolveInheritedDependencies(
  manifestPath: string,
  config: CanonConfig,
  visited: ReadonlySet<string> = new Set(),
): Readonly<Record<string, CanonDependencyEntry>> {
  const absManifest = resolve(manifestPath);
  const manifestDir = dirname(absManifest);
  const localDeps = stampDependenciesDeclaredInDir(config.dependencies ?? {}, manifestDir);
  const ext = config.extends;
  if (ext === undefined || ext === false || !configSectionInherits('sec_dependencies')) {
    return localDeps;
  }

  let selfCanon = absManifest;
  try {
    selfCanon = realpathSync(absManifest);
  } catch {
    // keep resolved path
  }
  const rawTarget = ext === '//' ? findWorkspaceRootManifest(dirname(manifestDir)) : resolve(manifestDir, ext);
  if (rawTarget === null) return localDeps;
  let targetPath = rawTarget;
  try {
    if (statSync(rawTarget).isDirectory()) targetPath = join(rawTarget, 'canon.toml');
  } catch {
    // keep rawTarget
  }
  if (!existsSync(targetPath)) return localDeps;
  let targetCanon = resolve(targetPath);
  try {
    targetCanon = realpathSync(targetCanon);
  } catch {
    // keep resolved path
  }
  if (targetCanon === selfCanon || visited.has(targetCanon)) return localDeps;

  const nextVisited = new Set(visited);
  nextVisited.add(selfCanon);
  const parentCfg = parseCanonConfig(readFileSync(targetPath, 'utf8'));
  const rootDeps = resolveInheritedDependencies(targetPath, parentCfg, nextVisited);

  const merged: Record<string, CanonDependencyEntry> = Object.create(null) as Record<string, CanonDependencyEntry>;
  const allKeys = new Set([...Object.keys(rootDeps), ...Object.keys(localDeps)]);
  for (const key of allKeys) {
    const inRoot = Object.hasOwn(rootDeps, key);
    const inMember = Object.hasOwn(localDeps, key);
    const winner = resolveInheritedDepEntry(true, inRoot, inMember);
    if (winner === 'dep_win_member') merged[key] = localDeps[key]!;
    else if (winner === 'dep_win_root') merged[key] = rootDeps[key]!;
  }
  return merged;
}

  const workspaceRoot = dirname(targetPath);
  try {
    const rawText = readFileSync(targetPath, 'utf8');
    const parsedConfig = parseCanonConfig(rawText);
    const stampedParsed: CanonConfig = {
      ...parsedConfig,
      dependencies: stampDependenciesDeclaredInDir(parsedConfig.dependencies ?? {}, workspaceRoot),
    };
    const extRes = resolveMemberExtendsConfig(targetPath, rawText, stampedParsed);
    if (!extRes.ok) return fail(extRes.error, true, workspaceRoot);
    const mergedDeps = resolveInheritedDependencies(targetPath, stampedParsed);
    return {
      ok: true,
      config: { ...extRes.config, dependencies: mergedDeps },
      hasConfigFile: true,
      configFileName,
      workspaceRoot,
      restArgs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fail(`Failed to parse config "${targetPath}": ${msg}`, true, workspaceRoot);
  }
}

/** Recursively discovers sorted `.canon` files inside `specsDir` relative to `cwd`. */
export function discoverCanonFiles(cwd: string, specsDir: string): string[] {
  const root = resolve(cwd, specsDir);
  if (!existsSync(root)) return [];
  const baseRel = toPosixRel(specsDir);
  const bunMatches = bunGlobFilesSync(root, '**/*.canon');
  if (bunMatches !== null) {
    return bunMatches
      .filter(rel => {
        const segs = rel.split('/');
        if (segs.some(s => s === 'node_modules' || s === '.git' || s === 'dist')) return false;
        return !isInsideNestedCanonWorkspace(join(root, rel), root);
      })
      .map(rel => (baseRel === '' ? rel : pathPosix.join(baseRel, rel)))
      .sort((a, b) => a.localeCompare(b));
  }
  const out: string[] = [];

  const walk = (absDir: string, relDir: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      if (entry.isDirectory()) {
        if (existsSync(join(abs, 'canon.toml'))) continue;
        walk(abs, rel);
      } else if (entry.isFile() && entry.name.endsWith('.canon')) out.push(rel);
    }
  };

  walk(root, baseRel);
  return out;
}

const PYTHON_SKIP_DIRS = new Set(['.venv', 'venv', '__pycache__', '.pytest_cache', '.hypothesis', '.mypy_cache', '.ruff_cache']);
const RUST_SKIP_DIRS = new Set(['target']);

/** Returns `true` when `targetId` selects the built-in JavaScript (`ESM + JSDoc`) target plugin. */
export function isJsTargetId(targetId: string): boolean {
  const clean = targetId.trim().toLowerCase();
  return clean === 'js' || clean === 'javascript' || clean === 'jsdoc';
}

/** Returns `true` when `targetId` selects the built-in Python target plugin. */
export function isPythonTargetId(targetId: string): boolean {
  const clean = targetId.trim().toLowerCase();
  return clean === 'python' || clean === 'py';
}

/** Returns `true` when `targetId` selects the built-in Rust target plugin. */
export function isRustTargetId(targetId: string): boolean {
  const clean = targetId.trim().toLowerCase();
  return clean === 'rust' || clean === 'rs';
}

function matchesRuntimeExtensions(filePath: string, exts: readonly string[], excludeDts: boolean): boolean {
  if (excludeDts && filePath.endsWith('.d.ts')) return false;
  return exts.some(ext => filePath.endsWith(ext));
}

function isTargetSourcePath(filePath: string, isPython: boolean, isRust = false, isJs = false): boolean {
  if (isPython) return filePath.endsWith('.py');
  if (isRust) return filePath.endsWith('.rs');
  if (isJs) return /\.(js|jsx|mjs|cjs)$/.test(filePath);
  return /\.(ts|tsx|mts|cts)$/.test(filePath) && !filePath.endsWith('.d.ts');
}

function shouldSkipTargetDir(name: string, isPython: boolean, isRust = false, extraSkipDirs?: ReadonlySet<string>): boolean {
  if (name === 'node_modules' || name === '.git' || name === 'dist' || name === '.canon' || name.startsWith('.tmp-')) {
    return true;
  }
  if (extraSkipDirs !== undefined && extraSkipDirs.has(name)) return true;
  if (isPython && PYTHON_SKIP_DIRS.has(name)) return true;
  if (isRust && RUST_SKIP_DIRS.has(name)) return true;
  return false;
}

/**
 * Walks target-language workspace source files driven by `plugin.runtime.{sourceExtensions,skipDirs}`
 * (falling back to built-in language extensions when `plugin` is omitted), skipping dependency/build
 * directories and generated oracle output (`gen_dir`).
 */
export function collectWorkspaceTargetFiles(
  cwd: string,
  genDir: string,
  targetId: string,
  plugin?: Pick<CanonTargetPlugin, 'runtime'>,
): SourceFileInput[] {
  const isPython = isPythonTargetId(targetId);
  const isRust = isRustTargetId(targetId);
  const isJs = isJsTargetId(targetId);
  const runtimeExts = plugin?.runtime?.sourceExtensions;
  const excludeDts = plugin?.runtime?.bindsQualifier === 'typescript' || (!isPython && !isRust && !isJs);
  const extraSkipDirs = plugin?.runtime?.skipDirs !== undefined ? new Set(plugin.runtime.skipDirs) : undefined;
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
      if (shouldSkipTargetDir(entry.name, isPython, isRust, extraSkipDirs)) continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      if (skipPrefix !== '' && (rel === skipPrefix || rel.startsWith(`${skipPrefix}/`))) continue;
      if (entry.isDirectory()) {
        if (existsSync(join(abs, 'canon.toml'))) continue;
        walk(abs, rel);
      } else if (
        entry.isFile() &&
        (runtimeExts !== undefined
          ? matchesRuntimeExtensions(entry.name, runtimeExts, excludeDts)
          : isTargetSourcePath(entry.name, isPython, isRust, isJs))
      ) {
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

/** Reads `<configFileName>` from git revision `<ref>` when present, or returns `fallbackConfig`. */
export function readGitCanonConfig(cwd: string, ref: string, fallbackConfig: CanonConfig, configFileName = 'canon.toml') {
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const repoRel = toRepoRelativePrefix(cwd, repoRoot, configFileName);
  return readGitCanonConfigRaw(repoRoot, repoRel, ref, fallbackConfig);
}

/**
 * Lists and reads `.canon` files at a git revision `<ref>` scoped to `specsDir`
 * via batched `git ls-tree` + `git cat-file --batch` even when invoked from a subdirectory
 * or when `specsDir = "."`.
 */
export function readGitCanonSpecs(
  cwd: string,
  ref: string,
  specsDir: string,
):
  | { readonly ok: true; readonly files: readonly SourceFileInput[] }
  | { readonly ok: false; readonly error: string; readonly files: readonly SourceFileInput[] } {
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const tree = listGitTreeBlobs(repoRoot, ref);
  if (!tree.ok) return { ok: false, error: tree.error, files: [] };

  const cleanDir = toRepoRelativePrefix(cwd, repoRoot, toPosixRel(specsDir) || '.');
  const selected = tree.entries
    .filter(e => e.path.endsWith('.canon') && (cleanDir === '' || e.path.startsWith(`${cleanDir}/`)))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (selected.length === 0) return { ok: true, files: [] };

  const blobs = readGitBlobsBatch(repoRoot, selected);
  if (!blobs.ok) return { ok: false, error: blobs.error, files: [] };

  const files: SourceFileInput[] = selected.map(entry => ({
    path: fromRepoRelToCwd(cwd, repoRoot, entry.path),
    content: blobs.byOid.get(entry.oid) ?? '',
  }));
  return { ok: true, files };
}

export function findNearestAncestorCanonToml(cwd: string): string | null {
  const gitTop = resolveGitTopLevel(cwd);
  if (gitTop === null) return null;
  let cur = resolve(cwd);
  try {
    cur = realpathSync(cur);
  } catch {
    // keep resolved cwd
  }
  for (;;) {
    const relToTop = relative(gitTop, cur);
    if (relToTop === '..' || relToTop.startsWith('../') || /^[A-Za-z]:/.test(relToTop)) return null;
    const candidate = join(cur, 'canon.toml');
    if (existsSync(candidate)) return candidate;
    if (cur === gitTop) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function isInsideNestedCanonWorkspace(absFile: string, rootAbs: string): boolean {
  let boundary = resolve(rootAbs);
  try {
    boundary = realpathSync(boundary);
  } catch {
    // keep resolved boundary
  }
  let dir = dirname(resolve(absFile));
  for (;;) {
    const relToRoot = relative(boundary, dir);
    if (relToRoot === '' || relToRoot === '..' || relToRoot.startsWith('../') || /^[A-Za-z]:/.test(relToRoot)) {
      return false;
    }
    if (existsSync(join(dir, 'canon.toml'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Collects changed target-language files between `<baseRef>` and the working tree
 * (including untracked files) for structural code-surface analysis, supporting subdirectories.
 */
export function readChangedTargetFiles(
  cwd: string,
  baseRef: string,
  genDir: string,
  targetId: string,
):
  | { readonly ok: true; readonly files: readonly ChangedSourceFile[] }
  | { readonly ok: false; readonly error: string; readonly files: readonly ChangedSourceFile[] } {
  const isPython = isPythonTargetId(targetId);
  const isRust = isRustTargetId(targetId);
  const isJs = isJsTargetId(targetId);
  const repoRoot = resolveGitTopLevel(cwd) ?? cwd;
  const diffRes = runGit(repoRoot, ['diff', '--name-status', '-M', '-z', baseRef]);
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.stderr || `git diff failed for ref "${baseRef}".`, files: [] };
  }
  const untrackedRes = runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untrackedRes.ok) {
    return { ok: false, error: untrackedRes.stderr || 'git ls-files failed.', files: [] };
  }

  const byRepoRel = new Map<string, string | undefined>();
  for (const ch of parseGitNameStatusZ(diffRes.stdout)) {
    if (isTargetSourcePath(ch.repoRel, isPython, isRust, isJs)) {
      byRepoRel.set(ch.repoRel, ch.status.startsWith('R') ? ch.oldRepoRel : undefined);
    }
  }
  for (const p of untrackedRes.stdout.split('\0')) {
    if (p.length > 0 && isTargetSourcePath(p, isPython, isRust, isJs) && !byRepoRel.has(p)) {
      byRepoRel.set(p, undefined);
    }
  }

  const skipPrefix = toRepoRelativePrefix(cwd, repoRoot, toPosixRel(genDir) || '.');
  const filteredPaths: { readonly repoRel: string; readonly oldRepoRel?: string; readonly wsRel: string }[] = [];
  for (const repoRel of [...byRepoRel.keys()].sort()) {
    const oldRepoRel = byRepoRel.get(repoRel);
    if (repoRel === '.canon' || repoRel.startsWith('.canon/')) continue;
    if (isPython && repoRel.split('/').some(seg => PYTHON_SKIP_DIRS.has(seg))) continue;
    if (isRust && repoRel.split('/').some(seg => RUST_SKIP_DIRS.has(seg))) continue;
    if (skipPrefix !== '' && (repoRel === skipPrefix || repoRel.startsWith(`${skipPrefix}/`))) continue;
    if (isInsideNestedCanonWorkspace(join(repoRoot, repoRel), cwd)) continue;
    const wsRel = fromRepoRelToCwd(cwd, repoRoot, repoRel);
    if (wsRel === '.canon' || wsRel.startsWith('.canon/')) continue;
    filteredPaths.push({ repoRel, ...(oldRepoRel !== undefined ? { oldRepoRel } : {}), wsRel });
  }
  if (filteredPaths.length === 0) return { ok: true, files: [] };

  const baseBlobByPath = new Map<string, GitTreeBlobEntry>();
  const baseContentsByOid = new Map<string, string>();
  const tree = listGitTreeBlobs(repoRoot, baseRef);
  if (!tree.ok) {
    return { ok: false, error: tree.error, files: [] };
  }
  const wantedSet = new Set(filteredPaths.map(p => p.oldRepoRel ?? p.repoRel));
  const matchedEntries = tree.entries.filter(e => wantedSet.has(e.path));
  for (const e of matchedEntries) baseBlobByPath.set(e.path, e);
  if (matchedEntries.length > 0) {
    const blobs = readGitBlobsBatch(repoRoot, matchedEntries);
    if (!blobs.ok) {
      return { ok: false, error: blobs.error, files: [] };
    }
    for (const [oid, content] of blobs.byOid) baseContentsByOid.set(oid, content);
  }

  const changed: ChangedSourceFile[] = [];
  for (const { repoRel, oldRepoRel, wsRel } of filteredPaths) {
    const blobEntry = baseBlobByPath.get(oldRepoRel ?? repoRel);
    const baseContent = blobEntry !== undefined ? baseContentsByOid.get(blobEntry.oid) : undefined;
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
      ...(baseContent !== undefined ? { baseContent } : {}),
      ...(headContent !== undefined ? { headContent } : {}),
    });
  }
  return { ok: true, files: changed };
}

/**
 * Collects changed `.ts`/`.tsx`/`.mts`/`.cts` files between `<baseRef>` and the working tree
 * (including untracked files) for structural code-surface analysis, supporting subdirectories.
 */
export function readChangedTsFiles(cwd: string, baseRef: string, genDir: string) {
  return readChangedTargetFiles(cwd, baseRef, genDir, 'ts');
}
