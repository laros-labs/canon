/**
 * Shared `[codegen]` validation helpers, regexes, and default suffix constants.
 *
 * Pure module (zero `node:` / `bun:` / `typescript` imports).
 */

import { asTable, readTomlScalar } from './config-sections.ts';
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlTable, type TomlValue } from './toml.ts';

export type TsAppSplitKind = 'types' | 'rules' | 'transitions' | 'machine';

export const DEFAULT_TS_APP_SPLITS: readonly TsAppSplitKind[] = Object.freeze(['types', 'rules', 'transitions', 'machine']);
export const DEFAULT_TS_APP_FILE_SUFFIX = '.canon.ts';
export const DEFAULT_TS_ZOD_PUB_ONLY = true;
export const DEFAULT_TS_ZOD_FILE_SUFFIX = '.zod.canon.ts';
export const DEFAULT_PY_APP_FILE_SUFFIX = '_contract.py';
export const DEFAULT_PY_PYDANTIC_PUB_ONLY = true;
export const DEFAULT_PY_PYDANTIC_FILE_SUFFIX = '_pydantic_canon.py';
export const DEFAULT_TS_STORE_PUB_ONLY = true;
export const DEFAULT_TS_STORE_FILE_SUFFIX = '.store.canon.ts';
export const DEFAULT_TS_STORE_DECIMAL_RUNTIME = 'builtin' as const;
export const DEFAULT_PY_STORE_PUB_ONLY = true;
export const DEFAULT_PY_STORE_FILE_SUFFIX = '_store_canon.py';
export const DEFAULT_TS_ADAPTER_PUB_ONLY = false;
export const DEFAULT_TS_ADAPTER_FILE_SUFFIX = '.adapter.canon.ts';
export const DEFAULT_PY_ADAPTER_PUB_ONLY = false;
export const DEFAULT_PY_ADAPTER_FILE_SUFFIX = '_adapter_canon.py';
export const DEFAULT_RS_FILE_SUFFIX = '.canon.rs';
export const DEFAULT_RS_SERDE_FILE_SUFFIX = '.serde.canon.rs';
export const DEFAULT_RS_STORE_FILE_SUFFIX = '.store.canon.rs';
export const DEFAULT_RS_ADAPTER_FILE_SUFFIX = '.adapter.canon.rs';
export const DEFAULT_RS_ORACLE_FILE_SUFFIX = '.oracle.canon.rs';

export const TS_FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|mts|cts|tsx)$/;
export const PY_FILE_SUFFIX_RE = /^[A-Za-z0-9_]+\.py$/;
export const RS_FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.rs$/;

/** Validates a non-empty relative directory path without `..`, drive letters, or NUL bytes. */
export function validateSafeRelDir(raw: string, keyPath: string): string {
  const trimmed = raw.trim();
  const clean = toPosixPath(trimmed).replace(/\/+$/, '');
  if (trimmed.length === 0 || raw.includes('\0') || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
    throw new CanonConfigError(`Invalid "${keyPath}": expected a non-empty relative path.`);
  }
  const segs = clean.split('/').filter(s => s.length > 0 && s !== '.');
  if (segs.length === 0) {
    throw new CanonConfigError(`Invalid "${keyPath}": expected a non-empty subdirectory path.`);
  }
  if (segs.includes('..')) {
    throw new CanonConfigError(`Invalid "${keyPath}": relative path cannot contain "..".`);
  }
  return segs.join('/');
}

/** Trims, rejects empties, and deduplicates string arrays while preserving order. */
export function dedupeTrimmedStrings(vals: readonly string[], keyPath: string): string[] {
  const out: string[] = [];
  for (const v of vals) {
    const t = v.trim();
    if (t.length === 0) throw new CanonConfigError(`Expected non-empty entry in "${keyPath}".`);
    if (!out.includes(t)) out.push(t);
  }
  return out;
}

/** Parses a TOML table mapping area names to safe relative output directories. */
export function parseAreasTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, dirVal] of Object.entries(table)) {
    if (typeof dirVal !== 'string') {
      throw new CanonConfigError(`Expected "${keyPath}.${areaName}" to be a string.`);
    }
    out[areaName] = validateSafeRelDir(dirVal, `${keyPath}.${areaName}`);
  }
  return out;
}

/** Parses a TOML table mapping area names to non-empty module import prefixes. */
export function parseImportsTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, specVal] of Object.entries(table)) {
    if (typeof specVal !== 'string' || specVal.trim().length === 0) {
      throw new CanonConfigError(`Expected "${keyPath}.${areaName}" to be a non-empty string.`);
    }
    out[areaName] = specVal.trim().replace(/\/+$/, '');
  }
  return out;
}

/** Parses a TOML table mapping enum names to explicit prefix strings to strip. */
export function parseEnumPrefixesTable(raw: TomlValue | undefined, keyPath: string): Record<string, string> {
  const table = asTable(raw, keyPath);
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [enumName, prefVal] of Object.entries(table)) {
    if (typeof prefVal !== 'string') {
      throw new CanonConfigError(`Expected "${keyPath}.${enumName}" to be a string.`);
    }
    out[enumName] = prefVal;
  }
  return out;
}

/** Parses an optional string option restricted to a closed tuple of literal values. */
export function parseEnumOption<T extends string>(table: TomlTable, section: string, key: string, allowed: readonly T[]): T | undefined {
  const raw = readTomlScalar(table[key], `${section}.${key}`, 'opt_string');
  if (raw === undefined) return undefined;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  const expected = allowed.map(v => `"${v}"`).join(', ');
  throw new CanonConfigError(`Invalid "${section}.${key} = ${JSON.stringify(raw)}": expected one of ${expected}.`);
}

/** Parses an optional multi-segment target file suffix validated against `re`. */
export function parseTargetSuffix(
  raw: TomlValue | undefined,
  keyPath: string,
  re: RegExp,
  kindLabel: string,
  example: string,
  rejectDoubleDot = false,
): string | undefined {
  const str = readTomlScalar(raw, keyPath, 'opt_string');
  if (str === undefined) return undefined;
  const trimmed = str.trim();
  if (trimmed.length === 0 || (rejectDoubleDot && trimmed.includes('..')) || !re.test(trimmed)) {
    throw new CanonConfigError(`Invalid "${keyPath} = ${JSON.stringify(str)}": expected a ${kindLabel} such as ${example}.`);
  }
  return trimmed;
}

/** Parses an optional TypeScript multi-segment file suffix (e.g. `.gen.ts`, `.zod.canon.ts`). */
export function parseTsSuffix(raw: TomlValue | undefined, keyPath: string, example: string): string | undefined {
  return parseTargetSuffix(raw, keyPath, TS_FILE_SUFFIX_RE, 'multi-segment extension', example, true);
}

/** Parses an optional Python file suffix (e.g. `_pydantic_canon.py`). */
export function parsePySuffix(raw: TomlValue | undefined, keyPath: string, example: string): string | undefined {
  return parseTargetSuffix(raw, keyPath, PY_FILE_SUFFIX_RE, 'Python suffix', example);
}

/** Parses an optional Rust multi-segment file suffix (e.g. `.canon.rs`, `.serde.canon.rs`). */
export function parseRsSuffix(raw: TomlValue | undefined, keyPath: string, example: string): string | undefined {
  return parseTargetSuffix(raw, keyPath, RS_FILE_SUFFIX_RE, 'Rust suffix', example, true);
}

/** Parses a non-empty list of safe relative directory paths, deduplicated in order. */
export function parseRelDirList(raw: TomlValue | undefined, keyPath: string): string[] {
  if (raw === undefined) return [];
  const rawArr = Array.isArray(raw) ? raw : undefined;
  if (rawArr === undefined) {
    throw new CanonConfigError(`Expected "${keyPath}" to be an array of strings.`);
  }
  const out: string[] = [];
  for (const item of rawArr) {
    if (typeof item !== 'string') {
      throw new CanonConfigError(`Expected "${keyPath}" entries to be strings.`);
    }
    const clean = validateSafeRelDir(item, keyPath);
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}
