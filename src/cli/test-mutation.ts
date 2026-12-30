/**
 * CLI option parsing and orchestration for coverage-guided fuzzing (`--fuzz`)
 * and mutation testing (`--mutation`, `--mutation-min`, `--mutation-max`,
 * `--mutation-timeout`).
 */

import {
  evaluateMutationDiagnostics,
  formatMutationReportHuman,
  isGeneratedCoverageFile,
  makeDiagnostic,
  mapFileToOwnsCodeAreas,
  resolveEffectiveMutationTimeoutMs,
  type CanonConfig,
  type Diagnostic,
  type MutationReport,
  type ProgramEnv,
  type WitnessFileInput,
} from '../core/index.ts';
import { formatCliUsageError } from './args.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import { collectWorkspaceOwnedCodeSources } from './test-coverage.ts';
import { isPythonTargetId, isRustTargetId } from './workspace.ts';

export interface FuzzAndMutationCliOptions {
  readonly coverageGuided: boolean;
  readonly explicitFuzzFlag: boolean;
  readonly fuzzCorpusMax?: number;
  readonly mutationEnabled: boolean;
  readonly mutationMinScore?: number;
  readonly mutationMaxMutants?: number;
  readonly mutationTimeoutMs?: number;
}

const TS_JS_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/i;

/** Parses and validates `--fuzz` and `--mutation*` CLI options. */
export function resolveFuzzAndMutationOptions(
  values: Readonly<Record<string, unknown>>,
  config: CanonConfig,
): { readonly ok: true; readonly options: FuzzAndMutationCliOptions } | { readonly ok: false; readonly error: string } {
  const explicitFuzzFlag = values.fuzz === true;
  const coverageGuided = explicitFuzzFlag || config.verification.coverage_guided === true;

  let fuzzCorpusMax = config.verification.fuzz_corpus_max;
  if (typeof values['fuzz-corpus-max'] === 'string') {
    const n = Number(values['fuzz-corpus-max'].trim());
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, error: formatCliUsageError('test', '"--fuzz-corpus-max" requires a positive integer') };
    }
    fuzzCorpusMax = n;
  }

  const mutationEnabled =
    values.mutation === true ||
    typeof values['mutation-min'] === 'string' ||
    typeof values['mutation-max'] === 'string' ||
    typeof values['mutation-timeout'] === 'string';
  let mutationMinScore = config.verification.mutation_min_score;
  if (typeof values['mutation-min'] === 'string') {
    const raw = values['mutation-min'].trim();
    const n = Number(raw);
    if (raw.length === 0 || !Number.isFinite(n) || n < 0 || n > 100) {
      return { ok: false, error: formatCliUsageError('test', '"--mutation-min" requires a number between 0 and 100') };
    }
    mutationMinScore = n;
  }

  let mutationMaxMutants = config.verification.mutation_max_mutants;
  if (typeof values['mutation-max'] === 'string') {
    const n = Number(values['mutation-max'].trim());
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, error: formatCliUsageError('test', '"--mutation-max" requires a positive integer') };
    }
    mutationMaxMutants = n;
  }

  let mutationTimeoutMs = config.verification.mutation_timeout_ms;
  if (typeof values['mutation-timeout'] === 'string') {
    const n = Number(values['mutation-timeout'].trim());
    if (!Number.isInteger(n) || n < 100) {
      return { ok: false, error: formatCliUsageError('test', '"--mutation-timeout" requires an integer >= 100 (ms)') };
    }
    mutationTimeoutMs = n;
  }

  return {
    ok: true,
    options: {
      coverageGuided,
      explicitFuzzFlag,
      ...(fuzzCorpusMax !== undefined ? { fuzzCorpusMax } : {}),
      mutationEnabled,
      ...(mutationMinScore !== undefined ? { mutationMinScore } : {}),
      ...(mutationMaxMutants !== undefined ? { mutationMaxMutants } : {}),
      ...(mutationTimeoutMs !== undefined ? { mutationTimeoutMs } : {}),
    },
  };
}

export interface FinalizedMutationRun {
  readonly report?: MutationReport;
  readonly diagnostics: readonly Diagnostic[];
  readonly humanBlock?: string;
  readonly infraError?: string;
}

const ZERO_SPAN = { start: { line: 1, col: 1, offset: 0 }, end: { line: 1, col: 1, offset: 0 } };

/** Executes isolated TS mutation testing after baseline `canon test` passes. */
export async function finalizeTestMutationRun(params: {
  readonly opts: FuzzAndMutationCliOptions;
  readonly activeTargets: readonly string[];
  readonly hasBaselineFailures: boolean;
  readonly program: ProgramEnv;
  readonly specContents: ReadonlyMap<string, string>;
  readonly activeAreas: ReadonlySet<string>;
  readonly config: CanonConfig;
  readonly configFile: string;
  readonly workspaceRoot: string;
  readonly selectedAdapters: readonly string[];
  readonly baselineDurationMs?: number;
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly strictImportsOnly: boolean;
  readonly witnesses: readonly WitnessFileInput[];
  readonly json: boolean;
}): Promise<FinalizedMutationRun> {
  if (!params.opts.mutationEnabled) return { diagnostics: [] };

  const hasTsTarget = params.activeTargets.some(t => {
    const clean = t.trim().toLowerCase();
    return !isPythonTargetId(clean) && !isRustTargetId(clean);
  });
  if (!hasTsTarget) {
    return {
      diagnostics: [
        makeDiagnostic(
          'E506',
          params.configFile,
          ZERO_SPAN,
          '"--mutation" is currently supported for the TypeScript target only (no active TypeScript target selected).',
        ),
      ],
    };
  }

  if (params.hasBaselineFailures) {
    return { diagnostics: [], humanBlock: 'Mutation testing: skipped because baseline canon test failed.' };
  }

  const ownedSources = collectWorkspaceOwnedCodeSources(params.workspaceRoot, params.program, params.config, params.activeAreas);
  const ownedFilesByArea = new Map<string, { readonly relPath: string; readonly source: string }[]>();
  for (const [relPath, source] of ownedSources) {
    if (!TS_JS_SOURCE_EXT_RE.test(relPath) || isGeneratedCoverageFile(relPath, params.config)) continue;
    const areas = mapFileToOwnsCodeAreas(relPath, params.program, params.config).filter(a => params.activeAreas.has(a));
    for (const areaName of areas) {
      let list = ownedFilesByArea.get(areaName);
      if (list === undefined) {
        list = [];
        ownedFilesByArea.set(areaName, list);
      }
      list.push({ relPath, source });
    }
  }

  const specFiles = [...params.specContents.entries()].map(([file, content]) => ({ file, content }));
  const { runTsAreaMutationTesting } = await import('../targets/ts/mutation-runner.ts');
  const res = await runTsAreaMutationTesting({
    specFiles,
    ownedFilesByArea,
    activeAreas: [...params.activeAreas],
    config: params.config,
    workspaceRoot: params.workspaceRoot,
    selectedAdapters: params.selectedAdapters,
    maxMutants: params.opts.mutationMaxMutants ?? 50,
    timeoutMs: resolveEffectiveMutationTimeoutMs(params.opts.mutationTimeoutMs, params.baselineDurationMs ?? 0),
    ...(params.opts.mutationMinScore !== undefined ? { minScorePct: params.opts.mutationMinScore } : {}),
    ...(params.cliRuns !== undefined ? { cliRuns: params.cliRuns } : {}),
    ...(params.cliSeed !== undefined ? { cliSeed: params.cliSeed } : {}),
    ...(params.draft ? { draft: true } : {}),
    ...(params.concurrency ? { concurrency: true } : {}),
    ...(params.opts.coverageGuided ? { coverageGuided: true } : {}),
    ...(params.opts.fuzzCorpusMax !== undefined ? { fuzzCorpusMax: params.opts.fuzzCorpusMax } : {}),
    strictImportsOnly: params.strictImportsOnly,
    witnesses: params.witnesses,
    emitBindsBarrel: (outGenDir, rootDir) =>
      emitWorkspaceBindsBarrel(
        params.program,
        outGenDir,
        rootDir,
        params.config.project.target === 'javascript' || params.config.project.target === 'js' ? 'javascript' : 'typescript',
      ),
    ...(!params.json
      ? {
          onProgress: (area, index, total, site, outcome) => {
            process.stderr.write(
              `  [mutation ${area} ${index}/${total}] ${site.file}:${site.line}:${site.col} ${site.operator} -> ${outcome}\n`,
            );
          },
        }
      : {}),
  });
  if (res.infraError !== undefined) {
    return { report: res.report, diagnostics: [], infraError: res.infraError };
  }
  const diagnostics = evaluateMutationDiagnostics(res.report, params.configFile);
  return { report: res.report, diagnostics, humanBlock: formatMutationReportHuman(res.report) };
}
