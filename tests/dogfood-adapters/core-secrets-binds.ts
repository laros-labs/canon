import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forbiddenName, scanFiles, scanUnifiedDiff } from '@laros/celo/ci';
import { isValidSha256Hex, type HygieneConfig } from '../../src/core/index.ts';
import { runWorkspaceSecretScanWithCelo } from '../../src/cli/secret-scan.ts';
import { createMemoProbe } from './probe-helpers.ts';

const CELO_CI = { forbiddenName, scanFiles, scanUnifiedDiff };

function fakeToken(): string {
  // Synthesized at runtime so no static secret literal is committed.
  return ['gh', 'p_', 'a1B2c3D4e5F6g7H8i9', 'J0k1L2m3N4o5P6q7R8s9'].join('');
}

const FINGERPRINT_RE = /\[fingerprint: ([0-9a-f]{64})\]/;

function extractFingerprints(messages: readonly string[]): string[] {
  const out: string[] = [];
  for (const m of messages) {
    const match = FINGERPRINT_RE.exec(m);
    if (match?.[1] !== undefined) out.push(match[1]);
  }
  return out;
}

/** Live SHA-256 hex validator bound by `canon_guardrails::live_secret_fingerprint_valid`. */
export const liveSecretFingerprintValid = createMemoProbe((raw: string): boolean => isValidSha256Hex(raw));

/**
 * Live workspace secret-scanning probe bound by `canon_guardrails::live_secret_scan_outcome`.
 * Exercises real `runWorkspaceSecretScan` -> `@laros/celo/ci` `scanFiles` / `forbiddenName`.
 */
export function liveSecretScanOutcome(enabled: boolean, isForbiddenName: boolean, isAllowlisted: boolean, hasMatch: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), 'canon-secret-bind-'));
  try {
    const rel = isForbiddenName ? '.env' : 'app.ts';
    const body = hasMatch ? `export const token = "${fakeToken()}";\n` : 'export const ok = true;\n';
    writeFileSync(join(dir, rel), body, 'utf8');

    const baseHygiene: HygieneConfig = { test_patterns: [], scan_secrets: true };
    let allowlist: string[] = [];
    if (isAllowlisted) {
      const probe = runWorkspaceSecretScanWithCelo({ workspaceRoot: dir, hygiene: baseHygiene }, CELO_CI);
      if (probe.ok) allowlist = extractFingerprints(probe.diagnostics.map(d => d.message));
    }

    const activeHygiene: HygieneConfig = {
      test_patterns: [],
      scan_secrets: enabled,
      ...(allowlist.length > 0
        ? { secrets: { ignore_paths: [], enabled_rules: [], disabled_rules: [], allowlist_fingerprints: allowlist } }
        : {}),
    };
    const res = runWorkspaceSecretScanWithCelo({ workspaceRoot: dir, hygiene: activeHygiene }, CELO_CI);
    if (!enabled) return res.ok && res.diagnostics.length === 0 ? 'secret_scan_skipped' : 'secret_scan_e527';
    if (!res.ok) return 'secret_scan_e527';
    return res.diagnostics.some(d => d.code === 'E527') ? 'secret_scan_e527' : 'secret_scan_clean';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
