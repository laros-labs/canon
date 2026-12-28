import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseCanonConfig, type CanonConfig } from '../core/index.ts';
import { resolveMemberExtendsConfig } from './workspace-members.ts';

export interface GitStatusChange {
  readonly status: string;
  readonly oldRepoRel?: string;
  readonly repoRel: string;
}

export interface GitTreeBlobEntry {
  readonly path: string;
  readonly oid: string;
  readonly size: number;
}

const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_BATCH_COUNT = 5000;
const MIN_GIT_BUFFER = 64 * 1024 * 1024;

/** Executes `git` in `cwd` with a raised 64 MiB stdout buffer to handle large spec trees. */
export function runGit(cwd: string, args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: MIN_GIT_BUFFER });
  if (proc.error) return { ok: false, stdout: '', stderr: proc.error.message };
  return { ok: proc.status === 0, stdout: proc.stdout ?? '', stderr: (proc.stderr ?? '').trim() };
}

/** Lists all blob entries in `<ref>`'s tree using a single `git ls-tree -r -z -l` call. */
export function listGitTreeBlobs(
  repoRoot: string,
  ref: string,
): { readonly ok: true; readonly entries: readonly GitTreeBlobEntry[] } | { readonly ok: false; readonly error: string } {
  const tree = runGit(repoRoot, ['ls-tree', '-r', '-z', '-l', ref]);
  if (!tree.ok) {
    return { ok: false, error: tree.stderr || `git ls-tree failed for ref "${ref}".` };
  }
  const entries: GitTreeBlobEntry[] = [];
  for (const rec of tree.stdout.split('\0')) {
    if (rec.length === 0) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx === -1) continue;
    const parts = rec.slice(0, tabIdx).trim().split(/\s+/);
    const type = parts[1];
    const oid = parts[2];
    const rawSize = parts[3];
    if (type !== 'blob' || oid === undefined) continue;
    const size = rawSize !== undefined ? Number(rawSize) : 0;
    entries.push({ path: rec.slice(tabIdx + 1), oid, size: Number.isFinite(size) && size >= 0 ? size : 0 });
  }
  return { ok: true, entries };
}

/** Reads arbitrary numbers of Git blobs in chunked `git cat-file --batch` calls using exact byte offsets. */
export function readGitBlobsBatch(
  repoRoot: string,
  entries: readonly GitTreeBlobEntry[],
): { readonly ok: true; readonly byOid: ReadonlyMap<string, string> } | { readonly ok: false; readonly error: string } {
  const uniqueByOid = new Map<string, number>();
  for (const e of entries) {
    if (!uniqueByOid.has(e.oid)) uniqueByOid.set(e.oid, e.size);
  }
  const items = [...uniqueByOid.entries()].map(([oid, size]) => ({ oid, size }));
  const byOid = new Map<string, string>();

  let idx = 0;
  while (idx < items.length) {
    const batch: { readonly oid: string; readonly size: number }[] = [];
    let batchBytes = 0;
    while (idx < items.length) {
      const next = items[idx]!;
      if (batch.length > 0 && (batchBytes + next.size > MAX_BATCH_BYTES || batch.length >= MAX_BATCH_COUNT)) {
        break;
      }
      batch.push(next);
      batchBytes += next.size;
      idx++;
    }
    const input = `${batch.map(b => b.oid).join('\n')}\n`;
    const maxBuffer = Math.max(MIN_GIT_BUFFER, batchBytes + batch.length * 128 + 16 * 1024 * 1024);
    const proc = spawnSync('git', ['cat-file', '--batch'], { cwd: repoRoot, input, maxBuffer });
    if (proc.error) {
      return { ok: false, error: proc.error.message };
    }
    if (proc.status !== 0) {
      const stderr = Buffer.isBuffer(proc.stderr) ? proc.stderr.toString('utf8').trim() : String(proc.stderr ?? '').trim();
      return { ok: false, error: stderr || `git cat-file --batch exited with status ${proc.status ?? 'unknown'}.` };
    }
    const buf = Buffer.isBuffer(proc.stdout) ? proc.stdout : Buffer.from(proc.stdout ?? '');
    let offset = 0;
    for (const item of batch) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        return { ok: false, error: `Truncated git cat-file header for object "${item.oid}".` };
      }
      const header = buf.subarray(offset, nlIdx).toString('utf8');
      offset = nlIdx + 1;
      if (header.endsWith(' missing')) {
        return { ok: false, error: `Missing git object "${item.oid}".` };
      }
      const parts = header.split(' ');
      const byteLen = Number(parts[2]);
      if (parts.length < 3 || !Number.isInteger(byteLen) || byteLen < 0) {
        return { ok: false, error: `Malformed git cat-file header "${header}".` };
      }
      if (offset + byteLen + 1 > buf.length) {
        return { ok: false, error: `Truncated git object "${item.oid}" (expected ${byteLen} bytes).` };
      }
      byOid.set(item.oid, buf.subarray(offset, offset + byteLen).toString('utf8'));
      offset += byteLen + 1;
    }
  }
  return { ok: true, byOid };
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

/** Reads `<configFileName>` from git revision `<ref>` when present, or returns `fallbackConfig`. */
export function readGitCanonConfig(
  repoRoot: string,
  repoRelConfig: string,
  ref: string,
  fallbackConfig: CanonConfig,
): { readonly ok: true; readonly config: CanonConfig; readonly missing?: true } | { readonly ok: false; readonly error: string } {
  const tree = runGit(repoRoot, ['ls-tree', '-z', '--name-only', ref, repoRelConfig]);
  if (!tree.ok) return { ok: false, error: `Failed to inspect git ref "${ref}": ${tree.stderr}` };
  if (tree.stdout.trim().length === 0) return { ok: true, config: fallbackConfig, missing: true };
  const show = runGit(repoRoot, ['show', `${ref}:${repoRelConfig}`]);
  if (!show.ok) return { ok: false, error: `Failed to read "${repoRelConfig}" at "${ref}": ${show.stderr}` };
  try {
    const parsed = parseCanonConfig(show.stdout);
    const extRes = resolveMemberExtendsConfig(resolve(repoRoot, repoRelConfig), show.stdout, parsed);
    if (!extRes.ok) {
      return { ok: false, error: `Invalid "${repoRelConfig}" at "${ref}": ${extRes.error}` };
    }
    return { ok: true, config: extRes.config };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Invalid "${repoRelConfig}" at "${ref}": ${msg}` };
  }
}
