/**
 * Tamper-evident lockfile model (`canon.lock.json`) tracking generated outputs (`generated-lock.ts`).
 *
 * Pure module (zero `node:` / `bun:` imports).
 */

import { toPosixPath } from './paths.ts';

export const GENERATED_LOCK_REL_PATH = 'canon.lock.json';

export interface GeneratedLockFile {
  readonly version: 1;
  readonly targets: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/** Parses and validates `canon.lock.json`, returning `null` if invalid. */
export function parseGeneratedLock(raw: string): GeneratedLockFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1 || !isPlainRecord(parsed.targets)) {
    return null;
  }
  const targets: Record<string, Record<string, string>> = Object.create(null) as Record<string, Record<string, string>>;
  for (const [targetId, filesVal] of Object.entries(parsed.targets)) {
    if (!isPlainRecord(filesVal)) return null;
    const files: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [filePath, hashVal] of Object.entries(filesVal)) {
      if (typeof hashVal !== 'string' || hashVal.length === 0) return null;
      files[toPosixPath(filePath).replace(/^(?:\.\/)+/, '')] = hashVal;
    }
    targets[targetId] = files;
  }
  return { version: 1, targets };
}

function sortedTargetsRecord(
  targets: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  const sortedTargets = Object.create(null) as Record<string, Record<string, string>>;
  for (const targetId of Object.keys(targets).sort()) {
    const rawFiles = targets[targetId] ?? {};
    const sortedFiles = Object.create(null) as Record<string, string>;
    for (const filePath of Object.keys(rawFiles).sort()) {
      sortedFiles[filePath] = rawFiles[filePath]!;
    }
    sortedTargets[targetId] = sortedFiles;
  }
  return sortedTargets;
}

/** Serializes `canon.lock.json` deterministically with sorted keys and 2-space indentation. */
export function serializeGeneratedLock(lock: GeneratedLockFile): string {
  return `${JSON.stringify({ version: 1, targets: sortedTargetsRecord(lock.targets) }, null, 2)}\n`;
}

/** Merges updated target maps into an existing lockfile, replacing, merging, or pruning target entries. */
export function updateGeneratedLock(
  existing: GeneratedLockFile | null,
  updates: Readonly<Record<string, Readonly<Record<string, string>>>>,
  partial = false,
  pruneTargets: readonly string[] = [],
): GeneratedLockFile {
  const merged: Record<string, Readonly<Record<string, string>>> = Object.create(null) as Record<
    string,
    Readonly<Record<string, string>>
  >;
  if (existing !== null) {
    for (const [targetId, files] of Object.entries(existing.targets)) {
      merged[targetId] = files;
    }
  }
  for (const [targetId, files] of Object.entries(updates)) {
    merged[targetId] = partial && merged[targetId] !== undefined
      ? { ...merged[targetId], ...files }
      : files;
  }
  if (!partial) {
    for (const targetId of pruneTargets) {
      if (updates[targetId] === undefined) delete merged[targetId];
    }
  }
  return { version: 1, targets: sortedTargetsRecord(merged) };
}

/** Flattens all target entries into a normalized POSIX workspace path -> SHA-256 hash map. */
export function flattenGeneratedLock(lock: GeneratedLockFile | null): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (lock === null) return map;
  for (const files of Object.values(lock.targets)) {
    for (const [filePath, hash] of Object.entries(files)) {
      map.set(toPosixPath(filePath).replace(/^(?:\.\/)+/, ''), hash);
    }
  }
  return map;
}
