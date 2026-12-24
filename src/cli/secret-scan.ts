/**
 * Workspace secret scanning via `@laros/celo/ci` for `canon check`.
 *
 * Uses `lstatSync` and `forbiddenName` before any binary/oversized/symlink skip
 * so forbidden files (`.p12`, `.age`, `.env`, dangling symlinks) are never
 * silently dropped. Never stores raw secret contents in diagnostics or `contents`.
 */

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix as pathPosix } from 'node:path';
import type { CeloCiConfig, CeloCiFileInput, CeloCiFinding, CeloCiResult } from '@laros/celo/ci';
import { mapCeloFindingToDiagnostic, toCeloCiConfig, type Diagnostic, type HygieneConfig } from '../core/index.ts';
import { runGit } from './git-batch.ts';

/** Runtime subset of `@laros/celo/ci` needed by workspace secret scanning. */
export interface CeloCiModule {
  readonly forbiddenName: (file: string) => string | undefined;
  readonly scanFiles: (files: readonly CeloCiFileInput[], config?: CeloCiConfig) => CeloCiResult;
  readonly scanUnifiedDiff: (diffText: string, config?: CeloCiConfig) => CeloCiResult;
}

const MAX_SCAN_BYTES = 2_000_000;
const BINARY_PROBE_BYTES = 8_000;
const WALK_SKIP_DIRS = new Set(['.git', 'node_modules', '.canon']);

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
  const gitCheck = runGit(workspaceRoot, ['ls-files', '-co', '--exclude-standard', '-z']);
  if (gitCheck.ok) {
    return [
      ...new Set(
        gitCheck.stdout
          .split('\0')
          .map(p => p.replaceAll('\\', '/'))
          .filter(p => p.length > 0 && !p.startsWith('.canon/')),
      ),
    ].sort((a, b) => a.localeCompare(b));
  }
  return collectFallbackPaths(workspaceRoot);
}

function buildScanInputs(
  workspaceRoot: string,
  relPaths: readonly string[],
  celo: CeloCiModule,
  options?: { readonly forbiddenOnly?: boolean },
): CeloCiFileInput[] {
  const inputs: CeloCiFileInput[] = [];
  for (const relPath of relPaths) {
    const absPath = join(workspaceRoot, relPath);
    let st;
    try {
      st = lstatSync(absPath);
    } catch {
      // Skip deleted tracked files or vanished entries.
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
    inputs.push({ path: relPath, content: buf.toString('utf8') });
  }
  return inputs;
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
  const diffRes = runGit(workspaceRoot, ['diff', '--unified=0', '--no-color', baseRef]);
  if (!diffRes.ok) {
    return { ok: false, error: diffRes.stderr.trim() || `git diff failed for ref "${baseRef}"` };
  }
  const trackedRes = runGit(workspaceRoot, ['diff', '--name-only', '--diff-filter=AM', '-z', baseRef]);
  if (!trackedRes.ok) {
    return { ok: false, error: trackedRes.stderr.trim() || `git diff --name-only failed for ref "${baseRef}"` };
  }
  const untrackedRes = runGit(workspaceRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!untrackedRes.ok) {
    return { ok: false, error: untrackedRes.stderr.trim() || 'git ls-files failed' };
  }
  const modifiedPaths = trackedRes.stdout
    .split('\0')
    .map(p => p.replaceAll('\\', '/'))
    .filter(p => p.length > 0 && !p.startsWith('.canon/'));
  const untrackedPaths = untrackedRes.stdout
    .split('\0')
    .map(p => p.replaceAll('\\', '/'))
    .filter(p => p.length > 0 && !p.startsWith('.canon/'));

  const diffFindings = celo.scanUnifiedDiff(diffRes.stdout, celoConfig).findings;
  const forbiddenTrackedInputs = buildScanInputs(workspaceRoot, modifiedPaths, celo, { forbiddenOnly: true });
  const untrackedInputs = buildScanInputs(workspaceRoot, untrackedPaths, celo);
  const fileFindings = celo.scanFiles([...forbiddenTrackedInputs, ...untrackedInputs], celoConfig).findings;
  return { ok: true, findings: dedupeFindings([...diffFindings, ...fileFindings]) };
}

export type WorkspaceSecretScanResult =
  { readonly ok: true; readonly diagnostics: readonly Diagnostic[] } | { readonly ok: false; readonly error: string };

function formatSecretScanError(err: unknown): string {
  if (err instanceof Error && err.name === 'CredentialRulesInvalid') {
    return `@laros/celo failed to compile credential rules (${err.message}). Secret scanning via hygiene.scan_secrets requires Node 24+ or Bun (ES2025 RegExp modifiers).`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** Synchronous workspace secret scan using a caller-supplied `@laros/celo/ci` module. */
export function runWorkspaceSecretScanWithCelo(
  params: { readonly workspaceRoot: string; readonly hygiene: HygieneConfig; readonly changedBaseRef?: string },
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
      const candidates = collectCandidatePaths(params.workspaceRoot);
      const inputs = buildScanInputs(params.workspaceRoot, candidates, celo);
      findings = celo.scanFiles(inputs, celoConfig).findings;
    }
    return { ok: true, diagnostics: findings.map(mapCeloFindingToDiagnostic) };
  } catch (err) {
    return { ok: false, error: formatSecretScanError(err) };
  }
}

/**
 * Runs workspace secret scanning when `hygiene.scan_secrets === true`.
 * Lazily imports `@laros/celo/ci` so disabled workspaces pay zero startup or dependency overhead.
 */
export async function runWorkspaceSecretScan(params: {
  readonly workspaceRoot: string;
  readonly hygiene: HygieneConfig;
  readonly changedBaseRef?: string;
}): Promise<WorkspaceSecretScanResult> {
  if (!params.hygiene.scan_secrets) {
    return { ok: true, diagnostics: [] };
  }
  try {
    const celo = await import('@laros/celo/ci');
    return runWorkspaceSecretScanWithCelo(params, celo);
  } catch (err) {
    return { ok: false, error: formatSecretScanError(err) };
  }
}
