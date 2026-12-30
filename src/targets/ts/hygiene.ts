import ts from 'typescript';
import type { PipelineFunctionProfile, SubBlockCloneSkeleton } from '../../core/clone-pipeline.ts';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import { resolvePipelineClonesMode } from '../../core/config-hygiene.ts';
import { type Diagnostic } from '../../core/diagnostics.ts';
import { runTargetHygienePipeline, type TargetHygieneFileView } from '../../core/hygiene-pipeline.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import type { CodeSurfaceDelta, TargetAnalysisContext, TargetCodeSurfaceContext } from '../../core/target.ts';
import { extractTsPipelineArtifacts } from './ast-pipeline.ts';
import { extractFunctionSkeletons, findSimilarFunctionsAgainstCorpus, type FunctionSkeleton } from './ast-skeleton.ts';
import { analyzeTsAdapterHonesty } from './code-hygiene-honesty.ts';
import { analyzeTsAdapterLints } from './code-hygiene-adapter-lints.ts';
import { analyzeTsCodeIslands } from './code-hygiene-islands.ts';
import { analyzeTsPolicyShadows } from './code-hygiene-policy.ts';
import { analyzeTsTestHygiene } from './code-hygiene-tests.ts';
import { analyzeTsContractDuplicates } from './contract-dupes.ts';
import { measureTsBranchDepth } from './glue-checks.ts';
import { isGeneratedHygieneExempt, loadWorkspaceGeneratedLockMap } from './hygiene-lock.ts';
import { analyzeUnusedPubCallers } from './pub-callers.ts';
import type { TsFamilyTargetFlavor } from './target-match.ts';
import { createTsSourceCache, type TsSourceCache } from './ts-source-cache.ts';

function createBackedSourceCache(parsedCache?: Map<string, ts.SourceFile>): TsSourceCache {
  if (parsedCache === undefined) return createTsSourceCache();
  return {
    get(filePath: string, content: string): ts.SourceFile {
      const key = toPosixPath(filePath);
      const cached = parsedCache.get(key);
      if (cached !== undefined && cached.text === content) {
        return cached;
      }
      const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
      parsedCache.set(key, sf);
      return sf;
    },
  };
}

interface ParsedTsHygieneFile extends TargetHygieneFileView {
  readonly sf: ts.SourceFile | null;
}

const TS_FILE_RE = /\.(ts|tsx|mts|cts)$/;
const JS_FILE_RE = /\.(js|jsx|mjs|cjs)$/;

export function analyzeTsHygiene(
  ctx: TargetAnalysisContext,
  parsedCache?: Map<string, ts.SourceFile>,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): readonly Diagnostic[] {
  const lockMap = loadWorkspaceGeneratedLockMap(ctx.workspaceRoot);
  const sharedParsedCache = parsedCache ?? (ctx as { readonly tsParsedCache?: Map<string, ts.SourceFile> }).tsParsedCache;
  const sourceCache = createBackedSourceCache(sharedParsedCache);
  const codeRe = targetFlavor === 'javascript' ? JS_FILE_RE : TS_FILE_RE;

  return runTargetHygienePipeline<ParsedTsHygieneFile, FunctionSkeleton>(ctx, {
    targetId: targetFlavor,
    lockMap,
    minSizeRatio: 0.7,
    isExempt: (normPath, content, c, genDirs) => isGeneratedHygieneExempt(normPath, content, c.config, genDirs, lockMap),
    isCodeFile: normPath => codeRe.test(normPath),
    measureBranchDepth: file => (file.sf !== null ? measureTsBranchDepth(file.sf) : 0),
    parseFiles: files =>
      files.map(file => ({ ...file, sf: codeRe.test(file.normPath) ? sourceCache.get(file.normPath, file.content) : null })),
    extract: (files, floorMinNodes, c) => {
      const skeletons: FunctionSkeleton[] = [];
      const subBlocks: SubBlockCloneSkeleton[] = [];
      const pipelineProfiles: PipelineFunctionProfile[] = [];
      const pipelineEnabled = resolvePipelineClonesMode(c.config.hygiene) !== 'off';
      for (const file of files) {
        if (file.sf === null) continue;
        if (floorMinNodes > 0) {
          skeletons.push(...extractFunctionSkeletons(file.normPath, file.content, floorMinNodes, file.sf));
        }
        if (pipelineEnabled) {
          const artifacts = extractTsPipelineArtifacts(file.normPath, file.sf);
          subBlocks.push(...artifacts.subBlocks);
          pipelineProfiles.push(...artifacts.pipelineProfiles);
        }
      }
      return { skeletons, subBlocks, pipelineProfiles };
    },
    analyzeTail: (c, _files, genDirs, lm) => {
      const diags: Diagnostic[] = [];
      analyzeTsContractDuplicates(c, genDirs, lm, sourceCache, diags);
      analyzeUnusedPubCallers(c, genDirs, lm, diags, sourceCache, targetFlavor);
      analyzeTsPolicyShadows(c, genDirs, lm, sourceCache, diags);
      analyzeTsAdapterHonesty(c, genDirs, lm, sourceCache, diags);
      analyzeTsAdapterLints(c, genDirs, lm, sourceCache, diags);
      analyzeTsCodeIslands(c, genDirs, lm, sourceCache, diags);
      analyzeTsTestHygiene(c, genDirs, lm, sourceCache, diags);
      return diags;
    },
  });
}

interface ExtractedSurface {
  readonly exports: ReadonlySet<string>;
  readonly types: ReadonlySet<string>;
  readonly tables: ReadonlySet<string>;
}

const TABLE_FACTORY_NAMES = new Set(['pgTable', 'sqliteTable', 'mysqlTable']);

function isTableInitializer(expr: ts.Expression | undefined): boolean {
  if (expr === undefined || !ts.isCallExpression(expr)) return false;
  if (ts.isIdentifier(expr.expression)) {
    return TABLE_FACTORY_NAMES.has(expr.expression.text);
  }
  if (ts.isPropertyAccessExpression(expr.expression)) {
    return TABLE_FACTORY_NAMES.has(expr.expression.name.text);
  }
  return false;
}

function extractTsSurface(filePath: string, content: string): ExtractedSurface {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const exports = new Set<string>();
  const types = new Set<string>();
  const tables = new Set<string>();

  for (const stmt of sf.statements) {
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExported = modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;

    if (ts.isExportDeclaration(stmt) && stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        exports.add(el.name.text);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        if (isExported) exports.add(decl.name.text);
        if (isTableInitializer(decl.initializer)) tables.add(decl.name.text);
      }
    } else if (isExported) {
      if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name !== undefined) {
        exports.add(stmt.name.text);
      } else if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name !== undefined) {
        types.add(stmt.name.text);
      }
    }
  }
  return { exports, types, tables };
}

function maxControlNesting(node: ts.Node, depth = 0): number {
  let maxDepth = depth;
  const isControl =
    ts.isIfStatement(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isSwitchStatement(node) ||
    ts.isTryStatement(node);
  const nextDepth = isControl ? depth + 1 : depth;
  if (nextDepth > maxDepth) maxDepth = nextDepth;
  ts.forEachChild(node, child => {
    if (ts.isFunctionLike(child)) return;
    const childMax = maxControlNesting(child, nextDepth);
    if (childMax > maxDepth) maxDepth = childMax;
  });
  return maxDepth;
}

function collectCommentSuppressions(filePath: string, content: string, sf: ts.SourceFile, warnings: string[]): void {
  const seenOffsets = new Set<number>();
  const checkComment = (pos: number, end: number): void => {
    if (seenOffsets.has(pos)) return;
    seenOffsets.add(pos);
    const commentText = content.slice(pos, end);
    const match = /@ts-(ignore|nocheck)/.exec(commentText);
    if (match !== null) {
      const line = ts.getLineAndCharacterOfPosition(sf, pos).line + 1;
      warnings.push(`${filePath}:${line}: contains @ts-${match[1]}`);
    }
  };

  const scanAt = (node: ts.Node): void => {
    ts.forEachLeadingCommentRange(content, node.getFullStart(), (pos, end) => {
      checkComment(pos, end);
    });
    ts.forEachTrailingCommentRange(content, node.getEnd(), (pos, end) => {
      checkComment(pos, end);
    });
    if (ts.isBlock(node) && node.statements.length === 0) {
      for (const child of node.getChildren(sf)) {
        ts.forEachLeadingCommentRange(content, child.getFullStart(), (pos, end) => {
          checkComment(pos, end);
        });
      }
    }
    ts.forEachChild(node, scanAt);
  };

  scanAt(sf);
  ts.forEachLeadingCommentRange(content, sf.endOfFileToken.getFullStart(), (pos, end) => {
    checkComment(pos, end);
  });
}

function collectPatchSmells(filePath: string, content: string, warnings: string[]): void {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  collectCommentSuppressions(filePath, content, sf, warnings);

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      if (node.body !== undefined) {
        const start = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
        const end = ts.getLineAndCharacterOfPosition(sf, node.getEnd()).line + 1;
        const fnLines = end - start + 1;
        const fnName =
          (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined && ts.isIdentifier(node.name)
            ? node.name.text
            : '<anonymous>';
        if (fnLines > 80) {
          warnings.push(`${filePath}:${start}: function "${fnName}" is ${fnLines} lines (> 80)`);
        }
        const depth = maxControlNesting(node.body, 0);
        if (depth >= 5) {
          warnings.push(`${filePath}:${start}: function "${fnName}" has nesting depth ${depth} (>= 5)`);
        }
      }
    } else if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
      warnings.push(`${filePath}:${line}: explicit "any" type annotation`);
    } else if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const line = ts.getLineAndCharacterOfPosition(sf, node.getStart(sf, false)).line + 1;
      warnings.push(`${filePath}:${line}: empty catch block`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function normalizeSmellSignature(filePath: string, warning: string): string {
  const prefix = `${filePath}:`;
  if (warning.startsWith(prefix)) {
    const rest = warning.slice(prefix.length);
    const colonIdx = rest.indexOf(': ');
    if (colonIdx !== -1) {
      return `${filePath}::${rest.slice(colonIdx + 2)}`;
    }
  }
  return `${filePath}::${warning}`;
}

/**
 * Computes structural TypeScript code-surface changes (`newExports`, `newTypes`, `newTables`)
 * and per-file patch-smell warnings across changed files for `canon diff --json`.
 */
export function analyzeTsCodeSurface(
  ctx: TargetCodeSurfaceContext,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): CodeSurfaceDelta {
  const codeRe = targetFlavor === 'javascript' ? JS_FILE_RE : TS_FILE_RE;
  const newExports: string[] = [];
  const newTypes: string[] = [];
  const newTables: string[] = [];
  const warnings: string[] = [];

  const testPatterns = ctx.config.hygiene.test_patterns;
  const codegenDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = ctx.workspaceRoot !== undefined ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const isNonTestTs = (p: string): boolean => {
    const norm = toPosixPath(p);
    return codeRe.test(norm) && !testPatterns.some(pat => matchesGlobPattern(norm, pat));
  };
  const nearMinNodes = 25;
  const changedQueries: FunctionSkeleton[] = [];

  for (const changed of ctx.changedFiles) {
    if (!codeRe.test(changed.path)) continue;
    const head = changed.headContent;
    if (head === undefined) continue;
    if (isGeneratedHygieneExempt(toPosixPath(changed.path), head, ctx.config, codegenDirs, lockMap)) continue;
    const base = changed.baseContent ?? '';

    const basePath = changed.previousPath ?? changed.path;
    const baseSurface =
      base.length > 0
        ? extractTsSurface(basePath, base)
        : { exports: new Set<string>(), types: new Set<string>(), tables: new Set<string>() };
    const headSurface = extractTsSurface(changed.path, head);

    for (const exp of headSurface.exports) {
      if (!baseSurface.exports.has(exp)) newExports.push(`${changed.path}::${exp}`);
    }
    for (const t of headSurface.types) {
      if (!baseSurface.types.has(t)) newTypes.push(`${changed.path}::${t}`);
    }
    for (const tbl of headSurface.tables) {
      if (!baseSurface.tables.has(tbl)) newTables.push(`${changed.path}::${tbl}`);
    }

    const baseSmellCounts = new Map<string, number>();
    if (base.length > 0) {
      const baseSmells: string[] = [];
      collectPatchSmells(basePath, base, baseSmells);
      for (const w of baseSmells) {
        const sig = normalizeSmellSignature(basePath, w);
        baseSmellCounts.set(sig, (baseSmellCounts.get(sig) ?? 0) + 1);
      }
    }

    const headSmells: string[] = [];
    collectPatchSmells(changed.path, head, headSmells);
    for (const w of headSmells) {
      const sig = normalizeSmellSignature(changed.path, w);
      const remaining = baseSmellCounts.get(sig) ?? 0;
      if (remaining > 0) {
        baseSmellCounts.set(sig, remaining - 1);
      } else {
        warnings.push(w);
      }
    }

    if (isNonTestTs(changed.path)) {
      const baseFnKeys = new Set(
        (base.length > 0 ? extractFunctionSkeletons(basePath, base, nearMinNodes) : []).map(s => `${s.name}::${s.exactKey}`),
      );
      for (const s of extractFunctionSkeletons(changed.path, head, nearMinNodes)) {
        if (!baseFnKeys.has(`${s.name}::${s.exactKey}`)) changedQueries.push(s);
      }
    }
  }

  if (changedQueries.length > 0) {
    const contentByPath = new Map<string, string>();
    for (const wf of ctx.workspaceFiles ?? []) {
      if (isNonTestTs(wf.path)) contentByPath.set(wf.path, wf.content);
    }
    for (const cf of ctx.changedFiles) {
      if (isNonTestTs(cf.path) && cf.headContent !== undefined) contentByPath.set(cf.path, cf.headContent);
    }
    const corpus: FunctionSkeleton[] = [];
    for (const [p, text] of contentByPath) {
      corpus.push(...extractFunctionSkeletons(p, text, nearMinNodes));
    }
    const nearPairs = findSimilarFunctionsAgainstCorpus(changedQueries, corpus, {
      minNodes: nearMinNodes,
      minSimilarity: 0.85,
      minSizeRatio: 0.65,
      allowlist: ctx.config.hygiene.clone_allowlist,
    });
    for (const p of nearPairs) {
      warnings.push(
        `${p.a.file}:${p.a.line}: function "${p.a.name}" is ${Math.round(p.similarity * 100)}% AST-similar to ${p.b.file}:${p.b.line} "${p.b.name}"`,
      );
    }
  }

  return {
    newExports: newExports.sort(compareCodePoints),
    newTypes: newTypes.sort(compareCodePoints),
    newTables: newTables.sort(compareCodePoints),
    warnings,
  };
}
