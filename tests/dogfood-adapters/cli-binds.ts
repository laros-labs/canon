import { resolve } from 'node:path';
import { DEFAULT_CANON_CONFIG, checkProgram, diffPrograms, parse } from '../../src/core/index.ts';
import { needsTargetBoundaryCheck, needsTargetHygieneCheck, shouldRunTargetAnalysis } from '../../src/cli/cmd-check.ts';
import { runGovernanceVerify } from '../../src/cli/governance.ts';
import { readChangedTargetFiles, readGitCanonSpecs } from '../../src/cli/workspace.ts';

const ROOT = resolve(import.meta.dirname, '..', '..');

/** Live target-analysis trigger check bound by `canon_cli::live_should_run_target_analysis`. */
export function liveShouldRunTargetAnalysis(hasConfigFile: boolean, hasHostClause: boolean): boolean {
  const src = hasHostClause
    ? 'canon 0.8\narea bindy\n  binds fn helper(x: Int) -> Int = "./missing.ts"::helper\n'
    : 'canon 0.8\narea plain\n';
  const prog = checkProgram([{ file: 'sample.canon', ast: parse(src, 'sample.canon').ast! }]).program;
  return shouldRunTargetAnalysis(hasConfigFile, prog);
}

/** Live deferred source discovery check bound by `canon_cli::live_needs_source_discovery`. */
export function liveNeedsSourceDiscovery(hasHostClause: boolean, hasBoundaries: boolean, hasHygiene: boolean): boolean {
  const src = hasHostClause ? 'canon 0.8\narea owned\n  owns code "src/owned/"\n' : 'canon 0.8\narea plain\n';
  const prog = checkProgram([{ file: 'sample.canon', ast: parse(src, 'sample.canon').ast! }]).program;
  const cfg = {
    ...DEFAULT_CANON_CONFIG,
    boundaries: hasBoundaries
      ? { siblings_isolated: ['src/packs/'], only_in: [], banned_calls: [] }
      : { siblings_isolated: [], only_in: [], banned_calls: [] },
    hygiene: hasHygiene
      ? { ...DEFAULT_CANON_CONFIG.hygiene, max_code_lines: 400 }
      : {
          ...DEFAULT_CANON_CONFIG.hygiene,
          max_code_lines: undefined,
          max_test_lines: undefined,
          min_clone_nodes: undefined,
          scan_secrets: false,
        },
  };
  return needsTargetBoundaryCheck(prog, cfg) || needsTargetHygieneCheck(cfg);
}

let cachedGovVerdicts: ReadonlyMap<string, string> | null = null;

function getGovVerdicts(): ReadonlyMap<string, string> {
  if (cachedGovVerdicts !== null) return cachedGovVerdicts;
  const payload = {
    ok: false,
    diagnostics: [
      { symbol: 's1', status: 'superseded', message: 'superseded' },
      { symbol: 's2', status: 'missing', message: 'missing' },
      { symbol: 's3', status: 'undecided', message: 'undecided' },
      { symbol: 's4', status: 'rejected', message: 'rejected' },
      { symbol: 's5', status: 'other', message: 'other' },
    ],
  };
  const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const res = runGovernanceVerify(
    `node -e "process.stdout.write(Buffer.from('${b64}','base64').toString('utf8'))"`,
    { cited_decisions: [] },
    ROOT,
  );
  const map = new Map<string, string>([
    ['no_diagnostic', 'gov_ok'],
    ['malformed_entry', 'error_unapproved_e701'],
  ]);
  for (const d of res.diagnostics) {
    const mapped = d.code === 'W702' ? 'warn_superseded_w702' : 'error_unapproved_e701';
    if (d.message === 'superseded') map.set('superseded', mapped);
    else if (d.message === 'missing') map.set('missing_ref', mapped);
    else if (d.message === 'undecided') map.set('undecided', mapped);
    else if (d.message === 'rejected') map.set('rejected', mapped);
    else if (d.message === 'other') map.set('other_status', mapped);
  }
  cachedGovVerdicts = map;
  return map;
}

/** Live governance diagnostic mapper bound by `canon_cli::live_governance_entry_verdict`. */
export function liveGovernanceEntryVerdict(status: string): string {
  return getGovVerdicts().get(status) ?? 'error_unapproved_e701';
}

/** Live semantic diff flip + W307 absorption check bound by `canon_cli::live_semantic_diff_ok`. */
export function liveSemanticDiffOk(): boolean {
  const mkProg = (extraVariant: boolean, primaryOutcome: boolean) => {
    const fallbacks = extraVariant ? ['secondary', 'added_route'] : ['secondary'];
    const parsed = parse(
      `canon 0.8
area sample
enum Route = primary | ${fallbacks.join(' | ')}
grid allow(route: Route) -> Bool because "Covers each route." {
  | route | => result |
  | primary | => ${primaryOutcome} |
  | ${fallbacks.join(', ')} | => false |
}
grid fallback(route: Route) -> Bool because "Wildcard fallback." {
  | route | => result |
  | _ | => false |
}
`,
      'sample.canon',
    );
    return checkProgram([{ file: 'sample.canon', ast: parsed.ast! }]).program;
  };
  const report = diffPrograms(mkProg(false, true), mkProg(true, false));
  const grid = report.changed_symbols.find(s => s.name === 'allow');
  return (
    grid?.change === 'modified' &&
    JSON.stringify(grid.grid_flips) === JSON.stringify([{ inputs: ['primary'], old_outcome: 'true', new_outcome: 'false' }]) &&
    report.diagnostics.some(d => d.code === 'W307')
  );
}

/** Live git baseline error propagation check bound by `canon_cli::live_baseline_read_fails`. */
export function liveBaselineReadFails(): boolean {
  const specRes = readGitCanonSpecs(ROOT, 'refs/heads/nonexistent-canon-dogfood-ref-xyz', 'specs');
  const codeRes = readChangedTargetFiles(ROOT, 'refs/heads/nonexistent-canon-dogfood-ref-xyz', 'tests/.canon-gen', 'ts');
  return !specRes.ok && specRes.error.length > 0 && !codeRes.ok && codeRes.error.length > 0;
}
