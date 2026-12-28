import { posix } from 'node:path';
import ts from 'typescript';
import {
  evaluateGraphViolation,
  evaluateLayerViolation,
  evaluateWorkspacePackageViolation,
  parseWorkspacePackagesFromFiles,
  resolveAllowImportRules,
  resolveForbidImportRules,
} from '../../core/config-boundaries-ergonomics.ts';
import { deriveAutoCodegenAreas } from '../../core/codegen-auto.ts';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import type { Diagnostic, Span } from '../../core/diagnostics.ts';
import { isPathOwnedOrGlue, type GlueOwnershipIndex } from '../../core/glue/ownership-index.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  allowImportFails,
  boundaryRuleApplies,
  forbidImportVerdict,
  relativeExtVerdict,
  requireOwnedVerdict,
  testLocationVerdict,
} from './canon_typescript.rules.canon.ts';
import { isGeneratedHygieneExempt, loadWorkspaceGeneratedLockMap } from './hygiene-lock.ts';
import { collectModuleSpecifiers, findOwningArea, matchesPackagePattern, type OwnedFoldersInfo } from './import-boundaries.ts';
import { addDiagWithDedup, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';
import { collectDiskPackageJsonFiles } from './workspace-pkg-files.ts';

const TEST_FRAMEWORK_IMPORTS = new Set(['bun:test', 'vitest', 'node:test', '@jest/globals']);
const TEST_FILENAME_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const FILE_START_SPAN: Span = { start: { offset: 0, line: 1, col: 1 }, end: { offset: 0, line: 1, col: 1 } };

function matchesAny(normPath: string, patterns: readonly string[], isGlobList: boolean): boolean {
  return isGlobList ? patterns.some(p => matchesGlobPattern(normPath, p)) : patterns.some(p => matchesOwnedPathPattern(normPath, p));
}

function stripImportQueryHash(specifier: string): string {
  const qIdx = specifier.indexOf('?');
  const hIdx = specifier.indexOf('#', 1); // Never strip leading '#' (Node.js package.json#imports subpath aliases).
  if (qIdx === -1 && hIdx === -1) return specifier;
  if (qIdx === -1) return specifier.slice(0, hIdx);
  if (hIdx === -1) return specifier.slice(0, qIdx);
  return specifier.slice(0, Math.min(qIdx, hIdx));
}

export interface ExtendedBoundaryInput {
  readonly ctx: TargetAnalysisContext;
  readonly ws: TsTargetWorkspace;
  readonly ownedFolders: OwnedFoldersInfo;
  readonly glueIndex?: GlueOwnershipIndex;
  readonly seen: Set<string>;
  readonly diags: Diagnostic[];
}

/**
 * Checks extended `[boundaries]` rules: `require_owned` (`E519`), `require_extensions` (`E520`),
 * `test_location_strict` (`E521`), `forbid_imports` / `allow_imports` / `layers` /
 * `workspace_packages` (`E522`).
 */
export function checkExtendedBoundaries({ ctx, ws, ownedFolders, glueIndex, seen, diags }: ExtendedBoundaryInput): void {
  const {
    require_owned = [],
    require_extensions = [],
    test_location_strict = false,
    forbid_imports: rawForbidImports = [],
    allow_imports: rawAllowImports = [],
    layers = [],
    graphs = [],
    workspace_packages,
  } = ctx.config.boundaries;
  const effectiveTsAreas =
    ctx.config.codegen.ts?.auto_areas === true
      ? deriveAutoCodegenAreas(ctx.program, ctx.config.codegen.ts.areas)
      : ctx.config.codegen.ts?.areas;
  const forbid_imports = resolveForbidImportRules(rawForbidImports, ctx.program, ctx.config, effectiveTsAreas);
  const allow_imports = resolveAllowImportRules(rawAllowImports, ctx.program, ctx.config, effectiveTsAreas);
  if (
    require_owned.length === 0 &&
    require_extensions.length === 0 &&
    !test_location_strict &&
    forbid_imports.length === 0 &&
    allow_imports.length === 0 &&
    layers.length === 0 &&
    graphs.length === 0 &&
    workspace_packages === undefined
  ) {
    return;
  }

  const testPatterns = ctx.config.hygiene.test_patterns;
  const codegenDirs = require_owned.length > 0 ? collectCodegenOutputDirs(ctx.config, effectiveTsAreas) : [];
  const lockMap = require_owned.length > 0 ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;
  const workspacePkgs =
    workspace_packages !== undefined
      ? parseWorkspacePackagesFromFiles(collectDiskPackageJsonFiles(ctx.workspaceRoot, workspace_packages.roots), workspace_packages.roots)
      : [];

  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    const inTestPatterns = matchesAny(normPath, testPatterns, true);

    if (require_owned.length > 0) {
      const inGoverned = matchesAny(normPath, require_owned, false);
      const isTestOrGen = inTestPatterns || isGeneratedHygieneExempt(normPath, sf.text, ctx.config, codegenDirs, lockMap);
      const hasOwner =
        findOwningArea(normPath, ownedFolders.entries) !== undefined || (glueIndex !== undefined && isPathOwnedOrGlue(glueIndex, normPath));
      if (requireOwnedVerdict(inGoverned, isTestOrGen, hasOwner)) {
        addDiagWithDedup(
          seen,
          diags,
          'E519',
          normPath,
          FILE_START_SPAN,
          `File "${normPath}" matches [boundaries].require_owned but is not claimed by any area (owns code / [code_areas]).`,
        );
      }
    }

    if (testLocationVerdict(test_location_strict, TEST_FILENAME_RE.test(normPath), inTestPatterns)) {
      addDiagWithDedup(
        seen,
        diags,
        'E521',
        normPath,
        FILE_START_SPAN,
        `Test file "${normPath}" must reside inside [hygiene].test_patterns (test_location_strict).`,
      );
    }

    const activeExtRules = require_extensions.filter(rule =>
      boundaryRuleApplies(matchesAny(normPath, rule.folders, false), matchesAny(normPath, rule.except, false)),
    );
    const activeForbidRules = forbid_imports.filter(rule =>
      boundaryRuleApplies(matchesAny(normPath, rule.folders, false), matchesAny(normPath, rule.except, false)),
    );
    const activeAllowRules = allow_imports.filter(rule =>
      boundaryRuleApplies(matchesAny(normPath, rule.folders, false), matchesAny(normPath, rule.except, false)),
    );
    if (
      !test_location_strict &&
      activeExtRules.length === 0 &&
      activeForbidRules.length === 0 &&
      activeAllowRules.length === 0 &&
      layers.length === 0 &&
      graphs.length === 0 &&
      workspacePkgs.length === 0
    ) {
      continue;
    }

    if (activeAllowRules.some(r => !r.allow_dynamic)) {
      const scanDyn = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
          const isReq = ts.isIdentifier(node.expression) && node.expression.text === 'require';
          if (isDynImport || isReq) {
            const first = node.arguments[0];
            const isStatic = first !== undefined && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first));
            if (!isStatic && allowImportFails(true, true, false, false)) {
              addDiagWithDedup(
                seen,
                diags,
                'E522',
                normPath,
                spanFromTsNode(sf, node),
                `Dynamic ${isDynImport ? 'import()' : 'require()'} in "${normPath}" violates [boundaries].allow_imports.`,
              );
            }
          }
        }
        ts.forEachChild(node, scanDyn);
      };
      scanDyn(sf);
    }

    const specs = collectModuleSpecifiers(sf);
    for (const { specifier, node } of specs) {
      const span = spanFromTsNode(sf, node);
      if (testLocationVerdict(test_location_strict, TEST_FRAMEWORK_IMPORTS.has(specifier), inTestPatterns)) {
        addDiagWithDedup(
          seen,
          diags,
          'E521',
          normPath,
          span,
          `Test framework import "${specifier}" in "${normPath}" is forbidden outside [hygiene].test_patterns.`,
        );
      }

      const cleanSpec = stripImportQueryHash(specifier);
      const isRelative = cleanSpec === '.' || cleanSpec === '..' || cleanSpec.startsWith('./') || cleanSpec.startsWith('../');

      for (const rule of activeExtRules) {
        const hasExt = rule.extensions.some(ext => cleanSpec.endsWith(ext));
        if (relativeExtVerdict(true, isRelative, hasExt)) {
          addDiagWithDedup(
            seen,
            diags,
            'E520',
            normPath,
            span,
            `Relative import "${specifier}" in "${normPath}" must use an explicit extension (${rule.extensions.join(', ')}).`,
          );
        }
      }

      if (
        activeForbidRules.length > 0 ||
        activeAllowRules.length > 0 ||
        layers.length > 0 ||
        graphs.length > 0 ||
        workspacePkgs.length > 0
      ) {
        const resolvedRel = ws.resolveModule(normPath, cleanSpec);
        const fallbackRel = resolvedRel === null && isRelative ? toPosixPath(posix.join(posix.dirname(normPath), cleanSpec)) : null;
        const targetPath = resolvedRel ?? fallbackRel;
        if (graphs.length > 0 && targetPath !== null) {
          const gViolation = evaluateGraphViolation(normPath, targetPath, graphs);
          if (gViolation !== null) {
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Graph boundary violation under "${gViolation.root}": "${gViolation.fromNode}" cannot import "${gViolation.toNode}" (allowed: [${gViolation.allowed.join(', ')}]).`,
            );
          }
        }
        if (layers.length > 0 && targetPath !== null) {
          const violation = evaluateLayerViolation(normPath, targetPath, layers);
          if (violation !== null) {
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Layer violation: "${normPath}" (${violation.rule.folders[violation.srcIdx]}) cannot import higher layer "${targetPath}" (${violation.rule.folders[violation.dstIdx]}).`,
            );
          }
        }
        if (workspace_packages !== undefined && workspacePkgs.length > 0) {
          const isTestFile = inTestPatterns || TEST_FILENAME_RE.test(normPath);
          const violation = evaluateWorkspacePackageViolation(
            normPath,
            cleanSpec,
            targetPath,
            isTestFile,
            workspace_packages,
            workspacePkgs,
          );
          if (violation !== null) {
            const detail =
              violation.reason === 'dev_dep_in_prod'
                ? `"${violation.toPkg.pkgName}" is only in devDependencies`
                : `"${violation.toPkg.pkgName}" is not declared in dependencies`;
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Workspace package boundary violation: "${violation.fromPkg.pkgName}" cannot import "${specifier}" (${detail}).`,
            );
          }
        }
        for (const rule of activeForbidRules) {
          const pkgHit = rule.packages.some(pkg => matchesPackagePattern(cleanSpec, pkg));
          const targetHit = targetPath !== null && rule.targets.some(t => matchesOwnedPathPattern(targetPath, t));
          if (forbidImportVerdict(true, pkgHit || targetHit)) {
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Forbidden import "${specifier}" in "${normPath}" violates [boundaries].forbid_imports.`,
            );
          }
        }
        const isLocalTarget = isRelative || resolvedRel !== null;
        for (const rule of activeAllowRules) {
          const isLocalInside = isLocalTarget && targetPath !== null && (!rule.local_only || matchesAny(targetPath, rule.folders, false));
          const isPkgAllowed = !isLocalTarget && rule.allow_packages.some(pkg => matchesPackagePattern(cleanSpec, pkg));
          if (allowImportFails(true, false, isLocalInside, isPkgAllowed)) {
            addDiagWithDedup(
              seen,
              diags,
              'E522',
              normPath,
              span,
              `Import "${specifier}" in "${normPath}" violates [boundaries].allow_imports.`,
            );
          }
        }
      }
    }
  }
}
