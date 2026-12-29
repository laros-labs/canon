/**
 * CLI orchestration helpers for `canon test --coverage`, `--coverage-lcov`,
 * `--coverage-ratchet`, and `--coverage-ratchet-update`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  aggregateV8CodeCoverage,
  buildCoverageFloorBaseline,
  evaluateCoverageFloorRatchet,
  formatCodeCoverageHuman,
  formatCodeCoverageLcov,
  formatDiagnosticsJson,
  normalizeCoverageUrlToWorkspacePath,
  parseHygieneRatchetJson,
  serializeCoverageJson,
  serializeHygieneRatchetJson,
  type CanonConfig,
  type CodeCoverageReport,
  type CoverageFloorRatchetEntry,
  type Diagnostic,
  type DirectLineCoverageFile,
  type FuzzRunSummary,
  type HygieneRatchetBaseline,
  type MutationReport,
  type ProgramEnv,
  type V8CoveragePayload,
} from '../core/index.ts';
import { collectOwnedCodeSources } from '../targets/ts/owned-files.ts';
import type { PortOpRunReport } from './port-runner.ts';

export interface TestCodeCoverageOptions {
  readonly enabled: boolean;
  readonly lcovPath?: string;
  readonly ratchetCheck: boolean;
  readonly ratchetUpdate: boolean;
  readonly ratchetFileOverride?: string;
  readonly cwd: string;
}

export interface FinalizedCodeCoverage {
  readonly report?: CodeCoverageReport;
  readonly diagnostics: readonly Diagnostic[];
  readonly humanBlock?: string;
}

function resolveRatchetPath(config: CanonConfig, workspaceRoot: string, opts: TestCodeCoverageOptions): string {
  if (opts.ratchetFileOverride !== undefined) return resolve(opts.cwd, opts.ratchetFileOverride);
  if (config.hygiene.ratchet_file !== undefined) return resolve(workspaceRoot, config.hygiene.ratchet_file);
  return resolve(workspaceRoot, '.canon', 'hygiene-ratchet.json');
}

function loadFileSourcesForPayloads(payloads: readonly V8CoveragePayload[], workspaceRoot: string): Map<string, string> {
  const sources = new Map<string, string>();
  for (const payload of payloads) {
    for (const script of payload.result) {
      const rel = normalizeCoverageUrlToWorkspacePath(script.url, workspaceRoot);
      if (rel === null || sources.has(rel)) continue;
      const abs = join(workspaceRoot, rel);
      if (!existsSync(abs)) continue;
      try {
        sources.set(rel, readFileSync(abs, 'utf8'));
      } catch {
        // Ignore unreadable source files.
      }
    }
  }
  return sources;
}

function readExistingRatchetBaseline(ratchetPath: string): HygieneRatchetBaseline {
  if (!existsSync(ratchetPath)) {
    return { version: 1, line_budgets: {}, clones: [] };
  }
  return parseHygieneRatchetJson(readFileSync(ratchetPath, 'utf8'), ratchetPath);
}

export const collectWorkspaceOwnedCodeSources = collectOwnedCodeSources;

/** Aggregates V8 + direct (Python/Rust) coverage, counts unimported `owns code` files at 0%, writes LCOV, and applies/updates `coverage_floors`. */
export function finalizeTestCodeCoverage(params: {
  readonly opts: TestCodeCoverageOptions;
  readonly payloads: readonly V8CoveragePayload[];
  readonly directFiles?: readonly DirectLineCoverageFile[];
  readonly workspaceRoot: string;
  readonly program: ProgramEnv;
  readonly config: CanonConfig;
  readonly activeAreas: ReadonlySet<string>;
  readonly hasTestFailures?: boolean;
  readonly isAreaFiltered?: boolean;
}): FinalizedCodeCoverage {
  const { opts, payloads, directFiles, workspaceRoot, program, config, activeAreas, hasTestFailures, isAreaFiltered } = params;
  if (!opts.enabled) return { diagnostics: [] };

  const fileSources = loadFileSourcesForPayloads(payloads, workspaceRoot);
  const allOwnedFiles = collectWorkspaceOwnedCodeSources(workspaceRoot, program, config, activeAreas);
  const report = aggregateV8CodeCoverage({
    payloads,
    ...(directFiles !== undefined && directFiles.length > 0 ? { directFiles } : {}),
    fileSources,
    allOwnedFiles,
    workspaceRoot,
    program,
    config,
    activeAreas,
  });
  const diags: Diagnostic[] = [];

  if (opts.lcovPath !== undefined) {
    const outPath = resolve(opts.cwd, opts.lcovPath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, formatCodeCoverageLcov(report), 'utf8');
  }

  if (opts.ratchetUpdate) {
    const ratchetPath = resolveRatchetPath(config, workspaceRoot, opts);
    if (hasTestFailures === true) {
      diags.push({
        code: 'E506',
        severity: 'error',
        file: ratchetPath,
        span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
        message: 'Refusing to update coverage_floors while tests have errors or crashes.',
      });
      return { report, diagnostics: diags, humanBlock: formatCodeCoverageHuman(report) };
    }
    let existing: HygieneRatchetBaseline;
    try {
      existing = readExistingRatchetBaseline(ratchetPath);
    } catch (err) {
      diags.push({
        code: 'E506',
        severity: 'error',
        file: ratchetPath,
        span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
        message: err instanceof Error ? err.message : String(err),
      });
      return { report, diagnostics: diags, humanBlock: formatCodeCoverageHuman(report) };
    }
    const mergedFloors: Record<string, CoverageFloorRatchetEntry> = {
      ...(existing.coverage_floors ?? {}),
      ...buildCoverageFloorBaseline(report),
    };
    const next: HygieneRatchetBaseline = { ...existing, coverage_floors: mergedFloors };
    mkdirSync(dirname(ratchetPath), { recursive: true });
    writeFileSync(ratchetPath, serializeHygieneRatchetJson(next), 'utf8');
  } else if (opts.ratchetCheck) {
    const ratchetPath = resolveRatchetPath(config, workspaceRoot, opts);
    if (!existsSync(ratchetPath)) {
      diags.push({
        code: 'E506',
        severity: 'error',
        file: ratchetPath,
        span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
        message: `Coverage ratchet baseline "${ratchetPath}" not found. Run "canon test --coverage --coverage-ratchet-update" first.`,
      });
    } else {
      try {
        const baseline = readExistingRatchetBaseline(ratchetPath);
        if (baseline.coverage_floors === undefined) {
          diags.push({
            code: 'E506',
            severity: 'error',
            file: ratchetPath,
            span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
            message: `Coverage ratchet baseline "${ratchetPath}" has no "coverage_floors" recorded. Run "canon test --coverage --coverage-ratchet-update" first.`,
          });
        } else {
          const targetFloors =
            isAreaFiltered === true
              ? Object.fromEntries(Object.entries(baseline.coverage_floors).filter(([a]) => activeAreas.has(a)))
              : baseline.coverage_floors;
          diags.push(...evaluateCoverageFloorRatchet(report, targetFloors, ratchetPath));
        }
      } catch (err) {
        diags.push({
          code: 'E506',
          severity: 'error',
          file: ratchetPath,
          span: { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } },
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return { report, diagnostics: diags, humanBlock: formatCodeCoverageHuman(report) };
}

/** Builds {@link TestCodeCoverageOptions} from parsed `canon test` flags. */
export function resolveTestCodeCoverageOptions(values: Readonly<Record<string, unknown>>, cwd: string): TestCodeCoverageOptions {
  return {
    enabled:
      values.coverage === true ||
      typeof values['coverage-lcov'] === 'string' ||
      values['coverage-ratchet'] === true ||
      values['coverage-ratchet-update'] === true,
    ...(typeof values['coverage-lcov'] === 'string' ? { lcovPath: values['coverage-lcov'] } : {}),
    ratchetCheck: values['coverage-ratchet'] === true,
    ratchetUpdate: values['coverage-ratchet-update'] === true,
    ...(typeof values['ratchet-file'] === 'string' ? { ratchetFileOverride: values['ratchet-file'] } : {}),
    cwd,
  };
}

/** Formats `canon test --json` output, preserving legacy shapes when `--coverage` is not enabled. */
export function formatCanonTestJsonOutput(params: {
  readonly diagnostics: readonly Diagnostic[];
  readonly portReports: readonly PortOpRunReport[];
  readonly coverageReport?: unknown;
  readonly codeCoverage?: CodeCoverageReport;
  readonly fuzzResults?: readonly FuzzRunSummary[];
  readonly mutationReport?: MutationReport;
}): string {
  const { diagnostics, portReports, coverageReport, codeCoverage, fuzzResults, mutationReport } = params;
  if (
    portReports.length > 0 ||
    codeCoverage !== undefined ||
    (fuzzResults !== undefined && fuzzResults.length > 0) ||
    mutationReport !== undefined
  ) {
    return JSON.stringify(
      {
        diagnostics,
        ...(coverageReport !== undefined ? { coverageReport } : {}),
        ...(portReports.length > 0 ? { portResults: portReports } : {}),
        ...(codeCoverage !== undefined ? { codeCoverage } : {}),
        ...(fuzzResults !== undefined && fuzzResults.length > 0 ? { fuzzResults } : {}),
        ...(mutationReport !== undefined ? { mutationReport } : {}),
      },
      null,
      2,
    );
  }
  if (coverageReport !== undefined) {
    return serializeCoverageJson({ diagnostics, coverageReport }).trimEnd();
  }
  return formatDiagnosticsJson(diagnostics);
}

/** Emits human-readable `canon test` diagnostics, summary, obligation report, and code coverage block. */
export function emitCanonTestHumanOutput(params: {
  readonly emittedDiags: readonly Diagnostic[];
  readonly allDiags: readonly Diagnostic[];
  readonly contents: ReadonlyMap<string, string>;
  readonly crashes: readonly string[];
  readonly areaCount: number;
  readonly totalRuns: number;
  readonly concurrency: boolean;
  readonly totalConcurrencyTrials: number;
  readonly portSummary: string;
  readonly simulatedWitnessReplay: boolean;
  readonly obligationHumanReport?: string;
  readonly codeCoverageHumanBlock?: string;
  readonly fuzzHumanBlock?: string;
  readonly mutationHumanBlock?: string;
  readonly formatHuman: (diags: readonly Diagnostic[], sources: ReadonlyMap<string, string>) => string;
}): void {
  if (params.emittedDiags.length > 0) console.error(params.formatHuman(params.emittedDiags, params.contents));
  for (const c of params.crashes) console.error(`canon test crash: ${c}`);
  if (params.crashes.length === 0 && !params.allDiags.some(d => d.severity === 'error')) {
    const concNote = params.concurrency
      ? `, ${params.totalConcurrencyTrials} concurrency trial(s)${params.totalConcurrencyTrials === 0 ? ' (no eligible concurrent pairs)' : ''}`
      : '';
    const portNote = params.portSummary.length > 0 ? `, ${params.portSummary}` : '';
    const simNote = params.simulatedWitnessReplay ? ' (simulated — not a live pass)' : '';
    console.log(
      `canon test: ${params.areaCount} area(s), ${params.totalRuns} run(s)${concNote}${portNote}${simNote} ${params.simulatedWitnessReplay ? 'simulated' : 'ok'}`,
    );
  }
  if (params.obligationHumanReport !== undefined) console.log(params.obligationHumanReport);
  if (params.fuzzHumanBlock !== undefined && params.fuzzHumanBlock.length > 0) console.log(params.fuzzHumanBlock);
  if (params.codeCoverageHumanBlock !== undefined) console.log(params.codeCoverageHumanBlock);
  if (params.mutationHumanBlock !== undefined && params.mutationHumanBlock.length > 0) console.log(params.mutationHumanBlock);
}
