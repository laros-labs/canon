import { posix as pathPosix } from 'node:path';
import ts from 'typescript';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import {
  type SourceFileInput,
  type TargetReuseContext,
  type TargetReuseResult,
  type TargetReuseSuggestion,
} from '../../core/target.ts';
import { clauseMatchesTsFamilyTarget, type TsFamilyTargetFlavor } from './target-match.ts';
import { duplicatePromotionVerdict } from '../../core/task/canon_task.rules.canon.ts';
import { extractFunctionSkeletons, isClonePairAllowed, multisetJaccard, type FunctionSkeleton } from './ast-skeleton.ts';
import { isGeneratedHygieneExempt, loadWorkspaceGeneratedLockMap } from './hygiene-lock.ts';
import { buildOwnedFolders, collectModuleSpecifiers } from './import-boundaries.ts';
import {
  collectNamedFunctionsInFile,
  getCallSignatureKey,
  getTargetExportedBindings,
  isBoundaryLegalImport,
  type ExportedTsFnInfo,
} from './reuse-types.ts';
import { createTsTargetWorkspace, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';

function isTestOrGenFile(
  relPath: string,
  content: string,
  ctx: TargetReuseContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): boolean {
  const clean = toPosixPath(relPath);
  if (isGeneratedHygieneExempt(clean, content, ctx.config, codegenDirs, lockMap)) return true;
  return ctx.config.hygiene.test_patterns.some(pat => matchesGlobPattern(clean, pat));
}

function relativeImportSpecifier(fromFile: string, toFile: string): string {
  const fromDir = pathPosix.dirname(toPosixPath(fromFile));
  let rel = pathPosix.relative(fromDir, toPosixPath(toFile));
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function getBoundSourceFile(ws: TsTargetWorkspace, rawSf: ts.SourceFile): ts.SourceFile {
  return ws.program.getSourceFile(rawSf.fileName) ?? rawSf;
}

function collectExportedFunctions(
  ws: TsTargetWorkspace,
  ctx: TargetReuseContext,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
): ExportedTsFnInfo[] {
  const out: ExportedTsFnInfo[] = [];
  for (const [relPath, rawSf] of ws.sourceFiles) {
    const sf = getBoundSourceFile(ws, rawSf);
    if (isTestOrGenFile(relPath, sf.text, ctx, codegenDirs, lockMap)) continue;
    const exportedMap = getTargetExportedBindings(sf);
    if (exportedMap.size === 0) continue;
    const skelByNameAndLine = new Map<string, FunctionSkeleton>();
    for (const sk of extractFunctionSkeletons(relPath, sf.text, 20)) {
      skelByNameAndLine.set(`${sk.name}:${sk.line}`, sk);
    }

    const pushExp = (name: string, sigNode: ts.Node, declNode: ts.Node): void => {
      const exportName = exportedMap.get(name);
      if (exportName === undefined) return;
      const sig = getCallSignatureKey(sigNode, ws);
      const line = ts.getLineAndCharacterOfPosition(sf, declNode.getStart(sf, false)).line + 1;
      const skeleton = skelByNameAndLine.get(`${name}:${line}`);
      if (sig === null && skeleton === undefined) return;
      out.push({
        file: relPath,
        name,
        exportName,
        line,
        sigKey: sig?.sigKey ?? '',
        sigText: sig?.sigText ?? '(...)',
        hasDomainType: sig?.hasDomainType ?? false,
        domainNames: sig?.domainNames ?? [],
        skeleton,
      });
    };

    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && stmt.body !== undefined) {
        pushExp(stmt.name.text, stmt, stmt);
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || decl.initializer === undefined) continue;
          if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
            pushExp(decl.name.text, decl.initializer, decl);
          }
        }
      }
    }
  }
  return out;
}

function findSatisfiedTsMustReuse(
  ctx: TargetReuseContext,
  ws: TsTargetWorkspace,
  codegenDirs: readonly string[],
  lockMap: ReadonlyMap<string, string> | null,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): string[] {
  const targets: { readonly key: string; readonly targetFile: string; readonly exportName: string }[] = [];
  for (const ref of ctx.mustReuseRefs) {
    const areaEnv = ctx.program.areas.get(ref.area);
    if (areaEnv === undefined) continue;
    for (const cl of areaEnv.header.clauses) {
      if (cl.kind !== 'binds_fn' || cl.name.name !== ref.symbol) continue;
      if (!clauseMatchesTsFamilyTarget(cl.forTarget?.name, targetFlavor)) continue;
      const resolved = ws.resolveModule(areaEnv.file, cl.endpoint.module.value, true, true);
      if (resolved !== null) {
        targets.push({ key: `${ref.area}::${ref.symbol}`, targetFile: toPosixPath(resolved), exportName: cl.endpoint.exportName.name });
      }
    }
  }
  if (targets.length === 0) return [];

  const satisfied = new Set<string>();
  for (const changed of ctx.changedFiles) {
    const norm = toPosixPath(changed.path);
    const rawSf = ws.sourceFiles.get(norm);
    if (rawSf === undefined) continue;
    const sf = getBoundSourceFile(ws, rawSf);
    if (isTestOrGenFile(norm, sf.text, ctx, codegenDirs, lockMap)) continue;

    const importedIds = new Map<string, string>();
    for (const spec of collectModuleSpecifiers(sf)) {
      const resFile = ws.resolveModule(norm, spec.specifier);
      if (resFile === null) continue;
      const decl = spec.node.parent;
      if (ts.isImportDeclaration(decl) && decl.importClause?.namedBindings && ts.isNamedImports(decl.importClause.namedBindings)) {
        for (const el of decl.importClause.namedBindings.elements) {
          importedIds.set(el.name.text, `${toPosixPath(resFile)}::${el.propertyName?.text ?? el.name.text}`);
        }
      }
    }

    const walkCalls = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        let sym: ts.Symbol | undefined;
        try {
          sym = ws.checker.getSymbolAtLocation(node.expression);
          if (sym !== undefined && (sym.flags & ts.SymbolFlags.Alias) !== 0) {
            sym = ws.checker.getAliasedSymbol(sym);
          }
        } catch {
          sym = undefined;
        }
        for (const t of targets) {
          const hitByChecker =
            sym !== undefined &&
            sym.name === t.exportName &&
            (sym.declarations ?? []).some(d => ws.relInsideRoot(d.getSourceFile().fileName) === t.targetFile);
          const hitByImport =
            ts.isIdentifier(node.expression) && importedIds.get(node.expression.text) === `${t.targetFile}::${t.exportName}`;
          if (hitByChecker || hitByImport) satisfied.add(t.key);
        }
      }
      ts.forEachChild(node, walkCalls);
    };
    walkCalls(sf);
  }
  return [...satisfied];
}

/**
 * Performs TypeScript `ts.TypeChecker` reuse discovery, `binds fn` call-graph checks (`must_reuse`),
 * and AST-skeleton / domain-signature duplicate detection (`W515` / `E709`).
 */
export function analyzeTsReuse(
  ctx: TargetReuseContext,
  targetFlavor: TsFamilyTargetFlavor = 'typescript',
): TargetReuseResult {
  const codeFileRe = targetFlavor === 'javascript' ? /\.(?:js|jsx|mjs|cjs)$/ : /\.(ts|tsx|mts|cts)$/;
  const filesWithChanged: SourceFileInput[] = [...ctx.files];
  const fileSet = new Set(ctx.files.map(f => toPosixPath(f.path)));
  for (const c of ctx.changedFiles) {
    const p = toPosixPath(c.path);
    if (c.headContent !== undefined && !fileSet.has(p)) filesWithChanged.push({ path: p, content: c.headContent });
  }

  const ws = createTsTargetWorkspace({
    program: ctx.program,
    config: ctx.config,
    workspaceRoot: ctx.workspaceRoot,
    files: filesWithChanged,
  }, targetFlavor);
  const ownedFolders = buildOwnedFolders({
    program: ctx.program,
    config: ctx.config,
    workspaceRoot: ctx.workspaceRoot,
    files: filesWithChanged,
  });

  const codegenDirs = collectCodegenOutputDirs(ctx.config, ctx.program);
  const lockMap = loadWorkspaceGeneratedLockMap(ctx.workspaceRoot);
  const exportedFns = collectExportedFunctions(ws, ctx, codegenDirs, lockMap);
  const domainSet = new Set(ctx.domainTypeNames);
  const suggestions: TargetReuseSuggestion[] = [];
  for (const fn of exportedFns) {
    const matched = fn.domainNames.filter(n => domainSet.has(n));
    if (matched.length > 0) {
      suggestions.push({ file: fn.file, exportName: fn.exportName, signature: `${fn.exportName}${fn.sigText}`, matchedTypes: matched });
    }
  }

  const satisfiedMustReuseKeys = findSatisfiedTsMustReuse(ctx, ws, codegenDirs, lockMap, targetFlavor);
  const diagnostics: Diagnostic[] = [];
  const isDuplicateError = duplicatePromotionVerdict(ctx.forbidReimplementation) === 'duplicate_error_e709';
  const diagCode = isDuplicateError ? 'E709' : 'W515';
  const severity = isDuplicateError ? 'error' : 'warning';
  const cloneAllowlist = ctx.config.hygiene.clone_allowlist;

  for (const changed of ctx.changedFiles) {
    const relPath = toPosixPath(changed.path);
    const rawSf = ws.sourceFiles.get(relPath);
    if (!codeFileRe.test(relPath) || rawSf === undefined) continue;
    const sf = getBoundSourceFile(ws, rawSf);
    if (isTestOrGenFile(relPath, sf.text, ctx, codegenDirs, lockMap)) continue;

    const baseFnNames = new Set<string>();
    if (changed.baseContent !== undefined && changed.baseContent.length > 0) {
      const baseSf = ts.createSourceFile(relPath, changed.baseContent, ts.ScriptTarget.Latest, true);
      const collectBaseNames = (n: ts.Node): void => {
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && ts.isIdentifier(n.name)) baseFnNames.add(n.name.text);
        else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) baseFnNames.add(n.name.text);
        ts.forEachChild(n, collectBaseNames);
      };
      collectBaseNames(baseSf);
    }

    const candidates = collectNamedFunctionsInFile(relPath, sf, ws).filter(c => !baseFnNames.has(c.name));
    for (const cand of candidates) {
      let matchedExisting: ExportedTsFnInfo | undefined;
      let matchReason = '';
      for (const ex of exportedFns) {
        if (ex.file === relPath && ex.name === cand.name) continue;
        if (!isBoundaryLegalImport(relPath, ex.file, ownedFolders, ctx)) continue;
        if (isClonePairAllowed({ file: relPath, name: cand.name }, { file: ex.file, name: ex.name }, cloneAllowlist)) {
          continue;
        }
        if (cand.skeleton !== undefined && ex.skeleton !== undefined) {
          const ratio = Math.min(cand.skeleton.nodeCount, ex.skeleton.nodeCount) / Math.max(cand.skeleton.nodeCount, ex.skeleton.nodeCount);
          if (ratio >= 0.65) {
            const sim = cand.skeleton.exactKey === ex.skeleton.exactKey ? 1 : multisetJaccard(cand.skeleton.shingles, ex.skeleton.shingles);
            if (sim >= 0.85) {
              matchedExisting = ex;
              matchReason = `AST skeleton similarity ${(sim * 100).toFixed(0)}% with "${ex.exportName}"`;
              break;
            }
          }
        }
        if (cand.hasDomainType && ex.hasDomainType && cand.sigKey === ex.sigKey) {
          matchedExisting = ex;
          matchReason = `matching domain-type signature with "${ex.exportName}"`;
          break;
        }
      }
      if (matchedExisting !== undefined) {
        const importPath = relativeImportSpecifier(relPath, matchedExisting.file);
        diagnostics.push(
          makeDiagnostic(
            diagCode,
            relPath,
            spanFromTsNode(sf, cand.node),
            `Function "${cand.name}" duplicates existing export "${matchedExisting.exportName}" in "${matchedExisting.file}" (${matchReason}).`,
            { severity, hint: `Import and reuse it via: import { ${matchedExisting.exportName} } from "${importPath}"` },
          ),
        );
      }
    }
  }

  return { diagnostics, satisfiedMustReuseKeys, suggestions };
}
