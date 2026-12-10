import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, posix as pathPosix, relative, resolve as resolveFsPath } from 'node:path';
import type ts from 'typescript';
import { toPosixPath } from '../../core/paths.ts';
import type { SourceFileInput } from '../../core/target.ts';
import { getTypeScript } from './ts-lazy.ts';

const EXT_MAP: Record<string, string> = { '.js': '.ts', '.jsx': '.tsx', '.mjs': '.mts', '.cjs': '.cts' };
const CANDIDATE_EXTS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.mjs'];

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
  } else if (!/\.(ts|tsx|mts|cts|json)$/.test(clean)) {
    candidates.push(
      `${clean}.ts`,
      `${clean}.tsx`,
      `${clean}.mts`,
      `${clean}.cts`,
      `${clean}/index.ts`,
      `${clean}/index.tsx`,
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
  },
): TsConfigResolver {
  const absRoot = resolveFsPath(workspaceRoot);
  const fileMap = opts?.fileMap;
  const ts = getTypeScript();
  const host = opts?.resolutionHost ?? ts.sys;
  const forTypeChecker = opts?.forTypeChecker === true;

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
          ...(parsed.options.moduleResolution === undefined
            ? { moduleResolution: ts.ModuleResolutionKind.Bundler }
            : {}),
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
    if (rm === undefined || rm.resolvedFileName.endsWith('.d.ts')) return null;
    if (!includeExt && rm.isExternalLibraryImport) return null;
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
      for (const rootDir of [absRoot, ...configuredContexts.map((c) => c.configDir)]) {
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

  return {
    primaryOptions: primaryCtx.options,
    getConfiguredContexts: () => configuredContexts,
    getContextForFile,
    resolveModuleFile,
  };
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
