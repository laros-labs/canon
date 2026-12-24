/**
 * Pure `@laros/celo/ci` configuration and diagnostic mapping helpers.
 *
 * Zero `node:` / `bun:` imports: delegates policy decisions to the generated
 * `canon_guardrails` contract and formats only masked previews and SHA-256
 * fingerprints (never raw secret literals).
 */

import type { CeloCiConfig, CeloCiFinding } from '@laros/celo/ci';
import { secretScanVerdict } from './canon_guardrails.rules.canon.ts';
import type { SecretScanOutcome } from './canon_guardrails.types.canon.ts';
import type { HygieneConfig } from './config-hygiene.ts';
import { makeDiagnostic, makeSpan, type Diagnostic } from './diagnostics.ts';

/** Converts Canon's `[hygiene.secrets]` table into a `CeloCiConfig`. */
export function toCeloCiConfig(hygiene: HygieneConfig): CeloCiConfig {
  const sec = hygiene.secrets;
  if (sec === undefined) return {};
  return {
    ...(sec.ignore_paths.length > 0 ? { ignorePaths: sec.ignore_paths } : {}),
    ...(sec.enabled_rules.length > 0 ? { enabledRules: sec.enabled_rules } : {}),
    ...(sec.disabled_rules.length > 0 ? { disabledRules: sec.disabled_rules } : {}),
    ...(sec.allowlist_fingerprints.length > 0 ? { allowlistFingerprints: sec.allowlist_fingerprints } : {}),
  };
}

/** Evaluates the secret-scanning verdict using the generated `canon_guardrails` rule. */
export function evaluateSecretScanOutcome(params: {
  readonly enabled: boolean;
  readonly isForbiddenName: boolean;
  readonly isAllowlisted: boolean;
  readonly hasMatch: boolean;
}): SecretScanOutcome {
  return secretScanVerdict(params.enabled, params.isForbiddenName, params.isAllowlisted, params.hasMatch);
}

/** Maps a masked `CeloCiFinding` to an `E527` Canon diagnostic without exposing any raw secret. */
export function mapCeloFindingToDiagnostic(finding: CeloCiFinding): Diagnostic {
  const line = Math.max(1, finding.line);
  const pos = { line, col: 1, offset: 0 };
  const label =
    finding.ruleId === 'forbidden-filename' ? `Forbidden filename (${finding.kind})` : `Potential secret detected (${finding.ruleId})`;
  return makeDiagnostic('E527', finding.file, makeSpan(pos, pos), `${label}: ${finding.preview} [fingerprint: ${finding.fingerprint}]`, {
    hint: `Remove the secret or, if this is a verified false positive, add "${finding.fingerprint}" to [hygiene.secrets].allowlist_fingerprints in canon.toml.`,
  });
}
