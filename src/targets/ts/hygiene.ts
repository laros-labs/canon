import ts from 'typescript';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../../core/diagnostics.ts';
import { collectBoundAdapterCandidatePaths, countLines } from '../../core/hygiene-canon.ts';
import { attachCloneMembers } from '../../core/hygiene-ratchet.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import type { CodeSurfaceDelta, TargetAnalysisContext, TargetCodeSurfaceContext } from '../../core/target.ts';
import { findNearTsClonePairs } from './ast-clones.ts';
import { analyzeTsAdapterHonesty } from './code-hygiene-honesty.ts';
import { analyzeTsCodeIslands } from './code-hygiene-islands.ts';
import { analyzeTsPolicyShadows } from './code-hygiene-policy.ts';
import { analyzeTsTestHygiene } from './code-hygiene-tests.ts';
import { analyzeTsContractDuplicates } from './contract-dupes.ts';
import { isGeneratedHygieneExempt, loadWorkspaceGeneratedLockMap } from './hygiene-lock.ts';
import { analyzeUnusedPubCallers } from './pub-callers.ts';
import { createTsSourceCache, type TsSourceCache } from './ts-source-cache.ts';
import {
  extractFunctionSkeletons,
  findExactCloneGroups,
  findSimilarFunctionsAgainstCorpus,
  type FunctionSkeleton,
} from './ast-skeleton.ts';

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

export function analyzeTsHygiene(ctx: TargetAnalysisContext, parsedCache?: Map<string, ts.SourceFile>): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const { max_code_lines, max_test_lines, max_adapter_lines, test_patterns, min_clone_nodes, clone_allowlist } = ctx.config.hygiene;
  const adapterCandidates = collectBoundAdapterCandidatePaths(ctx.program, false);
  const codegenDirs = collectCodegenOutputDirs(ctx.config);
  const lockMap = loadWorkspaceGeneratedLockMap(ctx.workspaceRoot);
  const sharedParsedCache = parsedCache ?? (ctx as { readonly tsParsedCache?: Map<string, ts.SourceFile> }).tsParsedCache;
  const sourceCache = createBackedSourceCache(sharedParsedCache);

  if (max_code_lines !== undefined || max_test_lines !== undefined || max_adapter_lines !== undefined) {
    for (const file of ctx.files) {
      const normPath = toPosixPath(file.path);
      if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
      const isAdapter = adapterCandidates.has(normPath);
      const isTest = test_patterns.some(pat => matchesGlobPattern(normPath, pat));
      const limit = isAdapter && max_adapter_lines !== undefined ? max_adapter_lines : isTest ? max_test_lines : max_code_lines;
      if (limit === undefined) continue;
      const lines = countLines(file.content);
      if (lines > limit) {
        const label = isAdapter && max_adapter_lines !== undefined ? 'Adapter' : isTest ? 'Test' : 'Source';
        const span = makeSpan({ line: limit + 1, col: 1, offset: 0 }, { line: lines, col: 1, offset: file.content.length });
        diags.push(
          makeDiagnostic('W514', file.path, span, `${label} file "${file.path}" has ${lines} lines (limit ${limit}).`, {
            severity: 'warning',
          }),
        );
      }
    }
  }
  if (min_clone_nodes !== undefined) {
    const skeletons: FunctionSkeleton[] = [];
    for (const file of ctx.files) {
      if (!/\.(ts|tsx|mts|cts)$/.test(file.path)) continue;
      const normPath = toPosixPath(file.path);
      if (isGeneratedHygieneExempt(normPath, file.content, ctx.config, codegenDirs, lockMap)) continue;
      const isAdapter = adapterCandidates.has(normPath);
      if (!isAdapter && test_patterns.some(pat => matchesGlobPattern(normPath, pat))) continue;
      skeletons.push(...extractFunctionSkeletons(normPath, file.content, min_clone_nodes, sourceCache.get(normPath, file.content)));
    }
    const cloneGroups = findExactCloneGroups(skeletons, { minNodes: min_clone_nodes, allowlist: clone_allowlist });
    for (const group of cloneGroups) {
      const anchor = group.members[0]!;
      const peers = group.members
        .slice(1, 4)
        .map(m => `"${m.name}" in "${m.file}:${m.line}"`)
        .join(', ');
      const message =
        group.members.length === 2
          ? `Duplicate AST skeleton (${anchor.nodeCount} nodes): "${anchor.name}" in "${anchor.file}:${anchor.line}" matches ${peers}.`
          : `Duplicate AST skeleton (${anchor.nodeCount} nodes, ${group.members.length} occurrences): "${anchor.name}" in "${anchor.file}:${anchor.line}" matches ${peers}${group.members.length > 4 ? `, and ${group.members.length - 4} more` : ''}.`;
      diags.push(
        attachCloneMembers(
          makeDiagnostic(
            'W515',
            anchor.file,
            makeSpan({ line: anchor.line, col: 1, offset: 0 }, { line: anchor.endLine, col: 1, offset: 0 }),
            message,
            { severity: 'warning' },
          ),
          group.members.map(m => `${m.file}::${m.name}`),
        ),
      );
    }
    const nearPct = ctx.config.hygiene.near_clone_pct;
    if (nearPct !== undefined) {
      const nearPairs = findNearTsClonePairs(skeletons, min_clone_nodes, nearPct / 100, clone_allowlist);
      for (const pair of nearPairs) {
        const pct = Math.round(pair.similarity * 100);
        diags.push(
          attachCloneMembers(
            makeDiagnostic(
              'W515',
              pair.a.file,
              makeSpan({ line: pair.a.line, col: 1, offset: 0 }, { line: pair.a.endLine, col: 1, offset: 0 }),
              `Near-duplicate AST skeleton (${pct}% similar, ${pair.a.nodeCount}/${pair.b.nodeCount} nodes): "${pair.a.name}" in "${pair.a.file}:${pair.a.line}" resembles "${pair.b.name}" in "${pair.b.file}:${pair.b.line}".`,
              { severity: 'warning' },
            ),
            [`${pair.a.file}::${pair.a.name}`, `${pair.b.file}::${pair.b.name}`],
          ),
        );
      }
    }
  }
  analyzeTsContractDuplicates(ctx, codegenDirs, lockMap, sourceCache, diags);
  analyzeUnusedPubCallers(ctx, codegenDirs, lockMap, diags, sourceCache);
  analyzeTsPolicyShadows(ctx, codegenDirs, lockMap, sourceCache, diags);
  analyzeTsAdapterHonesty(ctx, codegenDirs, lockMap, sourceCache, diags);
  analyzeTsCodeIslands(ctx, codegenDirs, lockMap, sourceCache, diags);
  analyzeTsTestHygiene(ctx, codegenDirs, lockMap, sourceCache, diags);
  return diags;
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
export function analyzeTsCodeSurface(ctx: TargetCodeSurfaceContext): CodeSurfaceDelta {
  const newExports: string[] = [];
  const newTypes: string[] = [];
  const newTables: string[] = [];
  const warnings: string[] = [];

  const testPatterns = ctx.config.hygiene.test_patterns;
  const codegenDirs = collectCodegenOutputDirs(ctx.config);
  const lockMap = ctx.workspaceRoot !== undefined ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const isNonTestTs = (p: string): boolean => {
    const norm = toPosixPath(p);
    return /\.(ts|tsx|mts|cts)$/.test(norm) && !testPatterns.some(pat => matchesGlobPattern(norm, pat));
  };
  const nearMinNodes = 25;
  const changedQueries: FunctionSkeleton[] = [];

  for (const changed of ctx.changedFiles) {
    if (!/\.(ts|tsx|mts|cts)$/.test(changed.path)) continue;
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
