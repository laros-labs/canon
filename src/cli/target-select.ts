import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  replayCanonicalTrace,
  type CanonConfig,
  type Diagnostic,
  type FuzzRunSummary,
  type ObligationOutcome,
  type ProgramEnv,
  type V8CoveragePayload,
  type WitnessFileInput,
} from '../core/index.ts';
import type { AreaRunnerContext, SuiteRunSummary } from '../targets/ts/runner-types.ts';
import { formatCliUsageError } from './args.ts';
import { emitWorkspaceBindsBarrel } from './binds-barrel.ts';
import { resolveTsExecMode } from './canon_cli.rules.canon.ts';

export interface CanonTestTsHooks {
  readonly runAreaLaws?: (ctx: AreaRunnerContext) => Promise<SuiteRunSummary>;
  readonly runTwinAdapters?: (
    ctx: AreaRunnerContext,
    left: AreaRunnerContext['boundAdapters'][number],
    right: AreaRunnerContext['boundAdapters'][number],
  ) => Promise<SuiteRunSummary>;
  readonly runConcurrency?: (ctx: AreaRunnerContext, bound: AreaRunnerContext['boundAdapters'][number]) => Promise<SuiteRunSummary>;
}

/** Parses repeatable/comma-separated `--target <id>` values, logging usage errors cleanly. */
export function parseTargetListFlag(rawVal: unknown, subcmd: string): readonly string[] | null {
  const out: string[] = [];
  const rawList = Array.isArray(rawVal) ? rawVal : [];
  for (const val of rawList) {
    if (typeof val !== 'string') continue;
    const parts = val.split(',').map(s => s.trim());
    if (parts.some(p => p.length === 0)) {
      console.error(formatCliUsageError(subcmd, '"--target" requires a non-empty target id'));
      return null;
    }
    out.push(...parts);
  }
  return out;
}

/** Returns `true` when `targetId` is supported by `canon test`. */
export function isSupportedTestTargetId(targetId: string): boolean {
  const clean = targetId.trim().toLowerCase();
  return (
    clean === 'typescript' ||
    clean === 'ts' ||
    clean === 'javascript' ||
    clean === 'js' ||
    clean === 'jsdoc' ||
    clean === 'python' ||
    clean === 'py' ||
    clean === 'rust' ||
    clean === 'rs'
  );
}

/** Runs TypeScript/JavaScript area tests (subprocess worker or in-process) for active areas. */
export async function executeTsAreasTestRun(params: {
  readonly program: ProgramEnv;
  readonly contents: ReadonlyMap<string, string>;
  readonly activeAreaNames: ReadonlySet<string>;
  readonly config: CanonConfig;
  readonly activeTarget?: 'typescript' | 'javascript';
  readonly workspaceRoot: string;
  readonly outGenDir: string;
  readonly selectedAdapters: readonly string[];
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly coverageEnabled?: boolean;
  readonly inProcess?: boolean;
  readonly collectV8Coverage?: boolean;
  readonly nodeV8CoverageDir?: string;
  readonly onV8Coverage?: (payload: V8CoveragePayload) => void;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly onFuzzSummaries?: (summaries: readonly FuzzRunSummary[]) => void;
  readonly progress?: boolean;
  readonly strictImportsOnly: boolean;
  readonly witnesses: readonly WitnessFileInput[];
  readonly hooks?: CanonTestTsHooks;
  readonly allDiags: Diagnostic[];
  readonly crashes: string[];
  readonly onResolvedW411: (areaName: string, resolved: readonly string[]) => void;
  readonly onObligationOutcomes?: (outcomes: readonly ObligationOutcome[]) => void;
  readonly onTelemetry: (t: { readonly concurrencyTrials: number }) => void;
}): Promise<number> {
  const {
    program,
    contents,
    activeAreaNames,
    config,
    activeTarget,
    workspaceRoot,
    outGenDir,
    selectedAdapters,
    cliRuns,
    cliSeed,
    draft,
    concurrency,
    witnessCacheDir,
    disableWitnessCache,
    coverageEnabled,
    inProcess,
    collectV8Coverage,
    nodeV8CoverageDir,
    onV8Coverage,
    coverageGuided,
    fuzzCorpusMax,
    onFuzzSummaries,
    progress,
    strictImportsOnly,
    witnesses,
    hooks,
    allDiags,
    crashes,
    onResolvedW411,
    onObligationOutcomes,
    onTelemetry,
  } = params;

  const resolvedActiveTarget: 'typescript' | 'javascript' = activeTarget ?? 'typescript';
  emitWorkspaceBindsBarrel(program, outGenDir, workspaceRoot, resolvedActiveTarget);
  const { shouldUseTsSubprocessWorker, executeTsAreasInSubprocess } = await import('../targets/ts/ts-exec.ts');
  const { readV8CoverageFilesFromDir, startIncrementalV8Coverage, writeV8CoveragePayloadToDir } =
    await import('../targets/ts/v8-coverage.ts');
  if (resolveTsExecMode(inProcess === true, hooks !== undefined, shouldUseTsSubprocessWorker(config)) === 'ts_exec_subprocess') {
    const specFiles = [...contents.entries()].map(([file, content]) => ({ file, content }));
    let covTmpDir: string | undefined;
    let v8CoverageOutPath: string | undefined;
    if (collectV8Coverage) {
      covTmpDir = mkdtempSync(join(tmpdir(), 'canon-v8cov-'));
      v8CoverageOutPath = join(covTmpDir, 'v8-coverage.json');
    }
    try {
      const subRes = executeTsAreasInSubprocess({
        specFiles,
        config,
        activeTarget: resolvedActiveTarget,
        workspaceRoot,
        outGenDir,
        activeAreaNames: [...activeAreaNames],
        selectedAdapters,
        ...(cliRuns !== undefined ? { cliRuns } : {}),
        ...(cliSeed !== undefined ? { cliSeed } : {}),
        ...(draft ? { draft: true } : {}),
        ...(concurrency ? { concurrency: true } : {}),
        ...(witnessCacheDir !== undefined ? { witnessCacheDir } : {}),
        ...(disableWitnessCache ? { disableWitnessCache: true } : {}),
        ...(coverageEnabled ? { collectCoverage: true } : {}),
        ...(collectV8Coverage ? { collectV8Coverage: true } : {}),
        ...(v8CoverageOutPath !== undefined ? { v8CoverageOutPath } : {}),
        ...(nodeV8CoverageDir !== undefined ? { nodeV8CoverageDir } : {}),
        ...(coverageGuided ? { coverageGuided: true } : {}),
        ...(fuzzCorpusMax !== undefined ? { fuzzCorpusMax } : {}),
        ...(progress ? { progress: true } : {}),
        strictImportsOnly,
        witnesses,
      });
      if (onV8Coverage !== undefined) {
        if (v8CoverageOutPath !== undefined && existsSync(v8CoverageOutPath)) {
          try {
            const parsed = JSON.parse(readFileSync(v8CoverageOutPath, 'utf8')) as V8CoveragePayload;
            if (Array.isArray(parsed?.result)) onV8Coverage(parsed);
          } catch {
            // Fall through to directory scan if available.
          }
        } else if (nodeV8CoverageDir !== undefined) {
          for (const p of readV8CoverageFilesFromDir(nodeV8CoverageDir)) onV8Coverage(p);
        }
      }
      for (const [areaName, resolved] of Object.entries(subRes.resolvedW411ByArea)) {
        onResolvedW411(areaName, resolved);
      }
      if (subRes.obligationOutcomes !== undefined && onObligationOutcomes !== undefined) {
        onObligationOutcomes(subRes.obligationOutcomes);
      }
      if (subRes.fuzzSummaries !== undefined && subRes.fuzzSummaries.length > 0 && onFuzzSummaries !== undefined) {
        onFuzzSummaries(subRes.fuzzSummaries);
      }
      allDiags.push(...subRes.diagnostics);
      crashes.push(...subRes.crashes);
      onTelemetry({ concurrencyTrials: subRes.concurrencyTrials });
      return subRes.testsRun;
    } finally {
      if (covTmpDir !== undefined) {
        rmSync(covTmpDir, { recursive: true, force: true });
      }
    }
  }

  const { isRunningUnderBun, resolveTsTargetConfig } = await import('../targets/ts/config.ts');
  const tsConfigPath = resolveTsTargetConfig(config).tsconfig;
  const { loadAreaBoundAdapters, writeAndLoadAreaOracle } = await import('../targets/ts/oracle-loader.ts');
  const { runAdapterModelTests } = await import('../targets/ts/test-runner.ts');
  const { runAreaLawTests } = await import('../targets/ts/law-runners.ts');
  const { runTwinAdapterTests } = await import('../targets/ts/twin-runner.ts');
  const { runConcurrencyTests } = await import('../targets/ts/concurrency-runner.ts');
  const runAreaLaws = hooks?.runAreaLaws ?? runAreaLawTests;
  const runTwinAdapters = hooks?.runTwinAdapters ?? runTwinAdapterTests;
  const runConcurrency = hooks?.runConcurrency ?? runConcurrencyTests;

  const externalNodeV8Dir =
    typeof process.env.NODE_V8_COVERAGE === 'string' && process.env.NODE_V8_COVERAGE.trim().length > 0
      ? process.env.NODE_V8_COVERAGE.trim()
      : undefined;
  const accumulateV8 = collectV8Coverage === true || (externalNodeV8Dir !== undefined && isRunningUnderBun());
  const shouldCollectInProcess = accumulateV8 || coverageGuided === true;
  const v8Session = shouldCollectInProcess ? await startIncrementalV8Coverage({ accumulate: accumulateV8 }) : null;

  const boundModuleCache = new Map<string, Record<string, unknown>>();
  let runs = 0;

  try {
    for (const area of program.areaOrder) {
      if (!activeAreaNames.has(area.areaName)) continue;
      const { oraclePath, oracle } = await writeAndLoadAreaOracle(area, program, outGenDir, workspaceRoot, tsConfigPath);
      const loadedAdapters = await loadAreaBoundAdapters(
        area,
        workspaceRoot,
        tsConfigPath,
        selectedAdapters,
        boundModuleCache,
        { config, program },
        resolvedActiveTarget,
      );
      allDiags.push(...loadedAdapters.diagnostics);

      const areaCtx: AreaRunnerContext = {
        area,
        program,
        config,
        activeTarget: resolvedActiveTarget,
        workspaceRoot,
        oracle,
        oraclePath,
        outGenDir,
        ...(cliRuns !== undefined ? { cliRuns } : {}),
        ...(cliSeed !== undefined ? { cliSeed } : {}),
        ...(draft ? { draft: true } : {}),
        ...(witnessCacheDir !== undefined ? { witnessCacheDir } : {}),
        ...(disableWitnessCache ? { disableWitnessCache: true } : {}),
        ...(coverageEnabled !== undefined ? { collectCoverage: coverageEnabled } : {}),
        ...(coverageGuided ? { coverageGuided: true } : {}),
        ...(fuzzCorpusMax !== undefined ? { fuzzCorpusMax } : {}),
        ...(v8Session !== null ? { takeV8CoverageDelta: () => v8Session.takeDelta() } : {}),
        ...(progress ? { progress: true } : {}),
        ...(selectedAdapters.length > 0 ? { selectedAdapterIds: selectedAdapters } : {}),
        boundAdapters: loadedAdapters.adapters,
        boundModuleCache,
      };

      await replayAreaWitnesses(witnesses, area, oracle, loadedAdapters.adapters, replayCanonicalTrace, allDiags);

      const lawRes = await runAreaLaws(areaCtx);
      if (lawRes.resolvedW411Examples !== undefined && lawRes.resolvedW411Examples.length > 0) {
        onResolvedW411(area.areaName, lawRes.resolvedW411Examples);
      }
      if (lawRes.obligationOutcomes !== undefined && onObligationOutcomes !== undefined) {
        onObligationOutcomes(lawRes.obligationOutcomes);
      }
      allDiags.push(...lawRes.diagnostics);
      crashes.push(...lawRes.crashes);
      runs += lawRes.testsRun;

      for (const bound of loadedAdapters.adapters) {
        const modelRes = await runAdapterModelTests(areaCtx, bound);
        if (modelRes.obligationOutcomes !== undefined && onObligationOutcomes !== undefined) {
          onObligationOutcomes(modelRes.obligationOutcomes);
        }
        if (modelRes.fuzzSummary !== undefined && onFuzzSummaries !== undefined) {
          onFuzzSummaries([modelRes.fuzzSummary]);
        }
        allDiags.push(...modelRes.diagnostics);
        crashes.push(...modelRes.crashes);
        runs += modelRes.testsRun;

        if (concurrency) {
          const concRes = await runConcurrency(areaCtx, bound);
          allDiags.push(...concRes.diagnostics);
          crashes.push(...concRes.crashes);
          runs += concRes.testsRun;
          onTelemetry({ concurrencyTrials: concRes.concurrencyTrials ?? concRes.testsRun });
        }
      }

      if (loadedAdapters.adapters.length >= 2) {
        const primary = loadedAdapters.adapters[0]!;
        for (let i = 1; i < loadedAdapters.adapters.length; i++) {
          const twinRes = await runTwinAdapters(areaCtx, primary, loadedAdapters.adapters[i]!);
          allDiags.push(...twinRes.diagnostics);
          crashes.push(...twinRes.crashes);
          runs += twinRes.testsRun;
        }
      }
    }
  } finally {
    if (v8Session !== null) {
      const merged = await v8Session.stop();
      if (merged !== null) {
        if (onV8Coverage !== undefined) onV8Coverage(merged);
        if (externalNodeV8Dir !== undefined && isRunningUnderBun()) {
          writeV8CoveragePayloadToDir(externalNodeV8Dir, merged);
        }
      }
    }
  }

  return runs;
}

async function replayAreaWitnesses<
  TTrace extends { readonly area: string },
  TArea extends { readonly areaName: string },
  TOracle,
  TAdapter,
>(
  witnesses: readonly { readonly path: string; readonly trace: TTrace }[],
  area: TArea,
  oracle: TOracle,
  adapters: readonly { readonly adapter: TAdapter }[],
  replayCanonicalTrace: (args: {
    readonly trace: TTrace;
    readonly filePath: string;
    readonly area: TArea;
    readonly oracle: TOracle;
    readonly adapter?: TAdapter;
  }) => Promise<{ readonly diagnostics: readonly Diagnostic[] }>,
  allDiags: Diagnostic[],
): Promise<void> {
  for (const w of witnesses) {
    if (w.trace.area !== area.areaName) continue;
    const repOracle = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle });
    allDiags.push(...repOracle.diagnostics);
    for (const b of adapters) {
      const repAdapter = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle, adapter: b.adapter });
      allDiags.push(...repAdapter.diagnostics);
    }
  }
}
