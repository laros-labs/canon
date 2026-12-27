/** Shared setup helper for TS semantic code-hygiene pillars (`W536` / `W537`). */

import { isCodeHygieneAllowlisted, effectiveCodeHygieneMode } from '../../core/config-hygiene.ts';
import type { Diagnostic, Severity } from '../../core/diagnostics.ts';
import { attachCodeHygieneRatchetKey } from '../../core/hygiene-ratchet.ts';
import type { TargetAnalysisContext } from '../../core/target.ts';
import { toPosixPath } from '../../core/paths.ts';

/** Checks allowlist exemption and attaches a caller-specified ratchet key matching TS ratchet history. */
export function emitTsHygieneDiag(
  out: Diagnostic[],
  ctx: TargetAnalysisContext,
  code: 'W536' | 'W537',
  file: string,
  symbol: string,
  ratchetKey: string,
  buildDiag: () => Diagnostic,
): void {
  if (isCodeHygieneAllowlisted(ctx.config.hygiene.code_hygiene_allowlist, file, symbol, code)) return;
  out.push(attachCodeHygieneRatchetKey(buildDiag(), ratchetKey));
}

export interface TsHygienePillarEnv {
  readonly severity: Severity;
  readonly testPatterns: readonly string[];
  readonly filesByPath: ReadonlyMap<string, string>;
  readonly knownFiles: ReadonlySet<string>;
}

/** Resolves effective mode, severity, test patterns, and normalized file maps for a TS hygiene pillar. */
export function prepareTsHygienePillar(
  ctx: TargetAnalysisContext,
  checkId: Parameters<typeof effectiveCodeHygieneMode>[1],
  diagCode: Parameters<typeof effectiveCodeHygieneMode>[2],
): TsHygienePillarEnv | null {
  const mode = effectiveCodeHygieneMode(ctx.config.hygiene, checkId, diagCode);
  if (mode === 'hygiene_off') return null;
  const filesByPath = new Map<string, string>();
  const knownFiles = new Set<string>();
  for (const f of ctx.files) {
    const norm = toPosixPath(f.path);
    filesByPath.set(norm, f.content);
    knownFiles.add(norm);
  }
  return {
    severity: mode === 'hygiene_error' ? 'error' : 'warning',
    testPatterns: ctx.config.hygiene.test_patterns,
    filesByPath,
    knownFiles,
  };
}
