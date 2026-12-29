/**
 * Live dogfood parity bindings for Wave 1.5, Wave 4, and Wave 5 contracts
 * declared in `specs/canon_core/canon_code_hygiene.canon` (`canon_guardrails`).
 */

import type {
  AdapterConstParamVerdict,
  AdapterHookComplexityVerdict,
  CanonAllowVerdict,
  CoverageFloorVerdict,
  HygieneDenyEntryKind,
} from '../../src/core/canon_guardrails.types.canon.ts';
import {
  applyHygieneDenyList,
  evaluateAdapterActionComplexity,
  evaluateAdapterConstantParams,
  evaluateCoverageFloorRatchet,
  inspectCanonAllowPragma,
  isDiagnosticCodeDenied,
  makeDiagnostic,
  makeSpan,
  type CodeCoverageReport,
} from '../../src/core/index.ts';

const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

/** Live parity probe invoking `isDiagnosticCodeDenied` and `applyHygieneDenyList` against exact, `W*`, `*`, and unmatched deny rules. */
export function liveClassifyHygieneDenyMatch(isWarning: boolean, entryKind: HygieneDenyEntryKind): boolean {
  const code = isWarning ? 'W536' : 'E506';
  const diag = makeDiagnostic(code, 'src/a.ts', ZERO_SPAN, 'probe', { severity: isWarning ? 'warning' : 'error' });
  const deny: readonly string[] =
    entryKind === 'deny_exact_match'
      ? [code]
      : entryKind === 'deny_wildcard_w'
        ? ['W*']
        : entryKind === 'deny_wildcard_all'
          ? ['*']
          : ['W534'];
  const denied = isDiagnosticCodeDenied(code, deny);
  const out = applyHygieneDenyList([diag], deny);
  if (isWarning && (out[0]!.severity === 'error') !== denied) {
    throw new Error(`applyHygieneDenyList/isDiagnosticCodeDenied mismatch for ${code} under ${JSON.stringify(deny)}`);
  }
  return denied;
}

/** Live parity probe invoking `inspectCanonAllowPragma` across line comments. */
export function liveClassifyCanonAllowPragma(codeMatched: boolean, alnumReasonGe3: boolean): CanonAllowVerdict {
  const target = 'W536';
  const code = codeMatched ? 'W536' : 'W535';
  const reason = alnumReasonGe3 ? 'intentional domain boundary' : '--';
  const src = `// canon-allow: ${code} ${reason}\nexport interface Sample {}\n`;
  const res = inspectCanonAllowPragma(src, 2, target);
  if (res.allowed) return 'allow_valid';
  if (res.missingReason === true) return 'allow_missing_reason';
  return 'allow_not_matched';
}

/** Live parity probe invoking `evaluateAdapterConstantParams` (`W421`). */
export function liveClassifyAdapterConstantParam(
  callsGe2: boolean,
  allLiterals: boolean,
  singleDistinctLiteral: boolean,
): AdapterConstParamVerdict {
  const calls = !callsGe2
    ? [{ helperName: 'h', line: 5, argLiterals: { 0: 'false' } }]
    : !allLiterals
      ? [
          { helperName: 'h', line: 5, argLiterals: { 0: 'false' } },
          { helperName: 'h', line: 6, argLiterals: { 0: null } },
        ]
      : singleDistinctLiteral
        ? [
            { helperName: 'h', line: 5, argLiterals: { 0: 'false' } },
            { helperName: 'h', line: 6, argLiterals: { 0: 'false' } },
          ]
        : [
            { helperName: 'h', line: 5, argLiterals: { 0: 'false' } },
            { helperName: 'h', line: 6, argLiterals: { 0: 'true' } },
          ];
  const findings = evaluateAdapterConstantParams([
    { name: 'h', file: 'adapters/demo.adapter.ts', line: 1, params: [{ index: 0, name: 'flag', kind: 'boolean' }], calls },
  ]);
  return findings.length > 0 ? 'adapter_const_param_w421' : 'adapter_const_param_ok';
}

/** Live parity probe invoking `evaluateAdapterActionComplexity` (`W422`). */
export function liveClassifyAdapterHookComplexity(
  cyclomatic: bigint,
  maxCyclomatic: bigint,
  branchDepth: bigint,
  maxBranchDepth: bigint,
): AdapterHookComplexityVerdict {
  const findings = evaluateAdapterActionComplexity(
    [
      {
        actionName: 'act',
        file: 'adapters/demo.adapter.ts',
        line: 1,
        cyclomaticComplexity: Number(cyclomatic),
        branchDepth: Number(branchDepth),
      },
    ],
    { maxComplexity: Number(maxCyclomatic), maxBranchDepth: Number(maxBranchDepth) },
  );
  return findings.length > 0 ? 'adapter_hook_bloated_w422' : 'adapter_hook_ok';
}

/** Live parity probe invoking `evaluateCoverageFloorRatchet`. */
export function liveEvaluateCoverageFloorVerdict(
  hasActual: boolean,
  lineTenths: bigint,
  floorLineTenths: bigint,
  branchTenths: bigint,
  floorBranchTenths: bigint,
): CoverageFloorVerdict {
  const linePct = Number(lineTenths) / 10;
  const branchPct = Number(branchTenths) / 10;
  const report: CodeCoverageReport = {
    areas: hasActual
      ? [
          {
            area: 'demo',
            files: [],
            linesHit: 0,
            linesFound: 0,
            linePct,
            branchesHit: 0,
            branchesFound: 0,
            branchPct,
            uncoveredFunctions: [],
          },
        ]
      : [],
    totalLinesHit: 0,
    totalLinesFound: 0,
    totalLinePct: linePct,
    totalBranchesHit: 0,
    totalBranchesFound: 0,
    totalBranchPct: branchPct,
  };
  const diags = evaluateCoverageFloorRatchet(report, {
    demo: { line_pct: Number(floorLineTenths) / 10, branch_pct: Number(floorBranchTenths) / 10 },
  });
  if (diags.length === 0) return 'cov_floor_ok';
  if (diags.some(d => d.message.includes('no exercised owns code coverage recorded'))) return 'cov_floor_missing_area';
  const lineBad = diags.some(d => d.message.includes('line coverage'));
  const branchBad = diags.some(d => d.message.includes('branch coverage'));
  if (lineBad && branchBad) return 'cov_floor_both_regression';
  if (lineBad) return 'cov_floor_line_regression';
  return 'cov_floor_branch_regression';
}
