/**
 * Workspace secret scanning via `@laros/celo/ci` for `canon check`.
 *
 * Uses `lstatSync` and `forbiddenName` before any binary/oversized/symlink skip
 * so forbidden files (`.p12`, `.age`, `.env`, dangling symlinks) are never
 * silently dropped. Never stores raw secret contents in diagnostics or `contents`.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix as pathPosix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CeloCiConfig, CeloCiFileInput, CeloCiFinding, CeloCiResult } from '@laros/celo/ci';
import { mapCeloFindingToDiagnostic, toCeloCiConfig, VERSION, type Diagnostic, type HygieneConfig } from '../core/index.ts';
import { runGit } from './git-batch.ts';
import { isInsideNestedCanonWorkspace } from './workspace.ts';

/** Runtime subset of `@laros/celo/ci` needed by workspace secret scanning. */
export interface CeloCiModule {
  readonly forbiddenName: (file: string) => string | undefined;
  readonly scanFiles: (files: readonly CeloCiFileInput[], config?: CeloCiConfig) => CeloCiResult;
  readonly scanUnifiedDiff: (diffText: string, config?: CeloCiConfig) => CeloCiResult;
}

const MAX_SCAN_BYTES = 2_000_000;
const BINARY_PROBE_BYTES = 8_000;
const WALK_SKIP_DIRS = new Set(['.git', 'node_modules', '.canon']);

interface SecretScanCacheFile {
  readonly version: 1;
  readonly configHash: string;
  readonly cleanFiles: Record<string, string>;
}

let cachedCeloVersion: string | undefined;

function getCeloPackageVersion(): string {
  if (cachedCeloVersion !== undefined) return cachedCeloVersion;
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('@laros/celo/package.json');
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    cachedCeloVersion = typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    cachedCeloVersion = 'unknown';
  }
  return cachedCeloVersion;
}

function secretScanCachePath(workspaceRoot: string): string {
  return join(workspaceRoot, '.canon', 'cache', 'secret-scan-v1.json');
}

function computeSecretConfigHash(celoConfig: CeloCiConfig, celoVersion: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ canonVersion: VERSION, celoVersion, celoConfig }))
    .digest('hex');
}

function loadSecretScanCache(workspaceRoot: string, expectedConfigHash: string): Record<string, string> | null {
  const path = secretScanCachePath(workspaceRoot);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SecretScanCacheFile>;
    if (
      raw?.version !== 1 ||
      raw.configHash !== expectedConfigHash ||
      typeof raw.cleanFiles !== 'object' ||
      raw.cleanFiles === null ||
      Array.isArray(raw.cleanFiles)
    ) {
      return null;
    }
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.cleanFiles)) {
      if (typeof v === 'string') clean[k] = v;
    }
    return clean;
  } catch {
    return null;
  }
}

function saveSecretScanCache(workspaceRoot: string, configHash: string, cleanFiles: Record<string, string>): void {
  const path = secretScanCachePath(workspaceRoot);
  const tmpPath = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(join(workspaceRoot, '.canon', 'cache'), { recursive: true });
    const payload: SecretScanCacheFile = { version: 1, configHash, cleanFiles };
    writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
    renameSync(tmpPath, path);
  } catch {
    // Best-effort cache write; ignore read-only workspaces.
  }
}

function hasNulByte(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_PROBE_BYTES);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function collectFallbackPaths(root: string): string[] {
  const out: string[] = [];
  const walk = (absDir: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && WALK_SKIP_DIRS.has(entry.name)) continue;
      const abs = join(absDir, entry.name);
      const rel = relDir === '' ? entry.name : pathPosix.join(relDir, entry.name);
      if (entry.isSymbolicLink()) {
        out.push(rel);
      } else if (entry.isDirectory()) {
        if (existsSync(join(abs, 'canon.toml'))) continue;
        walk(abs, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out;
}

function collectCandidatePaths(workspaceRoot: string): string[] {
  const gitCheck = runGit(workspaceRoot, ['ls-files', '-co', '--exclude-standard', '-z', '--', '.']);
  if (gitCheck.ok) {
    return [
      ...new Set(
        gitCheck.stdout
          .split('\0')
          .map(p => p.replaceAll('\\', '/'))
          .filter(p => p.length > 0 && !p.startsWith('.canon/') && !isInsideNestedCanonWorkspace(join(workspaceRoot, p), workspaceRoot)),
      ),
    ].sort((a, b) => a.localeCompare(b));
  }
  return collectFallbackPaths(workspaceRoot);
}

interface BuiltScanInputs {
  readonly inputs: CeloCiFileInput[];
  readonly scannedDigests: Map<string, string>;
  readonly preservedClean: Record<string, string>;
}

function buildScanInputs(
  workspaceRoot: string,
  relPaths: readonly string[],
  celo: CeloCiModule,
  options?: { readonly forbiddenOnly?: boolean; readonly cachedClean?: Readonly<Record<string, string>> },
): BuiltScanInputs {
  const inputs: CeloCiFileInput[] = [];
  const scannedDigests = new Map<string, string>();
  const preservedClean: Record<string, string> = {};
  const cachedClean = options?.cachedClean;

  for (const relPath of relPaths) {
    const absPath = join(workspaceRoot, relPath);
    let st;
    try {
      st = lstatSync(absPath);
    } catch {
      continue;
    }
    const isForbidden = celo.forbiddenName(relPath) !== undefined;
    // Check forbidden filenames before skipping symlinks, non-files, oversized files, or binaries.
    if (st.isSymbolicLink() || !st.isFile()) {
      if (isForbidden) inputs.push({ path: relPath, content: '' });
      continue;
    }
    if (options?.forbiddenOnly === true) {
      if (isForbidden) inputs.push({ path: relPath, content: '' });
      continue;
    }
    if (st.size > MAX_SCAN_BYTES) {
      if (isForbidden) inputs.push({ path: relPath, content: '' });
      continue;
    }
    let buf: Buffer;
    try {
      buf = readFileSync(absPath);
    } catch {
      if (isForbidden) inputs.push({ path: relPath, content: '' });
      continue;
    }
    if (hasNulByte(buf)) {
      if (isForbidden) inputs.push({ path: relPath, content: '' });
      continue;
    }
    if (!isForbidden && cachedClean !== undefined) {
      const digest = createHash('sha256').update(buf).digest('hex');
      if (cachedClean[relPath] === digest) {
        preservedClean[relPath] = digest;
        continue;
      }
      scannedDigests.set(relPath, digest);
    }
    inputs.push({ path: relPath, content: buf.toString('utf8') });
  }
  return { inputs, scannedDigests, preservedClean };
}

function dedupeFindings(findings: readonly CeloCiFinding[]): CeloCiFinding[] {
  const seen = new Set<string>();
  const out: CeloCiFinding[] = [];
  for (const f of findings) {
    const key = `${f.file}\0${f.line}\0${f.ruleId}\0${f.fingerprint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  return out;
}

function runDiffSecretScan(
  workspaceRoot: string,
  celoConfig: CeloCiConfig,
  baseRef: string,
  celo: CeloCiModule,
): { readonly ok: true; readonly findings: CeloCiFinding[] } | { readonly ok: false; readonly error: string } {
  const diffRes = runGit(workspaceRoot, ['diff', '--unified=0', '--no-color', '--relative', baseRef, '--', '.']);
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.stderr.trim() || `git diff failed for ref "${baseRef}"` };
  }
  const trackedRes = runGit(workspaceRoot, ['diff', '--name-only', '--diff-filter=AM', '--relative', '-z', baseRef, '--', '.']);
  if (!trackedRes.ok) {
    return { ok: false, error: trackedRes.stderr.trim() || `git diff --name-only failed for ref "${baseRef}"` };
  }
  const untrackedRes = runGit(workspaceRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']);
  if (!untrackedRes.ok) {
    return { ok: false, error: untrackedRes.stderr.trim() || 'git ls-files failed' };
  }
  const inScope = (p: string): boolean =>
    p.length > 0 && !p.startsWith('.canon/') && !isInsideNestedCanonWorkspace(join(workspaceRoot, p), workspaceRoot);
  const modifiedPaths = trackedRes.stdout
    .split('\0')
    .map(p => p.replaceAll('\\', '/'))
    .filter(inScope);
  const untrackedPaths = untrackedRes.stdout
    .split('\0')
    .map(p => p.replaceAll('\\', '/'))
    .filter(inScope);

  const diffFindings = celo
    .scanUnifiedDiff(diffRes.stdout, celoConfig)
    .findings.filter(f => !isInsideNestedCanonWorkspace(join(workspaceRoot, f.file), workspaceRoot));
  const forbiddenTrackedInputs = buildScanInputs(workspaceRoot, modifiedPaths, celo, { forbiddenOnly: true }).inputs;
  const untrackedInputs = buildScanInputs(workspaceRoot, untrackedPaths, celo).inputs;
  const fileFindings = celo.scanFiles([...forbiddenTrackedInputs, ...untrackedInputs], celoConfig).findings;
  return { ok: true, findings: dedupeFindings([...diffFindings, ...fileFindings]) };
}

export type WorkspaceSecretScanResult =
  { readonly ok: true; readonly diagnostics: readonly Diagnostic[] } | { readonly ok: false; readonly error: string };

/** Formats `@laros/celo` runtime/syntax failures with actionable Node 24+ guidance when applicable. */
export function formatSecretScanError(err: unknown): string {
  if (err instanceof Error) {
    const isRegExpModifierSyntax =
      err.name === 'CredentialRulesInvalid' ||
      ((err instanceof SyntaxError || err.name === 'SyntaxError') &&
        /regular expression|regexp|invalid group|invalid flags/i.test(err.message));
    if (isRegExpModifierSyntax) {
      const nodeVer = typeof process !== 'undefined' && process.versions?.node ? ` (current Node: v${process.versions.node})` : '';
      return `@laros/celo failed to compile credential rules (${err.message}). Secret scanning via hygiene.scan_secrets requires Node 24+ or Bun (ES2025 RegExp modifiers); upgrade Node.js to >=24.0.0${nodeVer}.`;
    }
    return err.message;
  }
  return String(err);
}

/** Synchronous workspace secret scan using a caller-supplied `@laros/celo/ci` module. */
export function runWorkspaceSecretScanWithCelo(
  params: {
    readonly workspaceRoot: string;
    readonly hygiene: HygieneConfig;
    readonly changedBaseRef?: string;
    readonly noCache?: boolean;
    readonly celoVersion?: string;
  },
  celo: CeloCiModule,
): WorkspaceSecretScanResult {
  if (!params.hygiene.scan_secrets) {
    return { ok: true, diagnostics: [] };
  }
  try {
    const celoConfig = toCeloCiConfig(params.hygiene);
    let findings: CeloCiFinding[];
    if (params.changedBaseRef !== undefined) {
      const diffScan = runDiffSecretScan(params.workspaceRoot, celoConfig, params.changedBaseRef, celo);
      if (!diffScan.ok) return diffScan;
      findings = diffScan.findings;
    } else {
      const useCache = params.noCache !== true;
      const celoVer = params.celoVersion ?? getCeloPackageVersion();
      const configHash = useCache ? computeSecretConfigHash(celoConfig, celoVer) : '';
      const loadedClean = useCache ? loadSecretScanCache(params.workspaceRoot, configHash) : null;
      const candidates = collectCandidatePaths(params.workspaceRoot);
      const built = buildScanInputs(params.workspaceRoot, candidates, celo, useCache ? { cachedClean: loadedClean ?? {} } : undefined);
      findings = built.inputs.length > 0 ? celo.scanFiles(built.inputs, celoConfig).findings : [];
      if (useCache) {
        const dirtyFiles = new Set(findings.map(f => f.file.replaceAll('\\', '/')));
        const nextClean: Record<string, string> = { ...built.preservedClean };
        for (const [relPath, digest] of built.scannedDigests) {
          if (!dirtyFiles.has(relPath) && celo.forbiddenName(relPath) === undefined) {
            nextClean[relPath] = digest;
          }
        }
        const changed =
          loadedClean === null ||
          Object.keys(nextClean).length !== Object.keys(loadedClean).length ||
          Object.entries(nextClean).some(([k, v]) => loadedClean[k] !== v);
        if (changed) saveSecretScanCache(params.workspaceRoot, configHash, nextClean);
      }
    }
    return { ok: true, diagnostics: findings.map(mapCeloFindingToDiagnostic) };
  } catch (err) {
    return { ok: false, error: formatSecretScanError(err) };
  }
}

function findCeloPackageJson(startDir: string): string | undefined {
  let dir = resolve(startDir);
  while (true) {
    const candidate = join(dir, 'node_modules', '@laros', 'celo', 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  try {
    return createRequire(join(startDir, 'package.json')).resolve('@laros/celo/package.json');
  } catch {
    return undefined;
  }
}

/**
 * Loads `@laros/celo/ci` with graceful fallback for unbuilt Bun workspace monorepos
 * running the Node-shebang `dist/cli/bin.js` CLI.
 */
export async function loadCeloCiModule(workspaceRoot: string): Promise<CeloCiModule> {
  const pkgPath = findCeloPackageJson(workspaceRoot);
  if (pkgPath !== undefined) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        exports?: Record<string, string | { default?: string; bun?: string }>;
      };
      const ciExport = pkg.exports?.['./ci'];
      const pkgDir = dirname(pkgPath);
      const defaultRel = typeof ciExport === 'string' ? ciExport : ciExport?.default;
      if (typeof defaultRel === 'string') {
        const defaultPath = resolve(pkgDir, defaultRel);
        if (existsSync(defaultPath)) {
          return (await import(pathToFileURL(defaultPath).href)) as CeloCiModule;
        }
      }
      const bunRel = typeof ciExport === 'object' && ciExport !== null ? ciExport.bun : undefined;
      if (typeof bunRel === 'string') {
        const tsPath = resolve(pkgDir, bunRel);
        if (existsSync(tsPath)) {
          try {
            return (await import(pathToFileURL(tsPath).href)) as CeloCiModule;
          } catch {
            // Fall through to bundled or bare specifier fallback.
          }
        }
      }
    } catch {
      // Fall through to bundled or bare specifier fallback.
    }
  }
  const bundleUrl = new URL('./celo-ci.bundle.js', import.meta.url);
  if (existsSync(bundleUrl)) {
    return (await import(bundleUrl.href)) as CeloCiModule;
  }
  return (await import('@laros/celo/ci')) as CeloCiModule;
}

/**
 * Runs workspace secret scanning when `hygiene.scan_secrets === true`.
 * Lazily imports `@laros/celo/ci` so disabled workspaces pay zero startup or dependency overhead.
 */
export async function runWorkspaceSecretScan(params: {
  readonly workspaceRoot: string;
  readonly hygiene: HygieneConfig;
  readonly changedBaseRef?: string;
  readonly noCache?: boolean;
}): Promise<WorkspaceSecretScanResult> {
  if (!params.hygiene.scan_secrets) {
    return { ok: true, diagnostics: [] };
  }
  try {
    const celo = await loadCeloCiModule(params.workspaceRoot);
    return runWorkspaceSecretScanWithCelo(params, celo);
  } catch (err) {
    return { ok: false, error: formatSecretScanError(err) };
  }
}
