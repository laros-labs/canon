/**
 * Pure Core `[dependencies]` manifest configuration parser and validator.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` / `src/cli/` imports).
 */

import { validateDepManifestEntry } from './canon_core.rules.canon.ts';
import type { DepManifestEntryKind, DepManifestEntryVerdict } from './canon_core.types.canon.ts';
import { asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

/** Validated `[dependencies]` entry declared in a `canon.toml` manifest. */
export interface CanonDependencyEntry {
  readonly key: string;
  readonly kind: 'package' | 'path';
  readonly source: string;
  readonly versionReq?: string;
  readonly specsDir?: string;
  readonly declaredInDir?: string;
}

const ALLOWED_DEP_ENTRY_KEYS = new Set(['package', 'path', 'version', 'specs_dir']);
const FORBIDDEN_DEP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Returns `true` when `key` is empty, contains NUL, or risks prototype pollution. */
export function isForbiddenDepKey(key: string): boolean {
  const trimmed = key.trim();
  return trimmed.length === 0 || key.includes('\0') || FORBIDDEN_DEP_KEYS.has(key) || FORBIDDEN_DEP_KEYS.has(trimmed);
}

/** Returns `true` when `specsDir` is a safe non-empty relative path without `..` traversal or drive letters. */
export function isSafeDepSpecsDir(specsDir: string): boolean {
  const trimmed = specsDir.trim();
  if (trimmed.length === 0 || specsDir.includes('\0')) return false;
  const norm = trimmed.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) return false;
  const segments = norm.split('/');
  if (segments.includes('..')) return false;
  return true;
}

function normalizeSpecsDir(specsDir: string): string {
  const norm = specsDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return norm.length === 0 ? '.' : norm;
}

function unwrapDepEntryVerdict(
  key: string,
  verdict: DepManifestEntryVerdict,
  detail?: string,
): 'dep_entry_ok_package' | 'dep_entry_ok_path' {
  switch (verdict) {
    case 'dep_entry_ok_package':
    case 'dep_entry_ok_path':
      return verdict;
    case 'dep_entry_reject_ambiguous':
      throw new CanonConfigError(
        `Invalid "dependencies.${key}": specify either "package" or "path", not both.`,
      );
    case 'dep_entry_reject_missing_source':
      throw new CanonConfigError(
        detail ?? `Invalid "dependencies.${key}": dependency key and source ("package" or "path") must be non-empty.`,
      );
    case 'dep_entry_reject_specs_dir':
      throw new CanonConfigError(
        detail ??
          `Invalid "dependencies.${key}.specs_dir": expected a safe relative path without leading slash, Windows drive, or ".." traversal.`,
      );
  }
}

function assertVerdict(
  key: string,
  kind: DepManifestEntryKind,
  keyNonEmpty: boolean,
  detail?: string,
): 'dep_entry_ok_package' | 'dep_entry_ok_path' {
  return unwrapDepEntryVerdict(key, validateDepManifestEntry(kind, keyNonEmpty), detail);
}

/** Parses and validates `[dependencies]` from a `canon.toml` manifest document. */
export function parseDependenciesConfig(raw: TomlValue | undefined): Readonly<Record<string, CanonDependencyEntry>> {
  const out: Record<string, CanonDependencyEntry> = Object.create(null) as Record<string, CanonDependencyEntry>;
  if (raw === undefined) return out;
  const table = asTable(raw, 'dependencies');

  for (const key of Object.keys(table)) {
    const val = table[key];
    if (isForbiddenDepKey(key)) {
      const reason = FORBIDDEN_DEP_KEYS.has(key.trim())
        ? `Invalid dependency key ${JSON.stringify(key)} in "[dependencies]": prototype-pollution keys are forbidden.`
        : `Invalid dependency key ${JSON.stringify(key)} in "[dependencies]": key must be non-empty.`;
      assertVerdict(key, 'dep_entry_empty_source', false, reason);
    }

    if (typeof val === 'string') {
      const trimmed = val.trim();
      const entryKind: DepManifestEntryKind =
        trimmed.length === 0 || val.includes('\0') ? 'dep_entry_empty_source' : 'dep_entry_version_str';
      assertVerdict(
        key,
        entryKind,
        true,
        `Invalid "dependencies.${key}": version requirement string must be non-empty.`,
      );
      out[key] = { key, kind: 'package', source: key, versionReq: trimmed };
      continue;
    }

    const entryTable = asTable(val, `dependencies.${key}`);
    assertKnownKeys(entryTable, ALLOWED_DEP_ENTRY_KEYS, `dependencies.${key}`);

    const pkgRaw = readTomlScalar(entryTable.package, `dependencies.${key}.package`, 'opt_string');
    const pathRaw = readTomlScalar(entryTable.path, `dependencies.${key}.path`, 'opt_string');
    const versionRaw = readTomlScalar(entryTable.version, `dependencies.${key}.version`, 'opt_string');
    const specsDirRaw = readTomlScalar(entryTable.specs_dir, `dependencies.${key}.specs_dir`, 'opt_string');

    const hasPkg = pkgRaw !== undefined;
    const hasPath = pathRaw !== undefined;

    if (hasPkg && hasPath) {
      assertVerdict(key, 'dep_entry_both_pkg_and_path', true);
    }
    if (!hasPkg && !hasPath) {
      assertVerdict(
        key,
        'dep_entry_empty_source',
        true,
        `Invalid "dependencies.${key}": expected either "package = ..." or "path = ...".`,
      );
    }

    const sourceRaw = hasPkg ? pkgRaw! : pathRaw!;
    const sourceTrimmed = sourceRaw.trim();
    if (sourceTrimmed.length === 0 || sourceRaw.includes('\0')) {
      assertVerdict(
        key,
        'dep_entry_empty_source',
        true,
        `Invalid "dependencies.${key}.${hasPkg ? 'package' : 'path'}": source must be non-empty.`,
      );
    }

    let specsDir: string | undefined;
    if (specsDirRaw !== undefined) {
      if (!isSafeDepSpecsDir(specsDirRaw)) {
        assertVerdict(
          key,
          'dep_entry_bad_specs_dir',
          true,
          `Invalid "dependencies.${key}.specs_dir = ${JSON.stringify(specsDirRaw)}": expected a safe relative path without leading slash, Windows drive, or ".." traversal.`,
        );
      }
      specsDir = normalizeSpecsDir(specsDirRaw);
    }

    if (versionRaw !== undefined && (versionRaw.trim().length === 0 || versionRaw.includes('\0'))) {
      throw new CanonConfigError(`Invalid "dependencies.${key}.version": version requirement must be non-empty.`);
    }

    const verdict = assertVerdict(key, hasPkg ? 'dep_entry_package_table' : 'dep_entry_path_table', true);
    out[key] = {
      key,
      kind: verdict === 'dep_entry_ok_package' ? 'package' : 'path',
      source: sourceTrimmed,
      ...(versionRaw !== undefined ? { versionReq: versionRaw.trim() } : {}),
      ...(specsDir !== undefined ? { specsDir } : {}),
    };
  }

  return out;
}
