import { posix as pathPosix } from 'node:path';
import type ts from 'typescript';
import { evaluateAutoBarrelViolation, matchesAutoBarrelRoots } from '../../core/config-boundaries-ergonomics.ts';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import { topoSortDag } from '../../core/resolver/topo.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { scopedBarrelApplies, scopedNoCyclesApplies } from './canon_typescript.rules.canon.ts';
import { collectModuleSpecifiers } from './import-boundaries.ts';
import { addDiagWithDedup, resolveImportCandidates, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';

interface ImportEdge {
  readonly target: string;
  readonly node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
}

function resolveWorkspaceTargetFile(resolvedRel: string, sourceFiles: ReadonlyMap<string, ts.SourceFile>): string | null {
  const clean = toPosixPath(resolvedRel);
  if (sourceFiles.has(clean)) return clean;
  for (const cand of resolveImportCandidates(clean)) {
    if (sourceFiles.has(cand)) return cand;
  }
  return null;
}

function ancestorDirsOuterToInner(filePath: string): string[] {
  const dirs: string[] = [];
  let cur = pathPosix.dirname(filePath);
  while (cur !== '.' && cur !== '' && cur !== '/') {
    dirs.push(cur);
    cur = pathPosix.dirname(cur);
  }
  return dirs.reverse();
}

function matchesAnyScope(normPath: string, patterns: readonly string[]): boolean {
  return patterns.some(pat => matchesOwnedPathPattern(normPath, pat) || matchesGlobPattern(normPath, pat));
}

/**
 * Checks workspace-wide or scoped `[boundaries].no_cycles` (`E516`, ignoring type-only edges)
 * and `[boundaries].barrel` encapsulation (`E517`, skipping `test_patterns` and `except` importers).
 */
export function checkImportCyclesAndBarrels(ctx: TargetAnalysisContext, ws: TsTargetWorkspace): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const ncRule =
    ctx.config.boundaries.no_cycles_rule ?? (ctx.config.boundaries.no_cycles === true ? { folders: [], except: [] } : undefined);
  const barrelRules =
    ctx.config.boundaries.barrel_rules ??
    (ctx.config.boundaries.barrel !== undefined ? [{ file: ctx.config.boundaries.barrel, folders: [], except: [] }] : []);
  const autoBarrel = ctx.config.boundaries.auto_barrel;
  if (ncRule === undefined && barrelRules.length === 0 && autoBarrel === undefined) return diags;

  const testPatterns = ctx.config.hygiene.test_patterns;
  const barrelRuleDirs = barrelRules.map(rule => {
    const dirs = new Set<string>();
    for (const normPath of ws.sourceFiles.keys()) {
      const dir = pathPosix.dirname(normPath);
      if (dir === '.' || dir === '' || pathPosix.basename(normPath) !== rule.file) continue;
      if (rule.folders.length === 0 || matchesAnyScope(dir, rule.folders) || matchesAnyScope(`${dir}/`, rule.folders)) {
        dirs.add(dir);
      }
    }
    return { rule, dirs };
  });
  const autoBarrelDirs = new Set<string>();
  if (autoBarrel !== undefined) {
    for (const normPath of ws.sourceFiles.keys()) {
      const dir = pathPosix.dirname(normPath);
      if (dir === '.' || dir === '' || pathPosix.basename(normPath) !== autoBarrel.file) continue;
      if (matchesAutoBarrelRoots(dir, autoBarrel.roots)) {
        autoBarrelDirs.add(dir);
      }
    }
  }

  const inCycleScope = (fp: string): boolean => {
    if (ncRule === undefined) return false;
    const inFolders = ncRule.folders.length === 0 || matchesAnyScope(fp, ncRule.folders);
    const inExcept = matchesAnyScope(fp, ncRule.except);
    return scopedNoCyclesApplies(true, inFolders, inExcept);
  };

  const adj = new Map<string, ImportEdge[]>();
  const flaggedBarrelTargets = new Set<string>();
  const sortedFiles = [...ws.sourceFiles.keys()].sort(compareCodePoints);

  for (const normPath of sortedFiles) {
    const sf = ws.sourceFiles.get(normPath)!;
    const isTestImporter = testPatterns.some(pat => matchesGlobPattern(normPath, pat));
    const importerInCycleScope = inCycleScope(normPath);
    const edges: ImportEdge[] = [];

    for (const { specifier, node, isTypeOnly } of collectModuleSpecifiers(sf)) {
      const resolvedRel = ws.resolveModule(normPath, specifier);
      if (resolvedRel === null) continue;
      const targetFile = resolveWorkspaceTargetFile(resolvedRel, ws.sourceFiles);
      if (targetFile === null || targetFile === normPath) continue;

      if (importerInCycleScope && !isTypeOnly && inCycleScope(targetFile)) {
        edges.push({ target: targetFile, node });
      }

      if (barrelRuleDirs.length > 0 || autoBarrelDirs.size > 0) {
        const edgeKey = `${normPath}\0${targetFile}`;
        if (!flaggedBarrelTargets.has(edgeKey)) {
          const ancestors = ancestorDirsOuterToInner(targetFile);
          let flagged = false;
          for (const { rule, dirs } of barrelRuleDirs) {
            if (flagged || dirs.size === 0) continue;
            const impExcept = matchesAnyScope(normPath, rule.except);
            for (const dir of ancestors) {
              const dirInFolders = dirs.has(dir);
              const isSameDir = normPath.startsWith(`${dir}/`);
              const expectedBarrel = `${dir}/${rule.file}`;
              const isBarrelTarget = targetFile === expectedBarrel;
              if (scopedBarrelApplies(dirInFolders, impExcept, isTestImporter, isSameDir, isBarrelTarget)) {
                flaggedBarrelTargets.add(edgeKey);
                flagged = true;
                addDiagWithDedup(
                  seen,
                  diags,
                  'E517',
                  normPath,
                  spanFromTsNode(sf, node),
                  `Import "${targetFile}" bypasses barrel "${expectedBarrel}" from "${normPath}".`,
                );
                break;
              }
            }
          }
          if (!flagged && autoBarrel !== undefined && autoBarrelDirs.size > 0) {
            for (const dir of ancestors) {
              if (!autoBarrelDirs.has(dir)) continue;
              if (evaluateAutoBarrelViolation(normPath, targetFile, dir, autoBarrel.file, autoBarrel, isTestImporter)) {
                flaggedBarrelTargets.add(edgeKey);
                const expectedBarrel = `${dir}/${autoBarrel.file}`;
                addDiagWithDedup(
                  seen,
                  diags,
                  'E517',
                  normPath,
                  spanFromTsNode(sf, node),
                  `Import "${targetFile}" bypasses barrel "${expectedBarrel}" from "${normPath}".`,
                );
                break;
              }
            }
          }
        }
      }
    }

    if (importerInCycleScope && edges.length > 0) {
      adj.set(normPath, edges);
    }
  }

  if (ncRule !== undefined) {
    topoSortDag(
      sortedFiles.filter(inCycleScope),
      node => (adj.get(node) ?? []).map(e => e.target),
      (cycle, head) => {
        const nextNode = cycle[1];
        const edge = (adj.get(head) ?? []).find(e => e.target === nextNode) ?? adj.get(head)?.[0];
        const sf = ws.sourceFiles.get(head)!;
        const span =
          edge !== undefined
            ? spanFromTsNode(sf, edge.node)
            : { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
        addDiagWithDedup(seen, diags, 'E516', head, span, `Circular import detected: ${cycle.join(' -> ')}.`);
      },
    );
  }
  return diags;
}
