import { isAbsolute, posix as pathPosix, relative, resolve as resolveFsPath } from 'node:path';
import ts from 'typescript';
import { makeDiagnostic, makeSpan, type Diagnostic, type DiagnosticCode, type Span } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { SourceFileInput, TargetAnalysisContext } from '../../core/target.ts';
import { resolveJsTargetConfig } from './config.ts';
import { resolveTsTargetConfig } from './plugin.ts';
import type { TsFamilyTargetFlavor } from './target-match.ts';
import { createTsConfigResolver, isPathEscaping, resolvePosixFallback } from './tsconfig-resolver.ts';

export { isPathEscaping, resolveImportCandidates } from './tsconfig-resolver.ts';

const TS_JS_FILE_RE = /\.(?:[cm]?[tj]sx?)$/;
const VIRTUAL_LIB_NAME = '/__canon_virtual_lib__.d.ts';
const VIRTUAL_LIB_DTS = `
interface Object {}
interface Function {}
interface CallableFunction extends Function {}
interface NewableFunction extends Function {}
interface IArguments {}
interface Number {}
interface Boolean {}
interface String {}
interface Symbol {}
interface RegExp {}
interface Iterable<T> {}
interface ArrayLike<T> { readonly length: number; readonly [n: number]: T; }
interface ReadonlyArray<T> extends Iterable<T> {
  readonly length: number;
  readonly [n: number]: T;
  map<U>(cb: (v: T) => U): U[];
  filter(cb: (v: T) => unknown): T[];
  includes(v: T): boolean;
}
interface Array<T> extends Iterable<T> {
  length: number;
  [n: number]: T;
  map<U>(cb: (v: T) => U): U[];
  filter(cb: (v: T) => unknown): T[];
  includes(v: T): boolean;
  push(...items: T[]): number;
}
type Record<K extends keyof any, T> = { [P in K]: T };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
type Partial<T> = { [P in keyof T]?: T[P] };
type Required<T> = { [P in keyof T]-?: T[P] };
type Pick<T, K extends keyof T> = { [P in K]: T[P] };
type Omit<T, K extends keyof any> = Pick<T, Exclude<keyof T, K>>;
type Exclude<T, U> = T extends U ? never : T;
type Extract<T, U> = T extends U ? T : never;
type NonNullable<T> = T & {};
type ReturnType<T extends (...args: any) => any> = T extends (...args: any) => infer R ? R : any;
type Parameters<T extends (...args: any) => any> = T extends (...args: any) => any ? any[] : never;
interface PromiseLike<T> { then<R = T>(onfulfilled?: ((value: T) => R | PromiseLike<R>) | null): PromiseLike<R>; }
interface Promise<T> extends PromiseLike<T> {}
type Awaited<T> = T extends null | undefined ? T : T extends object & { then(onfulfilled: infer F): any } ? F extends (value: infer V) => any ? Awaited<V> : never : T;
interface ReadonlyMap<K, V> { get(key: K): V | undefined; has(key: K): boolean; readonly size: number; }
interface Map<K, V> extends ReadonlyMap<K, V> { set(key: K, value: V): this; }
interface ReadonlySet<T> { has(value: T): boolean; readonly size: number; }
interface Set<T> extends ReadonlySet<T> { add(value: T): this; }
`;

export interface TsTargetWorkspace {
  readonly absRoot: string;
  readonly fileMap: ReadonlyMap<string, SourceFileInput>;
  readonly parsedCache: Map<string, ts.SourceFile>;
  readonly sourceFiles: ReadonlyMap<string, ts.SourceFile>;
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly relInsideRoot: (fileName: string) => string | null;
  readonly resolveModule: (importerRel: string, specifier: string, includeExternal?: boolean, fromSpec?: boolean) => string | null;
}

/** Extracts a Canon `Span` from a TypeScript AST node inside `sf`. */
export function spanFromTsNode(sf: ts.SourceFile, node: ts.Node): Span {
  const startOffset = node.getStart(sf, false);
  const endOffset = node.getEnd();
  const startLc = ts.getLineAndCharacterOfPosition(sf, startOffset);
  const endLc = ts.getLineAndCharacterOfPosition(sf, endOffset);
  return makeSpan(
    { line: startLc.line + 1, col: startLc.character + 1, offset: startOffset },
    { line: endLc.line + 1, col: endLc.character + 1, offset: endOffset },
  );
}

/** Strips parenthesized, type-assertion, `satisfies`, and non-null wrappers from an expression. */
export function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

/** Extracts a simple `a.b.c` dotted identifier chain, or `null` if non-dotted. */
export function getDottedChain(expr: ts.Expression): string | null {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  if (ts.isIdentifier(cur)) return cur.text;
  if (ts.isPropertyAccessExpression(cur)) {
    const left = getDottedChain(cur.expression);
    return left !== null ? `${left}.${cur.name.text}` : null;
  }
  return null;
}

/** Pushes an error diagnostic only if `(code, file, offset, message)` has not been emitted yet. */
export function addDiagWithDedup(
  seen: Set<string>,
  diags: Diagnostic[],
  code: DiagnosticCode,
  file: string,
  span: Span,
  message: string,
  area?: string,
): void {
  const key = `${code}:${file}:${span.start.offset}:${message}`;
  if (seen.has(key)) return;
  seen.add(key);
  const opts = area !== undefined ? { severity: 'error' as const, area } : { severity: 'error' as const };
  diags.push(makeDiagnostic(code, file, span, message, opts));
}

function buildVirtualDirs(fileMap: ReadonlyMap<string, SourceFileInput>): ReadonlySet<string> {
  const dirs = new Set<string>(['']);
  for (const norm of fileMap.keys()) {
    let dir = pathPosix.dirname(norm);
    while (dir !== '.' && dir !== '' && !dirs.has(dir)) {
      dirs.add(dir);
      dir = pathPosix.dirname(dir);
    }
  }
  return dirs;
}

/**
 * Builds an in-memory-first `ts.Program`, `ts.TypeChecker`, and `ts.resolveModuleName`
 * workspace for fast boundary, enum, and schema analysis.
 */
export function createTsTargetWorkspace(
  ctx: TargetAnalysisContext,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): TsTargetWorkspace {
  const absRoot = resolveFsPath(ctx.workspaceRoot);
  const fileMap = new Map<string, SourceFileInput>();
  for (const f of ctx.files) {
    const rel = isAbsolute(f.path) ? relative(absRoot, f.path) : f.path;
    const norm = toPosixPath(isPathEscaping(rel) ? f.path : rel);
    fileMap.set(norm, { path: norm, content: f.content });
  }

  const virtualDirs = buildVirtualDirs(fileMap);
  const parsedCache = new Map<string, ts.SourceFile>();
  const sourceFiles = new Map<string, ts.SourceFile>();
  const rootNames: string[] = [];

  for (const [norm, file] of fileMap) {
    if (!TS_JS_FILE_RE.test(norm)) continue;
    const absPath = resolveFsPath(absRoot, norm);
    const sf = ts.createSourceFile(absPath, file.content, ts.ScriptTarget.Latest, true);
    parsedCache.set(norm, sf);
    sourceFiles.set(norm, sf);
    rootNames.push(absPath);
  }

  const relInsideRoot = (fileName: string): string | null => {
    const rel = toPosixPath(relative(absRoot, fileName));
    return isPathEscaping(rel) ? null : rel;
  };

  const resolutionHost: ts.ModuleResolutionHost = {
    fileExists: fileName => {
      const rel = relInsideRoot(fileName);
      return (rel !== null && fileMap.has(rel)) || ts.sys.fileExists(fileName);
    },
    readFile: fileName => {
      const rel = relInsideRoot(fileName);
      const mem = rel !== null ? fileMap.get(rel) : undefined;
      return mem !== undefined ? mem.content : ts.sys.readFile(fileName);
    },
    directoryExists: dirName => {
      const rel = relInsideRoot(dirName);
      return (rel !== null && virtualDirs.has(rel === '.' ? '' : rel)) || ts.sys.directoryExists(dirName);
    },
    realpath: p => p,
  };

  const tsconfigInput =
    targetFlavor === 'javascript' ? resolveJsTargetConfig(ctx.config).jsconfig : resolveTsTargetConfig(ctx.config).tsconfig;
  const cfgResolver = createTsConfigResolver(absRoot, tsconfigInput, {
    fileMap,
    resolutionHost,
    forTypeChecker: true,
    checkJs: targetFlavor === 'javascript',
  });
  const compilerOptions = cfgResolver.primaryOptions;
  const getCanonicalFileName = (f: string): string => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase());

  let virtualLibSf: ts.SourceFile | undefined;
  const compilerHost: ts.CompilerHost = {
    getSourceFile: (fileName, languageVersion) => {
      if (fileName === VIRTUAL_LIB_NAME) {
        virtualLibSf ??= ts.createSourceFile(VIRTUAL_LIB_NAME, VIRTUAL_LIB_DTS, languageVersion, true);
        return virtualLibSf;
      }
      const rel = relInsideRoot(fileName);
      if (rel !== null) {
        const cached = parsedCache.get(rel);
        if (cached !== undefined) return cached;
        const mem = fileMap.get(rel);
        if (mem !== undefined) {
          const sf = ts.createSourceFile(fileName, mem.content, languageVersion, true);
          parsedCache.set(rel, sf);
          return sf;
        }
      }
      const diskText = ts.sys.readFile(fileName);
      if (diskText === undefined) return undefined;
      const sf = ts.createSourceFile(fileName, diskText, languageVersion, true);
      if (rel !== null && !rel.includes('node_modules/')) parsedCache.set(rel, sf);
      return sf;
    },
    getDefaultLibFileName: () => VIRTUAL_LIB_NAME,
    writeFile: () => {},
    getCurrentDirectory: () => absRoot,
    getCanonicalFileName,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getNewLine: () => '\n',
    fileExists: fileName => fileName === VIRTUAL_LIB_NAME || resolutionHost.fileExists(fileName),
    readFile: fileName => (fileName === VIRTUAL_LIB_NAME ? VIRTUAL_LIB_DTS : resolutionHost.readFile(fileName)),
    directoryExists: resolutionHost.directoryExists,
    realpath: resolutionHost.realpath,
    resolveModuleNames: (moduleNames, containingFile) => {
      const fileCtx = cfgResolver.getContextForFile(containingFile);
      return moduleNames.map(m => {
        const rm = ts.resolveModuleName(m, containingFile, fileCtx.options, resolutionHost, fileCtx.cache).resolvedModule;
        return rm !== undefined && !rm.isExternalLibraryImport ? rm : undefined;
      });
    },
  };

  let cachedProgram: ts.Program | undefined;
  let cachedChecker: ts.TypeChecker | undefined;
  const getProgram = (): ts.Program => {
    cachedProgram ??= ts.createProgram(rootNames, compilerOptions, compilerHost);
    return cachedProgram;
  };
  const getChecker = (): ts.TypeChecker => {
    cachedChecker ??= getProgram().getTypeChecker();
    return cachedChecker;
  };

  const resolveModule = (importerRel: string, specifier: string, includeExternal = false, fromSpec = false): string | null => {
    const importerAbs = isAbsolute(importerRel) ? importerRel : resolveFsPath(absRoot, importerRel);
    const hit = cfgResolver.resolveModuleFile(specifier, importerAbs, { fromSpec, includeExternal });
    if (hit !== null) {
      const rel = relInsideRoot(hit);
      if (rel !== null && (includeExternal || !rel.includes('node_modules/'))) return rel;
    }
    return resolvePosixFallback(importerRel, specifier, fileMap);
  };

  return {
    absRoot,
    fileMap,
    parsedCache,
    sourceFiles,
    get program() {
      return getProgram();
    },
    get checker() {
      return getChecker();
    },
    relInsideRoot,
    resolveModule,
  };
}
