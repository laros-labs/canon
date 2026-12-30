import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix as pathPosix, relative, resolve as resolveFsPath } from 'node:path';
import type ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';
import type { SourceFileInput } from '../../core/target.ts';
import { getTypeScript } from './ts-lazy.ts';

const ESM_EXPORT_CONDITIONS: readonly string[] = ['node', 'import', 'default'];
const RUNTIME_FALLBACK_EXTS = ['', '.mjs', '.js', '.cjs', '/index.mjs', '/index.js', '/index.cjs'];

/** Returns true when `filePath` is a TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`). */
export function isDeclarationFilePath(filePath: string): boolean {
  return /\.d\.[cm]?ts$/i.test(filePath);
}

function parseBarePackageSpecifier(specifier: string): { readonly pkgName: string; readonly subpath: string } | null {
  if (
    specifier.length === 0 ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('#') ||
    specifier.startsWith('node:') ||
    specifier.startsWith('file:') ||
    specifier.startsWith('data:') ||
    isAbsolute(specifier)
  ) {
    return null;
  }
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) {
    if (parts.length < 2 || !parts[1]) return null;
    const pkgName = `${parts[0]}/${parts[1]}`;
    const subpath = parts.length > 2 ? `./${parts.slice(2).join('/')}` : '.';
    return { pkgName, subpath };
  }
  const pkgName = parts[0]!;
  const subpath = parts.length > 1 ? `./${parts.slice(1).join('/')}` : '.';
  return { pkgName, subpath };
}

function isExistingRuntimeFile(absPath: string): boolean {
  if (isDeclarationFilePath(absPath) || !existsSync(absPath)) return false;
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function resolveRuntimeCandidate(baseAbs: string, pkgDir: string): string | null {
  for (const ext of RUNTIME_FALLBACK_EXTS) {
    const cand = resolveFsPath(`${baseAbs}${ext}`);
    const rel = toPosixPath(relative(pkgDir, cand));
    if (!isPathEscaping(rel) && isExistingRuntimeFile(cand)) return cand;
  }
  return null;
}

function resolveExportTarget(target: unknown, pkgDir: string, starMatch?: string): string | null {
  if (typeof target === 'string') {
    if (!target.startsWith('./')) return null;
    const expanded = starMatch !== undefined ? target.replaceAll('*', starMatch) : target;
    const abs = resolveFsPath(pkgDir, expanded);
    const rel = toPosixPath(relative(pkgDir, abs));
    if (!isPathEscaping(rel) && isExistingRuntimeFile(abs)) return abs;
    return null;
  }
  if (Array.isArray(target)) {
    for (const item of target) {
      const hit = resolveExportTarget(item, pkgDir, starMatch);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (target !== null && typeof target === 'object') {
    for (const [cond, val] of Object.entries(target as Record<string, unknown>)) {
      if (!ESM_EXPORT_CONDITIONS.includes(cond)) continue;
      const hit = resolveExportTarget(val, pkgDir, starMatch);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function resolvePackageExportsField(exportsField: unknown, subpath: string, pkgDir: string): string | null {
  if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
    return subpath === '.' ? resolveExportTarget(exportsField, pkgDir) : null;
  }
  if (exportsField === null || typeof exportsField !== 'object') return null;
  const map = exportsField as Record<string, unknown>;
  const keys = Object.keys(map);
  if (keys.length === 0) return null;
  if (keys.every(k => !k.startsWith('.'))) {
    return subpath === '.' ? resolveExportTarget(map, pkgDir) : null;
  }
  if (Object.prototype.hasOwnProperty.call(map, subpath)) {
    return resolveExportTarget(map[subpath], pkgDir);
  }
  const patterns: { readonly key: string; readonly prefix: string; readonly suffix: string }[] = [];
  for (const key of keys) {
    const starIdx = key.indexOf('*');
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
      patterns.push({ key, prefix, suffix });
    }
  }
  patterns.sort((a, b) => b.prefix.length - a.prefix.length || b.suffix.length - a.suffix.length);
  for (const pat of patterns) {
    const starMatch = subpath.slice(pat.prefix.length, pat.suffix.length > 0 ? subpath.length - pat.suffix.length : undefined);
    const hit = resolveExportTarget(map[pat.key], pkgDir, starMatch);
    if (hit !== null) return hit;
  }
  for (const key of keys) {
    if (!key.endsWith('/') || !subpath.startsWith(key)) continue;
    const rest = subpath.slice(key.length);
    const val = map[key];
    if (typeof val === 'string' && val.endsWith('/')) {
      const hit = resolveExportTarget(`${val}${rest}`, pkgDir);
      if (hit !== null) return hit;
    }
  }
  return null;
}

function findPackageDir(pkgName: string, fromAbsFile: string, workspaceRoot: string, tsResolvedDts?: string): string | null {
  const checked = new Set<string>();
  const walkUp = (startDir: string): string | null => {
    let dir = resolveFsPath(startDir);
    while (!checked.has(dir)) {
      checked.add(dir);
      const candDir = join(dir, 'node_modules', pkgName);
      if (existsSync(join(candDir, 'package.json')) || existsSync(candDir)) return candDir;
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };
  const fromHit = walkUp(dirname(resolveFsPath(fromAbsFile)));
  if (fromHit !== null) return fromHit;
  const wsHit = walkUp(resolveFsPath(workspaceRoot));
  if (wsHit !== null) return wsHit;
  if (tsResolvedDts !== undefined) {
    let dir = dirname(resolveFsPath(tsResolvedDts));
    while (true) {
      const pkgJsonPath = join(dir, 'package.json');
      if (existsSync(pkgJsonPath)) {
        try {
          const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { readonly name?: unknown };
          if (parsed.name === pkgName) return dir;
        } catch {
          // Ignore malformed nested package.json
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/**
 * Resolves an external bare package specifier to its runtime ESM entrypoint under
 * `["node", "import", "default"]` `package.json` `"exports"` conditions (falling back to
 * `"module"` / `"main"` / `index.js` when `"exports"` is absent).
 */
export function resolveNodeEsmPackageEntry(
  specifier: string,
  fromAbsFile: string,
  workspaceRoot: string,
  tsResolvedDts?: string,
): string | null {
  const parsedSpec = parseBarePackageSpecifier(specifier);
  if (parsedSpec === null) return null;
  const pkgDir = findPackageDir(parsedSpec.pkgName, fromAbsFile, workspaceRoot, tsResolvedDts);
  if (pkgDir === null) return null;
  const pkgJsonPath = join(pkgDir, 'package.json');
  let pkgJson: Record<string, unknown> | null = null;
  if (existsSync(pkgJsonPath)) {
    try {
      const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as unknown;
      if (raw !== null && typeof raw === 'object') pkgJson = raw as Record<string, unknown>;
    } catch {
      pkgJson = null;
    }
  }
  if (pkgJson !== null && pkgJson.exports !== undefined && pkgJson.exports !== null) {
    return resolvePackageExportsField(pkgJson.exports, parsedSpec.subpath, pkgDir);
  }
  if (parsedSpec.subpath === '.') {
    for (const field of ['module', 'main'] as const) {
      const entry = pkgJson?.[field];
      if (typeof entry === 'string' && entry.length > 0) {
        const hit = resolveRuntimeCandidate(resolveFsPath(pkgDir, entry), pkgDir);
        if (hit !== null) return hit;
      }
    }
    return resolveRuntimeCandidate(join(pkgDir, 'index'), pkgDir);
  }
  return resolveRuntimeCandidate(resolveFsPath(pkgDir, parsedSpec.subpath), pkgDir);
}

const EXT_MAP: Record<string, string> = { '.js': '.ts', '.jsx': '.tsx', '.mjs': '.mts', '.cjs': '.cts' };
const CANDIDATE_EXTS = [
  '',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.js',
  '/index.mjs',
];

export interface TsConfigContext {
  readonly tsconfigAbs: string;
  readonly configDir: string;
  readonly options: ts.CompilerOptions;
  readonly cache: ts.ModuleResolutionCache;
}

export interface TsConfigResolver {
  readonly primaryOptions: ts.CompilerOptions;
  getConfiguredContexts(): readonly TsConfigContext[];
  getContextForFile(fileAbsOrRel: string): TsConfigContext;
  resolveModuleFile(
    specifier: string,
    containingFile: string,
    opts?: { readonly fromSpec?: boolean; readonly includeExternal?: boolean },
  ): string | null;
}

/** Returns true if a normalized relative path escapes the workspace root. */
export function isPathEscaping(rel: string): boolean {
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel);
}

/** Expands a module base path into TypeScript/JavaScript candidate paths (including `.js` -> `.ts`). */
export function resolveImportCandidates(baseTarget: string): string[] {
  const clean = toPosixPath(baseTarget);
  const candidates = [clean];
  const jsMatch = /\.(mjs|cjs|jsx|js)$/.exec(clean);
  if (jsMatch !== null) {
    const stem = clean.slice(0, -jsMatch[0].length);
    const mapped = EXT_MAP[jsMatch[0]];
    if (mapped !== undefined) candidates.push(`${stem}${mapped}`);
    candidates.push(`${stem}.ts`, `${stem}.tsx`);
  } else if (!/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json)$/.test(clean)) {
    candidates.push(
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.mts`,
      `${clean}.cts`,
      `${clean}.js`,
      `${clean}.mjs`,
      `${clean}.cjs`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
      `${clean}/index.js`,
      `${clean}/index.mjs`,
    );
  }
  return candidates;
}

function getCanonicalFileName(f: string): string {
  return getTypeScript().sys.useCaseSensitiveFileNames ? f : f.toLowerCase();
}

/** Creates a multi-`tsconfig.json` and nearest-enclosing-`tsconfig.json` resolver for TS targets. */
export function createTsConfigResolver(
  workspaceRoot: string,
  tsconfigInput: string | readonly string[] = 'tsconfig.json',
  opts?: {
    readonly fileMap?: ReadonlyMap<string, SourceFileInput>;
    readonly resolutionHost?: ts.ModuleResolutionHost;
    readonly forTypeChecker?: boolean;
    readonly checkJs?: boolean;
  },
): TsConfigResolver {
  const absRoot = resolveFsPath(workspaceRoot);
  const fileMap = opts?.fileMap;
  const ts = getTypeScript();
  const host = opts?.resolutionHost ?? ts.sys;
  const forTypeChecker = opts?.forTypeChecker === true;
  const checkJs = opts?.checkJs === true;

  const relInsideRoot = (fileName: string): string | null => {
    const rel = toPosixPath(relative(absRoot, fileName));
    return isPathEscaping(rel) ? null : rel;
  };

  const fileExistsInHost = (absFile: string): boolean => {
    if (fileMap !== undefined) {
      const rel = relInsideRoot(absFile);
      if (rel !== null && fileMap.has(rel)) return true;
    }
    return host.fileExists(absFile);
  };

  const readFileInHost = (absFile: string): string | undefined => {
    if (fileMap !== undefined) {
      const rel = relInsideRoot(absFile);
      const mem = rel !== null ? fileMap.get(rel) : undefined;
      if (mem !== undefined) return mem.content;
    }
    return host.readFile(absFile);
  };

  const parseHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    readDirectory: () => [],
    fileExists: fileExistsInHost,
    readFile: readFileInHost,
  };

  const contextByTsconfig = new Map<string, TsConfigContext>();
  const contextByDir = new Map<string, TsConfigContext>();

  const loadContextForConfig = (tsconfigAbs: string): TsConfigContext => {
    const normAbs = resolveFsPath(tsconfigAbs);
    const cached = contextByTsconfig.get(normAbs);
    if (cached !== undefined) return cached;

    const configDir = dirname(normAbs);
    const baseDefaults: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowJs: true,
      ...(checkJs ? { checkJs: true } : {}),
    };
    let merged: ts.CompilerOptions = baseDefaults;
    const rawContent = readFileInHost(normAbs);
    if (rawContent !== undefined) {
      const cfgRes = ts.parseConfigFileTextToJson(normAbs, rawContent);
      if (cfgRes.error === undefined && cfgRes.config !== undefined) {
        const parsed = ts.parseJsonConfigFileContent(cfgRes.config, parseHost, configDir);
        merged = {
          ...baseDefaults,
          ...parsed.options,
          ...(parsed.options.moduleResolution === undefined ? { moduleResolution: ts.ModuleResolutionKind.Bundler } : {}),
        };
      }
    }
    let finalOpts = merged;
    if (forTypeChecker) {
      const { lib: _lib, noLib: _noLib, ...rest } = merged;
      finalOpts = { ...rest, skipLibCheck: true, types: [], noEmit: true };
    }
    const cache = ts.createModuleResolutionCache(configDir, getCanonicalFileName, finalOpts);
    const ctx: TsConfigContext = { tsconfigAbs: normAbs, configDir, options: finalOpts, cache };
    contextByTsconfig.set(normAbs, ctx);
    return ctx;
  };

  const rawList = typeof tsconfigInput === 'string' ? [tsconfigInput] : tsconfigInput;
  const configuredList = rawList.length > 0 ? rawList : ['tsconfig.json'];
  const configuredContexts: TsConfigContext[] = [];
  const seenConfigs = new Set<string>();
  for (const rel of configuredList) {
    const abs = resolveFsPath(absRoot, toPosixPath(rel));
    if (seenConfigs.has(abs)) continue;
    seenConfigs.add(abs);
    const ctx = loadContextForConfig(abs);
    configuredContexts.push(ctx);
    if (!contextByDir.has(ctx.configDir)) contextByDir.set(ctx.configDir, ctx);
  }
  const primaryCtx = configuredContexts[0]!;

  const getContextForFile = (fileAbsOrRel: string): TsConfigContext => {
    const abs = isAbsolute(fileAbsOrRel) ? resolveFsPath(fileAbsOrRel) : resolveFsPath(absRoot, fileAbsOrRel);
    let dir = dirname(abs);
    while (true) {
      const explicit = contextByDir.get(dir);
      if (explicit !== undefined) return explicit;
      const cand = join(dir, 'tsconfig.json');
      if (fileExistsInHost(cand)) {
        const ctx = loadContextForConfig(cand);
        contextByDir.set(dir, ctx);
        return ctx;
      }
      if (dir === absRoot) break;
      const parent = dirname(dir);
      if (parent === dir || (relInsideRoot(parent) === null && parent !== absRoot)) break;
      dir = parent;
    }
    return primaryCtx;
  };

  const tryTsResolve = (specifier: string, importerAbs: string, ctx: TsConfigContext, includeExt: boolean): string | null => {
    const rm = ts.resolveModuleName(specifier, importerAbs, ctx.options, host, ctx.cache).resolvedModule;
    if (rm === undefined) return null;
    if (!includeExt && rm.isExternalLibraryImport) return null;
    if (isDeclarationFilePath(rm.resolvedFileName)) {
      if (includeExt && rm.isExternalLibraryImport) {
        return resolveNodeEsmPackageEntry(specifier, importerAbs, absRoot, rm.resolvedFileName);
      }
      return null;
    }
    return rm.resolvedFileName;
  };

  const resolveModuleFile = (
    specifier: string,
    containingFile: string,
    resolveOpts?: { readonly fromSpec?: boolean; readonly includeExternal?: boolean },
  ): string | null => {
    const includeExt = resolveOpts?.includeExternal === true;
    const fromSpec = resolveOpts?.fromSpec === true;
    const containingAbs = isAbsolute(containingFile) ? resolveFsPath(containingFile) : resolveFsPath(absRoot, containingFile);
    const localCtx = getContextForFile(containingAbs);

    const directHit = tryTsResolve(specifier, containingAbs, localCtx, includeExt);
    if (directHit !== null) return directHit;

    if (fromSpec || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
      for (const cfgCtx of configuredContexts) {
        if (cfgCtx === localCtx) continue;
        const virtualImporter = join(cfgCtx.configDir, '__canon_bind__.ts');
        const hit = tryTsResolve(specifier, virtualImporter, cfgCtx, includeExt);
        if (hit !== null) return hit;
      }
    }

    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const base = resolveFsPath(dirname(containingAbs), specifier);
      for (const ext of CANDIDATE_EXTS) {
        const full = `${base}${ext}`;
        if (fileExistsInHost(full) || existsSync(full)) return full;
      }
      if (fileMap !== undefined) {
        const relBase = relInsideRoot(base);
        if (relBase !== null) {
          const clean = toPosixPath(relBase);
          for (const c of resolveImportCandidates(clean)) {
            if (fileMap.has(c)) return resolveFsPath(absRoot, c);
          }
        }
      }
    } else if (!isAbsolute(specifier)) {
      for (const rootDir of [absRoot, ...configuredContexts.map(c => c.configDir)]) {
        const base = resolveFsPath(rootDir, toPosixPath(specifier));
        for (const ext of CANDIDATE_EXTS) {
          const full = `${base}${ext}`;
          if (fileExistsInHost(full) || existsSync(full)) return full;
        }
      }
      if (fileMap !== undefined) {
        for (const c of resolveImportCandidates(toPosixPath(specifier))) {
          if (fileMap.has(c)) return resolveFsPath(absRoot, c);
        }
      }
    }
    return null;
  };

  return { primaryOptions: primaryCtx.options, getConfiguredContexts: () => configuredContexts, getContextForFile, resolveModuleFile };
}

export function resolvePosixFallback(
  importerPath: string,
  specifier: string,
  fileMap: ReadonlyMap<string, SourceFileInput>,
): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const dir = pathPosix.dirname(toPosixPath(importerPath));
  const joined = pathPosix.join(dir, specifier);
  if (isPathEscaping(joined)) return null;
  const clean = toPosixPath(joined);
  for (const cand of resolveImportCandidates(clean)) {
    if (fileMap.has(cand)) return cand;
  }
  return clean;
}
