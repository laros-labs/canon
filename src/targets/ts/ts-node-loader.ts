import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type ts from 'typescript';
import { ensureBundledPackageShimMjs, isCompiledBunExecutable } from './bundled-globals.ts';
import { isRunningUnderBun } from './config.ts';
import { isDeclarationFilePath, resolveNodeEsmPackageEntry, type TsConfigResolver } from './tsconfig-resolver.ts';
import { getTypeScript } from './ts-lazy.ts';
import { clearStagedSourceMaps, getStagedSourceMap, registerStagedSourceMap, type StagedSourceMapEntry } from './staged-source-maps.ts';

export { clearStagedSourceMaps, getStagedSourceMap, isRunningUnderBun, type StagedSourceMapEntry };

const TRANSPILE_CACHE = new Map<string, { readonly src: string; readonly optsKey: string; readonly outputText: string }>();

function getOptsCacheKey(opts: ts.CompilerOptions): string {
  return JSON.stringify(opts);
}

function isTsFilePath(filePath: string): boolean {
  return /\.[cm]?tsx?$/i.test(filePath) && !isDeclarationFilePath(filePath);
}

function isInNodeModules(filePath: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(filePath);
}

function resolveFileWithTsFallback(candidate: string): string | null {
  const exts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];
  for (const ext of exts) {
    const full = `${candidate}${ext}`;
    if (existsSync(full)) return full;
  }
  const jsSwapped = candidate.replace(/\.([mc])?js$/i, (_, pfx?: string) => `.${pfx ?? ''}ts`);
  if (jsSwapped !== candidate && existsSync(jsSwapped)) return jsSwapped;
  const idxExts = ['/index.ts', '/index.tsx', '/index.mts', '/index.js', '/index.mjs'];
  for (const ext of idxExts) {
    const full = `${candidate}${ext}`;
    if (existsSync(full)) return full;
  }
  return null;
}

function resolveBundledOrFallback(
  spec: string,
  resolvedPathOrHref: string,
  stageDir?: string,
  isFilePath = false,
): { readonly kind: 'rewrite'; readonly href: string } | { readonly kind: 'keep' } {
  if (resolvedPathOrHref.includes('/$bunfs/') || resolvedPathOrHref.startsWith('file:///$bunfs/')) {
    if (stageDir !== undefined && (spec === 'fast-check' || spec === 'typescript')) {
      return { kind: 'rewrite', href: pathToFileURL(ensureBundledPackageShimMjs(stageDir, spec)).href };
    }
    return { kind: 'keep' };
  }
  return { kind: 'rewrite', href: isFilePath ? pathToFileURL(resolvedPathOrHref).href : resolvedPathOrHref };
}

function resolveImportSpecifier(
  spec: string,
  fromAbsFile: string,
  workspaceRoot: string,
  compilerOptions: ts.CompilerOptions,
  wsRequire: NodeRequire,
  resolver?: TsConfigResolver,
  stageDir?: string,
): { readonly kind: 'stage_ts'; readonly path: string } | { readonly kind: 'rewrite'; readonly href: string } | { readonly kind: 'keep' } {
  if (spec.startsWith('node:') || spec.startsWith('bun:') || spec.startsWith('file:') || spec.startsWith('data:')) {
    return { kind: 'keep' };
  }
  if (stageDir !== undefined && isCompiledBunExecutable() && (spec === 'fast-check' || spec === 'typescript')) {
    return { kind: 'rewrite', href: pathToFileURL(ensureBundledPackageShimMjs(stageDir, spec)).href };
  }
  const ts = getTypeScript();
  const tsFile =
    resolver !== undefined
      ? resolver.resolveModuleFile(spec, fromAbsFile, { includeExternal: true })
      : ts.resolveModuleName(spec, fromAbsFile, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
  if (tsFile !== undefined && tsFile !== null && existsSync(tsFile)) {
    const abs = resolve(tsFile);
    if (isTsFilePath(abs) && !isInNodeModules(abs)) return { kind: 'stage_ts', path: abs };
    if (!isDeclarationFilePath(abs) && !isInNodeModules(abs)) return resolveBundledOrFallback(spec, abs, stageDir, true);
  }
  if (isAbsolute(spec) || spec.startsWith('./') || spec.startsWith('../')) {
    const base = isAbsolute(spec) ? spec : resolve(dirname(fromAbsFile), spec);
    const hit = resolveFileWithTsFallback(base);
    if (hit !== null) {
      const abs = resolve(hit);
      if (isTsFilePath(abs) && !isInNodeModules(abs)) return { kind: 'stage_ts', path: abs };
      return resolveBundledOrFallback(spec, abs, stageDir, true);
    }
    return { kind: 'keep' };
  }
  const esmEntry = resolveNodeEsmPackageEntry(spec, fromAbsFile, workspaceRoot, tsFile ?? undefined);
  if (esmEntry !== null) {
    if (isTsFilePath(esmEntry) && !isInNodeModules(esmEntry)) return { kind: 'stage_ts', path: esmEntry };
    return resolveBundledOrFallback(spec, esmEntry, stageDir, true);
  }
  if (tsFile !== undefined && tsFile !== null && existsSync(tsFile)) {
    const abs = resolve(tsFile);
    if (!isDeclarationFilePath(abs)) return resolveBundledOrFallback(spec, abs, stageDir, true);
  }
  try {
    const reqResolved = wsRequire.resolve(spec);
    if (isTsFilePath(reqResolved) && !isInNodeModules(reqResolved)) return { kind: 'stage_ts', path: reqResolved };
    return resolveBundledOrFallback(spec, reqResolved, stageDir, true);
  } catch {
    try {
      const fromEntry = createRequire(fromAbsFile).resolve(spec);
      return resolveBundledOrFallback(spec, fromEntry, stageDir, true);
    } catch {
      try {
        return resolveBundledOrFallback(spec, import.meta.resolve(spec), stageDir, false);
      } catch {
        if (stageDir !== undefined && spec === 'fast-check') {
          return { kind: 'rewrite', href: pathToFileURL(ensureBundledPackageShimMjs(stageDir, 'fast-check')).href };
        }
        void workspaceRoot;
        return { kind: 'keep' };
      }
    }
  }
}

function collectSpecifierRewrites(
  jsCode: string,
  outMjsPath: string,
  origAbsPath: string,
  resolveSpec: (spec: string) => string | null,
): { readonly code: string; readonly hasDynamicImport: boolean } {
  const ts = getTypeScript();
  const sf = ts.createSourceFile(outMjsPath, jsCode, ts.ScriptTarget.ES2022, true);
  const edits: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  let hasDynamicImport = false;
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const nextSpec = resolveSpec(node.moduleSpecifier.text);
        if (nextSpec !== null) {
          edits.push({ start: node.moduleSpecifier.getStart(sf), end: node.moduleSpecifier.getEnd(), text: JSON.stringify(nextSpec) });
        }
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      hasDynamicImport = true;
      if (node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0]!)) {
        const lit = node.arguments[0]!;
        const nextSpec = resolveSpec(lit.text);
        if (nextSpec !== null) {
          edits.push({ start: lit.getStart(sf), end: lit.getEnd(), text: JSON.stringify(nextSpec) });
        }
      }
    } else if (
      ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.MetaProperty &&
      (node.expression as ts.MetaProperty).keywordToken === ts.SyntaxKind.ImportKeyword
    ) {
      if (node.name.text === 'dirname') {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: JSON.stringify(dirname(origAbsPath)) });
        return;
      }
      if (node.name.text === 'filename') {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: JSON.stringify(origAbsPath) });
        return;
      }
      if (node.name.text === 'url') {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: JSON.stringify(pathToFileURL(origAbsPath).href) });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (edits.length === 0) return { code: jsCode, hasDynamicImport };
  let patched = jsCode;
  for (const ed of [...edits].sort((a, b) => b.start - a.start)) {
    patched = `${patched.slice(0, ed.start)}${ed.text}${patched.slice(ed.end)}`;
  }
  return { code: patched, hasDynamicImport };
}

const activeStageDirs = new Set<string>();
let exitCleanupRegistered = false;

function registerStageExitCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const dir of activeStageDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Ignore best-effort temp cleanup on process exit
      }
    }
    activeStageDirs.clear();
  });
}

async function transpileAndImportWithStage(
  entryAbsPath: string,
  workspaceRoot: string,
  compilerOptions: ts.CompilerOptions,
  inlineEntryCode?: string,
  resolver?: TsConfigResolver,
): Promise<Record<string, unknown>> {
  const ts = getTypeScript();
  const stageDir = mkdtempSync(join(tmpdir(), 'canon-ts-node-'));
  const stagedBySource = new Map<string, string>();
  const sourceLabelByStaged = new Map<string, string>();
  const wsRequire = createRequire(join(resolve(workspaceRoot), '__canon_node_loader__.js'));
  const wantSourceMaps = process.env.CANON_COLLECT_V8_SOURCEMAPS === '1';
  const makeTranspileOpts = (absFile: string): ts.CompilerOptions => {
    const fileOpts = resolver !== undefined ? resolver.getContextForFile(absFile).options : compilerOptions;
    return {
      ...fileOpts,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: fileOpts.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: false,
      isolatedModules: false,
      sourceMap: wantSourceMaps,
      inlineSourceMap: false,
      declaration: false,
    };
  };
  let seq = 0;
  let graphHasDynamicImport = false;

  const stageFile = (absPath: string, overrideSrc?: string): string => {
    const key = resolve(absPath);
    const existing = stagedBySource.get(key);
    if (existing !== undefined) return existing;
    const outMjs = join(stageDir, `m_${++seq}.mjs`);
    stagedBySource.set(key, outMjs);
    const rel = relative(resolve(workspaceRoot), key).replaceAll('\\', '/');
    const label = rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel) ? rel : key;
    sourceLabelByStaged.set(outMjs, label);
    const src = overrideSrc ?? readFileSync(key, 'utf8');
    const transpileOpts = makeTranspileOpts(key);
    let outputText: string;
    let sourceMapText: string | undefined;
    if (overrideSrc === undefined && !wantSourceMaps) {
      const optsKey = getOptsCacheKey(transpileOpts);
      const cached = TRANSPILE_CACHE.get(key);
      if (cached !== undefined && cached.src === src && cached.optsKey === optsKey) {
        outputText = cached.outputText;
      } else {
        outputText = ts.transpileModule(src, { fileName: key, compilerOptions: transpileOpts }).outputText;
        TRANSPILE_CACHE.set(key, { src, optsKey, outputText });
      }
    } else {
      const transpiled = ts.transpileModule(src, { fileName: key, compilerOptions: transpileOpts });
      outputText = transpiled.outputText;
      sourceMapText = transpiled.sourceMapText;
    }
    const rewritten = collectSpecifierRewrites(outputText, outMjs, key, spec => {
      const res = resolveImportSpecifier(spec, key, workspaceRoot, transpileOpts, wsRequire, resolver, stageDir);
      if (res.kind === 'keep') return null;
      if (res.kind === 'rewrite') return res.href;
      return pathToFileURL(stageFile(res.path)).href;
    });
    if (rewritten.hasDynamicImport) graphHasDynamicImport = true;
    const origUrl = pathToFileURL(key).href;
    const codeWithSourceUrl = overrideSrc === undefined ? `${rewritten.code}\n//# sourceURL=${origUrl}\n` : rewritten.code;
    if (wantSourceMaps && overrideSrc === undefined && sourceMapText !== undefined) {
      const entry: StagedSourceMapEntry = { origUrl, generatedCode: codeWithSourceUrl, sourceMap: sourceMapText };
      registerStagedSourceMap(entry, [origUrl, pathToFileURL(outMjs).href, key]);
    }
    writeFileSync(outMjs, codeWithSourceUrl, 'utf8');
    return outMjs;
  };

  mkdirSync(stageDir, { recursive: true });
  try {
    const entryMjs = stageFile(entryAbsPath, inlineEntryCode);
    const mod = (await import(pathToFileURL(entryMjs).href)) as Record<string, unknown>;
    if (graphHasDynamicImport) {
      registerStageExitCleanup();
      activeStageDirs.add(stageDir);
    } else {
      rmSync(stageDir, { recursive: true, force: true });
    }
    return mod;
  } catch (err) {
    activeStageDirs.delete(stageDir);
    rmSync(stageDir, { recursive: true, force: true });
    const origMsg = err instanceof Error ? err.message : String(err);
    const rewritePaths = (text: string): string => {
      let out = text;
      for (const [stagedPath, origLabel] of sourceLabelByStaged) {
        out = out.replaceAll(pathToFileURL(stagedPath).href, origLabel).replaceAll(stagedPath, origLabel);
      }
      return out;
    };
    const rewritten = rewritePaths(origMsg);
    if (rewritten !== origMsg || err instanceof Error) {
      const mapped = new Error(rewritten);
      if (err instanceof Error && err.stack !== undefined) {
        mapped.stack = rewritePaths(err.stack);
      }
      throw mapped;
    }
    throw err;
  }
}

/** Transpiles and imports generated TypeScript source on Node 22+ without requiring runtime flags. */
export function transpileAndLoadTsSource(
  code: string,
  virtualFilePath: string,
  workspaceRoot: string,
  compilerOptions: ts.CompilerOptions,
  resolver?: TsConfigResolver,
): Promise<Record<string, unknown>> {
  return transpileAndImportWithStage(virtualFilePath, workspaceRoot, compilerOptions, code, resolver);
}

/** Transpiles and imports an on-disk `.ts`/`.tsx`/`.mts`/`.cts` module and local `.ts` deps on Node 22+. */
export function transpileAndLoadTsFile(
  entryAbsPath: string,
  workspaceRoot: string,
  compilerOptions: ts.CompilerOptions,
  resolver?: TsConfigResolver,
): Promise<Record<string, unknown>> {
  return transpileAndImportWithStage(entryAbsPath, workspaceRoot, compilerOptions, undefined, resolver);
}
