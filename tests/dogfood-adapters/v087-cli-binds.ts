import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_CANON_CONFIG,
  canonicalTargetId,
  resolveWorkspaceTargets,
} from '../../src/core/index.ts';
import { parseTargetListFlag } from '../../src/cli/target-select.ts';
import { runCanonCli, withTempWorkspace } from './probe-helpers.ts';

function memoTuple<A extends readonly unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const cache = new Map<string, R>();
  return (...args: A): R => {
    const key = JSON.stringify(args);
    if (cache.has(key)) return cache.get(key)!;
    const val = fn(...args);
    cache.set(key, val);
    return val;
  };
}

export const liveRatchetCliOutcome = memoTuple((mode: string, hygiene: string): string => {
  const lineCount =
    hygiene === 'no_baseline_no_warnings'
      ? 4
      : hygiene === 'baseline_clean_or_improved'
        ? 10
        : hygiene === 'baseline_regressed'
          ? 14
          : 12;
  const specLines = ['canon 0.8', 'area cli_r', ...Array.from({ length: lineCount - 2 }, (_, i) => `type T${i} = Int`)];
  const files: Record<string, string> = {
    'canon.toml': '[project]\nspecs_dir = "specs"\n[hygiene]\nmax_spec_lines = 8\n',
    'specs/cli_r.canon': `${specLines.join('\n')}\n`,
  };
  let initialRatchet: string | null = null;
  if (hygiene === 'baseline_clean_or_improved' || hygiene === 'baseline_regressed') {
    const budget = hygiene === 'baseline_clean_or_improved' ? 12 : 10;
    initialRatchet = `${JSON.stringify({ version: 1, line_budgets: { 'specs/cli_r.canon': budget }, clones: [] }, null, 2)}\n`;
    files['.canon/hygiene-ratchet.json'] = initialRatchet;
  }
  return withTempWorkspace('v087-rcli', files, (dir) => {
    const args = mode === 'plain_check' ? ['check'] : mode === 'ratchet_check' ? ['check', '--ratchet'] : ['check', '--ratchet-update'];
    const res = runCanonCli(args, { cwd: dir });
    const ratchetPath = join(dir, '.canon', 'hygiene-ratchet.json');
    const afterRatchet = existsSync(ratchetPath) ? readFileSync(ratchetPath, 'utf8') : null;
    const wrote = afterRatchet !== null && afterRatchet !== initialRatchet;
    if (res.status === 2) return 'exit_2_missing_baseline';
    if (res.status === 1) return 'exit_1_no_write';
    if (res.status === 0) return wrote ? 'exit_0_wrote_baseline' : 'exit_0_no_write';
    throw new Error(`Unexpected ratchet CLI exit ${res.status} (${mode}, ${hygiene}): ${res.stderr}`);
  });
});

export const liveWorkspaceTargetSelection = memoTuple((manifestTargets: string, cliOverride: string): string => {
  const targetsList: readonly string[] =
    manifestTargets === 'manifest_ts_only'
      ? ['typescript']
      : manifestTargets === 'manifest_py_only'
        ? ['python']
        : ['typescript', 'python'];
  const cfg = {
    ...DEFAULT_CANON_CONFIG,
    project: { ...DEFAULT_CANON_CONFIG.project, targets: targetsList },
  };
  const rawFlag =
    cliOverride === 'cli_none'
      ? undefined
      : cliOverride === 'cli_ts'
        ? ['ts']
        : cliOverride === 'cli_py'
          ? ['py']
          : ['ts,python'];
  const parsed = parseTargetListFlag(rawFlag, 'check');
  const resolved = resolveWorkspaceTargets(cfg, parsed ?? []).map((t) => canonicalTargetId(t));
  const hasTs = resolved.includes('typescript');
  const hasPy = resolved.includes('python');
  if (hasTs && hasPy) return 'resolved_both';
  if (hasTs) return 'resolved_ts';
  return 'resolved_py';
});
