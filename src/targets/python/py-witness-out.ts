import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { CanonicalTrace } from '../../core/runtime/witness-replay.ts';
import { failureWitnessFileName, formatWitnessReplayHint } from '../../core/runtime/witness-trace.ts';

export interface RawPyFailedWitness {
  readonly adapter: string;
  readonly diagIndex: number;
  readonly trace: CanonicalTrace;
}

/** Writes returned Python failure witness JSON files under `<outGenDir>/witnesses/` and attaches replay hints. */
export function attachPythonFailureWitnesses(params: {
  readonly failedWitnesses: readonly RawPyFailedWitness[] | undefined;
  readonly diagnostics: Diagnostic[];
  readonly outGenDir: string;
  readonly workspaceRoot: string;
  readonly areaName: string;
}): void {
  const { failedWitnesses, diagnostics, outGenDir, workspaceRoot, areaName } = params;
  if (failedWitnesses === undefined || failedWitnesses.length === 0) return;
  for (const fw of failedWitnesses) {
    const diag = diagnostics[fw.diagIndex];
    if (diag === undefined) continue;
    let relPath: string | null = null;
    try {
      const dir = join(outGenDir, 'witnesses');
      mkdirSync(dir, { recursive: true });
      const absPath = join(dir, failureWitnessFileName(areaName, fw.adapter));
      writeFileSync(absPath, `${JSON.stringify(fw.trace, null, 2)}\n`, 'utf8');
      relPath = toPosixPath(relative(workspaceRoot, absPath));
    } catch {
      relPath = null;
    }
    if (relPath === null) continue;
    diagnostics[fw.diagIndex] = makeDiagnostic(diag.code, diag.file, diag.span, diag.message, {
      ...(diag.severity !== undefined ? { severity: diag.severity } : {}),
      ...(diag.area !== undefined ? { area: diag.area } : {}),
      ...(diag.because !== undefined ? { because: diag.because } : {}),
      hint: formatWitnessReplayHint(diag.hint, relPath, areaName, fw.adapter),
    });
  }
}
