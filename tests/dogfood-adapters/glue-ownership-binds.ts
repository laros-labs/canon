/**
 * Live implementation verification helpers for `specs/canon_glue/canon_glue_ownership.canon`.
 * Calls real production functions in `src/core/glue/` (never delegates back to the oracle).
 */

import { parseCanonConfig } from '../../src/core/config.ts';
import { resolveEffectiveGlueBudgets } from '../../src/core/config-hygiene.ts';
import {
  buildGlueOwnershipIndex,
  checkGlueOwnershipDiagnostics,
  diffAreaGlueHeaders,
  evaluateGlueTaskSelectorForPath,
  normalizeGluePathInfo,
  normalizeGluePathSegments,
  ownershipPatternsOverlap,
} from '../../src/core/glue/ownership-index.ts';
import {
  evaluateGlueBudgetDiagnostic,
  evaluateGluePackageImport,
  evaluateGlueRoleEvidence,
  measurePythonBranchDepth,
  measureRustBranchDepth,
  parsePythonImportedPackages,
} from '../../src/core/glue/role-checks.ts';
import { checkProgram, parse } from '../../src/core/index.ts';

export function liveGlueBudgetDefaults() {
  const cfg = parseCanonConfig('[project]\nspec_version = "1.0"\n');
  return resolveEffectiveGlueBudgets(cfg.hygiene);
}

/** Runs production `checkGlueOwnershipDiagnostics` on two concrete path registrations. */
export function liveCheckOwnershipOverlap(
  sameArea: boolean,
  existingIsGlue: boolean,
  candidateIsGlue: boolean,
  existingPath: string,
  candidatePath: string,
): 'ownership_ok' | 'ownership_reject_e825' {
  const areaA = parse(
    [
      'canon 1.0',
      'area alpha',
      existingIsGlue ? `  owns glue "${existingPath}" implements store` : `  owns code "${existingPath}"`,
      sameArea ? (candidateIsGlue ? `  owns glue "${candidatePath}" implements surface` : `  owns code "${candidatePath}"`) : '',
    ]
      .filter(Boolean)
      .join('\n'),
    'alpha.canon',
  );
  if (areaA.ast === null || areaA.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`parse_error in alpha.canon: ${areaA.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const files = [{ file: 'alpha.canon', ast: areaA.ast }];
  if (!sameArea) {
    const areaB = parse(
      [
        'canon 1.0',
        'area beta',
        candidateIsGlue ? `  owns glue "${candidatePath}" implements surface` : `  owns code "${candidatePath}"`,
      ].join('\n'),
      'beta.canon',
    );
    if (areaB.ast === null || areaB.diagnostics.some(d => d.severity === 'error')) {
      throw new Error(`parse_error in beta.canon: ${areaB.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
    }
    files.push({ file: 'beta.canon', ast: areaB.ast });
  }
  const checked = checkProgram(files);
  const idx = buildGlueOwnershipIndex(checked.program);
  const diags = checkGlueOwnershipDiagnostics(idx);
  if (diags.some(d => d.code === 'E825')) return 'ownership_reject_e825';
  return 'ownership_ok';
}

/** Runs production `evaluateGlueBudgetDiagnostic` and returns its real emitted verdict. */
export function liveCheckGlueBudget(lines: number, maxLines: number, depth: number, maxDepth: number) {
  const cfg = parseCanonConfig(
    `[project]\nspec_version = "1.0"\n[hygiene]\nmax_glue_lines = ${maxLines}\nmax_glue_branch_depth = ${maxDepth}\n`,
  );
  const diag = evaluateGlueBudgetDiagnostic({
    filePath: 'src/glue/file.ts',
    lines,
    branchDepth: depth,
    contentLength: lines * 10,
    hygiene: cfg.hygiene,
  });
  if (diag !== null && diag.code !== 'W829') {
    throw new Error(`Unexpected diagnostic code "${diag.code}" from evaluateGlueBudgetDiagnostic`);
  }
  return { emittedW829: diag?.code === 'W829', severity: diag?.severity ?? null };
}

/** Runs production `evaluateGluePackageImport` against real `GlueOwnershipIndex`. */
export function liveCheckGluePackageImport(chain: readonly string[], banned: readonly string[], inGlue: boolean, hasMatchingRole: boolean) {
  const spec = parse(
    [
      'canon 1.0',
      'area sample',
      inGlue ? `  owns glue "src/glue/" implements ${hasMatchingRole ? 'store' : 'surface'}` : '  owns code "src/glue/"',
    ].join('\n'),
    'sample.canon',
  );
  if (spec.ast === null || spec.diagnostics.some(d => d.severity === 'error')) {
    throw new Error(`parse_error in sample.canon: ${spec.diagnostics.map(d => `${d.code}:${d.message}`).join('; ')}`);
  }
  const checked = checkProgram([{ file: 'sample.canon', ast: spec.ast }]);
  const cfg = parseCanonConfig('[project]\nspec_version = "1.0"\n[boundaries.glue_roles]\nstore = { allow_packages = ["pg"] }\n');
  const index = buildGlueOwnershipIndex(checked.program, cfg);
  return evaluateGluePackageImport({
    importChain: chain,
    explicitlyBannedPackages: banned,
    glueRoles: cfg.boundaries.glue_roles,
    filePath: 'src/glue/index.ts',
    index,
  });
}

/** Live `binds fn` wrapper for `canon_glue_ownership::live_classify_ownership_overlap`. */
export function liveClassifyOwnershipOverlap(
  sameArea: boolean,
  existingIsGlue: boolean,
  candidateIsGlue: boolean,
  pathsOverlap: boolean,
): 'ownership_ok' | 'ownership_reject_e825' {
  const existingPath = 'src/shared/';
  const candidatePath = pathsOverlap ? 'src/shared/' : 'src/other/';
  return liveCheckOwnershipOverlap(sameArea, existingIsGlue, candidateIsGlue, existingPath, candidatePath);
}

/** Live `binds fn` wrapper for `canon_glue_ownership::live_classify_glue_budget`. */
export function liveClassifyGlueBudget(
  lines: number | bigint,
  maxLines: number | bigint,
  branchDepth: number | bigint,
  maxBranchDepth: number | bigint,
): 'glue_budget_ok' | 'glue_budget_warn_w829' {
  const res = liveCheckGlueBudget(Number(lines), Number(maxLines), Number(branchDepth), Number(maxBranchDepth));
  return res.emittedW829 ? 'glue_budget_warn_w829' : 'glue_budget_ok';
}

/** Live `binds fn` wrapper for `canon_glue_ownership::live_classify_glue_package_import`. */
export function liveClassifyGluePackageImport(
  explicitlyBanned: boolean,
  isRoleRestrictedPkg: boolean,
  inOwnsGlue: boolean,
  fileHasMatchingRole: boolean,
): 'pkg_import_ok' | 'pkg_import_reject_e827' | 'pkg_import_reject_explicit_ban' {
  const pkg = isRoleRestrictedPkg ? 'pg' : 'lodash';
  const banned = explicitlyBanned ? [pkg] : [];
  const res = liveCheckGluePackageImport([pkg], banned, inOwnsGlue, fileHasMatchingRole);
  return res.verdict;
}

export {
  buildGlueOwnershipIndex,
  checkGlueOwnershipDiagnostics,
  diffAreaGlueHeaders,
  evaluateGlueRoleEvidence,
  evaluateGlueTaskSelectorForPath,
  measurePythonBranchDepth,
  measureRustBranchDepth,
  normalizeGluePathInfo,
  normalizeGluePathSegments,
  ownershipPatternsOverlap,
  parsePythonImportedPackages,
};
