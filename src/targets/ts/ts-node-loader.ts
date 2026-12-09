import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { TsConfigResolver } from './tsconfig-resolver.ts';

/** Returns `true` when running inside Bun (which executes `.ts` imports natively). */
export function isRunningUnderBun(): boolean {
  return typeof process !== 'undefined' && process.versions !== undefined && 'bun' in process.versions;
}

function isTsFilePath(filePath: string): boolean {
  return /\.[cm]?tsx?$/i.test(filePath) && !filePath.endsWith('.d.ts');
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

function resolveImportSpecifier(
  spec: string,
  fromAbsFile: string,
  workspaceRoot: string,
  compilerOptions: ts.CompilerOptions,
  wsRequire: NodeRequire,
  resolver?: TsConfigResolver,
): { readonly kind: 'stage_ts'; readonly path: string } | { readonly kind: 'rewrite'; readonly href: string } | { readonly kind: 'keep' } {
  if (spec.startsWith('node:') || spec.startsWith('file:') || spec.startsWith('data:')) {
    return { kind: 'keep' };
  }
  const tsFile =
    resolver !== undefined
      ? resolver.resolveModuleFile(spec, fromAbsFile, { includeExternal: true })
      : ts.resolveModuleName(spec, fromAbsFile, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
  if (tsFile !== undefined && tsFile !== null && existsSync(tsFile)) {
    const abs = resolve(tsFile);
    if (isTsFilePath(abs) && !isInNodeModules(abs)) return { kind: 'stage_ts', path: abs };
    if (!abs.endsWith('.d.ts')) return { kind: 'rewrite', href: pathToFileURL(abs).href };
  }
  if (isAbsolute(spec) || spec.startsWith('./') || spec.startsWith('../')) {
    const base = isAbsolute(spec) ? spec : resolve(dirname(fromAbsFile), spec);
    const hit = resolveFileWithTsFallback(base);
    if (hit !== null) {
      const abs = resolve(hit);
      if (isTsFilePath(abs) && !isInNodeModules(abs)) return { kind: 'stage_ts', path: abs };
      return { kind: 'rewrite', href: pathToFileURL(abs).href };
    }
    return { kind: 'keep' };
  }
  try {
    const reqResolved = wsRequire.resolve(spec);
    if (isTsFilePath(reqResolved) && !isInNodeModules(reqResolved)) return { kind: 'stage_ts', path: reqResolved };
    return { kind: 'rewrite', href: pathToFileURL(reqResolved).href };
  } catch {
    try {
      const fromEntry = createRequire(fromAbsFile).resolve(spec);
      return { kind: 'rewrite', href: pathToFileURL(fromEntry).href };
    } catch {
      try {
        return { kind: 'rewrite', href: import.meta.resolve(spec) };
      } catch {
        void workspaceRoot;
        return { kind: 'keep' };
      }
    }
  }
}

function collectSpecifierRewrites(
  jsCode: string,
  outMjsPath: string,
  resolveSpec: (spec: string) => string | null,
): string {
  const sf = ts.createSourceFile(outMjsPath, jsCode, ts.ScriptTarget.ES2022, true);
  const edits: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const nextSpec = resolveSpec(node.moduleSpecifier.text);
        if (nextSpec !== null) {
          edits.push({ start: node.moduleSpecifier.getStart(sf), end: node.moduleSpecifier.getEnd(), text: JSON.stringify(nextSpec) });
        }
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      const lit = node.arguments[0]!;
      const nextSpec = resolveSpec(lit.text);
      if (nextSpec !== null) {
        edits.push({ start: lit.getStart(sf), end: lit.getEnd(), text: JSON.stringify(nextSpec) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (edits.length === 0) return jsCode;
  let patched = jsCode;
  for (const ed of [...edits].sort((a, b) => b.start - a.start)) {
    patched = `${patched.slice(0, ed.start)}${ed.text}${patched.slice(ed.end)}`;
  }
  return patched;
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
  const stageDir = mkdtempSync(join(tmpdir(), 'canon-ts-node-'));
  const stagedBySource = new Map<string, string>();
  const wsRequire = createRequire(join(resolve(workspaceRoot), '__canon_node_loader__.js'));
  const makeTranspileOpts = (absFile: string): ts.CompilerOptions => {
    const fileOpts = resolver !== undefined ? resolver.getContextForFile(absFile).options : compilerOptions;
    return {
      ...fileOpts,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      moduleResolution: fileOpts.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
      verbatimModuleSyntax: false,
      isolatedModules: false,
      sourceMap: false,
      inlineSourceMap: false,
      declaration: false,
    };
  };
  let seq = 0;

  const stageFile = (absPath: string, overrideSrc?: string): string => {
    const key = resolve(absPath);
    const existing = stagedBySource.get(key);
    if (existing !== undefined) return existing;
    const outMjs = join(stageDir, `m_${++seq}.mjs`);
    stagedBySource.set(key, outMjs);
    const src = overrideSrc ?? readFileSync(key, 'utf8');
    const transpileOpts = makeTranspileOpts(key);
    const transpiled = ts.transpileModule(src, { fileName: key, compilerOptions: transpileOpts });
    const rewritten = collectSpecifierRewrites(transpiled.outputText, outMjs, (spec) => {
      const res = resolveImportSpecifier(spec, key, workspaceRoot, transpileOpts, wsRequire, resolver);
      if (res.kind === 'keep') return null;
      if (res.kind === 'rewrite') return res.href;
      return pathToFileURL(stageFile(res.path)).href;
    });
    writeFileSync(outMjs, rewritten, 'utf8');
    return outMjs;
  };

  registerStageExitCleanup();
  mkdirSync(stageDir, { recursive: true });
  activeStageDirs.add(stageDir);
  try {
    const entryMjs = stageFile(entryAbsPath, inlineEntryCode);
    return (await import(pathToFileURL(entryMjs).href)) as Record<string, unknown>;
  } catch (err) {
    activeStageDirs.delete(stageDir);
    rmSync(stageDir, { recursive: true, force: true });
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
