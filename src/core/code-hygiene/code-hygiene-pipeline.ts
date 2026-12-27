import type { SpecHygieneMode } from '../canon_guardrails.types.canon.ts';
import {
  effectiveCodeHygieneMode,
  isCodeHygieneAllowlisted,
  type HygieneConfig,
} from '../config-hygiene.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../hygiene-ratchet.ts';

export type CodeHygieneSeverity = 'warning' | 'error' | null;

export interface ResolvedCodeHygieneModes {
  readonly policy: SpecHygieneMode;
  readonly honesty: SpecHygieneMode;
  readonly islands: SpecHygieneMode;
  readonly tests: SpecHygieneMode;
  readonly sevPolicy: CodeHygieneSeverity;
  readonly sevHonesty: CodeHygieneSeverity;
  readonly sevIslands: CodeHygieneSeverity;
  readonly sevTests: CodeHygieneSeverity;
  readonly anyActive: boolean;
}

/** Converts a `SpecHygieneMode` to diagnostic severity, or `null` when disabled. */
export function codeHygieneSeverity(mode: SpecHygieneMode): CodeHygieneSeverity {
  if (mode === 'hygiene_error') return 'error';
  if (mode === 'hygiene_warn') return 'warning';
  return null;
}

/** Resolves effective modes and severities for all 4 semantic code-hygiene pillars (`W534`–`W537`). */
export function resolveCodeHygieneModes(hygiene: HygieneConfig): ResolvedCodeHygieneModes {
  const policy = effectiveCodeHygieneMode(hygiene, 'chk_policy_shadow', 'W534');
  const honesty = effectiveCodeHygieneMode(hygiene, 'chk_adapter_honesty', 'W535');
  const islands = effectiveCodeHygieneMode(hygiene, 'chk_code_islands', 'W536');
  const tests = effectiveCodeHygieneMode(hygiene, 'chk_test_hygiene', 'W537');
  const sevPolicy = codeHygieneSeverity(policy);
  const sevHonesty = codeHygieneSeverity(honesty);
  const sevIslands = codeHygieneSeverity(islands);
  const sevTests = codeHygieneSeverity(tests);
  return {
    policy,
    honesty,
    islands,
    tests,
    sevPolicy,
    sevHonesty,
    sevIslands,
    sevTests,
    anyActive: sevPolicy !== null || sevHonesty !== null || sevIslands !== null || sevTests !== null,
  };
}

/** Formats the standard `W534` policy-shadow diagnostic message across targets. */
export function formatPolicyShadowMessage(
  targetLabel: string,
  fnName: string,
  verdict: string,
  matchedRule: string | undefined,
  similarity: number,
): string {
  const rule = matchedRule ?? 'spec';
  if (verdict === 'policy_exact_egraph_shadow_w534') {
    return `${targetLabel} function "${fnName}" duplicates Canon policy "${rule}" (exact e-graph match).`;
  }
  const pct = Math.round(similarity * 100);
  return `${targetLabel} function "${fnName}" shadows Canon policy "${rule}" (${pct}% overlap over shared domain types).`;
}

/** Checks allowlist exemption and attaches the canonical ratchet key to a code-hygiene diagnostic. */
export function recordCodeHygieneDiag(
  out: Diagnostic[],
  hygiene: HygieneConfig,
  code: 'W534' | 'W535' | 'W536' | 'W537',
  file: string,
  symbol: string,
  ratchetSuffix: string,
  buildDiag: () => Diagnostic,
): void {
  if (isCodeHygieneAllowlisted(hygiene.code_hygiene_allowlist, file, symbol, code)) return;
  out.push(attachCodeHygieneRatchetKey(buildDiag(), `${code}|${file}|${symbol}|${ratchetSuffix}`));
}

export interface CodeHygienePillarHandlers {
  readonly runPolicy?: (severity: 'warning' | 'error', out: Diagnostic[]) => void;
  readonly runHonesty?: (severity: 'warning' | 'error', out: Diagnostic[]) => void;
  readonly runIslands?: (severity: 'warning' | 'error', out: Diagnostic[]) => void;
  readonly runTests?: (severity: 'warning' | 'error', out: Diagnostic[]) => void;
}

/** Runs active semantic code-hygiene pillars (`W534`–`W537`) under shared mode resolution. */
export function runCodeHygienePipeline(hygiene: HygieneConfig, handlers: CodeHygienePillarHandlers): readonly Diagnostic[] {
  const modes = resolveCodeHygieneModes(hygiene);
  if (!modes.anyActive) return [];
  const diags: Diagnostic[] = [];
  if (modes.sevPolicy !== null && handlers.runPolicy !== undefined) handlers.runPolicy(modes.sevPolicy, diags);
  if (modes.sevHonesty !== null && handlers.runHonesty !== undefined) handlers.runHonesty(modes.sevHonesty, diags);
  if (modes.sevIslands !== null && handlers.runIslands !== undefined) handlers.runIslands(modes.sevIslands, diags);
  if (modes.sevTests !== null && handlers.runTests !== undefined) handlers.runTests(modes.sevTests, diags);
  return diags;
}
