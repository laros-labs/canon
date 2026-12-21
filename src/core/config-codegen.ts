/**
 * Manifest `[codegen]` schema, validation, and naming helpers (`config-codegen.ts`).
 *
 * Pure module (zero `node:` / `bun:` imports).
 */

import { asStringArray, asTable, assertKnownKeys, readTomlScalar } from './config-sections.ts';
import { toPosixPath } from './paths.ts';
import { CanonConfigError, type TomlValue } from './toml.ts';

export type TsAppSplitKind = 'types' | 'rules' | 'transitions' | 'machine';
export type TsAppRuntimeMode = 'shared' | 'inline';
export type TsAppFunctionCase = 'snake' | 'camel';
export type TsAppExportMode = 'auto' | 'pub_only';
export type TsAppUnusedPubMode = 'off' | 'warn' | 'error';

export interface TsAppCodegenConfig {
  readonly out_dir?: string;
  readonly runtime?: TsAppRuntimeMode;
  readonly split?: readonly TsAppSplitKind[];
  readonly function_case?: TsAppFunctionCase;
  readonly file_suffix?: string;
  readonly exports?: TsAppExportMode;
  readonly caller_roots?: readonly string[];
  readonly unused_pub?: TsAppUnusedPubMode;
  readonly unused_pub_ignore_areas?: readonly string[];
  readonly runtime_roots: readonly string[];
  readonly areas: Readonly<Record<string, string>>;
  readonly imports: Readonly<Record<string, string>>;
  readonly int?: 'bigint' | 'number';
  readonly bigint_types?: readonly string[];
  readonly bigint_areas?: readonly string[];
  readonly enum_strip_prefix?: boolean;
  readonly enum_prefixes?: Readonly<Record<string, string>>;
}

export interface CodegenConfig {
  readonly ts_app?: TsAppCodegenConfig;
}

export const DEFAULT_CODEGEN_CONFIG: CodegenConfig = {};
export const DEFAULT_TS_APP_SPLITS: readonly TsAppSplitKind[] = ['types', 'rules', 'transitions', 'machine'];
export const DEFAULT_TS_APP_FILE_SUFFIX = '.gen.ts';

const ALLOWED_CODEGEN_KEYS = new Set(['ts_app']);
const ALLOWED_TS_APP_KEYS = new Set([
  'out_dir',
  'runtime',
  'split',
  'function_case',
  'file_suffix',
  'exports',
  'caller_roots',
  'unused_pub',
  'unused_pub_ignore_areas',
  'runtime_roots',
  'areas',
  'imports',
  'int',
  'bigint_types',
  'bigint_areas',
  'enum_strip_prefix',
  'enum_prefixes',
]);
const VALID_SPLIT_KINDS = new Set<TsAppSplitKind>(DEFAULT_TS_APP_SPLITS);
const FILE_SUFFIX_RE = /^\.[A-Za-z0-9_-][A-Za-z0-9._-]*\.(ts|mts|cts|tsx)$/;

function validateSafeRelDir(raw: string, keyPath: string): string {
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

/** Parses and validates the `[codegen]` table in `canon.toml`. */
export function parseManifestCodegenConfig(raw: TomlValue | undefined): CodegenConfig {
  if (raw === undefined) return DEFAULT_CODEGEN_CONFIG;
  const codegenT = asTable(raw, 'codegen');
  assertKnownKeys(codegenT, ALLOWED_CODEGEN_KEYS, 'codegen');
  if (codegenT.ts_app === undefined) return DEFAULT_CODEGEN_CONFIG;

  const tsT = asTable(codegenT.ts_app, 'codegen.ts_app');
  assertKnownKeys(tsT, ALLOWED_TS_APP_KEYS, 'codegen.ts_app');

  const rawOutDir = readTomlScalar(tsT.out_dir, 'codegen.ts_app.out_dir', 'opt_string');
  const outDir = rawOutDir !== undefined ? validateSafeRelDir(rawOutDir, 'codegen.ts_app.out_dir') : undefined;

  const rawRuntime = readTomlScalar(tsT.runtime, 'codegen.ts_app.runtime', 'opt_string');
  if (rawRuntime !== undefined && rawRuntime !== 'shared' && rawRuntime !== 'inline') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.runtime = ${JSON.stringify(rawRuntime)}": expected "shared" or "inline".`);
  }

  const rawFnCase = readTomlScalar(tsT.function_case, 'codegen.ts_app.function_case', 'opt_string');
  if (rawFnCase !== undefined && rawFnCase !== 'snake' && rawFnCase !== 'camel') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.function_case = ${JSON.stringify(rawFnCase)}": expected "snake" or "camel".`);
  }

  const rawFileSuffix = readTomlScalar(tsT.file_suffix, 'codegen.ts_app.file_suffix', 'opt_string');
  let fileSuffix: string | undefined;
  if (rawFileSuffix !== undefined) {
    const trimmed = rawFileSuffix.trim();
    if (trimmed.length === 0 || trimmed.includes('..') || !FILE_SUFFIX_RE.test(trimmed)) {
      throw new CanonConfigError(
        `Invalid "codegen.ts_app.file_suffix = ${JSON.stringify(rawFileSuffix)}": expected a multi-segment extension such as ".gen.ts" or ".canon.ts".`,
      );
    }
    fileSuffix = trimmed;
  }

  const runtimeRoots: string[] = [];
  if (tsT.runtime_roots !== undefined) {
    for (const rawRoot of asStringArray(tsT.runtime_roots, 'codegen.ts_app.runtime_roots', [])) {
      const cleanRoot = validateSafeRelDir(rawRoot, 'codegen.ts_app.runtime_roots');
      if (!runtimeRoots.includes(cleanRoot)) runtimeRoots.push(cleanRoot);
    }
  }

  let split: readonly TsAppSplitKind[] | undefined;
  if (tsT.split !== undefined) {
    const rawSplit = asStringArray(tsT.split, 'codegen.ts_app.split', []);
    if (rawSplit.length === 0) {
      throw new CanonConfigError('Expected "codegen.ts_app.split" to contain at least one split kind.');
    }
    const deduped: TsAppSplitKind[] = [];
    for (const s of rawSplit) {
      if (!VALID_SPLIT_KINDS.has(s as TsAppSplitKind)) {
        throw new CanonConfigError(`Invalid "codegen.ts_app.split" entry "${s}": expected types, rules, transitions, or machine.`);
      }
      if (!deduped.includes(s as TsAppSplitKind)) deduped.push(s as TsAppSplitKind);
    }
    split = deduped;
  }

  const areasRaw = asTable(tsT.areas, 'codegen.ts_app.areas');
  const areas: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, dirVal] of Object.entries(areasRaw)) {
    if (typeof dirVal !== 'string') {
      throw new CanonConfigError(`Expected "codegen.ts_app.areas.${areaName}" to be a string.`);
    }
    areas[areaName] = validateSafeRelDir(dirVal, `codegen.ts_app.areas.${areaName}`);
  }

  const importsRaw = asTable(tsT.imports, 'codegen.ts_app.imports');
  const imports: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [areaName, specVal] of Object.entries(importsRaw)) {
    if (typeof specVal !== 'string' || specVal.trim().length === 0) {
      throw new CanonConfigError(`Expected "codegen.ts_app.imports.${areaName}" to be a non-empty string.`);
    }
    imports[areaName] = specVal.trim().replace(/\/+$/, '');
  }

  const rawIntMode = readTomlScalar(tsT.int, 'codegen.ts_app.int', 'opt_string');
  if (rawIntMode !== undefined && rawIntMode !== 'bigint' && rawIntMode !== 'number') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.int = ${JSON.stringify(rawIntMode)}": expected "bigint" or "number".`);
  }

  const rawExports = readTomlScalar(tsT.exports, 'codegen.ts_app.exports', 'opt_string');
  if (rawExports !== undefined && rawExports !== 'auto' && rawExports !== 'pub_only') {
    throw new CanonConfigError(`Invalid "codegen.ts_app.exports = ${JSON.stringify(rawExports)}": expected "auto" or "pub_only".`);
  }

  const rawUnusedPub = readTomlScalar(tsT.unused_pub, 'codegen.ts_app.unused_pub', 'opt_string');
  if (rawUnusedPub !== undefined && rawUnusedPub !== 'off' && rawUnusedPub !== 'warn' && rawUnusedPub !== 'error') {
    throw new CanonConfigError(
      `Invalid "codegen.ts_app.unused_pub = ${JSON.stringify(rawUnusedPub)}": expected "off", "warn", or "error".`,
    );
  }

  const callerRoots: string[] | undefined =
    tsT.caller_roots !== undefined
      ? (() => {
          const roots: string[] = [];
          for (const rawRoot of asStringArray(tsT.caller_roots, 'codegen.ts_app.caller_roots', [])) {
            const cleanRoot = validateSafeRelDir(rawRoot, 'codegen.ts_app.caller_roots');
            if (!roots.includes(cleanRoot)) roots.push(cleanRoot);
          }
          return roots;
        })()
      : undefined;

  const dedupeTrimmed = (vals: readonly string[], keyPath: string): string[] => {
    const out: string[] = [];
    for (const v of vals) {
      const t = v.trim();
      if (t.length === 0) throw new CanonConfigError(`Expected non-empty entry in "${keyPath}".`);
      if (!out.includes(t)) out.push(t);
    }
    return out;
  };
  const unusedPubIgnoreAreas =
    tsT.unused_pub_ignore_areas !== undefined
      ? dedupeTrimmed(
          asStringArray(tsT.unused_pub_ignore_areas, 'codegen.ts_app.unused_pub_ignore_areas', []),
          'codegen.ts_app.unused_pub_ignore_areas',
        )
      : undefined;
  const bigintTypes =
    tsT.bigint_types !== undefined
      ? dedupeTrimmed(asStringArray(tsT.bigint_types, 'codegen.ts_app.bigint_types', []), 'codegen.ts_app.bigint_types')
      : [];
  const bigintAreas =
    tsT.bigint_areas !== undefined
      ? dedupeTrimmed(asStringArray(tsT.bigint_areas, 'codegen.ts_app.bigint_areas', []), 'codegen.ts_app.bigint_areas')
      : [];
  const enumStripPrefix =
    tsT.enum_strip_prefix !== undefined
      ? readTomlScalar(tsT.enum_strip_prefix, 'codegen.ts_app.enum_strip_prefix', 'boolean', false)
      : undefined;

  const prefixesRaw = asTable(tsT.enum_prefixes, 'codegen.ts_app.enum_prefixes');
  const enumPrefixes: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [enumName, prefVal] of Object.entries(prefixesRaw)) {
    if (typeof prefVal !== 'string') {
      throw new CanonConfigError(`Expected "codegen.ts_app.enum_prefixes.${enumName}" to be a string.`);
    }
    enumPrefixes[enumName] = prefVal;
  }

  return {
    ts_app: {
      ...(outDir !== undefined ? { out_dir: outDir } : {}),
      ...(rawRuntime !== undefined ? { runtime: rawRuntime } : {}),
      ...(split !== undefined ? { split } : {}),
      ...(rawFnCase !== undefined ? { function_case: rawFnCase } : {}),
      ...(fileSuffix !== undefined ? { file_suffix: fileSuffix } : {}),
      ...(rawExports !== undefined ? { exports: rawExports } : {}),
      ...(callerRoots !== undefined ? { caller_roots: callerRoots } : {}),
      ...(rawUnusedPub !== undefined ? { unused_pub: rawUnusedPub } : {}),
      ...(unusedPubIgnoreAreas !== undefined ? { unused_pub_ignore_areas: unusedPubIgnoreAreas } : {}),
      runtime_roots: runtimeRoots,
      areas,
      imports,
      ...(rawIntMode !== undefined ? { int: rawIntMode } : {}),
      bigint_types: bigintTypes,
      bigint_areas: bigintAreas,
      ...(enumStripPrefix !== undefined ? { enum_strip_prefix: enumStripPrefix } : {}),
      enum_prefixes: enumPrefixes,
    },
  };
}

/** Computes wire enum variant overrides by stripping an explicit prefix or an unambiguous common `prefix_`. */
export function computeStrippedEnumVariants(
  members: readonly string[],
  explicitPrefix?: string,
  autoStrip = false,
): Readonly<Record<string, string>> {
  if (members.length === 0) return {};
  let prefix = '';
  if (explicitPrefix !== undefined) {
    if (explicitPrefix === '') return {};
    prefix = explicitPrefix;
  } else if (autoStrip && members.length >= 2) {
    let common = members[0]!;
    for (let i = 1; i < members.length && common.length > 0; i++) {
      const m = members[i]!;
      let j = 0;
      while (j < common.length && j < m.length && common[j] === m[j]) j++;
      common = common.slice(0, j);
    }
    const lastUnderscore = common.lastIndexOf('_');
    if (lastUnderscore < 0) return {};
    prefix = common.slice(0, lastUnderscore + 1);
  }
  if (prefix.length === 0) return {};

  const stripped = members.map(m => (m.startsWith(prefix) ? m.slice(prefix.length) : m));
  if (stripped.some(s => s.length === 0)) return {};
  if (new Set(stripped).size !== members.length) return {};

  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let i = 0; i < members.length; i++) {
    if (stripped[i] !== members[i]) out[members[i]!] = stripped[i]!;
  }
  return out;
}

/** Resolves the shared `_runtime` output folder for an area using longest matching `runtime_roots` prefix. */
export function resolveTsAppRuntimeDir(areaOutDir: string, runtimeRoots: readonly string[]): string {
  const cleanOut = toPosixPath(areaOutDir.trim()).replace(/\/+$/, '');
  let best = '';
  for (const root of runtimeRoots) {
    const cleanRoot = toPosixPath(root.trim()).replace(/\/+$/, '');
    if (cleanRoot.length > best.length && (cleanOut === cleanRoot || cleanOut.startsWith(`${cleanRoot}/`))) {
      best = cleanRoot;
    }
  }
  return best.length > 0 ? best : areaOutDir;
}

/** Collects normalized relative output directory prefixes configured for generated code. */
export function collectCodegenOutputDirs(config: {
  readonly project: { readonly gen_dir: string };
  readonly codegen: CodegenConfig;
}): readonly string[] {
  const dirs = new Set<string>();
  const addDir = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const norm = toPosixPath(raw.trim()).replace(/\/+$/, '');
    if (norm.length > 0 && norm !== '.') dirs.add(norm);
  };
  addDir(config.project.gen_dir);
  const tsApp = config.codegen.ts_app;
  if (tsApp !== undefined) {
    addDir(tsApp.out_dir);
    for (const dir of Object.values(tsApp.areas)) addDir(dir);
  }
  return [...dirs].sort();
}

/** Converts a `snake_case` Canon symbol name to `camelCase` while keeping leading/trailing `_` intact. */
export function toCamelFunctionName(name: string): string {
  const lead = name.match(/^_+/)?.[0] ?? '';
  const trail = name.slice(lead.length).match(/_+$/)?.[0] ?? '';
  const core = name.slice(lead.length, name.length - trail.length);
  if (core.length === 0) return name;
  const camel = core.replace(/_+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase());
  return `${lead}${camel}${trail}`;
}
