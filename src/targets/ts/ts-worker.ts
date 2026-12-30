import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  buildCoverageReport,
  checkProgram,
  parse,
  replayCanonicalTrace,
  type CanonConfig,
  type CoverageReport,
  type Diagnostic,
  type FuzzRunSummary,
  type ObligationOutcome,
  type WitnessFileInput,
} from '../../core/index.ts';
import './bundled-globals.ts';
import { runConcurrencyTests } from './concurrency-runner.ts';
import { isRunningUnderBun } from './config.ts';
import { runAreaLawTests } from './law-runners.ts';
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from './oracle-loader.ts';
import type { AreaRunnerContext } from './runner-types.ts';
import { runAdapterModelTests } from './test-runner.ts';
import { runTwinAdapterTests } from './twin-runner.ts';
import { startIncrementalV8Coverage, writeV8CoveragePayloadToDir } from './v8-coverage.ts';

export interface TsWorkerPayload {
  readonly specFiles: readonly { readonly file: string; readonly content: string }[];
  readonly config: CanonConfig;
  readonly activeTarget?: 'typescript' | 'javascript';
  readonly tsconfig: string | readonly string[];
  readonly workspaceRoot: string;
  readonly outGenDir: string;
  readonly activeAreaNames: readonly string[];
  readonly selectedAdapters: readonly string[];
  readonly cliRuns?: number;
  readonly cliSeed?: number;
  readonly draft?: boolean;
  readonly concurrency?: boolean;
  readonly progress?: boolean;
  readonly strictImportsOnly?: boolean;
  readonly witnessCacheDir?: string;
  readonly disableWitnessCache?: boolean;
  readonly collectCoverage?: boolean;
  readonly collectV8Coverage?: boolean;
  readonly v8CoverageOutPath?: string;
  readonly coverageGuided?: boolean;
  readonly fuzzCorpusMax?: number;
  readonly failFast?: boolean;
  readonly witnesses: readonly WitnessFileInput[];
  readonly resultPath: string;
}

export interface TsWorkerResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly testsRun: number;
  readonly crashes: readonly string[];
  readonly resolvedW411ByArea: Readonly<Record<string, readonly string[]>>;
  readonly concurrencyTrials: number;
  readonly runtime: 'bun' | 'node';
  readonly obligationOutcomes?: readonly ObligationOutcome[];
  readonly coverageReport?: CoverageReport;
  readonly fuzzSummaries?: readonly FuzzRunSummary[];
  readonly timedOut?: boolean;
}

async function runWorker(payload: TsWorkerPayload): Promise<TsWorkerResult> {
  const parsedSpecs = payload.specFiles
    .map(f => ({ file: f.file, res: parse(f.content, f.file) }))
    .filter(x => x.res.ast !== null)
    .map(x => ({ file: x.file, ast: x.res.ast! }));

  const checkRes = checkProgram(parsedSpecs, { draft: payload.draft === true, strictImportsOnly: payload.strictImportsOnly === true });
  const activeSet = new Set(payload.activeAreaNames);
  const allDiags: Diagnostic[] = [];
  const crashes: string[] = [];
  const resolvedW411ByArea: Record<string, string[]> = {};
  const obligationOutcomes: ObligationOutcome[] = [];
  const fuzzSummaries: FuzzRunSummary[] = [];
  let testsRun = 0;
  let concurrencyTrials = 0;

  const tsConfigPath = payload.tsconfig;
  const boundModuleCache = new Map<string, Record<string, unknown>>();
  const externalNodeV8Dir =
    typeof process.env.NODE_V8_COVERAGE === 'string' && process.env.NODE_V8_COVERAGE.trim().length > 0
      ? process.env.NODE_V8_COVERAGE.trim()
      : undefined;
  const accumulateV8 = payload.collectV8Coverage === true || (externalNodeV8Dir !== undefined && isRunningUnderBun());
  const shouldCollectInspectorCov = accumulateV8 || payload.coverageGuided === true;
  const v8Session = shouldCollectInspectorCov ? await startIncrementalV8Coverage({ accumulate: accumulateV8 }) : null;
  const hasFailed = (): boolean => crashes.length > 0 || allDiags.some(d => d.severity === 'error');

  try {
    for (const area of checkRes.program.areaOrder) {
      if (!activeSet.has(area.areaName)) continue;
      if (payload.failFast && hasFailed()) break;
      const { oraclePath, oracle } = await writeAndLoadAreaOracle(
        area,
        checkRes.program,
        payload.outGenDir,
        payload.workspaceRoot,
        tsConfigPath,
      );
      const loadedAdapters = await loadAreaBoundAdapters(
        area,
        payload.workspaceRoot,
        tsConfigPath,
        payload.selectedAdapters,
        boundModuleCache,
        { config: payload.config, program: checkRes.program },
        payload.activeTarget ?? 'typescript',
      );
      allDiags.push(...loadedAdapters.diagnostics);
      if (payload.failFast && hasFailed()) break;

      const areaCtx: AreaRunnerContext = {
        area,
        program: checkRes.program,
        config: payload.config,
        ...(payload.activeTarget !== undefined ? { activeTarget: payload.activeTarget } : {}),
        workspaceRoot: payload.workspaceRoot,
        oracle,
        oraclePath,
        outGenDir: payload.outGenDir,
        ...(payload.cliRuns !== undefined ? { cliRuns: payload.cliRuns } : {}),
        ...(payload.cliSeed !== undefined ? { cliSeed: payload.cliSeed } : {}),
        ...(payload.draft ? { draft: true } : {}),
        ...(payload.progress ? { progress: true } : {}),
        ...(payload.selectedAdapters.length > 0 ? { selectedAdapterIds: payload.selectedAdapters } : {}),
        ...(payload.witnessCacheDir !== undefined ? { witnessCacheDir: payload.witnessCacheDir } : {}),
        ...(payload.disableWitnessCache ? { disableWitnessCache: true } : {}),
        ...(payload.collectCoverage ? { collectCoverage: true } : {}),
        ...(payload.coverageGuided ? { coverageGuided: true } : {}),
        ...(payload.fuzzCorpusMax !== undefined ? { fuzzCorpusMax: payload.fuzzCorpusMax } : {}),
        ...(payload.failFast ? { failFast: true } : {}),
        ...(v8Session !== null ? { takeV8CoverageDelta: () => v8Session.takeDelta() } : {}),
        boundAdapters: loadedAdapters.adapters,
        boundModuleCache,
      };

      for (const w of payload.witnesses) {
        if (payload.failFast && hasFailed()) break;
        if (w.trace.area !== area.areaName) continue;
        const repOracle = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle });
        allDiags.push(...repOracle.diagnostics);
        if (payload.failFast && hasFailed()) break;
        for (const b of loadedAdapters.adapters) {
          const repAdapter = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle, adapter: b.adapter });
          allDiags.push(...repAdapter.diagnostics);
          testsRun++;
          if (payload.failFast && hasFailed()) break;
        }
        if (loadedAdapters.adapters.length === 0) testsRun++;
      }
      if (payload.failFast && hasFailed()) break;

      const lawRes = await runAreaLawTests(areaCtx);
      allDiags.push(...lawRes.diagnostics);
      crashes.push(...lawRes.crashes);
      testsRun += lawRes.testsRun;
      if (lawRes.obligationOutcomes !== undefined) obligationOutcomes.push(...lawRes.obligationOutcomes);
      if (lawRes.resolvedW411Examples !== undefined && lawRes.resolvedW411Examples.length > 0) {
        resolvedW411ByArea[area.areaName] = [...lawRes.resolvedW411Examples];
      }
      if (payload.failFast && hasFailed()) break;

      for (const bound of loadedAdapters.adapters) {
        if (payload.failFast && hasFailed()) break;
        const modelRes = await runAdapterModelTests(areaCtx, bound);
        allDiags.push(...modelRes.diagnostics);
        crashes.push(...modelRes.crashes);
        testsRun += modelRes.testsRun;
        if (modelRes.obligationOutcomes !== undefined) obligationOutcomes.push(...modelRes.obligationOutcomes);
        if (modelRes.fuzzSummary !== undefined) fuzzSummaries.push(modelRes.fuzzSummary);
        if (payload.concurrency && !(payload.failFast && hasFailed())) {
          const concRes = await runConcurrencyTests(areaCtx, bound);
          allDiags.push(...concRes.diagnostics);
          crashes.push(...concRes.crashes);
          testsRun += concRes.testsRun;
          concurrencyTrials += concRes.concurrencyTrials ?? 0;
        }
      }

      if (loadedAdapters.adapters.length >= 2 && !(payload.failFast && hasFailed())) {
        for (let i = 0; i < loadedAdapters.adapters.length; i++) {
          if (payload.failFast && hasFailed()) break;
          for (let j = i + 1; j < loadedAdapters.adapters.length; j++) {
            if (payload.failFast && hasFailed()) break;
            const twinRes = await runTwinAdapterTests(areaCtx, loadedAdapters.adapters[i]!, loadedAdapters.adapters[j]!);
            allDiags.push(...twinRes.diagnostics);
            crashes.push(...twinRes.crashes);
            testsRun += twinRes.testsRun;
          }
        }
      }
    }
  } finally {
    if (v8Session !== null) {
      const merged = await v8Session.stop();
      if (merged !== null && (payload.v8CoverageOutPath !== undefined || (externalNodeV8Dir !== undefined && isRunningUnderBun()))) {
        if (payload.v8CoverageOutPath !== undefined) {
          mkdirSync(dirname(payload.v8CoverageOutPath), { recursive: true });
          writeFileSync(payload.v8CoverageOutPath, JSON.stringify(merged), 'utf8');
        }
        if (externalNodeV8Dir !== undefined && isRunningUnderBun()) {
          writeV8CoveragePayloadToDir(externalNodeV8Dir, merged);
        }
      }
    }
  }

  return {
    diagnostics: allDiags,
    testsRun,
    crashes,
    resolvedW411ByArea,
    concurrencyTrials,
    runtime: isRunningUnderBun() ? 'bun' : 'node',
    ...(obligationOutcomes.length > 0 ? { obligationOutcomes, coverageReport: buildCoverageReport(obligationOutcomes) } : {}),
    ...(fuzzSummaries.length > 0 ? { fuzzSummaries } : {}),
  };
}

function exitAfterFlush(code: number): void {
  process.exitCode = code;
  let done = false;
  const finish = () => {
    if (!done) {
      done = true;
      process.exit(code);
    }
  };
  const timer = setTimeout(finish, 200);
  timer.unref();
  process.stdout.write('', () => process.stderr.write('', finish));
}

async function main(): Promise<void> {
  const payloadPath = process.argv[2];
  if (!payloadPath) {
    process.stderr.write('canon ts-worker: missing payload path argument\n');
    exitAfterFlush(2);
    return;
  }
  const payload = JSON.parse(readFileSync(payloadPath, 'utf8')) as TsWorkerPayload;
  try {
    const result = await runWorker(payload);
    writeFileSync(payload.resultPath, JSON.stringify(result), 'utf8');
    exitAfterFlush(0);
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const result: TsWorkerResult = {
      diagnostics: [],
      testsRun: 0,
      crashes: [msg],
      resolvedW411ByArea: {},
      concurrencyTrials: 0,
      runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : 'node',
    };
    writeFileSync(payload.resultPath, JSON.stringify(result), 'utf8');
    exitAfterFlush(3);
  }
}

void main();
