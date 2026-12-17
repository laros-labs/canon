import { posix } from 'node:path';
import { collectCodegenOutputDirs } from '../../core/config-codegen.ts';
import type { Diagnostic, Span } from '../../core/diagnostics.ts';
import { matchesGlobPattern, matchesOwnedPathPattern, toPosixPath } from '../../core/paths.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import {
  boundaryRuleApplies,
  forbidImportVerdict,
  relativeExtVerdict,
  requireOwnedVerdict,
  testLocationVerdict,
} from './canon_typescript.rules.canon.ts';
import { isGeneratedHygieneExempt, loadWorkspaceGeneratedLockMap } from './hygiene-lock.ts';
import {
  collectModuleSpecifiers,
  findOwningArea,
  matchesPackagePattern,
  type OwnedFoldersInfo,
} from './import-boundaries.ts';
import { addDiagWithDedup, spanFromTsNode, type TsTargetWorkspace } from './ts-program.ts';

const TEST_FRAMEWORK_IMPORTS = new Set(['bun:test', 'vitest', 'node:test', '@jest/globals']);
const TEST_FILENAME_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const FILE_START_SPAN: Span = { start: { offset: 0, line: 1, col: 1 }, end: { offset: 0, line: 1, col: 1 } };

function matchesAny(normPath: string, patterns: readonly string[], isGlobList: boolean): boolean {
  return isGlobList
    ? patterns.some((p) => matchesGlobPattern(normPath, p))
    : patterns.some((p) => matchesOwnedPathPattern(normPath, p));
}

function stripImportQueryHash(specifier: string): string {
  return specifier.split(/[?#]/, 1)[0] ?? specifier;
}

export interface ExtendedBoundaryInput {
  readonly ctx: TargetAnalysisContext;
  readonly ws: TsTargetWorkspace;
  readonly ownedFolders: OwnedFoldersInfo;
  readonly seen: Set<string>;
  readonly diags: Diagnostic[];
}

/**
 * Checks extended `[boundaries]` rules: `require_owned` (`E519`), `require_extensions` (`E520`),
 * `test_location_strict` (`E521`), and `forbid_imports` (`E522`).
 */
export function checkExtendedBoundaries({
  ctx,
  ws,
  ownedFolders,
  seen,
  diags,
}: ExtendedBoundaryInput): void {
  const {
    require_owned = [],
    require_extensions = [],
    test_location_strict = false,
    forbid_imports = [],
  } = ctx.config.boundaries;
  if (
    require_owned.length === 0 &&
    require_extensions.length === 0 &&
    !test_location_strict &&
    forbid_imports.length === 0
  ) {
    return;
  }

  const testPatterns = ctx.config.hygiene.test_patterns;
  const codegenDirs = require_owned.length > 0 ? collectCodegenOutputDirs(ctx.config) : [];
  const lockMap = require_owned.length > 0 ? loadWorkspaceGeneratedLockMap(ctx.workspaceRoot) : null;

  for (const [normPath, sf] of ws.sourceFiles.entries()) {
    const inTestPatterns = matchesAny(normPath, testPatterns, true);

    if (require_owned.length > 0) {
      const inGoverned = matchesAny(normPath, require_owned, false);
      const isTestOrGen =
        inTestPatterns || isGeneratedHygieneExempt(normPath, sf.text, ctx.config, codegenDirs, lockMap);
      const hasOwner = findOwningArea(normPath, ownedFolders.entries) !== undefined;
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

    const activeExtRules = require_extensions.filter((rule) =>
      boundaryRuleApplies(
        matchesAny(normPath, rule.folders, false),
        matchesAny(normPath, rule.except, false),
      ),
    );
    const activeForbidRules = forbid_imports.filter((rule) =>
      boundaryRuleApplies(
        matchesAny(normPath, rule.folders, false),
        matchesAny(normPath, rule.except, false),
      ),
    );
    if (!test_location_strict && activeExtRules.length === 0 && activeForbidRules.length === 0) continue;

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
      const isRelative =
        cleanSpec === '.' || cleanSpec === '..' || cleanSpec.startsWith('./') || cleanSpec.startsWith('../');

      for (const rule of activeExtRules) {
        const hasExt = rule.extensions.some((ext) => cleanSpec.endsWith(ext));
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

      if (activeForbidRules.length > 0) {
        const resolvedRel = ws.resolveModule(normPath, specifier);
        const fallbackRel =
          resolvedRel === null && isRelative
            ? toPosixPath(posix.join(posix.dirname(normPath), cleanSpec))
            : null;
        const targetPath = resolvedRel ?? fallbackRel;
        for (const rule of activeForbidRules) {
          const pkgHit = rule.packages.some((pkg) => matchesPackagePattern(specifier, pkg));
          const targetHit = targetPath !== null && rule.targets.some((t) => matchesOwnedPathPattern(targetPath, t));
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
      }
    }
  }
}
