import { posix as pathPosix } from 'node:path';
import type ts from 'typescript';
import type { Diagnostic } from '../../core/diagnostics.ts';
import { matchesGlobPattern, toPosixPath } from '../../core/paths.ts';
import { topoSortDag } from '../../core/resolver/topo.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { compareCodePoints } from '../../core/tokens.ts';
import { collectModuleSpecifiers } from './import-boundaries.ts';
import { addDiagWithDedup, resolveImportCandidates, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';

interface ImportEdge {
  readonly target: string;
  readonly node: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral;
}

function resolveWorkspaceTargetFile(
  resolvedRel: string,
  sourceFiles: ReadonlyMap<string, ts.SourceFile>,
): string | null {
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

/**
 * Checks workspace-wide `[boundaries].no_cycles` (`E516`, ignoring type-only edges)
 * and `[boundaries].barrel` encapsulation (`E517`, skipping `test_patterns` importers).
 */
export function checkImportCyclesAndBarrels(
  ctx: TargetAnalysisContext,
  ws: TsTargetWorkspace,
): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const no_cycles = ctx.config.boundaries.no_cycles === true;
  const barrel = ctx.config.boundaries.barrel;
  if (!no_cycles && barrel === undefined) return diags;

  const testPatterns = ctx.config.hygiene.test_patterns;
  const barrelDirs = new Set<string>();
  if (barrel !== undefined) {
    for (const normPath of ws.sourceFiles.keys()) {
      const dir = pathPosix.dirname(normPath);
      if (dir !== '.' && dir !== '' && pathPosix.basename(normPath) === barrel) {
        barrelDirs.add(dir);
      }
    }
  }

  const adj = new Map<string, ImportEdge[]>();
  const sortedFiles = [...ws.sourceFiles.keys()].sort(compareCodePoints);

  for (const normPath of sortedFiles) {
    const sf = ws.sourceFiles.get(normPath)!;
    const isTestImporter = testPatterns.some((pat) => matchesGlobPattern(normPath, pat));
    const edges: ImportEdge[] = [];

    for (const { specifier, node, isTypeOnly } of collectModuleSpecifiers(sf)) {
      const resolvedRel = ws.resolveModule(normPath, specifier);
      if (resolvedRel === null) continue;
      const targetFile = resolveWorkspaceTargetFile(resolvedRel, ws.sourceFiles);
      if (targetFile === null || targetFile === normPath) continue;

      if (no_cycles && !isTypeOnly) {
        edges.push({ target: targetFile, node });
      }

      if (barrel !== undefined && !isTestImporter) {
        for (const dir of ancestorDirsOuterToInner(targetFile)) {
          if (!barrelDirs.has(dir)) continue;
          if (normPath.startsWith(`${dir}/`)) continue;
          const expectedBarrel = `${dir}/${barrel}`;
          if (targetFile !== expectedBarrel) {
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

    if (no_cycles && edges.length > 0) {
      adj.set(normPath, edges);
    }
  }

  if (no_cycles) {
    topoSortDag(
      sortedFiles,
      (node) => (adj.get(node) ?? []).map((e) => e.target),
      (cycle, head) => {
        const nextNode = cycle[1];
        const edge = (adj.get(head) ?? []).find((e) => e.target === nextNode) ?? adj.get(head)?.[0];
        const sf = ws.sourceFiles.get(head)!;
        const span = edge !== undefined
          ? spanFromTsNode(sf, edge.node)
          : { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };
        addDiagWithDedup(
          seen,
          diags,
          'E516',
          head,
          span,
          `Circular import detected: ${cycle.join(' -> ')}.`,
        );
      },
    );
  }
  return diags;
}
