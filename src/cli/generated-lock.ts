import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import {
  GENERATED_LOCK_REL_PATH,
  matchesFolderPrefix,
  parseGeneratedLock,
  resolveEmitterLockKey,
  serializeGeneratedLock,
  toPosixPath,
  updateGeneratedLock,
  type CanonEmitter,
  type EmittedFile,
  type EmitterKind,
} from '../core/index.ts';

import { depMutationInvalidatesConsumer } from './canon_cli.rules.canon.ts';
import type { DepDigestInput } from './dependencies.ts';

function normalizeLf(content: string): string {
  return content.replaceAll('\r\n', '\n');
}

/** Returns true when upstream dependency `.canon` spec or `[codec]` digests changed in a way that invalidates lock outputs. */
export function hasDependencyLockInvalidation(
  prev: readonly DepDigestInput[],
  next: readonly DepDigestInput[],
): boolean {
  const prevByPkg = new Map(prev.map(d => [d.canonicalPackageId, d]));
  const nextByPkg = new Map(next.map(d => [d.canonicalPackageId, d]));
  let specChanged = prevByPkg.size !== nextByPkg.size;
  let codecChanged = false;
  for (const [pkgId, n] of nextByPkg) {
    const p = prevByPkg.get(pkgId);
    if (p === undefined) {
      specChanged = true;
      continue;
    }
    if (p.codecDigest !== n.codecDigest) codecChanged = true;
    const pSpecs = p.specFileDigests.map(s => `${s.file}:${s.sha256}`).join('\n');
    const nSpecs = n.specFileDigests.map(s => `${s.file}:${s.sha256}`).join('\n');
    if (pSpecs !== nSpecs) specChanged = true;
  }
  return depMutationInvalidatesConsumer(specChanged, codecChanged, false);
}

/** Returns true when a `canon.lock.json` target key is feature-scoped (e.g. `ts:app,validator`, `js:validator`, `rust:store`). */
export function isFeatureScopedLockKey(key: string): boolean {
  return /^[a-z0-9_-]+:[a-z0-9_,+]+$/.test(key);
}

function sameFeatures(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function inferEmitterKindForLock(targetId: string): EmitterKind {
  if (targetId === 'markdown') return 'emitter_docs';
  if (targetId === 'json-schema') return 'emitter_schema';
  if (targetId === 'ts' || targetId === 'js' || targetId === 'python' || targetId === 'rust') return 'emitter_language';
  return 'emitter_custom';
}

/**
 * Resolves the `canon.lock.json` target key by delegating to Core `resolveEmitterLockKey`,
 * keeping default workspace runs unscoped (`ts`, `js`, `python`, `rust`) and scoping explicit overrides.
 */
export function resolveCodegenLockTargetKey(
  targetId: string,
  cliFeatures: readonly string[] | undefined,
  manifestFeatures: readonly string[] | undefined,
  usedExplicitOutDir: boolean,
  emitter?: Pick<CanonEmitter, 'id' | 'kind' | 'manifestKey' | 'features'>,
): string {
  const baseEmitter: Pick<CanonEmitter, 'id' | 'kind' | 'manifestKey'> = emitter ?? {
    id: targetId,
    kind: inferEmitterKindForLock(targetId),
  };
  if (
    !usedExplicitOutDir &&
    (cliFeatures === undefined || (manifestFeatures !== undefined && sameFeatures(cliFeatures, manifestFeatures)))
  ) {
    return resolveEmitterLockKey(baseEmitter, undefined);
  }
  const defaults = emitter?.features?.defaults ?? ['app'];
  const eff = cliFeatures ?? manifestFeatures ?? defaults;
  return resolveEmitterLockKey(baseEmitter, eff);
}

/** Computes the lowercase hex SHA-256 digest of LF-normalized UTF-8 file text. */
export function sha256Text(content: string): string {
  return createHash('sha256').update(normalizeLf(content), 'utf8').digest('hex');
}

/** Builds per-target relative-path -> SHA-256 maps for emitted files outside `projectGenDir`. */
export function buildTargetLockEntries(
  outputs: readonly { readonly targetId: string; readonly files: readonly EmittedFile[] }[],
  resolveFileOutPath: (targetId: string, relPath: string) => string,
  workspaceRoot: string,
  projectGenDir?: string,
): Record<string, Record<string, string>> {
  const genDir =
    projectGenDir !== undefined
      ? toPosixPath(projectGenDir.trim())
          .replace(/^(?:\.\/)+/, '')
          .replace(/\/+$/, '')
      : '';
  const out: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  for (const targetOut of outputs) {
    const targetFiles: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const file of targetOut.files) {
      const absOut = resolveFileOutPath(targetOut.targetId, file.path);
      const rel = toPosixPath(relative(workspaceRoot, absOut)).replace(/^(?:\.\/)+/, '');
      if (rel.length === 0 || rel === '..' || rel.startsWith('../')) continue;
      if (genDir.length > 0 && genDir !== '.' && matchesFolderPrefix(rel, genDir)) continue;
      targetFiles[rel] = sha256Text(file.content);
    }
    if (Object.keys(targetFiles).length > 0) out[targetOut.targetId] = targetFiles;
  }
  return out;
}

/** Updates `canon.lock.json` under `workspaceRoot` with regenerated target digests. */
export function writeGeneratedLockFile(
  workspaceRoot: string,
  updates: Readonly<Record<string, Readonly<Record<string, string>>>>,
  partial = false,
  pruneTargets: readonly string[] = [],
): string {
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  const existing = existsSync(lockPath) ? parseGeneratedLock(readFileSync(lockPath, 'utf8')) : null;
  const nextLock = updateGeneratedLock(existing, updates, partial, pruneTargets);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, serializeGeneratedLock(nextLock), 'utf8');
  return lockPath;
}

/** Checks `canon.lock.json` under `workspaceRoot` against `expected` target digests. */
export function checkGeneratedLockFile(
  workspaceRoot: string,
  expected: Readonly<Record<string, Readonly<Record<string, string>>>>,
  partial = false,
): readonly string[] {
  const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
  if (!existsSync(lockPath)) return [`missing: ${lockPath}`];
  const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
  if (parsed === null) return [`stale: ${lockPath}`];
  for (const [targetId, expFiles] of Object.entries(expected)) {
    const curFiles = parsed.targets[targetId];
    if (curFiles === undefined) return [`stale: ${lockPath}`];
    const expKeys = Object.keys(expFiles).sort();
    const curKeys = Object.keys(curFiles).sort();
    if (!partial && expKeys.length !== curKeys.length) return [`stale: ${lockPath}`];
    for (let i = 0; i < expKeys.length; i++) {
      const k = expKeys[i]!;
      if ((!partial && k !== curKeys[i]) || expFiles[k] !== curFiles[k]) {
        return [`stale: ${lockPath}`];
      }
    }
  }
  return [];
}

/** Verifies emitted files on disk and `canon.lock.json` digests during `canon codegen --check`. */
export function verifyCodegenOutputs(
  outputs: readonly { readonly targetId: string; readonly files: readonly EmittedFile[] }[],
  resolveFileOutPath: (targetId: string, relPath: string) => string,
  workspaceRoot: string | undefined,
  projectGenDir?: string,
  partial = false,
  resolveLockOutPath?: (targetId: string, relPath: string) => string,
): { readonly checked: number; readonly diffs: readonly string[] } {
  const diffs: string[] = [];
  let checked = 0;
  for (const targetOut of outputs) {
    for (const file of targetOut.files) {
      checked++;
      const outPath = resolveFileOutPath(targetOut.targetId, file.path);
      if (!existsSync(outPath)) diffs.push(`missing: ${outPath}`);
      else if (normalizeLf(readFileSync(outPath, 'utf8')) !== normalizeLf(file.content)) diffs.push(`stale: ${outPath}`);
    }
  }
  if (workspaceRoot !== undefined) {
    const lockResolver = resolveLockOutPath ?? resolveFileOutPath;
    const expectedLock = buildTargetLockEntries(outputs, lockResolver, workspaceRoot, projectGenDir);
    const emittedTargetIds = outputs.map(o => o.targetId);
    if (Object.keys(expectedLock).length > 0) {
      diffs.push(...checkGeneratedLockFile(workspaceRoot, expectedLock, partial));
    } else if (!partial) {
      const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
      if (existsSync(lockPath)) {
        const parsed = parseGeneratedLock(readFileSync(lockPath, 'utf8'));
        if (parsed === null || emittedTargetIds.some(id => parsed.targets[id] !== undefined)) {
          diffs.push(`stale: ${lockPath}`);
        }
      }
    }
  }
  return { checked, diffs };
}

/** Writes all emitted files and updates `canon.lock.json` when files outside `projectGenDir` are emitted or pruned. */
export function writeCodegenOutputs(
  outputs: readonly { readonly targetId: string; readonly files: readonly EmittedFile[] }[],
  resolveFileOutPath: (targetId: string, relPath: string) => string,
  workspaceRoot: string | undefined,
  projectGenDir?: string,
  partial = false,
  resolveLockOutPath?: (targetId: string, relPath: string) => string,
): readonly string[] {
  const written: string[] = [];
  for (const targetOut of outputs) {
    for (const file of targetOut.files) {
      const outPath = resolveFileOutPath(targetOut.targetId, file.path);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, file.content, 'utf8');
      written.push(outPath);
    }
  }
  if (workspaceRoot !== undefined) {
    const lockResolver = resolveLockOutPath ?? resolveFileOutPath;
    const expectedLock = buildTargetLockEntries(outputs, lockResolver, workspaceRoot, projectGenDir);
    const emittedTargetIds = outputs.map(o => o.targetId);
    const lockPath = join(workspaceRoot, GENERATED_LOCK_REL_PATH);
    const existing = !partial && existsSync(lockPath) ? parseGeneratedLock(readFileSync(lockPath, 'utf8')) : null;
    const hasPrune = existing !== null && emittedTargetIds.some(id => expectedLock[id] === undefined && existing.targets[id] !== undefined);
    if (Object.keys(expectedLock).length > 0 || hasPrune) {
      written.push(writeGeneratedLockFile(workspaceRoot, expectedLock, partial, partial ? [] : emittedTargetIds));
    }
  }
  return written;
}
