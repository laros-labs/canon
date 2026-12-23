import { readFileSync, writeFileSync } from 'node:fs';
import {
  buildCoverageReport,
  checkProgram,
  parse,
  replayCanonicalTrace,
  type CanonConfig,
  type CoverageReport,
  type Diagnostic,
  type ObligationOutcome,
  type WitnessFileInput,
} from '../../core/index.ts';
import './bundled-globals.ts';
import { runConcurrencyTests } from './concurrency-runner.ts';
import { runAreaLawTests } from './law-runners.ts';
import { loadAreaBoundAdapters, writeAndLoadAreaOracle } from './oracle-loader.ts';
import type { AreaRunnerContext } from './runner-types.ts';
import { runAdapterModelTests } from './test-runner.ts';
import { runTwinAdapterTests } from './twin-runner.ts';

export interface TsWorkerPayload {
  readonly specFiles: readonly { readonly file: string; readonly content: string }[];
  readonly config: CanonConfig;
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
  let testsRun = 0;
  let concurrencyTrials = 0;

  const tsConfigPath = payload.tsconfig;
  const boundModuleCache = new Map<string, Record<string, unknown>>();

  for (const area of checkRes.program.areaOrder) {
    if (!activeSet.has(area.areaName)) continue;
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
    );
    allDiags.push(...loadedAdapters.diagnostics);

    const areaCtx: AreaRunnerContext = {
      area,
      program: checkRes.program,
      config: payload.config,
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
      boundAdapters: loadedAdapters.adapters,
      boundModuleCache,
    };

    for (const w of payload.witnesses) {
      if (w.trace.area !== area.areaName) continue;
      const repOracle = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle });
      allDiags.push(...repOracle.diagnostics);
      for (const b of loadedAdapters.adapters) {
        const repAdapter = await replayCanonicalTrace({ trace: w.trace, filePath: w.path, area, oracle, adapter: b.adapter });
        allDiags.push(...repAdapter.diagnostics);
        testsRun++;
      }
      if (loadedAdapters.adapters.length === 0) testsRun++;
    }

    const lawRes = await runAreaLawTests(areaCtx);
    allDiags.push(...lawRes.diagnostics);
    crashes.push(...lawRes.crashes);
    testsRun += lawRes.testsRun;
    if (lawRes.obligationOutcomes !== undefined) obligationOutcomes.push(...lawRes.obligationOutcomes);
    if (lawRes.resolvedW411Examples !== undefined && lawRes.resolvedW411Examples.length > 0) {
      resolvedW411ByArea[area.areaName] = [...lawRes.resolvedW411Examples];
    }

    for (const bound of loadedAdapters.adapters) {
      const modelRes = await runAdapterModelTests(areaCtx, bound);
      allDiags.push(...modelRes.diagnostics);
      crashes.push(...modelRes.crashes);
      testsRun += modelRes.testsRun;
      if (modelRes.obligationOutcomes !== undefined) obligationOutcomes.push(...modelRes.obligationOutcomes);
      if (payload.concurrency) {
        const concRes = await runConcurrencyTests(areaCtx, bound);
        allDiags.push(...concRes.diagnostics);
        crashes.push(...concRes.crashes);
        testsRun += concRes.testsRun;
        concurrencyTrials += concRes.concurrencyTrials ?? 0;
      }
    }

    if (loadedAdapters.adapters.length >= 2) {
      for (let i = 0; i < loadedAdapters.adapters.length; i++) {
        for (let j = i + 1; j < loadedAdapters.adapters.length; j++) {
          const twinRes = await runTwinAdapterTests(areaCtx, loadedAdapters.adapters[i]!, loadedAdapters.adapters[j]!);
          allDiags.push(...twinRes.diagnostics);
          crashes.push(...twinRes.crashes);
          testsRun += twinRes.testsRun;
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
    runtime: typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined' ? 'bun' : 'node',
    ...(obligationOutcomes.length > 0
      ? { obligationOutcomes, coverageReport: buildCoverageReport(obligationOutcomes) }
      : {}),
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
