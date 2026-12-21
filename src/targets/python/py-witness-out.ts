import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { buildVacuousLawW406DiagFromLaw, type LawCoverageObservation } from '../../core/law-coverage.ts';
import { toPosixPath } from '../../core/paths.ts';
import type { CanonicalTrace } from '../../core/runtime/witness-replay.ts';
import { failureWitnessFileName, formatWitnessReplayHint } from '../../core/runtime/witness-trace.ts';

export interface RawPyFailedWitness {
  readonly adapter: string;
  readonly diagIndex: number;
  readonly trace: CanonicalTrace;
}

export interface PyVacuousLawObs {
  readonly law: string;
  readonly runs: number;
  readonly adapter?: string;
  readonly obs?: LawCoverageObservation | null;
}

/** Attaches structured W406 diagnostics from Python conditional law coverage observations. */
export function attachPythonVacuousDiagnostics(params: {
  readonly vacuousLaws: readonly PyVacuousLawObs[] | undefined;
  readonly diagnostics: Diagnostic[];
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly workspaceRoot: string;
}): number {
  const { vacuousLaws, diagnostics, area, program, workspaceRoot } = params;
  if (vacuousLaws === undefined || vacuousLaws.length === 0) return 0;
  let added = 0;
  const irLaws = getOrLowerArea(area, program).laws;
  for (const vl of vacuousLaws) {
    const irLaw = irLaws.find(l => l.name === vl.law);
    if (irLaw === undefined) continue;
    const specFile = fileForSpan(area, irLaw.span);
    let sourceText: string | undefined;
    try {
      sourceText = readFileSync(resolve(workspaceRoot, specFile), 'utf8');
    } catch {
      sourceText = undefined;
    }
    const wDiag = buildVacuousLawW406DiagFromLaw({
      irLaw,
      areaName: area.areaName,
      specFile,
      sourceText,
      runs: vl.runs,
      ...(vl.obs != null ? { obs: vl.obs } : {}),
      ...(vl.adapter !== undefined ? { adapterName: vl.adapter } : {}),
    });
    if (wDiag !== null) {
      diagnostics.push(wDiag);
      added++;
    }
  }
  return added;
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
