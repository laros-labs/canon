/**
 * Pure Core mutation testing plan, deterministic site selection, scoring,
 * floor evaluation (`E506`), and human-readable survivor reporting.
 *
 * Pure module: zero `node:*`, `bun:*`, `typescript`, or `Bun.*` imports.
 */

import { classifyMutantWorkerResult, computeMutationScoreTenths, evaluateMutationScoreVerdict } from './canon_guardrails.rules.canon.ts';
import type { MutantOutcome, MutantRunAction, MutationOperatorKind, MutationScoreVerdict } from './canon_guardrails.types.canon.ts';
import { makeDiagnostic, type Diagnostic } from './diagnostics.ts';
import { createSeededRng } from './fuzz-corpus.ts';
import { compareCodePoints } from './tokens.ts';

export type { MutantOutcome, MutantRunAction, MutationOperatorKind, MutationScoreVerdict };

export interface MutationSite {
  readonly id: string;
  readonly area: string;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly operator: MutationOperatorKind;
  readonly originalText: string;
  readonly mutatedText: string;
  readonly lineSnippet: string;
}

export interface MutantExecutionResult {
  readonly site: MutationSite;
  readonly outcome: MutantOutcome;
  readonly durationMs: number;
  readonly detail?: string;
}

export interface AreaMutationSummary {
  readonly area: string;
  readonly totalCandidates: number;
  readonly executed: number;
  readonly killed: number;
  readonly survived: number;
  readonly compileErrors: number;
  readonly timeouts: number;
  readonly scorePct: number;
  readonly scoreTenths: number;
  readonly verdict: MutationScoreVerdict;
  readonly survivors: readonly MutantExecutionResult[];
}

export interface MutationReport {
  readonly areas: readonly AreaMutationSummary[];
  readonly totalExecuted: number;
  readonly totalKilled: number;
  readonly totalSurvived: number;
  readonly totalCompileErrors: number;
  readonly totalTimeouts: number;
  readonly totalScorePct: number;
  readonly minScorePct?: number;
}

function shuffleInPlace<T>(items: T[], seed: number): void {
  const rng = createSeededRng(seed);
  for (let i = items.length - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
}

export const DEFAULT_MIN_MUTATION_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_MUTATION_TIMEOUT_MS = 300_000;

/**
 * Resolves effective per-mutant subprocess timeout: explicit CLI/config value
 * wins; otherwise auto-scales to `4x` baseline duration clamped to `[15s, 300s]`.
 */
export function resolveEffectiveMutationTimeoutMs(explicitMs: number | undefined, baselineDurationMs: number): number {
  if (explicitMs !== undefined) return explicitMs;
  const scaled = Math.round(Math.max(0, baselineDurationMs) * 4);
  return Math.max(DEFAULT_MIN_MUTATION_TIMEOUT_MS, Math.min(DEFAULT_MAX_MUTATION_TIMEOUT_MS, scaled));
}

/**
 * Deterministically selects up to `maxMutants` sites stratified across owned files
 * first (round-robin across files), then round-robin across operators within each file.
 */
export function selectMutationSites(candidates: readonly MutationSite[], maxMutants: number, seed: number): readonly MutationSite[] {
  const limit = Math.max(0, Math.floor(maxMutants));
  if (limit === 0 || candidates.length === 0) return [];
  const byFile = new Map<string, MutationSite[]>();
  for (const site of candidates) {
    let list = byFile.get(site.file);
    if (list === undefined) {
      list = [];
      byFile.set(site.file, list);
    }
    list.push(site);
  }
  const fileNames = [...byFile.keys()].sort(compareCodePoints);
  shuffleInPlace(fileNames, seed);

  const fileQueues: MutationSite[][] = fileNames.map((fileName, fileIdx) => {
    const opBuckets = new Map<string, MutationSite[]>();
    for (const site of byFile.get(fileName)!) {
      let list = opBuckets.get(site.operator);
      if (list === undefined) {
        list = [];
        opBuckets.set(site.operator, list);
      }
      list.push(site);
    }
    const opKeys = [...opBuckets.keys()].sort(compareCodePoints);
    shuffleInPlace(opKeys, seed + fileIdx * 104729);
    const opQueues = opKeys.map((opKey, opIdx) => {
      const q = [...opBuckets.get(opKey)!].sort((a, b) => a.startOffset - b.startOffset || compareCodePoints(a.id, b.id));
      shuffleInPlace(q, seed + fileIdx * 31397 + opIdx * 7919);
      return q;
    });
    const flattened: MutationSite[] = [];
    let opRound = 0;
    while (true) {
      let added = false;
      for (const q of opQueues) {
        if (opRound < q.length) {
          flattened.push(q[opRound]!);
          added = true;
        }
      }
      if (!added) break;
      opRound++;
    }
    return flattened;
  });

  const selected: MutationSite[] = [];
  let round = 0;
  while (selected.length < limit) {
    let added = false;
    for (const fq of fileQueues) {
      if (round < fq.length) {
        selected.push(fq[round]!);
        added = true;
        if (selected.length >= limit) break;
      }
    }
    if (!added) break;
    round++;
  }
  return selected;
}

/** Applies one single-site mutation to `source`, verifying the exact original slice matches first. */
export function applyMutationSiteToSource(source: string, site: MutationSite): string {
  const actual = source.slice(site.startOffset, site.endOffset);
  if (actual !== site.originalText) {
    throw new Error(
      `Mutation site mismatch for ${site.id}: expected ${JSON.stringify(site.originalText)} at ${site.startOffset}..${site.endOffset}, found ${JSON.stringify(actual)}.`,
    );
  }
  return `${source.slice(0, site.startOffset)}${site.mutatedText}${source.slice(site.endOffset)}`;
}

/** Summarizes executed mutant outcomes for one area using the `canon_guardrails` scoring rules. */
export function summarizeMutationResults(params: {
  readonly area: string;
  readonly totalCandidates: number;
  readonly results: readonly MutantExecutionResult[];
  readonly minScorePct?: number;
}): AreaMutationSummary {
  let killed = 0;
  let survived = 0;
  let compileErrors = 0;
  let timeouts = 0;
  const survivors: MutantExecutionResult[] = [];
  for (const r of params.results) {
    if (r.outcome === 'mutant_killed') killed++;
    else if (r.outcome === 'mutant_survived') {
      survived++;
      survivors.push(r);
    } else if (r.outcome === 'mutant_compile_error') compileErrors++;
    else if (r.outcome === 'mutant_timeout') timeouts++;
  }
  const detected = killed + timeouts;
  const valid = detected + survived;
  const hasMin = params.minScorePct !== undefined;
  const minTenths = hasMin ? Math.round(params.minScorePct! * 10) : 0;
  const scoreTenths = computeMutationScoreTenths(detected, valid);
  const verdict = evaluateMutationScoreVerdict(detected, survived, hasMin, minTenths);
  return {
    area: params.area,
    totalCandidates: params.totalCandidates,
    executed: params.results.length,
    killed,
    survived,
    compileErrors,
    timeouts,
    scorePct: scoreTenths / 10,
    scoreTenths,
    verdict,
    survivors,
  };
}

/** Aggregates per-area summaries into a workspace {@link MutationReport}. */
export function buildMutationReport(areas: readonly AreaMutationSummary[], minScorePct?: number): MutationReport {
  let totalExecuted = 0;
  let totalKilled = 0;
  let totalSurvived = 0;
  let totalCompileErrors = 0;
  let totalTimeouts = 0;
  for (const a of areas) {
    totalExecuted += a.executed;
    totalKilled += a.killed;
    totalSurvived += a.survived;
    totalCompileErrors += a.compileErrors;
    totalTimeouts += a.timeouts;
  }
  const totalScoreTenths = computeMutationScoreTenths(totalKilled + totalTimeouts, totalKilled + totalTimeouts + totalSurvived);
  return {
    areas,
    totalExecuted,
    totalKilled,
    totalSurvived,
    totalCompileErrors,
    totalTimeouts,
    totalScorePct: totalScoreTenths / 10,
    ...(minScorePct !== undefined ? { minScorePct } : {}),
  };
}

const ZERO_SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

const COMPILE_OR_PARSE_ERR_RE =
  /(?:SyntaxError|TS\d{4}|TransformError|Unexpected token|Expected |Failed to parse|Cannot parse|Unterminated|Invalid syntax|ParseError)/i;
const ADAPTER_RUNTIME_CRASH_RE = /^Adapter\s+"/i;

export interface MutantWorkerOutcomeInput {
  readonly timedOut?: boolean;
  readonly testsRun: number;
  readonly diagnostics: readonly Diagnostic[];
  readonly crashes: readonly string[];
}

export interface ClassifiedMutantWorkerOutcome {
  readonly action: MutantRunAction;
  readonly outcome?: MutantOutcome;
  readonly detail?: string;
}

/** Classifies a mutant worker subprocess result using the spec-backed `classifyMutantWorkerResult` grid. */
export function classifyTsMutantWorkerOutcome(res: MutantWorkerOutcomeInput): ClassifiedMutantWorkerOutcome {
  const timedOut = res.timedOut === true;
  const hasCompileDiag = res.diagnostics.some(d => d.code === 'E501' && COMPILE_OR_PARSE_ERR_RE.test(d.message));
  const hasCompileCrash = res.testsRun === 0 && res.diagnostics.length === 0 && res.crashes.some(c => COMPILE_OR_PARSE_ERR_RE.test(c));
  const hasCompileError = hasCompileDiag || hasCompileCrash;
  const hasInfraCrash =
    !timedOut &&
    !hasCompileError &&
    res.testsRun === 0 &&
    res.diagnostics.length === 0 &&
    res.crashes.length > 0 &&
    !res.crashes.some(c => ADAPTER_RUNTIME_CRASH_RE.test(c));
  const hasTestFailure = res.diagnostics.some(d => d.severity === 'error') || res.crashes.length > 0;
  const action = classifyMutantWorkerResult(timedOut, hasInfraCrash, hasCompileError, hasTestFailure);
  if (action === 'mut_act_timeout') {
    return { action, outcome: 'mutant_timeout', ...(res.crashes[0] !== undefined ? { detail: res.crashes[0] } : {}) };
  }
  if (action === 'mut_act_abort_infra') {
    return { action, ...(res.crashes[0] !== undefined ? { detail: res.crashes[0] } : {}) };
  }
  if (action === 'mut_act_compile_error') {
    const compileDiag = res.diagnostics.find(d => d.code === 'E501' && COMPILE_OR_PARSE_ERR_RE.test(d.message));
    const detail = compileDiag?.message ?? res.crashes[0];
    return { action, outcome: 'mutant_compile_error', ...(detail !== undefined ? { detail } : {}) };
  }
  if (action === 'mut_act_killed') {
    const firstErr = res.diagnostics.find(d => d.severity === 'error');
    const detail = firstErr?.message ?? res.crashes[0];
    return { action, outcome: 'mutant_killed', ...(detail !== undefined ? { detail } : {}) };
  }
  return { action, outcome: 'mutant_survived' };
}

/** Evaluates area mutation verdicts against optional `--mutation-min` and returns `E506` diagnostics. */
export function evaluateMutationDiagnostics(report: MutationReport, configFile: string): readonly Diagnostic[] {
  const diags: Diagnostic[] = [];
  const floorTenths = report.minScorePct !== undefined ? Math.round(report.minScorePct * 10) : 0;
  const floorLabel = (floorTenths / 10).toFixed(1);
  for (const area of report.areas) {
    if (area.verdict === 'mutation_score_below_min') {
      const top = area.survivors[0]?.site;
      const hint =
        top !== undefined
          ? `Top surviving mutant: ${top.file}:${top.line}:${top.col} [${top.operator}] ${top.originalText} -> ${top.mutatedText}`
          : undefined;
      diags.push(
        makeDiagnostic(
          'E506',
          configFile,
          ZERO_SPAN,
          `Mutation score for area "${area.area}" is ${area.scorePct.toFixed(1)}% (killed ${area.killed + area.timeouts}/${area.killed + area.timeouts + area.survived}), below minimum ${floorLabel}%.`,
          { area: area.area, ...(hint !== undefined ? { hint } : {}) },
        ),
      );
    } else if (area.verdict === 'mutation_no_valid_mutants' && report.minScorePct !== undefined) {
      diags.push(
        makeDiagnostic(
          'E506',
          configFile,
          ZERO_SPAN,
          `Mutation testing produced 0 valid mutants for area "${area.area}", so minimum score ${floorLabel}% cannot be verified.`,
          { area: area.area },
        ),
      );
    }
  }
  return diags;
}

/** Formats per-area mutation scores and every surviving mutant for terminal output. */
export function formatMutationReportHuman(report: MutationReport): string {
  if (report.areas.length === 0) return '';
  const floorSuffix = report.minScorePct !== undefined ? ` (min ${(Math.round(report.minScorePct * 10) / 10).toFixed(1)}%)` : '';
  const totalValid = report.totalKilled + report.totalTimeouts + report.totalSurvived;
  const totalScoreLabel = totalValid > 0 ? `${report.totalScorePct.toFixed(1)}%` : 'n/a';
  const lines = [
    `Mutation testing: ${totalScoreLabel}${floorSuffix} (${report.totalKilled} killed, ${report.totalTimeouts} timeout, ${report.totalSurvived} survived, ${report.totalCompileErrors} compile-error; ${report.totalExecuted} executed)`,
  ];
  for (const area of report.areas) {
    const areaScoreLabel = area.verdict === 'mutation_no_valid_mutants' ? 'n/a' : `${area.scorePct.toFixed(1)}%`;
    lines.push(
      `  area ${area.area}: ${areaScoreLabel} (${area.killed} killed, ${area.timeouts} timeout, ${area.survived} survived, ${area.compileErrors} compile-error of ${area.executed}/${area.totalCandidates})`,
    );
    for (const s of area.survivors) {
      const site = s.site;
      lines.push(
        `    - ${site.file}:${site.line}:${site.col} [${site.operator}] ${site.originalText} -> ${site.mutatedText} | ${site.lineSnippet}`,
      );
    }
  }
  return lines.join('\n');
}
