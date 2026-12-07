import { spawnSync } from 'node:child_process';
import { makeDiagnostic, makeSpan, type Diagnostic } from '../core/diagnostics.ts';
import type { CitedDecisionRecord } from '../core/diff.ts';

export interface GovernanceDiagnosticEntry {
  readonly symbol: string;
  readonly status: 'missing' | 'undecided' | 'superseded' | 'rejected' | string;
  readonly message: string;
  readonly superseded_by?: string;
}

export interface GovernanceVerifyPayload {
  readonly diff?: unknown;
  readonly cited_decisions: readonly CitedDecisionRecord[];
}

export interface GovernanceVerifyResult {
  readonly ok: boolean;
  readonly diagnostics: readonly Diagnostic[];
}

/**
 * Pipes Canon spec diff and cited `Because` decision IDs to an external
 * `[governance].verify_cmd` process over stdin and maps returned records
 * to `E701` (`UnapprovedSpecChange`) / `W702` (`SupersededDecisionRef`).
 *
 * Returns `{ ok: true, diagnostics: [] }` with zero external calls when `verifyCmd` is unset.
 */
export function runGovernanceVerify(
  verifyCmd: string | undefined,
  payload: GovernanceVerifyPayload,
  cwd: string,
): GovernanceVerifyResult {
  if (verifyCmd === undefined || verifyCmd.trim().length === 0) {
    return { ok: true, diagnostics: [] };
  }

  const proc = spawnSync(verifyCmd, {
    cwd,
    shell: true,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15_000,
  });

  const fallbackSpan = () =>
    makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

  if (proc.error) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          `Governance verify_cmd failed to execute: ${proc.error.message}`,
          { severity: 'error' },
        ),
      ],
    };
  }

  const stdout = (proc.stdout ?? '').trim();
  const stderr = (proc.stderr ?? '').trim();
  if (stdout.length === 0) {
    if (proc.status === 0) {
      return { ok: true, diagnostics: [] };
    }
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          `Governance verify_cmd exited with status ${proc.status ?? 1}${stderr ? `: ${stderr}` : ''}.`,
          { severity: 'error' },
        ),
      ],
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(stdout);
  } catch (err) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          `Governance verify_cmd returned invalid JSON (${err instanceof Error ? err.message : String(err)}).`,
          { severity: 'error' },
        ),
      ],
    };
  }

  if (parsedRaw === null || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          'Governance verify_cmd must return a JSON object.',
          { severity: 'error' },
        ),
      ],
    };
  }
  const parsed = parsedRaw as { ok?: unknown; diagnostics?: unknown };

  if (parsed.diagnostics !== undefined && !Array.isArray(parsed.diagnostics)) {
    return {
      ok: false,
      diagnostics: [
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          'Governance verify_cmd returned non-array "diagnostics" field.',
          { severity: 'error' },
        ),
      ],
    };
  }

  const qualifiedMap = new Map<string, CitedDecisionRecord>();
  const unqualifiedCounts = new Map<string, number>();
  const unqualifiedCandidates = new Map<string, CitedDecisionRecord>();
  for (const c of payload.cited_decisions) {
    qualifiedMap.set(`${c.area}::${c.name}`, c);
    unqualifiedCounts.set(c.name, (unqualifiedCounts.get(c.name) ?? 0) + 1);
    unqualifiedCandidates.set(c.name, c);
  }
  const unambiguousMap = new Map<string, CitedDecisionRecord>();
  for (const [name, c] of unqualifiedCandidates) {
    if (unqualifiedCounts.get(name) === 1) {
      unambiguousMap.set(name, c);
    }
  }

  const outDiags: Diagnostic[] = [];
  const rawList = Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [];

  for (const rawItem of rawList) {
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      outDiags.push(
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          'Governance verify_cmd returned a malformed diagnostic entry.',
          { severity: 'error' },
        ),
      );
      continue;
    }
    const item = rawItem as Partial<GovernanceDiagnosticEntry>;
    if (
      typeof item.symbol !== 'string' ||
      typeof item.status !== 'string' ||
      typeof item.message !== 'string'
    ) {
      outDiags.push(
        makeDiagnostic(
          'E701',
          'canon.toml',
          fallbackSpan(),
          'Governance verify_cmd diagnostic entry requires string "symbol", "status", and "message".',
          { severity: 'error' },
        ),
      );
      continue;
    }
    const citation = qualifiedMap.get(item.symbol) ?? unambiguousMap.get(item.symbol);
    const file = citation?.file ?? 'canon.toml';
    const span = citation?.span ?? fallbackSpan();
    const isSuperseded = item.status === 'superseded';
    const extra =
      typeof item.superseded_by === 'string' && item.superseded_by.length > 0
        ? ` (superseded by "${item.superseded_by}")`
        : '';
    outDiags.push(
      makeDiagnostic(
        isSuperseded ? 'W702' : 'E701',
        file,
        span,
        item.message + extra,
        {
          severity: isSuperseded ? 'warning' : 'error',
          ...(citation !== undefined ? { area: citation.area } : {}),
        },
      ),
    );
  }

  const hasError = outDiags.some((d) => d.severity === 'error');
  const invalidOk = parsed.ok !== undefined && typeof parsed.ok !== 'boolean';
  const explicitFail = parsed.ok === false || invalidOk || proc.status !== 0;
  if (explicitFail && !hasError) {
    outDiags.push(
      makeDiagnostic(
        'E701',
        'canon.toml',
        fallbackSpan(),
        invalidOk
          ? 'Governance verify_cmd returned non-boolean "ok" field.'
          : stderr || `Governance verification rejected spec changes (exit ${proc.status ?? 0}).`,
        { severity: 'error' },
      ),
    );
  }

  const resolvedOk = parsed.ok !== undefined ? parsed.ok === true : proc.status === 0;
  return {
    ok: resolvedOk && !outDiags.some((d) => d.severity === 'error') && proc.status === 0,
    diagnostics: outDiags,
  };
}
