import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { obligationCountsAsCovered } from '../../core/canon_core.rules.canon.ts';
import {
  buildCoverageReport,
  checkWitnessCacheFreshness,
  extractAreaLawObligations,
  parseCoverageWitnessJson,
  serializeCoverageWitnessJson,
  witnessFileNameForObligation,
  type CoverageReport,
  type CoverageWitnessFile,
  type LawObligation,
  type ObligationOutcome,
  type ObligationStatus,
  type StateOrigin,
} from '../../core/index.ts';
import { makeDiagnostic, type Diagnostic } from '../../core/diagnostics.ts';
import { fileForSpan, type AreaEnv, type ProgramEnv } from '../../core/env.ts';
import { getOrLowerArea } from '../../core/ir/lower.ts';
import { buildVacuousLawW406DiagFromLaw, type LawCoverageObservation } from '../../core/law-coverage.ts';
import { toPosixPath } from '../../core/paths.ts';
import { decodeWitness } from '../../core/runtime/witness-decode.ts';
import type { CanonicalTrace } from '../../core/runtime/witness-replay.ts';
import { failureWitnessFileName, formatWitnessReplayHint } from '../../core/runtime/witness-trace.ts';
import type { SemType } from '../../core/types.ts';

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

export interface PyLawHitObs {
  readonly law: string;
  readonly context: 'model_only' | 'adapter_observed';
  readonly adapter?: string;
  readonly hits: number;
  readonly runs: number;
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

export interface PyCoverageWitnessEvidence {
  readonly pureArgs?: readonly unknown[];
  readonly trace?: CanonicalTrace;
  readonly seed?: number;
  readonly stateOrigin?: StateOrigin;
}

export interface PyCoverageReportOptions {
  readonly area: AreaEnv;
  readonly program: ProgramEnv;
  readonly workspaceRoot: string;
  readonly outGenDir?: string;
  readonly witnessCacheDir?: string;
  readonly selectedAdapterIds?: readonly string[];
  readonly executedAdapters?: readonly string[];
  readonly executedModel?: boolean;
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly diagnostics?: readonly Diagnostic[];
  readonly vacuousLaws?: readonly PyVacuousLawObs[];
  readonly lawHits?: readonly PyLawHitObs[];
  readonly failedWitnesses?: readonly RawPyFailedWitness[];
  readonly coverageWitnessData?: Readonly<Record<string, PyCoverageWitnessEvidence>>;
  readonly sourceText?: string;
  readonly bounds?: { readonly runs: number; readonly maxSteps: number };
  readonly missingCapabilitiesByAdapter?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface PyCoverageBuildResult {
  readonly report: CoverageReport;
  readonly obligations: readonly LawObligation[];
  readonly cacheHits: number;
  readonly staleCacheCount: number;
  readonly writtenWitnessPaths: readonly string[];
}

const ADAPTER_CRASH_CODES: ReadonlySet<string> = new Set(['E501', 'E509', 'E510']);

function mentionsName(msg: string, name: string): boolean {
  return msg.includes(`'${name}'`) || msg.includes(`"${name}"`);
}

function diagMentionsLaw(msg: string, lawName: string): boolean {
  return mentionsName(msg, lawName) || msg.includes(`law=${lawName}`);
}

function diagMatchesObligation(diag: Diagnostic, ob: LawObligation): boolean {
  if (diag.code !== 'E506') return false;
  if (!diagMentionsLaw(diag.message, ob.law)) return false;
  if (ob.context === 'adapter_observed') {
    return ob.adapter !== undefined && mentionsName(diag.message, ob.adapter);
  }
  return !/\bon adapter ['"]/i.test(diag.message) && !/\bAdapter ['"]/.test(diag.message);
}

function findAdapterCrashDiag(diagnostics: readonly Diagnostic[], ob: LawObligation): Diagnostic | undefined {
  if (ob.context !== 'adapter_observed' || ob.adapter === undefined) return undefined;
  return diagnostics.find(d => {
    if (!ADAPTER_CRASH_CODES.has(d.code)) return false;
    if (mentionsName(d.message, ob.adapter!)) return true;
    return d.area === ob.area && !/\bAdapter ['"]/.test(d.message);
  });
}

/**
 * Extracts Track 4 law obligations for a Python-tested area, reconciles them
 * with cached coverage witnesses (invalidating stale guardFingerprints),
 * separates `model_only` vs `adapter_observed`, and returns a versioned `CoverageReport`.
 */
export function buildPythonAreaCoverageReport(opts: PyCoverageReportOptions): PyCoverageBuildResult {
  const {
    area,
    program,
    workspaceRoot,
    witnessCacheDir,
    selectedAdapterIds,
    executedAdapters,
    executedModel,
    cliRuns,
    cliSeed,
    diagnostics,
    vacuousLaws,
    lawHits,
    failedWitnesses,
    coverageWitnessData,
    sourceText,
    missingCapabilitiesByAdapter,
  } = opts;
  const effectiveBounds = opts.bounds ?? { runs: cliRuns ?? 100, maxSteps: 12 };
  const seed = cliSeed ?? 1;
  const allDiags = diagnostics ?? [];
  const hasRunResults = diagnostics !== undefined || vacuousLaws !== undefined || failedWitnesses !== undefined || lawHits !== undefined;
  const obligations = extractAreaLawObligations(area, program, {
    ...(selectedAdapterIds !== undefined ? { adapters: selectedAdapterIds } : {}),
    ...(sourceText !== undefined ? { sourceText } : {}),
  });

  let cacheHits = 0;
  let staleCacheCount = 0;
  const writtenWitnessPaths: string[] = [];
  const outcomes: ObligationOutcome[] = [];
  const hasPureDecodeErr = allDiags.some(d => d.code === 'E403' && /pure law/i.test(d.message));

  const irLaws = getOrLowerArea(area, program).laws;
  const expectedVarTypesForLaw = (lawName: string): readonly SemType[] | undefined => {
    const irLaw = irLaws.find(l => l.name === lawName);
    if (irLaw === undefined) return undefined;
    const types: SemType[] = [];
    for (const q of irLaw.quantifiers) {
      if (q.kind === 'vars' && q.domainKind === 'type') {
        for (let i = 0; i < q.names.length; i++) types.push(q.varType);
      }
    }
    return types;
  };

  for (const ob of obligations) {
    let freshCached: CoverageWitnessFile | null = null;
    let witnessPath: string | undefined;
    const cacheAbs = witnessCacheDir !== undefined ? join(witnessCacheDir, witnessFileNameForObligation(ob.id)) : undefined;
    const varTypes = ob.mode === 'pure' ? expectedVarTypesForLaw(ob.law) : undefined;

    if (cacheAbs !== undefined && existsSync(cacheAbs)) {
      try {
        const parsed = parseCoverageWitnessJson(readFileSync(cacheAbs, 'utf8'), cacheAbs);
        const decoded = decodeWitness({
          raw: parsed,
          expectedFingerprint: ob.guardFingerprint,
          expectedArea: ob.area,
          expectedLaw: ob.law,
          ...(varTypes !== undefined ? { expectedVarTypes: varTypes } : {}),
          areaEnv: area,
          program,
        });
        if (checkWitnessCacheFreshness(parsed, ob.guardFingerprint) === 'fresh' && decoded.disposition === 'witness_replay_ok') {
          freshCached = parsed;
          cacheHits += 1;
          witnessPath = toPosixPath(relative(workspaceRoot, cacheAbs));
        } else {
          staleCacheCount += 1;
        }
      } catch {
        staleCacheCount += 1;
      }
    }

    const missingCap = ob.adapter !== undefined ? missingCapabilitiesByAdapter?.[ob.adapter]?.[ob.law] : undefined;
    const failDiag = allDiags.find(d => diagMatchesObligation(d, ob));
    const adapterCrashDiag = findAdapterCrashDiag(allDiags, ob);
    const vacObs = (vacuousLaws ?? []).find(
      vl => vl.law === ob.law && (ob.context === 'model_only' ? vl.adapter === undefined : vl.adapter === ob.adapter),
    );
    const failWitness =
      failDiag !== undefined && diagnostics !== undefined
        ? (failedWitnesses ?? []).find(
            fw => diagnostics[fw.diagIndex] === failDiag && (ob.adapter === undefined || fw.adapter === ob.adapter),
          )
        : undefined;
    const covEvidence = coverageWitnessData?.[ob.id];
    const adapterWasExecuted =
      ob.context !== 'adapter_observed' ||
      (ob.adapter !== undefined && (executedAdapters === undefined || executedAdapters.includes(ob.adapter)));
    const modelWasExecuted = ob.context !== 'model_only' || executedModel !== false;
    const hitObs = (lawHits ?? []).find(
      lh =>
        lh.law === ob.law &&
        (ob.context === 'model_only'
          ? lh.context === 'model_only' && lh.adapter === undefined
          : lh.context === 'adapter_observed' && lh.adapter === ob.adapter),
    );
    const positiveHits = hitObs !== undefined && hitObs.hits > 0 ? hitObs.hits : 0;
    const hasRealCovEvidence = covEvidence !== undefined && (covEvidence.trace !== undefined || covEvidence.pureArgs !== undefined);
    const canMarkCovered = obligationCountsAsCovered(positiveHits > 0, failDiag === undefined, false);

    let status: ObligationStatus;
    let stateOrigin: StateOrigin | undefined;
    let guardHits = 0;
    let attempts = effectiveBounds.runs;
    let message: string | undefined;
    let missingCapability: string | undefined = missingCap;

    if (missingCap !== undefined) {
      status = 'missing_adapter_capability';
      attempts = 0;
      message = `Adapter '${ob.adapter}' lacks required capability '${missingCap}'.`;
    } else if (failDiag !== undefined) {
      status = 'failed';
      stateOrigin = ob.mode === 'reachable' ? 'reached' : 'constructed';
      guardHits = 1;
      message = failDiag.message;
    } else if (adapterCrashDiag !== undefined) {
      status = adapterCrashDiag.code === 'E510' ? 'missing_adapter_capability' : 'unsupported';
      attempts = 0;
      if (adapterCrashDiag.code === 'E510') missingCapability = 'adapter_hook';
      message = adapterCrashDiag.message;
    } else if ((ob.mode === 'pure' && hasPureDecodeErr) || (ob.context === 'adapter_observed' && ob.mode === 'pure')) {
      status = 'unsupported';
      attempts = 0;
      message =
        ob.context === 'adapter_observed'
          ? 'Pure laws are verified in model_only context, not adapter_observed.'
          : 'Pure law evaluation aborted on wire decode error.';
    } else if (vacObs !== undefined) {
      status = 'budget_exhausted';
      guardHits = 0;
      attempts = vacObs.runs;
      message = `No qualifying witness found across ${vacObs.runs} run(s).`;
    } else if (!hasRunResults) {
      status = 'budget_exhausted';
      attempts = 0;
      message =
        freshCached !== null
          ? 'Cached witness found but not re-verified against current execution.'
          : 'No Python execution results supplied for this obligation.';
    } else if (!adapterWasExecuted) {
      status = 'budget_exhausted';
      attempts = 0;
      message = `Adapter '${ob.adapter}' was not executed in this run.`;
    } else if (!modelWasExecuted) {
      status = 'budget_exhausted';
      attempts = 0;
      message = 'Model checks were not executed in this run.';
    } else if (!canMarkCovered) {
      status = 'budget_exhausted';
      guardHits = 0;
      attempts = hitObs?.runs ?? effectiveBounds.runs;
      message = 'No positive guard-hit evidence recorded for this obligation.';
    } else {
      status = 'covered';
      stateOrigin = covEvidence?.stateOrigin ?? freshCached?.stateOrigin ?? (ob.mode === 'reachable' ? 'reached' : 'constructed');
      guardHits = positiveHits;
    }

    if (cacheAbs !== undefined && witnessCacheDir !== undefined) {
      const shouldWriteCoverage = status === 'covered' && freshCached === null && hasRealCovEvidence;
      const shouldWriteFailure = status === 'failed' && failWitness !== undefined;
      if (shouldWriteCoverage || shouldWriteFailure) {
        try {
          mkdirSync(witnessCacheDir, { recursive: true });
          const payload: CoverageWitnessFile = {
            version: 1,
            kind: shouldWriteFailure ? 'failure' : 'coverage',
            obligationId: ob.id,
            area: ob.area,
            law: ob.law,
            mode: ob.mode,
            ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
            stateOrigin: stateOrigin ?? (ob.mode === 'reachable' ? 'reached' : 'constructed'),
            guardFingerprint: ob.guardFingerprint,
            seed: covEvidence?.seed ?? freshCached?.seed ?? seed,
            ...(shouldWriteCoverage && covEvidence?.pureArgs !== undefined ? { pureArgs: covEvidence.pureArgs } : {}),
            ...(shouldWriteCoverage && covEvidence?.trace !== undefined ? { trace: covEvidence.trace } : {}),
            ...(shouldWriteFailure && failWitness !== undefined ? { trace: failWitness.trace } : {}),
          };
          const outCheck = decodeWitness({
            raw: payload,
            expectedFingerprint: ob.guardFingerprint,
            expectedArea: ob.area,
            expectedLaw: ob.law,
            ...(shouldWriteCoverage && varTypes !== undefined ? { expectedVarTypes: varTypes } : {}),
            areaEnv: area,
            program,
          });
          if (outCheck.disposition === 'witness_replay_ok') {
            writeFileSync(cacheAbs, serializeCoverageWitnessJson(payload), 'utf8');
            const rel = toPosixPath(relative(workspaceRoot, cacheAbs));
            witnessPath = rel;
            writtenWitnessPaths.push(rel);
          }
        } catch {
          // Best-effort cache persistence; never abort coverage reporting.
        }
      }
    }

    outcomes.push({
      obligationId: ob.id,
      area: ob.area,
      law: ob.law,
      mode: ob.mode,
      context: ob.context,
      ...(ob.adapter !== undefined ? { adapter: ob.adapter } : {}),
      status,
      guardFingerprint: ob.guardFingerprint,
      ...(stateOrigin !== undefined ? { stateOrigin } : {}),
      ...(witnessPath !== undefined ? { witnessPath } : {}),
      seed,
      bounds: effectiveBounds,
      guardHits,
      attempts,
      ...(message !== undefined ? { message } : {}),
      ...(missingCapability !== undefined ? { missingCapability } : {}),
    });
  }

  return { report: buildCoverageReport(outcomes), obligations, cacheHits, staleCacheCount, writtenWitnessPaths };
}
